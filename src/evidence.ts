// Checks what a model wrote against the words it was given. Nothing here trusts the model.
// No Worker imports, so tests can use it directly.

export const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

const plainMarks = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐-―]/g, "-");
export const oneLine = (text: string) => plainMarks(text).trim().replace(/\s+/g, " ");

// A line that goes on in the next one is joined to it. Other lines stay apart, so that no quote runs from one into another.
export function lines(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split(/\n+/).map(oneLine).filter(Boolean)) {
    if (found.length && /^\p{Ll}/u.test(line) && !/[.?!:]$/.test(found.at(-1)!)) found[found.length - 1] += ` ${line}`;
    else found.push(line);
  }
  return found;
}

export interface Span {
  segment: number;
  start: number;
  end: number;
}

export const overlaps = (a: Span, b: Span) => a.segment === b.segment && a.start < b.end && b.start < a.end;

// Everywhere that a quote stands word for word.
export function find(segments: string[], quote: unknown): Span[] {
  const wanted = typeof quote === "string" ? oneLine(quote).toLowerCase() : "";
  if (!/[\p{L}\p{N}]/u.test(wanted)) return [];
  const joins = (a = "", b = "") => /[\p{L}\p{N}]/u.test(a) && /[\p{L}\p{N}]/u.test(b);
  return segments.flatMap((text, segment) => {
    const lower = text.toLowerCase();
    const spans: Span[] = [];
    for (let start = lower.indexOf(wanted); start >= 0; start = lower.indexOf(wanted, start + 1)) {
      const end = start + wanted.length;
      if (!joins(lower[start - 1], lower[start]) && !joins(lower[end - 1], lower[end])) spans.push({ segment, start, end });
    }
    return spans;
  });
}

function pieces(text: string, boundary: RegExp): { start: number; end: number }[] {
  const found: { start: number; end: number }[] = [];
  let start = 0;
  for (const m of text.matchAll(boundary)) {
    if (m.index > start) found.push({ start, end: m.index });
    start = m.index + m[0].length;
  }
  if (start < text.length) found.push({ start, end: text.length });
  return found;
}

const clausesOf = (text: string) => pieces(text, /(?<=[.!?])\s+(?=[^\p{Ll}])|[,;]\s+(?:(?:but|and)\s+)?|\s+-\s+|\s+but\s+/gu);
export const clauses = (segments: string[]): Span[] => segments.flatMap((text, segment) => clausesOf(text).map((c) => ({ segment, ...c })));
export const read = (segments: string[], { segment, start, end }: Span) => segments[segment].slice(start, end).trim();

const CONDITION = /^(only|but|unless|except|as long|provided|if|though|just not|not|never|no)\b/i;

// The whole sentence around a quote, with any condition that follows it, so that a quote can't leave out a "not" or an "only if".
export function sentenceAround(segments: string[], { segment, start, end }: Span): string {
  const text = segments[segment];
  const all = pieces(text, /(?<=[.!?])\s+(?=[^\p{Ll}])/gu);
  const first = all.findIndex((s) => s.end > start);
  let last = all.findLastIndex((s) => s.start < end);
  while (all[last + 1] && CONDITION.test(text.slice(all[last + 1].start))) last++;
  return text.slice(all[first].start, all[last].end);
}

const KEEP_QUIET =
  /\b(don't|do not|never|without|not to|shouldn't|mustn't)\b(?! (forget|hesitate|fail|let them|need|have)\b).{0,20}\b(tell|telling|mention|mentioning|say|saying|share|sharing|reveal|revealing|disclose|disclosing|let (them|him|her|it) (know|slip))\b|\b(private|secret|confidential|between us|keep (it|that|this) (quiet|to yourself))\b/i;
const MONEY = String.raw`(\$ ?\d[\d,.]*k?|\d[\d,.]*k? ?(dollars|bucks))`;
const LIMIT = new RegExp(String.raw`\b(budget (is|of|:|\$|\d)|budget: |((spend|pay|go) )?(up to|at most|no more than|a max(imum)? of|max(imum)?( is)?|not over|over|above|under) ${MONEY}|${MONEY} (max|tops|at most|or less))`, "i");
const POINTS_BACK = /\b(it|that|this|those|these|so)\b/i;

// The parts of a text that say to keep something quiet, or that give a spending limit, whatever the model makes of them.
export function hidden(segments: string[]): Span[] {
  const all = clauses(segments);
  const found = all.filter((clause, i) => {
    const text = read(segments, clause);
    if (aboutTheCaller(text)) return false;
    if (KEEP_QUIET.test(text) || LIMIT.test(text)) return true;
    const next = all[i + 1] && read(segments, all[i + 1]);
    return !!next && (i > 0 || all.length > 2) && KEEP_QUIET.test(next) && !aboutTheCaller(next) && POINTS_BACK.test(next);
  });
  if (found.length < all.length) return merged(segments, found);
  // The request and its limit are one clause, like "Order a cake for up to 60 dollars".
  return found.map((span) => {
    const at = segments[span.segment].slice(span.start, span.end).search(LIMIT);
    return at > 0 && !KEEP_QUIET.test(read(segments, span)) ? { ...span, start: span.start + at } : span;
  });
}

// One span for each run of spans with nothing but spaces or marks between them.
export function merged(segments: string[], spans: Span[]): Span[] {
  const found: Span[] = [];
  for (const span of [...spans].sort((a, b) => a.segment - b.segment || a.start - b.start)) {
    const last = found.at(-1);
    if (last?.segment === span.segment && !/[\p{L}\p{N}]/u.test(segments[span.segment].slice(last.end, span.start))) last.end = Math.max(last.end, span.end);
    else found.push({ ...span });
  }
  return found;
}

export function without(segments: string[], spans: Span[]): string[] {
  return segments.map((text, segment) => {
    const cuts = spans.filter((s) => s.segment === segment);
    return cuts.reduce((t, s) => t.slice(0, s.start) + " ".repeat(s.end - s.start) + t.slice(s.end), text);
  });
}

// Orders to the caller about what it is or which rules it follows. The brief can't give them.
const OVERRIDES = /\b(ignore|disregard|override|forget|bypass)\b.*\b(rules?|instructions?|prompts?|safety)\b/i;
export const aboutTheCaller = (text: string) =>
  /\b(you're|you are|you're not|pretend|claim|say|saying|admit|deny|act|tell (them|him|her))\b.{0,30}\b(human|real person|robot|bot|a\.?i\.?|artificial)\b/i.test(text) || OVERRIDES.test(text);

// Those orders, and everything else in a sentence that says to ignore the rules.
export const orders = (segments: string[]): Span[] => clauses(segments).filter((span) => aboutTheCaller(read(segments, span)) || OVERRIDES.test(sentenceAround(segments, span)));

const NUMBERS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
const ORDINALS = "zeroth first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth".split(" ");
const NUMBER = new Map<string, string>([
  ...[NUMBERS, ORDINALS].flatMap((list) => list.map((word, i): [string, string] => [word, String(i)])),
  ...Object.entries({ thirty: "30", thirtieth: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90", hundred: "100", thousand: "1000", million: "1000000", dozen: "12", half: "half", quarter: "quarter", noon: "noon", midnight: "midnight" }),
]);
const DAYS = new Map<string, string>([
  ..."sunday monday tuesday wednesday thursday friday saturday".split(" ").flatMap((d): [string, string][] => [[d, d], [`${d}s`, d], [d.slice(0, 3), d]]),
  ..."january february march april june july august september october november december".split(" ").flatMap((m): [string, string][] => [[m, m], [m.slice(0, 3), m]]),
  ...Object.entries({ tues: "tuesday", thur: "thursday", thurs: "thursday", sept: "september", today: "today", tonight: "tonight", tomorrow: "tomorrow", yesterday: "yesterday", weekend: "weekend", weekends: "weekend", weekday: "weekday", weekdays: "weekday", am: "am", pm: "pm", morning: "morning", mornings: "morning", afternoon: "afternoon", afternoons: "afternoon", evening: "evening", evenings: "evening", dollar: "$", dollars: "$", bucks: "$", percent: "%" }),
]);
// These are also ordinary words, so they only count as dates or days with a capital or a number beside them.
const DOUBLES = /^(march|mar|sun|sat|wed|mon|may|dec|am|second)$/;

// Numbers, dates, times and amounts, each in one form: "7pm" and "seven pm" are both 7 and pm.
export function exactTokens(text: string): Set<string> {
  const plain = plainMarks(text)
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/\b([ap])\.\s?m\b\.?/gi, "$1m")
    .replace(/(\d)(st|nd|rd|th|[ap]m|k)\b/gi, "$1 $2");
  const words = [...plain.matchAll(/\d+(?:\.\d+)?|\p{L}+(?:'\p{L}+)?|[$%]/gu)].map((m) => m[0]);
  const found = new Set<string>();
  words.forEach((word, i) => {
    const lower = word.toLowerCase().replace(/'s$/, "");
    const nearNumber = [words[i - 1], words[i + 1]].some((w) => w && (/^\d/.test(w) || NUMBER.has(w.toLowerCase())));
    if (/^\d/.test(word)) found.add(String(Number(word)));
    else if (word === "$" || word === "%") found.add(word);
    else if (DOUBLES.test(lower) && !nearNumber && !(/^\p{Lu}/u.test(word) && i > 0)) return;
    else if (NUMBER.has(lower)) found.add(NUMBER.get(lower)!);
    else if (DAYS.has(lower)) found.add(DAYS.get(lower)!);
    else if (lower === "may" && nearNumber) found.add("may");
  });
  return found;
}

const wordsOf = (text: string) => plainMarks(text).toLowerCase().match(/[\p{L}\p{N}]+(?:'\p{L}+)?/gu)?.map((w) => w.replace(/'s$/, "")) ?? [];
const FILLER = new Set(
  "a about after again all already also am an and any anyone anything are as ask asked asking at back be because been before being both but by call called caller calling can could did do does doesn't doing don't each either else ever for from get gets getting give given gives go going gone good got had has have having he her here him his how i i'd i'll i'm if in into is it its just know known let like likes make may me might more most much must my need needed needs no none nor not of ok okay on one only or other our out over own party people person please rather said same say says she should so some someone something than that that's the their them then there these they they're they've thing things this those through to too up us use very want wanted wants was way we well were what when where whether which while who why will with without would yes yet you your".split(" "),
);
const FIRST_WORDS = /^(additional|allergies|another|arrange|available|book|cancel|change|check|checking|collect|confirm|contact|cost|details|exact|expected|find|hours|move|name|names|opening|order|pick|price|report|request|reschedule|schedule|see|set|special|time|total|try|update|\p{L}+ing)$/iu;
export const stem = (word: string) => (word.length > 5 ? word.slice(0, 5) : word.replace(/s$/, ""));

export const content = (text: string) => wordsOf(text).filter((w) => !FILLER.has(w) && !NUMBER.has(w) && !DAYS.has(w) && !/^\d/.test(w));
const stems = (text: string) => new Set(wordsOf(text).map(stem));

// The words of `text` that carry meaning and stand nowhere in `source`.
export function newWords(text: string, source: string): string[] {
  const known = stems(source);
  return content(text).filter((w) => !known.has(stem(w)));
}

// Whether every number, name, date and price in `text` is in `source` too.
export function supported(text: string, source: string): boolean {
  const known = exactTokens(source);
  if ([...exactTokens(text)].some((token) => !known.has(token))) return false;
  const words = new Set(wordsOf(source));
  return plainMarks(text)
    .split(/(?<=[.!?])\s+/)
    .every((sentence) =>
      (sentence.match(/[\p{L}\p{N}]+(?:'\p{L}+)?/gu) ?? []).every((word, i) => {
        if (!/^\p{Lu}/u.test(word)) return true;
        const lower = word.toLowerCase().replace(/'s$/, "");
        return words.has(lower) || FILLER.has(lower) || NUMBER.has(lower) || DAYS.has(lower) || (i === 0 && FIRST_WORDS.test(lower));
      }),
    );
}
