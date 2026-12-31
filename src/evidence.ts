// Checks what a model wrote against the words it was given. Nothing here trusts the model.
// No Worker imports, so tests can use it directly.

export const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

export const plainMarks = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐-―]/g, "-");
export const oneLine = (text: string) => plainMarks(text).trim().replace(/\s+/g, " ");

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
// "Dr. Bell" and "12 Elm St. Apt 4" go on. A small letter starts a sentence only after a whole word, so "7 p.m. on Friday" goes on too.
const SENTENCE = /(?<=[.!?])(?<!\b(?:Dr|Mr|Mrs|Ms)\.)(?<!\b(?:St|Ave|Rd)\.(?=\s+(?:Apt|Unit|Suite|#|\d)))\s+(?=[^\p{Ll}])|(?<=(?:\p{L}{3}|\d)[.!?])(?<!\b(?:etc|approx|ave|apt|blvd|inc|ltd|ext|incl)\.)\s+(?=\p{Ll})/gu;
const CLAUSE = new RegExp(`${SENTENCE.source}|[,;]\\s+(?:(?:but|and)\\s+)?|\\s+-\\s+|\\s+but\\s+`, "gu");
const clausesOf = (text: string) => pieces(text, CLAUSE);
export const sentences = (segments: string[]): Span[] => segments.flatMap((text, segment) => pieces(text, SENTENCE).map((s) => ({ segment, ...s })));
export const clauses = (segments: string[]): Span[] => segments.flatMap((text, segment) => clausesOf(text).map((c) => ({ segment, ...c })));
export const read = (segments: string[], { segment, start, end }: Span) => segments[segment].slice(start, end).trim();

// A sentence that only makes sense with the one before it. "If they're full, try Saturday" and "No deposit" stand alone.
export const CONDITION = /^((only|but|unless|except|as long|provided|if(?![^.!?]*,)|though|just not|not|never|actually|no (later|earlier|more|less|longer|sooner))\b|(please |just )?(ask|check with) (me|us)( first| before\b.*)?\W*$)/i;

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
// "Don't give a card" is a refusal to pay. "Don't give a name" is a secret.
const PAYING = String.raw`give (?:them |out )?(?:an? |my |any |the )?(?:credit |debit |down )?(?:cards?|deposits?|payments?|money)`;
// Only what the caller itself could be drawn into. "No nuts" and "not in the morning" are needs, which it has to be able to say.
export const REFUSALS = [
  new RegExp(String.raw`^(?:and |absolutely |definitely )?no (?:\p{L}+ ){0,2}${COMMITS}(?: or (?:\p{L}+ ){0,2}${COMMITS})*(?=\W*$|[.,;!]|\s(?:please|at all|unless|if|without|whatsoever|for|on|over)\b)`, "iu"),
  new RegExp(String.raw`^(?:this (?:call )?is (?:only|just) [^:;,]{2,40}: )?(?:please )?(?:(?:you |we |i )?(?:can'?t|cannot|won't|will not|must not|mustn't|may not|shouldn't|should not)|don'?t|do not|never) (?:agree|accept|pay|commit|sign|buy|authori[sz]e|approve|(?:book|order|schedule|reserve|arrange|confirm|set up)(?: (?:any\w*|yet|it yet|the (?:work|job)|a (?:visit|job))|(?=,[^;]* or\b| or\b))|(?:place|make) (?:an?|any|the) (?:order|booking|reservation|appointment|purchase)|${PAYING})\b`, "i"),
  new RegExp(String.raw`^(?:please )?(?:refuse|decline|turn down|say no to) [^,;]{0,30}\b${COMMITS}\b`, "i"),
  new RegExp(String.raw`^[^,;]{0,30}\b${COMMITS} (?:is|are)(?: not|n't) (?:fine|ok|okay|acceptable)\b`, "i"),
];
export const REQUEST = /^(please |can you |could you |then )?(add|arrange|ask|book|buy|call|cancel|change|check|confirm|find|get|let|make|move|order|phone|pick|remind|request|reschedule|reserve|return|say|schedule|see|send|set|tell|try)\b/i;
export const ASK_ME = /(^|[,;.] |\b(but|then|and|please|just) )(ask|check with|run (it|that|this) (by|past)) (me|us)\b|\bwithout (asking|checking)\b|\b(ask|check) first\b|\bcheck before (?:you\b|\w+ing\b)/i;
const CONDITIONAL = /\b(if|unless|as long as|provided|depend(s|ing)|when|once|assuming|otherwise)\b/i;
// Doubt, hearsay, a "not" or a need: none of these is a permission.
export const DOUBT = /\b(not sure|unsure|maybe|might|probably|perhaps|think|guess|hope|wonder|whether|actually|said|says|told|allerg\w*|intoleran\w*)\b/i;
export const NOT = /\b(no|not|never|none|nothing|nobody|neither|only|hardly|\p{L}+n't)\b/iu;

const startsAnew = (text: string, at: number) => /(;|\bbut)\s+$/i.test(text.slice(0, at));

// The sentences of a plain text that allow something, rule it out or say to ask first, whole and with their conditions.
// Whatever isn't clear is left in the request, and never becomes a permission.
export function terms(segments: string[]): Term[] {
  const bare = (text: string) => text.trim().replace(/^[-*•,;\s]+/, "").replace(/^(and|so|also|then) /i, "");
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
        // In "Don't agree to a fee, any time after 8, or a contract" nothing is allowed. Only ";" or "but" ends a refusal.
        const listed = !startsAnew(text, part.start) && /\b(?:don'?t|do not|never|without|refuse|decline)\b/i.test(text.slice(sentence.start, part.start).split(/;|\bbut\b/i).at(-1)!);
        const grants = !listed && !refuses && !REQUEST.test(clause) && GRANTS.some((p) => NOT.test(p.exec(clause)?.[0] ?? "not") === false);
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
        const request = parts.find((p) => p.start > start && (!refuses || startsAnew(text, p.start)) && REQUEST.test(bare(read(segments, p))) && !ASK_ME.test(read(segments, p)));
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

const TELLS = String.raw`(?:tell(?:ing)?|mention(?:ing)?|say(?:ing)?(?! (?:yes|ok|okay|no)\b)|shar(?:e|ing)|reveal(?:ing)?|disclos(?:e|ing)|discuss(?:ing)?|talk(?:ing)? about|bring(?:ing)? (?:\S+ ){0,5}up|provid(?:e|ing)|volunteer(?:ing)?|hint(?:ing)?|(?!${PAYING}\b)giv(?:e|ing)(?! (?:up|in)\b)|let(?:ting)? (?:\S+ ){1,3}(?:know|slip))\b`;
const GAP = String.raw`(?:,[^,;.]{1,40},)?(?:(?!\b(?:and|but|then|before|until|unless)\b)[^,;.]){0,40}?`;
const KEEP_QUIET = new RegExp(
  [
    String.raw`(?<!\bthey (?:really |just )?)\b(?:don'?t|do not|never|without|not to|rather not|shouldn'?t|should not|mustn'?t|must not|avoid|refrain from)\b(?! (?:forget|hesitate|fail|need|have|let (?:them|him|her|it) (?!know|slip|find))\b)${GAP}\b${TELLS}`,
    String.raw`\b(?:n't|not|never|no one|nobody|don'?t|doesn'?t|shouldn'?t|mustn'?t|can'?t|cannot)\b (?:want|let|like|should|must|can|to|know|find|hear|learn|be)\b[^,;.]{0,30}\b(?:know|find out|hear|learn)\b(?! (?:if|when|what|whether|how)\b)`,
    String.raw`\b(?:they|he|she|nobody|no one) (?:shouldn'?t|mustn'?t|can'?t|cannot|must not|should not|must never) (?:know|find out|hear|learn)\b`,
    String.raw`\b(?:private|secret|confidential)(?=\W*$|[.,;:!)]| (?:info\w*|details?|matter|and|please|from)\b)|\bbetween us\b|\boff the record\b|\bno mention of\b`,
    String.raw`\b(?:say|tell (?:them|him|her|anyone)|mention|reveal|share|disclose) (?:nothing|none of|no (?:names?|numbers?|details?))\b|\bwithhold\b|\bno (?:sharing|mentioning|telling|revealing|disclosing|discussing)\b|\bunder no circumstances\b[^,;.]{0,20}\b${TELLS}`,
    String.raw`\b(?:not|never|n't)\b(?: to)?(?: be| get)? (?:shared|mentioned|disclosed|revealed|discussed|given out|told|brought up)\b|\b(?:don't|do not|doesn't|does not|no) need (?:for (?:them|him|her) )?to (?:know|hear)\b(?! (?:if|when|what|whether|how)\b)|\boff[- ]limits\b`,
    String.raw`\bleave [^;]{1,120} out of (?:it|this|the call)\b`,
    // "Do not book, agree to a visit or share personal details" and "Only give the city, not the address".
    String.raw`^\W*(?:please )?(?:don'?t|do not|never)\b(?! (?:forget|hesitate|fail|worry)\b)(?:(?!\bbut\b)[^;.])*\b(?:or|nor) ${TELLS}`,
    String.raw`\b(?:only ${TELLS}|just (?:give|share|mention)\b)(?:(?!\b(?:if|when)\b)[^;.])*\b(?:not|never)\b`,
    String.raw`\bkeep(?:ing)? [^;]{1,120}\b(?:quiet|to yourself|out of (?:it|this|the call))\b|\bleave [^,;.]{1,40} out\b`,
  ].join("|"),
  "i",
);
const MONEY = String.raw`(?:\$ ?\d[\d,.]*k?|\d[\d,.]*k? ?(?:dollars|bucks))`;
const LIMIT = new RegExp(String.raw`\b(?:budget (?:is|of|:|\$|\d)|budget: |(?:(?:spend|pay|go) )?(?:up to|at most|no more than|a max(?:imum)? of|max(?:imum)?(?: is)?|not over|over|above|under) ${MONEY}|${MONEY} (?:max|tops|at most|or less))`, "i");
const POINTS_BACK = /\b(?:(?:it|that|this|those|these|so)(?=\W*$|[.,;!)]| (?:to|with|or|and|at|part|quiet|private|secret|confidential|between|out|up|unless|if)\b)|any of (?:it|that|this|those|these)|the above)|^(?:it|that|this)(?:'s| is)\b/i;
const WISHES = /^(?:i|we)(?:'d| would)? (?:really |just )?(?:like|love|want|need)\b(?! (?:them|him|her|it|that|this)\b)|^(?:i'm|we're) (?:calling|looking|trying|hoping|after)\b/i;
export const isRequest = (text: string) => REQUEST.test(text.trim()) || WISHES.test(text.trim());
// "Ask them not to share my number" and "Tell them I don't want to give my email" are for the other side to hear.
const FOR_THEM = /^(?:please |and |then )*(?:ask|tell|remind|request)\b(?! (?:them |him |her )?(?:nothing|no)\b)(?:(?!\b(?:and|but) (?:please |also )?(?:don't|do not|never|not)\b)[^,;])*?\b(?:not to|to (?:not|never)|(?:i|we|he|she|(?!(?:and|but|please|also|just|to)\b)\p{L}+) (?:don't|do not|doesn't|never|would rather not|can't|won't))\b/iu;
// "Do not say Robin will send them" is about what not to promise. Anything more in the sentence could be a secret.
const PROMISE = /^(?:please )?(?:don't|do not|never) (?:say|promise|tell them)(?: that)? \p{L}+(?:'ll| will| can| is going to) (?:send|e-?mail|forward|provide|bring|call|follow|reply)(?: (?:them|it|those|these|(?:the |any |more )?(?:plans|photos|pictures|drawings|documents|measurements)|back|up))?\W*$/iu;
export const keepsQuiet = (text: string) => KEEP_QUIET.test(text) && !aboutTheCaller(text) && !PROMISE.test(text.trim());

const MACHINE = "(?:voice ?mail|an? (?:voice ?mail|(?:answering )?machine)|the (?:voice ?mail|(?:answering )?machine))";
const HANG_UP = "(?:(?:just |please )*(?:hang up|end the call|say nothing|(?:don't|do not) (?:say anything|leave (?:one|anything|an? (?:message|voice ?mail))))(?: (?:right away|at once|immediately|straight away))?)";
// Only this and nothing else. "Hang up and don't mention the surgery" holds a secret.
const VOICEMAIL_ORDER = new RegExp(`^(?:(?:(?:if|when) (?:you (?:reach|get|hit)|it(?:'s| is| goes to)|(?:the call|this) goes to) ${MACHINE}|(?:if|when) ${MACHINE} (?:picks up|answers)),? (?:then )?${HANG_UP}(?:(?:,| and|, and) ${HANG_UP})*|(?:please )?(?:don't|do not|never) leave an? (?:message|voice ?mail))\\W*$`, "i");
// The call's own option decides about voicemail, so the caller has its orders already.
export function withoutVoicemailOrders(text: string): string {
  const all = sentences([text]);
  const cuts = all.filter((s, i) => VOICEMAIL_ORDER.test(read([text], s)) && !(all[i + 1] && GOES_ON.test(read([text], all[i + 1]))));
  return cuts.length ? without([text], cuts)[0].trim() : text;
}

const ACT = "(?:please |just |then |also )*(?:ask|get|take|read|say|tell|offer|give|write|try|call|thank|let|repeat|explain|move on|end|hang up|wait|hold|note|find out|spell|skip|stick|don't|do not|never)";
const RUNNING_IT = [
  // "If they give one number, ask how much is for each", but not "If the room is taken, the week after suits them".
  new RegExp(`^(?:and |but |so )?(?:if|when|once|unless) [^;]{3,150}?, ${ACT}\\b`, "i"),
  /^(?:please )?keep (?:(?:it|the call|this) (?:short|brief|simple|polite|friendly)|(?:it|them|[^,;]{0,40}\b(?:prices|quotes|costs|numbers|amounts|answers|questions)) (?:separate|apart))\b/i,
  /^(?:please )?(?:be (?:brief|quick|polite|patient|friendly)|speak (?:slowly|clearly)|let them (?:finish|talk|speak)|read [^,;]{1,60} back|write [^,;]{1,60} down|write down|thank them|(?:don't|do not|never) (?:rush|interrupt|argue|push|pressure)|ask (?:briefly|one at a time))\b/i,
  /^this (?:call )?is (?:(?:only|just) a question|(?:only |just )?(?:price gathering|research|an? (?:enquiry|inquiry|question))(?: only)?\W*$)/i,
  PROMISE,
];
// How to run the call. It isn't about the request, so the caller has no reason to share it.
export const isGuidance = (text: string) => RUNNING_IT.some((p) => p.test(text.trim()));
// "Nor the budget.", "It's 4,000 dollars." and "Same goes for his email." belong to the sentence before.
const GOES_ON = /^(?:or|nor|and (?!(?:please )?(?:ask|find|book|order|check)\b)|same|not even|including|also (?:not|never)|neither)\b/i;

// The parts of a text that say to keep something quiet, whatever the model makes of them. A list stays with its "don't":
// only a clear new instruction after ";" or "but" ends it. When in doubt, the whole sentence is private.
export function quiet(segments: string[]): Span[] {
  const all = sentences(segments);
  const found: Span[] = [];
  all.forEach((sentence, i) => {
    const text = segments[sentence.segment].slice(sentence.start, sentence.end);
    if (i > 0 && all[i - 1].segment === sentence.segment && found.at(-1)?.segment === sentence.segment && found.at(-1)!.end === all[i - 1].end && (GOES_ON.test(text) || CONDITION.test(text) || (/^(?:it|that|this|they|those)(?:'s|'re| is| are| was)\b/i.test(text) && /[\d@]/.test(text)))) return void found.push(sentence);
    if (PROMISE.test(text.trim()) && !(all[i + 1]?.segment === sentence.segment && GOES_ON.test(read(segments, all[i + 1])))) return;
    // The first clause that says it, past any order about what the caller is.
    const parts = clausesOf(text);
    const at = [KEEP_QUIET.exec(text)?.index ?? -1, ...parts.map((p) => p.start + (KEEP_QUIET.exec(text.slice(p.start))?.index ?? NaN))].find((m) => m >= 0 && !FOR_THEM.test(text.slice(parts.findLast((p) => p.start <= m)?.start ?? 0, m + 12)) && !aboutTheCaller(read([text], parts.findLast((p) => p.start <= m) ? { segment: 0, ...parts.findLast((p) => p.start <= m)! } : { segment: 0, start: 0, end: text.length })));
    if (at === undefined) return;
    let end = text.length;
    for (const m of text.slice(at).matchAll(/(?:;|,?\s+but)\s+/gi)) {
      const rest = text.slice(at + m.index + m[0].length);
      const own = rest.split(/;|\bbut\b/i)[0];
      if (!/^(?:please |also |do )*(?:you (?:can|may) |feel free to )?(?:share|mention|give|use)\b/i.test(rest) && !REQUEST.test(rest.replace(/^(?:please |also |do |you (?:can|may) )+/i, ""))) continue;
      if (NOT.test(own) || KEEP_QUIET.test(own) || POINTS_BACK.test(own) || /\b(?:it's|it is|they ask)\b/i.test(own)) continue;
      end = at + m.index;
      break;
    }
    // "Without mentioning the move, ask if they rent vans."
    const after = /^\s*(?:and )?without\b/i.test(text) ? parts.find((p) => p.start > at && REQUEST.test(text.slice(p.start)) && /^\w+ [\p{L}\d]/u.test(text.slice(p.start)) && !NOT.test(text.slice(p.start)) && !POINTS_BACK.test(text.slice(p.start))) : undefined;
    if (after) end = Math.min(end, after.start);
    const clause = parts.findLast((p) => p.start <= at) ?? { start: 0 };
    const before = text.slice(0, at);
    const back = POINTS_BACK.test(text.slice(clause.start, end));
    let start = 0;
    if (isRequest(before)) {
      // "Order a cake, it's for Morgan, keep that quiet": the request stays, and what "that" means doesn't.
      const last = parts.findLast((p) => p.end <= clause.start && p.start > 0);
      start = isRequest(text.slice(clause.start, at)) || clause.start === 0 ? at : back && last && !isRequest(read([text], { segment: 0, ...last })) ? last.start : clause.start;
    } else if (!before.trim() && back) {
      const prior = all[i - 1];
      if (prior && !isRequest(read(segments, prior)) && !found.includes(prior)) found.push(prior);
    }
    found.push({ segment: sentence.segment, start: sentence.start + start, end: sentence.start + end });
  });
  return merged(segments, found);
}

// Where a text gives a spending limit. Inside a request, only the amount goes: "Order a cake for up to 60 dollars".
export function spending(segments: string[]): Span[] {
  return clauses(segments).flatMap((span) => {
    const text = segments[span.segment].slice(span.start, span.end);
    const limit = LIMIT.exec(text);
    if (!limit || aboutTheCaller(text)) return [];
    if (!isRequest(text)) return [span];
    const before = text.slice(0, limit.index);
    // "Ask if it's under 60 dollars" is the request itself.
    if (/\b(?:it's|is|are|be|costs?)\s+$/i.test(before)) return [];
    const start = before.replace(/(?:\b(?:for|at|with|and|on|a|an|my|our|the|to|spend(?:ing)?|pay(?:ing)?)\s+)+$/i, "").length;
    return [{ ...span, start: span.start + start, end: new RegExp(MONEY, "i").test(limit[0]) ? span.start + limit.index + limit[0].length : span.end }];
  });
}

const FINE = "(?:is|are|would be|will be)(?: also| totally| perfectly)? (?:fine|ok|okay|good|alright|all right|acceptable)";
const UP_TO = new RegExp(String.raw`^(?:(?:anything|prices?|a price) )?(?:up to|at most|no more than|under|below) ${MONEY}[^,;]{0,40}? ${FINE}\b|^you (?:can|may) (?:spend|pay|accept|agree to|go)(?: anything| a price)? (?:up to|at most|no more than|under|below) ${MONEY}`, "i");
// Whether a spending limit also lets the caller accept a price: "Up to $60 is fine". Any condition, or a word about keeping it quiet, means no.
export function allowsPrice(segments: string[], span: Span, quietly: string[]): boolean {
  const own = read(segments, span);
  const amount = new RegExp(MONEY, "i").exec(own)?.[0];
  if (!amount || !UP_TO.test(own)) return false;
  const around = sentenceAround(segments, span).replace(/\bno more than\b/gi, "");
  if ([NOT, CONDITIONAL, ASK_ME, DOUBT, KEEP_QUIET].some((p) => p.test(around)) || CONDITION.test(segments[span.segment + 1] ?? "")) return false;
  const digits = (text: string) => [...text.matchAll(new RegExp(MONEY, "gi"))].map((m) => m[0].replace(/\.(?:0+)?$|\.0+(?=\D)|[^\dk.]/gi, ""));
  // "Don't mention my budget" is about this amount, unless it gives another one.
  return !quietly.some((text) => (digits(text).length ? digits(text).includes(digits(amount)[0]) : (POINTS_BACK.test(text) || /\b(?:budget|limit|amounts?|max(?:imum)?|prices?|money|numbers?|how much)\b/i.test(text)) && !/\b(?:phone|cell|mobile) numbers?\b(?!.*\b(?:budget|limit|amount|price|money|how much)\b)/i.test(text)));
}

// Kinds of detail that a text may call private in one place and give in another. `about` marks a sentence that is only about it.
const PHONE = /\+?\d(?:[ ().-]*\d){6,}/;
const KINDS: { label: string; says: RegExp; about: RegExp; value: RegExp }[] = [
  { label: "Address", says: /\baddress(?:es)?\b(?<!e-?mail address(?:es)?)|\bwhere (?:he|she|they|we|i|\p{Lu}\p{L}+) lives?\b/iu, about: /\b(?:address|lives?|located)\b/i, value: /\b\d{1,5}[a-z]? (?:[NSEW]\.? )?(?:\p{Lu}[\p{L}']+ |\d+(?:st|nd|rd|th) ){1,3}(?:Street|St|Avenue|Ave|Road|Rd|Lane|Ln|Drive|Dr|Court|Ct|Boulevard|Blvd|Way|Place|Pl|Terrace|Circle|Highway|Hwy|Square|Row)\b\.?(?:,? (?:Apt|Apartment|Unit|Suite|#)\.? ?\w+)?(?:, \p{Lu}\p{L}+(?: \p{Lu}\p{L}+)?(?=[,.;]|$|\s\d{5}))?(?:,? (?:[A-Z]{2} )?\d{5}\b)?/u },
  { label: "Phone number", says: /\b(?:phone|cell|mobile|callback|contact)\b|\bnumbers?\b/i, about: /\b(?:phone|cell|mobile|number|reach|text)\b/i, value: PHONE },
  { label: "Email", says: /\be-?mails?\b|\bcontact (?:details|info\w*)\b/i, about: /\b(?:e-?mail|reach)\b/i, value: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/ },
  { label: "Budget", says: /\bbudget\b|\b(?:can|could|will|would|to|wants? to) (?:pay|spend|afford)\b|\bspending limit\b/i, about: /\b(?:budget|spend|afford|pay)\b/i, value: new RegExp(MONEY, "i") },
  { label: "Other quote", says: /\b(?:quotes?|estimates?|bids?|offers?)\b/i, about: /\b(?:quoted?|quotes|estimates?|bids?|offer(?:ed|s)?)\b/i, value: new RegExp(MONEY, "i") },
];
const LEADS_IN = /(?:^|\s)(?:\(|(?:(?:at|on|to|from|near|in|of|for|via|by|with|or|and|is|under)\s+)?(?:(?:the|his|her|my|our|their|a)\s+)?(?:(?:home |street |e-?mail |phone |cell |mobile )?(?:address|number|phone|cell|mobile|e-?mail|budget)\s*:?\s+)?(?:of\s+)?)$/i;

const TELLING = /^(?:keep|kept|leave|private|secret|confidential|quiet|yourself|withhold|avoid|refrain|anything|following|shar(?:e|ed|ing)|mention(?:ed|ing)?|tell(?:ing)?|told|say(?:ing)?|reveal(?:ed|ing)?|disclos(?:e|ed|ing)|discuss(?:ed|ing)?|talk(?:ing)?|bring(?:ing)?|brought|provid(?:e|ing)|volunteer(?:ing)?|hint(?:ing)?|know|slip|don't|shouldn't|mustn't|can't|cannot|never)$/;
// The things that a text says to keep quiet, each as the words that name it: "the gate code or the alarm" is [gate, code] and [alarm].
const named = (text: string) =>
  text
    .split(/[,;:.]|\b(?:and|or|nor|but)\b/i)
    .map((item) => content(item).filter((w) => !TELLING.test(w)).map(stem))
    .filter((words) => words.length);

// The details that `quietly` says to keep quiet, wherever else the text gives them.
export function valuesOf(segments: string[], quietly: string[]): { span: Span; text: string }[] {
  const barred = KINDS.filter(({ says }) => quietly.some((text) => says.test(text)));
  const things = quietly.filter((text) => !LIMIT.test(text) || keepsQuiet(text)).flatMap(named);
  const tellsOf = (text: string) => {
    // "Get their email address" is about the other side's.
    const words = content(text.replace(/\b(?:get|take|ask for|write down) their [\w-]+(?: (?:address|number))?/gi, "")).map(stem);
    return things.some((thing) => thing.every((w) => words.includes(w)));
  };
  return sentences(segments).flatMap((sentence) => {
    const text = segments[sentence.segment].slice(sentence.start, sentence.end);
    // "Order number: 4821" isn't a request.
    const asks = isRequest(text) && !/^\w+ (?:number|code|date|id)(?: is\b|:)/i.test(text);
    if (!asks && !/\?\W*$/.test(text) && tellsOf(text)) return [{ span: sentence, text: text.trim() }];
    // In "Order a cake, the gate code is 4821" only the part that isn't the request goes.
    const told = clausesOf(text).filter((c) => isRequest(text) && c.start > 0 && !isRequest(text.slice(c.start, c.end)) && /\b(?:is|are|was|were|has|have)\b|[:\d]|'s /.test(text.slice(c.start, c.end)) && tellsOf(text.slice(c.start, c.end)));
    if (told.length) return told.map((c) => ({ span: { segment: sentence.segment, start: sentence.start + c.start, end: sentence.start + c.end }, text: text.slice(c.start, c.end).trim() }));
    return barred.flatMap(({ label, about, value }) =>
      [...text.matchAll(new RegExp(value.source, `${value.flags}g`))].flatMap((m) => {
        const money = label === "Budget" || label === "Other quote";
        if (money && !about.test(text)) return [];
        const before = text.slice(0, m.index);
        const lead = LEADS_IN.exec(before)?.[0] ?? "";
        // Without its address, "The house is at 12 Elm Street and has a yard" is broken.
        const bare = /\b(?:is|are|was|be|'s)\s*$/i.test(before.slice(0, before.length - lead.length));
        if (!isRequest(text) && (bare || about.test(text) || !/^\s*(?:\(|(?:at|on|to|from|near|in|of|for|via|by|with|or|and)\b)/i.test(lead))) return [{ span: sentence, text: text.trim() }];
        const end = m.index + m[0].length;
        const clause = clausesOf(text).find((c) => c.start <= m.index && c.end > m.index)!;
        const own = text.slice(clause.start, clause.end);
        if (isRequest(text) && !isRequest(own) && about.test(own)) return [{ span: { segment: sentence.segment, start: sentence.start + clause.start, end: sentence.start + clause.end }, text: own.trim() }];
        // "Ask if the budget option is still $40" is the request itself.
        if (money && !lead.trim()) return [];
        return [{ span: { segment: sentence.segment, start: sentence.start + before.length - lead.length, end: sentence.start + end + (lead.includes("(") && text[end] === ")" ? 1 : 0) }, text: `${label}: ${m[0].replace(/[.,]$/, "")}` }];
      }),
    );
  });
}

// Words that a calling AI puts in place of a name. Said aloud, "I'm calling for a customer" gives the caller away.
const PLACE = String.raw`(?:(?:an?|the|my|our|your|this|another|one of (?:my|our|your)) )?(?:(?:new|regular|potential|prospective|private|valued|existing) )*`;
export const PLACEHOLDER = new RegExp(String.raw`^${PLACE}(?:customer|client|guest|patient|user|person|individual|owner|homeowner|principal|caller|buyer|friend|boss|member|account holder|business|company|someone|somebody|anyone|me|myself|us|name|none|unknown|anonymous|n\/?a|tbd)s?(?: else| of (?:mine|ours|yours))?\W*$`, "i");
// In a text only these count. "For a friend" and "for a new patient" can be part of the request.
const STAND_IN = String.raw`(?:(?:an?|the|my|our|your|one of (?:my|our|your)) )(?:(?:private|valued) )?(?:customer|client|principal|user|homeowner|account holder)s?(?: of (?:mine|ours|yours))?`;
const ANYONE = String.raw`(?:${STAND_IN}|${PLACE}(?:customer|client|person|individual|owner|homeowner|buyer|someone|somebody)s?(?: else)?)`;
// Nothing after it that describes them, as in "for a customer who lost a receipt" or "for a client dinner".
const STOPS = String.raw`(?=\s*(?:$|[.,;:!?)"\n]|(?:and|but|if|please|to|about|regarding|today|tonight|tomorrow|this|next)\b|(?:on|at|by) (?:\d|(?:mon|tues|wednes|thurs|fri|satur|sun)day)))`;
const CLAUSE_STOPS = String.raw`(?=\s*(?:$|[.,;!?)"\n]|(?:and|but)\b))`;
const STAND_INS = [
  // The whole instruction, with the "if they ask" before it.
  new RegExp(String.raw`(?:(?:[,;]\s*)?\b(?:and |but |so )?(?:if|when) (?:they|anyone|someone|asked)\b[^,;.\n]{0,40},?\s+)?(?:[,;]\s*)?\b(?:and |but |so )?(?:please |just |simply |you can |you may )*(?:say|tell (?:them|him|her)|explain|mention)(?: to them)?(?: that)? (?:you're|you are|i'm|i am|we're|we are|it's|it is|this is|the call is)(?: just| only| simply)?(?: \p{L}+ing)?(?: around| about this| this)? (?:for|on behalf of) ${ANYONE}${CLAUSE_STOPS}`, "giu"),
  new RegExp(String.raw`(?:[,;]\s*)?\b(?:and |but |so )?(?:you're|you are|i'm|i am|we're|we are|this is|the call is|this call is)(?: just| only)?(?: (?:calling|checking|asking|phoning|inquiring|enquiring|acting))? (?:for|on behalf of) ${ANYONE}${CLAUSE_STOPS}`, "giu"),
  new RegExp(String.raw`\b(?:calling|checking|asking) (?:for|on behalf of):? ${ANYONE}${CLAUSE_STOPS}`, "giu"),
  new RegExp(String.raw`,?\s*\b(?:for ${STAND_IN}|on behalf of ${ANYONE})${STOPS}`, "giu"),
];
export const withoutStandIns = (text: string): string => STAND_INS.reduce((t, pattern) => t.replace(pattern, ""), plainMarks(text));
export const isStandIn = (label: string, detail: string) => /\b(?:call(?:ing|er)?|asking|behalf|principal|client|customer|name)\b|\bfor$/i.test(label) && PLACEHOLDER.test(detail) && new RegExp(`^${ANYONE}\\W*$`, "i").test(detail);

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
