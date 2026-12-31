import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { decodeMulaw } from "../web/mulaw.js";
import { brief, briefFile, startWorker, TOKEN, until } from "./fakes.mjs";

const CANADA = "+14165550123";
const US = "+14155550123";
const TOLL_FREE = "+18005550123";
const DAY = 24 * 60 * 60_000;
const HEADER = 44;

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

// Different sounds, so a test can tell the sides and their order apart.
const packet = (byte, bytes = 160) => Buffer.alloc(bytes, byte);
const level = (byte) => Math.round(decodeMulaw(byte) * 32768);
const [THEM, AGENT, MARK] = [0x9f, 0x2f, 0xa5];

async function recorded(options, fakes) {
  const c = await w.call(fakes, { record: true, ...options });
  await c.connect();
  const stream = await c.openStream();
  return { c, stream };
}
const view = async (c) => (await c.api("GET", `/jobs/${c.id}`)).body.job.recording;
const events = (c) => w.socket(`/app/calls/${c.id}/events?after=0`, cookie);
const path = (c, action = "recording") => `/app/calls/${c.id}/${action}`;
const get = (c, headers = {}) => w.browse("GET", path(c), { cookie, headers });
const change = async (method, p) => {
  const res = await w.browse(method, p, { cookie });
  return { status: res.status, body: await res.json() };
};

function talk(stream, from, ms, tracks = ["inbound", "outbound"]) {
  for (let at = from; at < from + ms; at += 20) for (const t of tracks) stream.media(t, at, packet(t === "inbound" ? THEM : AGENT));
}

// Twilio stops the stream, and then reports the end.
async function hangUp(c, stream) {
  stream.send({ event: "stop" });
  await until("the stream to close", () => stream.closed !== null);
  await c.twilio("completed", { CallDuration: "42" });
  await c.done();
  await until("the final alarm", async () => {
    const at = await c.stub.alarmAt();
    return at === null || at > Date.now() + DAY;
  });
}

async function saved(options) {
  const { c, stream } = await recorded(options);
  talk(stream, 0, 400);
  await c.say("Hello.");
  await hangUp(c, stream);
  return c;
}

// The samples of the WAV file.
async function samples(c) {
  const file = Buffer.from(await (await get(c)).arrayBuffer());
  return new Int16Array(file.buffer.slice(file.byteOffset + HEADER, file.byteOffset + file.length));
}
const at = (pcm, ms) => pcm[ms * 8];

async function tool(c, name) {
  const before = c.outputs().length;
  c.tool(name, "{}");
  await until("the tool's answer", () => c.outputs().length > before);
  return c.outputs().at(-1);
}

// ---- The audio ----

test("both sides are recorded in time with each other, and played back mixed", async () => {
  const { c, stream } = await recorded();
  talk(stream, 0, 1000, ["inbound"]);
  talk(stream, 500, 1000, ["outbound"]);
  await hangUp(c, stream);
  const pcm = await samples(c);
  assert.equal(pcm.length, 1500 * 8);
  assert.deepEqual([at(pcm, 100), at(pcm, 700), at(pcm, 1200)], [level(THEM), level(THEM) + level(AGENT), level(AGENT)]);
  const { deleteAt, ...rest } = await view(c);
  assert.deepEqual(rest, { state: "saved", incomplete: false, seconds: 1.5 });
  assert.equal(deleteAt, (await c.stub.storedJob()).endedAt + 30 * DAY);
});

test("loud speech on both sides is clamped", async () => {
  const { c, stream } = await recorded();
  for (const t of ["inbound", "outbound"]) stream.media(t, 0, packet(0x80));
  await hangUp(c, stream);
  assert.ok((await samples(c)).every((x) => x === 32767));
});

test("missing audio keeps its length, and jitter doesn't cut the sound", async () => {
  const { c, stream } = await recorded();
  // The second and third are a little off, the packet at 60 ms is missing, and the last one comes late.
  for (const ms of [0, 23, 38, 80, 120, 100]) stream.media("inbound", ms, packet(THEM));
  await hangUp(c, stream);
  const pcm = await samples(c);
  const sound = level(THEM);
  assert.equal(pcm.length, 140 * 8);
  assert.ok(pcm.subarray(0, 60 * 8).every((x) => x === sound), "no holes from jitter");
  assert.ok(pcm.subarray(60 * 8, 80 * 8).every((x) => x === 0), "20 ms of silence");
  assert.ok(pcm.subarray(80 * 8).every((x) => x === sound));
});

test("timestamps that are always a little off don't move later audio", async () => {
  const { c, stream } = await recorded();
  for (let i = 0; i < 200; i++) stream.media("inbound", i * 21, packet(THEM));
  stream.media("inbound", 5000, packet(MARK));
  await hangUp(c, stream);
  const pcm = await samples(c);
  assert.deepEqual([at(pcm, 4999), at(pcm, 5000), pcm.length], [0, level(MARK), 5020 * 8]);
});

test("audio is stored in 5 second windows, and silence isn't stored", async () => {
  const { c, stream } = await recorded();
  talk(stream, 0, 6000);
  await until("the first windows", async () => (await c.stub.recordingRows()).length === 2);
  stream.media("inbound", 12_000, packet(THEM));
  // Late, for a window that is already stored, and across the edge of two windows.
  stream.media("inbound", 4990, packet(MARK));
  await hangUp(c, stream);
  assert.deepEqual(
    (await c.stub.recordingRows()).map((r) => [r.track, r.window, r.bytes]),
    [[0, 0, 40_000], [0, 1, 40_000], [0, 2, 40_000], [1, 0, 40_000], [1, 1, 40_000]],
  );
  const pcm = await samples(c);
  assert.equal(pcm.length, 12_020 * 8);
  const both = level(THEM) + level(AGENT);
  const marked = level(MARK) + level(AGENT);
  assert.deepEqual([4980, 4995, 5005, 5015, 11_000, 12_010].map((ms) => at(pcm, ms)), [both, marked, marked, both, 0, level(THEM)]);
});

// ---- Listening and recording are separate ----

test("a call can be recorded with listening off, and its page never hears about the audio", async () => {
  const c = await w.call({}, { listen: false, record: true });
  assert.match(c.twiml, /^<Response><Start><Stream /);
  const page = await events(c);
  await c.connect();
  const stream = await c.openStream();
  talk(stream, 0, 400);
  const listener = await w.socket(path(c, "audio"), cookie);
  await until("the listener to be turned away", () => listener.closed === 4000);
  await hangUp(c, stream);
  await until("the page to close", () => page.closed === 4000);
  assert.deepEqual([...new Set(page.messages.filter((m) => m.type === "hello" || m.type === "audio").map((m) => m.audio ?? m.state))], ["off"]);
  assert.equal(listener.packets.length, 0);
  assert.equal((await samples(c)).length, 400 * 8);
});

test("a recorded call can still be listened to live", async () => {
  const { c, stream } = await recorded();
  const listener = await w.socket(path(c, "audio"), cookie);
  talk(stream, 0, 400);
  await until("audio", () => listener.packets.length > 0);
});

// ---- What is recorded ----

async function choice(worker, options) {
  const c = await worker.call({}, { listen: false, ...options });
  assert.equal(c.started.status, 201);
  assert.equal(c.twiml.includes("<Stream"), c.started.body.recording, "the stream opens only for a recorded call");
  return c.started.body.recording;
}
const SIMULATED = { simulate: "A pizza shop.", to: undefined };

test("simulated calls and Canadian numbers are recorded by default, and US and toll-free ones aren't", async () => {
  for (const [options, expected] of [
    [{ to: CANADA }, true],
    [SIMULATED, true],
    [{ to: US }, false],
    [{ to: TOLL_FREE }, false],
    [{ to: US, record: true }, true],
    [{ to: TOLL_FREE, record: true }, true],
    [{ to: CANADA, record: false }, false],
    [{ ...SIMULATED, record: false }, false],
  ])
    assert.equal(await choice(w, options), expected, JSON.stringify(options));
});

for (const [setting, expected] of [
  [" ON ", true],
  ["off", false],
  ["yes", false],
])
  test(`RECORD set to "${setting}" ${expected ? "keeps the defaults" : "records only calls that ask for it"}`, async () => {
    const other = await startWorker({ settings: { RECORD: setting } });
    try {
      assert.equal(await choice(other, { to: CANADA }), expected);
      assert.equal(await choice(other, SIMULATED), expected);
      assert.equal(await choice(other, { to: US }), false);
      assert.equal(await choice(other, { to: TOLL_FREE }), false);
      assert.equal(await choice(other, { to: US, record: true }), true);
    } finally {
      await other.stop();
    }
  });

test("record has to be true or false", async () => {
  const { dials } = w;
  for (const record of ["yes", 1, null]) assert.equal((await w.api("POST", "/jobs", { to: CANADA, brief: brief(), record })).status, 400);
  assert.equal(w.dials, dials);
});

test("the CLI and MCP pass the choice on, and say what was chosen", async () => {
  const cli = async (...args) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../cli/phonecall.mjs", import.meta.url)), ...args], { env: { ...process.env, PHONECALL_URL: w.url, PHONECALL_TOKEN: TOKEN }, timeout: 5000 });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    await new Promise((resolve) => child.on("close", resolve));
    return { stdout, stderr };
  };
  for (const [flag, to, recording, words] of [
    ["--record", US, true, /this call is recorded/],
    ["--no-record", CANADA, false, /this call isn't recorded/],
  ]) {
    const c = w.expectCall();
    const { stdout, stderr } = await cli("call", to, "--brief-file", briefFile(c.brief), flag);
    assert.equal(JSON.parse(stdout).recording, recording);
    assert.match(stderr, words);
  }
  const c = w.expectCall();
  assert.equal((await w.mcp("phonecall_start", { to: US, brief: c.brief, record: true })).recording, true);
  assert.ok((await w.mcp("phonecall_watch", { job_id: c.id, timeout_seconds: 1 })).progress.includes("· recording the call's audio"));
  assert.equal((await w.mcp("phonecall_report", { job_id: c.id })).recording.state, "on");
});

// ---- What the caller says and does about it ----

test("the caller can check whether the call is recorded, and gets the truth", async () => {
  const { c } = await recorded({ record: false });
  const no = await tool(c, "check_recording");
  assert.equal(no.recorded, false);
  assert.match(no.note, /isn't being recorded.*written transcript of the call is kept/);
  const { c: on } = await recorded();
  const yes = await tool(on, "check_recording");
  assert.equal(yes.recorded, true);
  assert.ok(on.prompts() > 0, "it is asked to answer");
  assert.match(on.instructions(), /Asked about recording, call `check_recording` and say what it returns\. If they object, call `stop_recording` at once\. Don't raise it yourself/);
});

test("an objection deletes the audio for good, and the call and listening go on", async () => {
  const { c, stream } = await recorded();
  const [page, listener] = [await events(c), await w.socket(path(c, "audio"), cookie)];
  talk(stream, 0, 6000);
  await until("stored audio", async () => (await c.stub.recordingRows()).length > 0);
  const result = await tool(c, "stop_recording");
  assert.equal(result.recorded, false);
  assert.match(result.note, /its audio was deleted.*written transcript of the call is kept/);
  assert.deepEqual(await c.stub.recordingRows(), []);
  await until("the page to hear", () => page.messages.some((m) => m.type === "recording" && m.recording.by === "objection"));
  const before = listener.packets.length;
  talk(stream, 6000, 6000);
  await until("live audio to go on", () => listener.packets.length > before);
  assert.equal((await tool(c, "check_recording")).recorded, false);
  assert.equal((await c.watch()).status, "connected");
  await hangUp(c, stream);
  assert.deepEqual([await c.stub.recordingRows(), await view(c)], [[], { state: "deleted", by: "objection" }]);
  assert.equal((await get(c)).status, 404);
  assert.equal(await c.stub.alarmAt(), null);
});

test("an objection with listening off closes the stream, and a restart doesn't record again", async () => {
  const { c, stream } = await recorded({ listen: false });
  talk(stream, 0, 400);
  await tool(c, "stop_recording");
  await until("the stream to close", () => stream.closed !== null);
  await c.restart();
  assert.deepEqual(await c.openStream(), { refused: 403 });
  assert.deepEqual([await view(c), await c.stub.recordingRows()], [{ state: "deleted", by: "objection" }, []]);
  assert.ok(!(await c.stub.everythingStored()).includes("streamSecret"));
});

test("an objection before the stream has joined survives a restart", async () => {
  const c = await w.call({}, { record: true });
  await c.connect();
  await tool(c, "stop_recording");
  await c.restart();
  const stream = await c.openStream();
  talk(stream, 0, 6000);
  await hangUp(c, stream);
  assert.deepEqual([await view(c), await c.stub.recordingRows()], [{ state: "deleted", by: "objection" }, []]);
});

test("if deleting fails after an objection, the caller says so and the alarm deletes it", async () => {
  const { c, stream } = await recorded();
  talk(stream, 0, 6000);
  await until("stored audio", async () => (await c.stub.recordingRows()).length === 2);
  await c.stub.breakRecording();
  const result = await tool(c, "stop_recording");
  assert.equal(result.recorded, false);
  assert.match(result.note, /stopped for good.*isn't deleted yet, so don't say that it is/);
  await c.restart();
  await c.stub.mendRecording();
  assert.equal((await view(c)).state, "deleting");
  await c.stub.fireAlarm();
  await until("the audio to be deleted", async () => (await view(c)).state === "deleted");
  assert.deepEqual(await c.stub.recordingRows(), []);
});

// ---- Missing audio ----

test("a normal hangup leaves a complete recording, whichever message comes last", async () => {
  const { c, stream } = await recorded();
  talk(stream, 0, 400);
  // The audio and the end of the call use different connections, so the end could overtake it.
  await until("the audio to arrive", async () => (await c.stub.audioEnds()).every((end) => end === 400 * 8));
  await c.twilio("completed");
  await c.done();
  assert.ok(stream.closed);
  assert.equal((await view(c)).incomplete, false);
  assert.equal((await view(await saved())).incomplete, false);
});

test("a stream that drops leaves an incomplete recording", async () => {
  const { c, stream } = await recorded();
  const page = await events(c);
  talk(stream, 0, 400);
  stream.ws.close();
  await until("the page to hear", () => page.messages.some((m) => m.type === "recording" && m.recording.incomplete));
  assert.ok((await c.events()).some((e) => e.type === "recording" && e.data.state === "incomplete"));
  await c.twilio("completed");
  await c.done();
  const { state, incomplete, seconds } = await view(c);
  assert.deepEqual([state, incomplete, seconds], ["saved", true, 0.4]);
});

test("only a long time without any audio counts as missing", async () => {
  for (const [silentMs, incomplete] of [
    [9000, false],
    [10_000, true],
  ]) {
    const { c, stream } = await recorded();
    talk(stream, 0, 400);
    talk(stream, 400 + silentMs, 400, ["inbound"]);
    await hangUp(c, stream);
    assert.equal((await view(c)).incomplete, incomplete, `${silentMs} ms`);
  }
});

test("audio that ends long before the call is missing, unless Twilio stopped the stream", async () => {
  for (const stopped of [false, true]) {
    const { c, stream } = await recorded();
    // The last packet is the one that stores the first windows, so none arrives after the wait.
    talk(stream, 0, 5020);
    await until("stored audio", async () => (await c.stub.recordingRows()).length === 2);
    if (stopped) {
      stream.send({ event: "stop" });
      await until("the stream to close", () => stream.closed !== null);
    }
    await c.stub.ageLastAudio();
    await c.twilio("completed");
    await c.done();
    assert.equal((await view(c)).incomplete, !stopped, `stopped: ${stopped}`);
  }
});

test("a restart before the stream joins loses nothing", async () => {
  const c = await w.call({}, { listen: false, record: true });
  await c.restart();
  await c.twilio("in-progress");
  const stream = await c.openStream();
  talk(stream, 0, 400);
  await hangUp(c, stream);
  assert.deepEqual([(await view(c)).incomplete, (await samples(c)).length], [false, 400 * 8]);
});

test("a restart in the middle keeps what was stored and marks it incomplete", async () => {
  const { c, stream } = await recorded();
  talk(stream, 0, 6000);
  await until("stored audio", async () => (await c.stub.recordingRows()).length === 2);
  await c.restart();
  assert.deepEqual(await view(c), { state: "on", incomplete: true });
  await c.twilio("completed");
  await c.done();
  const { state, incomplete, seconds } = await view(c);
  assert.deepEqual([state, incomplete, seconds], ["saved", true, 5]);
  assert.equal(at(await samples(c), 4000), level(THEM) + level(AGENT));
});

test("a storage failure costs only that audio, not the call or the live audio", async () => {
  const { c, stream } = await recorded();
  const listener = await w.socket(path(c, "audio"), cookie);
  talk(stream, 0, 1000);
  await until("audio", () => listener.packets.length > 5);
  await c.stub.breakRecording();
  talk(stream, 5000, 1000);
  await until("the failure", async () => (await view(c)).incomplete);
  await c.stub.mendRecording();
  const before = listener.packets.length;
  talk(stream, 10_000, 1000);
  await until("more live audio", () => listener.packets.length > before + 5);
  await c.say("Still here.");
  await hangUp(c, stream);
  assert.equal((await c.watch()).report.summary, "The pizza is ordered.");
  const { state, incomplete } = await view(c);
  assert.deepEqual([state, incomplete], ["saved", true]);
  assert.equal(at(await samples(c), 10_500), level(THEM) + level(AGENT), "later audio is stored");
});

test("audio past the time that a call can last isn't stored", async () => {
  const { c, stream } = await recorded({ max_minutes: 1 });
  const limit = 6 * 60_000;
  stream.media("inbound", 0, packet(THEM));
  stream.media("inbound", 4_000_000_000, packet(THEM));
  stream.media("inbound", limit - 10, packet(THEM));
  stream.media("inbound", 20, packet(THEM));
  await hangUp(c, stream);
  const { incomplete, seconds } = await view(c);
  assert.deepEqual([incomplete, seconds], [true, 0.04]);
});

test("a call that nobody answers has no recording to play", async () => {
  const c = await w.call({}, { record: true });
  await c.twilio("no-answer");
  await c.done();
  assert.deepEqual(await view(c), { state: "empty" });
  assert.equal((await get(c)).status, 404);
});

// ---- Keeping and deleting ----

test("the alarm deletes a recording when it is due, and the transcript and report stay", async () => {
  const c = await saved();
  assert.ok((await c.stub.alarmAt()) > Date.now() + 29 * DAY);
  await c.stub.fireAlarm();
  await until("the alarm to be set for later again", async () => (await c.stub.alarmAt()) > Date.now() + 29 * DAY);
  assert.equal((await get(c)).status, 200, "an early alarm deletes nothing");
  await c.stub.expireRecording();
  await c.restart();
  await c.stub.fireAlarm();
  await until("the expiry", async () => (await view(c)).state === "deleted");
  assert.deepEqual([await view(c), await c.stub.recordingRows()], [{ state: "deleted", by: "expiry" }, []]);
  await until("no alarm", async () => (await c.stub.alarmAt()) === null);
  assert.equal((await c.watch()).report.summary, "The pizza is ordered.");
});

test("a kept recording isn't deleted, and an owner can delete one", async () => {
  const c = await saved();
  assert.equal((await change("POST", path(c, "keep-recording"))).body.deleteAt, null);
  assert.equal((await change("POST", path(c, "keep-recording"))).status, 200, "keeping twice is fine");
  await c.stub.fireAlarm();
  await until("the alarm to find nothing", async () => (await c.stub.alarmAt()) === null);
  await c.restart();
  assert.equal((await get(c)).status, 200);
  assert.deepEqual((await change("DELETE", path(c))).body, { state: "deleted", by: "owner" });
  assert.deepEqual(await c.stub.recordingRows(), []);
  for (const [method, p] of [["GET", path(c)], ["DELETE", path(c)], ["POST", path(c, "keep-recording")]]) assert.equal((await change(method, p)).status, 404);
});

test("an alarm that an older version used up is set again", async () => {
  const c = await saved();
  await c.stub.deleteAlarm();
  await c.restart();
  await c.watch();
  assert.ok((await c.stub.alarmAt()) > Date.now() + 29 * DAY);
});

test("keeping or deleting while the report is written doesn't stop the call from finishing", async () => {
  for (const [method, action, state] of [["POST", "keep-recording", "saved"], ["DELETE", "recording", "deleted"]]) {
    let write;
    const summary = () => new Promise((resolve) => (write = () => resolve(Response.json({ choices: [{ message: { content: JSON.stringify({ outcome: "done", summary: "Done." }) } }] }))));
    const { c, stream } = await recorded({}, { summary });
    talk(stream, 0, 400);
    await c.say("Hello.");
    const ended = c.twilio("completed");
    await until("the summary to start", () => c.summaries === 1);
    const alarm = await c.stub.alarmAt();
    assert.equal((await change(method, path(c, action))).status, 200);
    assert.equal(await c.stub.alarmAt(), alarm);
    write();
    await ended;
    assert.equal((await c.done()).report.summary, "Done.");
    assert.equal((await view(c)).state, state);
    // Reading the call during its price lookup can leave one alarm for a retry that isn't needed. It has to clear itself.
    await until("no alarm", async () => {
      const at = await c.stub.alarmAt();
      if (at > Date.now() + 1000) await c.stub.fireAlarm();
      return at === null;
    });
  }
});

test("settling a finished call and deleting its recording don't get in each other's way", async () => {
  const c = await saved();
  // A failure in the finished job's alarm: due audio still goes, and settling is tried again.
  await c.stub.expireRecording();
  await c.restart();
  await w.registry.failNextSettle();
  await c.stub.fireAlarm();
  await until("the expiry", async () => (await view(c)).state === "deleted");
  await until("a retry", async () => {
    const at = await c.stub.alarmAt();
    return at > Date.now() + 20_000 && at < Date.now() + 31_000;
  });
  await c.stub.fireAlarm();
  await until("no alarm", async () => (await c.stub.alarmAt()) === null);
});

test("a failed settlement keeps the later expiry", async () => {
  const c = await saved();
  await w.registry.failNextSettle();
  await c.stub.fireAlarm();
  await until("a retry", async () => (await c.stub.alarmAt()) < Date.now() + 31_000 && (await c.stub.alarmAt()) > Date.now() + 20_000);
  assert.equal((await change("POST", path(c, "keep-recording"))).status, 200);
  assert.ok((await c.stub.alarmAt()) < Date.now() + 31_000, "keeping leaves the retry alone");
  const other = await saved();
  await w.registry.failNextSettle();
  await other.stub.fireAlarm();
  await until("a retry", async () => (await other.stub.alarmAt()) < Date.now() + 31_000);
  await other.stub.fireAlarm();
  await until("the expiry to be back", async () => (await other.stub.alarmAt()) > Date.now() + 29 * DAY);
});

// ---- Playing it back ----

test("the file has the right headers, length and samples", async () => {
  const { c, stream } = await recorded();
  talk(stream, 0, 5400);
  await hangUp(c, stream);
  const res = await get(c);
  const file = Buffer.from(await res.arrayBuffer());
  const size = HEADER + 5400 * 16;
  assert.deepEqual([res.status, file.length, Number(res.headers.get("content-length"))], [200, size, size]);
  assert.deepEqual([file.toString("latin1", 0, 4), file.readUInt32LE(4), file.toString("latin1", 8, 16), file.readUInt32LE(40)], ["RIFF", size - 8, "WAVEfmt ", size - HEADER]);
  assert.deepEqual([file.readUInt16LE(20), file.readUInt16LE(22), file.readUInt32LE(24), file.readUInt16LE(34)], [1, 1, 8000, 16]);
  const headers = Object.fromEntries(["content-type", "accept-ranges", "cache-control", "x-content-type-options", "cross-origin-resource-policy", "content-disposition"].map((n) => [n, res.headers.get(n)]));
  assert.deepEqual(headers, {
    "content-type": "audio/wav",
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "content-disposition": `inline; filename="phonecall-${c.id}.wav"`,
  });
  const etag = res.headers.get("etag");
  assert.match(etag, /^"[^"]+"$/);

  const edge = HEADER + 80_000;
  for (const [range, start, end] of [
    ["bytes=0-1", 0, 2],
    ["bytes=0-", 0, size],
    ["bytes=43-47", 43, 48],
    ["bytes=101-1000", 101, 1001],
    [`bytes=${edge - 3}-${edge + 4}`, edge - 3, edge + 5],
    [`bytes=${size - 1}-`, size - 1, size],
    ["bytes=-7", size - 7, size],
    [`bytes=-${size * 2}`, 0, size],
    [`bytes=100-${size * 2}`, 100, size],
  ]) {
    const part = await get(c, { Range: range });
    const bytes = Buffer.from(await part.arrayBuffer());
    assert.deepEqual([part.status, part.headers.get("content-range"), Number(part.headers.get("content-length"))], [206, `bytes ${start}-${end - 1}/${size}`, end - start], range);
    assert.ok(bytes.equals(file.subarray(start, end)), range);
  }
  for (const range of ["bytes=5-2", "bytes=-", "bytes=a-b", "bytes=0-1,4-5", "lines=0-1"]) {
    const all = await get(c, { Range: range });
    assert.deepEqual([all.status, (await all.arrayBuffer()).byteLength], [200, size], range);
  }
  for (const range of [`bytes=${size}-`, "bytes=-0"]) {
    const none = await get(c, { Range: range });
    assert.deepEqual([none.status, none.headers.get("content-range")], [416, `bytes */${size}`], range);
  }
  for (const [ifRange, status] of [[etag, 206], ['"other"', 200]]) {
    const res = await get(c, { Range: "bytes=0-1", "If-Range": ifRange });
    await res.arrayBuffer();
    assert.equal(res.status, status);
  }
});

test("a download fails if the recording is deleted partway, instead of playing silence", async () => {
  const { c, stream } = await recorded({ max_minutes: 30 });
  for (let ms = 0; ms < 600_000; ms += 5000) stream.media("inbound", ms, packet(THEM));
  await hangUp(c, stream);
  const reader = (await get(c)).body.getReader();
  await reader.read();
  assert.equal((await change("DELETE", path(c))).status, 200);
  await assert.rejects(async () => {
    while (!(await reader.read()).done);
  });
});

test("only a signed-in page of this site can reach a recording", async () => {
  const c = await saved();
  const status = async (...args) => (await w.browse(...args)).status;
  const bearer = { Authorization: `Bearer ${TOKEN}` };
  for (const [method, p] of [["GET", path(c)], ["DELETE", path(c)], ["POST", path(c, "keep-recording")]]) {
    assert.equal(await status(method, p), 401);
    assert.equal(await status(method, p, { headers: bearer }), 401);
    if (method !== "GET") for (const origin of ["https://evil.example", null]) assert.equal(await status(method, p, { cookie, origin }), 403);
  }
  assert.equal(await status("GET", `/jobs/${c.id}/recording`, { headers: bearer }), 404);
  assert.equal((await get(c)).status, 200);
});

test("a live call's recording can't be played, kept or deleted yet", async () => {
  const { c } = await recorded();
  for (const [method, p] of [["GET", path(c)], ["DELETE", path(c)], ["POST", path(c, "keep-recording")]]) assert.equal((await change(method, p)).status, 409);
  assert.equal((await view(c)).state, "on");
  assert.equal((await change("GET", "/app/calls/job_unknown/recording")).status, 404);
});

test("a call from before there were recordings still loads", async () => {
  const c = await saved();
  await c.stub.forgetRecording();
  await c.stub.deleteAlarm();
  await c.restart();
  const page = await events(c);
  await until("the page", () => page.closed === 4000);
  assert.deepEqual(page.messages[0].call.recording, { state: "off" });
  assert.equal((await get(c)).status, 404);
  await c.stub.fireAlarm();
  await until("no alarm", async () => (await c.stub.alarmAt()) === null);
  assert.equal((await c.watch()).status, "done");
});
