import assert from "node:assert/strict";
import { test } from "node:test";
import { answerQ1, askingCall, cli, speak, w, waitingCall } from "./calls.mjs";
import { until } from "./fakes.mjs";

// ---- Questions ----

test("an answered question reaches the voice agent", async () => {
  const c = await askingCall();
  const turn = await w.mcp("phonecall_watch", { job_id: c.id });
  assert.deepEqual([turn.type, turn.question_id, turn.question], ["input_request", "q1", "Is eight okay?"]);
  const reply = w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "Yes" });
  await until("the answer", () => c.answersGiven().some((a) => a.answer === "Yes"));
  speak(c, "Yes, eight works.");
  assert.deepEqual(await reply, { ok: true, delivered: true });
  assert.equal((await c.watch()).pending.length, 0);
  assert.match((await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "No" })).error, /already answered/);
});

for (const [name, via, reply] of [
  ["the web app", "web", async (c, body) => w.browse("POST", `/app/calls/${c.id}/reply`, { cookie: await w.signIn(), body })],
  ["the HTTP API", "api", (c, body) => c.api("POST", `/jobs/${c.id}/reply`, body)],
  ["the CLI", "api", (c, body) => cli("reply", c.id, body.question_id, body.answer)],
  ["MCP", "mcp", (c, body) => w.mcp("phonecall_reply", { job_id: c.id, ...body })],
]) {
  test(`an answer from ${name} is saved with its route, and isn't passed on as the owner's words`, async () => {
    const c = await askingCall({ principal: "Robin" });
    await reply(c, { question_id: "q1", answer: "Eight works" });
    await until("the answer", () => c.answersGiven().length);
    assert.deepEqual(c.answersGiven(), [{ question: "Is eight okay?", answer: "Eight works" }]);
    assert.equal((await c.events()).find((e) => e.type === "answer").data.via, via);
    assert.doesNotMatch(JSON.stringify(c.outputs()), /Robin/);
    await c.say("Great, see you then.");
    await c.twilio("completed");
    await c.done();
    assert.match(c.reportPrompt, /may come from Robin or from another assistant, so don't say that Robin thinks, said, checked or did something unless the answer says so:\n- Is eight okay\? → Eight works/);
  });
}

test("the caller is told that an answer may not come from its owner", async () => {
  const c = await w.call({}, { principal: "Robin" });
  await c.connect();
  assert.match(c.instructions(), /Don't say that Robin thinks, said, checked or did something unless the answer says so/);
  assert.doesNotMatch(JSON.stringify(c.sent.find((m) => m.type === "session.update").session), /Robin's answer/);
});

test("a question times out, and a late answer still reaches the voice agent", async () => {
  const c = await askingCall({ answer_timeout: 10 });
  await until("the timeout", async () => (await c.events()).some((e) => e.type === "input_timeout"));
  await until("the timeout notice", () => c.answersGiven().some((a) => a.answer === null));
  assert.equal((await c.watch()).pending.length, 0);
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "Yes" });
  await until("the late answer", () => c.answersGiven().some((a) => a.answer === "Yes"));
  assert.equal((await c.events()).find((e) => e.type === "answer").data.late, true);
});

test("every answer arrives with a reminder that it covers only its question", async () => {
  const c = await askingCall();
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "Yes" });
  await until("the pushed answer", () => c.answersGiven().length === 1);
  const reminder = /covers only what its question asked.*request_input/;
  assert.match(c.outputs().at(-1).note, reminder);

  // An answer that arrives while they talk waits until the agent collects it.
  c.voice({ type: "input_audio_buffer.speech_started" });
  c.tool("request_input", JSON.stringify({ question: "Is Thursday okay?" }));
  await until("the second question", async () => (await c.watch()).pending.length === 1);
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q2", answer: "No" });
  c.tool("check_messages", "{}");
  await until("the collected answer", () => c.answersGiven().length === 2);
  assert.match(c.outputs().at(-1).note, reminder);
});

test("a question that gets no answer tells the agent not to agree, and isn't presented as an approval", async () => {
  const c = await askingCall({ answer_timeout: 10 });
  await until("the timeout notice", () => c.answersGiven().length === 1);
  assert.match(c.answersGiven()[0].note, /Don't agree to it.*nothing is agreed on that part yet.*get back to them/);
  assert.equal(c.outputs().at(-1).note, undefined);
});

test("the caller is told to ask before it accepts anything that the brief or an answer doesn't allow", async () => {
  const c = await w.call({}, { principal: "Robin" });
  await c.connect();
  const critical = c.instructions().slice(c.instructions().indexOf("## CRITICAL INSTRUCTIONS"));
  assert.match(critical, /Agree only to what the brief or a clear answer allows.*day, time or price, extra work or a substitute.*`request_input`.*covers only what you asked/);
  assert.match(critical, /may ask what else they have/);
});

test("a point can be asked about twice, and a third time isn't sent to the owner", async () => {
  const c = await waitingCall();
  const ask = (question, retry_of) => c.tool("request_input", JSON.stringify({ question, retry_of }));
  const sent = async () => (await c.events()).filter((e) => e.type === "input_request").map((e) => e.data.id);
  await answerQ1(c, "Blue is fine");
  await until("the answer", () => c.answersGiven().length === 1);
  assert.match(c.outputs().at(-1).note, /doesn't clearly settle.*isn't a yes.*once more in different words.*get back to them/);
  ask("Should I book eight o'clock?", "q1");
  await until("the second try", async () => (await sent()).length === 2);
  assert.equal(c.outputs().at(-1).id, "q2");
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q2", answer: "Blue is fine" });
  await until("the second answer", () => c.answersGiven().length === 2);
  // Whichever earlier question it names.
  for (const [i, id] of ["q1", "q2"].entries()) {
    ask("So is eight okay or not?", id);
    await until("the refusal", () => c.answersGiven().length === 3 + i);
    assert.match(c.answersGiven().at(-1).note, /already asked it twice.*get back to them/);
    assert.equal(c.prompts(), 4 + i);
  }
  // A new point is unaffected.
  ask("What last name is it under?");
  await until("the new question", async () => (await sent()).length === 3);
  assert.deepEqual(await sent(), ["q1", "q2", "q3"]);
});

test("the same question word for word counts as asking again, even if the agent doesn't say so", async () => {
  const c = await waitingCall();
  await answerQ1(c, "Blue is fine");
  await until("the first answer", () => c.answersGiven().length === 1);
  const ask = () => c.tool("request_input", JSON.stringify({ question: "is eight OKAY" }));
  ask();
  await until("the second try", async () => (await c.watch()).pending.length === 1);
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q2", answer: "Blue is fine" });
  await until("the second answer", () => c.answersGiven().length === 2);
  ask();
  await until("the refusal", () => c.answersGiven().length === 3);
  assert.match(c.answersGiven().at(-1).note, /already asked it twice/);
  assert.equal((await c.events()).filter((e) => e.type === "input_request").length, 2);
});

test("the caller is told that an answer has to settle its question, and to ask one thing at a time", async () => {
  const c = await w.call({}, { principal: "Robin" });
  await c.connect();
  assert.match(c.instructions(), /doesn't settle the question isn't a yes.*Don't commit\. Ask once more in different words.*get back to them/);
  const { tools } = c.sent.find((m) => m.type === "session.update").session;
  assert.match(tools.find((t) => t.name === "request_input").parameters.properties.question.description, /^One self-contained question.*one fact or decision/);
});

test("the report writer is told to point out a commitment that nobody approved", async () => {
  const c = await askingCall({ principal: "Robin" });
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "Yes" });
  await c.say("Thursday it is, then.");
  await c.twilio("completed");
  await c.done();
  assert.match(c.reportPrompt, /Compare every commitment with the brief and the answers.*covers only what its question asked.*first in the summary.*follow_ups/);
});

test("a question that is open when the call ends doesn't block watch", async () => {
  const c = await askingCall();
  await c.twilio("completed");
  await c.done();
  assert.equal((await w.mcp("phonecall_watch", { job_id: c.id })).type, "done");
});
