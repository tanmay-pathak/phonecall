import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { openSync, readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BRIEF_GUIDE, briefText, parseBrief } from "../src/brief.ts";
import { brief, briefFile, startWorker, TOKEN, until } from "./fakes.mjs";

const CLI = fileURLToPath(new URL("../cli/phonecall.mjs", import.meta.url));
const TO = "+14155550123";
const NAMES = ["who", "goal", "done", "facts", "questions", "unknowns", "may_agree", "must_refuse", "private", "check_when"];
let w;

before(async () => {
  w = await startWorker();
});
after(async () => {
  await w?.stop();
  assert.deepEqual(w?.unexpected, [], "the Worker made a request that has no fake");
});

// `input` is what is piped in. Without it, there is nothing on stdin.
async function cli(args, input) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, PHONECALL_URL: w.url, PHONECALL_TOKEN: TOKEN }, timeout: 5000, stdio: [input === undefined ? openSync("/dev/null") : "pipe", "pipe", "pipe"] });
  child.stdin?.end(input);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { code, stdout, stderr };
}

// Everything that a call leaves behind: dial requests, listed jobs and reserved minutes.
const traces = async () => ({ dials: w.dials, jobs: (await w.api("GET", "/jobs?limit=100")).body.length, minutes: (await w.registry.reservations()).length });

const GARAGE = brief({
  who: "Pine Street Drywall, a drywall contractor",
  goal: "I'm after a rough price to insulate and drywall a garage.",
  facts: [{ label: "Garage", detail: "attached, two cars" }],
  unknowns: ["How many walls are bare"],
  may_agree: ["A site visit on a weekday"],
  must_refuse: ["A deposit"],
  check_when: ["They want to book the work"],
  private: ["The budget is 4,000 dollars"],
});

// ---- The validator ----

test("every missing field is reported at once, as a question", () => {
  const { problems } = parseBrief({});
  assert.deepEqual(problems.map((p) => p.split(":")[0]), NAMES);
  for (const p of problems) assert.match(p, /\?/);
  assert.match(problems[5], /^unknowns: what might they ask that you don't know\? Ask the person you're calling for\. Send an empty list/);
});

test("an empty list means none, but the unfilled template and placeholder text are refused", () => {
  assert.deepEqual(parseBrief(brief()).warnings, []);
  assert.equal(parseBrief(BRIEF_GUIDE.template).problems.length, NAMES.length);
  assert.equal(parseBrief(brief({ goal: "TBD", unknowns: [" "], facts: [{ label: "Size" }], extra: "x" })).problems.length, 4);
  assert.ok(parseBrief(brief({ facts: [{ label: "Allergies", detail: "none" }] })).brief);
});

test("something private can't also be in a part that the caller may share", () => {
  const { problems } = parseBrief(brief({ facts: [{ label: "Budget", detail: "The budget is 4,000 dollars." }], private: ["the budget is 4,000 dollars"] }));
  assert.match(problems[0], /^private, item 1:.*may share/);
  for (const also of [{ facts: [{ label: "Budget", detail: "4,000 dollars" }] }, { done: "They agreed to the budget, 4,000 dollars." }]) assert.equal(parseBrief(brief({ ...also, private: ["Budget: 4,000 dollars"] })).problems.length, 1);
});

test("too many questions and script-like text give a warning, not a refusal", () => {
  const { warnings } = parseBrief(brief({ questions: ["Price", "Timing", "Permit", "Warranty", "Crew size"], goal: "Hi, this is Alex, I want a price." }));
  assert.equal(warnings.length, 2);
  assert.match(warnings.join("\n"), /questions: there are 5[^]*goal: this looks like a script/);
});

test("the caller's brief leads with the goal, says not to guess unknowns, and keeps private items out of what it may share", () => {
  const text = briefText(GARAGE);
  assert.match(text.split("\n")[0], /calling Pine Street Drywall.*first sentence: I'm after a rough price to insulate and drywall a garage\./);
  assert.match(text, /You don't know these\. If they come up, check, don't guess:\n- How many walls are bare/);
  const [shareable, secret] = text.split("PRIVATE. Never say or hint at this:");
  assert.doesNotMatch(shareable, /4,000/);
  assert.match(secret, /4,000/);
});

test("every example brief is complete, and the docs name only files that exist", () => {
  const root = new URL("../", import.meta.url);
  const files = readdirSync(new URL("docs/briefs/", root));
  for (const file of files) assert.deepEqual(parseBrief(JSON.parse(readFileSync(new URL(`docs/briefs/${file}`, root), "utf8"))).warnings, [], file);
  for (const doc of ["README.md", "docs/live-checks.md", "scripts/setup.mjs"])
    for (const [, file] of readFileSync(new URL(doc, root), "utf8").matchAll(/docs\/briefs\/([\w-]+\.json)/g)) assert.ok(files.includes(file), `${doc}: ${file}`);
});

// ---- Refused requests ----

test("an incomplete or free-text brief places no call, reserves nothing and creates no job, over HTTP, MCP and the CLI", async () => {
  const start = await traces();
  const { goal: _goal, unknowns: _unknowns, ...rest } = brief();
  for (const [bad, expected] of [[rest, /- goal: why[^]*- unknowns: what might/], ["Order a pizza.", /free-text brief is no longer accepted.*GET \/brief/]]) {
    const http = await w.api("POST", "/jobs", { to: TO, brief: bad });
    assert.equal(http.status, 400);
    assert.match(http.body.error, expected);
    assert.equal((await w.mcp("phonecall_start", { to: TO, brief: bad })).error, http.body.error);
    const run = await cli(["call", TO, "--brief-file", briefFile(JSON.stringify(bad))]);
    assert.equal(run.code, 1);
    assert.match(run.stderr, expected);
  }
  assert.equal((await w.api("POST", "/jobs", null)).status, 400);
  assert.deepEqual(await traces(), start);
});

test("problems outside the brief are listed together with it", async () => {
  const { body } = await w.api("POST", "/jobs", { to: "911", brief: brief({ who: "" }), listen: "yes" });
  assert.match(body.error, /3 points[^]*- who:[^]*- listen must be/);
});

// ---- --check ----

test("--check prints the exact brief that the caller gets, and starts nothing", async () => {
  const start = await traces();
  const run = await cli(["call", TO, "--brief-file", briefFile(GARAGE), "--check"]);
  assert.equal(run.code, 0, run.stderr);
  const noNumber = await cli(["call", "--check"], JSON.stringify(GARAGE));
  assert.equal(noNumber.stdout, run.stdout);
  assert.deepEqual(await traces(), start);

  const c = await w.call({}, { brief: GARAGE });
  await c.connect();
  assert.ok(c.instructions().includes(run.stdout.trim()));
});

test("the check needs the token", async () => {
  for (const [method, path] of [["POST", "/brief/check"], ["GET", "/brief"]]) assert.equal((await w.browse(method, path, { body: method === "POST" ? { brief: brief() } : undefined })).status, 401);
});

// ---- The CLI's input ----

test("the CLI takes the brief from a file or stdin", async () => {
  for (const [args, input] of [[["--brief-file", briefFile(GARAGE)]], [["--brief-file", "-"], JSON.stringify(GARAGE)], [[], JSON.stringify(GARAGE)]]) {
    const c = w.expectCall();
    const run = await cli(["call", TO, ...args], input);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).job_id, c.id);
    assert.deepEqual((await c.stub.storedJob()).brief, GARAGE);
  }
});

test("--brief, a missing brief and broken JSON each point to the new format", async () => {
  for (const [args, input] of [[["--brief", "Order a pizza."]], [[]], [[], "Order a pizza."]]) {
    const run = await cli(["call", TO, ...args], input);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /phonecall brief > call\.json/);
  }
});

test("phonecall brief prints a template to stdout and its explanation to stderr, and --help works anywhere", async () => {
  const run = await cli(["brief"]);
  assert.deepEqual(Object.keys(JSON.parse(run.stdout)), NAMES);
  assert.match(run.stderr, /Home services: address or area[^]*BEFORE dialing/);
  for (const args of [["--help"], ["call", "--help"], ["-h"], ["help"]]) {
    const help = await cli(args);
    assert.equal(help.code, 0, args.join(" "));
    assert.match(help.stdout, /--brief-file/);
  }
  assert.match((await cli(["call", "--nope"])).stderr, /^phonecall: Unknown option '--nope'/);
});

test("MCP clients get the fields, the checklists and the guidance", async () => {
  const rpc = async (method) => (await w.api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method })).body.result;
  const { inputSchema } = (await rpc("tools/list")).tools.find((t) => t.name === "phonecall_start");
  assert.deepEqual(inputSchema.properties.brief.required, NAMES);
  assert.match((await rpc("initialize")).instructions, /BEFORE dialing[^]*Bookings: name, party size/);
});

// ---- Calls from before briefs had fields ----

test("a call saved with a text brief still opens in the report, the list and the web app", async () => {
  const c = await w.call();
  await c.twilio("no-answer");
  await c.done();
  await c.stub.storeJob({ ...(await c.stub.storedJob()), brief: "Order a pizza.\nExtra cheese." });
  await c.restart();
  assert.equal((await w.api("GET", `/jobs/${c.id}`)).body.job.brief, "Order a pizza.\nExtra cheese.");
  assert.equal((await cli(["list"])).code, 0);
  const s = await w.socket(`/app/calls/${c.id}/events`, await w.signIn());
  await until("the page's data", () => s.messages.some((m) => m.type === "hello"));
  assert.equal(s.messages.find((m) => m.type === "hello").call.brief, "Order a pizza.\nExtra cheese.");
});

test("the list shows the goal", async () => {
  const c = await w.call({}, { brief: GARAGE });
  assert.equal((await w.api("GET", "/jobs?limit=100")).body.find((j) => j.id === c.id).brief, GARAGE.goal);
});

// ---- Facts that the caller wasn't given ----

test("the report lists facts that the caller wasn't given, and the CLI says to check them", async () => {
  const claim = "Two of the walls are open studs";
  for (const [unsupported_facts, expected] of [[[claim], [claim]], [[], []], [undefined, null]]) {
    const c = await w.call({ summary: () => Response.json({ choices: [{ message: { content: JSON.stringify({ outcome: "done", summary: "Done.", unsupported_facts }) } }] }) });
    await c.connect();
    await c.say("How many walls?");
    await c.twilio("completed");
    const { report } = await c.done();
    assert.deepEqual(report.unsupported_facts, expected);
    assert.match(c.reportPrompt, /unsupported_facts.*neither the brief nor an answer says/);
    const { stderr } = await cli(["report", c.id]);
    assert.equal(/check this.*may have.*Two of the walls/.test(stderr), !!expected?.length);
    assert.equal(/couldn't check whether the caller made anything up/.test(stderr), expected === null);
  }
});
