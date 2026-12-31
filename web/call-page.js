import { briefControl, hangupControl, listenControl, questionCards, reportSection, transcript } from "./call-controls.js";
import { clock, duration, exchange, note, phone, statusText } from "./call-text.js";
import { costSection } from "./cost-section.js";
import { h, setText } from "./dom.js";
import { recordingControl, recordingNow } from "./recording-control.js";

// The call page. The transcript reads like a script, and the controls stay within reach of a thumb.
/** @param {HTMLElement} root @param {import("./call-controls.js").CallContext} ctx */
export function callPage(root, ctx) {
  const { state, player } = ctx;
  const number = h("h1", {});
  const status = h("span", { role: "status" });
  const elapsed = h("span", { className: "elapsed" });
  const offline = h("p", { className: "offline", role: "status" });
  const bars = [0, 1].map(() => h("i", {}));
  const names = [h("span", {}, "Them"), h("span", {})];
  const levels = h("div", { className: "levels", "aria-hidden": "true" }, ...bars.map((bar, i) => h("div", {}, names[i], h("b", {}, bar))));

  const brief = briefControl(ctx, matchMedia("(min-width: 900px)").matches);
  const listen = listenControl(ctx);
  const questions = questionCards(ctx);
  const hangup = hangupControl(ctx);
  const report = reportSection(ctx);
  const costs = costSection(ctx);
  const recording = recordingControl(ctx);
  const live = recordingNow(ctx);
  const unrecorded = h("p", { className: "hint unrecorded", hidden: true }, "This call wasn't recorded, so there's nothing to play back.");
  // The time shows only where the minute changes.
  let lastTime = "";
  const script = transcript(ctx, (e, before) => {
    const row = scriptRow(e, before, clock(e.at) === lastTime ? null : h("time", { dateTime: new Date(e.at).toISOString() }, clock(e.at)));
    if (row) lastTime = clock(e.at);
    return row;
  });
  /** @param {import("../src/protocol").JobEvent} e @param {import("../src/protocol").JobEvent | undefined} before @param {HTMLElement | null} at */
  function scriptRow(e, before, at) {
    const agent = state.call?.agentName ?? "";
    if (e.type === "said") {
      const mine = e.data.who === "agent";
      const same = before?.type === "said" && before.data.who === e.data.who;
      return h("li", { className: `line ${mine ? "agent" : "them"}${same ? " same" : ""}` }, h("span", { className: "who" }, mine ? agent : "Them"), h("p", {}, e.data.text), at);
    }
    const asked = exchange(e, agent);
    if (asked) return h("li", { className: "asked" }, ...asked.flatMap(([who, text]) => [h("span", { className: "who" }, who), h("p", {}, text)]), at);
    const text = note(e, agent);
    return text ? h("li", { className: `note ${e.type}` }, h("p", {}, text), at) : null;
  }

  const sound = h("div", { className: "dock-row" }, listen.el, levels);
  const dock = h("div", { className: "dock" }, questions.el, live.el, sound);
  // The brief and the button to the latest line have to stay clear of it, and a question makes it taller.
  new ResizeObserver(() => root.style.setProperty("--dock", `${dock.offsetHeight}px`)).observe(dock);

  root.append(
    h(
      "main",
      { className: "call" },
      h(
        "header",
        { className: "call-head" },
        h("a", { href: "/", className: "back" }, "All calls"),
        number,
        h("p", { className: "call-status" }, status, " ", elapsed),
        offline,
        brief.el,
        hangup.el,
      ),
      h("div", { className: "call-body" }, report.el, costs.el, recording.el, unrecorded, script.el),
      dock,
    ),
  );
  player.onLevels = () => bars.forEach((bar, i) => (bar.style.transform = `scaleX(${Math.min(1, Math.sqrt(player.levels[i])).toFixed(3)})`));

  function update() {
    const { call } = state;
    if (!call) return;
    setText(number, phone(call.to));
    setText(status, statusText(call.status));
    setText(names[1], call.agentName);
    root.dataset.status = call.status;
    sound.hidden = state.over;
    unrecorded.hidden = !state.over || call.recording.state !== "off";
    levels.hidden = player.state !== "playing" && player.state !== "muted";
    setText(offline, ctx.connection() === "retrying" ? "Connection lost. Reconnecting, and nothing will be missed." : "");
    for (const part of [brief, report, costs, recording, script, questions, live, listen, hangup]) part.update();
    tick();
  }

  function tick() {
    const { call } = state;
    if (!call) return;
    setText(elapsed, call.answeredAt ? duration((call.endedAt ?? state.now()) - call.answeredAt) : "");
    questions.tick();
  }
  return { update, tick };
}
