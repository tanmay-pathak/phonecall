import { hangupControl, listenControl, questionCards, reportSection, transcript } from "./call-controls.js";
import { clock, duration, note, phone, statusText } from "./call-text.js";
import { h, setText } from "./dom.js";

// The call page. The transcript reads like a script, and the controls stay within reach of a thumb.
/** @param {HTMLElement} root @param {import("./call-controls.js").CallContext} ctx */
export function callPage(root, ctx) {
  const { state, player } = ctx;
  const number = h("h1", {});
  const status = h("span", { role: "status" });
  const elapsed = h("span", { className: "elapsed" });
  const offline = h("p", { className: "offline", role: "status" });
  const brief = h("p", { className: "brief-text" });
  const bars = [0, 1].map(() => h("i", {}));
  const names = [h("span", {}, "Them"), h("span", {})];
  const levels = h("div", { className: "levels", "aria-hidden": "true" }, ...bars.map((bar, i) => h("div", {}, names[i], h("b", {}, bar))));

  const listen = listenControl(ctx);
  const questions = questionCards(ctx);
  const hangup = hangupControl(ctx);
  const report = reportSection(ctx);
  const script = transcript(ctx, (e, before) => {
    const agent = state.call?.agentName ?? "";
    const at = h("time", { dateTime: new Date(e.at).toISOString() }, clock(e.at));
    if (e.type === "said") {
      const mine = e.data.who === "agent";
      const same = before?.type === "said" && before.data.who === e.data.who;
      return h("li", { className: `line ${mine ? "agent" : "them"}${same ? " same" : ""}` }, h("span", { className: "who" }, mine ? agent : "Them"), h("p", {}, e.data.text), at);
    }
    if (e.type === "input_request") return h("li", { className: "asked" }, h("span", { className: "who" }, `${agent} asked you`), h("p", {}, e.data.question ?? ""), at);
    if (e.type === "answer") return h("li", { className: "asked" }, h("span", { className: "who" }, "You answered"), h("p", {}, e.data.answer), at);
    const text = note(e, agent);
    return text ? h("li", { className: `note ${e.type}` }, h("p", {}, text), at) : null;
  });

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
        h("details", { className: "brief" }, h("summary", {}, "The brief"), brief),
      ),
      h("div", { className: "call-body" }, report.el, script.el),
      h("div", { className: "dock" }, questions.el, h("div", { className: "dock-row" }, listen.el, levels, hangup.el)),
    ),
  );
  if (matchMedia("(min-width: 900px)").matches) /** @type {HTMLDetailsElement} */ (root.querySelector("details")).open = true;
  player.onLevels = () => bars.forEach((bar, i) => (bar.style.transform = `scaleX(${Math.min(1, Math.sqrt(player.levels[i])).toFixed(3)})`));

  function update() {
    const { call } = state;
    if (!call) return;
    setText(number, phone(call.to));
    setText(status, statusText(call.status));
    setText(brief, call.brief);
    setText(names[1], call.agentName);
    root.dataset.status = call.status;
    levels.hidden = player.state !== "playing" && player.state !== "muted";
    setText(offline, ctx.connection() === "retrying" ? "Connection lost. Reconnecting, and nothing will be missed." : "");
    for (const part of [report, script, questions, listen, hangup]) part.update();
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
