import { ApiError } from "./api.js";
import { h, setText } from "./dom.js";

const STILL_UP_MS = 20_000;

/**
 * Ends a live call on one tap. The owner of the button takes it away once the call is over.
 * @param {() => Promise<void>} hangup @param {string} [call] Which call it is, for screen readers.
 */
export function hangupButton(hangup, call = "") {
  const button = h("button", { type: "button", className: "danger", on: { click: press } });
  const progress = h("p", { className: "visually-hidden", role: "status" });
  const problem = h("p", { className: "problem", role: "alert" });
  const el = h("div", { className: "hangup" }, button, progress, problem);
  /** @typedef {"ready" | "asking" | "accepted"} Phase */
  /** @type {Phase} */
  let phase = "ready";

  /** @param {Phase} next @param {string} [message] */
  function show(next, message = "") {
    phase = next;
    const text = phase === "ready" ? "Hang up" : "Hanging up";
    setText(button, text);
    if (call) button.setAttribute("aria-label", `${text} ${call}`);
    // The disabled property would drop keyboard focus.
    button.setAttribute("aria-disabled", String(phase !== "ready"));
    setText(progress, phase === "ready" ? "" : text);
    setText(problem, message);
  }

  async function press() {
    if (phase !== "ready") return;
    show("asking");
    try {
      await hangup();
      show("accepted");
      setTimeout(() => show("ready", "The call still seems to be up. Try again."), STILL_UP_MS);
    } catch (err) {
      show("ready", `Couldn't hang up. ${reason(err)}`);
    }
  }

  show("ready");
  return { el, accepted: () => phase === "accepted" };
}

/** @param {unknown} err */
function reason(err) {
  if (err instanceof ApiError) return `${err.message.replace(/\.$/, "")}. Try again.`;
  if (err instanceof DOMException && err.name === "TimeoutError") return "There was no answer, so the call may still be up. Try again.";
  return "Check your connection and try again.";
}
