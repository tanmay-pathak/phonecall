import assert from "node:assert/strict";
import { test } from "node:test";
import { cli, finishedCall, summary, w } from "./calls.mjs";
import { never, Response, startWorker, status, until } from "./fakes.mjs";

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
  assert.equal((await w.mcp("phonecall_list", { limit: 100 })).find((j) => j.id === c.id).outcome, "done");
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
    await until("the outcome in the list", async () => (await w.mcp("phonecall_list", { limit: 100 })).find((j) => j.id === c.id).outcome === outcome);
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
