// What the call tests share. Each test file is its own process, so importing this gives it its own Worker, `w`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { Response, startWorker, TOKEN, until } from "./fakes.mjs";

const CLI = fileURLToPath(new URL("../cli/phonecall.mjs", import.meta.url));
export let w;

before(async () => {
  w = await startWorker();
});
after(async () => {
  await w?.stop();
  assert.deepEqual(w?.unexpected, [], "the Worker made a request that has no fake");
});

export async function finishedCall() {
  const c = await w.call();
  await c.connect();
  await c.say("Your pizza will be ready at seven.");
  await c.twilio("completed", { CallDuration: "42" });
  await c.done();
  return c;
}

// The CLI as a user runs it, against the local Worker. Killed if it doesn't exit by itself.
export async function cli(...args) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, PHONECALL_URL: w.url, PHONECALL_TOKEN: TOKEN }, timeout: 5000 });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const [code, signal] = await new Promise((resolve) => child.on("close", (...exit) => resolve(exit)));
  return { code, signal, stdout, stderr };
}

export function summary(text) {
  return Response.json({ choices: [{ message: { content: JSON.stringify({ outcome: "done", summary: text }) } }] });
}

export async function askingCall(options) {
  const c = await w.call({}, options);
  await c.connect();
  c.tool("request_input", JSON.stringify({ question: "Is eight okay?" }));
  await until("the question", async () => (await c.watch()).pending.length);
  return c;
}

export const endCall = (c, args) => c.tool("end_call", JSON.stringify({ outcome: "done", other_side: "person", notes: "Ordered.", ...args }));

// One turn in which the agent speaks and its audio finishes playing.
export function speak(c, transcript, act = () => {}) {
  c.voice({ type: "response.created" });
  c.voice({ type: "output_audio_buffer.started" });
  c.voice({ type: "response.output_audio_transcript.done", transcript });
  act();
  c.voice({ type: "response.done" });
  c.voice({ type: "output_audio_buffer.stopped" });
}

export const talks = (c, on) => c.voice({ type: `input_audio_buffer.speech_${on ? "started" : "stopped"}` });

// Long enough for any quiet timer except pause, hold and recording.
export const pause = (ms = 700) => new Promise((resolve) => setTimeout(resolve, ms));

export async function openedCall(options) {
  const c = await w.call({}, options);
  await c.connect();
  await until("the opening", () => c.prompts() === 1);
  return c;
}

export async function quiet(c, kind) {
  const before = c.outputs().length;
  c.tool("stay_quiet", JSON.stringify({ kind }));
  await until("the tool output", () => c.outputs().length > before);
}

export const answerQ1 = (c, answer = "Yes") => w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer });

// Returns once the Worker knows that they are talking. Works once per call.
export async function startTalking(c) {
  c.voice({ type: "input_audio_buffer.speech_started" });
  await until("the speech", async () => (await c.events()).some((e) => e.data.timing === "first_speech_heard"));
}

export async function waitingCall(options) {
  const c = await askingCall(options);
  await until("the opening", () => c.prompts() === 1);
  return c;
}

export const ended = async (c) => (await c.events()).find((e) => e.type === "end_call")?.data;
