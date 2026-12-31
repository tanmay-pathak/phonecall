import { briefText, type ParsedBrief, parseBrief, type SentBrief } from "./brief";
import type { StartInput } from "./call-job";
import { refusedNumber } from "./numbers";
import { type Prepared, prepareBrief } from "./prepare";
import { hidesName } from "./prompt";
import { recordsByDefault } from "./recording";
import type { Env, JobEvent, Voicemail } from "./types";

export function job(env: Env, id: string) {
  return env.CALL_JOB.get(env.CALL_JOB.idFromName(id));
}

export function registry(env: Env) {
  return env.REGISTRY.get(env.REGISTRY.idFromName("main"));
}

export interface StartRequest {
  to?: string;
  brief?: unknown;
  principal?: string;
  max_minutes?: number;
  answer_timeout?: number;
  simulate?: string;
  voicemail?: string;
  voicemail_message?: string;
  listen?: boolean;
  record?: boolean;
  disclose_ai?: boolean;
}

// Older clients still send these. The caller's name and voice come only from the deployment's settings.
const IGNORED = ["as", "agent_name", "voice"];

function ignoredNote(input: object): string | undefined {
  const sent = IGNORED.filter((field) => (input as Record<string, unknown>)[field] != null);
  return sent.length ? `ignored ${sent.join(" and ")}: the caller's name and voice are the same on every call` : undefined;
}

function parseVoicemail({ voicemail: action, voicemail_message: text }: StartRequest): { voicemail?: Voicemail } | { error: string } {
  if (action !== undefined && action !== "hangup" && action !== "message") return { error: "voicemail must be hangup or message" };
  if (text === undefined) return { voicemail: action && { action } };
  if (typeof text !== "string" || !text.trim()) return { error: "voicemail_message must be text" };
  if (text.length > 1000) return { error: "voicemail_message is too long (1000 chars max)" };
  if (action === "hangup") return { error: "voicemail_message can't be used with voicemail hangup" };
  return { voicemail: { action: "message", text: text.trim() } };
}

// Words that a calling AI puts in place of a name. Said aloud, "I'm calling for a customer" gives the caller away.
const PLACEHOLDER =
  /^((an?|the|my|our|your|this|another) )?((new|regular|potential|prospective|private|valued|existing) )*(customer|client|guest|patient|user|person|individual|owner|homeowner|principal|caller|buyer|friend|boss|member|account holder|business|company|someone|somebody|anyone|me|myself|us|name|none|unknown|anonymous|n\/?a|tbd)s?( else| of (mine|ours|yours))?\W*$/i;
// "a hungry diner", but not "An Nguyen".
const DESCRIPTION = /^([Aa]n?|[Ss]ome|[Oo]ne of) [a-z]/;

type Refused = { error: string; status: number };
type Read = { call: Omit<StartInput, "id" | "origin" | "brief" | "original" | "preparations">; sent: SentBrief; parsed: ParsedBrief; hiddenName: boolean };

// Reads a request without starting anything, and reports everything that is wrong with it at once.
function readRequest(env: Env, input: StartRequest, numberNeeded: boolean): Read | Refused {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { error: "send a JSON object with a brief", status: 400 };
  const problems: string[] = [];
  const simulate = typeof input.simulate === "string" && input.simulate.trim() ? input.simulate.trim() : undefined;
  // A simulated call goes to xAI's SIP address and never to a phone number, so there is none to check.
  const refused = simulate || (!numberNeeded && input.to === undefined) ? null : refusedNumber(input.to);
  if (refused) problems.push(refused);
  if (simulate && !env.SIM_NUMBER) problems.push("simulated calls need a SIM_NUMBER; run npm run setup again with simulation on");
  const principal = typeof input.principal === "string" ? input.principal.trim().replace(/\s+/g, " ") : "";
  if (input.principal != null && typeof input.principal !== "string") problems.push("for: who is the call for? Send their name as text, or leave it out.");
  else if (PLACEHOLDER.test(principal) || DESCRIPTION.test(principal)) problems.push(`for: who exactly is the call for? "${principal}" isn't a name. Give their real name, or leave it out.`);
  const parsed = parseBrief(input.brief);
  if ("problems" in parsed) problems.push(...parsed.problems);
  const hiddenName = "brief" in parsed && !!principal && parsed.brief.private.some((text) => hidesName(text, principal));
  if (hiddenName && "brief" in parsed && names(parsed.brief, principal)) problems.push(`private: "${principal}" is also in a part that the caller may share. Is the name private or not? Keep it in one place.`);
  if (!Number.isFinite(Number(input.max_minutes ?? 10))) problems.push("max_minutes must be a number");
  for (const name of ["listen", "record", "disclose_ai"] as const) if (input[name] !== undefined && typeof input[name] !== "boolean") problems.push(`${name} must be true or false`);
  const voicemail = parseVoicemail(input);
  if ("error" in voicemail) problems.push(voicemail.error);
  if ("problems" in parsed || "error" in voicemail || problems.length)
    return { error: problems.length === 1 ? problems[0] : `answer these ${problems.length} points and try again. No call was placed.\n${problems.map((p) => `- ${p}`).join("\n")}`, status: 400 };
  return {
    call: {
      to: simulate ? "simulated" : (input.to ?? ""),
      principal: principal || undefined,
      maxMinutes: input.max_minutes,
      answerTimeoutSec: input.answer_timeout,
      simulate,
      voicemail: voicemail.voicemail,
      discloseAi: input.disclose_ai,
      listen: input.listen ?? env.LISTEN?.toLowerCase() !== "off",
      record: input.record ?? recordsByDefault(env.RECORD, simulate ? null : (input.to ?? "")),
    },
    sent: input.brief as SentBrief,
    parsed,
    hiddenName,
  };
}

const names = ({ who, goal, done, facts, questions }: ParsedBrief["brief"], name: string) =>
  ` ${[who, goal, done, ...facts.map((f) => f.detail), ...questions].join(" ").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `.includes(` ${name.toLowerCase()} `);

type Ready = Extract<Prepared, { brief: unknown }> & { warnings: string[] };

async function prepare(env: Env, { call, sent, parsed, hiddenName }: Read): Promise<Ready | Refused> {
  const result = await prepareBrief(env, sent, parsed, call.principal, hiddenName);
  if ("problem" in result) return { error: result.problem, status: 400 };
  return { ...result, warnings: [...parsed.warnings, ...(result.prepared ? [] : ["the brief couldn't be prepared, so the caller reads it as you sent it"])] };
}

// Never touches a job or the registry, so it can't start a call or reserve minutes.
export async function checkRequest(env: Env, input: StartRequest): Promise<{ brief: string; unknowns: string[]; warnings: string[] } | Refused> {
  const read = readRequest(env, input, false);
  if ("error" in read) return read;
  const ready = await prepare(env, read);
  return "error" in ready ? ready : { brief: briefText(ready.brief), unknowns: ready.brief.unknowns, warnings: ready.warnings };
}

export async function startJob(env: Env, origin: string, input: StartRequest): Promise<{ job_id: string; recording: boolean; unknowns: string[]; note?: string; warnings?: string[] } | Refused> {
  const read = readRequest(env, input, true);
  if ("error" in read) return read;
  const ready = await prepare(env, read);
  if ("error" in ready) return ready;
  const id = `job_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const result = await job(env, id).start({ id, origin, ...read.call, brief: ready.brief, original: read.sent, preparations: ready.attempts });
  if ("error" in result) return { error: result.error, status: result.status ?? 502 };
  return { job_id: id, recording: result.recording, unknowns: ready.brief.unknowns, note: ignoredNote(input), ...(ready.warnings.length && { warnings: ready.warnings }) };
}

// Waits until the agent has a question, the call is over, or the deadline passes.
export async function waitForTurn(env: Env, jobId: string, after: number, timeoutMs: number) {
  const stub = job(env, jobId);
  const deadline = Date.now() + timeoutMs;
  const lines: string[] = [];
  let cursor = after;
  for (;;) {
    const r = await stub.watch(cursor, Math.max(0, Math.min(deadline - Date.now(), 25_000)));
    if (!r) return null;
    for (const e of r.events as unknown as JobEvent[]) {
      const line = describe(e);
      if (line) lines.push(line);
    }
    cursor = r.cursor;
    if (r.pending.length) return { type: "input_request", job_id: jobId, question_id: r.pending[0].id, question: r.pending[0].question, cursor, progress: lines };
    if (r.status === "done") return { type: "done", job_id: jobId, report: r.report, cursor, progress: lines };
    if (Date.now() >= deadline) return { type: "running", job_id: jobId, status: r.status, cursor, progress: lines };
  }
}

export function describe(e: JobEvent): string | null {
  const d = e.data as Record<string, any>;
  switch (e.type) {
    case "status":
      return `· ${d.status}${d.reason ? ` (${d.reason})` : ""}`;
    case "said":
      return `${d.who === "agent" ? "agent" : "them"}: ${d.text}`;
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
      return `· agent hung up: ${d.outcome}${d.message_left === undefined ? "" : d.message_left ? ", left a message" : ", no message left"}`;
    case "recording":
      return `· ${recordingNote(d)}`;
    case "error":
      return `! ${d.message}`;
    default:
      return null;
  }
}

function recordingNote(d: Record<string, any>): string {
  if (d.state === "on") return "recording the call's audio";
  if (d.state === "incomplete") return "some audio is missing from the recording";
  return `someone objected to the recording. It stopped, and ${d.deleted ? "its audio was deleted" : "its audio will be deleted"}`;
}
