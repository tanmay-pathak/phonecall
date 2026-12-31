// How often the caller may ask its owner something, because each question can leave a person waiting on the line.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { startWorker, until } from "./fakes.mjs";

let w;

before(async () => {
  w = await startWorker();
});
after(async () => {
  await w?.stop();
  assert.deepEqual(w?.unexpected, [], "the Worker made a request that has no fake");
});

// Returns once the caller has had its opening turn.
async function openedCall(options) {
  const c = await w.call({}, options);
  await c.connect();
  await until("the opening", () => c.prompts() === 1);
  return c;
}

const isOutput = (callId) => (m) => m.item?.type === "function_call_output" && m.item.call_id === callId;

// Asks the owner, and returns what the tool call returned.
async function ask(c, question, retry_of) {
  const call_id = `ask-${randomUUID()}`;
  c.voice({ type: "response.function_call_arguments.done", name: "request_input", call_id, arguments: JSON.stringify({ question, retry_of }) });
  const output = await until("the tool output", () => c.sent.find(isOutput(call_id)));
  return JSON.parse(output.item.output);
}

async function answer(c, id, text) {
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: id, answer: text });
  await until("the answer", () => c.answersGiven().some((a) => a.answer === text));
}

const idsOf = async (c, type) => (await c.events()).filter((e) => e.type === type).map((e) => e.data.id);
const sent = (c) => idsOf(c, "input_request");

const timedOut = (c, question) =>
  until("the timeout notice", () => c.answersGiven().find((a) => a.question === question && /^No answer came in time/.test(a.note)));

function assertStillWaiting(result, id) {
  assert.deepEqual([result.status, result.id], ["already_sent", id]);
  assert.match(result.note, /already sent.*answer hasn't reached you yet.*Don't say anything else about it unless they talk/);
}

// The question isn't sent, and the caller gets a turn to say that the point stays open.
async function assertRefused(c, question, retry_of, reason) {
  const before = await sent(c);
  assert.deepEqual(await ask(c, question, retry_of), { status: "not_sent" });
  const carriesNote = (m) => m.item?.type === "function_call_output" && JSON.parse(m.item.output).answers?.some((a) => a.question === question && a.answer === null && reason.test(a.note));
  const at = await until("the note", () => c.sent.findIndex(carriesNote) + 1);
  const { note } = JSON.parse(c.sent[at - 1].item.output).answers.find((a) => a.question === question);
  assert.match(note, /Don't agree to it.*nothing is agreed on that part yet.*get back to them.*keep going/);
  await until("the turn", () => c.sent[at]);
  assert.equal(c.sent[at].type, "response.create");
  assert.deepEqual(await sent(c), before);
}

const NO_ANSWER = /already asked it and no answer came\. Don't ask it again/;
const TWICE = /already asked it twice\. Don't ask it again/;
const LIMIT = /no more questions can be sent on this call/;

// ---- Still waiting for an answer ----

for (const [name, question, retryOf] of [
  ["in the same words", "is eight OK", undefined],
  ["in new words with retry_of", "Should I book eight o'clock?", "q1"],
]) {
  test(`a question asked again ${name} isn't sent while the first is waiting, and doesn't use up a try`, async () => {
    const c = await openedCall({ answer_timeout: 120 });
    assert.deepEqual((({ status, id }) => [status, id])(await ask(c, "Is eight ok?")), ["sent", "q1"]);
    for (let i = 0; i < 3; i++) assertStillWaiting(await ask(c, question, retryOf), "q1");
    await pause(300);
    assert.equal(c.prompts(), 1);
    assert.deepEqual(c.answersGiven(), []);
    assert.deepEqual(await sent(c), ["q1"]);
    assert.deepEqual((await c.watch()).pending.map((q) => q.id), ["q1"]);

    await answer(c, "q1", "Blue is fine");
    assert.equal((await ask(c, question, retryOf)).id, "q2");
    await answer(c, "q2", "Still blue");
    await assertRefused(c, question, retryOf, TWICE);
  });
}

test("a question whose words match a waiting one isn't sent, even if it names an answered one", async () => {
  const c = await openedCall({ answer_timeout: 120 });
  await ask(c, "Is eight okay?");
  await answer(c, "q1", "Yes");
  await ask(c, "Is Thursday okay?");
  assertStillWaiting(await ask(c, "Is Thursday okay?", "q1"), "q2");
  assert.deepEqual(await sent(c), ["q1", "q2"]);
  // Naming the answered one doesn't block a question by itself.
  assert.equal((await ask(c, "So can I say yes to eight?", "q1")).id, "q3");
});

test("a question isn't sent again when its answer has come but the caller hasn't been given it yet", async () => {
  const c = await openedCall({ answer_timeout: 120 });
  await ask(c, "Is eight okay?");
  // The answer has to wait for the end of a turn that has already said something.
  c.voice({ type: "response.created" });
  c.voice({ type: "response.output_audio_transcript.delta", delta: "One sec, " });
  await pause(100);
  const reply = w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "Yes" });
  await until("the saved answer", async () => (await idsOf(c, "answer")).length);
  assert.deepEqual(c.answersGiven(), []);
  assertStillWaiting(await ask(c, "Is eight okay?"), "q1");
  c.voice({ type: "response.done" });
  await until("the answer", () => c.answersGiven().some((a) => a.answer === "Yes"));
  await reply;
  assert.deepEqual(await sent(c), ["q1"]);
});

test("asking again doesn't restart the wait for an answer", async () => {
  const c = await openedCall({ answer_timeout: 40 });
  await ask(c, "Is eight okay?");
  await pause(1200);
  assertStillWaiting(await ask(c, "Is eight okay?"), "q1");
  await timedOut(c, "Is eight okay?");
  const events = await c.events();
  const at = (type) => events.find((e) => e.type === type).at;
  // 40 seconds at the test's speed. A wait that started again would take 3200 ms or more.
  const waited = at("input_timeout") - at("input_request");
  assert.ok(waited >= 1900 && waited < 3000, `${waited} ms`);
  await pause(1400);
  assert.deepEqual(await idsOf(c, "input_timeout"), ["q1"]);
});

for (const [name, question, hangsUp] of [
  ["a question that is still waiting", "Is eight okay?", true],
  ["a new question", "Is Thursday okay?", false],
]) {
  test(`asking ${name} after the first end_call ${hangsUp ? "doesn't keep" : "keeps"} the call open`, async () => {
    const c = await openedCall({ answer_timeout: 120 });
    await ask(c, "Is eight okay?");
    c.tool("end_call", JSON.stringify({ outcome: "partial", other_side: "person", goodbye: "not_yet", notes: "Nothing agreed." }));
    await until("the request for a goodbye", () => c.prompts() === 2);
    await ask(c, question);
    if (hangsUp) return until("the voice hangup", () => c.xaiHangups, 3000);
    await pause(1500);
    assert.equal(c.xaiHangups, 0);
  });
}

// ---- No answer came ----

for (const [name, question, retryOf] of [
  ["in the same words", "Is eight okay?", undefined],
  ["in new words with retry_of", "Should I book eight o'clock?", "q1"],
]) {
  test(`a question that timed out isn't sent again ${name}, until a late answer comes`, async () => {
    const c = await openedCall({ answer_timeout: 10 });
    await ask(c, "Is eight okay?");
    await timedOut(c, "Is eight okay?");
    await assertRefused(c, question, retryOf, NO_ANSWER);

    await answer(c, "q1", "Blue is fine");
    assert.equal((await c.events()).find((e) => e.type === "answer").data.late, true);
    // The late answer didn't settle it, so there is one more try.
    assert.equal((await ask(c, question, retryOf)).id, "q2");
    await answer(c, "q2", "Still blue");
    await assertRefused(c, question, retryOf, TWICE);
  });
}

test("a second try that timed out isn't followed by another, whichever question it names", async () => {
  const c = await openedCall({ answer_timeout: 10 });
  await ask(c, "Is eight okay?");
  await answer(c, "q1", "Blue is fine");
  await ask(c, "Should I book eight o'clock?", "q1");
  await timedOut(c, "Should I book eight o'clock?");
  await assertRefused(c, "So is it eight or not?", "q1", NO_ANSWER);
  await assertRefused(c, "Can I say yes to eight?", "q2", NO_ANSWER);
});

// ---- Limits ----

test("an answer that doesn't settle its question allows one more try, then no more", async () => {
  const c = await openedCall();
  await ask(c, "Is eight okay?");
  await answer(c, "q1", "Blue is fine");
  assert.equal((await ask(c, "Should I book eight o'clock?", "q1")).id, "q2");
  await answer(c, "q2", "Still blue");
  await assertRefused(c, "Can I say yes to eight?", "q1", TWICE);
  await assertRefused(c, "Eight, yes or no?", "q2", TWICE);
  await assertRefused(c, "Should I book eight o'clock?", undefined, TWICE);
});

test("tries are counted for each point, so a question that touches two points once each is sent", async () => {
  const c = await openedCall();
  await ask(c, "Is eight okay?");
  await answer(c, "q1", "Blue is fine");
  await ask(c, "Is Thursday okay?");
  await answer(c, "q2", "Red is fine");
  assert.equal((await ask(c, "Is Thursday okay?", "q1")).id, "q3");
  await answer(c, "q3", "Green is fine");
  // It counts for the point that it named, not for the one it shares its words with.
  await assertRefused(c, "Can I say yes to eight?", "q1", TWICE);
  assert.equal((await ask(c, "Can I say yes to Thursday?", "q2")).id, "q4");
});

test("a call sends six questions at most, including a second try but not the ones that weren't sent", async () => {
  const c = await openedCall({ answer_timeout: 120 });
  await ask(c, "Is eight okay?");
  await answer(c, "q1", "Blue is fine");
  await ask(c, "Should I book eight o'clock?", "q1");
  await answer(c, "q2", "Still blue");
  await assertRefused(c, "Is eight okay?", undefined, TWICE);
  await ask(c, "Is Thursday okay?");
  assertStillWaiting(await ask(c, "Is Thursday okay?"), "q3");
  for (const [i, question] of ["Is extra cheese okay?", "Is a deep pan okay?", "Is cash okay?"].entries()) assert.equal((await ask(c, question)).id, `q${4 + i}`);
  await assertRefused(c, "Is a side salad okay?", undefined, LIMIT);
  assert.deepEqual(await sent(c), ["q1", "q2", "q3", "q4", "q5", "q6"]);
});

test("a new point is sent while another waits and after another timed out", async () => {
  const c = await openedCall({ answer_timeout: 10 });
  await ask(c, "Is eight okay?");
  assert.equal((await ask(c, "Is Thursday okay?")).id, "q2");
  await timedOut(c, "Is eight okay?");
  assert.equal((await ask(c, "Is cash okay?")).id, "q3");
  // A question that doesn't exist says nothing about the point.
  assert.equal((await ask(c, "Is a deep pan okay?", "q9")).id, "q4");
});

// ---- Instructions ----

test("the caller is told to check only what matters, and that every decision or acceptance does", async () => {
  const c = await openedCall({ principal: "Robin" });
  assert.match(c.instructions(), /side detail that affects no goal, decision or acceptance, say "I'm not sure" and go on\. Otherwise.*`request_input`.*Don't promise to get back to them unless `check_messages` says to\./);
  assert.match(requestInput(c).description, /can't answer or decide yourself, if the goal or a decision depends on it/);
});

test("the caller is told to name the earlier question whenever it asks about the same point", async () => {
  const c = await openedCall();
  assert.match(c.instructions(), /Any question about the same point, however worded, needs `retry_of`/);
  assert.match(requestInput(c).parameters.properties.retry_of.description, /earlier question about the same point\. Always needed.*however this one is worded/);
});

const requestInput = (c) => c.sent.find((m) => m.type === "session.update").session.tools.find((t) => t.name === "request_input");
