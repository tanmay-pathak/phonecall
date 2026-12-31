#!/usr/bin/env node
// phonecall: place phone calls with a Grok voice agent and answer its questions while it talks.
import { fstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const HELP = `phonecall: have a voice agent make a phone call for you

  phonecall call <+number> --brief "<what it's for>"     start a call from one plain sentence or more
  phonecall brief                                        print a blank brief, and what each field is for
  phonecall call <+number> --brief-file call.json        start a call, print its job id
  phonecall call --brief "…" --check                     print the brief that the caller would read. Never dials
  phonecall watch <job>                                  wait for the next question or the end of the call
  phonecall reply <job> <question-id> "<answer>"         answer a question while the call is live
  phonecall report <job>                                 summary, questions and transcript (JSON)
  phonecall transcript <job>                             transcript as plain text
  phonecall list                                         recent calls
  phonecall hangup <job>                                 end a call now

call options
  --brief <text>           what the call is for. One plain sentence is enough, and more detail is better
  --brief-file <path>      the same from a file: plain text, or JSON with any of the fields that \`phonecall brief\`
                           prints. Use - for stdin, or pipe it in
  --check                  prepare the brief and print it: nobody is dialed. It costs one short text-model request
  --for <name>             the real name of the person the call is for. The caller opens with a plain request,
                           and says this name only if asked or needed (default: it checks with you if asked)
  --max-minutes <n>        hard limit on call length (default 10)
  --answer-timeout <sec>   how long the caller waits for a reply to a question (default 60)
  --voicemail <action>     hangup, or message to leave one worded from the brief (default: hangup)
  --voicemail-message <text>  leave exactly this message on voicemail
  --disclose-ai            say at the start that the caller is an AI (default: only when asked)
  --simulate <persona>     test call: a second AI plays a person or a recording; nobody is dialed
  --listen, --no-listen    allow listening live in the web app, or not (default: the server's LISTEN, normally on)
  --record, --no-record    record the audio to play back in the web app, or not (default: the server's RECORD,
                           normally on for simulated calls and Canadian numbers only)
  --watch                  start watching right away

watch prints live progress to stderr and exits with one JSON line on stdout:
  {"type":"input_request","job_id":…,"question_id":"q1","question":"…"}  reply, then watch again
  {"type":"done","job_id":…,"report":{…}}                                  the call is over

Config: PHONECALL_URL and PHONECALL_TOKEN, or ~/.config/phonecall/config.json {"url","token"}.`;

function config() {
  let file = {};
  try {
    file = JSON.parse(readFileSync(join(homedir(), ".config/phonecall/config.json"), "utf8"));
  } catch {}
  const url = process.env.PHONECALL_URL ?? file.url;
  const token = process.env.PHONECALL_TOKEN ?? file.token;
  if (!url || !token) fail("phonecall is not configured: set PHONECALL_URL and PHONECALL_TOKEN or write ~/.config/phonecall/config.json");
  return { url: url.replace(/\/$/, ""), token };
}

function fail(message) {
  console.error(`phonecall: ${message}`);
  process.exit(1);
}

async function api(method, path, body) {
  const { url, token } = config();
  const res = await fetch(url + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) fail(data.error ?? `HTTP ${res.status}`);
  return data;
}

const out = (obj) => console.log(JSON.stringify(obj));
const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function describe(e) {
  const d = e.data;
  switch (e.type) {
    case "status":
      return `· ${d.status}${d.reason ? ` (${d.reason})` : ""}${d.to ? ` ${d.to}` : ""}`;
    case "said":
      return `${d.who === "agent" ? "agent" : " them"}: ${d.text}`;
    case "input_request":
      return `? ${d.id}: ${d.question}`;
    case "answer":
      return `↳ ${d.id}: ${d.answer}${d.late ? " (late)" : ""}`;
    case "answer_missed":
      return `! ${d.id}: the answer came too late, so it wasn't passed on`;
    case "input_timeout":
      return `! ${d.id} timed out without an answer`;
    case "dtmf":
      return `# pressed ${d.pressed ?? "unknown keys"}`;
    case "quiet":
      return `· staying quiet, waiting for ${d.waiting_for.replaceAll("_", " ")}`;
    case "end_call":
      return `· agent hung up: ${d.outcome}${d.message_left === undefined ? "" : d.message_left ? ", left a message" : ", no message left"}${d.notes ? ` (${d.notes})` : ""}`;
    case "recording":
      if (d.state === "on") return "· recording the call's audio";
      if (d.state === "incomplete") return "· some audio is missing from the recording";
      return `· someone objected to the recording. It stopped, and ${d.deleted ? "its audio was deleted" : "its audio will be deleted"}`;
    case "error":
      return `! ${d.message}`;
    default:
      return null;
  }
}

// What the owner should look at in a report. On stderr, so that stdout stays JSON.
function pointOut(report) {
  if (report?.unsupported_facts === null) console.error("phonecall: the report couldn't check whether the caller made anything up, so read the transcript");
  for (const fact of report?.unsupported_facts ?? []) console.error(`phonecall: check this, the caller may have said it without being told: ${typeof fact === "string" ? fact : JSON.stringify(fact)}`);
  for (const answer of report?.not_passed_on ?? []) console.error(`phonecall: this answer came too late, so it wasn't passed on: ${answer}`);
}

async function stdin() {
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  return text;
}

const HOW = 'Say what the call is for, like --brief "Book a table for two at Corner Kitchen on Friday at 7", or pass --brief-file call.json';

// A terminal or /dev/null has no brief to read.
function piped() {
  try {
    const input = fstatSync(0);
    return input.isFIFO() || input.isFile() || input.isSocket();
  } catch {
    return false;
  }
}

async function readBrief() {
  const file = opt["brief-file"];
  if (opt.brief !== undefined && file) fail("use --brief or --brief-file, not both");
  if (opt.brief !== undefined) return opt.brief;
  if (!file && !piped()) fail(`a brief is required. ${HOW}`);
  if (!file || file === "-") console.error("phonecall: reading the brief from stdin");
  let text;
  try {
    text = file && file !== "-" ? readFileSync(file, "utf8") : await stdin();
  } catch (err) {
    fail(`couldn't read the brief: ${err.message}`);
  }
  if (!/^\s*[{[]/.test(text)) return text;
  try {
    return JSON.parse(text);
  } catch (err) {
    fail(`the brief looks like JSON but isn't valid (${err.message}). Fix it, or send plain text`);
  }
}

async function checkBrief(request) {
  const { brief, unknowns, warnings } = await api("POST", "/brief/check", request);
  warn(warnings);
  ask(unknowns);
  console.error("phonecall: nobody was called. This is what the caller would read. Each call prepares it again, so the wording may differ:\n");
  console.log(brief);
}

function ask(unknowns) {
  if (unknowns?.length) console.error(`phonecall: they may ask about these, and the brief doesn't say: ${unknowns.join("; ")}`);
}

function warn(warnings) {
  for (const warning of warnings ?? []) console.error(`phonecall: warning: ${warning}`);
}

async function watch(jobId, verbose) {
  let after = 0;
  for (;;) {
    const r = await api("GET", `/jobs/${jobId}/watch?after=${after}&timeout=25`);
    for (const e of r.events) {
      const line = e.type === "debug" ? (verbose ? `  debug ${JSON.stringify(e.data)}` : null) : describe(e);
      if (line) console.error(`${time(e.at)} ${line}`);
    }
    after = r.cursor;
    if (r.pending.length) {
      const q = r.pending[0];
      return out({ type: "input_request", job_id: jobId, question_id: q.id, question: q.question, more_pending: r.pending.length - 1 });
    }
    if (r.status === "done") pointOut(r.report);
    if (r.status === "done") return out({ type: "done", job_id: jobId, report: r.report });
  }
}

function readArgs(config) {
  try {
    return parseArgs(config);
  } catch (err) {
    fail(`${err.message.split("\n")[0]} Run \`phonecall --help\` to see the options.`);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const { values: opt, positionals: pos } = readArgs({
  args: rest,
  allowPositionals: true,
  allowNegative: true,
  options: {
    help: { type: "boolean", short: "h" },
    brief: { type: "string" },
    check: { type: "boolean" },
    "disclose-ai": { type: "boolean" },
    "brief-file": { type: "string" },
    for: { type: "string" },
    // No longer supported. Still accepted, so that older scripts work, and sent so that the Worker says it ignored them.
    as: { type: "string" },
    voice: { type: "string" },
    "max-minutes": { type: "string" },
    "answer-timeout": { type: "string" },
    simulate: { type: "string" },
    voicemail: { type: "string" },
    "voicemail-message": { type: "string" },
    listen: { type: "boolean" },
    record: { type: "boolean" },
    watch: { type: "boolean" },
    verbose: { type: "boolean", short: "v" },
    limit: { type: "string" },
  },
});

switch (opt.help ? "help" : cmd) {
  case "brief": {
    const { template, fields, checklists, guidance } = await api("GET", "/brief");
    const list = (title, lines) => console.error(`${title}\n${lines.map((line) => `  ${line}`).join("\n")}\n`);
    list("Fill in what you know and leave out the rest. An empty list, [], means none", Object.entries(fields).map(([name, about]) => `${name.padEnd(12)} ${about}`));
    list("What they usually ask for", Object.entries(checklists).map(([kind, items]) => `${kind}: ${items.join(", ")}`));
    list("Before you call", guidance);
    // Only the template goes to stdout, so it can be saved to a file.
    console.log(JSON.stringify(template, null, 2));
    break;
  }
  case "call": {
    const brief = await readBrief();
    if (!pos[0] && !opt.simulate && !opt.check) fail("give the number to call, like +14155550100");
    const request = {
      to: pos[0],
      brief,
      principal: opt.for,
      as: opt.as,
      voice: opt.voice,
      max_minutes: opt["max-minutes"] ? Number(opt["max-minutes"]) : undefined,
      answer_timeout: opt["answer-timeout"] ? Number(opt["answer-timeout"]) : undefined,
      simulate: opt.simulate,
      voicemail: opt.voicemail,
      voicemail_message: opt["voicemail-message"],
      listen: opt.listen,
      record: opt.record,
      disclose_ai: opt["disclose-ai"],
    };
    if (opt.check) {
      await checkBrief(request);
      break;
    }
    const r = await api("POST", "/jobs", request);
    warn(r.warnings);
    ask(r.unknowns);
    if (r.note) console.error(`phonecall: ${r.note}`);
    console.error(`phonecall: ${r.recording ? "this call is recorded" : "this call isn't recorded"}`);
    const page = `${config().url}/calls/${r.job_id}`;
    if (opt.watch) {
      console.error(`job ${r.job_id}`);
      console.error(`follow it live: ${page}`);
      await watch(r.job_id, opt.verbose);
    } else out({ job_id: r.job_id, recording: r.recording, unknowns: r.unknowns, next: `phonecall watch ${r.job_id}`, page });
    break;
  }
  case "watch":
    if (!pos[0]) fail("usage: phonecall watch <job>");
    await watch(pos[0], opt.verbose);
    break;
  case "reply":
    if (pos.length < 3) fail('usage: phonecall reply <job> <question-id> "<answer>"');
    out(await api("POST", `/jobs/${pos[0]}/reply`, { question_id: pos[1], answer: pos.slice(2).join(" ") }));
    break;
  case "report": {
    if (!pos[0]) fail("usage: phonecall report <job>");
    const r = await api("GET", `/jobs/${pos[0]}`);
    console.log(JSON.stringify(r, null, 2));
    pointOut(r.job.report);
    break;
  }
  case "transcript": {
    if (!pos[0]) fail("usage: phonecall transcript <job>");
    const r = await api("GET", `/jobs/${pos[0]}`);
    for (const t of r.transcript) console.log(`[${time(t.at)}] ${t.who === "agent" ? r.job.agentName : "Them"}: ${t.text}`);
    break;
  }
  case "list":
    for (const j of await api("GET", `/jobs?limit=${opt.limit ?? 20}`)) console.log(`${j.id}  ${new Date(j.created_at).toLocaleString()}  ${(j.outcome ?? j.status).padEnd(12)} ${j.to}  ${j.brief.split("\n")[0].slice(0, 60)}`);
    break;
  case "hangup":
    if (!pos[0]) fail("usage: phonecall hangup <job>");
    out(await api("POST", `/jobs/${pos[0]}/hangup`));
    break;
  default:
    console.log(HELP);
    if (!opt.help && cmd && !["help", "--help", "-h"].includes(cmd)) process.exit(1);
}
