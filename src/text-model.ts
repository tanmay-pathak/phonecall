import { isObject } from "./evidence.ts";
import type { Env } from "./types";

export type ModelChoice = { model: string; effort: string };
export type Message = { role: "system" | "user"; content: string };
// Called when a request starts. What it returns is called once, when that request is over.
export type Watcher = (model: string, effort: string | undefined) => (result: { usage?: any; error?: string }) => void;

// For the report, which nobody waits for on the phone.
export const textModels = (env: Env): ModelChoice[] => [
  { model: env.SUMMARY_MODEL || "grok-4.7", effort: "low" },
  { model: "grok-4.3", effort: "none" },
];

// For the brief, which holds up the dial, so it never reasons. A reasoning model takes 10 to 20 seconds here.
export const FAST_MODEL: ModelChoice = { model: "grok-4.3", effort: "none" };

// One time limit covers both requests, so a model that rejects the effort gets no extra time.
export async function askForJson(env: Env, messages: Message[], { model, effort }: ModelChoice, signal: AbortSignal, watch: Watcher): Promise<Record<string, any>> {
  return (await request(env, messages, model, effort, signal, watch)) ?? (await request(env, messages, model, undefined, signal, watch))!;
}

// Null means that the model may not accept the effort, so it's worth asking again without one.
export async function request(env: Env, messages: Message[], model: string, effort: string | undefined, signal: AbortSignal, watch: Watcher): Promise<Record<string, any> | null> {
  const over = watch(model, effort);
  let usage: any;
  try {
    const res = await fetch("https://api.x.ai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.XAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, reasoning_effort: effort, messages, response_format: { type: "json_object" } }),
      signal,
    });
    if (res.status === 400 && effort) {
      over({ error: "HTTP 400" });
      return null;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json<any>();
    usage = body.usage;
    const parsed = JSON.parse(body.choices[0].message.content);
    if (!isObject(parsed)) throw new Error("the reply isn't an object");
    over({ usage });
    return parsed;
  } catch (err) {
    over({ usage, error: String(err).slice(0, 120) });
    throw err;
  }
}
