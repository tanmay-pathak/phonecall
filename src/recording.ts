import { CANADA } from "./area-codes";
import type { RecordingView } from "./protocol";
import { recordingResponse, WINDOW } from "./wav";

// Mu-law at 8 kHz is one byte per sample.
const SAMPLES_PER_MS = 8;
const SILENCE = 0xff;
// What Twilio sends at a time. A packet less than this far from its place is jitter, not missing audio.
const PACKET = 160;
const MISSING_MS = 10_000;
const KEEP_MS = 30 * 24 * 60 * 60_000;
const RETRY_MS = 30_000;
const STATE = "recording";

type State =
  | { state: "off" }
  // `limit` is how many samples a track can have.
  | { state: "on"; incomplete: boolean; limit: number }
  | { state: "saved"; incomplete: boolean; samples: number; deleteAt: number | null }
  | { state: "empty" }
  // Someone objected, and the audio saved so far still has to be deleted.
  | { state: "deleting" }
  | { state: "deleted"; by: "objection" | "owner" | "expiry" };

// `filled` is where the last audio in the window ends.
type Window = { index: number; audio: Uint8Array; filled: number };
type Track = { open: Window | null; end: number | null };

export interface RecordedCall {
  emit(data: { state: "on" | "incomplete" } | { state: "stopped"; deleted: boolean }): void;
  changed(recording: RecordingView): void;
}

// Whether a call is recorded when it doesn't say. `to` is null for a simulated call.
// Many US states need everyone's consent, and a toll-free number can be answered anywhere, so those are never recorded by default.
export function recordsByDefault(setting: string | undefined, to: string | null): boolean {
  // Anything unclear records nothing.
  if (setting !== undefined && setting.trim().toLowerCase() !== "on") return false;
  return to === null || CANADA.has(to.slice(2, 5));
}

// Everything about one call's recording: its state, its audio in storage, and playing it back.
// Nothing that a live call uses here can throw, so a failed recording never harms the call.
export class Recorder {
  private state: State = { state: "off" };
  private tracks: Track[] = [
    { open: null, end: null },
    { open: null, end: null },
  ];
  private lastAudioAt: number | null = null;

  constructor(
    private storage: DurableObjectStorage,
    private call: RecordedCall,
  ) {
    this.safely("read the state", () => (this.state = storage.kv.get<State>(STATE) ?? this.state));
  }

  get on() {
    return this.state.state === "on";
  }

  get view(): RecordingView {
    const s = this.state;
    if (s.state === "on") return { state: "on", incomplete: s.incomplete };
    if (s.state === "saved") return { state: "saved", incomplete: s.incomplete, seconds: s.samples / SAMPLES_PER_MS / 1000, deleteAt: s.deleteAt };
    return s;
  }

  // What the voice agent may tell the person who asks.
  get forCaller(): { recorded: boolean; note: string } {
    const transcript = "A written transcript of the call is kept either way.";
    switch (this.state.state) {
      case "on":
      case "saved":
        return { recorded: true, note: `Yes, the audio of this call is recorded. ${transcript} If they object, call stop_recording.` };
      case "deleting":
        return { recorded: false, note: `Recording has stopped for good. The audio saved before that isn't deleted yet, so don't say that it is. Deleting it is being tried again. ${transcript}` };
      case "deleted":
        return { recorded: false, note: `Recording has stopped for good, and its audio was deleted. ${transcript}` };
      default:
        return { recorded: false, note: `No, the audio of this call isn't being recorded. ${transcript}` };
    }
  }

  // ---- During the call ----

  begin(maxMinutes: number) {
    const on: State = { state: "on", incomplete: false, limit: maxMinutes * 60_000 * SAMPLES_PER_MS };
    this.safely("start", () => {
      this.storage.transactionSync(() => {
        this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS recording (track INTEGER, window INTEGER, filled INTEGER, audio BLOB, PRIMARY KEY (track, window))`);
        this.storage.kv.put(STATE, on);
      });
      this.state = on;
      this.call.emit({ state: "on" });
      this.changed();
    });
  }

  // `at` is Twilio's timestamp in ms, on a clock that both tracks share.
  add(track: number, at: number, audio: Uint8Array) {
    const s = this.state;
    if (s.state !== "on") return;
    this.safely("add audio", () => {
      const t = this.tracks[track];
      let start = at * SAMPLES_PER_MS;
      // Always measured from the timestamp, so small differences can't add up.
      if (t.end !== null && Math.abs(start - t.end) < PACKET) start = t.end;
      const end = start + audio.length;
      if (end > s.limit) return this.markIncomplete();
      const ends = this.tracks.flatMap((x) => x.end ?? []);
      if (ends.length && start - Math.max(...ends) >= MISSING_MS * SAMPLES_PER_MS) this.markIncomplete();
      this.lastAudioAt = Date.now();
      t.end = Math.max(t.end ?? 0, end);
      for (let from = start; from < end; ) {
        const index = Math.floor(from / WINDOW);
        const to = Math.min(end, (index + 1) * WINDOW);
        this.put(track, index, from - index * WINDOW, audio.subarray(from - start, to - start));
        from = to;
      }
    });
  }

  // Twilio says when it stops the stream. A connection that just closes has lost audio.
  streamStopped(asPlanned: boolean) {
    if (!this.on) return;
    if (!asPlanned) this.markIncomplete();
    // Twilio's report that the call ended can come much later, and no audio is missing in between.
    this.lastAudioAt = null;
    this.flush();
  }

  // The object restarted after the stream had joined, and Twilio won't open another.
  streamLost() {
    if (this.on) this.markIncomplete();
  }

  // Someone on the call objected. Stops for good, whatever happens to the audio saved so far.
  stop() {
    if (!this.on) return;
    for (const t of this.tracks) t.open = null;
    this.state = { state: "deleting" };
    // Stored by itself first, so that a restart can't record again even if deleting fails.
    this.safely("store the stop", () => this.store(this.state));
    this.erase("objection");
    this.safely("report the stop", () => {
      this.call.emit({ state: "stopped", deleted: this.state.state === "deleted" });
      this.changed();
    });
  }

  finish(endedAt: number) {
    if (!this.on) return;
    if (this.lastAudioAt !== null && endedAt - this.lastAudioAt > MISSING_MS) this.markIncomplete();
    this.flush();
    this.safely("finish", () => {
      const s = this.state;
      if (s.state !== "on") return;
      const { samples } = this.storage.sql.exec<{ samples: number | null }>(`SELECT MAX(window * ? + filled) AS samples FROM recording`, WINDOW).one();
      this.store(samples ? { state: "saved", incomplete: s.incomplete, samples, deleteAt: endedAt + KEEP_MS } : { state: "empty" });
      this.changed();
    });
  }

  // ---- Afterwards ----

  // Does what is due, and can run again at any time. `endedAt` is null during the call.
  tend(endedAt: number | null) {
    const s = this.state;
    if (s.state === "deleting") this.erase("objection");
    else if (s.state === "saved" && s.deleteAt !== null && s.deleteAt <= Date.now()) this.erase("expiry");
    else if (s.state === "on" && endedAt !== null) {
      // The call ended without finishing the recording, so the last window wasn't stored.
      this.markIncomplete();
      this.finish(endedAt);
    } else return;
    this.safely("report a change", () => this.changed());
  }

  // When a finished call has to tend its recording next.
  get nextAt(): number | null {
    const s = this.state;
    if (s.state === "deleting" || s.state === "on") return Date.now() + RETRY_MS;
    if (s.state !== "saved" || s.deleteAt === null) return null;
    return s.deleteAt > Date.now() ? s.deleteAt : Date.now() + RETRY_MS;
  }

  keep(): RecordingView | { error: string; status: number } {
    if (this.state.state !== "saved") return this.missing();
    this.store({ ...this.state, deleteAt: null });
    this.changed();
    return this.view;
  }

  remove(): RecordingView | { error: string; status: number } {
    if (this.state.state !== "saved") return this.missing();
    if (!this.erase("owner")) return { error: "the recording couldn't be deleted. Try again", status: 503 };
    this.changed();
    return this.view;
  }

  play(name: string, headers: Headers): Response {
    const s = this.state;
    if (s.state !== "saved") {
      const { error, status } = this.missing();
      return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
    }
    return recordingResponse(name, s.samples, headers, (index) => {
      // Deleted while it plays. Going on would play silence as if that were the call.
      if (this.state.state !== "saved") throw new Error("the recording was deleted");
      return this.storage.sql
        .exec<{ audio: ArrayBuffer }>(`SELECT audio FROM recording WHERE track IN (0, 1) AND window = ?`, index)
        .toArray()
        .map((r) => new Uint8Array(r.audio));
    });
  }

  private missing() {
    return this.on ? { error: "the call is still live", status: 409 } : { error: "there is no recording", status: 404 };
  }

  // ---- Storage ----

  private put(track: number, index: number, offset: number, audio: Uint8Array) {
    const t = this.tracks[track];
    if (t.open?.index !== index) {
      this.close(track);
      // The other track can be a little behind. If it has gone quiet, what it said is stored here.
      const other = this.tracks[1 - track].open;
      if (other && other.index < index - 1) this.close(1 - track);
      // A late packet reopens a window that is already stored.
      t.open = this.stored(track, index);
    }
    t.open.audio.set(audio, offset);
    t.open.filled = Math.max(t.open.filled, offset + audio.length);
  }

  private stored(track: number, index: number): Window {
    const row = this.storage.sql.exec<{ audio: ArrayBuffer; filled: number }>(`SELECT filled, audio FROM recording WHERE track = ? AND window = ?`, track, index).toArray()[0];
    return row ? { index, audio: new Uint8Array(row.audio), filled: row.filled } : { index, audio: new Uint8Array(WINDOW).fill(SILENCE), filled: 0 };
  }

  private flush() {
    this.close(0);
    this.close(1);
  }

  private close(track: number) {
    const { open } = this.tracks[track];
    this.tracks[track].open = null;
    if (open) this.write(track, open);
  }

  // A failure loses this window only. Later ones still try.
  private write(track: number, { index, audio, filled }: Window) {
    this.safely("store audio", () => this.storage.sql.exec(`INSERT OR REPLACE INTO recording (track, window, filled, audio) VALUES (?, ?, ?, ?)`, track, index, filled, audio));
  }

  private erase(by: "objection" | "owner" | "expiry"): boolean {
    const deleted: State = { state: "deleted", by };
    return this.safely("delete the audio", () => {
      this.storage.transactionSync(() => {
        this.storage.sql.exec(`DELETE FROM recording`);
        this.storage.kv.put(STATE, deleted);
      });
      this.state = deleted;
    });
  }

  private store(state: State) {
    this.storage.kv.put(STATE, state);
    this.state = state;
  }

  private markIncomplete() {
    const s = this.state;
    if (s.state !== "on" || s.incomplete) return;
    // In memory first, so that it stays true even if it can't be stored.
    this.state = { ...s, incomplete: true };
    this.safely("mark it incomplete", () => {
      this.store(this.state);
      this.call.emit({ state: "incomplete" });
      this.changed();
    });
  }

  private changed() {
    this.call.changed(this.view);
  }

  private safely(what: string, work: () => void): boolean {
    try {
      work();
      return true;
    } catch (err) {
      console.error(`recording: couldn't ${what}`, err);
      this.markIncomplete();
      return false;
    }
  }
}
