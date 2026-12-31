// What the caller is told about a call. The HTTP API, the MCP tool and the CLI all use this one definition.
// No Worker imports, so web/ can use the types.

import { hidden, isObject, lines, orders, read, type Span, terms, without } from "./evidence.ts";

export interface Brief {
  // Empty if nothing said it.
  who: string;
  goal: string;
  // Empty if nothing said it.
  done: string;
  facts: { label: string; detail: string }[];
  questions: string[];
  unknowns: string[];
  may_agree: string[];
  must_refuse: string[];
  private: string[];
  check_when: string[];
}

// What the calling AI may send: one text, or any of the fields.
export type SentBrief = string | Partial<Brief>;

type Field = { kind: "text" | "facts" | "list"; about: string };

const FIELDS: Record<keyof Brief, Field> = {
  who: { kind: "text", about: "The business or person being called, and what they are." },
  goal: { kind: "text", about: "Why you're calling, in plain words. The caller finds its own way to say it." },
  done: { kind: "text", about: "What a finished call looks like." },
  facts: { kind: "facts", about: "Details the caller may share, each with a label." },
  questions: { kind: "list", about: "What the other side needs to tell you. About four at most." },
  unknowns: { kind: "list", about: "Things they may well ask that you don't know." },
  may_agree: { kind: "list", about: "What the caller may commit to by itself, with bounds. Anything else, it checks with you." },
  must_refuse: { kind: "list", about: "Hard limits. The caller refuses these on the spot, without checking." },
  private: { kind: "list", about: "Things the caller may know but must never say or hint at, such as a budget ceiling or the name of the person the call is for." },
  check_when: { kind: "list", about: "Situations in which the caller stops and asks you." },
};
const NAMES = Object.keys(FIELDS) as (keyof Brief)[];

const MAX_LENGTH = 8000;
const MAX_QUESTIONS = 4;

export const GUIDANCE = [
  "One plain sentence is enough, like \"Book a table for two at Corner Kitchen on Friday at 7\". More detail is better: anything you leave out, the caller has to ask you during the call.",
  "Look up public details yourself, such as an address or opening hours.",
  "BEFORE dialing, ask the person you're calling for about anything the other side is likely to ask, such as a name, a time, allergies or a callback number.",
  "Say what the caller may agree to without asking, what it must refuse, and what it must not mention. In fields, put these in may_agree, must_refuse and private, which are never changed or loosened.",
  "Give facts, not a script: no lines to say, no tone and no opening words.",
  `Ask them about ${MAX_QUESTIONS} questions at most, and only those whose answer affects a decision.`,
  "To leave a voicemail or say at the start that the caller is an AI, set the call's own options. The brief can't do that.",
];

// What each kind of recipient usually asks for. Guidance only.
export const CHECKLISTS = {
  "Home services": ["address or area", "size and count", "current state", "history", "timing"],
  Bookings: ["name", "party size", "date and time window", "needs"],
  "Accounts and disputes": ["account or reference number", "what happened, in order", "amounts", "who was already spoken to"],
  General: ["name", "how it's spelled", "callback number"],
};

const itemSchema = {
  text: { type: "string" },
  list: { type: "array", items: { type: "string" } },
  facts: { type: "array", items: { type: "object", properties: { label: { type: "string" }, detail: { type: "string" } }, required: ["label", "detail"] } },
};

export const BRIEF_SCHEMA = {
  type: ["string", "object"],
  description: "What the call is about: one plain sentence or more, or an object with any of these fields. Leave out what you don't know. An empty list means none.",
  properties: Object.fromEntries(NAMES.map((name) => [name, { ...itemSchema[FIELDS[name].kind], description: FIELDS[name].about }])),
  additionalProperties: false,
};

export const BRIEF_GUIDE = {
  template: Object.fromEntries(NAMES.map((name) => [name, FIELDS[name].kind === "text" ? "" : null])),
  fields: Object.fromEntries(
    NAMES.map((name) => {
      const { kind, about } = FIELDS[name];
      return [name, `${about}${kind === "text" ? "" : ` A list${kind === "facts" ? ' of {"label": "…", "detail": "…"}' : " of texts"}, or [] for none.`}`];
    }),
  ),
  checklists: CHECKLISTS,
  guidance: GUIDANCE,
};

// On one line, so that no entry can look like another part of the brief.
const clean = (v: unknown) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "");
const isReal = (text: string) => /[\p{L}\p{N}]/u.test(text) && !/^(none|n\/?a|nothing|tbd|todo|unknown)\W*$/i.test(text);
// "Allergies: none" is a fact, unlike "Allergies: unknown".
const isDetail = (text: string) => isReal(text) || /^(none|nothing)\W*$/i.test(text);
const words = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

export interface ParsedBrief {
  // Built by code alone, from the words that were sent. The call goes ahead with this if the brief can't be prepared.
  brief: Brief;
  // Which fields were sent, even as an empty list.
  sent: (keyof Brief)[];
  // Where the permissions and limits stand that code took out of a plain text.
  terms: Span[];
  warnings: string[];
}

export const NO_PURPOSE = `brief: what is the call for? One plain sentence is enough, like "Book a table for two at Corner Kitchen on Friday at 7."`;

// Reports every problem at once, each as something the calling AI can answer. A missing field isn't one.
export function parseBrief(input: unknown): ParsedBrief | { problems: string[] } {
  const tooLong = `brief: it is too long (${MAX_LENGTH} characters max). What can the caller do without?`;
  if (typeof input === "string") {
    if (input.length > MAX_LENGTH) return { problems: [tooLong] };
    if (!isReal(clean(input)) || words(input).trim().split(" ").length < 2) return { problems: [NO_PURPOSE] };
    const segments = lines(input);
    const secret = hidden(segments);
    const { goal, limits, spans } = splitGoal(segments, secret);
    if (!goal) return { problems: [NO_PURPOSE] };
    const brief: Brief = { who: "", goal, done: "", facts: [], questions: [], unknowns: [], ...limits, private: secret.map((span) => read(segments, span)) };
    return { brief, sent: [], terms: spans, warnings: warnings({ ...brief, goal: clean(input) }) };
  }
  if (!isObject(input)) return { problems: [NO_PURPOSE] };
  const problems = Object.keys(input)
    .filter((name) => !Object.hasOwn(FIELDS, name))
    .map((name) => `${name}: this isn't a field of the brief. Which of ${NAMES.join(", ")} does it belong in?`);
  const brief: Brief = { who: "", goal: "", done: "", facts: [], questions: [], unknowns: [], may_agree: [], must_refuse: [], private: [], check_when: [] };
  const sent = NAMES.filter((name) => input[name] != null);
  for (const name of sent) {
    const value = input[name];
    if (name === "who" || name === "goal" || name === "done") {
      if (typeof value !== "string") problems.push(`${name}: send this as text.`);
      else if (isReal(clean(value))) brief[name] = clean(value);
    } else if (!Array.isArray(value)) problems.push(`${name}: send this as a list, or leave it out.`);
    else if (name === "facts") {
      value.forEach((v, i) => {
        const fact = { label: clean(v?.label), detail: clean(v?.detail) };
        if (isReal(fact.label) && isDetail(fact.detail)) brief.facts.push(fact);
        else if (isReal(fact.label) && (v.detail == null || typeof v.detail === "string")) brief.unknowns.push(fact.label);
        else problems.push(`facts, item ${i + 1}: what is its label, and what is the detail? Send {"label": "Size", "detail": "about 400 square feet"}.`);
      });
    } else
      value.forEach((v, i) => {
        if (typeof v !== "string") problems.push(`${name}, item ${i + 1}: send this as text.`);
        else if (isReal(clean(v))) brief[name].push(clean(v));
      });
  }
  for (const i of sharedPrivate(brief)) problems.push(`private, item ${i + 1}: this is also in a part that the caller may share. Is it private or not? Keep it in one place.`);
  if (JSON.stringify(input).length > MAX_LENGTH) problems.push(tooLong);
  brief.goal ||= brief.done || brief.questions.join(" ") || brief.facts.map((f) => `${f.label}: ${f.detail}`).join(". ");
  if (!brief.goal && !problems.length) problems.push(NO_PURPOSE);
  if (problems.length) return { problems };
  // An explicit may_agree wins, even an empty one, and then the goal keeps its words. Stricter items can always be added.
  const { goal, limits, spans } = splitGoal([brief.goal], [], sent.includes("may_agree"));
  const split = spans.length ? { goal, may_agree: [...brief.may_agree, ...limits.may_agree], must_refuse: [...brief.must_refuse, ...limits.must_refuse], check_when: [...brief.check_when, ...limits.check_when] } : { goal: purpose(brief.goal) };
  return { brief: { ...brief, ...split }, sent, terms: [], warnings: warnings(brief) };
}

// The request, apart from what the caller may agree to, has to refuse or has to ask about first.
function splitGoal(segments: string[], secret: Span[], noGrants = false) {
  const found = terms(segments).filter((term) => !(noGrants && term.field === "may_agree"));
  const goal = plainGoal(segments, [...secret, ...found.map((term) => term.span)]);
  // With nothing else to say what the call is for, they are the request.
  const kept = goal ? found : [];
  const of = (field: keyof Brief) => kept.filter((term) => term.field === field).map((term) => read(segments, term.span).replace(/^[-*•]\s+|[\s,;]+$|[\s,;]+(and|but)$/g, ""));
  return { goal: goal || plainGoal(segments, secret), spans: kept.map((term) => term.span), limits: { may_agree: of("may_agree"), must_refuse: of("must_refuse"), check_when: of("check_when") } };
}

// The text itself, apart from what it says to keep quiet and any order about what the caller is.
export function plainGoal(segments: string[], secret: Span[]): string {
  const goal = without(segments, [...secret, ...orders(segments)])
    .map((line) => clean(line.replace(/[,;]\s{3,}(?=\p{Lu})/gu, ". ")).replace(/^[\s,;.-]+|[\s,;-]+$|\s+(and|for|with|but)\s*$/g, ""))
    .filter(isReal)
    .map((line, i, all) => (i < all.length - 1 ? sentence(line) : line))
    .join(" ");
  return purpose(goal);
}

const WISH = "(?:i|we)(?:(?:['’]d| would) (?:really |just )?(?:like|love)| (?:really |just )?(?:want|need))";
const BUSY = "(?:i['’]m|i am|we['’]re|we are)";
const OPENERS: [RegExp, string][] = [
  [new RegExp(`^(?:${WISH}|${BUSY} (?:hoping|looking|trying|calling|phoning)) to (?:know|find out|learn|hear) `, "i"), "Find out "],
  [new RegExp(`^${WISH} you to (?=(?:call|phone|ring)\\b)`, "i"), ""],
  [new RegExp(`^${WISH} you to `, "i"), "Ask them to "],
  [new RegExp(`^(?:${WISH}|${BUSY} (?:hoping|looking|trying|calling|phoning)) to (?!be\\b)(?=\\p{L})`, "iu"), ""],
  [new RegExp(`^${BUSY} (?:calling|phoning) (?:about|regarding) `, "i"), "Call about "],
  [new RegExp(`^(?:${WISH}|${BUSY} (?:after|looking for|hoping for)) (?!(?:to|you|it|them|that|this)\\b)(?=[\\p{L}\\p{N}])`, "iu"), "Ask for "],
];
const capital = (text: string) => text.replace(/^\p{Ll}+(?![\p{L}\p{N}])/u, (word) => word[0].toUpperCase() + word.slice(1));

// "I'd like to book a table" is a line that the caller would read out. "Book a table" isn't.
export function withoutOpener(text: string): string {
  const plain = text.replace(/^(hi|hello|hey)( there)?[,.!]\s+/i, "");
  const [opener, instead] = OPENERS.find(([pattern]) => pattern.test(plain)) ?? [];
  return opener ? capital(plain.replace(opener, instead!)) : plain;
}
export const purpose = (text: string) => capital(withoutOpener(text));

// The private items that also stand in a part that the caller may share. It can't do both.
export function sharedPrivate(brief: Brief): number[] {
  const shared = words([brief.who, brief.goal, brief.done, ...brief.facts.map((f) => `${f.label} ${f.detail}`), ...brief.questions].join(" | "));
  return brief.private.flatMap((text, i) => (shared.includes(words(text)) ? [i] : []));
}

const SCRIPT = [/^(hi|hello|hey|good (morning|afternoon|evening))\b/i, /\b(say|ask|tell them|open with|start with|reply|respond)\b[^.?!]{0,30}["“]/i, /\b(agent|caller|them|me|you): /i, /\b(tone|sound|be) (of voice|friendly|polite|warm|casual|professional)\b/i];

function warnings(brief: Brief): string[] {
  const found: string[] = [];
  if (brief.questions.length > MAX_QUESTIONS) found.push(`questions: there are ${brief.questions.length}. Keep the ones whose answer affects a decision, about ${MAX_QUESTIONS} at most.`);
  for (const name of NAMES) {
    const texts = [brief[name]].flat().map((v) => (typeof v === "string" ? v : v.detail));
    if (texts.some((text) => SCRIPT.some((pattern) => pattern.test(text)))) found.push(`${name}: this looks like a script. Give the facts, and let the caller find its own words.`);
  }
  return found;
}

const sentence = (text: string) => (/[.?!]["')]?$/.test(text) ? text : `${text}.`);
// "The host" becomes "the host". A capital in the next word means a name, like "The Corner Kitchen".
const midSentence = (who: string) => who.replace(/^(The|An?|My|Our|Their|Some|Someone|Whoever)(?= \p{Ll})/u, (word) => word.toLowerCase());
const group = (title: string, items: string[]) => (items.length ? `${title}\n${items.map((item) => `- ${item}`).join("\n")}` : "");

// The brief as the caller reads it. What it may share comes first, and what it must keep to itself comes last.
// Jobs from before briefs had fields hold the owner's own text.
export function briefText(brief: Brief | string): string {
  if (typeof brief === "string") return brief.trim();
  return [
    [brief.who && `You're calling ${sentence(midSentence(brief.who))}`, `What it's about: ${sentence(brief.goal)}`, brief.done && `It's done when: ${sentence(brief.done)}`].filter(Boolean).join(" "),
    group("You may share, when it comes up:", brief.facts.map((f) => `${f.label}: ${f.detail}`)),
    group("Find out:", brief.questions),
    group("You don't know, so check if it comes up:", brief.unknowns),
    group("You may agree to, without saying it's your limit:", brief.may_agree) || "Don't agree to anything beyond the request itself without checking.",
    group("Turn down on the spot:", brief.must_refuse),
    group("Check first when:", brief.check_when),
    group("PRIVATE, never say or hint at:", brief.private),
  ]
    .filter(Boolean)
    .join("\n\n");
}

// What was sent, for the owner and the report writer to read. Its fields keep the order and the words they came in.
export function sentText(sent: SentBrief): string {
  if (typeof sent === "string") return sent.trim();
  return Object.entries(sent)
    .filter(([, value]) => value != null && value !== "")
    .map(([name, value]) => {
      if (!Array.isArray(value)) return `${name}: ${value}`;
      return value.length ? `${name}:\n${value.map((v) => `- ${typeof v === "string" ? v : `${v.label}: ${v.detail}`}`).join("\n")}` : `${name}: none`;
    })
    .join("\n");
}

export const briefGoal = (brief: Brief | string) => (typeof brief === "string" ? brief : brief.goal);
