import { DurableObject } from "cloudflare:workers";
import type { Env, JobStatus } from "./types";

export type JobRow = {
  id: string;
  to: string;
  status: JobStatus;
  created_at: number;
  attached: number;
  brief: string;
};

const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60_000;
const MAX_CALL_AGE_MS = 60 * 60_000;

// One instance ("main") that lists jobs, matches incoming SIP legs to jobs without a header, and keeps web sessions.
export class Registry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, "to" TEXT, status TEXT, created_at INTEGER, attached INTEGER DEFAULT 0, brief TEXT)`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS sessions (key TEXT PRIMARY KEY, expires_at INTEGER)`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS sign_in_failures (source TEXT, at INTEGER)`);
    // A flood of attempts must not slow down calls, which use this object too.
    ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS failures_by_source ON sign_in_failures (source, at)`);
    ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS failures_by_time ON sign_in_failures (at)`);
  }

  add(id: string, to: string, brief: string) {
    this.ctx.storage.sql.exec(`INSERT INTO jobs (id, "to", status, created_at, brief) VALUES (?, ?, 'dialing', ?, ?)`, id, to, Date.now(), brief.slice(0, 200));
  }

  update(id: string, fields: { status?: JobStatus; attached?: boolean }) {
    // Updates can arrive out of order, and done is final.
    if (fields.status) this.ctx.storage.sql.exec(`UPDATE jobs SET status = ? WHERE id = ? AND status != 'done'`, fields.status, id);
    if (fields.attached) this.ctx.storage.sql.exec(`UPDATE jobs SET attached = 1 WHERE id = ?`, id);
  }

  list(limit: number): JobRow[] {
    return this.ctx.storage.sql.exec<JobRow>(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?`, limit).toArray();
  }

  // Most recent live job whose voice agent hasn't joined yet.
  unattached(): string | null {
    const row = this.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM jobs WHERE attached = 0 AND status IN ('dialing', 'ringing', 'connected') AND created_at > ? ORDER BY created_at DESC LIMIT 1`, Date.now() - 10 * 60_000)
      .toArray()[0];
    return row?.id ?? null;
  }

  isLive(id: string): boolean {
    return this.live().includes(id);
  }

  private live(): string[] {
    return this.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM jobs WHERE status != 'done' AND created_at > ?`, Date.now() - MAX_CALL_AGE_MS)
      .toArray()
      .map((r) => r.id);
  }

  // `session` is null when the token was wrong. A blocked source is refused even with the right token, so it learns nothing.
  signIn(source: string, session: string | null, expiresAt: number): { signedIn: boolean; retryAfterSec?: number } {
    const { sql } = this.ctx.storage;
    const now = Date.now();
    sql.exec(`DELETE FROM sign_in_failures WHERE at <= ?`, now - FAILURE_WINDOW_MS);
    sql.exec(`DELETE FROM sessions WHERE expires_at <= ?`, now);
    const { n, oldest } = sql.exec<{ n: number; oldest: number | null }>(`SELECT COUNT(*) AS n, MIN(at) AS oldest FROM sign_in_failures WHERE source = ?`, source).one();
    if (n >= MAX_FAILURES) return { signedIn: false, retryAfterSec: Math.ceil((oldest! + FAILURE_WINDOW_MS - now) / 1000) };
    if (!session) {
      sql.exec(`INSERT INTO sign_in_failures (source, at) VALUES (?, ?)`, source, now);
      return { signedIn: false };
    }
    sql.exec(`DELETE FROM sign_in_failures WHERE source = ?`, source);
    sql.exec(`INSERT INTO sessions (key, expires_at) VALUES (?, ?)`, session, expiresAt);
    return { signedIn: true };
  }

  sessionExpiry(session: string): number | null {
    const row = this.ctx.storage.sql.exec<{ expires_at: number }>(`SELECT expires_at FROM sessions WHERE key = ? AND expires_at > ?`, session, Date.now()).toArray()[0];
    return row?.expires_at ?? null;
  }

  // Ends one session, or all of them. Returns the calls that may still have its pages connected.
  signOut(session: string | null): string[] {
    if (session === null) this.ctx.storage.sql.exec(`DELETE FROM sessions`);
    else this.ctx.storage.sql.exec(`DELETE FROM sessions WHERE key = ?`, session);
    return this.live();
  }
}
