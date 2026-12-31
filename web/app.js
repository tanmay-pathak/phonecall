import { api, signedIn } from "./api.js";
import { callPage } from "./call-page.js";
import { CallState } from "./call-state.js";
import { clock, day, outcomeText, phone, statusText } from "./call-text.js";
import { Connection } from "./connection.js";
import { roundedText } from "./cost-section.js";
import { arrange, h, setText } from "./dom.js";
import { hangupButton } from "./hangup.js";
import { Player } from "./player.js";

const root = /** @type {HTMLElement} */ (document.getElementById("app"));
const callId = location.pathname.match(/^\/calls\/(\w+)$/)?.[1];
const REFRESH_MS = 15_000;
const SOON_MS = 2000;
// The Worker can take about 20 seconds when the phone network is slow.
const HANGUP_MS = 25_000;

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
  const list = h("div", { className: "days" });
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
  /** @type {Map<string, ReturnType<typeof callRow>>} */
  const rows = new Map();
  /** @type {Map<string, { el: HTMLElement, title: HTMLElement, list: HTMLElement }>} */
  const days = new Map();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let loading = false;
  let left = false;
  const signedOut = () => {
    if (left) return;
    left = true;
    clearTimeout(timer);
    signInPage("You were signed out.");
  };
  /** @param {string} id */
  const hangup = async (id) => {
    await endCall(id, signedOut);
    // A refresh that is under way picks the next time itself.
    if (!loading) refreshIn(SOON_MS);
  };
  /** @param {number} ms */
  function refreshIn(ms) {
    clearTimeout(timer);
    if (!left) timer = setTimeout(refresh, ms);
  }
  async function refresh() {
    loading = true;
    try {
      const calls = /** @type {import("./api.js").CallRow[]} */ (await api("GET", "/calls", undefined, AbortSignal.timeout(10_000)));
      setText(state, calls.length ? "" : "No calls yet. Start one from your agent or the phonecall CLI.");
      show(calls);
    } catch (err) {
      if (/** @type {any} */ (err).status === 401) signedOut();
      else setText(state, "Couldn't load your calls. Trying again.");
    }
    loading = false;
    refreshIn([...rows.values()].some((row) => row.hangingUp()) ? SOON_MS : REFRESH_MS);
  }
  // Rows stay in place, so a refresh keeps keyboard focus and what a Hang up button says.
  /** @param {import("./api.js").CallRow[]} calls */
  function show(calls) {
    for (const id of rows.keys()) if (!calls.some((call) => call.id === id)) rows.delete(id);
    const byDay = Map.groupBy(calls, (call) => new Date(call.created_at).toDateString());
    for (const [date, those] of byDay) {
      const { title, list } = days.get(date) ?? daySection(date);
      // Today turns into yesterday while the page is open.
      setText(title, day(those[0].created_at));
      arrange(list, those.map((call) => {
        const row = rows.get(call.id) ?? callRow(call, () => hangup(call.id));
        rows.set(call.id, row);
        row.update(call);
        return row.el;
      }));
    }
    for (const date of days.keys()) if (!byDay.has(date)) days.delete(date);
    arrange(list, [...byDay.keys()].map((date) => /** @type {{ el: HTMLElement }} */ (days.get(date)).el));
  }
  /** @param {string} date */
  function daySection(date) {
    const title = h("h2", {});
    const list = h("ul", { className: "calls" });
    const section = { el: h("section", {}, title, list), title, list };
    days.set(date, section);
    return section;
  }
  await refresh();
}

/** @param {string} id @param {() => void} signedOut */
async function endCall(id, signedOut) {
  try {
    await api("POST", `/calls/${id}/hangup`, undefined, AbortSignal.timeout(HANGUP_MS));
  } catch (err) {
    if (/** @type {any} */ (err).status === 401) signedOut();
    throw err;
  }
}

/** @param {import("./api.js").CallRow} first @param {() => Promise<void>} hangup */
function callRow(first, hangup) {
  const at = new Date(first.created_at);
  const link = h("a", { href: `/calls/${first.id}` });
  const button = hangupButton(hangup, phone(first.to));
  const el = h("li", {}, link, button.el);
  let shown = "";

  /** @param {import("./api.js").CallRow} call */
  function update(call) {
    if (JSON.stringify(call) === shown) return;
    shown = JSON.stringify(call);
    el.dataset.status = call.status;
    link.replaceChildren(
      h("span", { className: "calls-number" }, phone(call.to)),
      h("span", { className: "calls-status" }, call.outcome ? outcomeText(call.outcome) : statusText(call.status)),
      h("span", { className: "calls-brief" }, call.brief.split("\n")[0]),
      h("time", { dateTime: at.toISOString() }, clock(first.created_at)),
      call.cost ? h("span", { className: "calls-cost" }, roundedText(call.cost)) : "",
    );
    if (call.status !== "ended" && call.status !== "done") return;
    if (button.el.contains(document.activeElement)) link.focus();
    button.el.remove();
  }
  return { el, update, hangingUp: () => button.el.isConnected && button.accepted() };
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
    reply: (question_id, answer) => api("POST", `/calls/${id}/reply`, { question_id, answer }),
    hangup: () => endCall(id, signedOut),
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
