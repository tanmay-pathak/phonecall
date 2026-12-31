import assert from "node:assert/strict";
import { test } from "node:test";
import { HELLO_INSTRUCTIONS, HELLO_NOTE } from "../src/prompt.ts";
import { ended, openedCall, pause, quiet, settled, silentCall, speak, talks, w } from "./calls.mjs";
import { brief, until } from "./fakes.mjs";

// Waits here run 20 times faster: 75 ms before the hello, 250 ms after it, 1 s after an ordinary question.
const creates = (c) => c.sent.filter((m) => m.type === "response.create");
const notes = (c) => c.sent.filter((m) => m.item?.type === "function_call_output").map((m) => JSON.parse(m.item.output).note);

test("a silent pickup gets a bare hello, from instructions that don't have the request", async () => {
  const c = await silentCall({ disclose_ai: true, brief: brief({ goal: "Order a cake for Saturday." }) });
  assert.deepEqual(creates(c), [{ type: "response.create", response: { instructions: HELLO_INSTRUCTIONS } }]);
  assert.match(HELLO_INSTRUCTIONS, /two or three words.*stop.*no reason for calling/i);
  assert.doesNotMatch(HELLO_INSTRUCTIONS, /cake|Saturday/);
  assert.deepEqual(notes(c), [HELLO_NOTE]);
  // The disclosure belongs to the turn after it, which has the session's own instructions.
  assert.match(c.instructions(), /Say that you're an AI in every opening, in the same turn as why you're calling/);
});

test("someone who says hello first gets the reply that xAI starts, and no hello of its own", async () => {
  const c = await w.call();
  await c.connect();
  talks(c, true);
  await c.say("Hello?");
  talks(c, false);
  speak(c, "Hey, I'm looking to order a pizza.");
  await pause(200);
  assert.deepEqual([c.prompts(), c.cancels()], [0, 0]);
});

// The hello was asked for, and xAI is still working on it.
async function helloInProgress() {
  const c = await w.call();
  c.holdTurns = true;
  await c.connect();
  await until("the hello", () => c.prompts() === 1);
  c.voice({ type: "response.created" });
  return c;
}

test("someone who speaks before the hello is heard isn't greeted twice", async () => {
  const c = await helloInProgress();
  talks(c, true);
  await until("the cancel", () => c.cancels() === 1);
  c.voice({ type: "response.done" });
  await c.say("Hello?");
  talks(c, false);
  speak(c, "Hey, I'm looking to order a pizza.");
  await pause(300);
  assert.deepEqual([c.prompts(), c.cancels()], [1, 1]);
});

test("a hello that is already being heard isn't canceled by the Worker", async () => {
  const c = await helloInProgress();
  c.voice({ type: "response.output_audio_transcript.delta", delta: "Hi " });
  talks(c, true);
  await settled(c);
  assert.equal(c.cancels(), 0);
});

test("silence after the hello gets one more hello soon, then an ordinary wait, a goodbye and the hangup", async () => {
  const c = await silentCall();
  speak(c, "Hi there.");
  await until("the second hello", () => c.prompts() === 2, 700);
  assert.deepEqual(creates(c)[1].response, { instructions: HELLO_INSTRUCTIONS });
  speak(c, "Hello?");
  await pause(600);
  assert.equal(c.prompts(), 2);
  await until("the goodbye", () => c.prompts() === 3, 1500);
  assert.equal(creates(c)[2].response, undefined);
  await until("the voice hangup", () => c.xaiHangups, 3000);
});

test("a noise at the pickup still gets only a hello", async () => {
  const c = await w.call();
  await c.connect();
  talks(c, true);
  talks(c, false);
  await until("the hello", () => c.prompts() === 1, 1500);
  assert.deepEqual(creates(c)[0].response, { instructions: HELLO_INSTRUCTIONS });
});

test("once they have answered, a question gets the ordinary wait", async () => {
  const c = await openedCall();
  await pause(600);
  assert.equal(c.prompts(), 1);
});

test("if xAI refuses the hello's own instructions, the agent is asked again without them", async () => {
  const c = await w.call();
  c.holdTurns = true;
  await c.connect();
  await until("the hello", () => c.prompts() === 1);
  c.voice({ type: "error", error: { message: "unknown field: response.instructions" } });
  await until("the plain request", () => c.prompts() === 2, 1000);
  assert.equal(creates(c)[1].response, undefined);
  assert.deepEqual(notes(c), [HELLO_NOTE]);
});

// ---- Menus ----

const presses = (c, digits) => c.tool("send_dtmf", JSON.stringify({ digits }));
const hangUp = (c, args) => c.tool("end_call", JSON.stringify({ outcome: "not_done", other_side: "recording", goodbye: "not_yet", notes: "Ended.", ...args }));

async function hears(c, text) {
  talks(c, true);
  await c.say(text);
  talks(c, false);
}

for (const kind of ["recording", "pause"]) {
  test(`a menu in several parts is heard out with ${kind}, then the agent is asked for its choice`, async () => {
    const c = await openedCall();
    for (const part of ["For new customers, press 1.", "For billing, press 2."]) {
      await hears(c, part);
      c.voice({ type: "response.created" });
      await quiet(c, kind);
      c.voice({ type: "response.done" });
    }
    assert.equal(c.prompts(), 1);
    // 3 seconds in a real call.
    await until("the look at the whole menu", () => c.prompts() === 2, 600);
    assert.match(c.outputs().at(-1).if_recording, /heard every choice, make yours now, without a word/);
    await quiet(c, "recording");
    await pause(500);
    assert.equal(c.prompts(), 2);
  });
}

for (const [name, act] of [
  ["a keypress", (c) => presses(c, "2")],
  ["\"this call may be recorded\"", (c) => hears(c, "This call may be recorded for quality.")],
  ["a transfer notice", (c) => hears(c, "Please hold while I transfer your call.")],
]) {
  test(`the agent can't hang up just after ${name}, and stays quiet instead`, async () => {
    const c = await openedCall();
    await act(c);
    hangUp(c);
    await until("the refusal", () => c.outputs().at(-1)?.status === "not_ended");
    assert.match(c.outputs().at(-1).note, /Say nothing, and call stay_quiet with recording/);
    await pause(1500);
    assert.deepEqual([c.prompts(), c.xaiHangups, await ended(c)], [1, 0, undefined]);
  });
}

test("a call that is being put through can still end", async () => {
  // Something else was heard, like the menu's own goodbye.
  const heard = await openedCall();
  presses(heard, "2");
  await hears(heard, "We are closed. Goodbye.");
  hangUp(heard);
  await until("the voice hangup", () => heard.xaiHangups, 1000);

  // The agent said goodbye to a person who offered to transfer it.
  const person = await openedCall();
  await hears(person, "I'll transfer you to billing.");
  speak(person, "No need, thank you. Bye!", () => hangUp(person, { other_side: "person", goodbye: "this_turn" }));
  await until("the voice hangup", () => person.xaiHangups, 1500);

  const voicemail = await openedCall();
  presses(voicemail, "2");
  hangUp(voicemail, { outcome: "voicemail" });
  await until("the voice hangup", () => voicemail.xaiHangups, 1000);

  const owner = await openedCall();
  presses(owner, "2");
  await settled(owner);
  await w.mcp("phonecall_hangup", { job_id: owner.id });
  assert.equal(owner.xaiHangups, 1);
});

test("words that only sound like a transfer don't keep the call open", async () => {
  for (const text of ["Do you want me to transfer you?", "Please leave a message, this call is recorded.", "For sales, press 1. This call may be recorded."]) {
    const c = await openedCall();
    await hears(c, text);
    hangUp(c);
    await until(text, () => c.xaiHangups, 1000);
  }
});

// ---- Rules that only the prompt has ----

// These check that the voice model is told. Whether it listens takes a live call.
test("the caller is told how to open, answer, wait, admit doubt and use a menu", async () => {
  const text = (await silentCall()).instructions();
  for (const [name, rule] of [
    ["they speak first", /let them speak first, then say hi back and why you're calling in a few plain words\. No dates, sizes, addresses or other details/],
    ["after a hello", /If you've said hello, go straight to why/],
    ["a transfer to a new person", /Each new person, like after a transfer, gets the same, never longer/],
    ["a broad question", /Answer just what they asked, with one or two facts\. If it's broad, give the gist and let them ask/],
    ["a lost listener", /If they're lost, say what you want in one short sentence, simpler than before, nothing new/],
    ["\"okay\" and \"okay, um\"", /A bare "okay" hands it back to you.*"Okay, um" or half a sentence means they're thinking: `stay_quiet` with "pause"/],
    ["a profile question", /yes or no about accounts, past dealings or anything personal too: if you weren't told, you're not sure/],
    ["something that matters", /If it matters, .*call `request_input`/],
    ["a later confirmation", /If something gets confirmed later, say only that\. Promise nothing more/],
    ["a menu", /`stay_quiet` with "recording" until you've heard every choice, then `send_dtmf` one without a word/],
    ["a recorded notice", /"This call may be recorded", ringing, music or silence after a choice means you're being put through.*don't hang up/],
  ]) assert.match(text, rule, name);
});
