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

const QUIET = { them_to_finish: "for them to finish", them_to_confirm: "for them to confirm", beep: "for the beep", a_person: "for a person" };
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
    case "end_call":
      return `${agent} is hanging up`;
    case "recording":
      if (data.state === "on") return "This call is being recorded";
      if (data.state === "incomplete") return "Some audio is missing from the recording";
      return `Someone objected to the recording. It stopped, and ${data.deleted ? "its audio was deleted" : "its audio will be deleted"}`;
    case "error":
      return `Problem: ${data.message}`;
    default:
      return null;
  }
}

/** A question and what came of it, as pairs of a heading and a text. Null for anything else. @param {JobEvent} e @param {string} agent @returns {[string, string][] | null} */
export function exchange({ type, data }, agent) {
  if (type === "late_answer") return [["You answered late", data.answer]];
  if (type === "answer_missed") return [["Not passed on", `Your answer to “${data.question}” came too late for ${agent} to say.`]];
  if (type !== "question") return null;
  /** @type {[string, string]} */
  const result = data.status === "answered" ? ["You answered", data.answer] : ["Not answered", data.status === "timed_out" ? "The time ran out." : "The call ended first."];
  return [[`${agent} asked you`, data.question], result];
}

/** What happens when nobody answers in time. @param {string} agent @param {number} seconds */
export function countdown(agent, seconds) {
  if (seconds <= 0) return `Time's up. ${agent} says they'll have to get back to them on that part, and carries on. You can still answer.`;
  return `${seconds} ${seconds === 1 ? "second" : "seconds"} left. Then ${agent} says they'll have to get back to them on that part, and carries on.`;
}

/**
 * What a finished call says about its recording.
 * @param {import("../src/protocol").RecordingView} recording
 * @param {boolean} answered
 */
export function recordingText(recording, answered) {
  switch (recording.state) {
    case "saved": {
      const date = recording.deleteAt && new Date(recording.deleteAt).toLocaleDateString([], { month: "long", day: "numeric", year: "numeric" });
      const until = date ? `It will be deleted on ${date}, unless you keep it.` : "Kept until you delete it.";
      return recording.incomplete ? `This recording is incomplete. ${until}` : until;
    }
    case "empty":
      return answered ? "The recording failed, so there is no audio." : "Nobody answered, so there is no audio.";
    case "deleting":
      return "Someone on the call objected, so the recording stopped. Its audio is still being deleted.";
    case "deleted":
      if (recording.by === "objection") return "Someone on the call objected, so the recording was stopped and deleted.";
      return recording.by === "owner" ? "You deleted this recording." : "This recording was deleted after 30 days.";
    default:
      return "";
  }
}

/**
 * What the Listen control shows.
 * @param {import("../src/protocol").AudioState} audio
 * @param {import("./player.js").PlayerState} player
 * @param {boolean} recorded
 * @returns {{ state: "ready" | "connecting" | "live" | "muted" | "ended" | "unavailable", title: string, detail: string }}
 */
export function listening(audio, player, recorded) {
  if (audio === "ended") return { state: "ended", title: "Audio ended", detail: recorded ? "The call is over." : "This call wasn't recorded, so there's nothing to play back." };
  if (audio === "off") return { state: "unavailable", title: "No live audio", detail: "Listening was turned off for this call." };
  if (audio === "lost") return { state: "unavailable", title: "Audio unavailable", detail: "The live audio stopped, and can't be restarted for this call." };
  if (player === "failed") return { state: "unavailable", title: "Audio unavailable", detail: "This browser couldn't start the audio." };
  if (player === "idle") return { state: "ready", title: "Live audio", detail: audio === "waiting" ? "Audio starts when they pick up." : "Hear both sides. They can't hear you." };
  if (player === "connecting" || audio === "waiting") return { state: "connecting", title: "Connecting", detail: audio === "waiting" ? "Audio starts when they pick up." : "Waiting for the audio." };
  if (player === "muted") return { state: "muted", title: "Sound muted", detail: "Only your sound is off. The call isn't affected." };
  return { state: "live", title: "Listening live", detail: "They can't hear you." };
}
