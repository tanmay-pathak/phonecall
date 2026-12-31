import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { money, roundedText, sumText } from "../web/cost-section.js";
import { never, price, Response, startWorker, status, until } from "./fakes.mjs";

const DAY = 24 * 60 * 60_000;
const LOOKUPS = 9;
let w;
let cookie;

before(async () => {
  w = await startWorker();
  cookie = await w.signIn();
});
after(async () => {
  await w?.stop();
  assert.deepEqual(w?.unexpected, [], "the Worker made a request that has no fake");
});

const REPORT = { choices: [{ message: { content: JSON.stringify({ outcome: "done", summary: "The pizza is ordered." }) } }] };
const summary = () => Response.json({ ...REPORT, usage: { cost_in_usd_ticks: 12_345_678 } });
const noPrice = () => Response.json(price(null, null));

const open = async (c) => {
  const res = await w.browse("GET", `/app/calls/${c.id}/costs`, { cookie });
  assert.equal(res.status, 200);
  return res.json();
};
const settled = (c) =>
  until("the costs", async () => {
    const costs = await open(c);
    return costs.total.missing !== "waiting" && costs;
  });
const line = (costs, label) => costs.lines.find((l) => l.label === label);
const listed = async (c) => (await (await w.browse("GET", "/app/calls", { cookie })).json()).find((r) => r.id === c.id).cost;
const lookups = (c) => c.priceLookups.filter((l) => l === "call").length;

// A call with this much time on the line.
async function finished({ fakes = {}, options = {}, seconds = 136, stream = false } = {}) {
  const c = await w.call({ summary, ...fakes }, { record: false, ...options });
  await c.connect();
  if (options.simulate) await c.connectSim();
  if (stream) await c.openStream();
  await c.say("Your pizza will be ready at seven.");
  await c.stub.age(seconds * 1000);
  await c.twilio("completed", { CallDuration: String(seconds) });
  await c.done();
  return c;
}

// Skips the wait, and runs the lookup that was due at its end.
async function nextLookup(c) {
  const before = lookups(c);
  await c.stub.age(DAY);
  await c.stub.fireAlarm();
  await until("another lookup", () => lookups(c) > before);
  await until("its alarm to finish", async () => (await c.stub.alarmAt()) !== null || (await open(c)).total.missing !== "waiting");
}

function addsUp({ total, twilio, xai, lines }) {
  const sum = (provider) => lines.filter((l) => l.provider === provider).reduce((n, l) => n + (l.micros ?? 0), 0);
  assert.equal(twilio.micros ?? 0, sum("twilio"));
  assert.equal(xai.micros ?? 0, sum("xai"));
  assert.equal(total.micros, sum("twilio") + sum("xai"));
  for (const l of lines) assert.equal("micros" in l, l.state === "billed" || l.state === "estimated", JSON.stringify(l));
}

test("a call shows what was billed, what is estimated, and totals that add up", async () => {
  const c = await finished({ stream: true });
  const costs = await settled(c);
  addsUp(costs);
  const of = (label) => [line(costs, label).state, line(costs, label).micros];
  assert.deepEqual(of("Phone call"), ["billed", 42_000]);
  assert.deepEqual(of("Connection to xAI"), ["billed", 12_000]);
  assert.deepEqual(of("Copy of the audio"), ["estimated", 13_200], "136 seconds are 3 minutes");
  assert.deepEqual(of("Writing the report"), ["billed", 1235]);
  const voice = line(costs, "Caller's voice");
  assert.equal(voice.state, "estimated");
  assert.ok(voice.micros >= 181_333 && voice.micros < 195_000, `136 seconds at $0.08 a minute, not ${voice.micros}`);
  assert.equal(costs.total.basis, "mixed");
  assert.equal(costs.total.missing, null);
  await until("the list", async () => (await listed(c))?.micros === costs.total.micros);
  await until("no alarm", async () => (await c.stub.alarmAt()) === null);
  await open(c);
  await c.restart();
  assert.deepEqual(await open(c), costs, "saved");
  assert.equal(lookups(c), 1);
  assert.deepEqual((await c.api("GET", `/jobs/${c.id}`)).body.costs, costs);
});

// One turn in which the agent speaks and its audio finishes playing.
function speak(c, transcript, act = () => {}) {
  c.voice({ type: "response.created" });
  c.voice({ type: "response.output_audio_transcript.done", transcript });
  act();
  c.voice({ type: "response.done" });
  c.voice({ type: "output_audio_buffer.stopped" });
}

for (const [name, end] of [
  ["after its goodbye", async (c) => speak(c, "Thanks so much, bye.", () => c.tool("end_call", JSON.stringify({ outcome: "done", other_side: "person", goodbye: "this_turn", notes: "Ordered." })))],
  ["because the line went silent", async (c) => {
    for (let i = 0; i < 8 && !c.xaiHangups; i++) {
      const before = c.prompts();
      speak(c, "Hello, are you there?");
      await until("a prompt or the hangup", () => c.prompts() > before || c.xaiHangups, 3000);
    }
  }],
]) {
  test(`a call that the Worker hangs up ${name} gets its costs finished, even without Twilio's last callback`, async () => {
    const c = await w.call({ summary }, { record: false });
    await c.connect();
    await c.openStream();
    await until("the opening", () => c.prompts() === 1);
    await end(c);
    await until("the voice hangup", () => c.xaiHangups, 3000);
    await c.stub.age(60_000);
    // The first alarm ends the phone leg, and the second finishes the call.
    for (let i = 0; i < 3 && (await c.watch()).status !== "done"; i++) {
      await c.stub.fireAlarm();
      await until("the alarm to finish", async () => (await c.stub.alarmAt()) !== null || (await c.watch()).status === "done");
    }
    await c.done();
    const costs = await settled(c);
    addsUp(costs);
    assert.equal(costs.total.missing, null);
    for (const label of ["Caller's voice", "Copy of the audio"]) assert.equal(line(costs, label).state, "estimated");
    assert.ok(line(costs, "Caller's voice").micros >= 80_000, "the voice session was closed at the end of the call");
    await until("no alarm", async () => (await c.stub.alarmAt()) === null);
  });
}

test("there is no line for a copy of the audio that Twilio never sent", async () => {
  const costs = await settled(await finished());
  assert.equal(line(costs, "Copy of the audio"), undefined);
  assert.equal(costs.twilio.basis, "billed");
});

test("the text sent to the voice model is counted, but not tool results, and its raw usage is kept", async () => {
  const c = await w.call({ summary }, { record: false });
  await c.connect();
  await until("the hello", () => c.prompts() === 1);
  await c.say("Hello?");
  c.voice({ type: "response.output_audio_transcript.done", transcript: "Hi, I'd like to order a pizza." });
  c.voice({ type: "response.done", response: { usage: { billable_audio_seconds: 7 } } });
  c.tool("check_messages", "{}");
  await until("the tool result", () => c.outputs().length === 1);
  c.tool("request_input", JSON.stringify({ question: "Is $5 fine?" }));
  await until("the question", async () => (await c.watch()).pending.length);
  c.voice({ type: "response.done" });
  await c.api("POST", `/jobs/${c.id}/reply`, { question_id: "q1", answer: "Yes." });
  await until("the answer", () => c.answersGiven().length);
  await c.twilio("completed", { CallDuration: "60" });
  await c.done();
  const texts = line(await settled(c), "Text sent to the voice model");
  // One with the hello, and one with the answer.
  assert.deepEqual([texts.state, texts.micros], ["estimated", 8000]);
  const { voiceUsage } = (await c.api("GET", `/jobs/${c.id}`)).body;
  assert.deepEqual(voiceUsage.map(({ role, usage }) => [role, usage]), [["agent", { billable_audio_seconds: 7 }]]);
});

test("a late price is waited for, and the report doesn't wait", async () => {
  let ready = false;
  const c = await finished({ fakes: { price: () => (ready ? Response.json(price("-0.04200")) : noPrice()) } });
  await until("the first lookup", () => lookups(c) === 1);
  let costs = await open(c);
  assert.equal((await c.watch()).report.summary, "The pizza is ordered.");
  assert.deepEqual([line(costs, "Phone call").state, costs.total.missing], ["waiting", "waiting"]);
  assert.equal("micros" in line(costs, "Phone call"), false);
  await until("the list", async () => (await listed(c))?.missing === "waiting");
  ready = true;
  await nextLookup(c);
  costs = await settled(c);
  assert.deepEqual(line(costs, "Phone call").micros, 42_000);
  addsUp(costs);
  await until("the list", async () => (await listed(c))?.missing === null);
});

test("a price that never comes is given up on, and never counts as zero", async () => {
  const c = await finished({ fakes: { price: noPrice } });
  await until("the first lookup", () => lookups(c) === 1);
  let wait = 0;
  for (let n = 2; n <= LOOKUPS; n++) {
    await until("the next lookup to be planned", async () => (await c.stub.alarmAt()) > Date.now() + wait);
    wait = (await c.stub.alarmAt()) - Date.now();
    await nextLookup(c);
  }
  const costs = await settled(c);
  assert.equal(line(costs, "Phone call").state, "unavailable");
  assert.equal(costs.total.missing, "unavailable");
  addsUp(costs);
  await until("no alarm", async () => (await c.stub.alarmAt()) === null);
  await open(c);
  assert.equal(lookups(c), LOOKUPS);
});

test("failed lookups leave the call and its report alone", async () => {
  const c = await finished({ fakes: { price: status(500, { message: "private detail" }), legs: () => Response.json({ odd: true }) } });
  assert.equal((await c.watch()).report.summary, "The pizza is ordered.");
  assert.deepEqual(await c.errors(), []);
  await until("a lookup", () => lookups(c) === 1);
  const costs = await open(c);
  assert.deepEqual([line(costs, "Phone call").state, line(costs, "Connection to xAI").state], ["waiting", "waiting"]);
  assert.doesNotMatch(await c.stub.everythingStored(), /private detail/);
});

test("a call that nobody answered has no second leg and no voice session", async () => {
  const c = await w.call({ legs: () => Response.json({ calls: [] }), price: () => Response.json(price("-0.00100")) }, { brief: "Order a pizza." });
  await c.twilio("no-answer", { CallDuration: "0" });
  await c.done();
  const costs = await settled(c);
  assert.deepEqual(costs.lines.map((l) => [l.label, l.state, l.micros]), [["Phone call", "billed", 1000], ["Preparing the brief", "billed", 0]]);
  assert.deepEqual([costs.xai.micros, costs.total.micros], [0, 1000]);
});

test("a call that Twilio refused costs only what preparing its brief did, and asks for no price", async () => {
  const c = await w.call({ dial: status(400) }, { brief: "Order a pizza." });
  await c.done();
  const costs = await open(c);
  assert.deepEqual([costs.lines.map((l) => l.label), costs.total.micros, lookups(c)], [["Preparing the brief"], 0, 0]);
});

test("a price in another currency isn't shown as dollars", async () => {
  const c = await finished({ fakes: { price: () => Response.json(price("-0.04200", "EUR")) } });
  const phone = line(await settled(c), "Phone call");
  assert.equal(phone.state, "unavailable");
  assert.match(phone.detail, /EUR/);
});

test("a simulated call counts both voice sessions", async () => {
  const c = await finished({ options: { simulate: "You work at a pizza shop." } });
  const costs = await settled(c);
  addsUp(costs);
  assert.equal(line(costs, "Call to the test callee").micros, 42_000);
  for (const label of ["Caller's voice", "Test callee's voice"]) assert.ok(line(costs, label).micros >= 181_333, label);
});

test("a summary that timed out has an unknown cost, and every try is counted", async () => {
  const c = await finished({ fakes: { summary: (c) => (c.summaries === 1 ? never() : summary()) } });
  const costs = await settled(c);
  const [first, second] = [1, 2].map((n) => line(costs, `Writing the report, try ${n}`));
  assert.deepEqual([first.state, "micros" in first], ["unavailable", false]);
  assert.match(first.detail, /timed out/);
  assert.deepEqual([second.state, second.micros], ["billed", 1235]);
  assert.equal(costs.total.missing, "unavailable");
  addsUp(costs);
});

test("an older call gets its costs when it is first opened, and only then", async () => {
  const c = await finished({ options: { simulate: "You work at a pizza shop.", listen: true } });
  await settled(c);
  await until("no alarm", async () => (await c.stub.alarmAt()) === null);
  await c.stub.forgetCosts();
  await c.restart();
  await c.watch();
  await listed(c);
  assert.equal(lookups(c), 1, "the list asks for nothing");
  assert.equal((await open(c)).total.missing, "waiting");
  const costs = await settled(c);
  addsUp(costs);
  assert.deepEqual([line(costs, "Call to the test callee").state, line(costs, "Call to the test callee").micros], ["billed", 42_000]);
  for (const label of ["Caller's voice", "Test callee's voice"]) assert.deepEqual([line(costs, label).state, line(costs, label).micros], ["estimated", 181_333]);
  assert.equal(line(costs, "Copy of the audio").micros, 13_200);
  assert.equal(line(costs, "Writing the report").state, "unavailable");
  await open(c);
  await c.restart();
  await open(c);
  assert.equal(lookups(c), 2);
});

test("a live call has no costs yet, and a missing one is unknown", async () => {
  const c = await w.call();
  const get = async (id) => (await w.browse("GET", `/app/calls/${id}/costs`, { cookie })).status;
  assert.deepEqual([await get(c.id), await get("job_missing")], [409, 404]);
  assert.equal((await c.api("GET", `/jobs/${c.id}`)).body.costs, null);
});

test("waiting for a price doesn't delay deleting the recording or settling the minutes", async () => {
  const c = await w.call({ summary, price: noPrice }, { record: true });
  await c.connect();
  const stream = await c.openStream();
  for (let at = 0; at < 400; at += 20) stream.media("inbound", at, Buffer.alloc(160, 0x9f));
  await c.say("Hello.");
  stream.send({ event: "stop" });
  await until("the stream to close", () => stream.closed !== null);
  await c.twilio("completed", { CallDuration: "42" });
  await c.done();
  const recording = async () => (await c.api("GET", `/jobs/${c.id}`)).body.job.recording.state;
  await until("a planned lookup", async () => (await c.stub.alarmAt()) > Date.now() + 5000);
  assert.ok((await c.stub.alarmAt()) < Date.now() + 16_000);

  // The minutes can't be settled: that is tried again first, and the lookup isn't lost.
  await w.registry.failNextSettle();
  await c.stub.fireAlarm();
  await until("the settling to be tried again", async () => (await c.stub.alarmAt()) > Date.now() + 20_000);
  await nextLookup(c);
  assert.equal(await recording(), "saved");

  // The recording is due before the next lookup, so the alarm is set for the recording.
  await until("a lookup that is minutes away", async () => (await c.stub.alarmAt()) > Date.now() + 40_000);
  await c.stub.expireRecording(20_000);
  await c.restart();
  await nextLookup(c);
  await until("the recording's turn", async () => (await c.stub.alarmAt()) < Date.now() + 21_000);
  await c.stub.expireRecording();
  await c.restart();
  await open(c);
  const before = lookups(c);
  await c.stub.fireAlarm();
  await until("the expiry", async () => (await recording()) === "deleted");
  assert.equal(lookups(c), before);
  await until("the lookup to still be planned", async () => (await c.stub.alarmAt()) > Date.now() + 5000);
});

test("Twilio's late callback doesn't delay the next lookup", async () => {
  const c = await w.call({ summary, price: noPrice }, { record: false });
  await c.connect();
  await c.say("Hello.");
  c.ws.close(1011);
  await until("the hangup", async () => (await c.stub.storedJob()).phoneEnded, 6000);
  // Twilio's last callback hasn't come, so the alarm finishes the call.
  await c.stub.fireAlarm();
  await c.done();
  await until("a planned lookup", async () => (await c.stub.alarmAt()) > Date.now() + 5000);
  const planned = await c.stub.alarmAt();
  assert.ok(planned < Date.now() + 16_000);
  await c.twilio("completed", { CallDuration: "42" });
  assert.equal((await c.stub.storedJob()).durationSec, 42);
  assert.equal(await c.stub.alarmAt(), planned);
});

test("a total that couldn't reach the list is sent again before the next lookup", async () => {
  let ready = false;
  const c = await finished({ fakes: { price: () => (ready ? Response.json(price("-0.04200")) : noPrice()), legs: () => Response.json({ calls: [price(null)] }) } });
  await until("the list", async () => (await listed(c))?.missing === "waiting");
  for (let n = 0; n < 3; n++) await nextLookup(c);
  await until("a lookup that is minutes away", async () => (await c.stub.alarmAt()) > Date.now() + 10 * 60_000);
  ready = true;
  await w.registry.failCost(true);
  try {
    await nextLookup(c);
    await until("a retry within 30 seconds", async () => {
      const at = await c.stub.alarmAt();
      return at !== null && at <= Date.now() + 30_000;
    });
  } finally {
    await w.registry.failCost(false);
  }
  const before = lookups(c);
  await c.stub.fireAlarm();
  const { total } = await open(c);
  assert.equal(total.missing, "waiting");
  await until("the list", async () => (await listed(c))?.micros === total.micros);
  assert.equal(lookups(c), before, "Twilio isn't asked again early");
});

test("the alarm goes back to the recording's expiry once the price is in", async () => {
  const c = await w.call({ summary }, { record: true });
  await c.connect();
  const stream = await c.openStream();
  stream.media("inbound", 0, Buffer.alloc(160, 0x9f));
  await c.say("Hello.");
  await c.twilio("completed", { CallDuration: "42" });
  await c.done();
  await settled(c);
  await until("the expiry", async () => (await c.stub.alarmAt()) > Date.now() + 29 * DAY);
});

test("amounts keep enough digits, and say what they are", () => {
  assert.deepEqual([54_000, 181_333, 1235, 12, 0].map(money), ["$0.0540", "$0.1813", "$0.0012", "$0.000012", "$0.00"]);
  assert.deepEqual(sumText({ micros: null, basis: null, missing: "waiting" }), { amount: "Waiting for Twilio", mark: "" });
  assert.deepEqual(sumText({ micros: null, basis: null, missing: "unavailable" }), { amount: "Unknown", mark: "" });
  assert.deepEqual(sumText({ micros: 5000, basis: "mixed", missing: "waiting" }), { amount: "$0.0050", mark: "partly estimated, waiting for Twilio" });
  const rounded = (micros, basis, missing = null) => roundedText({ micros, basis, missing });
  assert.deepEqual([rounded(163_400, "billed"), rounded(163_400, "mixed"), rounded(163_400, "estimated", "waiting"), rounded(163_400, "billed", "unavailable")], ["$0.16", "about $0.16", "about $0.16 so far", "$0.16, part unknown"]);
  assert.deepEqual([rounded(12, "billed"), rounded(0, "billed"), rounded(null, null, "waiting")], ["under $0.01", "$0.00", "Waiting for Twilio"]);
});
