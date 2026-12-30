import { api, signedIn } from "./api.js";
import { callPage } from "./call-page.js";
import { CallState } from "./call-state.js";
import { phone, statusText } from "./call-text.js";
import { Connection } from "./connection.js";
import { sumText } from "./cost-section.js";
import { h, setText } from "./dom.js";
import { Player } from "./player.js";

const root = /** @type {HTMLElement} */ (document.getElementById("app"));
const callId = location.pathname.match(/^\/calls\/(\w+)$/)?.[1];
const REFRESH_MS = 15_000;

/** @param {string} [message] */
function signInPage(message = "") {
  document.title = "Sign in · phonecall";
  const problem = h("p", { className: "problem", role: "alert" }, message);
  const input = h("input", { id: "token", type: "password", autocomplete: "current-password", required: true, autocapitalize: "off", spellcheck: false });
  const button = h("button", { type: "submit", className: "primary" }, "Sign in");
  const form = h(
    "form",
    {
      on: {
        submit: async (/** @type {SubmitEvent} */ e) => {
          e.preventDefault();
          button.disabled = true;
          setText(problem, "");
          try {
            await api("POST", "/session", { token: input.value });
            // A fresh load, so the token doesn't stay in this page's memory.
            location.reload();
          } catch (err) {
            const { status, retryAfterSec } = /** @type {import("./api.js").ApiError} */ (err);
            button.disabled = false;
            input.select();
            setText(problem, status === 429 ? `Too many tries. Wait ${Math.ceil(retryAfterSec / 60)} minutes, then try again.` : status === 401 ? "That token isn't right." : "Couldn't sign in. Check your connection and try again.");
          }
        },
      },
    },
    // Password managers save the token under this name.
    h("input", { type: "text", autocomplete: "username", value: "phonecall", hidden: true, readOnly: true }),
    h("label", { htmlFor: "token" }, "Token"),
    input,
    h("p", { className: "hint" }, "It's in ~/.config/phonecall/token on the computer where you ran setup."),
    button,
    problem,
  );
  root.replaceChildren(h("main", { className: "sign-in" }, h("h1", {}, "phonecall"), h("p", {}, "Sign in to follow your calls as they happen."), form));
  input.focus();
}

async function callsPage() {
  document.title = "Calls · phonecall";
  const list = h("ul", { className: "calls" });
  const state = h("p", { className: "empty", role: "status" }, "Loading your calls.");
  const signOut = (/** @type {string} */ path) => async () => {
    await api("DELETE", path).then(
      () => location.reload(),
      () => setText(state, "Couldn't sign out. Check your connection and try again."),
    );
  };
  root.replaceChildren(
    h(
      "main",
      { className: "calls-page" },
      h("h1", {}, "Calls"),
      state,
      list,
      h("footer", {}, h("button", { type: "button", className: "secondary", on: { click: signOut("/session") } }, "Sign out"), h("button", { type: "button", className: "secondary", on: { click: signOut("/sessions") } }, "Sign out everywhere")),
    ),
  );
  let shown = "";
  async function refresh() {
    try {
      const calls = /** @type {import("./api.js").CallRow[]} */ (await api("GET", "/calls"));
      setText(state, calls.length ? "" : "No calls yet. Start one from your agent or the phonecall CLI.");
      // Keeps keyboard focus in place when nothing changed.
      if (JSON.stringify(calls) !== shown) {
        shown = JSON.stringify(calls);
        list.replaceChildren(...calls.map(callRow));
      }
    } catch (err) {
      if (/** @type {any} */ (err).status === 401) return signInPage("You were signed out.");
      setText(state, "Couldn't load your calls. Trying again.");
    }
    setTimeout(refresh, REFRESH_MS);
  }
  await refresh();
}

/** @param {import("./api.js").CallRow} call */
function callRow(call) {
  const at = new Date(call.created_at);
  const when = at.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const cost = call.cost && sumText(call.cost);
  return h(
    "li",
    { "data-status": call.status },
    h(
      "a",
      { href: `/calls/${call.id}` },
      h("span", { className: "calls-number" }, phone(call.to)),
      h("span", { className: "calls-status" }, statusText(call.status)),
      h("span", { className: "calls-brief" }, call.brief.split("\n")[0]),
      h("time", { dateTime: at.toISOString() }, when),
      cost && h("span", { className: "calls-cost" }, cost.amount, cost.mark && ` ${cost.mark}`),
    ),
  );
}

/** @param {string} id */
function watchCall(id) {
  document.title = "Call · phonecall";
  const state = new CallState();
  const player = new Player(id);
  /** @type {Connection | null} */
  let connection = null;
  root.replaceChildren();
  const signedOut = () => {
    leave();
    signInPage("You were signed out.");
  };
  /** @param {string} method @param {string} path */
  const changeRecording = async (method, path) => {
    try {
      const recording = await api(method, `/calls/${id}/${path}`);
      if (state.call) state.call.recording = recording;
      update();
    } catch (err) {
      if (/** @type {any} */ (err).status === 401) return signedOut();
      throw err;
    }
  };
  const page = callPage(root, {
    state,
    player,
    connection: () => connection?.state ?? "connecting",
    reply: async (question_id, answer) => void (await api("POST", `/calls/${id}/reply`, { question_id, answer })),
    hangup: () => api("POST", `/calls/${id}/hangup`),
    loadCosts: () =>
      api("GET", `/calls/${id}/costs`).catch((err) => {
        if (err.status === 401) signedOut();
        throw err;
      }),
    keepRecording: () => changeRecording("POST", "keep-recording"),
    deleteRecording: () => changeRecording("DELETE", "recording"),
    // An audio element doesn't say why it failed.
    playbackFailed: async () => {
      if (!(await signedIn())) signedOut();
    },
  });
  const update = () => {
    page.update();
    if (!state.call) return;
    const waiting = !state.over && [...state.questions.values()].some((q) => q.status === "pending");
    document.title = `${waiting ? "Question for you" : statusText(state.call.status)} · ${phone(state.call.to)}`;
  };
  player.onChange = update;
  const ticking = setInterval(() => page.tick(), 1000);
  const leave = () => {
    clearInterval(ticking);
    player.stop();
    // It would play on after it is gone from the page.
    root.querySelector("audio")?.pause();
  };
  connection = new Connection(id, state, {
    onChange: update,
    onSignedOut: signedOut,
    onUnknown: () => {
      leave();
      root.replaceChildren(h("main", { className: "sign-in" }, h("h1", {}, "No such call"), h("p", {}, h("a", { href: "/" }, "See all calls"))));
    },
  });
}

// The Back button can bring back a page from before a sign-out, with everything still on it.
addEventListener("pageshow", (e) => {
  if (e.persisted) location.reload();
});

if (!(await signedIn())) signInPage();
else if (callId) watchCall(callId);
else await callsPage();
