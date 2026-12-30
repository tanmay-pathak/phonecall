// A setting outside its range refuses every call. Falling back to the default could allow more than the owner meant.
const SETTINGS = {
  MAX_SIMULTANEOUS_CALLS: { fallback: 2, max: 100 },
  DAILY_CALL_MINUTES: { fallback: 60, max: 9999 },
};
type Setting = keyof typeof SETTINGS;

export type Refusal = { error: string; status: number };

const howToChange = (name: Setting) => `run \`npx wrangler secret put ${name}\``;

function read(name: Setting, value: string | undefined): number | Refusal {
  const { fallback, max } = SETTINGS[name];
  if (value === undefined) return fallback;
  const n = /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (n <= max) return n;
  return { error: `no call was placed: the ${name} setting must be a whole number from 0 to ${max}. To fix it, ${howToChange(name)}`, status: 503 };
}

// The day that a call counts toward: the UTC day it started on, even if it ends on the next one.
export const callDay = (now: number) => new Date(now).toISOString().slice(0, 10);

// `inUse` is what other calls hold: calls that may be live, and today's minutes, used or reserved.
export function checkLimits(env: Partial<Record<Setting, string>>, inUse: { calls: number; minutes: number }, minutes: number): Refusal | null {
  const maxCalls = read("MAX_SIMULTANEOUS_CALLS", env.MAX_SIMULTANEOUS_CALLS);
  if (typeof maxCalls !== "number") return maxCalls;
  const maxMinutes = read("DAILY_CALL_MINUTES", env.DAILY_CALL_MINUTES);
  if (typeof maxMinutes !== "number") return maxMinutes;
  if (inUse.calls >= maxCalls)
    return {
      error: `simultaneous call limit reached: ${inUse.calls} of ${maxCalls} calls are live or not yet confirmed as over. Wait for one to end. To change the limit, ${howToChange("MAX_SIMULTANEOUS_CALLS")}`,
      status: 429,
    };
  // Written so that a value that isn't a number is refused.
  if (!(inUse.minutes + minutes <= maxMinutes))
    return {
      error: `daily call minutes limit reached: this call reserves ${minutes} minutes, and ${Math.max(0, maxMinutes - inUse.minutes)} of ${maxMinutes} are left until 00:00 UTC. Set a lower max_minutes (--max-minutes in the CLI), or wait. To change the limit, ${howToChange("DAILY_CALL_MINUTES")}`,
      status: 429,
    };
  return null;
}
