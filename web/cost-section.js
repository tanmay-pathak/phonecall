import { h, setText } from "./dom.js";

/** @typedef {import("../src/protocol").CostSum} CostSum */
/** @typedef {import("../src/protocol").CostLine} CostLine */

/** Four digits, or six for less than a tenth of a cent, so a small amount never looks like nothing. @param {number} micros */
export function money(micros) {
  if (micros === 0) return "$0.00";
  return `$${(micros / 1_000_000).toFixed(micros < 1000 ? 6 : 4)}`;
}

const BASIS = { billed: "billed", estimated: "estimated", mixed: "partly estimated" };
const MISSING = { waiting: "waiting for Twilio", unavailable: "part unknown" };

/** An amount and what kind of amount it is. @param {CostSum} sum @returns {{ amount: string, mark: string }} */
export function sumText({ micros, basis, missing }) {
  if (micros === null || basis === null) return { amount: missing === "waiting" ? "Waiting for Twilio" : missing ? "Unknown" : "Nothing used", mark: "" };
  return { amount: money(micros), mark: missing ? `${BASIS[basis]}, ${MISSING[missing]}` : BASIS[basis] };
}

/** A total for the list, in whole cents. The call's page has the exact amounts. @param {CostSum} sum */
export function roundedText(sum) {
  const { micros, basis, missing } = sum;
  if (micros === null) return sumText(sum).amount;
  const amount = micros > 0 && micros < 5000 ? "under $0.01" : `${basis === "billed" ? "" : "about "}$${(micros / 1_000_000).toFixed(2)}`;
  return missing === "waiting" ? `${amount} so far` : missing ? `${amount}, part unknown` : amount;
}

/** @param {CostLine} line */
function lineText(line) {
  if ("micros" in line) return { amount: money(line.micros), mark: BASIS[line.state] };
  return { amount: line.state === "waiting" ? "Waiting for Twilio" : "Unavailable", mark: "" };
}

/** @param {string} label @param {{ amount: string, mark: string }} text @param {string} detail */
const row = (label, { amount, mark }, detail = "") => [
  h("span", { className: "cost-label" }, label),
  h("span", { className: "cost-amount" }, amount, mark && " ", mark && h("small", {}, mark)),
  detail && h("span", { className: "cost-detail" }, detail),
];

/** What a finished call cost. @param {import("./call-controls.js").CallContext} ctx @returns {import("./call-controls.js").Part} */
export function costSection({ state, loadCosts }) {
  const problem = h("p", { className: "cost-detail", role: "status" }, "Working out the cost.");
  const body = h("div", { className: "cost-body" });
  const el = h("section", { className: "costs", "aria-label": "Cost", hidden: true }, h("h2", {}, "Cost"), body, problem);
  let asked = 0;

  function update() {
    el.hidden = state.call?.status !== "done";
    if (!el.hidden && !asked) void load();
  }

  async function load() {
    asked++;
    let again = true;
    try {
      const { total, twilio, xai, lines } = await loadCosts();
      const of = (/** @type {string} */ provider) => lines.filter((l) => l.provider === provider).map((l) => h("li", {}, ...row(l.label, lineText(l), l.detail)));
      const text = sumText(total);
      body.replaceChildren(
        h("p", { className: "cost-total" }, h("strong", {}, text.amount), text.mark && ` ${text.mark}`),
        ...[["Twilio", twilio, of("twilio")], ["xAI", xai, of("xai")]].map(([name, sum, items]) =>
          h("div", { className: "cost-group" }, h("h3", {}, ...row(/** @type {string} */ (name), sumText(/** @type {CostSum} */ (sum)))), h("ul", {}, .../** @type {HTMLElement[]} */ (items))),
        ),
      );
      again = total.missing === "waiting";
      setText(problem, "In US dollars. The phone number's monthly fee isn't included.");
    } catch (err) {
      setText(problem, "Couldn't load the cost. Trying again.");
      if (/** @type {any} */ (err).status === 401) return;
    }
    // Only reads what the Worker saved. The Worker decides when to ask Twilio.
    if (again) setTimeout(() => el.isConnected && void load(), Math.min(2000 * 2 ** (asked - 1), 60_000));
  }
  return { el, update };
}
