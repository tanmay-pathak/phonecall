import { h } from "./dom.js";

/** @typedef {import("../src/brief").Brief} Brief */

/** @type {[Exclude<keyof Brief, "who" | "goal" | "done" | "facts" | "private" | "guidance">, string][]} */
const LISTS = [
  ["questions", "Find out"],
  ["unknowns", "Not known, so check"],
  ["may_agree", "May agree to"],
  ["must_refuse", "Must refuse"],
  ["check_when", "Check with you when"],
];

/**
 * The brief as blocks of text. A call from before briefs had fields has only its text.
 * @param {Brief | string} brief @returns {HTMLElement[]}
 */
export function briefParts(brief) {
  if (typeof brief === "string") return [h("p", { className: "brief-plain" }, brief)];
  /** @param {string} title @param {string[]} items @param {string} [className] */
  const list = (title, items, className = "") => (items.length ? [h("section", { className }, h("h3", {}, title), h("ul", {}, ...items.map((item) => h("li", {}, item))))] : []);
  /** @param {string} title @param {string} text */
  const one = (title, text) => (text ? [h("section", {}, h("h3", {}, title), h("p", {}, text))] : []);
  return [
    h("p", { className: "brief-goal" }, brief.goal),
    ...one("Calling", brief.who),
    ...one("Finished when", brief.done),
    ...list("May share", brief.facts.map((f) => `${f.label}: ${f.detail}`)),
    ...list("How to handle the call", brief.guidance ?? []),
    ...LISTS.flatMap(([name, title]) => list(title, brief[name])),
    ...list("Private, never said on the call", brief.private, "brief-private"),
  ];
}

/** What was sent, before it was prepared for the call. @param {string | null} original @returns {HTMLElement[]} */
export const originalPart = (original) => (original ? [h("section", { className: "brief-original" }, h("h3", {}, "As it was sent"), h("p", { className: "brief-plain" }, original))] : []);
