// Runs the real Worker and Durable Objects in local workerd. Twilio and xAI are faked where the
// Worker's fetches leave the runtime, so nothing here can reach the network or place a call.
import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare, Response, WebSocketPair } from "miniflare";
import { HELLO_NOTE } from "../src/prompt.ts";

export { Response };

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ORIGIN = "https://phonecall.test";
export const TOKEN = "test-token";
const SECRETS = {
  PHONECALL_TOKEN: TOKEN,
  XAI_API_KEY: "test-xai-key",
  XAI_WEBHOOK_SECRET: "test-webhook-secret",
  SIP_USERNAME: "test-sip-user",
  SIP_PASSWORD: "test-sip-password",
  TWILIO_ACCOUNT_SID: "test-account",
  TWILIO_AUTH_TOKEN: "test-twilio-token",
  TWILIO_PHONE_NUMBER: "+14155550100",
  PRINCIPAL_NAME: "Robin",
  SIM_NUMBER: "+14155550199",
  // Most tests share one Worker and leave calls open. tests/limits.test.mjs sets its own limits.
  MAX_SIMULTANEOUS_CALLS: "100",
  DAILY_CALL_MINUTES: "9999",
};

// A complete brief. `fields` replaces some of it.
export const brief = (fields = {}) => ({
  who: "Example Street Pizza, a pizza place",
  goal: "I'd like to order a large pepperoni pizza for pickup.",
  done: "They confirmed the order and a pickup time.",
  facts: [],
  questions: [],
  unknowns: [],
  may_agree: [],
  must_refuse: [],
  private: [],
  check_when: [],
  ...fields,
});

// The same as a file for the CLI. Returns its path.
export function briefFile(content) {
  const dir = mkdtempSync(join(tmpdir(), "phonecall-test-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "call.json");
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}

// What the text model answers when it prepares a brief. An empty one leaves the brief as it was sent.
export const preparedAs = (reply, ticks = 0) => () => Response.json({ choices: [{ message: { content: JSON.stringify({ clear: true, ...reply }) } }], usage: { cost_in_usd_ticks: ticks } });

// Fake answers, for the `fakes` argument of `call()`.
export const never = () => new Promise(() => {});
export const status = (code, body = {}) => () => Response.json(body, { status: code });

// A call as Twilio returns it. A price of null means that it isn't known yet.
export const price = (amount, unit = "USD") => ({ status: "completed", price: amount, price_unit: unit });

// Polls until `check` returns something truthy, and fails instead of hanging.
export async function until(what, check, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(20);
  }
}

// `assets` is the folder of pages to serve, `port` is where a browser can reach the Worker, and `speed` is how much faster its timers run.
// `settings` adds Worker secrets, and removes one that is undefined.
export async function startWorker({ assets = `${ROOT}web`, port = 0, speed = 20, settings = {} } = {}) {
  // Test files run at the same time, so each builds into its own folder.
  const outdir = `${ROOT}.wrangler/test-${process.pid}`;
  const build = spawnSync("npx", ["wrangler", "deploy", "tests/worker.ts", "--dry-run", "--outdir", outdir], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  if (build.status !== 0) throw new Error(`wrangler couldn't build the test Worker:\n${build.stdout}${build.stderr}`);

  const calls = [];
  const unexpected = [];
  // The preparation of every brief, which happens before there is a call. A test may replace the answer.
  const preparing = { requests: [], answer: preparedAs({}) };
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: "phonecall",
      modules: true,
      scriptPath: `${outdir}/worker.js`,
      compatibilityDate: "2026-11-01",
      bindings: Object.fromEntries(Object.entries({ ...SECRETS, ...settings, TEST_SPEED: String(speed) }).filter(([, value]) => value !== undefined)),
      durableObjects: {
        CALL_JOB: { className: "CallJob", useSQLite: true },
        REGISTRY: { className: "Registry", useSQLite: true },
      },
      assets: { directory: assets, binding: "ASSETS", routerConfig: { invoke_user_worker_ahead_of_assets: true, has_user_worker: true }, assetConfig: { html_handling: "none" } },
      port,
      outboundService: (req) => network(req, calls, unexpected, preparing),
    }),
  );
  const url = (await mf.ready).toString();
  rmSync(outdir, { recursive: true });
  const jobs = await mf.getDurableObjectNamespace("CALL_JOB");
  const registries = await mf.getDurableObjectNamespace("REGISTRY");

  async function api(method, path, body) {
    const res = await mf.dispatchFetch(ORIGIN + path, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, body: await res.json() };
  }

  // Prepares the fakes for the next call that something other than `call()` starts.
  function expectCall(fakes = {}) {
    const c = new FakeCall({ mf, api, jobs, n: calls.length + 1, fakes });
    calls.push(c);
    return c;
  }

  // A request from a browser. `cookie` is what `signIn` returned.
  const browse = (method, path, { cookie = "", origin = ORIGIN, body, headers = {} } = {}) =>
    mf.dispatchFetch(ORIGIN + path, {
      method,
      headers: { ...(cookie && { Cookie: cookie }), ...(origin && { Origin: origin }), ...headers },
      body: body && JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });

  async function signIn(ip = "203.0.113.1") {
    const res = await browse("POST", "/app/session", { body: { token: TOKEN }, headers: { "CF-Connecting-IP": ip } });
    if (res.status !== 204) throw new Error(`sign-in answered ${res.status}`);
    return res.headers.get("set-cookie").split(";")[0];
  }

  // A page's WebSocket. With `reads: false` it never acknowledges audio, like a phone that lost its signal.
  async function socket(path, cookie, { reads = true, origin } = {}) {
    const res = await browse("GET", path, { cookie, origin, headers: { Upgrade: "websocket" } });
    if (!res.webSocket) throw new Error(`the socket was refused: ${res.status}`);
    return new FakeSocket(res.webSocket, reads);
  }

  // Starts a call. `fakes` replaces the default Twilio or xAI answers for this call only.
  async function call(fakes = {}, options = {}) {
    const c = expectCall(fakes);
    if (options.brief) c.brief = options.brief;
    c.started = await api("POST", "/jobs", { to: "+14155550123", brief: c.brief, ...options });
    return c;
  }

  return {
    url,
    unexpected,
    preparing,
    api,
    call,
    expectCall,
    browse,
    signIn,
    socket,
    get dials() {
      return calls.reduce((n, c) => n + c.dials, 0);
    },
    mcp: async (name, args) => {
      const { body } = await api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      return JSON.parse(body.result.content[0].text);
    },
    registry: registries.get(registries.idFromName("main")),
    listed: async (id) => (await api("GET", "/jobs?limit=100")).body.find((j) => j.id === id)?.status,
    stop: () => mf.dispose(),
  };
}

class FakeSocket {
  messages = [];
  packets = [];
  closed = null;

  constructor(ws, reads) {
    this.ws = ws;
    ws.addEventListener("message", (m) => {
      if (typeof m.data === "string") return this.messages.push(JSON.parse(m.data));
      this.packets.push(Buffer.from(m.data));
      if (reads) ws.send("ack");
    });
    ws.addEventListener("close", (e) => (this.closed = e.code));
    ws.accept();
  }

  events() {
    return this.messages.filter((m) => m.type === "event").map((m) => m.event);
  }

  get audio() {
    return this.messages.filter((m) => m.type === "hello" || m.type === "audio").map((m) => m.state ?? m.audio).at(-1);
  }
}

class FakeCall {
  constructor({ mf, api, jobs, n, fakes }) {
    Object.assign(this, { mf, api, jobs, fakes });
    this.brief = brief({ facts: [{ label: "Test order", detail: `number ${n}.` }] });
    this.sid = `CA-test-${n}`;
    this.xaiCallId = `xai-test-${n}`;
    this.dials = 0;
    this.phoneHangups = [];
    this.priceLookups = [];
    this.xaiHangups = 0;
    this.summaries = 0;
    this.summaryRequests = [];
    this.sent = [];
    this.simCallId = `xai-sim-${n}`;
    this.simSent = [];
    // A test sets this to finish the agent's turns itself.
    this.holdTurns = false;
  }

  // A fresh stub each time, because a restart breaks existing ones.
  get stub() {
    return this.jobs.get(this.jobs.idFromName(this.id));
  }

  // Twilio's status callback, signed the way Twilio signs it.
  async twilio(callStatus, extra = {}) {
    const url = `${ORIGIN}/twilio/status/${this.id}`;
    const params = { CallSid: this.sid, CallStatus: callStatus, ...extra };
    const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
    const signature = createHmac("sha1", SECRETS.TWILIO_AUTH_TOKEN).update(data).digest("base64");
    const res = await this.mf.dispatchFetch(url, { method: "POST", headers: { "x-twilio-signature": signature }, body: new URLSearchParams(params).toString() });
    return res.status;
  }

  // Twilio's copy of the audio. By default it presents what the TwiML told Twilio to send.
  async openStream({ secret = this.twiml.match(/name="secret" value="([^"]+)"/)?.[1], callSid = this.sid } = {}) {
    const res = await this.mf.dispatchFetch(`${ORIGIN}/twilio/stream/${this.id}`, { headers: { Upgrade: "websocket" } });
    if (!res.webSocket) return { refused: res.status };
    const stream = { ws: res.webSocket, closed: null };
    stream.ws.addEventListener("close", (e) => (stream.closed = e.code));
    stream.ws.accept();
    stream.send = (msg) => stream.ws.send(JSON.stringify(msg));
    stream.send({ event: "connected", protocol: "Call", version: "1.0.0" });
    if (secret) stream.send({ event: "start", start: { callSid, tracks: ["inbound", "outbound"], customParameters: { secret }, mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } });
    // `bytes` is mu-law audio that starts `at` ms into the stream.
    stream.media = (track, at, bytes) => stream.send({ event: "media", media: { track, chunk: "1", timestamp: String(at), payload: Buffer.from(bytes).toString("base64") } });
    return stream;
  }

  // The callee answers, and xAI tells the Worker that the SIP leg arrived.
  async answer() {
    await this.twilio("in-progress");
    await this.sipLeg(this.xaiCallId, "X-Job-Id");
  }

  async sipLeg(callId, header) {
    const body = JSON.stringify({ type: "realtime.call.incoming", data: { call_id: callId, sip_headers: [{ name: header, value: this.id }] } });
    const id = randomUUID();
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", SECRETS.XAI_WEBHOOK_SECRET).update(`${id}.${ts}.${body}`).digest("base64");
    const res = await this.mf.dispatchFetch(`${ORIGIN}/xai/webhook`, { method: "POST", headers: { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${signature}` }, body });
    if (res.status !== 204) throw new Error(`webhook answered ${res.status}`);
  }

  async connect() {
    await this.answer();
    await until("the voice session to be set up", () => this.sent.some((m) => m.type === "session.update"));
  }

  async connectSim() {
    await this.sipLeg(this.simCallId, "X-Sim-Job");
    await until("the simulated callee's first turn", () => this.simPrompts() === 1);
  }

  sim(event) {
    this.simWs.send(JSON.stringify(event));
  }

  simPrompts() {
    return this.simSent.filter((m) => m.type === "response.create").length;
  }

  instructions() {
    return this.sent.find((m) => m.type === "session.update").session.instructions;
  }

  voice(event) {
    this.ws.send(JSON.stringify(event));
  }

  async say(text) {
    const heard = async () => (await this.events()).filter((e) => e.type === "said" && e.data.who === "them").length;
    const before = await heard();
    this.voice({ type: "conversation.item.added", item: { role: "user", type: "message", content: [{ type: "input_audio", transcript: text }] } });
    await until("the transcript", async () => (await heard()) > before);
  }

  tool(name, args) {
    this.voice({ type: "response.function_call_arguments.done", name, call_id: `tool-${randomUUID()}`, arguments: args });
  }

  // What the Worker returned from tool calls, including ones it added itself, but not the note with the first hello.
  outputs() {
    return this.sent.filter((m) => m.item?.type === "function_call_output").map((m) => JSON.parse(m.item.output)).filter((o) => o.note !== HELLO_NOTE);
  }

  answersGiven() {
    return this.outputs().flatMap((o) => o.answers ?? []);
  }

  // How many times the Worker asked the voice agent to speak.
  prompts() {
    return this.sent.filter((m) => m.type === "response.create").length;
  }

  cancels() {
    return this.sent.filter((m) => m.type === "response.cancel").length;
  }

  async watch(after = 0, timeout = 0) {
    return (await this.api("GET", `/jobs/${this.id}/watch?after=${after}&timeout=${timeout}`)).body;
  }

  async events() {
    return (await this.watch()).events;
  }

  async errors() {
    return (await this.events()).filter((e) => e.type === "error").map((e) => e.data.message);
  }

  done() {
    return until("the call to be done", async () => {
      const r = await this.watch();
      return r.status === "done" && r;
    });
  }

  // Drops everything in memory, as a deploy or an eviction does. Storage survives.
  async restart() {
    await this.stub.restart().catch(() => {});
  }
}

async function network(req, calls, unexpected, preparing) {
  const url = new URL(req.url);
  const path = url.pathname;
  const answer = (c, name, fallback) => (c.fakes[name] ?? fallback)(c);
  if (url.hostname === "api.twilio.com" && req.method === "GET") {
    const parent = url.searchParams.get("ParentCallSid");
    const c = calls.find((c) => c.sid === (parent ?? path.split("/").pop().replace(".json", "")));
    c.priceLookups.push(parent ? "legs" : "call");
    return parent ? answer(c, "legs", () => Response.json({ calls: [price("-0.01200")] })) : answer(c, "price", () => Response.json(price("-0.04200")));
  }
  const bySid = calls.find((c) => path.endsWith(`/Calls/${c.sid}.json`));

  if (url.hostname === "api.twilio.com" && path.endsWith("/Calls.json")) {
    const c = calls.at(-1);
    const params = new URLSearchParams(await req.text());
    c.dials++;
    c.twiml = params.get("Twiml");
    c.id = params.get("StatusCallback").split("/").pop();
    return answer(c, "dial", status(201, { sid: c.sid }));
  }
  if (url.hostname === "api.twilio.com" && bySid) {
    bySid.phoneHangups.push(new URLSearchParams(await req.text()).get("Status"));
    return answer(bySid, "phoneHangup", status(200));
  }
  if (url.hostname === "api.x.ai" && path === "/v1/realtime") {
    const callId = url.searchParams.get("call_id");
    const c = calls.find((c) => c.xaiCallId === callId || c.simCallId === callId);
    const sim = c.simCallId === callId;
    return answer(c, "voice", () => {
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener("message", (m) => {
        const event = JSON.parse(m.data);
        (sim ? c.simSent : c.sent).push(event);
        if (event.type === "response.create" && !c.holdTurns) server.send(JSON.stringify({ type: "response.done" }));
      });
      c[sim ? "simWs" : "ws"] = server;
      return new Response(null, { status: 101, webSocket: client });
    });
  }
  if (url.hostname === "api.x.ai" && path.endsWith("/hangup")) {
    const c = calls.find((c) => path.includes(`/${c.xaiCallId}/`));
    c.xaiHangups++;
    return answer(c, "xaiHangup", status(200));
  }
  if (url.hostname === "api.x.ai" && path === "/v1/chat/completions") {
    const request = await req.json();
    const { messages } = request;
    if (messages[0].role === "system") {
      preparing.requests.push(request);
      return preparing.answer(request, preparing.requests.length);
    }
    const order = (c) => c.brief.facts?.find((f) => f.label === "Test order")?.detail;
    const asks = (text) => text && messages[0].content.includes(text);
    const c = calls.find((c) => asks(order(c))) ?? calls.findLast((c) => !order(c) && asks(c.brief.goal ?? c.brief));
    c.summaries++;
    c.summaryRequests.push(request);
    c.reportPrompt = messages[0].content;
    return answer(c, "summary", () => Response.json({ choices: [{ message: { content: JSON.stringify({ outcome: "done", summary: "The pizza is ordered." }) } }] }));
  }
  unexpected.push(req.url);
  return new Response("no fake for this request", { status: 501 });
}
