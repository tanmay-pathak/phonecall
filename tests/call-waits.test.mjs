import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { answerQ1, openedCall, pause, quiet, speak, talks, waitingCall } from "./calls.mjs";
import { brief, until } from "./fakes.mjs";

// ---- Waiting for a person ----

// Waits here run 20 times faster: 1 s after a question, 1.5 s after half a sentence, 4.5 s in a hold.
for (const [kind, quietFor] of [["pause", 1200], ["hold", 3800]]) {
  test(`a person gets ${kind === "hold" ? "90 seconds after asking for a moment" : "30 seconds to finish a sentence"}, and the first check is a short hello`, async () => {
    const c = await openedCall();
    if (kind === "hold") speak(c, "Sure, take your time.", () => c.tool("stay_quiet", JSON.stringify({ kind })));
    else {
      talks(c, true);
      await c.say("Uh, that would be");
      talks(c, false);
      c.voice({ type: "response.created" });
      await quiet(c, kind);
      c.voice({ type: "response.done" });
    }
    await pause(quietFor);
    assert.deepEqual([c.prompts(), c.xaiHangups], [1, 0]);
    await until("the check", () => c.prompts() === 2, 2500);
    const { if_person, if_recording } = c.outputs().at(-1);
    assert.match(if_person, /^Say hello again.*words you haven't used yet\. Nothing else\.$/);
    assert.match(if_recording, /without a word/);
  });
}

test("a person who comes back from a hold goes on with the call, and later questions get the ordinary wait", async () => {
  const c = await openedCall();
  speak(c, "Sure, take your time.", () => c.tool("stay_quiet", JSON.stringify({ kind: "hold" })));
  talks(c, true);
  talks(c, false);
  speak(c, "Got it. When could you start?");
  talks(c, true);
  talks(c, false);
  speak(c, "And how long would it take?");
  await pause(700);
  assert.equal(c.prompts(), 1);
  await until("the check", () => c.prompts() === 2, 800);
});

test("a quick question during a hold doesn't shorten it", async () => {
  const c = await openedCall();
  speak(c, "Sure, take your time.", () => c.tool("stay_quiet", JSON.stringify({ kind: "hold" })));
  talks(c, true);
  await c.say("Is this like a robot?");
  talks(c, false);
  speak(c, "I'm an AI, I'm just calling for Robin.");
  await pause(3500);
  assert.equal(c.prompts(), 1);
});

test("a person who picks up after a recording gets a person's wait, and a dead line still ends", async () => {
  const c = await openedCall();
  await quiet(c, "recording");
  talks(c, true);
  await c.say("Hello, front desk.");
  talks(c, false);
  speak(c, "Hi, this is Alex, I'm calling for Robin about a table.");
  await until("the check", () => c.prompts() === 2, 1500);
  await until("the voice hangup", () => c.xaiHangups, 4000);
});

test("a hold that nobody comes back from ends in bounded time, whether the agent waits or speaks", async () => {
  const c = await openedCall();
  await quiet(c, "hold");
  await until("the first check", () => c.prompts() === 2, 6000);
  speak(c, "Hello, you there?");
  await until("the second check", () => c.prompts() === 3, 6000);
  assert.equal(c.xaiHangups, 0);
  await quiet(c, "hold");
  await until("the goodbye", () => c.prompts() === 4, 6000);
  assert.match(c.outputs().at(-1).if_person, /nothing's set yet.*thank them, say bye and call end_call/);
  await until("the voice hangup", () => c.xaiHangups, 3000);
});

// The agent said that they can take their time, and then they say something.
async function heldCall(words) {
  const c = await openedCall();
  speak(c, "Sure, take your time.", () => c.tool("stay_quiet", JSON.stringify({ kind: "hold" })));
  talks(c, true);
  if (words) await c.say(words);
  talks(c, false);
  return c;
}

for (const kind of ["hold", "pause"]) {
  test(`someone who comes back from a hold isn't left in silence if the agent stays quiet with ${kind}`, async () => {
    const c = await heldCall("Yeah, please.");
    c.voice({ type: "response.created" });
    await quiet(c, kind);
    c.voice({ type: "response.done" });
    // 2 seconds in a real call.
    await until("another look at what they said", () => c.prompts() === 2, 600);
    assert.match(c.outputs().at(-1).if_person, /last words were for you, answer them now.*asked for time, spoke to someone else or stopped halfway, call stay_quiet without a word/);
    // It only gets one. If it stays quiet again, the ordinary wait goes on.
    await quiet(c, kind);
    await pause();
    assert.equal(c.prompts(), 2);
  });
}

test("a transcript that comes after the agent chose to stay quiet still counts as coming back", async () => {
  const c = await heldCall();
  c.voice({ type: "response.created" });
  await quiet(c, "hold");
  c.voice({ type: "response.done" });
  await c.say("Yeah, please.");
  await until("another look at what they said", () => c.prompts() === 2, 600);
});

for (const [name, words, kind] of [["a remark to someone else", "Can you check the back shelf?", "pause"], ["hold music", "La la la, thank you for holding.", "recording"]]) {
  test(`someone who comes back after ${name} isn't left in silence`, async () => {
    const c = await heldCall(words);
    c.voice({ type: "response.created" });
    await quiet(c, kind);
    c.voice({ type: "response.done" });
    talks(c, true);
    await c.say("Yeah, please.");
    talks(c, false);
    const before = c.prompts();
    c.voice({ type: "response.created" });
    await quiet(c, "hold");
    c.voice({ type: "response.done" });
    await until("another look at what they said", () => c.prompts() > before, 600);
    assert.match(c.outputs().at(-1).if_person, /last words were for you, answer them now/);
  });
}

for (const [name, words, kind] of [["hold music", "La la la, thank you for holding.", "recording"], ["a noise without words", undefined, "hold"]]) {
  test(`${name} during a hold doesn't make the agent speak`, async () => {
    const c = await heldCall(words);
    c.voice({ type: "response.created" });
    await quiet(c, kind);
    c.voice({ type: "response.done" });
    await pause();
    assert.equal(c.prompts(), 1);
  });
}

for (const [name, act] of [
  ["a noise that gets no reply", (c) => (talks(c, true), talks(c, false))],
  ["a turn without words or tools", (c) => (c.voice({ type: "response.created" }), c.voice({ type: "response.done" }))],
]) {
  test(`a line that goes dead after ${name} is hung up`, async () => {
    const c = await openedCall();
    act(c);
    await until("the voice hangup", () => c.xaiHangups, 8000);
  });
}

test("no note about a silence describes it, because the agent could read that aloud", async () => {
  const { WAITS } = await import("../src/waits.ts");
  const { callerTools, QUIET_KINDS, silenceNote } = await import("../src/prompt.ts");
  const notes = Object.keys(WAITS).flatMap((wait) => [false, true].flatMap((last) => Object.values(silenceNote(wait, last))));
  for (const note of notes) assert.doesNotMatch(note, /still (there|on the line)|haven't replied|been quiet|check (in|if)|silence|waiting/i);
  const stayQuiet = callerTools({ principal: "Robin", principalGiven: true, brief: brief() }).find((t) => t.name === "stay_quiet");
  assert.deepEqual(stayQuiet.parameters.properties.kind.enum, Object.keys(QUIET_KINDS));
  assert.doesNotMatch(JSON.stringify(stayQuiet), /waiting/i);
});

test("no note or tool gives the caller a finished line to repeat, and its examples aren't in its notes", async () => {
  const prompt = await import("../src/prompt.ts");
  const job = { agentName: "Alex", principal: "Robin", principalGiven: true, brief: brief() };
  const notes = [prompt.ANSWER_NOTE, prompt.NO_ANSWER_NOTE, prompt.ALREADY_SENT_NOTE, ...Object.values(prompt.NOT_SENT_NOTES), prompt.RECAP_NOTE, prompt.HOLD_NOTE, prompt.GOODBYE_NOTE, prompt.GOODBYE_SAID_NOTE];
  for (const text of [...notes, ...prompt.callerTools(job).map((t) => t.description ?? "")]) assert.doesNotMatch(text, /["“][A-Za-z][^"”]* [^"”]*["”]/);
  const text = prompt.callerInstructions(job);
  assert.doesNotMatch(text, /let me check on that/);
  assert.match(text, /A bare "okay" hands it back to you: take the request a step further/);
  assert.match(text, /These show the manner only\. NEVER reuse their lines:/);
  assert.match(text, /NEVER say the same sentence twice in a call/);
});

test("the caller's prompt stays at most half as long as the one it replaced", async () => {
  const { callerInstructions } = await import("../src/prompt.ts");
  const table = JSON.parse(readFileSync(new URL("../docs/briefs/table.json", import.meta.url), "utf8"));
  assert.ok(callerInstructions({ agentName: "Alex", principal: "Robin", principalGiven: true, brief: table }).length <= 4068);
});

test("a wait that the agent chose isn't cut short when its transcript ends after the tool call", async () => {
  const c = await openedCall();
  c.voice({ type: "response.created" });
  c.voice({ type: "response.output_audio_transcript.delta", delta: "Sure, take your time." });
  await quiet(c, "hold");
  c.voice({ type: "response.output_audio_transcript.done", transcript: "Sure, take your time." });
  c.voice({ type: "response.done" });
  await pause(1000);
  assert.equal(c.prompts(), 1);
});

test("a line that has gone silent is hung up, even if the agent never ends the call", async () => {
  const c = await openedCall();
  for (let i = 0; i < 8 && !c.xaiHangups; i++) {
    const before = c.prompts();
    speak(c, "Hello, are you there?");
    await until("a prompt or the hangup", () => c.prompts() > before || c.xaiHangups, 3000);
  }
  assert.equal(c.xaiHangups || (await until("the voice hangup", () => c.xaiHangups, 3000)), 1);
});

test("an answer from the brief that nobody responds to leads to a prompt too, but not while a question is open", async () => {
  const c = await openedCall();
  speak(c, "No allergies.");
  await pause(700);
  assert.equal(c.prompts(), 1);
  await until("the check", () => c.prompts() === 2, 800);

  const asking = await waitingCall();
  speak(asking, "Sorry, still checking, one sec.");
  await pause(1500);
  assert.equal(asking.prompts(), 1);
});

for (const [name, respond] of [
  ["they respond", (c) => (talks(c, true), talks(c, false))],
  ["the agent chose to wait", (c) => c.tool("stay_quiet", JSON.stringify({ kind: "hold" }))],
]) {
  test(`there is no prompt to wrap up after an answer once ${name}`, async () => {
    const c = await waitingCall();
    await answerQ1(c);
    await until("the prompt with the answer", () => c.prompts() === 2);
    speak(c, "Yeah, eight works.");
    respond(c);
    await pause(600);
    assert.equal(c.prompts(), 2);
  });
}
