import type { AudioMessage, AudioState, EventsMessage } from "./protocol";
import { safeEqual } from "./verify";

const CLOSE = { done: 4000, signedOut: 4001, tooSlow: 4002, tooMany: 4003, unknown: 4004 };
const MAX_VIEWERS = 20;
// The page pings every 20 seconds. One that stopped would otherwise leave unsent messages piling up.
const VIEWER_SILENT_MS = 60_000;

const MAX_UNKNOWN_STREAMS = 4;
const STREAM_AUTH_MS = 5_000;
// How long an answered call can go without audio before the page says so.
const NO_AUDIO_MS = 10_000;
const MAX_STREAM_MESSAGE = 16_384;

// Twilio sends 20 ms per message and track. Joining them saves about 9 in 10 messages to each listener.
const PACKET_MS = 100;
const MAX_PACKET_BYTES = 32_768;
// About two seconds of audio on its way to one listener. More is dropped until the page catches up.
const MAX_UNACKED = 20;
const STALLED_MS = 10_000;

type Timer = ReturnType<typeof setTimeout>;

const quietly = (close: () => void) => {
  try {
    close();
  } catch {}
};
type Viewer = { ws: WebSocket; session: string; kind: "events" | "audio"; unacked: number; expiry?: Timer; silent?: Timer; stalled?: Timer };

export interface LiveCall {
  // Everything a page that has seen events up to `after` still needs, up to now.
  catchUp(after: number, audio: AudioState): EventsMessage[];
  sessionExpiry(session: string): Promise<number | null>;
  callSid(): string | undefined;
  // The owner may listen. Without this the page never hears about the audio, which is then only recorded.
  listenable(): boolean;
  // The stream has joined, so its secret must not work again.
  streamJoined(): void;
  // For the recording. `audio` is mu-law that starts `at` ms into the stream.
  audioArrived(track: number, at: number, audio: Uint8Array): void;
  // `asPlanned` is whether Twilio said that it was stopping.
  streamStopped(asPlanned: boolean): void;
}

// The people watching and listening to one call, and the copy of its audio from Twilio.
// Audio only ever moves from Twilio to listeners and the recording. Nothing here stores it, or can end or change the call.
export class Live {
  private viewers = new Set<Viewer>();
  private audio: AudioState = "off";
  private secret: string | null = null;
  private stream: WebSocket | null = null;
  private unknownStreams = 0;
  private noAudio: Timer | null = null;
  private packet: Uint8Array[] = [];
  private packetStart = 0;

  constructor(private call: LiveCall) {}

  expectStream(secret: string) {
    this.setAudio("waiting");
    this.secret = secret;
  }

  answered() {
    if (this.audio === "waiting" && !this.noAudio) this.watchForSilence();
  }

  // The object restarted after the stream had joined. Twilio won't open another.
  streamLost() {
    this.setAudio("lost");
  }

  // Nobody needs the audio any more.
  dropStream() {
    this.secret = null;
    if (this.noAudio) clearTimeout(this.noAudio);
    const ws = this.stream;
    this.stream = null;
    this.packet = [];
    quietly(() => ws?.close(1000));
  }

  callEnded() {
    this.dropStream();
    this.setAudio("ended");
    this.close("audio", CLOSE.done, "call ended");
  }

  callDone() {
    this.close("events", CLOSE.done, "call done");
  }

  send(msg: EventsMessage) {
    const text = JSON.stringify(msg);
    for (const v of this.viewers) if (v.kind === "events") this.post(v, text);
  }

  signOut(session: string | null) {
    for (const v of [...this.viewers]) if (session === null || v.session === session) this.drop(v, CLOSE.signedOut, "signed out");
  }

  // ---- Pages ----

  view(kind: Viewer["kind"], session: string, after: number, done: boolean): Response {
    const { 0: client, 1: ws } = new WebSocketPair();
    ws.accept();
    const v: Viewer = { ws, session, kind, unacked: 0 };
    this.viewers.add(v);
    ws.addEventListener("message", (m) => this.heard(v, m.data));
    ws.addEventListener("close", () => this.drop(v));
    ws.addEventListener("error", () => this.drop(v));
    if (this.viewers.size > MAX_VIEWERS) this.drop(v, CLOSE.tooMany, "too many viewers");
    else if (kind === "events") {
      this.waitForPing(v);
      for (const msg of this.call.catchUp(after, this.audio)) this.post(v, JSON.stringify(msg));
      if (done) this.drop(v, CLOSE.done, "call done");
    } else {
      this.post(v, JSON.stringify({ type: "audio", state: this.audio } satisfies AudioMessage));
      if (this.audio === "off" || this.audio === "ended") this.drop(v, CLOSE.done, "no audio");
    }
    // Checked after joining, so a sign-out at the same moment either fails this check or finds the viewer.
    if (this.viewers.has(v)) void this.checkSession(v);
    return new Response(null, { status: 101, webSocket: client });
  }

  private async checkSession(v: Viewer) {
    let expiresAt: number | null;
    try {
      expiresAt = await this.call.sessionExpiry(v.session);
    } catch {
      return this.drop(v, 1011, "try again");
    }
    if (!this.viewers.has(v)) return;
    if (!expiresAt) this.drop(v, CLOSE.signedOut, "signed out");
    else v.expiry = setTimeout(() => this.drop(v, CLOSE.signedOut, "signed out"), Math.max(expiresAt - Date.now(), 0));
  }

  private heard(v: Viewer, data: unknown) {
    if (v.kind === "events" && data === "ping") {
      this.waitForPing(v);
      this.post(v, JSON.stringify({ type: "pong" } satisfies EventsMessage));
    } else if (v.kind === "audio" && data === "ack") {
      v.unacked = Math.max(v.unacked - 1, 0);
      if (v.stalled) clearTimeout(v.stalled);
      v.stalled = undefined;
    } else this.drop(v, 1008, "unexpected message");
  }

  private waitForPing(v: Viewer) {
    if (v.silent) clearTimeout(v.silent);
    v.silent = setTimeout(() => this.drop(v, CLOSE.tooSlow, "no ping"), VIEWER_SILENT_MS);
  }

  private post(v: Viewer, data: string | Uint8Array) {
    try {
      v.ws.send(data);
    } catch {
      this.drop(v);
    }
  }

  private close(kind: Viewer["kind"], code: number, reason: string) {
    for (const v of [...this.viewers]) if (v.kind === kind) this.drop(v, code, reason);
  }

  private drop(v: Viewer, code = 1000, reason = "") {
    if (!this.viewers.delete(v)) return;
    for (const timer of [v.expiry, v.silent, v.stalled]) if (timer) clearTimeout(timer);
    quietly(() => v.ws.close(code, reason));
  }

  // ---- Twilio's audio stream ----

  receiveStream(): Response {
    if (!this.secret || this.unknownStreams >= MAX_UNKNOWN_STREAMS) return new Response("not expected", { status: 403 });
    const { 0: client, 1: ws } = new WebSocketPair();
    ws.accept();
    this.unknownStreams++;
    let unknown = true;
    const known = () => {
      if (unknown) this.unknownStreams--;
      unknown = false;
      clearTimeout(timer);
    };
    const refuse = () => {
      known();
      quietly(() => ws.close(1008, "not authenticated"));
    };
    const timer = setTimeout(refuse, STREAM_AUTH_MS);
    ws.addEventListener("message", (m) => {
      const msg = parseStreamMessage(m.data);
      if (this.stream === ws) return this.onStream(msg);
      if (!unknown || msg?.event === "connected") return;
      if (!this.isOurStream(msg)) return refuse();
      known();
      this.secret = null;
      this.call.streamJoined();
      this.stream = ws;
      this.watchForSilence();
    });
    const closed = () => {
      known();
      if (this.stream === ws) this.streamStopped(false);
    };
    ws.addEventListener("close", closed);
    ws.addEventListener("error", closed);
    return new Response(null, { status: 101, webSocket: client });
  }

  private isOurStream(msg: any): boolean {
    const secret = msg?.start?.customParameters?.secret;
    const sid = this.call.callSid();
    return msg?.event === "start" && !!this.secret && !!sid && typeof secret === "string" && safeEqual(secret, this.secret) && msg.start.callSid === sid;
  }

  private onStream(msg: any) {
    if (msg?.event === "stop") return this.streamStopped(true);
    const chunk = msg?.event === "media" ? audioChunk(msg.media) : null;
    if (!chunk) return;
    this.setAudio("live");
    this.watchForSilence();
    // Listeners come first, so that recording can't hold them up.
    if (this.call.listenable()) this.relay(chunk);
    this.call.audioArrived(chunk.track, chunk.at, chunk.bytes.subarray(CHUNK_HEADER));
  }

  private streamStopped(asPlanned: boolean) {
    this.dropStream();
    this.setAudio("lost");
    this.call.streamStopped(asPlanned);
  }

  private watchForSilence() {
    if (this.noAudio) clearTimeout(this.noAudio);
    this.noAudio = setTimeout(() => this.setAudio("lost"), NO_AUDIO_MS);
  }

  private setAudio(next: AudioState) {
    const state = this.call.listenable() ? next : "off";
    if (this.audio === state) return;
    this.audio = state;
    const text = JSON.stringify({ type: "audio", state } satisfies AudioMessage);
    for (const v of [...this.viewers]) this.post(v, text);
  }

  private relay({ at, bytes }: { at: number; bytes: Uint8Array }) {
    if (!this.packet.length) this.packetStart = at;
    this.packet.push(bytes);
    const size = this.packet.reduce((n, b) => n + b.length, 0);
    if (Math.abs(at - this.packetStart) < PACKET_MS && size < MAX_PACKET_BYTES) return;
    const packet = new Uint8Array(size);
    let offset = 0;
    for (const b of this.packet) {
      packet.set(b, offset);
      offset += b.length;
    }
    this.packet = [];
    for (const v of [...this.viewers]) {
      if (v.kind !== "audio") continue;
      if (v.unacked >= MAX_UNACKED) {
        v.stalled ??= setTimeout(() => this.drop(v, CLOSE.tooSlow, "too slow"), STALLED_MS);
        continue;
      }
      v.unacked++;
      this.post(v, packet);
    }
  }
}

export function unknownCall(): Response {
  const { 0: client, 1: ws } = new WebSocketPair();
  ws.accept();
  ws.close(CLOSE.unknown, "unknown call");
  return new Response(null, { status: 101, webSocket: client });
}

function parseStreamMessage(data: unknown): any {
  if (typeof data !== "string" || data.length > MAX_STREAM_MESSAGE) return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

// Twilio names tracks from its own side: inbound is what the person we called says.
const TRACKS = new Map([
  ["inbound", 0],
  ["outbound", 1],
]);

const CHUNK_HEADER = 8;

// One chunk in the layout that protocol.ts describes.
function audioChunk(media: any): { track: number; at: number; bytes: Uint8Array } | null {
  const track = TRACKS.get(media?.track);
  const at = Number(media?.timestamp);
  if (track === undefined || !Number.isInteger(at) || at < 0 || at > 0xffffffff || typeof media.payload !== "string") return null;
  let audio: string;
  try {
    audio = atob(media.payload);
  } catch {
    return null;
  }
  if (!audio.length) return null;
  const bytes = new Uint8Array(CHUNK_HEADER + audio.length);
  const header = new DataView(bytes.buffer);
  header.setUint8(0, track);
  header.setUint16(2, audio.length, true);
  header.setUint32(4, at, true);
  for (let i = 0; i < audio.length; i++) bytes[CHUNK_HEADER + i] = audio.charCodeAt(i);
  return { track, at, bytes };
}
