/** @typedef {import("../src/protocol").CallRow} CallRow */

export class ApiError extends Error {
  /** @param {number} status @param {string} message @param {number} retryAfterSec */
  constructor(status, message, retryAfterSec) {
    super(message);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

/** @param {string} method @param {string} path @param {unknown} [body] @param {AbortSignal} [signal] @returns {Promise<any>} */
export async function api(method, path, body, signal) {
  const res = await fetch(`/app${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), signal });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`, Number(res.headers.get("Retry-After")));
  return data;
}

/** @returns {Promise<boolean>} False only when the Worker says so, not when it can't be reached. */
export const signedIn = () =>
  api("GET", "/session", undefined, AbortSignal.timeout(10_000)).then(
    () => true,
    (err) => err.status !== 401,
  );

/** @param {string} path */
export const socketUrl = (path) => new URL(path, location.origin.replace(/^http/, "ws")).href;

// Close codes from src/protocol.ts.
export const CLOSED = { done: 4000, signedOut: 4001, unknown: 4004 };

/** @param {number} attempts */
export const retryDelay = (attempts) => Math.min(500 * 2 ** attempts, 10_000) * (0.5 + Math.random() / 2);
