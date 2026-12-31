import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { brief, briefFile, never, startWorker, status, TOKEN, until } from "./fakes.mjs";

const CLI = fileURLToPath(new URL("../cli/phonecall.mjs", import.meta.url));
const running = [];
let w;

async function worker(settings) {
  const started = await startWorker({ settings });
  running.push(started);
  return started;
}

before(async () => {
  w = await worker();
});
after(async () => {
  for (const started of running) await started.stop();
  assert.deepEqual(running.flatMap((r) => r.unexpected), [], "the Worker made a request that has no fake");
});

const list = async (on) => (await on.api("GET", "/jobs?limit=100")).body;

// ---- Allowed numbers ----

const REFUSED = {
  "911": /911, 988 or other N11/,
  "+1911": /911, 988 or other N11/,
  "988": /911, 988 or other N11/,
  "+1988": /911, 988 or other N11/,
  "411": /911, 988 or other N11/,
  "+19115550123": /911, 988 or other N11/,
  "+14159115550": /911, 988 or other N11/,
  "+19005550123": /premium/,
  "+19765550123": /premium/,
  "+14159760123": /premium/,
  "+18765550123": /876 isn't on phonecall's list/,
  "+12425550123": /242 isn't on phonecall's list/,
  "+18095550123": /809 isn't on phonecall's list/,
  "+17875550123": /US territory/,
  "+16715550123": /US territory/,
  "+17005550123": /700 isn't on phonecall's list/,
  "+19995550123": /999 isn't on phonecall's list/,
  "+14511555012": /isn't a valid US or Canadian number/,
  "+141555501234": /isn't a valid US or Canadian number/,
  "+442079460123": /only calls US and Canadian numbers/,
  "4155550123": /E\.164/,
};

test("numbers outside the US and Canada, and emergency, premium and unknown ones, are refused before dialing", async () => {
  const jobs = (await list(w)).length;
  for (const [to, reason] of Object.entries(REFUSED)) {
    const res = await w.api("POST", "/jobs", { to, brief: brief() });
    assert.equal(res.status, 400, to);
    assert.match(res.body.error, reason, to);
    assert.deepEqual(await w.mcp("phonecall_start", { to, brief: brief() }), { error: res.body.error }, to);
  }
  assert.equal(w.dials, 0);
  assert.equal((await list(w)).length, jobs);
});

test("US, Canadian and toll-free numbers are dialed", async () => {
  for (const to of ["+14155550123", "+19075550123", "+18085550123", "+14165550123", "+18005550123", "+18885550123", "+18004115550"]) {
    const c = await w.call({}, { to });
    assert.equal(c.started.status, 201, to);
    assert.equal(c.dials, 1, to);
    await c.twilio("completed", { CallDuration: "0" });
  }
});

// ---- Reservations ----

const start = (on, options = {}) => on.api("POST", "/jobs", { to: "+14155550123", brief: brief(), ...options });
const held = async (on, c) => (await on.registry.reservations()).find((r) => r.id === c.id);
const CALLS = /simultaneous call limit reached.*MAX_SIMULTANEOUS_CALLS/;
const MINUTES = /daily call minutes limit reached.*DAILY_CALL_MINUTES/;

test("parallel starts can't pass the simultaneous call limit, and simulated calls count", async () => {
  const on = await worker({ MAX_SIMULTANEOUS_CALLS: "3" });
  const c = on.expectCall();
  const started = await Promise.all(Array.from({ length: 10 }, (_, i) => start(on, { max_minutes: 1, ...(i % 2 && { to: undefined, simulate: "A shop." }) })));
  assert.equal(started.filter((r) => r.status === 201).length, 3);
  for (const r of started.filter((r) => r.status !== 201)) {
    assert.equal(r.status, 429);
    assert.match(r.body.error, CALLS);
  }
  assert.equal(c.dials, 3);
  assert.equal((await list(on)).length, 3, "a refused call isn't listed");
});

test("parallel starts can't pass the daily limit together", async () => {
  const on = await worker({ DAILY_CALL_MINUTES: "25" });
  const c = on.expectCall();
  const started = await Promise.all(Array.from({ length: 8 }, () => start(on)));
  assert.equal(started.filter((r) => r.status === 201).length, 2);
  for (const r of started.filter((r) => r.status !== 201)) assert.match(r.body.error, MINUTES);
  assert.equal(c.dials, 2);
  assert.equal((await start(on, { max_minutes: 5 })).status, 201, "a shorter call still fits");
});

test("with no settings, two calls and 60 minutes a day are allowed", async () => {
  const on = await worker({ MAX_SIMULTANEOUS_CALLS: undefined, DAILY_CALL_MINUTES: undefined });
  const calls = [await on.call({}, { max_minutes: 30 }), await on.call({}, { max_minutes: 30 })];
  assert.deepEqual(calls.map((c) => c.started.status), [201, 201]);
  assert.match((await start(on)).body.error, /2 of 2 calls/);
  await calls[0].twilio("completed", { CallDuration: "1741" });
  assert.match((await start(on, { max_minutes: 1 })).body.error, /0 of 60 are left/);
});

test("the HTTP API, MCP and CLI refuse a call with the same words", async () => {
  const on = await worker({ MAX_SIMULTANEOUS_CALLS: "0" });
  const { status: code, body } = await start(on);
  assert.equal(code, 429);
  assert.match(body.error, CALLS);
  assert.deepEqual(await on.mcp("phonecall_start", { to: "+14155550123", brief: brief() }), body);
  const run = spawnSync(process.execPath, [CLI, "call", "+14155550123", "--brief-file", briefFile(brief())], { encoding: "utf8", timeout: 5000, env: { ...process.env, PHONECALL_URL: on.url, PHONECALL_TOKEN: TOKEN } });
  assert.equal(run.status, 1);
  assert.equal(run.stderr.trim(), `phonecall: ${body.error}`);
  assert.equal(on.dials, 0);
  assert.deepEqual(await list(on), []);
});

test("a finished call counts its real length, rounded up, and only once", async () => {
  const c = await w.call({}, { max_minutes: 20 });
  assert.equal((await held(w, c)).minutes, 20);
  await c.connect();
  await c.twilio("completed", { CallDuration: "61" });
  await c.done();
  await c.twilio("completed", { CallDuration: "600" });
  await w.registry.settle(c.id, 9);
  await c.restart();
  await c.stub.fireAlarm();
  const { minutes, settled } = await held(w, c);
  assert.deepEqual([minutes, settled], [2, 1]);
});

test("calls that never connect release everything", async () => {
  for (const ending of ["busy", "no-answer", "failed", "canceled"]) {
    const c = await w.call();
    await c.twilio(ending, { CallDuration: "0" });
    const { minutes, settled } = await held(w, c);
    assert.deepEqual([minutes, settled], [0, 1], ending);
  }
  const refused = await w.call({ dial: status(400, { message: "number not verified" }) });
  assert.equal(refused.started.status, 502);
  const { minutes, settled } = await held(w, refused);
  assert.deepEqual([minutes, settled], [0, 1]);
});

test("a call that Twilio may have placed keeps its reservation until Twilio says it is over", async () => {
  const c = await w.call({ dial: status(500) });
  await c.done();
  assert.equal((await held(w, c)).settled, 0);
  await c.twilio("no-answer");
  const { minutes, settled } = await held(w, c);
  assert.deepEqual([minutes, settled], [0, 1]);
});

test("a cancelled call keeps its reservation until Twilio confirms, because they may have picked up", async () => {
  const c = await w.call();
  await c.twilio("ringing");
  await w.mcp("phonecall_hangup", { job_id: c.id });
  await c.stub.fireAlarm();
  await c.done();
  assert.deepEqual(c.phoneHangups, ["canceled"]);
  assert.equal((await held(w, c)).settled, 0);
  await c.twilio("canceled");
  const { minutes, settled } = await held(w, c);
  assert.deepEqual([minutes, settled], [0, 1]);
});

test("a late final callback that can't settle is tried again by the alarm", async () => {
  const c = await w.call();
  await c.twilio("ringing");
  await w.mcp("phonecall_hangup", { job_id: c.id });
  await c.stub.fireAlarm();
  await c.done();
  await until("the ending's alarm to be cleared", async () => (await c.stub.alarmAt()) === null);
  await w.registry.failNextSettle();
  await c.twilio("canceled").catch(() => {});
  assert.equal((await held(w, c)).settled, 0);
  assert.ok(await c.stub.alarmAt(), "a retry is scheduled");
  await c.stub.fireAlarm();
  await until("the reservation to settle", async () => (await held(w, c)).settled);
  assert.equal((await held(w, c)).minutes, 0);
});

test("a call interrupted by a restart settles once its phone leg is ended", async () => {
  const c = await w.call();
  await c.connect();
  await c.restart();
  await until("the phone hangup", async () => (await c.watch()) && c.phoneHangups.length);
  await until("the phone leg to be recorded as ended", async () => (await c.stub.storedJob()).phoneEnded);
  await c.stub.fireAlarm();
  await c.done();
  const { minutes, settled } = await held(w, c);
  assert.deepEqual([minutes, settled], [1, 1]);
});

test("a slot is free as soon as the call is over, before its report is written", async () => {
  const on = await worker({ MAX_SIMULTANEOUS_CALLS: "1" });
  const c = await on.call({ summary: never });
  await c.connect();
  await c.say("Hello.");
  c.twilio("completed", { CallDuration: "5" }).catch(() => {});
  await until("the reservation to settle", async () => (await held(on, c)).settled);
  assert.equal((await on.call()).started.status, 201);
  await c.done();
});

test("a job that never reports back frees its slot only after the call can't be live, and leaves the list", async () => {
  const on = await worker({ MAX_SIMULTANEOUS_CALLS: "1", DAILY_CALL_MINUTES: "15" });
  const c = await on.call();
  await on.registry.ageHolds(19);
  assert.match((await start(on, { max_minutes: 5 })).body.error, CALLS);
  assert.equal(await on.listed(c.id), "dialing");
  await on.registry.ageHolds(1);
  assert.equal(await on.listed(c.id), "done");
  assert.match((await start(on)).body.error, MINUTES, "its minutes still count today");
  assert.equal((await start(on, { max_minutes: 5 })).status, 201);
});

test("the daily limit resets, and a call that spans the reset counts toward the day it started", async () => {
  const on = await worker({ MAX_SIMULTANEOUS_CALLS: "2", DAILY_CALL_MINUTES: "10" });
  const c = await on.call();
  assert.match((await start(on)).body.error, MINUTES);
  await on.registry.startedYesterday();
  assert.equal((await on.call({}, { max_minutes: 4 })).started.status, 201);
  assert.match((await start(on, { max_minutes: 1 })).body.error, CALLS, "the call from yesterday is still live");
  await c.twilio("completed", { CallDuration: "600" });
  assert.equal((await start(on, { max_minutes: 6 })).status, 201, "its minutes don't count today");
});

test("an invalid setting refuses every call and names the setting", async () => {
  for (const name of ["MAX_SIMULTANEOUS_CALLS", "DAILY_CALL_MINUTES"]) {
    for (const value of ["", "off", "-1", "2.5", "1e9", "Infinity", "10000"]) {
      const on = await worker({ [name]: value });
      const res = await start(on);
      assert.equal(res.status, 503, `${name}=${value}`);
      assert.match(res.body.error, new RegExp(`${name} setting must be a whole number`));
      assert.equal(on.dials, 0);
      assert.deepEqual(await list(on), []);
      await on.stop();
      running.splice(running.indexOf(on), 1);
    }
  }
});

test("a call is refused if the limits can't be checked", async () => {
  const on = await worker();
  await on.registry.breakLimits();
  const res = await start(on);
  assert.equal(res.status, 503);
  assert.match(res.body.error, /limits couldn't be checked/);
  assert.equal(on.dials, 0);
});

test("max_minutes must be a number", async () => {
  assert.match((await start(w, { max_minutes: "ten" })).body.error, /max_minutes must be a number/);
});

test("a call started by an older version, with no reservation, still finishes", async () => {
  const c = await w.call();
  await w.registry.forgetReservation(c.id);
  await c.connect();
  await c.twilio("completed", { CallDuration: "42" });
  assert.equal((await c.done()).status, "done");
  assert.equal(await held(w, c), undefined);
});
