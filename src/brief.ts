// What the caller is told about a call. The HTTP API, the MCP tool and the CLI all use this one definition.
// No Worker imports, so web/ can use the types.

import { allowsPrice, ASK_ME, CONDITION, content, DOUBT, find, isGuidance, isObject, isRequest, isStandIn, keepsQuiet, merged, NOT, oneLine, orders, quiet, read, REFUSALS, REQUEST, sentences, type Span, spending, supported, terms, valuesOf, without, withoutStandIns, withoutVoicemailOrders } from "./evidence.ts";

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
  // How to run the call, which code finds in a text. It can't be sent as a field.
  guidance?: string[];
}
type SentField = Exclude<keyof Brief, "guidance">;

// What the calling AI may send: one text, or any of the fields.
export type SentBrief = string | Partial<Pick<Brief, SentField>>;

type Field = { kind: "text" | "facts" | "list"; about: string };

const FIELDS: Record<SentField, Field> = {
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
const NAMES = Object.keys(FIELDS) as SentField[];

const MAX_LENGTH = 8000;
const MAX_QUESTIONS = 4;
// A goal longer than this keeps one sentence, and the rest become facts.
export const MAX_GOAL = 160;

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
  sent: SentField[];
  // Whether a text had headings or lists that code could sort by.
  headed: boolean;
  warnings: string[];
}

export const NO_PURPOSE = `brief: what is the call for? One plain sentence is enough, like "Book a table for two at Corner Kitchen on Friday at 7."`;

type Heading = keyof Brief | "limits";
// An item is one line, one bullet or one line's worth of a paragraph. Without a field it stands under no heading.
type Item = { field?: Heading; label?: string; text: string; bullet: boolean };

const QUIETLY = "(?:share|mention|say|tell(?: them)?|reveal|disclose|discuss|give(?: out)?|bring up)";
const HEADINGS: [Heading, string][] = [
  ["goal", "goal|purpose|task|objective|request|reason for (?:the |this )?call"],
  ["who", "who(?: (?:to call|you're calling|i'm calling|we're calling))?|calling"],
  ["done", "(?:it's )?done(?: when| if)?|success(?: means| looks like| criteria| is)?|finished when"],
  ["facts", "(?:key )?facts(?: you (?:may|can) share)?|details(?: you (?:may|can) share)?|background(?: info(?:rmation)?)?|context|info(?:rmation)?|(?:what )?you (?:may|can) share|notes"],
  ["questions", "(?:things to |what to |to |then |also )?find out(?: briefly)?|questions?(?: to ask| for them)?|(?:things to |what to |then |also )?ask(?: them)?(?: briefly| quickly)?"],
  ["limits", "(?:hard )?limits?|constraints?|restrictions?|boundaries|rules"],
  ["private", `(?:please )?(?:don'?t|do not|never) ${QUIETLY}(?: (?:this|these|any of (?:this|these)|the following))?|(?:private|sensitive|confidential)(?: info(?:rmation)?| details)?|privacy|secrets?|keep (?:this |these )?(?:private|quiet|secret)|(?:what |things )?not to (?:share|mention|say)`],
  ["may_agree", "(?:you )?(?:may|can) (?:agree|accept)(?: to)?|(?:ok|okay) to (?:agree|accept)(?: to)?"],
  ["must_refuse", "(?:you )?must (?:refuse|decline)|refuse|decline|turn down|say no to|(?:don'?t|do not|never) (?:agree|accept|commit)(?: to)?"],
  ["check_when", "check (?:first|when|with me|with us)(?: first)?(?: when| if| before)?|ask (?:me|us|first)(?: first)?(?: when| if| before)?"],
  ["unknowns", "unknowns?|not known|(?:what |things )?(?:i |we )?don'?t know"],
];
const HEADING = `(?:${HEADINGS.map(([, words]) => `(${words})`).join("|")})(?: (?:if|when) (?:asked|needed|they ask|it comes up))?(?: \\([^)]*\\))?`;
// On its own line, or followed by a colon and text. Only "Done when" does without a colon.
const AT_START = new RegExp(`^${HEADING}\\s*(?::\\s*|\\s-\\s+|$)`, "i");
const INLINE = new RegExp(`(?<=[.!?;]["')]?\\s+)(?=${HEADING.replace(/\((?=[^?\\])/g, "(?:")}\\s*:\\s|Done when\\s)`, "gi");
const BULLET = /^(?:[-*•+]|\d{1,2}[.)])\s+/;
const UNFINISHED = /(?:,|\b(?:and|or|nor|the|an?|of|to|is|are|his|her|my|our|their|for|with|not|no|any|at|on|in|from))$/i;
const LABELLED = /^((?!https?\b)[\p{L}\p{N}][^:.?!,;]{0,38}):\s+(\S.*)$/su;

// "GET THESE TWO PRICES, each with tax:" introduces what to find out.
const ASK_LEAD = /^(?:please |then |also )*(?:(?:ask|find out|check|confirm)\b(?!.* to\b)|get\b.*\b(?:prices?|costs?|quotes?|estimates?|rates?|answers?|dates?|times?|hours|names?)\b).*:$/i;
// "THE GARAGE" is a heading. "NO DEPOSIT" and "BOOK A TABLE" say something themselves.
const inCapitals = (line: string) =>
  !/\p{Ll}/u.test(line) && /\p{Lu}{2}/u.test(line) && line.length <= 80 && !/[.!?]$|\d{3}/.test(line) && !isRequest(line) && !NOT.test(line) && !keepsQuiet(line) && !REFUSALS.some((p) => p.test(line));
const calm = (text: string) => capital(text.replace(/\p{Lu}[\p{Lu}']*(?:[ ,]+\p{Lu}[\p{Lu}']*)+(?![\p{L}'])/gu, (run) => (/\p{Lu}{2}/u.test(run) ? run.toLowerCase() : run)).replace(/:$/, ""));

function headingOf(text: string): { field: Heading; rest: string } | undefined {
  const m = AT_START.exec(text) ?? /^done when\s+/i.exec(text);
  if (!m) return;
  const at = m.length > 1 ? m.slice(1).findIndex((group) => group !== undefined) : HEADINGS.findIndex(([field]) => field === "done");
  return { field: HEADINGS[at][0], rest: text.slice(m[0].length) };
}

// Sorts the lines of a text by the headings they stand under. A line that goes on in the next one is joined to it.
function itemsOf(input: string): Item[] {
  const found: Item[] = [];
  let field: Heading | undefined;
  let label: string | undefined;
  let apart = true;
  // Right after a heading that stands alone, so there is no item yet to go on with.
  let fresh = false;
  // An unknown heading in capitals, until something stands under it.
  let empty = "";
  // Capitals mean nothing in a text that is all capitals.
  const mixed = /\p{Ll}/u.test(input);
  const all = input.split("\n");
  const keepEmpty = () => {
    if (empty) found.push({ field: "facts", text: empty, bullet: false });
    empty = "";
  };
  for (const [at, raw] of all.entries()) {
    const marked = /^\s*#+\s|^\s*(?:\*\*|__)[^*_]+(?:\*\*|__)\s*:?\s*$/.test(raw);
    const line = oneLine(raw.replace(/^\s*#+\s+/, "").replace(/\*\*|__/g, ""));
    const bullet = BULLET.test(line);
    const own = line.replace(BULLET, "");
    if (!own) {
      apart = true;
      continue;
    }
    const last = found.at(-1);
    const shouted = mixed && !bullet && inCapitals(own);
    if (last && !apart && !fresh && field !== "private" && !bullet && !marked && !shouted && !headingOf(own) && ((/^\p{Ll}/u.test(own) && !/[.?!:]$/.test(last.text)) || UNFINISHED.test(last.text))) {
      last.text += ` ${own}`;
      continue;
    }
    for (const [i, part] of own.split(INLINE).entries()) {
      const heading = headingOf(part);
      const text = heading ? heading.rest : part;
      const listFollows = () => BULLET.test(oneLine(all.slice(at + 1).find((l) => l.trim()) ?? ""));
      if (heading) {
        keepEmpty();
        [field, label] = [heading.field, undefined];
      } else if (i === 0 && !bullet && ASK_LEAD.test(part) && !keepsQuiet(part) && (field !== "private" || apart)) {
        keepEmpty();
        [field, label] = ["questions", /\b(?:prices?|costs?|quotes?|estimates?|rates?)\b/i.test(part) ? "Price" : undefined];
        if (content(part).length > 1) found.push({ field: "guidance", text: calm(part), bullet: false });
        continue;
      }
      // Under "DO NOT SHARE" it may only name more secrets, so there it stays private.
      else if (i === 0 && shouted && field !== "private") {
        keepEmpty();
        [field, label] = ["facts", calm(part)];
        empty = label!;
        continue;
      }
      else if (part.endsWith(":") && i === 0 && keepsQuiet(part)) [field, label] = ["private", undefined];
      else if (part.endsWith(":") && i === 0 && REFUSALS.some((p) => p.test(part))) [field, label] = ["must_refuse", undefined];
      // A heading that isn't in the table names its facts. It doesn't end a private part unless it's marked as a heading.
      else if (i === 0 && !bullet && (marked || (field !== "private" && (/^[^.?!,;:]{2,38}:$/.test(part) || (part.endsWith(":") && listFollows()))))) {
        keepEmpty();
        [field, label] = ["facts", calm(part)];
        continue;
      } else if (apart && !bullet && i === 0 && field && !["private", "questions", "goal"].includes(field) && isRequest(part)) [field, label] = [undefined, undefined];
      // After a list of questions, a new paragraph is about something else.
      else if (apart && !bullet && i === 0 && field === "questions" && last?.bullet && last.field === "questions" && !/\?$/.test(part)) [field, label] = [undefined, undefined];
      if (isReal(text)) empty = "";
      if (isReal(text) && text !== "" && !(part.endsWith(":") && !heading && field && (keepsQuiet(part) || REFUSALS.some((p) => p.test(part))))) found.push({ field, label, text: text.trim(), bullet });
    }
    apart = false;
    fresh = found.at(-1) === last;
  }
  keepEmpty();
  return found.map((item) => ({ ...item, text: withoutVoicemailOrders(item.text) })).filter((item) => isReal(item.text));
}

const DAY = "(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|Today|Tonight|Tomorrow";
const NAME = String.raw`(?:the )?(?!(?:${DAY})\b)(?:(?:Dr|Mr|Mrs|Ms|St)\. )?\p{Lu}[\p{L}\d'&-]*(?: (?:(?:&|of|in|the) )?(?!(?:${DAY})\b)\p{Lu}[\p{L}\d'&-]*)*`;
const WHAT = String.raw`(?: \([^)]{2,60}\))?(?:, an? [^,.;]{2,50}(?=,|\.|$| and | to ))?`;
const CALL_THEM = new RegExp(String.raw`^(?:[Pp]lease )?(?:[Cc]all|[Pp]hone|[Rr]ing|[Yy]ou(?:'re| are) (?:calling|phoning)) (${NAME}${WHAT})(?=$|[,.;:]| (?:for|on|to|and|about|at|if|when|before|after|today|tomorrow|regarding|because)\b)`, "u");
const YOU_CALL = new RegExp(String.raw`^[Yy]ou(?:'re| are) (?:calling|phoning) ((?:${NAME}|(?:an?|the|my|our) [\p{L}' -]{2,50}?)${WHAT})(?:,? (?:for|on behalf of) (${NAME}(?:, an? [^,.;]{2,50}(?=,| to ))?))?,? to (?=\p{Ll})`, "u");

// "You are calling Oak Lane Walls for Robin to get a price" says who is called, who it's for and what for, each in its own item.
function introduced(items: Item[]): Item[] {
  if (items.some((item) => item.field === "who")) return items;
  for (const [i, item] of items.entries()) {
    if (item.field && item.field !== "goal") continue;
    for (const span of sentences([item.text])) {
      const own = read([item.text], span);
      const you = YOU_CALL.exec(own);
      const who = you?.[1] ?? CALL_THEM.exec(own)?.[1];
      if (!who) continue;
      const called: Item = { field: "who", text: who, bullet: false };
      if (!you) {
        const text = item.text.slice(0, span.start) + item.text.slice(span.start).replace(/^you(?:'re| are) (?:calling|phoning)\b/i, "Call");
        return items.toSpliced(i, 1, called, { ...item, text });
      }
      const others = rest(item.text, [{ ...span, segment: 0 }]);
      return items.toSpliced(
        i,
        1,
        called,
        { field: "goal", text: capital(own.slice(you[0].length)), bullet: false },
        ...(you[2] ? [{ field: "facts" as const, label: "Calling for", text: you[2], bullet: false }] : []),
        ...(others ? [{ ...item, text: others }] : []),
      );
    }
  }
  return items;
}

// "Weekdays only" limits what is asked for. As something to refuse, it would mean the opposite.
const NEGATED = /\b(?:no|not|never|none|nothing|nobody|neither|without|\p{L}+n't)\b/iu;
const GAP = "\u0000";
// What is left of a text once `spans` are taken out, without loose words or marks around the gaps.
function rest(text: string, spans: Span[]): string {
  let left = merged([text], spans).reduceRight((t, s) => t.slice(0, s.start) + GAP + t.slice(s.end), text);
  left = left
    .replace(/(?:[\s,;:-]|\b(?:and|but|or|so|because|since|also|please)(?=(?:\s+(?:and|but|so|also|please))*\s*\0))*\s*\0\s*(?=[.!?]|$)/giu, GAP)
    .replace(/(^|[.!?])\s*\0[\s,;.!?-]*(?:(?:and|but|so|also)\s+)?(\p{L}?)/giu, (_, mark, first) => `${mark && `${mark} `}${first.toUpperCase()}`)
    .replace(/[\s,;-]*\0\s*(?=\p{Lu})/gu, ". ")
    .replace(/[\s,;-]*\0[\s,;-]*(but\b)/gi, ", $1")
    .replace(/\s*\0\s*/g, " ")
    .replace(/\s+([.,;!?])/g, "$1");
  left = left.trim().replace(/^[\s,;.-]+|[\s,;-]+$/g, "");
  return isReal(left) ? left : "";
}

// Whole sentences, each with a condition that follows it.
function wholes(text: string): string[] {
  const found: string[] = [];
  for (const span of sentences([text])) {
    const own = read([text], span);
    if (found.length && CONDITION.test(own)) found[found.length - 1] += ` ${own}`;
    else if (isReal(own)) found.push(own);
  }
  return found;
}

const asFact = (text: string, label = "Detail"): Brief["facts"][number] => {
  const [, own, detail] = LABELLED.exec(text) ?? [];
  return own && isDetail(detail) && own.split(" ").length <= 5 ? { label: own, detail } : { label, detail: withoutOpener(text) };
};
const ASKS = /^(?:please )?(?:(?:ask|find out|check|confirm|see)(?: (?:them|with them))? (?:if|whether|what|when|where|how|who|which|about)\b)|\?$/i;

// One sentence that says what the call is for. A short text stays as it is.
export function shortGoal(text: string): { goal: string; more: string[] } {
  const whole = purpose(text).replace(/:$/, "");
  if (whole.length <= MAX_GOAL) return { goal: whole, more: [] };
  const all = wholes(text);
  // A line that ends in a colon only introduces the next one.
  const at = Math.max(0, [(s: string) => !s.endsWith(":") && (isRequest(s) || withoutOpener(s) !== s), (s: string) => /\?$/.test(s), (s: string) => !s.endsWith(":")].map((says) => all.findIndex(says)).find((i) => i >= 0) ?? 0);
  return { goal: purpose(all[at]), more: all.filter((_, i) => i !== at) };
}

export const sameWords = (a: string, b: string) => words(a) === words(b);
const addTo = (list: string[], text: string) => {
  if (text && !list.some((other) => sameWords(other, text))) list.push(text);
};
export function addFact(facts: Brief["facts"], fact: Brief["facts"][number]) {
  if (!facts.some((f) => sameWords(f.detail, fact.detail))) facts.push(fact);
}

// Takes out words like "for a customer", which stand in for a name that nobody gave.
function named(text: string): string {
  const plain = withoutStandIns(text);
  if (plain === oneLineEach(text)) return text;
  return plain
    .split("\n")
    .map((line) =>
      line
        .replace(/\b(?:say|tell (?:them|him|her))(?: that)?:?\s*["']\s*[.,]?\s*["']/gi, "")
        .replace(/\s+([.,;!?])/g, "$1")
        .replace(/[,;]+(?=[.!?]|$)/g, "")
        .replace(/([.!?])[\s.,;]+(?=\s|$)/g, "$1")
        .split(/(?<=[.!?])\s+/)
        .filter((s) => !s.trim() || content(s).length || /\d/.test(s))
        .join(" ")
        .replace(/^[\s,;.]+(?=\S)/, ""),
    )
    .join("\n");
}
const oneLineEach = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐-―]/g, "-");
const NO_STAND_IN = `brief: words like "a customer" or "my client" aren't a name, so the caller won't say who the call is for. Give the real name in "for", or leave it out.`;

type Options = { noGrants?: boolean; given?: string; secrets?: unknown[]; quietly?: string[] };
const none = (): Brief => ({ who: "", goal: "", done: "", facts: [], questions: [], unknowns: [], may_agree: [], must_refuse: [], private: [], check_when: [] });

// What the text model calls private, widened so that no sentence loses a part that its "not" is about.
function alsoSecret(segments: string[], quotes: unknown[]): Span[] {
  return quotes.flatMap((quote) => find(segments, quote)).flatMap((span) => {
    const around = sentences(segments).find((s) => s.segment === span.segment && s.start <= span.start && s.end > span.start)!;
    const text = read(segments, around);
    if (!isRequest(text)) return [{ ...around, end: Math.max(around.end, span.end) }];
    return NOT.test(text) ? [] : [span];
  });
}

// Sorts a text into the fields by code alone. What it says to keep quiet is taken out first, whatever it stands under.
function readText(input: string, { noGrants = false, given = "", secrets = [], quietly = [] }: Options = {}): Brief {
  const brief = none();
  let items = introduced(itemsOf(input));
  // "Don't say who it's for" covers the name that the first sentence gave.
  const hides = [...quietly, ...items.flatMap((item) => (item.field === "private" || keepsQuiet(item.text) ? [item.text] : []))].some((text) => /\bnames?\b|\bwho (?:it|this|the call)(?:'s| is) for\b/i.test(text));
  if (hides) items = items.map((item) => (item.label === "Calling for" ? { ...item, field: "private", text: `Calling for: ${item.text}` } : item));
  for (const item of items) if (item.field === "private") addTo(brief.private, item.text);
  const shared = items.filter((item) => item.field !== "private");
  const texts = shared.map((item) => item.text);
  const limits = spending(texts).filter((span) => shared[span.segment].field !== "may_agree" && !(given && supported(read(texts, span), given)));
  const kept = quiet(texts);
  const quietTexts = [...quietly, ...brief.private, ...kept.map((span) => read(texts, span))];
  if (!noGrants) for (const span of limits) if (!["must_refuse", "check_when"].includes(shared[span.segment].field ?? "") && allowsPrice(texts, span, quietTexts)) addTo(brief.may_agree, read(texts, span).replace(/^[\s,;]+|[\s,;]+$/g, ""));
  const secret = merged(texts, [...kept, ...limits, ...alsoSecret(texts, secrets)]);
  const said = secret.map((span) => read(texts, span).replace(/^[\s,;]+|[\s,;]+$/g, "").replace(/^(?:for|and|with|at) /i, ""));
  const values = valuesOf(without(texts, secret), [...quietly, ...brief.private, ...said]);
  for (const text of [...said, ...values.map((v) => v.text)]) addTo(brief.private, text);
  // One sentence can hold both: "Do not book, pay or share personal details".
  for (const text of said) if (keepsQuiet(text) && REFUSALS.some((p) => p.test(text)) && !/\d/.test(text)) addTo(brief.must_refuse, text);
  const cuts = [...secret, ...values.map((v) => v.span)];
  const left = shared.flatMap((item, segment) => {
    const text = rest(item.text, [...cuts, ...orders(texts)].filter((s) => s.segment === segment).map((s) => ({ ...s, segment: 0 })));
    // Under a heading, ";" ends an item.
    const parts = item.field && item.field !== "who" && item.field !== "done" ? text.split(/;\s+/) : [text];
    return parts.filter(isReal).map((text) => ({ ...item, text }));
  });

  const purposes: string[] = [];
  const plain: string[] = [];
  const guidance: string[] = [];
  const open = left.map((item) => item.text);
  const sorted = terms(open).filter((term) => !(noGrants && term.field === "may_agree"));
  const bodyHasMore = left.some((item, segment) => rest(item.text, sorted.filter((t) => t.span.segment === segment).map((t) => ({ ...t.span, segment: 0 }))));
  for (const [segment, { field, label, text, bullet }] of left.entries()) {
    const fixed = field === "must_refuse" || field === "check_when";
    // With nothing else to say what the call is for, they are the request.
    const own = fixed || (!bodyHasMore && !field) ? [] : sorted.filter((term) => term.span.segment === segment);
    for (const term of own) addTo(brief[term.field], read(open, term.span).replace(/^[\s,;-]+|[\s,;]+$|[\s,;]+(?:and|but)$/g, ""));
    let more = rest(text, own.map((term) => ({ ...term.span, segment: 0 })));
    if (!field || ["goal", "facts", "questions", "limits"].includes(field)) {
      const all = wholes(more);
      const how = all.filter(isGuidance);
      for (const one of how) addTo(guidance, one);
      if (how.length) more = all.filter((one) => !isGuidance(one)).join(" ");
    }
    if (!more) continue;
    if (!field) plain.push(more);
    else if (field === "goal") purposes.push(more);
    else if (field === "who" || field === "done") brief[field] = [brief[field], more].filter(Boolean).join(" ");
    else
      for (const one of bullet ? [more] : wholes(more)) {
        if (field === "guidance") addTo(guidance, one);
        else if (field === "questions") addTo(brief.questions, label ? `${label}: ${one}` : one);
        else if (field === "facts") addFact(brief.facts, asFact(one, label));
        else if (field === "limits") NEGATED.test(one) ? addTo(brief.must_refuse, one) : addTo(guidance, `Limit: ${one}`);
        else if (field !== "may_agree") addTo(brief[field], one);
        else if (/^(?:no|not|never|nothing|don'?t|do not)\b/i.test(one)) addTo(brief.must_refuse, one);
        else addTo(noGrants || ASK_ME.test(one) || DOUBT.test(one) ? brief.check_when : brief.may_agree, one);
      }
  }
  // "If they have a table on Friday, book it" can be all that the call is for.
  const body = purposes.length || plain.length || brief.questions.length || brief.done ? [...purposes, ...plain] : guidance.splice(0);
  const { goal, more } = shortGoal(body.map((line, i) => (i < body.length - 1 ? sentence(line) : line)).join(" "));
  brief.goal = goal;
  for (const one of more) ASKS.test(one) ? addTo(brief.questions, one) : addFact(brief.facts, asFact(one));
  brief.facts = brief.facts.filter((f) => !isStandIn(f.label, f.detail));
  if (guidance.length) brief.guidance = guidance;
  return brief;
}

const fallbackGoal = (brief: Brief) => brief.done || brief.questions.map((q, i, all) => (i < all.length - 1 ? sentence(q) : q)).join(" ") || brief.facts.map((f) => `${f.label}: ${f.detail}`).join(". ");

const ALL_PRIVATE = "brief: everything in it reads as something to keep quiet, so what is the call for? Put the request in a sentence of its own, apart from what the caller must not mention.";

// Reports every problem at once, each as something the calling AI can answer. A missing field isn't one.
// `secrets` are quotes that the text model calls private, for a plain text.
export function parseBrief(sentInput: unknown, secrets: unknown[] = []): ParsedBrief | { problems: string[] } {
  const tooLong = `brief: it is too long (${MAX_LENGTH} characters max). What can the caller do without?`;
  if (typeof sentInput === "string") {
    if (sentInput.length > MAX_LENGTH) return { problems: [tooLong] };
    const input = named(sentInput);
    if (!isReal(clean(input)) || words(input).trim().split(" ").length < 2) return { problems: [NO_PURPOSE] };
    const brief = readText(input, { secrets });
    brief.goal ||= shortGoal(fallbackGoal(brief)).goal;
    if (!brief.goal) return { problems: [brief.private.length ? ALL_PRIVATE : NO_PURPOSE] };
    return { brief, sent: [], headed: itemsOf(input).some((item) => item.field || item.label || item.bullet), warnings: [...warnings({ ...brief, goal: clean(input), facts: [], questions: [] }), ...(input !== sentInput ? [NO_STAND_IN] : [])] };
  }
  if (!isObject(sentInput)) return { problems: [NO_PURPOSE] };
  const input = sentInput;
  const problems = Object.keys(input)
    .filter((name) => !Object.hasOwn(FIELDS, name))
    .map((name) => `${name}: this isn't a field of the brief. Which of ${NAMES.join(", ")} does it belong in?`);
  const brief = none();
  let left = false;
  const own = (value: string) => {
    const text = named(value);
    left ||= text !== value;
    return text;
  };
  const sent = NAMES.filter((name) => input[name] != null);
  let goal = "";
  for (const name of sent) {
    const value = input[name];
    if (name === "who" || name === "goal" || name === "done") {
      if (typeof value !== "string") problems.push(`${name}: send this as text.`);
      else if (isReal(clean(value))) {
        const text = own(value);
        if (name === "goal") goal = text;
        if (isReal(clean(text))) brief[name] = clean(text);
      }
    } else if (!Array.isArray(value)) problems.push(`${name}: send this as a list, or leave it out.`);
    else if (name === "facts") {
      value.forEach((v, i) => {
        const fact = { label: clean(v?.label), detail: clean(v?.detail) };
        if (isStandIn(fact.label, fact.detail)) left = true;
        else if (isReal(fact.label) && isDetail(fact.detail)) {
          const detail = clean(own(fact.detail));
          if (isDetail(detail)) brief.facts.push({ label: fact.label, detail });
        } else if (isReal(fact.label) && (v.detail == null || typeof v.detail === "string")) brief.unknowns.push(fact.label);
        else problems.push(`facts, item ${i + 1}: what is its label, and what is the detail? Send {"label": "Size", "detail": "about 400 square feet"}.`);
      });
    } else
      value.forEach((v, i) => {
        if (typeof v !== "string") problems.push(`${name}, item ${i + 1}: send this as text.`);
        else if (isReal(clean(v)) && isReal(clean(own(v)))) brief[name].push(clean(own(v)));
      });
  }
  for (const i of sharedPrivate(brief)) problems.push(`private, item ${i + 1}: this is also in a part that the caller may share. Is it private or not? Keep it in one place.`);
  if (JSON.stringify(input).length > MAX_LENGTH) problems.push(tooLong);
  if (!brief.goal && !fallbackGoal(brief) && !problems.length) problems.push(NO_PURPOSE);
  if (problems.length) return { problems };
  const found = warnings(brief);
  if (left) found.push(NO_STAND_IN);

  // Whoever sends fields has chosen what is private, so only what says so itself is moved.
  const facts = brief.facts.map((f) => `${f.label}: ${f.detail}`);
  // An explicit may_agree wins, even an empty one, and then the goal keeps its words. Stricter items can always be added.
  const quietly = [...brief.private, ...[...facts, ...brief.questions].flatMap((text) => quiet([text]).map((span) => read([text], span)))].filter(keepsQuiet);
  const split = readText(goal, { noGrants: sent.includes("may_agree"), given: facts.join(" | "), quietly });
  const secret = [...split.private];
  const open = (text: string) => {
    const spans = quiet([text]);
    for (const span of spans) addTo(secret, read([text], span));
    return rest(text, spans);
  };
  const isOpen = (text: string) => {
    if (!keepsQuiet(text) && !valuesOf([text], [...quietly, ...split.private]).length) return true;
    addTo(secret, text);
    return false;
  };
  const result: Brief = {
    who: open(brief.who) || split.who,
    // A goal that is nothing but an order about what the caller is stays, for the prompt to overrule.
    goal: split.goal || (goal && !secret.length && !split.done && !split.facts.length && !split.questions.length ? purpose(brief.goal) : ""),
    done: open(brief.done) || split.done,
    facts: brief.facts.filter((_, i) => isOpen(facts[i])),
    questions: brief.questions.map(open).filter((text) => text && isOpen(text)),
    unknowns: brief.unknowns.map(open).filter((text) => text && isOpen(text)),
    may_agree: brief.may_agree,
    must_refuse: brief.must_refuse,
    private: brief.private,
    check_when: brief.check_when,
    ...(split.guidance && { guidance: split.guidance }),
  };
  for (const fact of split.facts) addFact(result.facts, fact);
  for (const name of ["questions", "unknowns", "may_agree", "must_refuse", "check_when"] as const) for (const text of split[name]) addTo(result[name], text);
  for (const text of secret) addTo(result.private, text);
  result.goal ||= shortGoal(fallbackGoal(result)).goal;
  if (!result.goal) return { problems: [ALL_PRIVATE] };
  return { brief: result, sent, headed: false, warnings: found };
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
    group("How to handle the call, not something to read out:", brief.guidance ?? []),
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
