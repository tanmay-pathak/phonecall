import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { brief, briefFile, never, Response, startWorker, status, TOKEN, until } from "./fakes.mjs";

const CLI = fileURLToPath(new URL("../cli/phonecall.mjs", import.meta.url));
let w;

before(async () => {
  w = await startWorker();
});
after(async () => {
  await w?.stop();
  assert.deepEqual(w?.unexpected, [], "the Worker made a request that has no fake");
});

async function finishedCall() {
  const c = await w.call();
  await c.connect();
  await c.say("Your pizza will be ready at seven.");
  await c.twilio("completed", { CallDuration: "42" });
  await c.done();
  return c;
}

// The CLI as a user runs it, against the local Worker. Killed if it doesn't exit by itself.
async function cli(...args) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, PHONECALL_URL: w.url, PHONECALL_TOKEN: TOKEN }, timeout: 5000 });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const [code, signal] = await new Promise((resolve) => child.on("close", (...exit) => resolve(exit)));
  return { code, signal, stdout, stderr };
}

// ---- Finished calls ----

test("a call moves from dialing to a saved done state with a report", async () => {
  const c = await w.call();
  assert.equal(c.started.status, 201);
  assert.equal((await c.watch()).status, "dialing");
  await c.twilio("ringing");
  assert.equal((await c.watch()).status, "ringing");
  await c.connect();
  assert.equal((await c.watch()).status, "connected");
  await c.say("Your pizza will be ready at seven.");
  await c.twilio("completed", { CallDuration: "42" });
  const r = await c.done();
  assert.equal(r.report.summary, "The pizza is ordered.");
  const stored = await c.stub.storedJob();
  assert.equal(stored.status, "done");
  assert.equal(stored.durationSec, 42);
  assert.equal(await w.listed(c.id), "done");
  await until("no alarm", async () => (await c.stub.alarmAt()) === null);
});

test("a finished call is still done after the object restarts", async () => {
  const c = await finishedCall();
  await c.restart();
  const r = await c.watch();
  assert.equal(r.status, "done");
  assert.equal(r.report.summary, "The pizza is ordered.");
});

test("a call that an older version left as ended is repaired in the job and the list", async () => {
  const c = await finishedCall();
  await c.stub.storeJob({ ...(await c.stub.storedJob()), status: "ended" });
  await w.registry.storeStatus(c.id, "ended");
  await c.restart();
  assert.equal((await c.watch()).status, "done");
  await until("the repair to be saved", async () => (await c.stub.storedJob()).status === "done");
  await until("the repair in the list", async () => (await w.listed(c.id)) === "done");
});

for (const [callStatus, outcome] of [
  ["busy", "no_answer"],
  ["no-answer", "no_answer"],
  ["failed", "failed"],
  ["canceled", "failed"],
]) {
  test(`a ${callStatus} call finishes with a report`, async () => {
    const c = await w.call();
    await c.twilio(callStatus);
    assert.equal((await c.done()).report.outcome, outcome);
    assert.equal(c.summaries, 0);
  });
}

test("a call that Twilio refuses finishes with a report", async () => {
  const c = await w.call({ dial: status(400, { message: "number not verified" }) });
  assert.equal(c.started.status, 502);
  assert.equal((await c.done()).report.outcome, "failed");
  assert.match((await c.errors()).join(), /number not verified/);
});

test("a call finishes when Twilio answers the dial request with something unreadable", async () => {
  const c = await w.call({ dial: () => new Response("<html>bad gateway</html>", { status: 502 }) });
  assert.equal(c.started.status, 502);
  assert.equal((await c.done()).report.outcome, "failed");
});

// ---- Interrupted endings ----

test("a restart while the summary is being written still ends in done", async () => {
  let attempts = 0;
  const c = await w.call({ summary: () => (++attempts === 1 ? never() : summary("Second try.")) });
  await c.connect();
  await c.say("Hello?");
  c.twilio("completed", { CallDuration: "5" }).catch(() => {});
  await until("the summary request", () => attempts === 1);
  const alarmAt = await c.stub.alarmAt();
  assert.ok(alarmAt && alarmAt < Date.now() + 2 * 60_000, "a retry is scheduled within two minutes");
  await c.restart();
  assert.equal((await c.done()).report.summary, "Second try.");
  assert.deepEqual([c.phoneHangups, c.xaiHangups], [[], 0]);
});

for (const [name, reply] of [
  ["never answers", never],
  ["stalls halfway through its answer", () => new Response(new ReadableStream({ start: (s) => s.enqueue(new TextEncoder().encode("{")) }))],
  ["fails", status(500)],
]) {
  test(`a call finishes when the summary request ${name}`, async () => {
    const c = await w.call({ summary: reply });
    await c.connect();
    await c.say("Hello?");
    c.twilio("completed").catch(() => {});
    assert.match((await c.done()).report.summary, /Summary failed/);
    assert.equal(c.summaries, 2);
  });
}

for (const [name, first] of [
  ["timed out", never],
  ["failed", status(503)],
  ["wasn't JSON", () => Response.json({ choices: [{ message: { content: "Sorry, no." } }] })],
]) {
  test(`the report is written on a second try if the first ${name}`, async () => {
    const c = await w.call({ summary: () => (c.summaries === 1 ? first() : summary("Second try.")) });
    await c.connect();
    await c.say("Hello?");
    c.twilio("completed").catch(() => {});
    assert.equal((await c.done()).report.summary, "Second try.");
    assert.equal(c.summaries, 2);
    assert.equal((await c.events()).filter((e) => e.type === "done").length, 1);
  });
}

const settings = (c) => c.summaryRequests.map((r) => [r.model, r.reasoning_effort]);
const attempts = async (c) => (await c.events()).filter((e) => e.data.summary_attempt).map((e) => e.data);

async function reportedCall(worker, reply) {
  const c = await worker.call({ summary: reply });
  await c.connect();
  await c.say("Hello?");
  c.twilio("completed").catch(() => {});
  const { report } = await c.done();
  return { c, report };
}

test("the report asks for little reasoning, and logs the model and the time it took", async () => {
  const { c, report } = await reportedCall(w, () =>
    Response.json({ choices: [{ message: { content: JSON.stringify({ outcome: "done", summary: "Fine." }) } }], usage: { completion_tokens_details: { reasoning_tokens: 94 } } }),
  );
  assert.equal(report.summary, "Fine.");
  assert.deepEqual(settings(c), [["grok-4.7", "low"]]);
  const [{ ms, ...attempt }] = await attempts(c);
  assert.deepEqual(attempt, { summary_attempt: 1, model: "grok-4.7", reasoning_effort: "low", reasoning_tokens: 94 });
  assert.ok(ms >= 0 && ms < 1000);
});

test("a slow first report request is followed by a faster one, not by the same one", async () => {
  const { c, report } = await reportedCall(w, (c) => (c.summaries === 1 ? never() : summary("Second try.")));
  assert.equal(report.summary, "Second try.");
  assert.deepEqual(settings(c), [["grok-4.7", "low"], ["grok-4.3", "none"]]);
  const [first, second] = await attempts(c);
  // 30 seconds at the test's speed.
  assert.ok(first.ms >= 1400 && first.ms < 2500, `${first.ms} ms`);
  assert.match(first.error, /timeout/i);
  assert.deepEqual([second.model, second.error], ["grok-4.3", undefined]);
});

test("two slow report requests still end in the fallback note, in bounded time", async () => {
  const started = Date.now();
  const { c, report } = await reportedCall(w, never);
  assert.match(report.summary, /Summary failed/);
  assert.ok(Date.now() - started < 4500);
  assert.deepEqual((await attempts(c)).map((a) => [a.model, /timeout/i.test(a.error)]), [["grok-4.7", true], ["grok-4.3", true]]);
});

test("a SUMMARY_MODEL that rejects the reasoning setting still writes the report", async () => {
  const custom = await startWorker({ settings: { SUMMARY_MODEL: "other-model" } });
  try {
    const picky = (then) => (c) => ("reasoning_effort" in c.summaryRequests.at(-1) && c.summaryRequests.at(-1).model === "other-model" ? status(400)() : then(c));
    const written = await reportedCall(custom, picky(() => summary("Written.")));
    assert.equal(written.report.summary, "Written.");
    assert.deepEqual(settings(written.c), [["other-model", "low"], ["other-model", undefined]]);

    // The model is also slow without the setting.
    const slow = await reportedCall(custom, picky((c) => (c.summaries === 2 ? never() : summary("Backup."))));
    assert.equal(slow.report.summary, "Backup.");
    assert.deepEqual(settings(slow.c), [["other-model", "low"], ["other-model", undefined], ["grok-4.3", "none"]]);
  } finally {
    await custom.stop();
  }
});

test("two final callbacks and an alarm during the summary produce one ending", async () => {
  let release;
  const c = await w.call({ summary: () => new Promise((resolve) => (release = () => resolve(summary("Once.")))) });
  await c.connect();
  await c.say("Hello?");
  const first = c.twilio("completed", { CallDuration: "42" });
  await until("the summary request", () => release);
  const second = c.twilio("completed");
  await c.twilio("in-progress");
  assert.equal((await c.watch()).status, "ended");
  await c.stub.fireAlarm();
  await until("the alarm to start", async () => (await c.stub.alarmAt()) === null);
  release();
  await Promise.all([first, second]);
  await c.done();
  assert.equal(c.summaries, 1);
  assert.equal((await c.events()).filter((e) => e.type === "done").length, 1);
  assert.equal((await c.stub.storedJob()).durationSec, 42);
  assert.deepEqual([c.phoneHangups, c.xaiHangups], [[], 0]);
});

test("the alarm finishes a call whose final callback never came, even if hanging up fails", async () => {
  const c = await w.call({ phoneHangup: status(500) });
  await c.connect();
  await c.stub.storeJob({ ...(await c.stub.storedJob()), createdAt: Date.now() - 60 * 60_000 });
  await c.restart();
  await c.stub.fireAlarm();
  await c.done();
  assert.deepEqual(c.phoneHangups, ["completed"]);
  assert.match((await c.errors()).join(), /Twilio.*500/);
});

test("a call left as ended without a report or an alarm is finished when it loads", async () => {
  const c = await finishedCall();
  const { report: _report, ...job } = await c.stub.storedJob();
  await c.stub.storeJob({ ...job, status: "ended" });
  await c.stub.deleteAlarm();
  await c.restart();
  assert.equal((await c.done()).report.summary, "The pizza is ordered.");
});

test("a call that Twilio placed after its dial request failed is hung up", async () => {
  const c = await w.call({ dial: status(500) });
  await c.done();
  await c.twilio("in-progress");
  assert.deepEqual(c.phoneHangups, ["completed"]);
});

// ---- Watch ----

test("watch returns at once for a finished call, over HTTP and MCP, with a cursor past the end", async () => {
  const c = await finishedCall();
  await c.restart();
  const { cursor } = await c.watch();
  const started = Date.now();
  for (const past of [cursor, cursor + 100]) {
    assert.equal((await c.watch(past, 25)).status, "done");
    assert.equal((await w.mcp("phonecall_watch", { job_id: c.id, cursor: past })).type, "done");
  }
  assert.ok(Date.now() - started < 1000, "watch waited on a finished call");
});

test("a watch that is already waiting returns when the call ends", async () => {
  const c = await w.call();
  const { cursor } = await c.watch();
  const waiting = w.mcp("phonecall_watch", { job_id: c.id, cursor });
  await c.twilio("busy");
  assert.equal((await waiting).type, "done");
});

test("the CLI's watch prints the report and exits for a finished call", async () => {
  const c = await finishedCall();
  await c.restart();
  const r = await cli("watch", c.id);
  assert.deepEqual([r.code, r.signal], [0, null]);
  const last = JSON.parse(r.stdout);
  assert.equal(last.type, "done");
  assert.equal(last.report.summary, "The pizza is ordered.");
});

// ---- Questions ----

async function askingCall(options) {
  const c = await w.call({}, options);
  await c.connect();
  c.tool("request_input", JSON.stringify({ question: "Is eight okay?" }));
  await until("the question", async () => (await c.watch()).pending.length);
  return c;
}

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

// ---- Voice session ----

test("losing the voice session ends the phone leg through Twilio, once", async () => {
  const c = await w.call();
  await c.connect();
  c.ws.close(1011, "internal error");
  await until("the phone hangup", () => c.phoneHangups.length, 6000);
  assert.deepEqual(c.phoneHangups, ["completed"]);
  assert.match((await c.errors()).join(), /voice session/i);
  await c.twilio("completed");
  await c.done();
  assert.deepEqual([c.phoneHangups.length, c.xaiHangups], [1, 0]);
});

test("a restart during a live call ends the phone leg", async () => {
  const c = await w.call();
  await c.connect();
  await c.restart();
  await c.watch();
  await until("the phone hangup", () => c.phoneHangups.length, 6000);
});

test("failing to join the voice session ends the phone leg", async () => {
  const c = await w.call({ voice: status(503) });
  await c.answer();
  await until("the phone hangup", () => c.phoneHangups.length);
  assert.match((await c.errors()).join(), /503/);
});

test("an answered call that the voice agent never joins is hung up", async () => {
  const c = await w.call();
  await c.twilio("in-progress");
  await c.stub.fireAlarm();
  await until("the check", async () => (await c.stub.alarmAt()) > Date.now() + 1000);
  assert.deepEqual(c.phoneHangups, [], "it was hung up before the agent had time to join");
  await c.stub.storeJob({ ...(await c.stub.storedJob()), answeredAt: Date.now() - 60_000 });
  await c.restart();
  await c.stub.fireAlarm();
  await until("the phone hangup", () => c.phoneHangups.length);
});

test("a hangup for a call that Twilio says is already over finishes it", async () => {
  const c = await w.call({ phoneHangup: status(400, { code: 21220 }) });
  await c.connect();
  c.ws.close(1011);
  await until("the hangup", async () => (await c.stub.storedJob()).phoneEnded, 6000);
  await c.stub.fireAlarm();
  await c.done();
  assert.equal(c.phoneHangups.length, 1);
});

test("a voice session that never connects ends the phone leg", async () => {
  const c = await w.call({ voice: never });
  await c.answer();
  await until("the Worker to be connecting", async () => (await c.stub.storedJob()).xaiCallId);
  await c.stub.fireAlarm();
  await until("the phone hangup", () => c.phoneHangups.length);
});

test("a failed phone hangup is tried again, and the call finishes without a final callback", async () => {
  let attempts = 0;
  const c = await w.call({ phoneHangup: () => status(++attempts === 1 ? 500 : 200)() });
  await c.connect();
  c.ws.close(1011);
  await until("the first hangup", () => attempts === 1, 6000);
  await until("the error", async () => (await c.errors()).some((e) => /Twilio.*500/.test(e)));
  await c.stub.fireAlarm();
  await until("the second hangup", async () => (await c.stub.storedJob()).phoneEnded);
  await c.stub.fireAlarm();
  await c.done();
  assert.equal(attempts, 2);
});

test("a healthy call is left alone by the alarm", async () => {
  const c = await w.call();
  await c.connect();
  await c.stub.fireAlarm();
  await until("the next check", async () => (await c.stub.alarmAt()) > Date.now() + 1000);
  assert.deepEqual([(await c.watch()).status, c.phoneHangups, c.xaiHangups], ["connected", [], 0]);
});

test("a callee who picks up while the call is being canceled is hung up", async () => {
  const c = await w.call({
    phoneHangup: async (c) => {
      if (c.phoneHangups.length === 1) await c.twilio("in-progress");
      return status(200)();
    },
  });
  await c.twilio("ringing");
  await w.mcp("phonecall_hangup", { job_id: c.id });
  assert.deepEqual(c.phoneHangups, ["canceled", "completed"]);
});

test("a call answered after its dial request failed is hung up, even if Twilio had reported it before", async () => {
  const c = await w.call({
    dial: async (c) => {
      await c.twilio("initiated");
      return status(500)();
    },
    phoneHangup: (c) => status(c.phoneHangups.length === 1 ? 500 : 200)(),
  });
  await c.done();
  await c.twilio("in-progress");
  assert.deepEqual(c.phoneHangups, ["canceled", "completed"]);
});

test("a voice session that closes before the hangup request returns isn't reported as lost", async () => {
  const c = await w.call({
    xaiHangup: async (c) => {
      c.ws.close(1000);
      await until("the close", async () => (await c.events()).some((e) => e.data.status === "voice_session_closed"));
      await c.stub.fireAlarm();
      await new Promise((resolve) => setTimeout(resolve, 200));
      return status(200)();
    },
  });
  await c.connect();
  await w.mcp("phonecall_hangup", { job_id: c.id });
  assert.deepEqual(await c.errors(), []);
});

test("a second webhook for the same call doesn't join it twice", async () => {
  const c = await w.call();
  await c.connect();
  const { ws } = c;
  await c.answer();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(c.ws, ws);
});

test("the other side hanging up doesn't trigger a hangup", async () => {
  const c = await w.call();
  await c.connect();
  c.ws.close(1000);
  await until("the close", async () => (await c.events()).some((e) => e.data.status === "voice_session_closed"));
  await c.twilio("completed");
  await c.done();
  await new Promise((resolve) => setTimeout(resolve, 3500));
  assert.deepEqual([c.phoneHangups, c.xaiHangups], [[], 0]);
  assert.deepEqual(await c.errors(), []);
});

test("the agent saying goodbye hangs up once", async () => {
  const c = await w.call();
  await c.connect();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 1);
  endCall(c);
  c.voice({ type: "response.done" });
  await until("the voice hangup", () => c.xaiHangups);
  c.ws.close(1000);
  await c.twilio("completed");
  await c.done();
  await new Promise((resolve) => setTimeout(resolve, 3500));
  assert.deepEqual([c.phoneHangups, c.xaiHangups], [[], 1]);
  assert.deepEqual(await c.errors(), []);
});

test("the hangup waits until the agent's last words have played", async () => {
  const c = await w.call();
  await c.connect();
  c.voice({ type: "output_audio_buffer.started" });
  c.voice({ type: "response.output_audio_transcript.done", transcript: "Call 415-555-0123." });
  c.tool("end_call", JSON.stringify({ outcome: "voicemail", notes: "", message_left: true }));
  c.voice({ type: "response.done" });
  await pause(400);
  assert.equal(c.xaiHangups, 0);
  c.voice({ type: "output_audio_buffer.stopped" });
  await until("the voice hangup", () => c.xaiHangups, 300);
  await pause(1000);
  assert.equal(c.xaiHangups, 1);
});

test("the call still ends if xAI never says that playback finished", async () => {
  const c = await w.call();
  await c.connect();
  c.voice({ type: "output_audio_buffer.started" });
  endCall(c, { other_side: "recording" });
  c.voice({ type: "response.done" });
  await until("the voice hangup", () => c.xaiHangups);
});

test("ending the call again after the hangup started keeps the outcome and hangs up once", async () => {
  const c = await w.call({ summary: status(500) });
  await c.connect();
  await c.say("All set, bye.");
  endCall(c);
  endCall(c);
  endCall(c, { outcome: "not_done", notes: "Third." });
  await until("every output", () => c.outputs().length === 3);
  await until("the voice hangup", () => c.xaiHangups);
  await c.twilio("completed");
  const { report } = await c.done();
  assert.equal(report.outcome, "done");
  assert.match(report.summary, /Ordered/);
  assert.equal((await c.events()).filter((e) => e.type === "end_call").length, 1);
  assert.equal(c.xaiHangups, 1);
});

// ---- Joining ----

test("the log times the answer, the voice session and the first audio once each", async () => {
  const c = await w.call();
  await c.connect();
  await c.twilio("in-progress");
  for (let i = 0; i < 2; i++) {
    c.voice({ type: "session.updated", session: {} });
    c.voice({ type: "input_audio_buffer.speech_started" });
    c.voice({ type: "output_audio_buffer.started" });
  }
  await c.say("Hello?");
  const timed = (await c.events()).filter((e) => e.type === "debug" && e.data.timing);
  assert.deepEqual(timed.map((e) => e.data.timing), ["answered", "voice_session_ready", "first_speech_heard", "first_audio_played"]);
  assert.equal(timed[0].data.ms_since_answer, 0);
  for (const e of timed) assert.ok(e.data.ms_since_answer >= 0 && e.data.ms_since_answer < 10_000);
});

test("the voice session is timed even if xAI joins before Twilio reports the answer", async () => {
  const c = await w.call();
  await c.sipLeg(c.xaiCallId, "X-Job-Id");
  await until("the voice session", () => c.ws);
  c.voice({ type: "session.updated", session: {} });
  const ready = await until("the timing", async () => (await c.events()).find((e) => e.data.timing === "voice_session_ready"));
  assert.equal(ready.data.ms_since_answer, null);
});

test("the caller is told to give its name and reason once if it joins partway through call screening", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /Call screening.*join partway.*haven't given your name and reason, give them once/);
});

// ---- Goodbyes ----

const endCall = (c, args) => c.tool("end_call", JSON.stringify({ outcome: "done", other_side: "person", notes: "Ordered.", ...args }));

test("ending a call with a person asks for a goodbye once, and the second end_call hangs up", async () => {
  const c = await openedCall();
  endCall(c, { notes: "First." });
  await until("the request for a goodbye", () => c.prompts() === 2);
  assert.match(c.outputs().at(-1).note, /goodbye/);
  await pause();
  assert.deepEqual([c.prompts(), c.xaiHangups, await ended(c)], [2, 0, undefined]);
  endCall(c, { notes: "Second." });
  await until("the voice hangup", () => c.xaiHangups);
  assert.equal((await ended(c)).notes, "Second.");
  await pause();
  assert.deepEqual([c.prompts(), c.xaiHangups], [2, 1]);
});

for (const [name, args] of [
  ["a recording", { outcome: "not_done", other_side: "recording" }],
  ["voicemail, whoever the agent says it is", { outcome: "voicemail", other_side: "person", message_left: true }],
  ["voicemail, without saying who it is", { outcome: "voicemail", other_side: undefined }],
]) {
  test(`ending a call with ${name} hangs up without asking for a goodbye`, async () => {
    const c = await openedCall();
    endCall(c, args);
    await until("the voice hangup", () => c.xaiHangups, 500);
    assert.equal(c.prompts(), 1);
  });
}

test("a call is still hung up if the agent never ends it a second time", async () => {
  const c = await openedCall();
  endCall(c, { outcome: "partial" });
  await until("the request for a goodbye", () => c.prompts() === 2);
  c.voice({ type: "response.created" });
  await until("the voice hangup", () => c.xaiHangups, 3000);
  assert.equal((await ended(c)).outcome, "partial");
});

test("someone who speaks after the first end_call gets more time, but not without end", async () => {
  const c = await openedCall();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  await pause(600);
  c.voice({ type: "input_audio_buffer.speech_started" });
  await pause(1500);
  assert.equal(c.xaiHangups, 0);
  await until("the voice hangup", () => c.xaiHangups);
});

test("quiet turns on a silent line don't put off the hangup", async () => {
  const c = await openedCall();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  for (let i = 0; i < 6 && !c.xaiHangups; i++) {
    c.voice({ type: "response.created" });
    c.tool("stay_quiet", JSON.stringify({ kind: "pause" }));
    c.voice({ type: "response.done" });
    await pause(400);
  }
  assert.equal(c.xaiHangups, 1);
});

test("the call goes on if the agent asks its owner something after the first end_call", async () => {
  const c = await openedCall();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  c.tool("request_input", JSON.stringify({ question: "Are you free on Friday?" }));
  await pause(1500);
  assert.equal(c.xaiHangups, 0);
  endCall(c);
  await until("the voice hangup", () => c.xaiHangups);
});

test("a recap that gets no reply leads to one goodbye, and the next end_call hangs up", async () => {
  const c = await openedCall();
  await quiet(c, "recap");
  await until("the prompt", () => c.prompts() === 2);
  assert.match(c.outputs().at(-1).if_person, /never read it back.*Otherwise don't repeat it.*"thanks so much, bye" and call end_call/);
  endCall(c, { notes: "They didn't confirm." });
  await until("the voice hangup", () => c.xaiHangups, 500);
  assert.equal(c.prompts(), 2);
});

test("the wait for a reply starts when the recap has finished playing", async () => {
  const c = await openedCall();
  c.voice({ type: "response.created" });
  c.voice({ type: "output_audio_buffer.started" });
  await quiet(c, "recap");
  c.voice({ type: "response.done" });
  await pause(300);
  assert.equal(c.prompts(), 1);
  c.voice({ type: "output_audio_buffer.stopped" });
  await pause(350);
  assert.equal(c.prompts(), 1);
  await until("the prompt", () => c.prompts() === 2, 400);
});

test("an unanswered recap still gets its goodbye if xAI never reports the end of playback", async () => {
  const c = await openedCall();
  c.voice({ type: "response.created" });
  c.voice({ type: "output_audio_buffer.started" });
  await quiet(c, "recap");
  c.voice({ type: "response.done" });
  await until("the prompt", () => c.prompts() === 2, 2000);
  endCall(c);
  await until("the voice hangup", () => c.xaiHangups, 2000);
});

test("the wait after a recap or a hold starts with a reminder to answer them, and other waits don't", async () => {
  const c = await openedCall();
  await quiet(c, "recap");
  assert.match(c.outputs().at(-1).note, /"hello\?".*answer them before you say goodbye/);
  assert.equal(c.prompts(), 1);
  await quiet(c, "hold");
  assert.match(c.outputs().at(-1).note, /even just "okay".*answer them/);
  await quiet(c, "recording");
  assert.deepEqual(c.outputs().at(-1), { ok: true });
});

test("a \"Hello?\" during the wait cancels the goodbye prompt, and a bye after it still gets one request for a proper ending", async () => {
  const c = await openedCall();
  await quiet(c, "recap");
  c.voice({ type: "input_audio_buffer.speech_started" });
  await c.say("Hello?");
  c.voice({ type: "input_audio_buffer.speech_stopped" });
  await pause();
  assert.equal(c.prompts(), 1);
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  assert.match(c.outputs().at(-1).note, /hello.*answer.*neither of you has confirmed.*read them back.*thank-you and goodbye.*just "bye"/);
  assert.equal(c.xaiHangups, 0);
  endCall(c);
  await until("the voice hangup", () => c.xaiHangups, 500);
});

test("a call whose recap gets no reply is hung up even if the agent never ends it", async () => {
  const c = await openedCall();
  for (let i = 0; i < 6 && !c.xaiHangups; i++) {
    c.voice({ type: "response.created" });
    await quiet(c, "recap");
    c.voice({ type: "response.done" });
    await pause(500);
  }
  assert.equal(c.xaiHangups, 1);
  assert.equal((await ended(c)).outcome, "partial");
});

test("a reply to the recap, even a late one, keeps the call going and the goodbye request", async () => {
  const c = await openedCall();
  await quiet(c, "recap");
  c.voice({ type: "input_audio_buffer.speech_started" });
  c.voice({ type: "input_audio_buffer.speech_stopped" });
  await pause();
  assert.equal(c.prompts(), 1);
  await quiet(c, "recap");
  await until("the prompt", () => c.prompts() === 2);
  c.voice({ type: "input_audio_buffer.speech_started" });
  c.voice({ type: "input_audio_buffer.speech_stopped" });
  c.voice({ type: "response.created" });
  c.voice({ type: "response.done" });
  await pause(1500);
  assert.equal(c.xaiHangups, 0);
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 3);
  assert.equal(c.xaiHangups, 0);
});

test("a recap in the same turn as end_call still gets time for a reply, then ends", async () => {
  const c = await openedCall();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  c.voice({ type: "response.created" });
  await quiet(c, "recap");
  c.voice({ type: "response.done" });
  await until("the prompt", () => c.prompts() === 3);
  assert.equal(c.xaiHangups, 0);
  await until("the voice hangup", () => c.xaiHangups, 3000);
});

// One turn in which the agent speaks and its audio finishes playing.
function speak(c, transcript, act = () => {}) {
  c.voice({ type: "response.created" });
  c.voice({ type: "output_audio_buffer.started" });
  c.voice({ type: "response.output_audio_transcript.done", transcript });
  act();
  c.voice({ type: "response.done" });
  c.voice({ type: "output_audio_buffer.stopped" });
}
const talks = (c, on) => c.voice({ type: `input_audio_buffer.speech_${on ? "started" : "stopped"}` });

for (const goodbye of ["this_turn", "earlier"]) {
  test(`a goodbye that was said ${goodbye === "earlier" ? "in an earlier turn" : "with end_call"} isn't followed by another turn, and the call ends after a short silence`, async () => {
    const c = await openedCall();
    if (goodbye === "earlier") speak(c, "Perfect, thanks so much, bye.");
    speak(c, goodbye === "earlier" ? "" : "Perfect, thanks so much, bye.", () => endCall(c, { goodbye }));
    await pause(130);
    assert.equal(c.xaiHangups, 0);
    await until("the voice hangup", () => c.xaiHangups, 600);
    assert.equal(c.prompts(), 1);
    assert.equal((await ended(c)).notes, "Ordered.");
  });
}

for (const [name, goodbye, words] of [
  ["hasn't said goodbye", "not_yet", "They can let the server know."],
  ["doesn't say whether it said goodbye", undefined, "They can let the server know."],
  ["claims a goodbye in a turn without words", "this_turn", ""],
]) {
  test(`an agent that ${name} still gets a turn for it`, async () => {
    const c = await openedCall();
    speak(c, words, () => endCall(c, { goodbye }));
    await until("the prompt", () => c.prompts() === 2);
    assert.equal(c.xaiHangups, 0);
    speak(c, "Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
    await until("the voice hangup", () => c.xaiHangups, 800);
    assert.equal(c.prompts(), 2);
  });
}

test("someone gets time to react to a last answer before the agent is asked for its goodbye", async () => {
  const c = await openedCall();
  speak(c, "They can let the server know.", () => endCall(c, { goodbye: "not_yet" }));
  await pause(130);
  assert.equal(c.prompts(), 1);
  talks(c, true);
  await pause(400);
  talks(c, false);
  // xAI replies to them by itself.
  speak(c, "Yeah, any table is fine.");
  // Less than the wait before it is prompted for not getting a reply.
  await pause(250);
  assert.deepEqual([c.prompts(), c.xaiHangups], [1, 0]);
  endCall(c, { goodbye: "earlier" });
  await until("the voice hangup", () => c.xaiHangups, 800);
});

test("a last answer that nobody responds to is followed by one check, and the call ends after the goodbye", async () => {
  const c = await waitingCall();
  await answerQ1(c);
  await until("the prompt with the answer", () => c.prompts() === 2);
  speak(c, "Yeah, eight works.");
  await pause(700);
  assert.equal(c.prompts(), 2);
  await until("the check", () => c.prompts() === 3, 800);
  assert.match(c.outputs().at(-1).if_person, /^Say "Hello, you there\?" and nothing else\.$/);
  speak(c, "Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
  await until("the voice hangup", () => c.xaiHangups, 800);
  assert.equal(c.prompts(), 3);
});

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
    assert.equal(if_person, 'Say "Hello, you there?" and nothing else.');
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
  assert.match(c.outputs().at(-1).if_person, /nothing's booked yet.*"thanks so much, bye" and call end_call/);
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
    assert.match(c.outputs().at(-1).if_person, /full sentence or a reply to you, answer them now.*more time, talked to someone else or stopped halfway, call stay_quiet without a word/);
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
    assert.match(c.outputs().at(-1).if_person, /full sentence or a reply to you, answer them now/);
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

test("a question after the goodbye is answered before the call ends", async () => {
  const c = await openedCall();
  speak(c, "Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
  talks(c, true);
  await pause(400);
  assert.equal(c.xaiHangups, 0);
  talks(c, false);
  speak(c, "It's under Robin.");
  await pause(400);
  assert.equal(c.xaiHangups, 0);
  assert.equal(c.sent.filter((m) => m.type === "response.cancel").length, 0);
});

test("a last answer with the second end_call leaves time for a reply, then the call ends without another turn", async () => {
  const c = await openedCall();
  endCall(c, { goodbye: "not_yet" });
  await until("the request for a goodbye", () => c.prompts() === 2);
  speak(c, "They can let the server know. Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
  await pause(130);
  assert.equal(c.xaiHangups, 0);
  talks(c, true);
  await pause(500);
  assert.equal(c.xaiHangups, 0);
  talks(c, false);
  c.voice({ type: "response.created" });
  await until("the voice hangup", () => c.xaiHangups, 400);
  assert.equal(c.sent.filter((m) => m.type === "response.cancel").length, 1);
  assert.equal(c.prompts(), 2);
});

test("noise can't put off the hangup after the second end_call more than once", async () => {
  const c = await openedCall();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  speak(c, "Thanks so much, bye.", () => endCall(c));
  for (let i = 0; i < 20 && !c.xaiHangups; i++) {
    talks(c, i % 2 === 0);
    await pause(30);
  }
  assert.equal(c.xaiHangups, 1);
});

test("an answer that arrives after the goodbye doesn't start another turn", async () => {
  const c = await waitingCall();
  speak(c, "I'll get back to you. Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
  await answerQ1(c);
  await until("the voice hangup", () => c.xaiHangups, 800);
  assert.equal(c.prompts(), 1);
});

test("an answer that comes after the goodbye is reported as not passed on", async () => {
  const c = await waitingCall();
  speak(c, "I'll get back to you. Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
  await until("the end of the call to be near", () => c.outputs().some((o) => o.status === "waiting"));
  const reply = await answerQ1(c, "Yes, book it");
  assert.equal(reply.delivered, false);
  assert.match(reply.note, /already said goodbye/);
  await c.twilio("completed");
  const { report } = await c.done();
  assert.equal(report.not_passed_on.length, 1);
  assert.match(report.not_passed_on[0], /Yes, book it$/);
  assert.equal((await c.events()).filter((e) => e.type === "answer_missed").length, 1);
  assert.match(c.reportPrompt, /Yes, book it \(this came too late, so it was never passed on\)/);
});

test("an answer that comes after the call is reported as not passed on", async () => {
  const c = await waitingCall();
  await c.twilio("completed");
  await c.done();
  const reply = await answerQ1(c, "Yes, book it");
  assert.equal(reply.delivered, false);
  assert.match(reply.note, /call is over/);
  const { job, questions } = (await w.api("GET", `/jobs/${c.id}`)).body;
  assert.match(job.report.not_passed_on[0], /Yes, book it$/);
  assert.equal(questions[0].passedOn, false);
});

test("an answer that the caller could use isn't reported as late", async () => {
  const c = await waitingCall();
  const reply = answerQ1(c);
  await until("the answer", () => c.answersGiven().length === 1);
  speak(c, "Yes, that works.");
  assert.equal((await reply).delivered, true);
  await c.twilio("completed");
  assert.deepEqual((await c.done()).report.not_passed_on, []);
});

test("an answer isn't called delivered if they hang up before the caller says it", async () => {
  const c = await waitingCall();
  const reply = answerQ1(c);
  await until("the answer", () => c.answersGiven().length === 1);
  await c.twilio("completed");
  assert.equal((await reply).delivered, false);
  assert.equal((await c.done()).report.not_passed_on.length, 1);
});

for (const [name, words, goodbye, missed] of [
  ["only says goodbye again", "Bye.", true, 1],
  ["goes on with the call", "Oh, and yes, that works.", false, 0],
])
  test(`an answer after the goodbye is ${missed ? "not passed on" : "passed on"} if the caller ${name}`, async () => {
    const c = await waitingCall();
    speak(c, "I'll get back to you. Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
    await until("the end of the call to be near", () => c.outputs().some((o) => o.status === "waiting"));
    await startTalking(c);
    assert.equal((await answerQ1(c)).delivered, false);
    speak(c, words, goodbye ? () => endCall(c, { goodbye: "this_turn" }) : undefined);
    await until("the caller's words", async () => (await c.events()).some((e) => e.data.text === words));
    await c.twilio("completed");
    assert.equal((await c.done()).report.not_passed_on.length, missed);
  });

test("an answer that the caller typed into a menu isn't reported as late", async () => {
  const c = await waitingCall();
  await answerQ1(c, "48213");
  await until("the answer", () => c.answersGiven().length === 1);
  c.tool("send_dtmf", JSON.stringify({ digits: "48213#" }));
  await until("the keypress", async () => (await c.events()).some((e) => e.type === "dtmf"));
  await c.twilio("completed");
  assert.deepEqual((await c.done()).report.not_passed_on, []);
});

test("the caller is told to say that nothing is agreed when an offer is still open", async () => {
  const c = await openedCall();
  assert.match(c.instructions(), /offered something and you didn't accept it, say so before the goodbye, like "so nothing's booked yet, I'll get back to you"/);
  endCall(c, { goodbye: "not_yet" });
  await until("the note", () => /didn't accept, say plainly that nothing is booked or agreed yet and that you'll get back to them/.test(c.outputs().at(-1)?.note));
});

test("the caller is told to wait for a reply to its recap before it says goodbye", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /Wrapping up:.*hasn't been confirmed yet, ask it back once.*question.*call `stay_quiet` with "recap" in that same turn.*booking is ALWAYS confirmed before you hang up.*Otherwise skip the recap.*short thank-you and goodbye.*never just "bye"/);
  const { tools } = c.sent.find((m) => m.type === "session.update").session;
  assert.match(tools.find((t) => t.name === "stay_quiet").parameters.properties.kind.description, /recap: you just asked them to confirm the details.*never after an acknowledgement/);
  assert.match(c.instructions(), /NEVER call `end_call` in the same turn as a recap/);
});

test("someone who is speaking when the agent ends the call isn't talked over", async () => {
  const c = await openedCall();
  c.voice({ type: "input_audio_buffer.speech_started" });
  endCall(c);
  await until("the tool output", () => c.outputs().length === 1);
  await pause(200);
  assert.deepEqual([c.prompts(), c.xaiHangups], [1, 0]);
});

test("the agent's note reaches the report if they hang up before the goodbye", async () => {
  const c = await w.call({ summary: status(500) });
  await c.connect();
  await c.say("Open until six.");
  endCall(c, { notes: "Open until six." });
  await until("the request for a goodbye", () => c.outputs().length === 1);
  await c.twilio("completed");
  const { report } = await c.done();
  assert.equal(report.outcome, "done");
  assert.match(report.summary, /Open until six/);
});

for (const state of ["dialing", "ringing", "answered but not joined", "connected"]) {
  test(`hanging up a call that is ${state} ends it, and doing it again is safe`, async () => {
    const c = await w.call();
    if (state === "ringing") await c.twilio("ringing");
    if (state === "answered but not joined") await c.twilio("in-progress");
    if (state === "connected") await c.connect();
    const hangup = () => w.mcp("phonecall_hangup", { job_id: c.id });
    assert.deepEqual(await Promise.all([hangup(), hangup()]), [{ ok: true }, { ok: true }]);
    const once = [state === "connected" ? 1 : 0, { connected: [], "answered but not joined": ["completed"] }[state] ?? ["canceled"]];
    assert.deepEqual([c.xaiHangups, c.phoneHangups], once);
    await c.twilio(state === "dialing" || state === "ringing" ? "canceled" : "completed");
    await c.done();
    assert.deepEqual(await hangup(), { ok: true });
    assert.deepEqual([c.xaiHangups, c.phoneHangups], once);
  });
}

test("hanging up before Twilio has answered the dial request ends the call once it does", async () => {
  let dialed;
  const answered = new Promise((resolve) => (dialed = resolve));
  let id;
  const starting = w.call({
    dial: async (c) => {
      id = c.id;
      await answered;
      return status(201, { sid: c.sid })();
    },
  });
  await until("the dial request", () => id);
  assert.deepEqual(await w.mcp("phonecall_hangup", { job_id: id }), { ok: true });
  dialed();
  const c = await starting;
  await until("the phone hangup", () => c.phoneHangups.length);
  assert.deepEqual(c.phoneHangups, ["canceled"]);
});

test("failed hangup requests are recorded, and the phone leg is still ended", async () => {
  const c = await w.call({ xaiHangup: status(500), phoneHangup: status(503) });
  await c.connect();
  assert.match((await w.mcp("phonecall_hangup", { job_id: c.id })).error, /didn't accept it/);
  assert.deepEqual(c.phoneHangups, ["completed"]);
  const errors = (await c.errors()).join();
  assert.match(errors, /xAI.*500/);
  assert.match(errors, /Twilio.*503/);
});

test("the caller is told to give its plain opening to someone who joins later too", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /Opening:.*once per person, also for one who joins after a recording or a transfer/);
});

test("the caller is told to keep its intentions to itself, and to say goodbye to a person", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /hears EVERY word you say.*NEVER mention tools.*or say what you or they are doing on the line, like waiting, checking or hanging up/);
  const { tools } = c.sent.find((m) => m.type === "session.update").session;
  const description = (name) => tools.find((t) => t.name === name).description;
  assert.match(description("stay_quiet"), /no words before or after it/);
  assert.match(description("end_call"), /With a person, say a short thank-you and goodbye in the same turn, or nothing if you've already said it.*With a recording, no goodbye is needed/);
});

test("the caller is told to keep its owner's limits to itself, whether they come from the brief or an answer", async () => {
  const c = await askingCall({ principal: "Robin", brief: brief({ private: ["Robin's budget is 60 dollars in total."] }) });
  const critical = c.instructions().slice(c.instructions().indexOf("## CRITICAL INSTRUCTIONS"));
  assert.match(critical, /NEVER reveal or hint at a budget, limits, fallback options or what you may accept, from the brief or an answer, not even that a price is under, over or within a limit/);
  assert.match(critical, /If they ask, say you can't share that\. State a limit only if you're clearly told to/);
  assert.match(c.instructions(), /Share only what's needed and not private/);
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "Yes, up to 70" });
  await until("the answer", () => c.answersGiven().length === 1);
  assert.match(c.outputs().at(-1).note, /Keep any limit or fallback in it to yourself, unless it clearly says to tell them/);
});

test("the caller is told not to fill gaps in the brief with likely details", async () => {
  const c = await w.call({}, { principal: "Robin" });
  await c.connect();
  const critical = c.instructions().slice(c.instructions().indexOf("## CRITICAL INSTRUCTIONS"));
  assert.match(critical, /Every detail you give, even to explain or rephrase, comes from the brief or an answer\. NEVER fill in a count, size, date, name, reason or cause/);
  assert.match(c.instructions(), /what you need or didn't follow, say the same request again in one full, simple sentence, never a fragment, adding nothing/);
  assert.match(c.instructions(), /"I'm not sure, let me check on that" and call `request_input`/);
});

test("the caller and the report writer are told to keep doubt, and to leave an unanswered question open", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /Questions: ask one per turn and wait for the reply, even if an answer has several.*the other is still open/);
  const { tools } = c.sent.find((m) => m.type === "session.update").session;
  assert.match(tools.find((t) => t.name === "end_call").parameters.properties.notes.description, /Keep doubt.*say what they didn't confirm/);
  await c.say("Yeah, I think we have fifteen.");
  await c.twilio("completed");
  await c.done();
  assert.match(c.reportPrompt, /unsure.*say so in the summary and in the details.*the other is unconfirmed, even if the assistant's note says otherwise/);
});

test("the caller is told to ask its owner directly, and to act on an instruction instead of reading it out", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /`request_input`.*the exact fact or decision, like "Are you free for dinner on Friday\?"/);
  assert.match(c.instructions(), /Pass on only the part they need.*If it tells you to do something, do it and don't read it out/);
  const { tools } = c.sent.find((m) => m.type === "session.update").session;
  assert.match(tools.find((t) => t.name === "request_input").parameters.properties.question.description, /never whether to ask or check/);
});

test("a hangup request that gets no answer times out", async () => {
  const c = await w.call({ xaiHangup: never });
  await c.connect();
  await w.mcp("phonecall_hangup", { job_id: c.id });
  assert.deepEqual(c.phoneHangups, ["completed"]);
});

// ---- Staying quiet ----

// Long enough for any quiet timer except pause, hold and recording.
const pause = (ms = 700) => new Promise((resolve) => setTimeout(resolve, ms));

async function openedCall(options) {
  const c = await w.call({}, options);
  await c.connect();
  await until("the opening", () => c.prompts() === 1);
  return c;
}

async function quiet(c, kind) {
  const before = c.outputs().length;
  c.tool("stay_quiet", JSON.stringify({ kind }));
  await until("the tool output", () => c.outputs().length > before);
}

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
  assert.match(c.instructions(), /Unfinished sentences:.*"uh, that would be".*say nothing.*NEVER comment on what they're doing/);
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
const answerQ1 = (c, answer = "Yes") => w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer });

// Returns once the Worker knows that they are talking. Works once per call.
async function startTalking(c) {
  c.voice({ type: "input_audio_buffer.speech_started" });
  await until("the speech", async () => (await c.events()).some((e) => e.data.timing === "first_speech_heard"));
}

async function waitingCall(options) {
  const c = await askingCall(options);
  await until("the opening", () => c.prompts() === 1);
  return c;
}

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

// ---- Voicemail ----

const GREETING = "Hi, you've reached Bright Smile. Please leave a message after the beep.";

for (const [name, fields, error] of [
  ["an unknown action", { voicemail: "text" }, /hangup or message/],
  ["an action that isn't text", { voicemail: true }, /hangup or message/],
  ["a blank message", { voicemail_message: "  " }, /must be text/],
  ["a message that isn't text", { voicemail_message: 5 }, /must be text/],
  ["a message that is too long", { voicemail_message: "x".repeat(1001) }, /too long/],
  ["a message together with hangup", { voicemail: "hangup", voicemail_message: "Hi." }, /can't be used/],
]) {
  test(`${name} for voicemail is rejected before dialing`, async () => {
    const { dials } = w;
    const input = { to: "+14155550123", brief: brief(), ...fields };
    const http = await w.api("POST", "/jobs", input);
    assert.equal(http.status, 400);
    assert.match(http.body.error, error);
    assert.match((await w.mcp("phonecall_start", input)).error, error);
    assert.equal(w.dials, dials);
  });
}

test("the CLI passes the voicemail options on", async () => {
  const { dials } = w;
  const bad = await cli("call", "+14155550123", "--brief-file", briefFile(brief()), "--voicemail", "hangup", "--voicemail-message", "Hi.");
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /can't be used/);
  assert.equal(w.dials, dials);

  const c = w.expectCall();
  const good = await cli("call", "+14155550123", "--brief-file", briefFile(c.brief), "--voicemail-message", "Please call Robin back.");
  assert.equal(JSON.parse(good.stdout).job_id, c.id);
  await c.connect();
  assert.match(c.instructions(), /exactly these words.*"Please call Robin back\."/);
});

test("the voicemail choice reaches the voice agent", async () => {
  const instructions = async (options) => {
    const c = await w.call({}, options);
    await c.connect();
    return c.instructions();
  };
  const unset = await instructions();
  assert.match(unset, /NEVER leave a message, even if the brief asks for one/);
  assert.match(await instructions({ voicemail: "hangup" }), /NEVER leave a message/);
  const fromBrief = await instructions({ voicemail: "message" });
  assert.match(fromBrief, /leave a message.*only from what you may share/);
  assert.doesNotMatch(fromBrief, /unless the brief asks/);
  assert.match(await instructions({ voicemail: "message", voicemail_message: "Hi, Robin called." }), /exactly these words.*"Hi, Robin called\."/);
});

const voicemailSummary = (fields) => () => Response.json({ choices: [{ message: { content: JSON.stringify({ outcome: "voicemail", summary: "Voicemail.", ...fields }) } }] });

for (const [name, { reply, spoke = true, claimed = true }, expected] of [
  ["comes from the summary", { reply: voicemailSummary({ message_left: true }), claimed: false }, true],
  ["comes from the summary when the agent claims otherwise", { reply: voicemailSummary({ message_left: false }) }, false],
  ["comes from the agent when the summary fails", { reply: status(500) }, true],
  ["is false when the agent never spoke", { reply: voicemailSummary({ message_left: true }), spoke: false }, false],
  ["is false when the agent never spoke and the summary fails", { reply: status(500), spoke: false }, false],
  ["is left out when nobody knows", { reply: status(500), claimed: null }, undefined],
  ["is left out for other outcomes", { reply: voicemailSummary({ outcome: "done", message_left: true }) }, undefined],
]) {
  test(`whether a voicemail message was left ${name}`, async () => {
    const c = await w.call({ summary: reply });
    await c.connect();
    await c.say(GREETING);
    if (spoke) c.voice({ type: "response.output_audio_transcript.done", transcript: "Please call Robin back." });
    c.tool("end_call", JSON.stringify({ outcome: "voicemail", notes: "Voicemail.", message_left: claimed }));
    await until("the end of the call", async () => (await c.events()).some((e) => e.type === "end_call"));
    await c.twilio("completed");
    assert.equal((await c.done()).report.message_left, expected);
    const line = `agent hung up: voicemail${{ true: ", left a message", false: ", no message left" }[claimed] ?? ""}`;
    const { progress } = await w.mcp("phonecall_watch", { job_id: c.id });
    assert.equal(progress.find((l) => l.includes("hung up")), `· ${line}`);
    assert.ok((await cli("watch", c.id)).stderr.includes(`${line} (Voicemail.)`));
  });
}

// ---- Simulated calls ----

async function simulatedCall() {
  const c = await w.call({}, { to: undefined, simulate: "You are a phone menu. Say: press 1 for orders." });
  assert.equal(c.started.status, 201);
  await c.connectSim();
  return c;
}

async function simQuiet(c, args) {
  const outputs = () => c.simSent.filter((m) => m.item?.type === "function_call_output").length;
  const before = outputs();
  c.sim({ type: "response.function_call_arguments.done", name: "stay_quiet", call_id: "sim-tool", arguments: JSON.stringify(args) });
  await until("the tool output", () => outputs() > before);
}

test("a simulated callee gets its persona, and both sides join the call", async () => {
  const c = await simulatedCall();
  await c.connect();
  const { session } = c.simSent.find((m) => m.type === "session.update");
  assert.match(session.instructions, /You are a phone menu\. Say: press 1 for orders\./);
  assert.deepEqual(session.tools.map((t) => t.name), ["stay_quiet"]);
  assert.doesNotMatch(c.instructions(), /press 1 for orders/);
  await c.twilio("completed");
  await c.done();
});

test("a simulated callee that stays quiet speaks again only if it said when", async () => {
  const c = await simulatedCall();
  await simQuiet(c, {});
  await pause(300);
  assert.equal(c.simPrompts(), 1);
  await simQuiet(c, { seconds: 10 });
  await pause(200);
  assert.equal(c.simPrompts(), 1);
  await until("the next turn", () => c.simPrompts() === 2);
  await pause();
  assert.equal(c.simPrompts(), 2);
});

test("a simulated callee's pause starts after its line has played, and lasts a minute at most", async () => {
  const c = await simulatedCall();
  c.sim({ type: "response.output_audio_transcript.done", transcript: "x".repeat(200) }); // 14 seconds of speech
  await simQuiet(c, { seconds: 1 });
  await pause(400);
  assert.equal(c.simPrompts(), 1);
  await until("the next turn", () => c.simPrompts() === 2);
  await simQuiet(c, { seconds: 3600 });
  await until("the turn after the longest pause", () => c.simPrompts() === 3);
});

test("a simulated callee's pause ends when it speaks sooner or the call ends", async () => {
  const c = await simulatedCall();
  await simQuiet(c, { seconds: 5 });
  c.sim({ type: "response.created" });
  await pause();
  assert.equal(c.simPrompts(), 1);
  await simQuiet(c, { seconds: 5 });
  await c.twilio("completed");
  await c.done();
  await pause();
  assert.equal(c.simPrompts(), 1);
});

// ---- Keypad ----

test("keypad presses are readable in the MCP log and the CLI, whatever shape xAI sends", async () => {
  const c = await w.call();
  await c.connect();
  const shapes = ['{"digits":"12#"}', '{"digit":0}', '{"keys":["1","*"]}', '"07"', "#", '{"digits":""}', "{}", "null", '{"other":"x"}', '{"duration_ms":250}', ""];
  for (const args of shapes) c.tool("send_dtmf", args);
  await until("the presses", async () => (await c.events()).filter((e) => e.type === "dtmf").length === shapes.length);
  await c.twilio("completed");
  await c.done();
  const expected = ["12#", "0", "1*", "07", "#", ...Array(6).fill("unknown keys")].map((k) => `# pressed ${k}`);
  const { progress } = await w.mcp("phonecall_watch", { job_id: c.id });
  assert.deepEqual(progress.filter((l) => l.startsWith("#")), expected);
  const { stderr } = await cli("watch", c.id);
  assert.deepEqual(stderr.split("\n").filter((l) => l.includes("# pressed")).map((l) => l.slice(l.indexOf("#"))), expected);
  const setup = c.sent.find((m) => m.type === "session.update");
  assert.deepEqual(setup.session.tools.find((t) => t.name === "send_dtmf"), { type: "function", name: "send_dtmf" });
});

const MENU = "For orders, press 1. For hours, press 2.";

async function press(c, digits) {
  const presses = async () => (await c.events()).filter((e) => e.type === "dtmf").length;
  const before = await presses();
  c.tool("send_dtmf", JSON.stringify({ digits }));
  await until("the press", async () => (await presses()) > before);
}

const ended = async (c) => (await c.events()).find((e) => e.type === "end_call")?.data;

test("the fourth press answering the same menu prompt ends the call", async () => {
  const c = await openedCall();
  for (const parts of [[MENU], [MENU.toLowerCase()], ["For orders, press 1.", "For hours, press 2."]]) {
    for (const part of parts) await c.say(part);
    await press(c, "3");
  }
  assert.equal(await ended(c), undefined);
  await c.say(MENU);
  await press(c, "0");
  assert.deepEqual(await ended(c), { outcome: "not_done", notes: "The phone menu kept repeating the same prompt." });
  await until("the voice hangup", () => c.xaiHangups);
});

test("a menu that keeps rejecting the choice ends the call", async () => {
  const c = await openedCall();
  await c.say(MENU);
  for (let i = 0; i < 5; i++) {
    await press(c, "3");
    await c.say(`Sorry, that isn't a valid option. ${MENU}`);
  }
  assert.equal((await ended(c)).outcome, "not_done");
});

test("typing digits one by one, nested menus and repeated hold messages don't end the call", async () => {
  const c = await openedCall();
  await c.say("Enter your ten digit phone number.");
  for (const digit of "4155550123#") await press(c, digit);
  for (let level = 1; level <= 5; level++) {
    await c.say(`You entered code ${level}.`);
    await c.say("If that's correct, press 1.");
    await press(c, "1");
  }
  for (let i = 0; i < 5; i++) await c.say("Your call is important to us.");
  await press(c, "0");
  await pause(200);
  assert.deepEqual([await ended(c), c.xaiHangups], [undefined, 0]);
});

function summary(text) {
  return Response.json({ choices: [{ message: { content: JSON.stringify({ outcome: "done", summary: text }) } }] });
}
