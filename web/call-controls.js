import { countdown, listening, outcomeText } from "./call-text.js";
import { briefParts } from "./brief-view.js";
import { h, setText } from "./dom.js";
import { hangupButton } from "./hangup.js";

// The parts of a call page that do something. The page decides where they go and how they look.

/**
 * @typedef {object} CallContext
 * @property {import("./call-state.js").CallState} state
 * @property {import("./player.js").Player} player
 * @property {() => "connecting" | "open" | "retrying" | "closed"} connection
 * @property {(id: string, answer: string) => Promise<{ delivered: boolean, note?: string }>} reply
 * @property {() => Promise<void>} hangup
 * @property {() => Promise<import("../src/protocol").CostsView>} loadCosts
 * @property {() => Promise<void>} keepRecording
 * @property {() => Promise<void>} deleteRecording
 * @property {() => Promise<void>} playbackFailed
 * @typedef {{ el: HTMLElement, update: () => void }} Part
 */

/** @param {CallContext} ctx @returns {Part} */
export function listenControl({ state, player }) {
  const title = h("strong", { className: "listen-title" });
  const detail = h("span", { className: "listen-detail" });
  const main = h("button", { type: "button", className: "listen-main", on: { click: press } });
  const stop = h("button", { type: "button", className: "listen-stop", on: { click: () => player.stop() } }, "Stop listening");
  const el = h("section", { className: "listen", "aria-label": "Live audio" }, h("p", { className: "listen-text", role: "status" }, title, " ", detail), h("div", { className: "listen-buttons" }, main, stop));

  function press() {
    if (player.state === "playing") player.mute(true);
    else if (player.state === "muted") player.mute(false);
    else void player.start();
  }

  function update() {
    const view = listening(state.audio, player.state, !!state.call && state.call.recording.state !== "off");
    el.dataset.state = view.state;
    setText(title, view.title);
    setText(detail, view.detail);
    setText(main, view.state === "live" ? "Mute sound" : view.state === "muted" ? "Unmute sound" : "Listen");
    main.hidden = !["ready", "live", "muted"].includes(view.state) && !(player.state === "failed" && state.audio === "live");
    stop.hidden = player.state === "idle" || player.state === "failed";
  }
  return { el, update };
}

/** Questions the owner can still answer. @param {CallContext} ctx @returns {Part & { tick: () => void }} */
export function questionCards({ state, reply }) {
  const el = h("div", { className: "questions" });
  // For screen readers. The cards can't be the live region, because their countdown changes every second.
  const alert = h("p", { className: "visually-hidden", role: "alert" });
  // What became of an answer that the caller didn't get at once. Its card is gone by then.
  const notice = h("p", { className: "answer-notice", role: "status" });
  el.append(alert, notice);
  /** The answer that the notice is about, while it can still be passed on. @type {string | null} */
  let noticeFor = null;
  /** @type {Map<string, { card: HTMLElement, left: HTMLElement }>} */
  const cards = new Map();

  /** @param {import("./call-state.js").Question} q */
  function card(q) {
    const id = `answer-${q.id}`;
    const left = h("p", { className: "question-left" });
    const problem = h("p", { className: "problem", role: "alert" });
    const input = h("textarea", { id, rows: 2, maxLength: 2000, required: true, enterKeyHint: "send" });
    const button = h("button", { type: "submit", className: "primary" }, "Send answer");
    const form = h(
      "form",
      {
        on: {
          submit: async (/** @type {SubmitEvent} */ e) => {
            e.preventDefault();
            const answer = input.value.trim();
            if (!answer) return input.focus();
            button.disabled = true;
            setText(problem, "");
            try {
              const { delivered, note } = await reply(q.id, answer);
              setText(button, delivered ? "Sent" : "Saved");
              const used = delivered || state.questions.get(q.id)?.used;
              setText(notice, used ? "" : note ?? "This hasn't been passed on yet.");
              noticeFor = used || state.over ? null : q.id;
            } catch (err) {
              button.disabled = false;
              setText(problem, `Not sent: ${/** @type {Error} */ (err).message}`);
            }
          },
          keydown: (/** @type {KeyboardEvent} */ e) => {
            if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
            e.preventDefault();
            form.requestSubmit();
          },
        },
      },
      h("label", { htmlFor: id }, "Your answer"),
      h("div", { className: "question-row" }, input, button),
      problem,
    );
    return { card: h("section", { className: "question", "aria-label": "Question for you" }, h("h2", {}, q.text), left, form), left };
  }

  function update() {
    // Once the call is over, the transcript and the report say what became of it.
    if (noticeFor && (state.over || state.questions.get(noticeFor)?.used)) {
      setText(notice, "");
      noticeFor = null;
    }
    const open = state.over ? [] : [...state.questions.values()].filter((q) => q.status !== "answered");
    for (const [id, { card }] of cards) {
      if (open.some((q) => q.id === id)) continue;
      card.remove();
      cards.delete(id);
    }
    for (const q of open) {
      if (cards.has(q.id)) continue;
      const made = card(q);
      cards.set(q.id, made);
      el.append(made.card);
      setText(notice, "");
      if (q.status === "pending") setText(alert, `Question for you: ${q.text}`);
    }
    if (!open.length) setText(alert, "");
    tick();
  }

  function tick() {
    for (const [id, { card, left }] of cards) {
      const q = state.questions.get(id);
      if (!q || !state.call) continue;
      const seconds = q.status === "timed_out" ? 0 : Math.ceil((q.askedAt + state.call.answerTimeoutSec * 1000 - state.now()) / 1000);
      card.dataset.status = q.status;
      setText(left, countdown(state.call.agentName, seconds));
    }
  }
  keepAboveKeyboard(el);
  return { el, update, tick };
}

/**
 * A phone keyboard covers the page without resizing it, so the styles need to know how much is still visible.
 * @param {HTMLElement} questions
 */
function keepAboveKeyboard(questions) {
  const view = visualViewport;
  if (!view) return;
  const { style, dataset } = document.documentElement;
  function fit() {
    // Zooming in also makes the visible part smaller.
    if (!view || view.scale > 1.01) return;
    style.setProperty("--keyboard", `${Math.max(0, Math.round(innerHeight - view.height - view.offsetTop))}px`);
    style.setProperty("--visible", `${Math.round(view.height)}px`);
    dataset.typing = String(view.height < 560 && questions.contains(document.activeElement));
  }
  function show() {
    fit();
    const form = dataset.typing === "true" && document.activeElement?.closest("form");
    if (!form || !view) return;
    const covered = form.getBoundingClientRect().bottom + 12 - view.offsetTop - view.height;
    if (covered > 0) scrollBy(0, covered);
  }
  view.addEventListener("resize", show);
  view.addEventListener("scroll", fit);
  questions.addEventListener("focusin", show);
  // Later, because moving things while Send answer is being tapped would make the tap miss.
  questions.addEventListener("focusout", () => setTimeout(fit, 400));
}

/** @param {CallContext} ctx @returns {Part} */
export function hangupControl({ state, hangup }) {
  const { el } = hangupButton(hangup);
  const update = () => void (el.hidden = !state.call || state.over);
  return { el, update };
}

/**
 * What the caller was asked to do. It shows as many whole lines as fit, and a dialog has all of it.
 * While a question needs the room, only a button for the dialog is left, so the owner's choice to open or close it stays as it was.
 * @param {CallContext} ctx @param {boolean} open @returns {Part}
 */
export function briefControl({ state }, open) {
  const text = h("div", { className: "brief-text" });
  const more = h("button", { type: "button", className: "brief-more", hidden: true, "aria-haspopup": "dialog", on: { click: read } }, "Read the whole brief");
  const summary = h("summary", {}, "The brief");
  const details = h("details", { className: "brief", open }, summary, text, more);
  const short = h("button", { type: "button", className: "brief-short", hidden: true, "aria-haspopup": "dialog", on: { click: read } }, "Read the brief");

  const all = h("div", { className: "brief-all", tabIndex: 0, role: "region", "aria-labelledby": "brief-title", on: { scroll: hint } });
  const below = h("p", { className: "hint brief-below" }, "Scroll down for the rest.");
  const close = h("button", { type: "button", on: { click: () => dialog.close() } }, "Close");
  const dialog = h("dialog", { className: "brief-dialog", "aria-labelledby": "brief-title" }, h("h2", { id: "brief-title" }, "The brief"), all, h("div", { className: "brief-foot" }, below, close));
  const el = h("div", { className: "brief-control" }, details, short, dialog);

  function read() {
    dialog.showModal();
    all.scrollTop = 0;
    hint();
  }
  function hint() {
    // Keeps its space, so the text doesn't move when the end is reached.
    below.style.visibility = all.scrollHeight - all.scrollTop - all.clientHeight > 2 ? "visible" : "hidden";
  }
  function fit() {
    more.hidden = text.scrollHeight - text.clientHeight < 2;
    // A heading with nothing below it would read as an empty list. Hiding keeps the size, so this can't set off its own observer.
    const lastLine = text.getBoundingClientRect().bottom - parseFloat(getComputedStyle(text).lineHeight) + 1;
    for (const heading of text.querySelectorAll("h3")) {
      const section = /** @type {HTMLElement} */ (heading.parentElement);
      const first = /** @type {Element} */ (heading.nextElementSibling);
      section.style.visibility = first.getBoundingClientRect().top > lastLine ? "hidden" : "";
    }
  }
  new ResizeObserver(fit).observe(text);
  new ResizeObserver(hint).observe(all);

  function update() {
    // It never changes during a call.
    if (state.call && !text.childNodes.length) {
      text.append(...briefParts(state.call.brief));
      all.append(...briefParts(state.call.brief));
    }
    const asking = !state.over && [...state.questions.values()].some((q) => q.status !== "answered");
    if (asking !== details.hidden) {
      // A new question matters more than the brief, which would cover it. Closing puts the focus back on the button.
      if (asking && dialog.open) dialog.close();
      const focused = el.contains(document.activeElement) && !dialog.open;
      details.hidden = asking;
      short.hidden = !asking;
      el.dataset.short = String(asking);
      if (focused) (asking ? short : summary).focus();
    }
    fit();
  }
  return { el, update };
}

/** @param {CallContext} ctx @returns {Part} */
export function reportSection({ state }) {
  const el = h("section", { className: "report", "aria-label": "Report", hidden: true });
  let shown = false;

  function update() {
    const report = state.call?.report;
    if (shown || !report) return;
    shown = true;
    el.hidden = false;
    const list = (/** @type {string} */ title, /** @type {unknown} */ items) =>
      Array.isArray(items) && items.length ? h("div", {}, h("h3", {}, title), h("ul", {}, ...items.map((i) => h("li", {}, plain(i))))) : null;
    const details = Object.entries(report.details ?? {});
    el.append(
      ...[
        h("h2", {}, outcomeText(report.outcome)),
        h("p", { className: "report-summary" }, plain(report.summary)),
        typeof report.message_left === "boolean" ? h("p", {}, report.message_left ? "A message was left." : "No message was left.") : null,
        details.length ? h("dl", {}, ...details.flatMap(([k, v]) => [h("dt", {}, k.replaceAll("_", " ")), h("dd", {}, plain(v))])) : null,
        list("Agreed on your behalf", report.commitments),
        list("Left for you to do", report.follow_ups),
        list("Not passed on, because the answer came too late", report.not_passed_on),
        Array.isArray(report.unsupported_facts) && report.unsupported_facts.length
          ? h("div", { className: "report-check" }, h("h3", {}, "Check this"), h("p", {}, "The caller may have said these without being told. This is a model's judgment, so check the transcript."), h("ul", {}, ...report.unsupported_facts.map((i) => h("li", {}, plain(i)))))
          : report.unsupported_facts === null
            ? h("p", { className: "report-check" }, "Check the transcript. The report couldn't check whether the caller made anything up.")
            : null,
      ].filter((n) => n !== null),
    );
  }
  return { el, update };
}

// The report is written by a model, so a field can have any shape.
const plain = (/** @type {unknown} */ v) => (typeof v === "string" ? v : JSON.stringify(v) ?? "");

/**
 * The transcript, which only ever grows at the end.
 * @param {CallContext} ctx
 * @param {(e: import("../src/protocol").JobEvent, before: import("../src/protocol").JobEvent | undefined) => HTMLElement | null} row
 * @returns {Part}
 */
export function transcript({ state }, row) {
  const log = h("ol", { className: "log", role: "log", "aria-label": "Transcript" });
  // Hidden from screen readers, which would read every change. They get the finished line from the log.
  const speaker = h("span", { className: "who" });
  const words = h("p", {});
  const now = h("div", { className: "now", "aria-hidden": "true" }, speaker, words);
  const empty = h("p", { className: "empty" });
  const jump = h("button", { type: "button", className: "jump", hidden: true, on: { click: () => toEnd() } }, "Jump to latest");
  const el = h("section", { className: "transcript", "aria-label": "Conversation" }, empty, log, now, jump);
  let shown = 0;
  let following = true;

  const page = () => /** @type {HTMLElement} */ (document.scrollingElement);
  const atEnd = () => page().scrollHeight - page().scrollTop - innerHeight < 80;
  function toEnd() {
    following = true;
    jump.hidden = true;
    page().scrollTop = page().scrollHeight;
  }
  // Only scrolling up stops the page from following. The browser also moves the page when something on it changes size.
  let top = 0;
  let height = 0;
  addEventListener(
    "scroll",
    () => {
      following = atEnd() || (following && (page().scrollTop >= top || page().scrollHeight !== height));
      top = page().scrollTop;
      height = page().scrollHeight;
      if (following) jump.hidden = true;
    },
    { passive: true },
  );
  // A question or a phone keyboard takes room from the transcript, so the newest line has to move up.
  new ResizeObserver(() => {
    if (following && state.call && !state.over) toEnd();
  }).observe(document.body);

  function update() {
    const { call, lines } = state;
    if (!call) return;
    let added = false;
    for (; shown < lines.length; shown++) {
      const el = row(lines[shown], lines[shown - 1]);
      if (el) log.append(el);
      added ||= !!el;
    }
    const partial = state.partial.trim();
    setText(speaker, partial ? call.agentName : "Them");
    setText(words, partial || (state.speaking ? "Speaking" : ""));
    now.hidden = !partial && !state.speaking;
    empty.hidden = log.childElementCount > 0;
    setText(empty, state.over ? "Nothing was said on this call." : "The conversation shows up here.");
    // A finished call is read from the top, where the report is.
    if (state.over) jump.hidden = true;
    else if (added && !following) jump.hidden = false;
  }
  return { el, update };
}
