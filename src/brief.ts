// What the caller is told about a call. The HTTP API, the MCP tool and the CLI all use this one definition.
// No Worker imports, so web/ can use the types.

export interface Brief {
  who: string;
  goal: string;
  done: string;
  facts: { label: string; detail: string }[];
  questions: string[];
  unknowns: string[];
  may_agree: string[];
  must_refuse: string[];
  private: string[];
  check_when: string[];
}

type Field = { kind: "text" | "facts" | "list"; about: string; ask: string };

// `about` explains a field, and `ask` is what the calling AI gets back when it is missing.
const FIELDS: Record<keyof Brief, Field> = {
  who: { kind: "text", about: "The business or person being called, and what they are.", ask: `who are you calling, and what are they? For example, "Pine Street Drywall, a drywall contractor".` },
  goal: {
    kind: "text",
    about: "Why you're calling, as one plain sentence that could be said aloud as the opening request. No introduction, and no \"on behalf of\".",
    ask: `why are you calling, in one plain sentence that could be said aloud? For example, "I'm after a rough price to insulate and drywall a garage."`,
  },
  done: { kind: "text", about: "What a finished call looks like.", ask: `what has to be true for the call to be finished? For example, "They gave a rough price, or said that they need to see it first."` },
  facts: { kind: "facts", about: "Details the caller may share, each with a label.", ask: "what may the caller tell them, such as sizes, counts, dates and names?" },
  questions: { kind: "list", about: "What the other side needs to tell you. About four at most.", ask: "what do they need to tell you?" },
  unknowns: { kind: "list", about: "Things they may well ask that you don't know.", ask: "what might they ask that you don't know? Ask the person you're calling for." },
  may_agree: { kind: "list", about: "What the caller may commit to by itself, with bounds.", ask: "what may the caller commit to without checking, and up to what price, date or amount?" },
  must_refuse: { kind: "list", about: "Hard limits. The caller refuses these on the spot, without checking.", ask: "what must the caller refuse on the spot?" },
  private: { kind: "list", about: "Things the caller may know but must never say or hint at, such as a budget ceiling or the name of the person the call is for.", ask: "what must the caller never say or hint at, such as a budget ceiling?" },
  check_when: { kind: "list", about: "Situations in which the caller stops and asks you.", ask: "when should the caller stop and check with you?" },
};
const NAMES = Object.keys(FIELDS) as (keyof Brief)[];

const MAX_LENGTH = 8000;
const MAX_QUESTIONS = 4;

export const GUIDANCE = [
  "Look up public details yourself, such as an address or opening hours.",
  "BEFORE dialing, ask the person you're calling for about private details and about everything in unknowns.",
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
  type: "object",
  description: "What the caller knows about the call. Every field is required. Send an empty list for none.",
  properties: Object.fromEntries(NAMES.map((name) => [name, { ...itemSchema[FIELDS[name].kind], description: FIELDS[name].about }])),
  required: NAMES,
  additionalProperties: false,
};

// Lists start as null, not empty, so that an unfinished template is refused until each one is answered.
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

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// On one line, so that no entry can look like another part of the brief.
const clean = (v: unknown) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "");
const isReal = (text: string) => /[\p{L}\p{N}]/u.test(text) && !/^(none|n\/?a|nothing|tbd|todo|unknown)\W*$/i.test(text);
// "Allergies: none" is a fact, unlike "Allergies: unknown".
const isDetail = (text: string) => isReal(text) || /^(none|nothing)\W*$/i.test(text);
const words = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

// Reports every problem at once, each as something the calling AI can answer.
export function parseBrief(input: unknown): { brief: Brief; warnings: string[] } | { problems: string[] } {
  if (!isObject(input)) {
    const now = typeof input === "string" ? "a free-text brief is no longer accepted. Send" : "send";
    return { problems: [`brief: ${now} an object with ${NAMES.join(", ")}. \`phonecall brief\` or GET /brief returns a template that explains each field.`, ...NAMES.map(missing)] };
  }
  const problems = Object.keys(input)
    .filter((name) => !Object.hasOwn(FIELDS, name))
    .map((name) => `${name}: this isn't a field of the brief. Which of ${NAMES.join(", ")} does it belong in?`);
  const brief: Record<string, unknown> = {};
  for (const name of NAMES) {
    const { kind } = FIELDS[name];
    const value = input[name];
    if (kind === "text") {
      brief[name] = clean(value);
      if (!isReal(clean(value))) problems.push(missing(name));
    } else if (!Array.isArray(value)) problems.push(missing(name));
    else if (kind === "facts") {
      const facts = value.map((v) => ({ label: clean(v?.label), detail: clean(v?.detail) }));
      brief[name] = facts;
      facts.forEach((f, i) => {
        if (!isReal(f.label) || !isDetail(f.detail)) problems.push(`facts, item ${i + 1}: what is its label, and what is the detail? Send {"label": "Size", "detail": "about 400 square feet"}. If you don't know the detail, move it to unknowns.`);
      });
    } else {
      const items = value.map(clean);
      brief[name] = items;
      items.forEach((text, i) => {
        if (!isReal(text)) problems.push(`${name}, item ${i + 1}: what does it say? Send text, or an empty list if there's nothing.`);
      });
    }
  }
  // The caller can't both share something and keep it to itself.
  if (Array.isArray(brief.private)) {
    const shared = words([brief.who, brief.goal, brief.done, ...((brief.facts as Brief["facts"] | undefined) ?? []).map((f) => `${f.label} ${f.detail}`), ...((brief.questions as string[] | undefined) ?? [])].join(" | "));
    brief.private.forEach((text: string, i: number) => {
      if (isReal(text) && shared.includes(words(text))) problems.push(`private, item ${i + 1}: this is also in a part that the caller may share. Is it private or not? Keep it in one place.`);
    });
  }
  if (JSON.stringify(input).length > MAX_LENGTH) problems.push(`brief: it is too long (${MAX_LENGTH} characters max). What can the caller do without?`);
  return problems.length ? { problems } : { brief: brief as unknown as Brief, warnings: warnings(brief as unknown as Brief) };
}

function missing(name: keyof Brief): string {
  const { kind, ask } = FIELDS[name];
  return `${name}: ${ask}${kind === "text" ? "" : " Send an empty list if there's nothing."}`;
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
const group = (title: string, items: string[]) => (items.length ? `${title}\n${items.map((item) => `- ${item}`).join("\n")}` : "");

// The brief as the caller reads it. What it may share comes first, and what it must keep to itself comes last.
// Jobs from before briefs had fields hold the owner's own text.
export function briefText(brief: Brief | string): string {
  if (typeof brief === "string") return brief.trim();
  return [
    `You're calling ${sentence(brief.who)} Your request, and the point of your first sentence: ${sentence(brief.goal)} You're finished when: ${sentence(brief.done)}`,
    group("You know this, and may share it when it helps:", brief.facts.map((f) => `${f.label}: ${f.detail}`)),
    group("Find out:", brief.questions),
    group("You don't know these. If they come up, check, don't guess:", brief.unknowns),
    group("You may agree to this by yourself, but don't say what your limits are:", brief.may_agree) || "Don't agree to anything beyond the request itself without checking.",
    group("Refuse this on the spot, without checking:", brief.must_refuse),
    group("Stop and check first when:", brief.check_when),
    group("PRIVATE. Never say or hint at this:", brief.private),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const briefGoal = (brief: Brief | string) => (typeof brief === "string" ? brief : brief.goal);
