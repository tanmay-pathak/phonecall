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

const NUMBERS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
const SENTENCE = /(?<=[.!?])\s+(?=[^\p{Ll}])/gu;
const clausesOf = (text: string) => pieces(text, /(?<=[.!?])\s+(?=[^\p{Ll}])|[,;]\s+(?:(?:but|and)\s+)?|\s+-\s+|\s+but\s+/gu);
export const clauses = (segments: string[]): Span[] => segments.flatMap((text, segment) => clausesOf(text).map((c) => ({ segment, ...c })));
export const read = (segments: string[], { segment, start, end }: Span) => segments[segment].slice(start, end).trim();

// A sentence that only makes sense with the one before it. "If they're full, try Saturday" and "No deposit" stand alone.
const CONDITION = /^((only|but|unless|except|as long|provided|if(?![^.!?]*,)|though|just not|not|never|actually|no (later|earlier|more|less|longer|sooner))\b|(please |just )?(ask|check with) (me|us)( first| before\b.*)?\W*$)/i;

// The whole sentence around a quote, with any condition that follows it, so that a quote can't leave out a "not" or an "only if".
export function sentenceAround(segments: string[], { segment, start, end }: Span): string {
  const text = segments[segment];
  const all = pieces(text, SENTENCE);
  const first = all.findIndex((s) => s.end > start);
  let last = all.findLastIndex((s) => s.start < end);
  while (all[last + 1] && CONDITION.test(text.slice(all[last + 1].start))) last++;
  return text.slice(all[first].start, all[last].end);
}

export type Term = { field: "may_agree" | "must_refuse" | "check_when"; span: Span };

const ENDS = String.raw`(?=\W*$|[.,;!]|\s(?:too|as well|with me|with us|for me|for us|by me|but|if|unless|except|and|or)\b)`;
// What a permission is about: a time, an amount or an option. "The battery is fine" says how a thing is.
const OPTION = String.raw`(?:any|either|both|one|way|times?|days?|dates?|slots?|weeks?|(?:week|mon|tues|wednes|thurs|fri|satur|sun)days?|weekends?|today|tonight|tomorrow|mornings?|afternoons?|evenings?|earlier|later|next|this|before|after|around|about|from|to|until|between|and|or|up|at|most|on|in|the|noon|[ap]\.?m\.?|\$?\d[\d:.,]*(?:[ap]m)?|${NUMBERS.join("|")}|thirty|dollars|bucks|minutes?|hours?|inside|outside|indoors?|outdoors?|delivery|pickup|online)`;
const GRANTS = [
  new RegExp(String.raw`^(?!the\b)(?:${OPTION}[\s-]+)+(?:(?:is|are|would be|will be) (?:also |totally |perfectly |just )?(?:good|fine|ok|okay|alright|all right|acceptable)|works?|would work|will work)${ENDS}`, "i"),
  new RegExp(String.raw`^(?:any|either) (?:\p{L}+ ){1,2}(?:is|are|would be) (?:fine|ok|okay|alright|all right|acceptable)${ENDS}`, "iu"),
  /^(any ?time|any (day|date|slot|weekday|morning|afternoon|evening)|either (one|way|day|time))(?=\W*$|[.,;]| (from|between|after|before|on|in|until|this|next|except|but)\b)(?!.*\b(is|are|was|were|has|have|does)\b)/i,
  /^(?:you (?:can|may)|feel free to|(?:it's|it is) (?:fine|ok|okay) to) (?:agree|accept|take|choose|pick|say yes|go with)\b/i,
  /^((i'm|i am|we're|we are|he's|she's|\p{Lu}\p{Ll}+ is) )?(flexible\b|(fine|ok|okay|happy) with (any|either|both)\b)/iu,
];
const COMMITS = String.raw`(?:deposits?|prepay\w*|pre-?payments?|payments?|credit cards?|cards?|card details|fees?|surcharges?|extras?|add-?ons?|upgrades?|upsells?|subscriptions?|contracts?|commitments?|memberships?|warrant(?:y|ies)|insurance|trials?|sign-?ups?)`;
// Only what the caller itself could be drawn into. "No nuts" and "not in the morning" are needs, which it has to be able to say.
const REFUSALS = [
  new RegExp(String.raw`^(?:and |absolutely |definitely )?no (?:\p{L}+ ){0,2}${COMMITS}(?: or (?:\p{L}+ ){0,2}${COMMITS})*(?=\W*$|[.,;!]|\s(?:please|at all|unless|if|without|whatsoever|for|on|over)\b)`, "iu"),
  /^(please )?(don't|do not|never) (agree|accept|pay|commit|sign|buy|authori[sz]e|give (them |out )?(a |my |any )?(credit )?card)\b/i,
  new RegExp(String.raw`^(?:please )?(?:refuse|decline|turn down|say no to) [^,;]{0,30}\b${COMMITS}\b`, "i"),
  new RegExp(String.raw`^[^,;]{0,30}\b${COMMITS} (?:is|are)(?: not|n't) (?:fine|ok|okay|acceptable)\b`, "i"),
];
const REQUEST = /^(please |can you |could you )?(add|arrange|ask|book|buy|call|cancel|change|check|confirm|find|get|let|make|move|order|pick|remind|request|reschedule|reserve|say|schedule|see|set|tell|try)\b/i;
const ASK_ME = /(^|[,;.] |\b(but|then|and|please|just) )(ask|check with|run (it|that|this) (by|past)) (me|us)\b|\bwithout (asking|checking)\b|\b(ask|check) first\b/i;
const CONDITIONAL = /\b(if|unless|as long as|provided|depend(s|ing)|when|once|assuming|otherwise)\b/i;
// Doubt, hearsay, a "not" or a need: none of these is a permission.
const DOUBT = /\b(not sure|unsure|maybe|might|probably|perhaps|think|guess|hope|wonder|whether|actually|said|says|told|allerg\w*|intoleran\w*)\b/i;
const NOT = /\b(no|not|never|none|nothing|nobody|neither|only|hardly|\p{L}+n't)\b/iu;

// The sentences of a plain text that allow something, rule it out or say to ask first, whole and with their conditions.
// Whatever isn't clear is left in the request, and never becomes a permission.
export function terms(segments: string[]): Term[] {
  const bare = (text: string) => text.trim().replace(/^[-*•\s]+/, "").replace(/^(and|so|also|then) /i, "");
  const barred = orders(segments);
  return segments.flatMap((text, segment) => {
    const all = pieces(text, SENTENCE);
    const found: Term[] = [];
    for (let i = 0; i < all.length; i++) {
      const sentence = { segment, ...all[i] };
      const whole = bare(read(segments, sentence));
      const next = i + 1 < all.length ? text.slice(all[i + 1].start) : (segments[segment + 1] ?? "");
      if (/\?\W*$/.test(whole) || barred.some((o) => overlaps(o, sentence))) continue;
      const parts = clauses(segments).filter((c) => overlaps(c, sentence));
      const starts = parts.flatMap((part, at) => {
        const clause = bare(read(segments, part));
        const refuses = REFUSALS.some((p) => p.test(clause));
        const grants = !refuses && !REQUEST.test(clause) && GRANTS.some((p) => NOT.test(p.exec(clause)?.[0] ?? "not") === false);
        const asks = at === 0 && !REQUEST.test(whole.replace(ASK_ME, "")) && ASK_ME.test(whole);
        if (!refuses && !grants && !asks) return [];
        // Words before it in the sentence belong to it, unless they are the request.
        const before = bare(text.slice(sentence.start, part.start));
        const apart = at === 0 || REQUEST.test(before) || (refuses && !CONDITIONAL.test(before)) || parts.slice(0, at).some((p) => REFUSALS.some((r) => r.test(bare(read(segments, p)))));
        if (grants && apart && CONDITIONAL.test(before)) return [];
        return [{ start: apart ? part.start : sentence.start, refuses, grants }];
      });
      for (const [n, { start, refuses, grants }] of starts.entries()) {
        const following = starts[n + 1];
        if (following?.start === start) continue;
        const request = parts.find((p) => p.start > start && REQUEST.test(bare(read(segments, p))) && !ASK_ME.test(read(segments, p)));
        let end = Math.min(following && (following.refuses || !grants) ? following.start : sentence.end, request?.start ?? sentence.end);
        if (end === sentence.end) for (let j = i + 1; all[j] && CONDITION.test(text.slice(all[j].start, all[j].end)) && !REFUSALS.some((p) => p.test(text.slice(all[j].start, all[j].end))); j++) end = all[j].end;
        const span = { segment, start, end };
        const words = read(segments, span);
        // A condition on the next line can't be joined to it, so it isn't clear.
        const cut = end === text.length && CONDITION.test(bare(next)) && i + 1 >= all.length && !REFUSALS.some((p) => p.test(bare(next)));
        if (grants && (DOUBT.test(whole) || DOUBT.test(words) || cut)) continue;
        if (found.some((t) => overlaps(t.span, span))) continue;
        found.push({ field: ASK_ME.test(words) || (grants && CONDITIONAL.test(words)) ? "check_when" : refuses ? "must_refuse" : grants ? "may_agree" : "check_when", span });
      }
    }
    return found;
  });
}

// The words written like a name. The first word of a sentence only counts if it can't be a verb.
export function names(segments: string[]): string[] {
  return segments.flatMap((text) => pieces(text, SENTENCE).flatMap(({ start, end }) =>
    [...text.slice(start, end).matchAll(/\p{L}[\p{L}\p{N}]*(?:'\p{L}+)?/gu)].flatMap((m, i, all) => {
      const word = m[0].toLowerCase().replace(/'s$/, "");
      if (!/^\p{Lu}/u.test(m[0]) || FILLER.has(word) || DAYS.has(word) || NUMBER.has(word)) return [];
      return i > 0 || /'s$/.test(m[0]) || /^(is|was|has|had|will|would|needs|wants|knows|and)$/.test(all[1]?.[0] ?? "") ? [word] : [];
    }),
  ));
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

export const wordsOf = (text: string) => plainMarks(text).toLowerCase().match(/[\p{L}\p{N}]+(?:'\p{L}+)?/gu)?.map((w) => w.replace(/'s$/, "")) ?? [];
const FILLER = new Set(
  "a about after again all already also am an and any anyone anything are as ask asked asking at back be because been before being both but by call called caller calling can could did do does doesn't doing don't each either else ever find for from get gets getting give given gives go going gone good got had has have having he her here him his how i i'd i'll i'm if in into is it its just know known let like likes make may me might more most much must my need needed needs no none nor not of ok okay on one only or other our out over own party people person please rather said same say says she should so some someone something than that that's the their them then there these they they're they've thing things this those through to too up us use very want wanted wants was way we well were what when where whether which while who why will with without would yes yet you your".split(" "),
);
const FIRST_WORDS = /^(additional|allergies|another|arrange|available|book|cancel|change|check|checking|collect|confirm|contact|cost|buy|purchase|reserve|details|exact|expected|find|hours|move|name|names|opening|order|pick|price|report|request|reschedule|schedule|see|set|special|time|total|try|update|\p{L}+ing)$/iu;
export const stem = (word: string) => (word.length > 5 ? word.slice(0, 5) : word.replace(/s$/, ""));

export const content = (text: string) => wordsOf(text).filter((w) => !FILLER.has(w) && !NUMBER.has(w) && !DAYS.has(w) && !/^\d/.test(w));
const stems = (text: string) => new Set(wordsOf(text).map(stem));

// The words of `text` that carry meaning and stand nowhere in `source`.
export function newWords(text: string, source: string): string[] {
  const known = stems(source);
  return content(text).filter((w) => !known.has(stem(w)));
}

const COUNT = String.raw`(?:\d{1,2}|${NUMBERS.slice(1).join("|")})`;
const NOT_PEOPLE = String.raw`(?! ?(?:[ap]\.?m\b|:|o'clock|hours?|minutes?|days?|nights?|weeks?|months?|dollars|bucks|%))`;
// What may follow a time, so that "at 12 Elm Street" isn't one.
const AFTER_TIME = String.raw`(?=\s*(?:$|[.,;!?)|]|:\d\d|[ap]\.?m\b|o'clock|(?:on|in the|for|with|under|please|today|tonight|tomorrow|this|next|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b))`;
const AT_A_TIME = new RegExp(String.raw`(?<!\b(?:open|opens|close|closes|not) )\bat (?:about |around )?(?:(?:${COUNT}\b|noon|midnight)${AFTER_TIME})|(?<!\b(?:after|before|from|between|until|till|by|to|or|and|than|at) )\b\d{1,2}(?::\d\d)? ?[ap]\.?m\b(?! (?:or|to|and) \d)`, "i");
const NAMED = /\b(under the name|(booking )?name:|name for the (booking|order|reservation|appointment):) /i;
const HOW_MANY = new RegExp(String.raw`\b(?:for|party of|group of) ${COUNT}\b${NOT_PEOPLE}|\b${COUNT} (?:people|guests|persons|adults|of us)\b`, "i");
const ONE_DAY = /^(sunday|monday|tuesday|wednesday|thursday|friday|saturday|today|tonight|tomorrow)$/;
const PHONE = /\d(?:[ ().-]*\d){6,}/;
const AROUND = "a an the of for to is it on in under your their what which exact preferred specific requested desired confirm confirmed confirmation booking reservation order appointment table visit".split(" ");

// The questions that nearly every call brings up: how they are worded, and whether the input answers them.
const COMMON: { about: RegExp; words: string[]; answered: (source: string, name: string) => boolean }[] = [
  { about: /\bnames?\b/, words: ["name", "names", "contact", "person", "party", "caller", "book", "who"], answered: (source, name) => !!name || NAMED.test(source) },
  { about: /\b(last|full) name\b/, words: ["name", "last", "full", "first", "and"], answered: (_, name) => name.includes(" ") },
  { about: /\btimes?\b/, words: ["time", "times", "arrival", "start"], answered: (source) => AT_A_TIME.test(source) },
  { about: /\b(day|date)\b/, words: ["day", "date"], answered: (source) => [...exactTokens(source)].filter((t) => ONE_DAY.test(t)).length === 1 },
  { about: /\b(party size|people|guests|persons)\b/, words: ["party", "size", "number", "how", "many", "people", "guests", "persons"], answered: (source) => HOW_MANY.test(source) },
  { about: /\b(phone|callback|contact) number\b/, words: ["phone", "callback", "contact", "number"], answered: (source) => PHONE.test(source) },
];

// Whether an open question is one of those, asks nothing more than that, and has its answer in the input.
export function alreadyAnswered(question: string, source: string, name: string): boolean {
  const asked = wordsOf(question);
  return COMMON.some(({ about, words, answered }) => about.test(asked.join(" ")) && asked.every((w) => words.includes(w) || AROUND.includes(w)) && answered(source, name));
}

// Whether every word of `text` is in `source`, small ones too, with numbers and days in any form.
export function repeats(text: string, source: string): boolean {
  const known = stems(source);
  const tokens = exactTokens(source);
  return wordsOf(text).every((w) => known.has(stem(w)) || (exactTokens(w).size > 0 && [...exactTokens(w)].every((t) => tokens.has(t))));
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
