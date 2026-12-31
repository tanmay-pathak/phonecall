import { PRICES, TICKS_PER_MICRO } from "./prices";
import type { CostLine, CostSum, CostsView } from "./protocol";
import type { Env, Job } from "./types";

const STATE = "costs";
const REQUEST_TIMEOUT_MS = 10_000;
const PUBLISH_RETRY_MS = 30_000;
const MAX_USAGE = 2_000;
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
// The first lookup comes right after the report. These are the waits after each one that finds no price, about a day in all.
const RETRY_MS = [15 * SEC, MIN, 5 * MIN, 15 * MIN, HOUR, 3 * HOUR, 8 * HOUR, 12 * HOUR];

type Role = "agent" | "sim";
type Span = { startedAt: number; endedAt: number | null };
// `other` is a currency that isn't USD. Null means that Twilio has no price yet.
type Price = { micros: number } | { other: string } | null;
type Attempt = { model: string; micros: number | null; problem: "unfinished" | "timeout" | "unreported" | null };

interface Saved {
  // The call was made before costs were collected, so its text inputs and summary are unknown.
  older: boolean;
  sessions: (Span & { role: Role; textInputs: number })[];
  stream: Span | null;
  summaries: Attempt[];
  // Missing in calls from before briefs were prepared.
  preparations?: Attempt[];
  parent: Price;
  // The legs that the call opened. Null until Twilio has listed them.
  children: Price[] | null;
  lookups: number;
  // When to ask Twilio again. Null before the call ends, and once there is nothing left to ask.
  lookupAt: number | null;
  // The list of calls has the latest total.
  published: boolean;
}

export interface OlderCall {
  // Twilio was told to copy the audio.
  streamed: boolean;
  summarized: boolean;
}

const spanMs = ({ startedAt, endedAt }: Span) => Math.max(0, (endedAt ?? startedAt) - startedAt);
const usd = (micros: number) => `$${micros / 1_000_000}`;
const clock = (ms: number) => `${Math.floor(ms / MIN)}:${String(Math.floor((ms % MIN) / SEC)).padStart(2, "0")}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// What one call cost. Nothing here can throw into a call or its report.
export class Costs {
  private saved: Saved | null = null;

  constructor(
    private storage: DurableObjectStorage,
    private env: Env,
    private publish: (total: CostSum) => Promise<void>,
  ) {
    this.safely("read the state", () => {
      storage.sql.exec(`CREATE TABLE IF NOT EXISTS voice_usage (at INTEGER, role TEXT, usage TEXT)`);
      this.saved = storage.kv.get<Saved>(STATE) ?? null;
    });
  }

  // ---- During the call ----

  begin(preparations: { model: string; usage?: unknown; error?: string }[]) {
    this.safely("start", () => {
      this.saved = { older: false, sessions: [], stream: null, summaries: [], preparations: preparations.map(({ model, usage, error }) => ({ model, ...charged(usage, error) })), parent: null, children: null, lookups: 0, lookupAt: null, published: false };
      this.store();
    });
  }

  // Watches one voice session from the moment it opens.
  meter(role: Role, ws: WebSocket) {
    const session = { role, startedAt: Date.now(), endedAt: null as number | null, textInputs: 0 };
    this.change("start a voice session", (s) => s.sessions.push(session));
    ws.addEventListener("message", ({ data }) => {
      if (typeof data === "string" && data.includes('"response.done"')) this.safely("save the usage", () => this.keepUsage(role, data));
    });
    ws.addEventListener("close", () => this.change("end a voice session", () => (session.endedAt ??= Date.now())));
    // Counts them here, so that no code which sends a message has to know about costs.
    this.safely("count text inputs", () => {
      const send = ws.send.bind(ws);
      ws.send = (message) => {
        send(message);
        this.safely("count a text input", () => {
          if (!isTextInput(message)) return;
          session.textInputs++;
          this.store();
        });
      };
    });
  }

  streamOpened() {
    this.change("start the stream", (s) => (s.stream = { startedAt: Date.now(), endedAt: null }));
  }

  streamClosed() {
    this.change("end the stream", ({ stream }) => stream && (stream.endedAt ??= Date.now()));
  }

  // Saved before the request, so a restart can't hide an attempt. The caller reports how it went.
  summaryStarted(model: string): (usage: unknown, error?: string) => void {
    const attempt: Attempt = { model, micros: null, problem: "unfinished" };
    this.change("start a summary", (s) => s.summaries.push(attempt));
    return (usage, error) => this.change("end a summary", () => Object.assign(attempt, charged(usage, error)));
  }

  // Safe to call again when the ending is resumed.
  finish(job: Job) {
    this.change("finish", (s) => {
      for (const span of [...s.sessions, s.stream]) if (span) span.endedAt ??= job.endedAt ?? Date.now();
      if (!s.lookups && !job.notPlaced) s.lookupAt ??= Date.now();
    });
  }

  // ---- Afterwards ----

  // Works out a call that was made before costs were collected. Does nothing if this call has costs already.
  recall(job: Job, call: () => OlderCall) {
    if (this.saved) return;
    this.safely("work out an older call", () => {
      const { streamed, summarized } = call();
      const startedAt = job.answeredAt ?? job.createdAt;
      const endedAt = job.durationSec ? startedAt + job.durationSec * SEC : Math.max(startedAt, job.endedAt ?? startedAt);
      const roles: Role[] = [...(job.xaiCallId ? ["agent" as const] : []), ...(job.simCallId ? ["sim" as const] : [])];
      this.saved = {
        older: true,
        sessions: roles.map((role) => ({ role, startedAt, endedAt, textInputs: 0 })),
        stream: streamed && job.answeredAt ? { startedAt, endedAt } : null,
        summaries: summarized ? [{ model: "", micros: null, problem: "unreported" }] : [],
        parent: null,
        children: null,
        lookups: 0,
        lookupAt: job.notPlaced ? null : Date.now(),
        published: false,
      };
      this.store();
    });
  }

  // When a finished call has to come back here next.
  get nextAt(): number | null {
    if (!this.saved) return null;
    const { lookupAt, published } = this.saved;
    if (published) return lookupAt;
    return Math.min(lookupAt ?? Infinity, Date.now() + PUBLISH_RETRY_MS);
  }

  // Does what is due, and can run again at any time.
  async tend(job: Job) {
    const s = this.saved;
    if (!s) return;
    try {
      if (s.lookupAt !== null && s.lookupAt <= Date.now()) await this.lookUp(s, job);
      if (s.published) return;
      await this.publish(this.view(job)!.total);
      s.published = true;
      this.store();
    } catch (err) {
      this.failed("tend", err);
    }
  }

  view(job: Job): CostsView | null {
    if (!this.saved) return null;
    const lines = [...twilioLines(this.saved, job), ...xaiLines(this.saved)];
    const of = (provider: CostLine["provider"]) => sum(lines.filter((l) => l.provider === provider));
    return { total: sum(lines), twilio: of("twilio"), xai: of("xai"), lines };
  }

  // What xAI said about usage, word for word. Its docs don't describe this, so it isn't used for any amount.
  get voiceUsage(): { at: number; role: string; usage: any }[] {
    try {
      return this.storage.sql
        .exec<{ at: number; role: string; usage: string }>(`SELECT at, role, usage FROM voice_usage ORDER BY rowid`)
        .toArray()
        .map((r) => ({ ...r, usage: JSON.parse(r.usage) }));
    } catch (err) {
      this.failed("read the usage", err);
      return [];
    }
  }

  // ---- Twilio ----

  private async lookUp(s: Saved, job: Job) {
    // Saved first, so that a crash can't make it ask for ever.
    const wait = RETRY_MS[s.lookups++];
    s.lookupAt = Date.now() + (wait ?? 0);
    s.published = false;
    this.store();
    const sid = job.twilioCallSid;
    if (sid) {
      const [parent, children] = await Promise.allSettled([s.parent ?? this.get(`Calls/${encodeURIComponent(sid)}.json`).then(readPrice), this.get(`Calls.json?ParentCallSid=${encodeURIComponent(sid)}`).then(readPrices)]);
      if (parent.status === "fulfilled") s.parent = parent.value;
      else this.failed("get the call's price", parent.reason);
      if (children.status === "fulfilled") s.children = children.value;
      else this.failed("get the second leg's price", children.reason);
      if (s.parent && s.children && !legs(s.children, job).includes(null)) s.lookupAt = null;
    }
    if (wait === undefined) s.lookupAt = null;
    // Again, in case the old total was published in the meantime.
    s.published = false;
    this.store();
  }

  private async get(path: string): Promise<any> {
    const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token } = this.env;
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/${path}`, {
      headers: { Authorization: `Basic ${btoa(`${sid}:${token}`)}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  }

  // ---- Storage ----

  private keepUsage(role: Role, data: string) {
    const event = JSON.parse(data);
    const usage = event.type === "response.done" ? JSON.stringify(event.response?.usage ?? event.usage) : undefined;
    if (usage && usage !== "null" && usage.length <= MAX_USAGE) this.storage.sql.exec(`INSERT INTO voice_usage (at, role, usage) VALUES (?, ?, ?)`, Date.now(), role, usage);
  }

  // A call that was live during the update to this version has no state, and is worked out later like an older one.
  private change(what: string, work: (s: Saved) => void) {
    if (!this.saved) return;
    this.safely(what, () => {
      work(this.saved!);
      this.store();
    });
  }

  private store() {
    this.storage.kv.put(STATE, this.saved);
  }

  private safely(what: string, work: () => void) {
    try {
      work();
    } catch (err) {
      this.failed(what, err);
    }
  }

  // Never the whole error, which could hold an address with the account in it.
  private failed(what: string, err: unknown) {
    const message = err instanceof Error && /^HTTP \d+$/.test(err.message) ? err.message : err instanceof Error ? err.name : "error";
    console.error(`costs: couldn't ${what}: ${message}`);
  }
}

// The legs to show. Once the voice agent has joined there was one, so a list without it isn't complete.
// Until Twilio has listed them, an answered call may have one too.
function legs(children: Price[] | null, job: Job): Price[] {
  if (children?.length) return children;
  return job.xaiCallId || (!children && job.answeredAt) ? [null] : [];
}

// Third parties report that xAI bills these: everything added to the conversation except audio and tool results.
function isTextInput(message: unknown): boolean {
  if (typeof message !== "string" || !message.includes('"conversation.item.create"')) return false;
  const { type, item } = JSON.parse(message);
  return type === "conversation.item.create" && item?.type !== "function_call_output" && !item?.content?.some?.((c: any) => c?.type === "input_audio" || c?.type === "audio");
}

// Twilio writes a charge as a negative number, like "-0.04200".
function readPrice(call: any): Price {
  const { price, price_unit: unit } = call ?? {};
  if (typeof price !== "string" || !/^-?\d+(\.\d+)?$/.test(price)) return null;
  if (typeof unit !== "string" || unit.toUpperCase() !== "USD") return { other: typeof unit === "string" ? unit.slice(0, 3) : "another currency" };
  return { micros: Math.round(Math.abs(Number(price)) * 1_000_000) };
}

function readPrices(list: any): Price[] {
  if (!Array.isArray(list?.calls)) throw new Error("no list of calls");
  return list.calls.map(readPrice);
}

function twilioLines(s: Saved, job: Job): CostLine[] {
  if (job.notPlaced) return [];
  const priced = (label: string, price: Price): CostLine => {
    const line = { provider: "twilio" as const, label };
    if (price && "micros" in price) return { ...line, state: "billed", micros: price.micros, detail: "" };
    if (price) return { ...line, state: "unavailable", detail: `Twilio bills this account in ${price.other}, not in US dollars.` };
    if (s.lookupAt !== null) return { ...line, state: "waiting", detail: "" };
    return { ...line, state: "unavailable", detail: job.answeredAt || job.xaiCallId ? "Twilio never reported a price." : "Twilio reported no price. Nobody answered this call." };
  };
  const lines = [priced(job.simulate ? "Call to the test callee" : "Phone call", s.parent), ...legs(s.children, job).map((price) => priced("Connection to xAI", price))];
  if (s.stream) {
    const minutes = Math.max(1, Math.ceil(spanMs(s.stream) / MIN));
    lines.push({ provider: "twilio", label: "Copy of the audio", state: "estimated", micros: minutes * PRICES.streamMinute, detail: `${plural(minutes, "minute")} at ${usd(PRICES.streamMinute)}, for listening and recording.` });
  }
  return lines;
}

const PROBLEMS = {
  unfinished: "The request was cut off, so its cost is unknown.",
  timeout: "The request timed out, so its cost is unknown.",
  unreported: "xAI reported no cost for this request.",
};

function charged(usage: unknown, error?: string): Pick<Attempt, "micros" | "problem"> {
  const ticks = (usage as { cost_in_usd_ticks?: unknown } | undefined)?.cost_in_usd_ticks;
  if (typeof ticks === "number" && Number.isFinite(ticks) && ticks >= 0) return { micros: Math.round(ticks / TICKS_PER_MICRO), problem: null };
  return { micros: null, problem: /timeout|timed out/i.test(error ?? "") ? "timeout" : "unreported" };
}

function attemptLines(title: string, attempts: Attempt[], older: boolean): CostLine[] {
  return attempts.map(({ model, micros, problem }, i) => {
    const line = { provider: "xai" as const, label: attempts.length > 1 ? `${title}, try ${i + 1}` : title };
    if (micros !== null) return { ...line, state: "billed", micros, detail: model };
    return { ...line, state: "unavailable", detail: older ? "Its cost wasn't saved when this call was made." : PROBLEMS[problem ?? "unreported"] };
  });
}

function xaiLines(s: Saved): CostLine[] {
  const voice: CostLine[] = s.sessions.map((session) => ({
    provider: "xai",
    label: session.role === "agent" ? "Caller's voice" : "Test callee's voice",
    state: "estimated",
    micros: Math.round((spanMs(session) * PRICES.voiceMinute) / MIN),
    detail: `${clock(spanMs(session))} at ${usd(PRICES.voiceMinute)} a minute${s.older ? ", from the length of the call" : ""}.`,
  }));
  const texts = s.sessions.reduce((n, { textInputs }) => n + textInputs, 0);
  if (texts) voice.push({ provider: "xai", label: "Text sent to the voice model", state: "estimated", micros: texts * PRICES.textInput, detail: `${plural(texts, "text input")} at ${usd(PRICES.textInput)} each.` });
  if (s.older && s.sessions.length) voice.push({ provider: "xai", label: "Text sent to the voice model", state: "unavailable", detail: "It wasn't counted when this call was made." });
  return [...attemptLines("Preparing the brief", s.preparations ?? [], s.older), ...voice, ...attemptLines("Writing the report", s.summaries, s.older)];
}

function sum(lines: CostLine[]): CostSum {
  const known = lines.flatMap((l) => ("micros" in l ? [l] : []));
  const states = new Set(known.map((l) => l.state));
  const missing = lines.some((l) => l.state === "waiting") ? "waiting" : lines.some((l) => l.state === "unavailable") ? "unavailable" : null;
  return {
    micros: known.length ? known.reduce((n, l) => n + l.micros, 0) : null,
    basis: states.size > 1 ? "mixed" : (known[0]?.state ?? null),
    missing,
  };
}
