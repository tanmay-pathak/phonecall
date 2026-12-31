import type { Brief, SentBrief } from "./brief";
import type { CallJob } from "./call-job";
import type { JobStatus, Report } from "./protocol";
import type { Registry } from "./registry";

export type { JobEvent, JobStatus, Report } from "./protocol";

export interface Env {
  CALL_JOB: DurableObjectNamespace<CallJob>;
  REGISTRY: DurableObjectNamespace<Registry>;
  ASSETS: Fetcher;
  PHONECALL_TOKEN: string;
  XAI_API_KEY: string;
  XAI_WEBHOOK_SECRET: string;
  SIP_USERNAME: string;
  SIP_PASSWORD: string;
  TWILIO_ACCOUNT_SID: string;
  TWILIO_AUTH_TOKEN: string;
  TWILIO_PHONE_NUMBER: string;
  // Who calls are made for, unless a call says otherwise.
  PRINCIPAL_NAME?: string;
  // A second xAI SIP number for simulated calls. Optional.
  SIM_NUMBER?: string;
  AGENT_NAME?: string;
  VOICE?: string;
  SUMMARY_MODEL?: string;
  // "off" means a call can't be listened to live unless it asks to be.
  LISTEN?: string;
  // "on" or unset records simulated calls and calls to Canadian numbers. Anything else records only calls that ask to be.
  RECORD?: string;
  // Calling limits. See src/limits.ts for the defaults.
  MAX_SIMULTANEOUS_CALLS?: string;
  DAILY_CALL_MINUTES?: string;
}

// What to do on reaching voicemail. Without text, the caller words the message from the brief.
export type Voicemail = { action: "hangup" } | { action: "message"; text?: string };

export interface Job {
  id: string;
  to: string;
  // Text in jobs from before briefs had fields.
  brief: Brief | string;
  // The brief as it was sent, before it was prepared. Missing in jobs from before that.
  original?: SentBrief;
  // Who the call is for. The server's default name if the call didn't say, and empty without either.
  principal: string;
  // Whether the call itself said who it is for. The caller isn't told the default name, so it can't say it.
  principalGiven?: boolean;
  agentName: string;
  voice: string;
  maxMinutes: number;
  answerTimeoutSec: number;
  // Persona for a simulated callee; when set, the call goes to a second Grok agent instead of a phone.
  simulate?: string;
  // Unset means hang up.
  voicemail?: Voicemail;
  // Say that the caller is an AI at the start, without being asked.
  discloseAi?: boolean;
  // Whether Twilio copies the audio to the Worker, so the owner can listen live.
  listen?: boolean;
  origin: string;
  status: JobStatus;
  createdAt: number;
  twilioCallSid?: string;
  twilioStatus?: string;
  xaiCallId?: string;
  simCallId?: string;
  answeredAt?: number;
  endedAt?: number;
  endReason?: string;
  // Twilio accepted our hangup, so the call is over even if its final callback never comes.
  phoneEnded?: boolean;
  // Proof that no phone call is live: Twilio refused to place it, or accepted a hangup that also ends an answered call.
  notPlaced?: boolean;
  phoneCompleted?: boolean;
  durationSec?: number;
  endCall?: { outcome: string; notes?: string; message_left?: boolean };
  report?: Report;
}

// How an answer arrived. It doesn't show who wrote it: the CLI and any script use "api", and an assistant may pass on the owner's own words.
export type AnswerRoute = "web" | "api" | "mcp";

export interface Question {
  id: string;
  question: string;
  status: "pending" | "answered" | "timed_out";
  answer: string | null;
  askedAt: number;
  answeredAt: number | null;
  // Whether the caller had the answer while it could still say it. Null without an answer, or for a call from before this was tracked.
  passedOn: boolean | null;
}
