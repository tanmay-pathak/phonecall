import { DurableObject } from "cloudflare:workers";
import { type Brief, briefGoal, type SentBrief, sentText } from "./brief";
import { Costs } from "./costs";
import { Live, unknownCall } from "./live";
import type { PrepareAttempt } from "./prepare";
import { ALREADY_SENT_NOTE, ANSWER_NOTE, callerInstructions, callerTools, GOODBYE_NOTE, GOODBYE_SAID_NOTE, HELLO_INSTRUCTIONS, HELLO_NOTE, HOLD_NOTE, NO_ANSWER_NOTE, NOT_SENT_NOTES, PUT_THROUGH_NOTE, QUIET_KINDS, RECAP_NOTE, type SilenceNote, silenceNote, simulatedCalleeInstructions, simulatedCalleeTools, summaryPrompt } from "./prompt";
import type { CallView, CostsView, RecordingView } from "./protocol";
import { Recorder } from "./recording";
import type { Refusal } from "./limits";
import { ANSWER_USED_MS, GOODBYE_MS, GOODBYE_SPEECH_MS, LAST_REPLY_MS, OPENER_MS, PUT_THROUGH_MS, type QuietKind, type Wait, WAITS } from "./waits";
import { isObject } from "./evidence";
import { askForJson, textModels } from "./text-model";
import type { AnswerRoute, Env, Job, JobEvent, JobStatus, Question, Report, Voicemail } from "./types";

const TERMINAL = new Set(["completed", "busy", "no-answer", "failed", "canceled"]);
// Rough speaking rate, used to wait for the goodbye to finish playing before hanging up.
const MS_PER_CHAR = 70;
// How far past that estimate to wait for xAI to report that playback finished.
const PLAYBACK_GRACE_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;
const SUMMARY_TIMEOUT_MS = 30_000;
// Tried when the first model is slow or fails. Grok 4.7 can't turn reasoning off, but this model can.
// While a call is live, the alarm checks this often that someone is still talking to the callee.
const CHECK_MS = 30_000;
const JOIN_MS = 20_000;
// How long after its time limit the job stops waiting for a call to end.
const GIVE_UP_AFTER_MIN = 5;
// When the callee hangs up, xAI may close its socket just before Twilio's final callback arrives.
const VOICE_CLOSED_GRACE_MS = 3_000;
const HANGUP_CHECK_MS = 10_000;
// Longer than both summary timeouts together.
const FINALIZE_RETRY_MS = 90_000;
const MAX_PRESSES_PER_PROMPT = 4;
const MAX_ASKS_PER_POINT = 2;
// Each question can keep the other side waiting for the whole answer timeout.
const MAX_ASKS_PER_CALL = 6;
// How long xAI gets to start its own reply after they stop talking.
const REPLY_STARTS_MS = 400;
// How long to wait for xAI to confirm a canceled turn.
const CANCEL_MS = 2_000;
// Kept out of the job, because reports return the job.
const STREAM_SECRET = "streamSecret";

export interface StartInput {
  id: string;
  to: string;
  brief: Brief;
  original: SentBrief;
  // The requests that prepared the brief, for the call's costs.
  preparations: PrepareAttempt[];
  origin: string;
  principal?: string;
  maxMinutes?: number;
  answerTimeoutSec?: number;
  simulate?: string;
  voicemail?: Voicemail;
  discloseAi?: boolean;
  listen?: boolean;
  record?: boolean;
}

type Answer = { question: string; answer: string | null; note?: string };
// `late` came after the goodbye.
type Queued = Answer & { id?: string; late?: boolean };
type Reply = { ok: true; delivered: boolean; note?: string };

// A question that timed out carries its own note.
const withNote = (answers: Answer[]) => (answers.some((a) => a.answer !== null) ? { answers, note: ANSWER_NOTE } : { answers });

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const send = (ws: WebSocket | null, msg: unknown) => ws?.send(JSON.stringify(msg));

const toolOutput = (callId: string, result: unknown) => ({
  type: "conversation.item.create",
  item: { type: "function_call_output", call_id: callId, output: JSON.stringify(result) },
});

function parseArgs(json: string): { parsed: unknown; args: Record<string, any> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json || "{}");
  } catch {}
  return { parsed, args: isObject(parsed) ? parsed : {} };
}

const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const listsChoices = (text: string) => /\b(press|dial|enter)\b|\b(say|saying) \W*\w+\W* (for|to)\b/i.test(text);

// "This call may be recorded" or "I'll transfer you", but not a menu, an offer to transfer or a line that is about to end.
function putsThrough(text: string) {
  if (listsChoices(text) || /\?\s*$|\b(good)?bye\b|\bclosed\b|\bunavailable\b|\bnot available\b|\bleave (a|your) message\b/i.test(text)) return false;
  return /\b(may|will|is|are|being) (be )?(being )?(recorded|monitored)\b|\b(transfer|connect|transferring|connecting) (you|your call)\b|\bput(ting)? you through\b|\b(stay|remain) on the line\b|\bplease (hold|wait) (while|for)\b/i.test(text);
}

// xAI doesn't document the arguments of its send_dtmf tool, so accept any likely field. Null means unknown.
function pressedKeys(args: Record<string, any>): string | null {
  for (const name of ["digits", "digit", "keys", "key", "tones", "tone", "dtmf", "event", "value"]) {
    const keys = [args[name] ?? ""].flat().join("").replace(/\s/g, "");
    if (/^[0-9a-dw*#,]+$/i.test(keys)) return keys;
  }
  return null;
}

// Adds the pressed keys to a keypress, whatever shape xAI sent.
const readable = (e: JobEvent): JobEvent => (e.type === "dtmf" ? { ...e, data: { ...e.data, pressed: pressedKeys(e.data) } } : e);

// One phone call: dials through Twilio, runs the Grok voice session, collects questions and the transcript.
export class CallJob extends DurableObject<Env> {
  job: Job | null = null;
  agent: WebSocket | null = null;
  sim: WebSocket | null = null;
  responseActive = false;
  userSpeaking = false;
  responseStartedAt = 0;
  audioEndsAt = 0;
  audioPlaying = false;
  hangupPending = false;
  hangupTimer: ReturnType<typeof setTimeout> | null = null;
  goodbyeAsked = false;
  // What happens once they've had time to reply after that: a prompt for the goodbye, or the hangup if it was said.
  closing: "say_goodbye" | "hang_up" | null = null;
  closingTimer: ReturnType<typeof setTimeout> | null = null;
  // The agent has spoken in its current turn.
  spokeThisTurn = false;
  // They haven't spoken since the agent's last words.
  awaitingReply = false;
  // The agent has ended the call for good, but they may still reply to its last words once.
  lastReplyOpen = false;
  goodbyeTimer: ReturnType<typeof setTimeout> | null = null;
  // The agent spoke and called no tool since, so nothing else would make it speak or end the call if they stay silent.
  leftWaiting = false;
  // Silent waits in a row, since anyone was last heard.
  unanswered = 0;
  // They asked for a moment, or a recording is on. It outlasts what the agent says meanwhile, like an answer to a quick question.
  held: "hold" | "recording" | null = null;
  // What was heard from them since the hold began or the agent last spoke. Words may mean that they are back.
  heardInHold: "sound" | "words" | null = null;
  // Set while the agent waits for a reply to its recap.
  awaitingConfirmation = false;
  // The goodbye was asked for only because nobody replied, so a reply cancels it.
  endingUnanswered = false;
  // Only their speech earns more time. Otherwise repeated quiet turns could keep a silent line open.
  heardSinceQuiet = false;
  // The call should be over by now: a hangup was sent, or the voice session is gone.
  ending = false;
  joining = false;
  simJoining = false;
  openerTimer: ReturnType<typeof setTimeout> | null = null;
  // The bare hello was asked for, and hasn't been heard yet.
  helloPending = false;
  // They have said something. A noise on the line doesn't count.
  heardWords = false;
  // The agent has spoken to someone it heard, so the opening is over.
  opened = false;
  // When a keypress or a transfer notice last meant that the call is being put through. Null once anything else is heard.
  putThroughAt: number | null = null;
  // A menu listed choices, and the agent hasn't pressed a key or had its look at the whole menu since.
  menuHeard = false;
  quietTimer: ReturnType<typeof setTimeout> | null = null;
  simTimer: ReturnType<typeof setTimeout> | null = null;
  simAudioEndsAt = 0;
  queue: Queued[] = [];
  // Questions whose answers the agent was given, until it next speaks.
  given: { id: string; late?: boolean }[] = [];
  // Replies waiting to learn whether their answer was used. Called when one is, or when the call ends.
  answerWaiters = new Set<() => void>();
  // Which question first raised the point that each question asks about. Asking again shares its first question's id.
  firstAsk = new Map<string, string>();
  // Running from when they stop talking until xAI's reply starts.
  replyTimer: ReturnType<typeof setTimeout> | null = null;
  // The current turn has started, but has said and done nothing yet.
  turnUnused = false;
  cancelTimer: ReturnType<typeof setTimeout> | null = null;
  // The agent was given an answer without a prompt to speak, and hasn't reacted to it yet.
  answerUnused = false;
  // Everything heard since the last keypress. Menu steps can share an ending, like "press 1 to confirm".
  unansweredPrompt = "";
  pressesByPrompt = new Map<string, number>();
  waiters = new Set<() => void>();
  seenTypes = new Set<string>();
  timed = new Set<string>();
  finalizing: Promise<void> | null = null;
  hangingUp: Promise<boolean> | null = null;
  summaryAttempts = 0;
  // What the agent has said so far in its current turn.
  partial = "";
  live = new Live({
    catchUp: (after, audio) => [
      {
        type: "hello",
        now: Date.now(),
        call: this.callView(),
        audio,
        partial: this.partial,
        speaking: this.userSpeaking,
      },
      ...this.events(after)
        .filter((e) => e.type !== "debug")
        .map((event) => ({ type: "event" as const, event })),
    ],
    sessionExpiry: async (session) => this.registry().sessionExpiry(session),
    callSid: () => this.job?.twilioCallSid,
    listenable: () => !!this.job?.listen,
    streamJoined: () => {
      this.forgetStreamSecret();
      this.costs.streamOpened();
    },
    audioArrived: (track, at, audio) => this.recorder.add(track, at, audio),
    streamStopped: (asPlanned) => {
      this.recorder.streamStopped(asPlanned);
      this.costs.streamClosed();
    },
  });
  recorder = new Recorder(this.ctx.storage, {
    emit: (data) => this.emit("recording", data),
    changed: (recording) => this.live.send({ type: "recording", recording }),
  });
  costs = new Costs(this.ctx.storage, this.env, async (total) => this.registry().setCost(this.job!.id, total));

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, type TEXT, data TEXT)`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS questions (id TEXT PRIMARY KEY, question TEXT, status TEXT, answer TEXT, asked_at INTEGER, answered_at INTEGER)`);
    if (!ctx.storage.sql.exec(`SELECT 1 FROM pragma_table_info('questions') WHERE name = 'passed_on'`).toArray().length) ctx.storage.sql.exec(`ALTER TABLE questions ADD COLUMN passed_on INTEGER`);
    ctx.blockConcurrencyWhile(async () => {
      this.job = (await ctx.storage.get<Job>("job")) ?? null;
      if (!this.job) return;
      if (this.job.status === "done") {
        this.live.callEnded();
        // An older version that ran for a while can have used up the alarm that deletes the recording.
        if ((await ctx.storage.getAlarm()) === null) await this.setFinalAlarm();
        return;
      }
      // Versions before this one saved a finished call as "ended", with its report.
      if (this.job.status === "ended" && this.job.report) {
        this.job.status = "done";
        await this.save();
      }
      if (this.job.status === "ended") this.live.callEnded();
      else if (this.job.listen || this.recorder.on) await this.resumeStream();
      // A restart lost the voice session or an unfinished ending. The alarm picks up from here.
      await ctx.storage.setAlarm(Date.now());
    });
  }

  private registry() {
    return this.env.REGISTRY.get(this.env.REGISTRY.idFromName("main"));
  }

  private async save() {
    await this.ctx.storage.put("job", this.job);
  }

  private emit(type: string, data: Record<string, unknown> = {}) {
    const at = Date.now();
    const { seq } = this.ctx.storage.sql.exec<{ seq: number }>(`INSERT INTO events (at, type, data) VALUES (?, ?, ?) RETURNING seq`, at, type, JSON.stringify(data)).one();
    if (type !== "debug") this.live.send({ type: "event", event: readable({ seq, at, type, data }) });
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  // Shows how much of a greeting the caller may have missed. "Answered" is when Twilio's callback arrived.
  private time(timing: "answered" | "voice_session_ready" | "first_speech_heard" | "first_audio_played") {
    if (this.timed.has(timing)) return;
    this.timed.add(timing);
    const answeredAt = this.job?.answeredAt;
    this.emit("debug", { timing, ms_since_answer: answeredAt ? Date.now() - answeredAt : null });
  }

  private get over() {
    return this.job?.status === "ended" || this.job?.status === "done";
  }

  private setStatus(status: JobStatus, extra: Record<string, unknown> = {}) {
    if (!this.job || this.job.status === status) return;
    this.job.status = status;
    this.emit("status", { status, ...extra });
    this.ctx.waitUntil(this.registry().update(this.job.id, { status }));
  }

  private events(after: number): JobEvent[] {
    return this.ctx.storage.sql
      .exec<{ seq: number; at: number; type: string; data: string }>(`SELECT * FROM events WHERE seq > ? ORDER BY seq`, after)
      .toArray()
      .map((r) => ({ seq: r.seq, at: r.at, type: r.type, data: JSON.parse(r.data) }))
      .map(readable);
  }

  private questions(status?: Question["status"]): Question[] {
    const rows = status
      ? this.ctx.storage.sql.exec(`SELECT * FROM questions WHERE status = ? ORDER BY asked_at`, status)
      : this.ctx.storage.sql.exec(`SELECT * FROM questions ORDER BY asked_at`);
    return rows.toArray().map((r) => ({
      id: r.id as string,
      question: r.question as string,
      status: r.status as Question["status"],
      answer: r.answer as string | null,
      askedAt: r.asked_at as number,
      answeredAt: r.answered_at as number | null,
      passedOn: r.passed_on === null ? null : r.passed_on === 1,
    }));
  }

  private callView(): CallView {
    const { id, to, brief, original, agentName, principal, simulate, status, createdAt, answeredAt, endedAt, answerTimeoutSec, report } = this.job!;
    return { id, to, brief, original: original === undefined ? null : sentText(original), agentName, principal, simulated: !!simulate, status, createdAt, answeredAt: answeredAt ?? null, endedAt: endedAt ?? null, answerTimeoutSec, report: report ?? null, recording: this.recorder.view };
  }

  private setPartial(text: string) {
    if (this.partial === text) return;
    this.partial = text;
    this.live.send({ type: "partial", text });
  }

  private setSpeaking(active: boolean) {
    if (this.userSpeaking === active) return;
    this.userSpeaking = active;
    this.live.send({ type: "speaking", active });
  }

  // ---- API ----

  // Objects are often unloaded while a phone rings, before the audio stream has joined.
  private async resumeStream() {
    const secret = await this.ctx.storage.get<string>(STREAM_SECRET);
    if (!secret) {
      this.live.streamLost();
      this.recorder.streamLost();
      return;
    }
    this.live.expectStream(secret);
    if (this.job?.answeredAt) this.live.answered();
  }

  private forgetStreamSecret() {
    this.ctx.waitUntil(this.ctx.storage.delete(STREAM_SECRET));
  }

  // WebSockets and the recording, passed on by the Worker after it has checked who is asking.
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const session = req.headers.get("X-Session");
    if (url.pathname === "/stream") return this.live.receiveStream();
    if (!session) return new Response("not found", { status: 404 });
    if (url.pathname === "/recording") return this.recorder.play(`phonecall-${this.job?.id}`, req.headers);
    if (!this.job) return unknownCall();
    return this.live.view(url.pathname === "/audio" ? "audio" : "events", session, Number(url.searchParams.get("after")), this.job.status === "done");
  }

  signOut(session: string | null) {
    this.live.signOut(session);
  }

  // Neither of these touches the alarm, which may be there to settle the call's minutes. An alarm with nothing to delete does nothing.
  keepRecording(): RecordingView | { error: string; status: number } {
    return this.recorder.keep();
  }

  deleteRecording(): RecordingView | { error: string; status: number } {
    return this.recorder.remove();
  }

  async start(input: StartInput): Promise<{ ok: true; recording: boolean } | { error: string; status?: number }> {
    if (this.job) return { error: "job already exists" };
    const env = this.env;
    this.job = {
      id: input.id,
      to: input.to,
      brief: input.brief,
      original: input.original,
      principal: input.principal || env.PRINCIPAL_NAME || "",
      principalGiven: !!input.principal,
      agentName: env.AGENT_NAME || "Alex",
      voice: env.VOICE || "altair",
      maxMinutes: clamp(input.maxMinutes ?? 10, 1, 30),
      answerTimeoutSec: clamp(input.answerTimeoutSec ?? 60, 10, 300),
      simulate: input.simulate,
      voicemail: input.voicemail,
      discloseAi: input.discloseAi,
      listen: input.listen,
      origin: input.origin,
      status: "dialing",
      createdAt: Date.now(),
    };
    // Before anything is stored, so that a refused call leaves no job behind.
    const refused = await this.reserve(this.job);
    if (refused) {
      this.job = null;
      return refused;
    }
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
    this.costs.begin(input.preparations);
    for (const { model, error, ms } of input.preparations) this.emit("debug", { prepared_brief: !error, model, ms, error });
    this.emit("status", { status: "dialing", to: this.job.to, simulated: !!this.job.simulate });
    // The job gives up 5 minutes after maxMinutes, so no call has more audio than that.
    if (input.record) this.recorder.begin(this.job.maxMinutes + GIVE_UP_AFTER_MIN);

    // When the callee answers, Twilio bridges them to our xAI SIP number; the header tells the webhook which job it is.
    const agentUri = `sip:${env.TWILIO_PHONE_NUMBER}@sip.voice.x.ai;transport=tls?X-Job-Id=${this.job.id}`;
    // Forks a copy of the audio. Twilio goes on to <Dial> without waiting for it.
    const secret = this.job.listen || this.recorder.on ? crypto.randomUUID() + crypto.randomUUID() : null;
    if (secret) {
      await this.ctx.storage.put(STREAM_SECRET, secret);
      this.live.expectStream(secret);
    }
    const stream = secret
      ? `<Start><Stream url="${xml(this.job.origin.replace(/^http/, "ws"))}/twilio/stream/${this.job.id}" track="both_tracks"><Parameter name="secret" value="${secret}"/></Stream></Start>`
      : "";
    const params = new URLSearchParams({
      From: env.TWILIO_PHONE_NUMBER,
      To: this.job.simulate ? `sip:${env.SIM_NUMBER}@sip.voice.x.ai;transport=tls?X-Sim-Job=${this.job.id}` : this.job.to,
      Twiml: `<Response>${stream}<Dial><Sip username="${xml(env.SIP_USERNAME)}" password="${xml(env.SIP_PASSWORD)}">${xml(agentUri)}</Sip></Dial></Response>`,
      StatusCallback: `${this.job.origin}/twilio/status/${this.job.id}`,
      StatusCallbackMethod: "POST",
      Timeout: "30",
      TimeLimit: String(this.job.maxMinutes * 60),
    });
    for (const e of ["initiated", "ringing", "answered", "completed"]) params.append("StatusCallbackEvent", e);
    if (this.job.simulate) {
      params.set("SipAuthUsername", env.SIP_USERNAME);
      params.set("SipAuthPassword", env.SIP_PASSWORD);
    }
    const dialed = await this.dial(params);
    if ("error" in dialed) {
      this.emit("error", { message: `Twilio refused the call: ${dialed.error}` });
      this.job.notPlaced = dialed.refused && !this.job.twilioCallSid;
      await this.endPhoneLeg();
      await this.finalize("failed");
      return { error: dialed.error };
    }
    this.job.twilioCallSid = dialed.sid;
    await this.save();
    if (this.ending) await this.endPhoneLeg();
    return { ok: true, recording: this.recorder.on };
  }

  private async reserve(job: Job): Promise<Refusal | null> {
    try {
      return await this.registry().reserve(job.id, job.to, briefGoal(job.brief), job.maxMinutes);
    } catch (err) {
      console.error("couldn't check the calling limits", err);
      // The reservation may have been stored even though the answer was lost.
      await this.registry().discard(job.id).catch(() => {});
      return { error: "no call was placed: the calling limits couldn't be checked. Try again in a minute", status: 503 };
    }
  }

  // Only a 4xx answer other than a timeout proves that Twilio placed no call. After any other failure it may have.
  private async dial(params: URLSearchParams): Promise<{ sid: string } | { error: string; refused: boolean }> {
    try {
      const res = await this.twilio("Calls.json", params);
      const body = await res.json<{ sid?: string; message?: string }>().catch(() => null);
      return res.ok && body?.sid ? { sid: body.sid } : { error: body?.message ?? `twilio ${res.status}`, refused: res.status >= 400 && res.status < 500 && res.status !== 408 };
    } catch (err) {
      return { error: String(err), refused: false };
    }
  }

  async twilioStatus(p: Record<string, string>) {
    if (!this.job) return;
    const s = p.CallStatus;
    if (this.over) {
      // Its price can still be looked up, even if the dial request failed.
      this.job.twilioCallSid ??= p.CallSid;
      if (TERMINAL.has(this.job.twilioStatus ?? "")) return;
      if (TERMINAL.has(s)) {
        this.job.twilioStatus = s;
        this.job.durationSec = Number(p.CallDuration ?? 0);
      }
      // Twilio can place a call even when the dial request fails.
      else await this.hangUpPhone(p.CallSid, s === "in-progress" ? "completed" : "canceled");
      await this.save();
      // In case settling fails. Never later than it already is, because the alarm may be there for the recording or the costs.
      if (this.job.status === "done") {
        const retryAt = Date.now() + CHECK_MS;
        const alarm = await this.ctx.storage.getAlarm();
        if (alarm === null || retryAt < alarm) await this.ctx.storage.setAlarm(retryAt);
      }
      await this.settle();
      return;
    }
    this.job.twilioCallSid ??= p.CallSid;
    this.job.twilioStatus = s;
    if (s === "ringing" && this.job.status === "dialing") this.setStatus("ringing");
    else if (s === "in-progress") {
      if (!this.job.answeredAt) {
        this.job.answeredAt = Date.now();
        this.time("answered");
      }
      this.setStatus("connected");
      this.live.answered();
      if (this.job.phoneEnded) {
        // A Twilio cancel doesn't end an answered call.
        this.job.phoneEnded = false;
        await this.endPhoneLeg();
      }
    } else if (TERMINAL.has(s)) {
      this.job.durationSec = Number(p.CallDuration ?? 0);
      await this.save();
      await this.finalize(s);
      return;
    }
    await this.save();
  }

  async attach(callId: string, role: "agent" | "sim", sipHeaders: string[]): Promise<{ ok: true } | { error: string }> {
    if (!this.job || this.over) return { error: "no live job" };
    if (role === "agent" ? this.agent || this.joining : this.sim || this.simJoining) return { error: "already attached" };
    if (role === "agent") this.job.xaiCallId = callId;
    else this.job.simCallId = callId;
    if (role === "agent") this.joining = true;
    else this.simJoining = true;
    let ws: WebSocket;
    try {
      // Before any write: requests wait until earlier writes are stored, and the callee may already be talking.
      const opening = this.openVoice(callId);
      this.emit("debug", { sip_leg: role, sip_headers: sipHeaders });
      [ws] = await Promise.all([opening, this.save()]);
    } catch (err) {
      this.emit("error", { message: `xAI realtime connect failed (${role}): ${String(err)}` });
      this.ending = true;
      await this.endPhoneLeg();
      return { error: "xai connect failed" };
    } finally {
      if (role === "agent") this.joining = false;
      else this.simJoining = false;
    }
    ws.accept();
    this.costs.meter(role, ws);
    if (this.over) {
      ws.close(1000, "call ended");
      return { error: "no live job" };
    }
    if (role === "agent") {
      this.agent = ws;
      this.setupAgent(ws);
      await this.registry().update(this.job.id, { attached: true });
    } else {
      this.sim = ws;
      this.setupSim(ws);
    }
    return { ok: true };
  }

  private async openVoice(callId: string): Promise<WebSocket> {
    // Not AbortSignal.timeout(): the signal must not fire on the open socket later.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error("timed out")), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`https://api.x.ai/v1/realtime?call_id=${encodeURIComponent(callId)}`, {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${this.env.XAI_API_KEY}` },
        signal: abort.signal,
      });
      if (!res.webSocket) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
      return res.webSocket;
    } finally {
      clearTimeout(timer);
    }
  }

  async watch(after: number, timeoutMs: number) {
    if (!this.job) return null;
    let events = this.events(after);
    if (!events.length && this.job.status !== "done" && !this.questions("pending").length) {
      await new Promise<void>((resolve) => {
        this.waiters.add(resolve);
        setTimeout(resolve, timeoutMs);
      });
      events = this.events(after);
    }
    return {
      status: this.job.status,
      cursor: events.at(-1)?.seq ?? after,
      events,
      pending: this.questions("pending"),
      report: this.job.report ?? null,
    };
  }

  async reply(questionId: string, answer: string, via: AnswerRoute): Promise<Reply | { error: string }> {
    const q = this.questions().find((x) => x.id === questionId);
    if (!q) return { error: `unknown question ${questionId}` };
    if (q.status === "answered") return { error: `${questionId} is already answered` };
    this.ctx.storage.sql.exec(`UPDATE questions SET status = 'answered', answer = ?, answered_at = ?, passed_on = 0 WHERE id = ?`, answer, Date.now(), questionId);
    this.emit("answer", { id: questionId, answer, late: q.status === "timed_out", via });
    if (!this.agent || this.over || this.ending || this.hangupPending) {
      this.reportMissed();
      if (this.job?.report) {
        this.job.report.not_passed_on = this.missedAnswers();
        await this.save();
      }
      return { ok: true, delivered: false, note: "This wasn't passed on, because the call is over or ending." };
    }
    const saidGoodbye = this.closing === "hang_up";
    this.deliver({ id: questionId, question: q.question, answer, late: saidGoodbye });
    if (saidGoodbye) return { ok: true, delivered: false, note: "This wasn't passed on, because the caller has already said goodbye. It can still use it if they speak again." };
    if (await this.used(questionId)) return { ok: true, delivered: true };
    return { ok: true, delivered: false, note: this.over ? "This wasn't passed on, because the call ended first." : "The caller hasn't passed this on yet. Don't send it again. If the call ends first, the report says so." };
  }

  // Whether the agent spoke with this answer in hand. Gives it a few seconds to do so.
  private async used(id: string): Promise<boolean> {
    const isUsed = () => this.questions().some((q) => q.id === id && q.passedOn);
    let expired = false;
    while (!isUsed() && !expired && !this.over)
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.answerWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(() => {
          expired = true;
          done();
        }, ANSWER_USED_MS);
        this.answerWaiters.add(done);
      });
    return isUsed();
  }

  // Answers that the agent never had a chance to say. Final only once the call is ending.
  private missed() {
    return this.questions("answered").filter((q) => q.passedOn === false);
  }

  private missedAnswers = () => this.missed().map((q) => `${q.question} ${q.answer}`);

  // Can run more than once for a call, so it logs each answer only the first time.
  private reportMissed() {
    const logged = new Set(this.events(0).filter((e) => e.type === "answer_missed").map((e) => e.data.id));
    for (const { id, answer } of this.missed()) if (!logged.has(id)) this.emit("answer_missed", { id, answer });
  }

  async hangup(): Promise<{ ok: true } | { error: string; status: number }> {
    if (!this.job) return { error: "unknown job", status: 404 };
    if (this.over) return { ok: true };
    this.hangingUp ??= this.requestHangup().finally(() => (this.hangingUp = null));
    // Until Twilio's last callback the call can still look live, so a second tap may come after it has ended.
    return (await this.hangingUp) || this.over ? { ok: true } : { error: "The phone network didn't accept it", status: 502 };
  }

  private async requestHangup(): Promise<boolean> {
    if (this.job!.phoneEnded) return true;
    this.emit("status", { status: "hangup_requested" });
    return this.endCall();
  }

  async report() {
    if (!this.job) return null;
    const { origin: _origin, ...job } = this.job;
    return {
      job: { ...job, recording: this.recorder.view },
      questions: this.questions(),
      transcript: this.events(0)
        .filter((e) => e.type === "said")
        .map((e) => ({ at: e.at, who: e.data.who, text: e.data.text })),
      costs: await this.finishedCosts(),
      voiceUsage: this.costs.voiceUsage,
    };
  }

  async showCosts(): Promise<CostsView | { error: string; status: number }> {
    if (!this.job) return { error: "unknown call", status: 404 };
    if (this.job.status !== "done") return { error: "the call isn't finished", status: 409 };
    return (await this.finishedCosts()) ?? { error: "the costs couldn't be worked out. Try again", status: 503 };
  }

  // The first look at a call made before there were costs starts the lookup. Later looks only read what is saved.
  private async finishedCosts(): Promise<CostsView | null> {
    const job = this.job!;
    if (job.status !== "done") return null;
    this.costs.recall(job, () => ({
      streamed: !!job.listen || this.recorder.view.state !== "off",
      summarized: this.events(0).some((e) => e.type === "said"),
    }));
    const at = this.costs.nextAt;
    const alarm = await this.ctx.storage.getAlarm();
    // Never later than it already is, because the alarm may be there for the call's minutes or its recording.
    if (alarm === null) await this.setFinalAlarm();
    else if (at !== null && at < alarm) await this.ctx.storage.setAlarm(at);
    return this.costs.view(job);
  }

  async alarm() {
    const job = this.job;
    if (!job) return;
    this.recorder.tend(job.status === "done" ? (job.endedAt ?? job.createdAt) : null);
    if (job.status === "done") {
      try {
        await this.listAsDone(job);
        await this.settle();
      } catch (err) {
        console.error("couldn't settle a finished call", err);
        // Not left to the platform's retries, which run out. The next alarm then puts the recording's expiry back.
        await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
        return;
      }
      // Last, so that waiting for Twilio holds up nothing else.
      await this.costs.tend(job);
      // Twilio's last callback can come in the meantime and set an alarm of its own, which gets here again.
      if ((await this.ctx.storage.getAlarm()) === null) await this.setFinalAlarm();
      return;
    }
    const answered = job.answeredAt || job.xaiCallId;
    if (job.status === "ended" || job.phoneEnded) return this.finalize(answered ? "completed" : "canceled");
    const now = Date.now();
    if (now >= job.createdAt + (job.maxMinutes + GIVE_UP_AFTER_MIN) * 60_000) {
      await this.endPhoneLeg();
      return this.finalize("timeout");
    }
    await this.ctx.storage.setAlarm(now + CHECK_MS);
    const voiceMissing = !this.agent && !this.joining && (job.xaiCallId || (job.answeredAt && now - job.answeredAt > JOIN_MS));
    if (voiceMissing && !this.ending) {
      this.emit("error", { message: "The voice session was lost while the phone call was still live. Hanging up the phone." });
      this.ending = true;
    }
    if (this.ending) await this.endPhoneLeg();
  }

  // ---- Voice session ----

  private setupAgent(ws: WebSocket) {
    const job = this.job!;
    ws.addEventListener("message", (m) => {
      if (typeof m.data === "string") this.onAgentEvent(JSON.parse(m.data));
    });
    const closed = (code?: number) => {
      if (this.agent !== ws) return;
      this.agent = null;
      this.setPartial("");
      this.setSpeaking(false);
      this.emit("status", { status: "voice_session_closed", code });
      this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + VOICE_CLOSED_GRACE_MS));
    };
    ws.addEventListener("close", (e) => closed(e.code));
    ws.addEventListener("error", () => closed());
    send(ws, {
      type: "session.update",
      session: {
        instructions: callerInstructions(job),
        voice: job.voice,
        turn_detection: { type: "server_vad" },
        tools: callerTools(job),
      },
    });
    this.openerTimer = setTimeout(() => {
      if (!this.responseActive && !this.userSpeaking) this.sayHello({ note: HELLO_NOTE });
    }, OPENER_MS);
  }

  // These instructions replace the session's for one turn, so the agent has no request to blurt out. The note covers a turn that ignores them.
  private sayHello(note: { note: string } | SilenceNote) {
    this.give(note);
    this.respond(HELLO_INSTRUCTIONS);
    this.helloPending = true;
  }

  // They started talking first, so the reply to them is the greeting.
  private dropHello() {
    if (!this.helloPending) return;
    this.helloPending = false;
    this.cancelTurn();
  }

  // The transcript records what our agent heard, so a simulated call exercises the same path as a real one.
  private setupSim(ws: WebSocket) {
    ws.addEventListener("message", (m) => {
      if (typeof m.data === "string") this.onSimEvent(JSON.parse(m.data));
    });
    ws.addEventListener("close", () => {
      this.sim = null;
    });
    send(ws, {
      type: "session.update",
      session: {
        instructions: simulatedCalleeInstructions(this.job!.simulate!),
        voice: "rex",
        turn_detection: { type: "server_vad" },
        tools: simulatedCalleeTools,
      },
    });
    send(ws, { type: "response.create" });
  }

  private onSimEvent(e: any) {
    if (this.over) return;
    if (e.type === "response.created") this.clearSimTimer();
    else if (e.type === "response.output_audio_transcript.done") this.simAudioEndsAt = Date.now() + (e.transcript?.length ?? 0) * MS_PER_CHAR;
    else if (e.type === "response.function_call_arguments.done" && e.name === "stay_quiet") {
      const { args } = parseArgs(e.arguments);
      this.clearSimTimer();
      send(this.sim, toolOutput(e.call_id, { ok: true }));
      const seconds = Math.min(Number(args.seconds), 60);
      if (!(seconds > 0)) return;
      const wait = Math.max(this.simAudioEndsAt - Date.now(), 0) + seconds * 1000;
      this.simTimer = setTimeout(() => send(this.sim, { type: "response.create" }), wait);
    }
  }

  private clearSimTimer() {
    if (this.simTimer) clearTimeout(this.simTimer);
    this.simTimer = null;
  }

  private onAgentEvent(e: any) {
    // Events still buffered after the call ended were never heard by anyone.
    if (!this.job || this.over) return;
    switch (e.type) {
      case "session.updated":
        this.time("voice_session_ready");
        break;
      case "response.created":
        this.responseActive = true;
        this.responseStartedAt = Date.now();
        this.spokeThisTurn = false;
        this.stopClosing();
        // The agent has already ended the call, so nobody should hear another turn.
        if (this.hangupPending) send(this.agent, { type: "response.cancel" });
        if (this.heardSinceQuiet) this.extendGoodbye(GOODBYE_MS);
        this.setPartial("");
        this.clearQuietTimer();
        this.clearReplyTimer();
        this.turnUnused = true;
        this.replaceStaleTurn();
        break;
      case "response.output_audio_transcript.delta":
        this.spoke();
        if (typeof e.delta === "string") this.setPartial(this.partial + e.delta);
        break;
      case "response.output_audio.delta":
      case "response.function_call_arguments.delta":
        this.turnUsed();
        break;
      case "input_audio_buffer.append":
      case "ping":
        break;
      case "response.output_audio_transcript.done": {
        const text = e.transcript?.trim();
        if (!text) break;
        this.spoke();
        this.emit("said", { who: "agent", text });
        this.setPartial("");
        this.audioEndsAt = Math.max(this.audioEndsAt, this.responseStartedAt + text.length * MS_PER_CHAR);
        break;
      }
      case "output_audio_buffer.started":
        this.audioPlaying = true;
        this.time("first_audio_played");
        break;
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared":
        this.audioPlaying = false;
        this.audioEndsAt = Date.now();
        this.restartConfirmationTimer();
        this.startNoReplyTimer();
        this.startClosingTimer();
        if (this.heardSinceQuiet) this.extendGoodbye(GOODBYE_MS + (this.leftWaiting ? WAITS[this.held ?? "reply"].afterMs : 0));
        if (this.hangupTimer && !this.ending) this.scheduleHangup();
        break;
      case "conversation.item.added": {
        // xAI puts the caller's transcript on the committed user item; there is no separate transcription event.
        const item = e.item ?? {};
        if (item.role !== "user" || item.type !== "message") break;
        const text = (item.content ?? [])
          .filter((c: any) => c.type === "input_audio")
          .map((c: any) => c.transcript ?? "")
          .join(" ")
          .trim();
        if (!text) break;
        this.emit("said", { who: "them", text });
        this.heardWords = true;
        this.menuHeard ||= listsChoices(text);
        this.putThroughAt = putsThrough(text) ? Date.now() : null;
        // Unless the agent is already answering a person.
        if (this.putThroughAt && !(this.responseActive && this.spokeThisTurn)) {
          this.held = "recording";
          this.heardInHold = null;
          if (this.quietTimer) this.startQuietTimer("recording");
        }
        this.unansweredPrompt = normalize(`${this.unansweredPrompt} ${text}`);
        if (this.heardInHold) this.heardInHold = "words";
        // The transcript can come after the agent chose to stay quiet.
        if (this.quietTimer && this.menuHeard) this.startQuietTimer("recording");
        else if (this.quietTimer && this.heardInHold) this.startQuietTimer("hold");
        break;
      }
      case "input_audio_buffer.speech_started":
        this.setSpeaking(true);
        this.time("first_speech_heard");
        this.heardSinceQuiet = true;
        this.awaitingReply = false;
        this.unanswered = 0;
        // The agent has spoken since the hold and they are talking again, so the conversation goes on.
        if (this.leftWaiting) this.held = null;
        if (this.held) this.heardInHold ??= "sound";
        this.clearClosingTimer();
        if (this.lastReplyOpen) this.scheduleHangup(GOODBYE_SPEECH_MS);
        if (this.endingUnanswered) this.resumeAfterSilence();
        else this.extendGoodbye(GOODBYE_SPEECH_MS);
        this.clearQuietTimer();
        this.clearReplyTimer();
        if (this.openerTimer) clearTimeout(this.openerTimer);
        this.dropHello();
        break;
      case "input_audio_buffer.speech_stopped":
        this.setSpeaking(false);
        this.extendGoodbye(GOODBYE_MS);
        // xAI usually replies by itself, and that turn can say the goodbye. This covers a noise that gets no reply.
        this.startClosingTimer(LAST_REPLY_MS);
        if (this.lastReplyOpen) {
          this.lastReplyOpen = false;
          this.scheduleHangup();
        }
        this.clearReplyTimer();
        this.replyTimer = setTimeout(() => {
          this.replyTimer = null;
          this.flush();
          // A noise that gets no reply has ended the wait before it.
          if (!this.responseActive) this.waitForReply();
        }, REPLY_STARTS_MS);
        break;
      case "response.function_call_arguments.done":
        this.turnUsed();
        this.onTool(e.name, e.call_id, e.arguments);
        break;
      case "response.done":
        this.turnUsed();
        // After a goodbye, a turn that only says goodbye again doesn't pass anything on.
        if (this.spokeThisTurn && !this.closing && !this.hangupPending) this.answersUsed(true);
        this.responseActive = false;
        this.setPartial("");
        this.restartConfirmationTimer();
        this.startNoReplyTimer();
        // Every turn ends with a wait running, even one without words, so that a dead line can't stay open.
        if (!this.quietTimer) this.waitForReply();
        this.startClosingTimer();
        if (!this.hangupPending) this.flush();
        else if (!this.hangupTimer) this.scheduleHangup();
        break;
      case "error":
        this.emit("error", { message: e.error?.message ?? JSON.stringify(e).slice(0, 300) });
        // If xAI refused the hello's own instructions, the note still asks for one.
        if (this.helloPending && !this.turnUnused) {
          this.helloPending = false;
          this.respond();
        }
        break;
      default:
        if (!this.seenTypes.has(e.type)) {
          this.seenTypes.add(e.type);
          this.emit("debug", { xai_event: e.type, sample: JSON.stringify(e).slice(0, 300) });
        }
    }
  }

  private onTool(name: string, callId: string, argsJson: string) {
    const job = this.job!;
    const { parsed, args } = parseArgs(argsJson);
    // Any other tool means that the agent has chosen what comes next.
    if (name !== "check_messages") this.answerUnused = this.leftWaiting = false;
    switch (name) {
      case "send_dtmf":
        // xAI sends the tones itself and expects no reply.
        this.emit("dtmf", isObject(parsed) ? parsed : { value: typeof parsed === "string" || Array.isArray(parsed) ? parsed : argsJson });
        this.answersUsed();
        // A menu can take a while to connect the call.
        this.held = "recording";
        this.putThroughAt = Date.now();
        this.menuHeard = false;
        this.countPress();
        return;
      case "request_input": {
        const asked = this.questions();
        const id = `q${asked.length + 1}`;
        const question = String(args.question ?? "");
        const pointOf = (q: Question) => this.firstAsk.get(q.id) ?? q.id;
        const named = asked.filter((q) => q.id === args.retry_of);
        const sameWords = asked.filter((q) => normalize(q.question) === normalize(question));
        // The named question can be about another point than the one with the same words.
        const points = [...named, ...sameWords].map(pointOf);
        const related = asked.filter((q) => points.includes(pointOf(q)));
        // An answer that the agent hasn't been given yet still counts as on its way.
        const open = related.find((q) => q.status === "pending" || this.queue.some((a) => a.id === q.id));
        if (open) {
          this.output(callId, { status: "already_sent", id: open.id, note: ALREADY_SENT_NOTE }, false);
          return;
        }
        let refusal: keyof typeof NOT_SENT_NOTES | null = null;
        if (related.some((q) => q.status === "timed_out")) refusal = "timed_out";
        else if (points.some((p) => related.filter((q) => pointOf(q) === p).length >= MAX_ASKS_PER_POINT)) refusal = "asked_twice";
        else if (asked.length >= MAX_ASKS_PER_CALL) refusal = "call_limit";
        if (refusal) {
          this.output(callId, { status: "not_sent" }, false);
          this.deliver({ question, answer: null, note: NOT_SENT_NOTES[refusal] });
          return;
        }
        this.firstAsk.set(id, points[0] ?? id);
        this.ctx.storage.sql.exec(`INSERT INTO questions (id, question, status, asked_at) VALUES (?, ?, 'pending', ?)`, id, question, Date.now());
        this.emit("input_request", { id, question });
        this.output(callId, { status: "sent", id, note: "Your question was sent. Don't say anything else about it unless they talk to you." }, false);
        setTimeout(() => this.expireQuestion(id), job.answerTimeoutSec * 1000);
        // A new question means the call goes on.
        this.clearGoodbyeTimer();
        this.stopClosing();
        return;
      }
      case "check_messages": {
        const collected = this.queue.length;
        // With nothing to report, stay quiet instead of prompting a turn ("Still nothing...").
        if (collected) this.output(callId, this.take(), true);
        else if (!this.questions("pending").length) this.output(callId, { answers: [], note: "You already have every answer. They're in the earlier check_messages results." }, false);
        else this.output(callId, { answers: [], note: "No answer yet. Don't comment on it; carry on only if they talk to you." }, false);
        return;
      }
      case "check_recording":
        this.output(callId, this.recorder.forCaller, true);
        return;
      case "stop_recording":
        this.recorder.stop();
        if (!job.listen) {
          this.live.dropStream();
          this.costs.streamClosed();
          this.forgetStreamSecret();
        }
        this.output(callId, this.recorder.forCaller, true);
        return;
      case "stay_quiet": {
        const kind: QuietKind = Object.hasOwn(QUIET_KINDS, args.kind) ? args.kind : "hold";
        this.emit("quiet", { waiting_for: QUIET_KINDS[kind] });
        // A side remark during a hold doesn't end it.
        if (kind !== "pause" || this.held !== "hold") this.held = kind === "hold" || kind === "recording" ? kind : null;
        if (kind !== "hold" && kind !== "pause") this.heardInHold = null;
        if (kind === "recording") this.unanswered = 0;
        this.output(callId, { ok: true, ...(kind === "recap" && { note: RECAP_NOTE }), ...(kind === "hold" && { note: HOLD_NOTE }) }, false);
        this.startQuietTimer(kind);
        this.awaitingConfirmation = kind === "recap";
        if (this.heardSinceQuiet) this.extendGoodbye(WAITS[kind].afterMs + GOODBYE_MS);
        this.heardSinceQuiet = false;
        return;
      }
      case "end_call": {
        const endCall = {
          outcome: args.outcome ?? "done",
          notes: args.notes,
          ...(args.outcome === "voicemail" && typeof args.message_left === "boolean" ? { message_left: args.message_left } : {}),
        };
        const partedWithPerson = args.other_side === "person" && args.goodbye === "this_turn" && this.spokeThisTurn;
        if (args.outcome !== "voicemail" && !this.goodbyeAsked && !this.hangupPending && !partedWithPerson && this.puttingThrough) {
          this.held = "recording";
          this.emit("debug", { end_call: "refused while the call is being put through" });
          this.output(callId, { status: "not_ended", note: PUT_THROUGH_NOTE }, false);
          this.startQuietTimer("recording");
          return;
        }
        if (args.other_side === "person" && args.outcome !== "voicemail" && !this.goodbyeAsked && !this.hangupPending) {
          const said = args.goodbye === "earlier" || (args.goodbye === "this_turn" && this.spokeThisTurn);
          if (!said || this.awaitingReply || this.userSpeaking) return this.closeCall(callId, endCall, said);
        }
        this.output(callId, { ok: true }, false);
        // Someone who ignored the recap has had their time to reply.
        if (!this.hangupPending) this.lastReplyOpen = args.other_side === "person" && args.outcome !== "voicemail" && !this.endingUnanswered && (this.awaitingReply || this.userSpeaking);
        this.finish(endCall);
        return;
      }
      default:
        this.output(callId, { error: `unknown tool ${name}` }, true);
    }
  }

  private output(callId: string, result: unknown, respond: boolean) {
    send(this.agent, toolOutput(callId, result));
    if (respond) this.respond();
  }

  private respond(instructions?: string) {
    if (!this.agent) return;
    this.clearQuietTimer();
    this.stopClosing();
    this.answerUnused = false;
    send(this.agent, { type: "response.create", ...(instructions && { response: { instructions } }) });
    this.responseActive = true;
  }

  private flush() {
    if (this.queue.length && this.agent && this.userSpeaking && !this.responseActive && !this.hangupPending && !this.ending) {
      // xAI replies to their speech by itself, so that turn only needs to know the answer.
      this.give(this.take());
      this.answerUnused = true;
    }
    // After the goodbye, only their words can bring another turn.
    if (!this.canPrompt || this.closing === "hang_up") return;
    if (this.queue.length) this.prompt(this.take());
    else if (this.answerUnused) this.respond();
  }

  // Everything the agent hasn't been told yet, as it reads it.
  private take() {
    const taken = this.queue.splice(0);
    this.given.push(...taken.flatMap(({ id, late }) => (id ? [{ id, late }] : [])));
    return withNote(taken.map(({ id: _id, late: _late, ...answer }) => answer));
  }

  // An answer has to reach the agent before its next words, or it says that it's still checking.
  private deliver(answer: Queued) {
    this.queue.push(answer);
    this.replaceStaleTurn();
    this.flush();
  }

  // A turn that started without a waiting answer is canceled if it hasn't said anything. flush() then starts one that has the answer.
  private replaceStaleTurn() {
    if (!this.turnUnused || !this.queue.length || this.hangupPending || this.ending) return;
    this.cancelTurn();
  }

  private cancelTurn() {
    this.turnUnused = false;
    send(this.agent, { type: "response.cancel" });
    this.cancelTimer = setTimeout(() => {
      this.cancelTimer = null;
      this.responseActive = false;
      this.flush();
    }, CANCEL_MS);
  }

  private spoke() {
    this.turnUsed();
    if (this.heardWords) this.opened = true;
    this.answerUnused = false;
    // Only its first words count, because the transcript can end after a tool call.
    if (!this.spokeThisTurn) {
      this.leftWaiting = true;
      this.heardInHold = null;
      this.menuHeard = false;
      if (!this.hangupPending) this.answersUsed();
      // Words are for a person, who gets a person's wait.
      if (this.held === "recording") this.held = null;
    }
    this.spokeThisTurn = true;
    this.awaitingReply = true;
  }

  // The agent spoke or pressed keys with these answers in hand, so they weren't too late.
  private answersUsed(lateToo = false) {
    const used = this.given.filter((a) => lateToo || !a.late);
    if (!used.length) return;
    this.given = this.given.filter((a) => !used.includes(a));
    for (const { id } of used) {
      this.ctx.storage.sql.exec(`UPDATE questions SET passed_on = 1 WHERE id = ?`, id);
      this.emit("answer_used", { id });
    }
    for (const wake of this.answerWaiters) wake();
  }

  private turnUsed() {
    this.turnUnused = this.helloPending = false;
    if (this.cancelTimer) clearTimeout(this.cancelTimer);
    this.cancelTimer = null;
  }

  private clearReplyTimer() {
    if (this.replyTimer) clearTimeout(this.replyTimer);
    this.replyTimer = null;
  }

  // The agent chose silence, so nothing else would make it speak if the other side is silent too.
  private startQuietTimer(kind: Wait, graceMs = 0) {
    this.clearQuietTimer();
    const wait = (kind === "recording" || kind === "pause") && this.menuHeard ? "menu" : this.heardInHold === "words" ? "back" : kind;
    const { afterMs, checks } = WAITS[wait];
    this.quietTimer = setTimeout(
      () => {
        this.quietTimer = null;
        if (!this.canPrompt) return;
        if (wait === "back") this.heardInHold = null;
        else if (wait === "menu") this.menuHeard = false;
        else this.unanswered++;
        const last = this.unanswered >= checks;
        // The call ends even if the agent doesn't end it.
        if (last) this.endUnanswered();
        const note = silenceNote(wait, last);
        if (wait === "hello" && !last && !this.heardWords) this.sayHello(note);
        else this.prompt(note);
      },
      Math.max(this.audioEndsAt - Date.now(), 0) + afterMs + graceMs,
    );
  }

  private clearQuietTimer() {
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = null;
    this.awaitingConfirmation = false;
    this.leftWaiting = false;
  }

  // Not while a question to the owner is open: that prompts the agent by itself when it is answered or times out.
  private waitForReply() {
    if (this.userSpeaking || this.closing || this.hangupPending || this.questions("pending").length) return;
    this.startQuietTimer(this.held ?? (this.puttingThrough ? "recording" : this.opened || this.unanswered ? "reply" : "hello"), this.audioPlaying ? PLAYBACK_GRACE_MS : 0);
  }

  private startNoReplyTimer() {
    if (!this.leftWaiting) return;
    this.waitForReply();
    this.leftWaiting = true;
  }

  // The agent can call stay_quiet before its recap has finished playing, so count the silence from the end of the recap.
  private restartConfirmationTimer() {
    if (!this.awaitingConfirmation) return;
    // While it still plays, the event that reports its end restarts this. The grace covers an event that never comes.
    this.startQuietTimer("recap", this.audioPlaying ? PLAYBACK_GRACE_MS : 0);
    this.awaitingConfirmation = true;
  }

  private get puttingThrough() {
    return this.putThroughAt !== null && Date.now() - this.putThroughAt < PUT_THROUGH_MS;
  }

  private get canPrompt() {
    return !!this.agent && !this.responseActive && !this.userSpeaking && !this.replyTimer && !this.hangupPending && !this.ending;
  }

  private prompt(result: { answers: Answer[]; note?: string } | SilenceNote) {
    this.give(result);
    this.respond();
  }

  // Tell the agent something with a check_messages tool result. A plain system message gets ignored by the model.
  private give(result: { answers: Answer[]; note?: string } | { note: string } | SilenceNote) {
    const callId = `call-msg-${Date.now()}`;
    send(this.agent, { type: "conversation.item.create", item: { type: "function_call", call_id: callId, name: "check_messages", arguments: "{}" } });
    send(this.agent, toolOutput(callId, result));
  }

  private expireQuestion(id: string) {
    const q = this.questions("pending").find((x) => x.id === id);
    if (!q || !this.job) return;
    this.ctx.storage.sql.exec(`UPDATE questions SET status = 'timed_out' WHERE id = ?`, id);
    this.emit("input_timeout", { id });
    this.deliver({ question: q.question, answer: null, note: NO_ANSWER_NOTE });
  }

  private countPress() {
    const prompt = this.unansweredPrompt;
    if (!prompt) return;
    this.unansweredPrompt = "";
    const presses = (this.pressesByPrompt.get(prompt) ?? 0) + 1;
    this.pressesByPrompt.set(prompt, presses);
    if (presses >= MAX_PRESSES_PER_PROMPT) this.finish({ outcome: "not_done", notes: "The phone menu kept repeating the same prompt." });
  }

  // Nobody has replied for as many waits as allowed. The prompt asks for the goodbye, so the next end_call hangs up, and the timer does if none comes.
  private endUnanswered() {
    if (this.endingUnanswered) return;
    this.endingUnanswered = true;
    this.goodbyeAsked = true;
    // Nothing the agent says from here on puts off the hangup. Only they can.
    this.heardSinceQuiet = false;
    this.startGoodbyeTimer(GOODBYE_MS);
  }

  private resumeAfterSilence() {
    this.endingUnanswered = false;
    this.goodbyeAsked = false;
    this.clearGoodbyeTimer();
  }

  // The first end_call with a person. The call ends without another turn if the agent has said goodbye. The next end_call always hangs up.
  private closeCall(callId: string, endCall: NonNullable<Job["endCall"]>, goodbyeSaid: boolean) {
    this.goodbyeAsked = true;
    this.closing = goodbyeSaid ? "hang_up" : "say_goodbye";
    this.heardSinceQuiet = this.userSpeaking;
    // The report needs this if they hang up first.
    this.job!.endCall = endCall;
    this.ctx.waitUntil(this.save());
    this.clearQuietTimer();
    this.emit("debug", { closing: this.closing });
    this.output(callId, { status: "waiting", note: goodbyeSaid ? GOODBYE_SAID_NOTE : GOODBYE_NOTE }, false);
    this.startGoodbyeTimer(Math.max(this.audioEndsAt - Date.now(), 0) + (this.userSpeaking ? GOODBYE_SPEECH_MS : GOODBYE_MS));
    this.startClosingTimer();
  }

  // Runs again when the agent's turn or its audio ends, so the wait counts from its last words.
  private startClosingTimer(replyMs = this.awaitingReply ? LAST_REPLY_MS : 0) {
    this.clearClosingTimer();
    if (!this.closing || this.userSpeaking) return;
    const wait = this.audioPlaying ? PLAYBACK_GRACE_MS : replyMs;
    this.closingTimer = setTimeout(
      () => {
        // The end of the turn in progress starts this again.
        if (!this.canPrompt) return;
        if (this.closing === "hang_up") return this.finish(this.job!.endCall!);
        this.startGoodbyeTimer(GOODBYE_MS);
        this.respond();
      },
      Math.max(this.audioEndsAt - Date.now(), 0) + wait,
    );
  }

  private clearClosingTimer() {
    if (this.closingTimer) clearTimeout(this.closingTimer);
    this.closingTimer = null;
  }

  private stopClosing() {
    this.closing = null;
    this.clearClosingTimer();
  }

  private startGoodbyeTimer(ms: number) {
    this.clearGoodbyeTimer();
    this.goodbyeTimer = setTimeout(() => {
      if (this.ending || this.over) return;
      this.finish(this.job!.endCall ?? { outcome: "partial", notes: "They stopped replying." });
      // finish() waits for a turn in progress to end, and that may never happen.
      if (!this.hangupTimer) this.scheduleHangup();
    }, ms);
  }

  private extendGoodbye(ms: number) {
    if (this.goodbyeTimer && !this.hangupPending) this.startGoodbyeTimer(ms);
  }

  private clearGoodbyeTimer() {
    if (this.goodbyeTimer) clearTimeout(this.goodbyeTimer);
    this.goodbyeTimer = null;
  }

  private finish(endCall: NonNullable<Job["endCall"]>) {
    if (this.hangupPending) return;
    this.hangupPending = true;
    this.job!.endCall = endCall;
    this.ctx.waitUntil(this.save());
    this.emit("end_call", endCall);
    if (!this.responseActive) this.scheduleHangup();
  }

  private scheduleHangup(replyMs = this.lastReplyOpen ? (this.userSpeaking ? GOODBYE_SPEECH_MS : LAST_REPLY_MS) : 1200) {
    if (this.hangupTimer) clearTimeout(this.hangupTimer);
    // Digits take far longer to say than the estimate, so a callback number could be cut off.
    const wait = Math.max(this.audioEndsAt - Date.now(), 0) + (this.audioPlaying ? Math.max(PLAYBACK_GRACE_MS, replyMs) : replyMs);
    this.hangupTimer = setTimeout(() => this.ctx.waitUntil(this.endCall()), wait);
  }

  // False if neither xAI nor Twilio accepted the hangup. The alarm then tries again.
  private async endCall(): Promise<boolean> {
    const job = this.job;
    if (!job || this.over) return true;
    this.ending = true;
    if (job.xaiCallId && (await this.hangUpVoice(job.xaiCallId))) {
      // This normally ends the phone leg too. The alarm checks that it did.
      if (!this.over) await this.ctx.storage.setAlarm(Date.now() + HANGUP_CHECK_MS);
      return true;
    }
    return this.endPhoneLeg();
  }

  private async hangUpVoice(callId: string): Promise<boolean> {
    try {
      const res = await fetch(`https://api.x.ai/v1/realtime/calls/${callId}/hangup`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.env.XAI_API_KEY}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.ok) return true;
      this.emit("error", { message: `xAI hangup failed: ${res.status}` });
    } catch (err) {
      this.emit("error", { message: `xAI hangup failed: ${String(err)}` });
    }
    return false;
  }

  private async endPhoneLeg(): Promise<boolean> {
    const job = this.job;
    // While it is still being dialed there is no call to end yet. start() ends it once there is.
    if (!job?.twilioCallSid || job.phoneEnded || this.over) return true;
    const status = job.answeredAt || job.xaiCallId ? "completed" : "canceled";
    const ended = await this.hangUpPhone(job.twilioCallSid, status);
    if (this.over) return true;
    // They picked up while we were canceling.
    if (ended && status === "canceled" && (job.answeredAt || job.xaiCallId)) return this.endPhoneLeg();
    job.phoneEnded ||= ended;
    await this.save();
    // Retry a failed hangup, or finish the call if Twilio's final callback doesn't come.
    await this.ctx.storage.setAlarm(Date.now() + HANGUP_CHECK_MS);
    return ended;
  }

  private async hangUpPhone(sid: string, status: "completed" | "canceled"): Promise<boolean> {
    try {
      const res = await this.twilio(`Calls/${sid}.json`, new URLSearchParams({ Status: status }));
      const body = res.ok ? null : await res.json<{ code?: number }>().catch(() => null);
      // 21220: the call isn't in progress any more.
      if (res.ok || (status === "completed" && body?.code === 21220)) {
        if (status === "completed") this.job!.phoneCompleted = true;
        return true;
      }
      this.emit("error", { message: `Twilio hangup failed: ${res.status}` });
    } catch (err) {
      this.emit("error", { message: `Twilio hangup failed: ${String(err)}` });
    }
    return false;
  }

  private twilio(path: string, body: URLSearchParams) {
    const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token } = this.env;
    return fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/${path}`, {
      method: "POST",
      headers: { Authorization: `Basic ${btoa(`${sid}:${token}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  // ---- Wrap-up ----

  // Reports the minutes used, once the phone call is known to be over. Until then the reservation stays. Its slot frees itself later, but its minutes count for the whole day.
  private async settle() {
    const minutes = this.minutesUsed(this.job!);
    if (minutes !== null) await this.registry().settle(this.job!.id, minutes);
  }

  private minutesUsed(job: Job): number | null {
    if (job.notPlaced) return 0;
    const finished = TERMINAL.has(job.twilioStatus ?? "");
    if (!finished && !job.phoneCompleted) return null;
    if (job.durationSec) return Math.ceil(job.durationSec / 60);
    if (finished && job.twilioStatus !== "completed" && !job.answeredAt) return 0;
    // Twilio gave no length, so measure it here.
    return Math.min(job.maxMinutes, Math.ceil((Date.now() - (job.answeredAt ?? job.createdAt)) / 60_000));
  }

  // Safe to call again at any point: a concurrent call joins the first, and a later one resumes it.
  private finalize(reason: string): Promise<void> {
    if (!this.job || this.job.status === "done") return Promise.resolve();
    if (!this.finalizing) {
      this.finalizing = this.wrapUp(this.job, reason).finally(() => (this.finalizing = null));
      this.ctx.waitUntil(this.finalizing);
    }
    return this.finalizing;
  }

  private async wrapUp(job: Job, reason: string) {
    job.endedAt ??= Date.now();
    job.endReason ??= reason;
    this.setPartial("");
    this.setSpeaking(false);
    this.setStatus("ended", { reason: job.endReason });
    this.reportMissed();
    for (const wake of this.answerWaiters) wake();
    this.live.callEnded();
    this.recorder.finish(job.endedAt);
    this.costs.finish(job);
    for (const timer of [this.openerTimer, this.hangupTimer, this.goodbyeTimer, this.quietTimer, this.simTimer, this.replyTimer, this.cancelTimer, this.closingTimer]) if (timer) clearTimeout(timer);
    for (const ws of [this.agent, this.sim]) {
      try {
        ws?.close(1000, "call ended");
      } catch {}
    }
    this.agent = this.sim = null;
    this.ctx.storage.sql.exec(`UPDATE questions SET status = 'timed_out' WHERE status = 'pending'`);
    // If the object restarts during the summary, the alarm runs this again.
    await this.ctx.storage.setAlarm(Date.now() + FINALIZE_RETRY_MS);
    await this.save();
    await this.ctx.storage.delete(STREAM_SECRET);
    // Before the summary, so the next call doesn't wait for it. A failure here is made up for below.
    await this.settle().catch((err) => console.error("couldn't settle the call's minutes", err));

    job.report ??= await this.summarize(job.endReason);
    // After the wait for the report, because an answer can come during it.
    job.report.not_passed_on = this.missedAnswers();
    job.status = "done";
    await this.save();
    this.emit("status", { status: "done" });
    this.emit("done", { report: job.report });
    this.live.callDone();
    await this.listAsDone(job);
    await this.settle();
    await this.setFinalAlarm();
  }

  // A model writes the outcome, so it may not be text.
  private async listAsDone({ id, report }: Job) {
    await this.registry().update(id, { status: "done", outcome: report && String(report.outcome) });
  }

  // A finished call needs an alarm only to delete its recording and to look up its costs.
  private async setFinalAlarm() {
    const due = [this.recorder.nextAt, this.costs.nextAt].filter((at) => at !== null);
    if (due.length) await this.ctx.storage.setAlarm(Math.min(...due));
    else await this.ctx.storage.deleteAlarm();
  }

  private watchSummary(model: string, effort: string | undefined) {
    const startedAt = Date.now();
    const spent = this.costs.summaryStarted(model);
    return ({ usage, error }: { usage?: any; error?: string }) => {
      spent(usage, error);
      const reasoning_tokens = error ? undefined : usage?.completion_tokens_details?.reasoning_tokens;
      this.emit("debug", { summary_attempt: ++this.summaryAttempts, model, reasoning_effort: effort, ms: Date.now() - startedAt, ...(error ? { error } : { reasoning_tokens }) });
    };
  }

  private async summarize(reason: string): Promise<Report> {
    const job = this.job!;
    const said = this.events(0).filter((e) => e.type === "said");
    const lines = said.map((e) => `${e.data.who === "agent" ? job.agentName : "Them"}: ${e.data.text}`);
    const messageLeft = (outcome: string, left: unknown = job.endCall?.message_left) => {
      if (outcome !== "voicemail") return {};
      if (!said.some((e) => e.data.who === "agent")) return { message_left: false };
      return typeof left === "boolean" ? { message_left: left } : {};
    };
    const empty = (outcome: string, summary: string): Report => ({ outcome, summary, details: {}, commitments: [], follow_ups: [], unsupported_facts: [] });
    if (!lines.length) {
      if (reason === "busy") return empty("no_answer", "The line was busy.");
      if (reason === "no-answer") return empty("no_answer", "Nobody picked up.");
      if (reason === "completed") return empty("failed", "The call connected but nothing was said.");
      return empty("failed", `The call ended before anyone talked (${reason}).`);
    }
    const questions = this.questions()
      .map((q) => `- ${q.question} → ${q.answer ?? "(no answer)"}${q.passedOn === false ? " (this came too late, so it was never passed on)" : ""}`)
      .join("\n");
    const prompt = summaryPrompt(job, lines.join("\n"), questions);
    let failure: unknown;
    for (const choice of textModels(this.env)) {
      try {
        const parsed = await askForJson(this.env, [{ role: "user", content: prompt }], choice, AbortSignal.timeout(SUMMARY_TIMEOUT_MS), (model, effort) => this.watchSummary(model, effort));
        const outcome = parsed.outcome ?? job.endCall?.outcome ?? "partial";
        return {
          outcome,
          summary: parsed.summary ?? "",
          details: parsed.details ?? {},
          commitments: parsed.commitments ?? [],
          follow_ups: parsed.follow_ups ?? [],
          unsupported_facts: Array.isArray(parsed.unsupported_facts) ? parsed.unsupported_facts : null,
          ...messageLeft(outcome, parsed.message_left),
        };
      } catch (err) {
        failure = err;
      }
    }
    const outcome = job.endCall?.outcome ?? "partial";
    return { ...empty(outcome, `Summary failed (${String(failure).slice(0, 120)}). Agent note: ${job.endCall?.notes ?? "none"}`), unsupported_facts: null, ...messageLeft(outcome) };
  }
}
