import assert from "node:assert/strict";
import { test } from "node:test";
import { answerQ1, askingCall, cli, endCall, openedCall, pause, quiet, startTalking, w, waitingCall } from "./calls.mjs";
import { startWorker, until } from "./fakes.mjs";

// ---- Staying quiet ----

test("a quiet turn gets an output but no prompt to speak, and later turns still work", async () => {
  const c = await openedCall();
  await quiet(c, "hold");
  await pause();
  assert.equal(c.prompts(), 1);
  await c.say("Sorry about that, what can I get you?");
  c.voice({ type: "response.created" });
  c.voice({ type: "response.output_audio_transcript.done", transcript: "A large pepperoni, please." });
  c.voice({ type: "response.done" });
  await until("the agent's line", async () => (await c.events()).some((e) => e.data.text === "A large pepperoni, please."));
  c.tool("no_such_tool", "{}");
  await until("a prompt to speak", () => c.prompts() === 2);
  const line = "· staying quiet, waiting for a person";
  assert.ok((await w.mcp("phonecall_watch", { job_id: c.id, timeout_seconds: 1 })).progress.includes(line));
  await c.twilio("completed");
  await c.done();
  assert.ok((await cli("watch", c.id)).stderr.includes(line));
});

test("a few words in the same turn as a quiet turn are kept, and don't lead to another prompt", async () => {
  const c = await openedCall();
  await c.say("I'll have to check, could you hold on?");
  c.voice({ type: "response.created" });
  c.voice({ type: "response.output_audio_transcript.done", transcript: "Sure, take your time." });
  await quiet(c, "hold");
  c.voice({ type: "response.done" });
  await pause(1200);
  assert.equal(c.prompts(), 1);
  assert.ok((await c.events()).some((e) => e.data.text === "Sure, take your time."));
});

test("the caller is told to answer a person who asks it to hold, once, and otherwise to stay silent", async () => {
  const c = await openedCall();
  assert.match(c.instructions(), /Holding: when a person asks for a moment.*"sure, take your time" and call `stay_quiet` with "hold" in that same turn.*once per hold, then stay silent\. Any words to you, even just "yeah, please", mean they're back, unless they need more time: answer right away/);
  assert.match(c.instructions(), /Unfinished sentences:.*"uh, that would be".*say nothing/);
  const { tools } = c.sent.find((m) => m.type === "session.update").session;
  assert.match(tools.find((t) => t.name === "stay_quiet").description, /no words before or after it, except.*a person asks you to hold/);
});

test("the agent is prompted once if nothing happens after a quiet turn", async () => {
  for (const waitingFor of ["beep", "pause"]) {
    const c = await openedCall();
    await quiet(c, waitingFor);
    await until("the prompt", () => c.prompts() === 2);
    assert.match(c.outputs().at(-1).if_person, waitingFor === "beep" ? /^Say "Hello\?"$/ : /you there/);
    await pause();
    assert.equal(c.prompts(), 2);
  }
});

test("a quiet turn without a known reason waits for a person", async () => {
  const c = await openedCall();
  for (const args of ["{}", '{"kind":"toString"}', "nonsense"]) c.tool("stay_quiet", args);
  await until("the events", async () => (await c.events()).filter((e) => e.type === "quiet" && e.data.waiting_for === "a_person").length === 3);
  await until("the prompt", () => c.prompts() === 2, 6000);
  assert.match(c.outputs().at(-1).if_recording, /stay_quiet with recording/);
});

for (const [name, interrupt] of [
  ["they start speaking", (c) => c.voice({ type: "input_audio_buffer.speech_started" })],
  [
    "they speak and stop again",
    (c) => {
      c.voice({ type: "input_audio_buffer.speech_started" });
      c.voice({ type: "input_audio_buffer.speech_stopped" });
    },
  ],
  [
    "the agent answers by itself",
    (c) => {
      c.voice({ type: "response.created" });
      c.voice({ type: "response.done" });
    },
  ],
  ["the agent ends the call", (c) => endCall(c, { other_side: "recording" })],
  ["a hangup is requested", (c) => w.mcp("phonecall_hangup", { job_id: c.id })],
]) {
  test(`the agent isn't prompted after a quiet turn once ${name}`, async () => {
    const c = await openedCall();
    await quiet(c, "beep");
    await interrupt(c);
    await pause();
    assert.equal(c.prompts(), 1);
  });
}

test("staying quiet after ending the call changes nothing", async () => {
  const c = await openedCall();
  endCall(c, { other_side: "recording" });
  await quiet(c, "beep");
  await until("the voice hangup", () => c.xaiHangups);
  await pause();
  assert.deepEqual([c.prompts(), c.xaiHangups], [1, 1]);
});

test("an answer to a question asked before a quiet turn reaches the voice agent", async () => {
  const c = await askingCall();
  await until("the opening", () => c.prompts() === 1);
  await quiet(c, "hold");
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "Yes" });
  await until("the answer", () => c.answersGiven().some((a) => a.answer === "Yes"));
  assert.equal(c.prompts(), 2);
});

test("an answer that arrives while the agent is choosing to stay quiet is delivered after that turn", async () => {
  const c = await askingCall();
  await until("the opening", () => c.prompts() === 1);
  c.voice({ type: "response.created" });
  await quiet(c, "hold");
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "Yes" });
  await pause(200);
  assert.deepEqual(c.answersGiven(), []);
  c.voice({ type: "response.done" });
  await until("the answer", () => c.answersGiven().some((a) => a.answer === "Yes"));
  assert.equal(c.prompts(), 2);
});

const cancels = (c) => c.sent.filter((m) => m.type === "response.cancel").length;

test("an answer that arrives while they talk is there before the agent's next turn, and isn't prompted for again", async () => {
  const c = await waitingCall();
  await startTalking(c);
  await answerQ1(c);
  await until("the answer", () => c.answersGiven().some((a) => a.answer === "Yes"));
  assert.match(c.outputs().at(-1).note, /never say that you're still checking.*moved on/);
  assert.equal(c.prompts(), 1);
  c.voice({ type: "input_audio_buffer.speech_stopped" });
  c.voice({ type: "response.created" });
  c.voice({ type: "response.output_audio_transcript.done", transcript: "Okay, eight works." });
  c.voice({ type: "response.done" });
  // Less than the wait for their response to it.
  await pause(150);
  assert.deepEqual([c.prompts(), cancels(c), c.answersGiven().length], [1, 0, 1]);
});

test("an answer that arrives during a noise that xAI doesn't reply to still gets its own turn", async () => {
  const c = await waitingCall();
  await startTalking(c);
  await answerQ1(c);
  c.voice({ type: "input_audio_buffer.speech_stopped" });
  await until("the prompt", () => c.prompts() === 2);
  await pause();
  assert.deepEqual([c.prompts(), c.answersGiven().length], [2, 1]);
});

test("an answer that arrives just after a turn started replaces that turn before it says anything", async () => {
  const c = await waitingCall();
  c.voice({ type: "response.created" });
  await pause(50);
  await answerQ1(c);
  await until("the cancel", () => cancels(c) === 1);
  c.voice({ type: "response.done" });
  await until("the prompt", () => c.prompts() === 2);
  assert.deepEqual([cancels(c), c.answersGiven().length], [1, 1]);
});

test("an answer that arrives between their last word and the reply to it isn't lost or prompted for twice", async (t) => {
  // At normal speed, because the gap is too short to hit otherwise.
  const slow = await startWorker({ speed: 1 });
  t.after(() => slow.stop());
  const c = await slow.call();
  await c.connect();
  c.tool("request_input", JSON.stringify({ question: "Is eight okay?" }));
  await until("the opening", () => c.prompts() === 1);
  await startTalking(c);
  c.voice({ type: "input_audio_buffer.speech_stopped" });
  await pause(50);
  // The reply itself waits to see whether the answer gets used.
  const reply = slow.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "Yes" });
  await until("the saved answer", async () => (await c.events()).some((e) => e.type === "answer"));
  c.voice({ type: "response.created" });
  await until("the cancel", () => cancels(c) === 1);
  assert.deepEqual([c.prompts(), c.answersGiven().length], [1, 0]);
  c.voice({ type: "response.done" });
  await until("the prompt", () => c.prompts() === 2);
  assert.equal(c.answersGiven().length, 1);
  await reply;
});

test("an answer still gets through if xAI never confirms the canceled turn", async () => {
  const c = await waitingCall();
  c.voice({ type: "response.created" });
  await pause(50);
  await answerQ1(c);
  await until("the prompt", () => c.prompts() === 2);
  assert.equal(c.answersGiven().length, 1);
});

test("a turn that is already speaking isn't cut off by an answer", async () => {
  const c = await waitingCall();
  c.voice({ type: "response.created" });
  c.voice({ type: "response.output_audio_transcript.delta", delta: "Sure, " });
  await pause(50);
  await answerQ1(c);
  await pause(200);
  assert.deepEqual([cancels(c), c.answersGiven().length], [0, 0]);
  c.voice({ type: "response.done" });
  await until("the prompt", () => c.prompts() === 2);
  assert.equal(c.answersGiven().length, 1);
});

test("an answer that arrives while they talk over the agent is there before its next turn", async () => {
  const c = await waitingCall();
  c.voice({ type: "response.created" });
  c.voice({ type: "response.output_audio_transcript.delta", delta: "Sure, " });
  await startTalking(c);
  await answerQ1(c);
  c.voice({ type: "response.done" });
  await until("the answer", () => c.answersGiven().length === 1);
  assert.deepEqual([c.prompts(), cancels(c)], [1, 0]);
});

test("checking for messages after an answer has arrived doesn't claim that there is none", async () => {
  const c = await waitingCall();
  c.tool("check_messages", "{}");
  await until("the first check", () => /No answer yet/.test(c.outputs().at(-1)?.note));
  assert.equal(c.prompts(), 1);
  await startTalking(c);
  await answerQ1(c);
  c.voice({ type: "input_audio_buffer.speech_stopped" });
  c.voice({ type: "response.created" });
  c.tool("check_messages", "{}");
  c.voice({ type: "response.done" });
  await until("the second check", () => /already have every answer/.test(c.outputs().at(-1).note));
  await until("a turn that uses the answer", () => c.prompts() === 2);
  // Checking again can't start a loop.
  c.voice({ type: "response.created" });
  c.tool("check_messages", "{}");
  c.voice({ type: "response.done" });
  await pause();
  assert.equal(c.prompts(), 2);
});
