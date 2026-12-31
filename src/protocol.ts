// What the Worker and the pages in web/ say to each other. Types only, and no Worker imports, so web/ can use them from JSDoc.
//
// Every /app request needs the session cookie, except POST /app/session. A bearer token doesn't work here, and the cookie
// doesn't work on /jobs or /mcp. POST, DELETE and WebSocket requests also need an Origin header that matches the Worker's.
// Errors are { error: string } with 400, 401 (not signed in), 403 (wrong origin), 404, 409, 413 (too large) or 429.
//
//   POST   /app/session            { token } -> 204 and a cookie, 401 for a wrong token, 429 with Retry-After
//   GET    /app/session            204 if signed in, otherwise 401
//   DELETE /app/session            signs this browser out -> 204
//   DELETE /app/sessions           signs every browser out -> 204
//   GET    /app/calls              CallRow[], newest first
//   POST   /app/calls/:id/reply    { question_id, answer } -> { delivered: boolean, note?: string }, 409 if it is already answered
//   POST   /app/calls/:id/hangup   -> 204, 502 if the phone network didn't accept it. Safe to repeat
//   GET    /app/calls/:id/recording        the call's audio as a WAV file. Answers Range requests
//   DELETE /app/calls/:id/recording        deletes the audio -> RecordingView
//   POST   /app/calls/:id/keep-recording   never deletes it by itself -> RecordingView
//          These three answer 404 if there is no audio, and 409 while the call is still live.
//   GET    /app/calls/:id/costs            what a finished call cost -> CostsView, 409 while the call is still live
//   GET    /app/calls/:id/events?after=<seq>   WebSocket, EventsMessage
//   GET    /app/calls/:id/audio                WebSocket, AudioMessage and audio packets

import type { Brief } from "./brief";

export type JobStatus = "dialing" | "ringing" | "connected" | "ended" | "done";

export interface Report {
  outcome: string;
  summary: string;
  details: Record<string, string>;
  commitments: string[];
  follow_ups: string[];
  // What the caller stated as fact that neither the brief nor an answer says, as judged by a model. Null if it couldn't be checked. Reports from before this lack it.
  unsupported_facts?: string[] | null;
  // Answers that came too late for the caller to say, with their questions.
  not_passed_on?: string[];
  // Only for the "voicemail" outcome. True means the message was spoken, not that it was recorded.
  message_left?: boolean;
}

export interface JobEvent {
  seq: number;
  at: number;
  type: string;
  // `any` rather than `unknown`: Durable Object RPC types collapse `unknown` to `never`.
  data: Record<string, any>;
}

// Amounts are whole millionths of a US dollar.
// billed: the provider reported it. estimated: worked out from usage and a list price.
// waiting: Twilio hasn't reported it yet. unavailable: nobody will, and `detail` says why.
export type CostLine = { provider: "twilio" | "xai"; label: string; detail: string } & ({ state: "billed" | "estimated"; micros: number } | { state: "waiting" | "unavailable" });

// Adds up the known amounts. `micros` is null if there are none, and `missing` says whether any line has no amount.
export interface CostSum {
  micros: number | null;
  basis: "billed" | "estimated" | "mixed" | null;
  missing: "waiting" | "unavailable" | null;
}

export interface CostsView {
  total: CostSum;
  twilio: CostSum;
  xai: CostSum;
  lines: CostLine[];
}

export interface CallRow {
  id: string;
  to: string;
  // The goal, or the start of the text for a call from before briefs had fields.
  brief: string;
  status: JobStatus;
  created_at: number;
  // Null until the call's costs have been worked out. For a call made before there were costs, that is when someone opens it.
  cost: CostSum | null;
  // How a finished call went, as in its report. Null for a live call, and for one that finished before the list had this.
  outcome: string | null;
}

// off: never asked for. on: recording now. saved: over, and can be played. `deleteAt` is null if it is kept.
// empty: over, but no audio arrived. deleting: someone on the call objected, and its audio is about to be deleted.
// incomplete: some of the audio is missing.
export type RecordingView =
  | { state: "off" }
  | { state: "on"; incomplete: boolean }
  | { state: "saved"; incomplete: boolean; seconds: number; deleteAt: number | null }
  | { state: "empty" }
  | { state: "deleting" }
  | { state: "deleted"; by: "objection" | "owner" | "expiry" };

export interface CallView {
  id: string;
  to: string;
  // Text for a call from before briefs had fields.
  brief: Brief | string;
  // The text of the brief as it was sent. Null for a call from before briefs were prepared.
  original: string | null;
  agentName: string;
  principal: string;
  simulated: boolean;
  status: JobStatus;
  createdAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  // How long the caller waits for an answer to a question.
  answerTimeoutSec: number;
  report: Report | null;
  recording: RecordingView;
}

// off: this call can't be listened to. waiting: no audio yet. live: audio is arriving.
// lost: the audio stopped or never came, while the call goes on. ended: the call is over.
export type AudioState = "off" | "waiting" | "live" | "lost" | "ended";

// `hello` comes first, then every saved event after `after`, then new ones as they happen. `seq` only goes up, but can skip.
// The Worker closes the socket with 4000 once the call is done and everything was sent.
export type EventsMessage =
  | { type: "hello"; now: number; call: CallView; audio: AudioState; partial: string; speaking: boolean }
  | { type: "event"; event: JobEvent }
  // The agent's words so far in the turn it is speaking. Never saved. Empty when the turn ends.
  | { type: "partial"; text: string }
  // Whether the other side is speaking right now.
  | { type: "speaking"; active: boolean }
  | { type: "audio"; state: AudioState }
  // Sent on every change.
  | { type: "recording"; recording: RecordingView }
  | { type: "pong" };
// The page may send only the text "ping".

// Sent first, and again on every change.
export type AudioMessage = { type: "audio"; state: AudioState };
// A binary message is an audio packet: one or more chunks back to back, little-endian.
//   u8 track (0 = them, 1 = agent), u8 zero, u16 payload length, u32 timestamp in ms, then the payload: mu-law, 8 kHz, mono.
// Both tracks share one clock. The page answers every packet with the text "ack" and sends nothing else.
// A page that falls behind loses audio, and then the connection.

// Close codes: 4000 the call is done, 4001 signed out, 4002 too slow, 4003 too many viewers, 4004 there is no such call.
