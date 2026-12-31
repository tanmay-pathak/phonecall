// The real Worker, plus what tests need: faster timers, and a way to seed storage and fire the alarm.
import { env } from "cloudflare:workers";
import worker, { CallJob as RealCallJob, Registry as RealRegistry } from "../src/index";
import type { Job, JobStatus } from "../src/types";

// Miniflare waits for the Worker with its thread blocked, so nothing reads the Worker's output meanwhile.
// Enough logged errors fill the pipe, and then both wait forever. Tests don't read these logs.
console.error = () => {};

// Every timer runs this many times faster, so a 60 second timeout takes 3 seconds.
const SPEED = Number((env as unknown as { TEST_SPEED?: string }).TEST_SPEED ?? 20);
const realSetTimeout = globalThis.setTimeout;
const realAbortTimeout = AbortSignal.timeout;
globalThis.setTimeout = ((fn: () => void, ms = 0) => realSetTimeout(fn, ms / SPEED)) as typeof setTimeout;
AbortSignal.timeout = (ms) => realAbortTimeout.call(AbortSignal, Math.ceil(ms / SPEED));

type Span = { startedAt: number; endedAt: number | null };

export class CallJob extends RealCallJob {
  async storedJob() {
    return (await this.ctx.storage.get<Job>("job")) ?? null;
  }

  async storeJob(job: Job) {
    await this.ctx.storage.put("job", job);
  }

  async deleteAlarm() {
    await this.ctx.storage.deleteAlarm();
  }

  async alarmAt() {
    return this.ctx.storage.getAlarm();
  }

  async everythingStored() {
    const tables = ["events", "questions"].map((t) => this.ctx.storage.sql.exec(`SELECT * FROM ${t}`).toArray());
    return JSON.stringify([tables, [...(await this.ctx.storage.list())], this.recordingRows()]);
  }

  recordingRows() {
    const { sql } = this.ctx.storage;
    if (!sql.exec(`SELECT name FROM sqlite_master WHERE name = 'recording'`).toArray().length) return [];
    return sql.exec<{ track: number; window: number; bytes: number }>(`SELECT track, window, LENGTH(audio) AS bytes FROM recording ORDER BY track, window`).toArray();
  }

  // Makes every write and delete of audio fail, until it is mended.
  breakRecording() {
    this.ctx.storage.sql.exec(`ALTER TABLE recording RENAME TO recording_away`);
  }

  mendRecording() {
    this.ctx.storage.sql.exec(`ALTER TABLE recording_away RENAME TO recording`);
  }

  // Where the audio that has arrived ends on each track, in samples.
  audioEnds() {
    return (this.recorder as unknown as { tracks: { end: number | null }[] }).tracks.map((t) => t.end);
  }

  // As if the last audio had arrived 11 seconds ago.
  ageLastAudio() {
    const recorder = this.recorder as unknown as { lastAudioAt: number | null };
    if (recorder.lastAudioAt !== null) recorder.lastAudioAt -= 11_000;
  }

  // As if the 30 days had passed, or will soon. Restart the object to load it.
  expireRecording(inMs = -1) {
    const { kv } = this.ctx.storage;
    kv.put("recording", { ...kv.get<object>("recording"), deleteAt: Date.now() + inMs });
  }

  // As if the call was made before there were recordings.
  forgetRecording() {
    this.ctx.storage.kv.delete("recording");
    this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS recording`);
  }

  // Moves everything so far into the past, so a scripted call looks as long as a real one.
  async age(ms: number) {
    this.ctx.storage.sql.exec(`UPDATE events SET at = at - ?`, ms);
    this.ctx.storage.sql.exec(`UPDATE questions SET asked_at = asked_at - ?, answered_at = answered_at - ?`, ms, ms);
    const costs = (this.costs as unknown as { saved: { sessions: Span[]; stream: Span | null; lookupAt: number | null } | null }).saved;
    if (costs) {
      for (const span of [...costs.sessions, costs.stream]) {
        if (!span) continue;
        span.startedAt -= ms;
        if (span.endedAt) span.endedAt -= ms;
      }
      if (costs.lookupAt) costs.lookupAt -= ms;
      this.ctx.storage.kv.put("costs", costs);
    }
    const { job } = this;
    if (!job) return;
    job.createdAt -= ms;
    if (job.answeredAt) job.answeredAt -= ms;
    if (job.endedAt) job.endedAt -= ms;
    await this.storeJob(job);
  }

  // As if the call was made before there were costs.
  forgetCosts() {
    this.ctx.storage.kv.delete("costs");
  }

  async restart() {
    await this.ctx.storage.sync();
    this.ctx.abort("test restart");
  }

  async fireAlarm() {
    await this.ctx.storage.setAlarm(Date.now());
  }
}

export class Registry extends RealRegistry {
  private failSettle = false;

  failNextSettle() {
    this.failSettle = true;
  }

  settle(id: string, minutes: number) {
    if (this.failSettle) {
      this.failSettle = false;
      throw new Error("test settle failure");
    }
    super.settle(id, minutes);
  }

  private failCosts = false;

  failCost(on: boolean) {
    this.failCosts = on;
  }

  setCost(...args: Parameters<RealRegistry["setCost"]>) {
    if (this.failCosts) throw new Error("test cost failure");
    super.setCost(...args);
  }

  age(id: string, ms: number) {
    this.ctx.storage.sql.exec(`UPDATE jobs SET created_at = created_at - ? WHERE id = ?`, ms, id);
  }

  reservations() {
    return this.ctx.storage.sql.exec<{ id: string; day: string; minutes: number; settled: number }>(`SELECT id, day, minutes, settled FROM reservations`).toArray();
  }

  // As if every call so far had started a day earlier. Calls that may still be live stay so.
  startedYesterday() {
    this.ctx.storage.sql.exec(`UPDATE reservations SET day = date(day, '-1 day')`);
  }

  // As if this much time had passed since every call so far started.
  ageHolds(minutes: number) {
    this.ctx.storage.sql.exec(`UPDATE reservations SET hold_until = hold_until - ?`, minutes * 60_000);
  }

  forgetReservation(id: string) {
    this.ctx.storage.sql.exec(`DELETE FROM reservations WHERE id = ?`, id);
  }

  breakLimits() {
    this.ctx.storage.sql.exec(`DROP TABLE reservations`);
  }

  expireSessions() {
    this.ctx.storage.sql.exec(`UPDATE sessions SET expires_at = ?`, Date.now());
  }

  storeStatus(id: string, status: JobStatus) {
    this.ctx.storage.sql.exec(`UPDATE jobs SET status = ? WHERE id = ?`, status, id);
  }
}

export default worker;
