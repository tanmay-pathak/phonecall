/** @typedef {import("../src/protocol").JobEvent} JobEvent */

// How things that happen on a call read on the page.

/** @param {string} to */
export function phone(to) {
  if (to === "simulated") return "Test call";
  const us = to.match(/^\+1(\d{3})(\d{3})(\d{4})$/);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : to;
}

/** @param {number} ms */
export function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** @param {number} at */
export const clock = (at) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const STATUS = { dialing: "Dialing", ringing: "Ringing", connected: "On the call", ended: "Writing the report", done: "Ended" };
/** @param {keyof typeof STATUS} status */
export const statusText = (status) => STATUS[status];

const OUTCOMES = {
  done: "Done",
  partial: "Partly done",
  not_done: "Not done",
  voicemail: "Reached voicemail",
  no_answer: "No answer",
  wrong_number: "Wrong number",
  refused: "They declined",
  failed: "The call failed",
};
/** @param {string} outcome */
export const outcomeText = (outcome) => /** @type {Record<string, string>} */ (OUTCOMES)[outcome] ?? outcome;

const QUIET = { them_to_finish: "for them to finish", beep: "for the beep", a_person: "for a person" };
const NOTES = { dialing: "Dialing", ringing: "Ringing", connected: "They picked up", ended: "The call ended", hangup_requested: "Hangup requested" };

/** A line for everything that isn't speech or a question. Null means it isn't worth showing. @param {JobEvent} e @param {string} agent */
export function note({ type, data }, agent) {
  switch (type) {
    case "status":
      return /** @type {Record<string, string>} */ (NOTES)[data.status] ?? null;
    case "dtmf":
      return data.pressed ? `${agent} pressed ${data.pressed}` : `${agent} pressed a key`;
    case "quiet":
      return `${agent} is staying quiet, waiting ${/** @type {Record<string, string>} */ (QUIET)[data.waiting_for] ?? "for them"}`;
    case "input_timeout":
      return "No answer in time, so the call moved on";
    case "end_call":
      return `${agent} is hanging up`;
    case "error":
      return `Problem: ${data.message}`;
    default:
      return null;
  }
}

/**
 * What the Listen control shows.
 * @param {import("../src/protocol").AudioState} audio
 * @param {import("./player.js").PlayerState} player
 * @returns {{ state: "ready" | "connecting" | "live" | "muted" | "ended" | "unavailable", title: string, detail: string }}
 */
export function listening(audio, player) {
  if (audio === "ended") return { state: "ended", title: "Audio ended", detail: "Calls aren't recorded, so there's nothing to play back." };
  if (audio === "off") return { state: "unavailable", title: "No live audio", detail: "Listening was turned off for this call." };
  if (audio === "lost") return { state: "unavailable", title: "Audio unavailable", detail: "The live audio stopped. The call is still going." };
  if (player === "failed") return { state: "unavailable", title: "Audio unavailable", detail: "This browser couldn't start the audio." };
  if (player === "idle") return { state: "ready", title: "Live audio", detail: audio === "waiting" ? "Audio starts when they pick up." : "Hear both sides. They can't hear you." };
  if (player === "connecting" || audio === "waiting") return { state: "connecting", title: "Connecting", detail: audio === "waiting" ? "Audio starts when they pick up." : "Waiting for the audio." };
  if (player === "muted") return { state: "muted", title: "Muted", detail: "The call goes on. They can't hear you." };
  return { state: "live", title: "Listening live", detail: "They can't hear you." };
}
