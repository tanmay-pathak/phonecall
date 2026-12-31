import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CallState } from "../web/call-state.js";
import { brief, Response, startWorker, TOKEN, until } from "./fakes.mjs";

// Timers run 20 times faster here: a stream has 250 ms to authenticate, and a stalled listener 500 ms to catch up.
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

async function liveCall(options) {
  const c = await w.call({}, options);
  await c.connect();
  return c;
}
const events = (c, seq = 0, options) => w.socket(`/app/calls/${c.id}/events?after=${seq}`, cookie, options);
const audio = (c, options) => w.socket(`/app/calls/${c.id}/audio`, cookie, options);
const status = async (...args) => (await w.browse(...args)).status;
const LOUD = Buffer.alloc(160, 0x80);

// Sends `ms` of audio on both tracks, starting at `from`.
function talk(stream, from, ms) {
  for (let at = from; at < from + ms; at += 20) {
    stream.media("inbound", at, LOUD);
    stream.media("outbound", at, LOUD);
  }
}

function chunks(packets) {
  const all = [];
  for (const p of packets) for (let at = 0; at < p.length; at += 8 + p.readUInt16LE(at + 2)) all.push({ track: p[at], ms: p.readUInt32LE(at + 4), payload: p.subarray(at + 8, at + 8 + p.readUInt16LE(at + 2)) });
  return all;
}

// ---- Signing in ----

test("signing in sets a locked-down cookie that doesn't contain the token", async () => {
  const res = await w.browse("POST", "/app/session", { body: { token: TOKEN } });
  assert.equal(res.status, 204);
  const set = res.headers.get("set-cookie");
  assert.match(set, /^__Host-phonecall=[\w-]{72}; Path=\/; Max-Age=604800; HttpOnly; Secure; SameSite=Strict$/);
  assert.ok(!set.includes(TOKEN));
  assert.equal(await status("GET", "/app/session", { cookie: set.split(";")[0] }), 204);
});

test("nothing works without a valid session", async () => {
  const c = await liveCall();
  const tampered = cookie.slice(0, -1) + (cookie.endsWith("0") ? "1" : "0");
  for (const bad of ["", tampered, "__Host-phonecall=", `__Host-phonecall=${TOKEN}`]) {
    for (const [method, path] of [
      ["GET", "/app/session"],
      ["DELETE", "/app/session"],
      ["DELETE", "/app/sessions"],
      ["GET", "/app/calls"],
      ["POST", `/app/calls/${c.id}/hangup`],
      ["POST", `/app/calls/${c.id}/reply`],
      ["GET", `/app/calls/${c.id}/costs`],
      ["GET", `/app/calls/${c.id}/recording`],
      ["DELETE", `/app/calls/${c.id}/recording`],
      ["POST", `/app/calls/${c.id}/keep-recording`],
    ])
      assert.equal(await status(method, path, { cookie: bad }), 401, `${method} ${path}`);
    for (const kind of ["events", "audio"]) assert.equal(await status("GET", `/app/calls/${c.id}/${kind}`, { cookie: bad, headers: { Upgrade: "websocket" } }), 401);
  }
  assert.equal((await c.watch()).status, "connected");
});

test("an expired session stops working", async () => {
  const other = await startWorker();
  try {
    const old = await other.signIn();
    await other.registry.expireSessions();
    assert.equal((await other.browse("GET", "/app/calls", { cookie: old })).status, 401);
  } finally {
    await other.stop();
  }
});

test("the cookie and the bearer token don't work in each other's place", async () => {
  assert.equal(await status("GET", "/jobs", { cookie }), 401);
  assert.equal(await status("POST", "/mcp", { cookie, body: {} }), 401);
  assert.equal(await status("GET", "/app/calls", { headers: { Authorization: `Bearer ${TOKEN}` } }), 401);
});

test("bearer clients work without an Origin header", async () => {
  assert.equal(await status("GET", "/jobs", { origin: null, headers: { Authorization: `Bearer ${TOKEN}` } }), 200);
});

test("requests from another site are refused", async () => {
  const c = await liveCall();
  for (const origin of ["https://evil.example", "http://phonecall.test", "null", null]) {
    assert.equal(await status("POST", "/app/session", { origin, body: { token: TOKEN } }), 403);
    assert.equal(await status("POST", `/app/calls/${c.id}/hangup`, { origin, cookie }), 403);
    assert.equal(await status("DELETE", "/app/sessions", { origin, cookie }), 403);
    for (const kind of ["events", "audio"]) assert.equal(await status("GET", `/app/calls/${c.id}/${kind}`, { origin, cookie, headers: { Upgrade: "websocket" } }), 403);
  }
  assert.equal((await c.watch()).status, "connected");
});

test("repeated wrong tokens block that address, even for the right token", async () => {
  const attempt = (ip, token) => w.browse("POST", "/app/session", { body: { token }, headers: { "CF-Connecting-IP": ip } });
  for (let i = 0; i < 5; i++) assert.equal((await attempt(`2001:db8:1:2::${i}`, `wrong-${i}`)).status, 401);
  const blocked = await attempt("2001:db8:1:2::ffff", TOKEN);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 800);
  assert.equal(blocked.headers.get("set-cookie"), null);
  assert.equal((await attempt("2001:db8:1:3::1", TOKEN)).status, 204);
});

test("an oversized sign-in is refused", async () => {
  assert.equal(await status("POST", "/app/session", { body: { token: "x".repeat(100_000) } }), 413);
});

test("signing out closes that browser's pages, and signing out everywhere closes the rest", async () => {
  const c = await liveCall();
  const [mine, other] = [await w.signIn("203.0.113.8"), await w.signIn("203.0.113.9")];
  const open = (cookie) => w.socket(`/app/calls/${c.id}/events`, cookie);
  const [a, b] = [await open(mine), await open(other)];
  assert.match((await w.browse("DELETE", "/app/session", { cookie: mine })).headers.get("set-cookie"), /^__Host-phonecall=; .*Max-Age=0/);
  await until("the signed-out page to close", () => a.closed === 4001);
  assert.equal(await status("GET", "/app/calls", { cookie: mine }), 401);
  assert.equal(b.closed, null);
  await w.browse("DELETE", "/app/sessions", { cookie: other });
  await until("the other page to close", () => b.closed === 4001);
  cookie = await w.signIn();
});

// ---- Pages ----

test("pages carry strict headers and no secrets, and development files aren't served", async () => {
  for (const path of ["/", "/calls/job_123", "/app.js"]) {
    const res = await w.browse("GET", path);
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy");
    assert.match(csp, /default-src 'none'; script-src 'self'; style-src 'self'/);
    assert.ok(!/unsafe|\*/.test(csp));
    assert.match(csp, /media-src 'self';/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.match(res.headers.get("permissions-policy"), /microphone=\(\)/);
    assert.ok(!(await res.text()).includes(TOKEN));
  }
  for (const path of ["/tsconfig.json", "/.assetsignore", "/worklet.d.ts", "/dev/story.mjs", "/%2e%2e/package.json", "/index.html"]) assert.equal(await status("GET", path), 404, path);
});

test("the list has the calls, and an unknown call says so", async () => {
  const c = await liveCall();
  const rows = await (await w.browse("GET", "/app/calls", { cookie })).json();
  assert.equal(rows[0].id, c.id);
  assert.deepEqual(Object.keys(rows[0]), ["id", "to", "brief", "status", "created_at", "cost", "outcome"]);
  assert.equal(rows[0].outcome, null);
  const s = await events({ id: "job_missing" });
  await until("the socket to close", () => s.closed === 4004);
});

// ---- Transcript ----

test("a page gets what already happened, then what happens next, in order", async () => {
  const c = await liveCall();
  await c.say("Hello?");
  const s = await events(c);
  await until("the first line", () => s.events().some((e) => e.data.text === "Hello?"));
  assert.equal(s.messages[0].type, "hello");
  assert.equal(s.messages[0].call.to, "+14155550123");
  c.voice({ type: "response.created" });
  c.voice({ type: "response.output_audio_transcript.delta", delta: "Hi, " });
  c.voice({ type: "response.output_audio_transcript.delta", delta: "this is Alex" });
  await until("the partial text", () => s.messages.some((m) => m.type === "partial" && m.text === "Hi, this is Alex"));
  c.voice({ type: "input_audio_buffer.speech_started" });
  await until("the speaking sign", () => s.messages.some((m) => m.type === "speaking" && m.active));
  await c.twilio("completed");
  await until("the end", () => s.closed === 4000);
  assert.equal(s.events().at(-1).data.report.summary, "The pizza is ordered.");
  assert.deepEqual(s.events(), (await c.events()).filter((e) => e.type !== "debug"));
});

test("a page that reconnects, even after a restart, has every event once", async () => {
  const c = await liveCall();
  const state = new CallState();
  const follow = async () => {
    const s = await events(c, state.lastSeq);
    let read = 0;
    return { s, drain: () => { for (; read < s.messages.length; read++) state.apply(s.messages[read]); } };
  };
  const lines = () => state.events.filter((e) => e.type === "said").map((e) => e.data.text);
  let page = await follow();
  for (let i = 0; i < 12; i++) {
    const saying = c.say(`Line ${i}`);
    if (i % 3 === 1) {
      page.drain();
      page.s.ws.close();
      page = await follow();
    }
    await saying;
  }
  await until("every line", () => (page.drain(), lines().length === 12));
  await c.restart();
  await until("the socket to drop", () => page.s.closed !== null);
  await c.twilio("completed");
  await c.done();
  page = await follow();
  await until("the end", () => (page.drain(), page.s.closed === 4000));
  page.drain();
  assert.deepEqual(lines(), Array.from({ length: 12 }, (_, i) => `Line ${i}`));
  assert.deepEqual(state.events, (await c.events()).filter((e) => e.type !== "debug"));
  assert.equal(state.call.status, "done");
});

test("words being spoken survive the replay of earlier lines", () => {
  const state = new CallState();
  state.apply({ type: "hello", now: Date.now(), call: { status: "connected" }, audio: "off", partial: "Could you", speaking: false });
  state.apply({ type: "event", event: { seq: 1, at: 1, type: "said", data: { who: "agent", text: "Hi." } } });
  assert.equal(state.partial, "Could you");
});

test("a question joins the transcript once, when it is resolved", () => {
  const state = new CallState();
  state.apply({ type: "hello", now: Date.now(), call: { status: "connected" }, audio: "off", partial: "", speaking: false });
  let seq = 0;
  const event = (type, data) => state.apply({ type: "event", event: { seq: ++seq, at: seq, type, data } });
  const lines = () => state.lines.map((l) => [l.type, l.data.question, l.data.status, l.data.answer]);
  for (const id of ["q1", "q2", "q3"]) event("input_request", { id, question: `${id}?` });
  assert.deepEqual(lines(), []);

  event("answer", { id: "q1", answer: "Yes.", late: false });
  event("input_timeout", { id: "q2" });
  const resolved = [["question", "q1?", "answered", "Yes."], ["question", "q2?", "timed_out", null]];
  assert.deepEqual(lines(), resolved);

  event("answer", { id: "q2", answer: "No.", late: true });
  event("status", { status: "ended" });
  assert.deepEqual(lines().slice(2, 4), [["late_answer", "q2?", "answered", "No."], ["question", "q3?", "unanswered", null]]);
  event("done", { report: {} });
  assert.equal(state.lines.filter((l) => l.type === "question").length, 3);
});

test("text on a call reaches the page unchanged, whatever it contains", async () => {
  const c = await liveCall();
  const hostile = `<img src=x onerror=alert(1)></script><script>alert(2)</script>\u202e"'&\u0000`;
  await c.say(hostile);
  const s = await events(c);
  await until("the line", () => s.events().some((e) => e.data.text === hostile));
});

test("the owner can answer a question and hang up", async () => {
  const c = await liveCall();
  c.tool("request_input", JSON.stringify({ question: "Is eight okay?" }));
  await until("the question", async () => (await c.events()).some((e) => e.type === "input_request"));
  const post = (action, body) => w.browse("POST", `/app/calls/${c.id}/${action}`, { cookie, body });
  assert.equal((await post("reply", { question_id: "q1", answer: "  " })).status, 400);
  assert.equal((await post("reply", { question_id: "q1", answer: "x".repeat(2001) })).status, 400);
  assert.equal((await post("reply", { question_id: "q1", answer: "Eight is fine." })).status, 200);
  await until("the answer", () => c.answersGiven().some((a) => a.answer === "Eight is fine."));
  assert.equal((await post("reply", { question_id: "q1", answer: "Nine." })).status, 409);
  assert.equal((await post("hangup")).status, 204);
  await until("the voice hangup", () => c.xaiHangups === 1);
});

test("a hangup that neither xAI nor Twilio accepts is reported, and trying again ends the call", async () => {
  let refused = true;
  const answer = () => new Response(null, { status: refused ? 503 : 200 });
  const c = await w.call({ xaiHangup: answer, phoneHangup: answer });
  await c.connect();
  const hangup = () => w.browse("POST", `/app/calls/${c.id}/hangup`, { cookie });
  const failed = await hangup();
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /didn't accept it/);
  refused = false;
  assert.equal((await hangup()).status, 204);
});

test("a page that sends anything unexpected is disconnected", async () => {
  const c = await liveCall();
  const [e, a] = [await events(c), await audio(c)];
  e.ws.send("say something");
  a.ws.send(Buffer.from([1, 2, 3]));
  await until("both to close", () => e.closed === 1008 && a.closed === 1008);
  assert.equal((await c.watch()).status, "connected");
});

// ---- Live audio ----

test("the TwiML copies the audio and still dials xAI over SIP", async () => {
  const c = await w.call();
  assert.match(c.twiml, new RegExp(`^<Response><Start><Stream url="wss://phonecall.test/twilio/stream/${c.id}" track="both_tracks"><Parameter name="secret" value="[\\w-]{72}"/></Stream></Start><Dial><Sip username="test-sip-user" password="test-sip-password">sip:\\+14155550100@sip.voice.x.ai;transport=tls\\?X-Job-Id=${c.id}</Sip></Dial></Response>$`));
  const secret = c.twiml.match(/value="([\w-]{72})"/)[1];
  assert.ok(!JSON.stringify([await c.watch(), (await c.api("GET", `/jobs/${c.id}`)).body, await c.stub.storedJob()]).includes(secret));
});

test("a call with listening and recording off isn't copied at all", async () => {
  const c = await liveCall({ listen: false, record: false });
  assert.match(c.twiml, /^<Response><Dial><Sip /);
  assert.deepEqual(await c.openStream(), { refused: 403 });
  const s = await events(c);
  await until("the audio state", () => s.audio === "off");
  assert.equal((await w.api("POST", "/jobs", { to: "+14155550123", brief: brief(), listen: "yes" })).status, 400);
});

test("a stream with the wrong secret or call is dropped, and the right one still works", async () => {
  const c = await liveCall();
  const listener = await audio(c);
  for (const wrong of [{ secret: "guess" }, { callSid: "CA-other" }]) {
    const s = await c.openStream(wrong);
    talk(s, 0, 200);
    await until("the drop", () => s.closed === 1008);
  }
  const silent = await c.openStream({ secret: "" });
  await until("the timeout", () => silent.closed === 1008, 2000);
  assert.equal(listener.packets.length, 0);
  const real = await c.openStream();
  talk(real, 0, 200);
  await until("audio", () => listener.packets.length > 0);
  assert.deepEqual(await c.openStream(), { refused: 403 }, "the secret works once");
});

test("two listeners get the same audio, with both sides in sync", async () => {
  const c = await liveCall();
  const [a, b] = [await audio(c), await audio(c)];
  const stream = await c.openStream();
  talk(stream, 0, 1000);
  await until("the audio", () => a.packets.length >= 9 && b.packets.length >= 9);
  assert.deepEqual(a.packets, b.packets);
  const got = chunks(a.packets);
  for (const track of [0, 1]) {
    const times = got.filter((x) => x.track === track).map((x) => x.ms);
    assert.deepEqual(times, times.map((_, i) => i * 20));
  }
  assert.ok(got.every((x) => LOUD.equals(x.payload)));
});

test("a stalled listener loses audio and then the connection, and nobody else notices", async () => {
  const c = await liveCall();
  const [slow, good] = [await audio(c, { reads: false }), await audio(c)];
  const stream = await c.openStream();
  for (let at = 0; at < 6000; at += 100) {
    talk(stream, at, 100);
    await sleep(15);
  }
  await until("the slow one to be dropped", () => slow.closed === 4002);
  assert.equal(slow.packets.length, 20);
  await until("the other to have it all", () => good.packets.length >= 58);
  assert.equal(good.closed, null);
  assert.equal((await c.watch()).status, "connected");
});

test("losing the stream tells the page and leaves the call running", async () => {
  const c = await liveCall();
  const [page, listener] = [await events(c), await audio(c)];
  const stream = await c.openStream();
  talk(stream, 0, 200);
  await until("live audio", () => page.audio === "live" && listener.audio === "live");
  stream.ws.close();
  await until("the page to say it dropped", () => page.audio === "lost" && listener.audio === "lost");
  await c.say("Still here.");
  assert.equal((await c.watch()).status, "connected");
  assert.deepEqual([c.phoneHangups, c.xaiHangups, await c.errors()], [[], 0, []]);
});

test("nonsense on the stream is ignored", async () => {
  const c = await liveCall();
  const listener = await audio(c);
  const stream = await c.openStream();
  for (const media of [null, {}, { track: "inbound", timestamp: "-1", payload: "gICA" }, { track: "constructor", timestamp: "0", payload: "gICA" }, { track: "inbound", timestamp: "0", payload: "%%%" }]) stream.send({ event: "media", media });
  stream.ws.send("not json");
  talk(stream, 0, 200);
  await until("audio", () => listener.packets.length > 0);
  assert.ok(chunks(listener.packets).every((x) => x.track < 2 && x.payload.length === 160));
});

test("an answered call without audio is reported as lost", async () => {
  const c = await liveCall();
  const page = await events(c);
  await until("the notice", () => page.audio === "lost");
});

test("a restart before the stream joins doesn't lose the audio", async () => {
  const c = await w.call();
  await c.restart();
  await c.twilio("in-progress");
  const listener = await audio(c);
  const stream = await c.openStream();
  talk(stream, 0, 200);
  await until("audio", () => listener.packets.length > 0);
});

test("audio ends with the call, and none of it is stored unless the call is recorded", async () => {
  const c = await liveCall({ record: false });
  const listener = await audio(c);
  const stream = await c.openStream();
  talk(stream, 0, 400);
  await until("audio", () => listener.packets.length > 0);
  await c.twilio("completed");
  await until("both to close", () => listener.closed === 4000 && stream.closed !== null);
  await c.done();
  const stored = await c.stub.everythingStored();
  assert.ok(!stored.includes(LOUD.toString("base64").slice(0, 40)));
  assert.ok(!stored.includes("streamSecret"));
});
