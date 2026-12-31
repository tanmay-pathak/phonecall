import { job, registry } from "./jobs";
import type { RecordingView } from "./protocol";
import type { Env } from "./types";
import { hmac, safeEqual } from "./verify";

// The browser pages and the /app API behind them. protocol.ts lists the routes.

// __Host- makes browsers refuse the cookie unless it is Secure, for this exact host, and for every path.
const COOKIE = "__Host-phonecall";
const SESSION_MS = 7 * 24 * 60 * 60_000;
const MAX_ANSWER = 2000;
const MAX_BODY = 20_000;
const LOCAL = new Set(["localhost", "127.0.0.1"]);

const error = (message: string, status: number, headers = {}) => Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store", ...headers } });
const ok = (headers = {}) => new Response(null, { status: 204, headers: { "Cache-Control": "no-store", ...headers } });
const cookie = (value: string, maxAgeSec: number) => ({ "Set-Cookie": `${COOKIE}=${value}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=Strict` });

// Sessions are stored under this key, never as the cookie itself. A new PHONECALL_TOKEN changes every key, which signs everyone out.
const sessionKey = (env: Env, id: string) => hmac("SHA-256", new TextEncoder().encode(env.PHONECALL_TOKEN), `web-session:${id}`);

// One IPv6 customer usually has a whole /64.
const network = (ip: string) => (ip.includes(":") ? ip.split("::")[0].split(":").slice(0, 4).join(":") : ip);

function readCookie(req: Request): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === COOKIE && value) return value;
  }
  return null;
}

async function body(req: Request): Promise<Record<string, unknown>> {
  const parsed = await req.json().catch(() => null);
  return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

export async function handleApp(req: Request, env: Env, url: URL): Promise<Response> {
  const [, resource, id, action] = url.pathname.split("/").filter(Boolean);
  const socket = req.headers.get("upgrade")?.toLowerCase() === "websocket";
  if ((socket || req.method !== "GET") && req.headers.get("origin") !== url.origin) return error("wrong origin", 403);
  // Checked before signing in, so a stranger can't fill the Worker's memory. Browsers always send the length.
  if (req.body && !(Number(req.headers.get("content-length") ?? NaN) <= MAX_BODY)) return error("request is too large", 413);
  const route = `${socket ? "SOCKET" : req.method} ${resource}${id ? "/:id" : ""}${action ? `/${action}` : ""}`;

  if (route === "POST session") return signIn(req, env);

  const value = readCookie(req);
  const session = value && (await sessionKey(env, value));
  if (!session || !(await registry(env).sessionExpiry(session))) return error("not signed in", 401);

  switch (route) {
    case "GET session":
      return ok();
    case "DELETE session":
      await signOut(env, session);
      return ok(cookie("", 0));
    case "DELETE sessions":
      await signOut(env, null);
      return ok(cookie("", 0));
    case "GET calls": {
      const rows = await registry(env).list(50);
      return Response.json(rows.map(({ id, to, brief, status, created_at, cost, outcome }) => ({ id, to, brief, status, created_at, cost, outcome })), { headers: { "Cache-Control": "no-store" } });
    }
    case "POST calls/:id/reply": {
      const { question_id, answer } = await body(req);
      if (typeof question_id !== "string" || typeof answer !== "string" || !answer.trim()) return error("question_id and answer are required", 400);
      if (answer.length > MAX_ANSWER) return error(`answer is too long (${MAX_ANSWER} characters max)`, 400);
      const result = await job(env, id).reply(question_id, answer.trim(), "web");
      return "error" in result ? error(result.error, 409) : Response.json({ delivered: result.delivered, note: result.note });
    }
    case "POST calls/:id/hangup": {
      const result = await job(env, id).hangup();
      return "error" in result ? error(result.error, result.status) : ok();
    }
    case "GET calls/:id/costs": {
      const result = await job(env, id).showCosts();
      return "error" in result ? error(result.error, result.status) : Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }
    case "GET calls/:id/recording":
      return job(env, id).fetch("https://call/recording", { headers: rangeHeaders(req, { "X-Session": session }) });
    case "DELETE calls/:id/recording":
      return recordingResult(await job(env, id).deleteRecording());
    case "POST calls/:id/keep-recording":
      return recordingResult(await job(env, id).keepRecording());
    case "SOCKET calls/:id/events":
    case "SOCKET calls/:id/audio": {
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isInteger(after) || after < 0) return error("after must be a whole number", 400);
      return job(env, id).fetch(`https://call/${action}?after=${after}`, { headers: { Upgrade: "websocket", "X-Session": session } });
    }
    default:
      return error("not found", 404);
  }
}

function rangeHeaders(req: Request, headers: Record<string, string>) {
  for (const name of ["Range", "If-Range"]) {
    const value = req.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
}

const recordingResult = (result: RecordingView | { error: string; status: number }) =>
  "error" in result ? error(result.error, result.status) : Response.json(result, { headers: { "Cache-Control": "no-store" } });

async function signIn(req: Request, env: Env): Promise<Response> {
  const { token } = await body(req);
  const correct = typeof token === "string" && !!env.PHONECALL_TOKEN && safeEqual(token.trim(), env.PHONECALL_TOKEN);
  const id = crypto.randomUUID() + crypto.randomUUID();
  const from = network(req.headers.get("cf-connecting-ip") ?? "unknown");
  const result = await registry(env).signIn(from, correct ? await sessionKey(env, id) : null, Date.now() + SESSION_MS);
  if (result.retryAfterSec) return error("too many attempts", 429, { "Retry-After": String(result.retryAfterSec) });
  return result.signedIn ? ok(cookie(id, SESSION_MS / 1000)) : error("wrong token", 401);
}

async function signOut(env: Env, session: string | null) {
  const live = await registry(env).signOut(session);
  await Promise.all(live.map((id) => job(env, id).signOut(session)));
}

// Pages hold no data and are the same for everyone, so they need no session. Null means there is no such page.
export async function servePage(req: Request, env: Env, url: URL): Promise<Response | null> {
  const page = url.pathname === "/" || /^\/calls\/\w+$/.test(url.pathname);
  if (req.method !== "GET" || (!page && !/^\/[a-z-]+\.(js|css|svg)$/.test(url.pathname))) return null;
  // The API token must never be typed into a page that didn't arrive over HTTPS.
  if (url.protocol === "http:" && !LOCAL.has(url.hostname)) return Response.redirect(url.href.replace("http:", "https:"), 301);
  const file = await env.ASSETS.fetch(new URL(page ? "/index.html" : url.pathname, url), { headers: req.headers });
  if (file.status !== 200 && file.status !== 304) return null;
  const res = new Response(file.body, file);
  for (const [name, value] of Object.entries(securityHeaders(url))) res.headers.set(name, value);
  return res;
}

function securityHeaders(url: URL): Record<string, string> {
  const sockets = url.origin.replace(/^http/, "ws");
  return {
    // Some Safari versions don't count wss: as 'self'. Trusted Types make the browser refuse text turned into HTML.
    "Content-Security-Policy": [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self'",
      "media-src 'self'",
      `connect-src 'self' ${sockets}`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "require-trusted-types-for 'script'",
      "trusted-types 'none'",
    ].join("; "),
    "Permissions-Policy": "microphone=(), camera=(), geolocation=(), display-capture=()",
    "Referrer-Policy": "same-origin",
    "Strict-Transport-Security": "max-age=31536000",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "no-cache",
  };
}
