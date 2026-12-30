// The real Worker, plus what tests need: faster timers, and a way to seed storage and fire the alarm.
import worker, { CallJob as RealCallJob, Registry as RealRegistry } from "../src/index";
import type { Job, JobStatus } from "../src/types";

// Every timer runs this many times faster, so a 60 second timeout takes 3 seconds.
const SPEED = 20;
const realSetTimeout = globalThis.setTimeout;
const realAbortTimeout = AbortSignal.timeout;
globalThis.setTimeout = ((fn: () => void, ms = 0) => realSetTimeout(fn, ms / SPEED)) as typeof setTimeout;
AbortSignal.timeout = (ms) => realAbortTimeout.call(AbortSignal, Math.ceil(ms / SPEED));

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

  async restart() {
    await this.ctx.storage.sync();
    this.ctx.abort("test restart");
  }

  async fireAlarm() {
    await this.ctx.storage.setAlarm(Date.now());
  }
}

export class Registry extends RealRegistry {
  storeStatus(id: string, status: JobStatus) {
    this.ctx.storage.sql.exec(`UPDATE jobs SET status = ? WHERE id = ?`, status, id);
  }
}

export default worker;
