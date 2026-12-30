import { hangupControl, listenControl, questionCards, reportSection } from "./call-controls.js";
import { clock, duration, exchange, note, phone, statusText } from "./call-text.js";
import { h, setText } from "./dom.js";

// The other design for the call page. What is being said right now fills a stage, and earlier lines sit below, newest first.
export function callPage(root, ctx) {
  const { state, player } = ctx;
  const number = h("h1", {});
  const status = h("span", { role: "status" });
  const elapsed = h("span", { className: "elapsed" });
  const offline = h("p", { className: "offline", role: "status" });
  const brief = h("p", { className: "brief-text" });
  const speaker = h("p", { className: "speaker" });
  const caption = h("p", { className: "caption" });
  const meters = [0, 1].map(() => h("i", {}));
  const stage = h("div", { className: "stage-now", "aria-hidden": "true" }, speaker, caption, h("div", { className: "meters" }, ...meters));
  const log = h("ol", { className: "log", role: "log", "aria-label": "Transcript" });
  const empty = h("p", { className: "empty" }, "The conversation shows up here.");
  const [listen, questions, hangup, report] = [listenControl, questionCards, hangupControl, reportSection].map((part) => part(ctx));
  let shown = 0;

  root.append(
    h(
      "main",
      { className: "stage-page" },
      h("header", { className: "top" }, h("a", { href: "/", className: "back" }, "All calls"), h("p", {}, status, " ", elapsed), hangup.el),
      h("section", { className: "stage", "aria-label": "Now" }, number, offline, stage, questions.el, report.el, listen.el),
      h("section", { className: "earlier", "aria-label": "Conversation" }, h("details", {}, h("summary", {}, "The brief"), brief), empty, log),
    ),
  );
  player.onLevels = () => meters.forEach((m, i) => (m.style.transform = `scaleY(${Math.min(1, Math.sqrt(player.levels[i])).toFixed(3)})`));

  function line(e) {
    const agent = state.call.agentName;
    const at = h("time", { dateTime: new Date(e.at).toISOString() }, clock(e.at));
    const said = e.type === "said" ? [[e.data.who === "agent" ? agent : "Them", e.data.text]] : exchange(e, agent);
    if (said) return h("li", { className: `line ${e.data.who ?? "you"}` }, ...said.flatMap(([who, text]) => [h("span", { className: "who" }, who), h("p", {}, text)]), at);
    const text = note(e, agent);
    return text ? h("li", { className: "note" }, h("p", {}, text), at) : null;
  }

  function update() {
    const { call, events, lines } = state;
    if (!call) return;
    for (; shown < lines.length; shown++) {
      const el = line(lines[shown]);
      if (el) log.append(el);
    }
    setText(number, phone(call.to));
    setText(status, statusText(call.status));
    setText(brief, call.brief);
    root.dataset.status = call.status;
    root.dataset.asking = String(!state.over && [...state.questions.values()].some((q) => q.status === "pending"));
    const last = events.findLast((e) => e.type === "said");
    const partial = state.partial.trim();
    const agent = partial ? true : state.speaking ? false : last?.data.who === "agent";
    stage.dataset.who = agent ? "agent" : "them";
    stage.hidden = state.over;
    setText(speaker, last || partial || state.speaking ? (agent ? call.agentName : "Them") : "");
    setText(caption, partial || (state.speaking ? "…" : last?.data.text ?? statusText(call.status)));
    empty.hidden = log.childElementCount > 0;
    stage.dataset.listening = String(player.state === "playing");
    setText(offline, ctx.connection() === "retrying" ? "Connection lost. Reconnecting, and nothing will be missed." : "");
    for (const part of [report, questions, listen, hangup]) part.update();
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
