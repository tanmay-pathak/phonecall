import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { briefText, parseBrief } from "../src/brief.ts";
import { checkReply, tryTime } from "../src/prepare.ts";
import { hidesName } from "../src/prompt.ts";
import { never, preparedAs, startWorker, status } from "./fakes.mjs";

// All of the names, numbers and addresses here are made up.

let w;
before(async () => {
  w = await startWorker();
});
beforeEach(() => {
  w.preparing.answer = preparedAs({});
});
after(async () => {
  await w?.stop();
  assert.deepEqual(w?.unexpected, [], "the Worker made a request that has no fake");
});

const read = (sent) => parseBrief(sent).brief;
const shared = (b) => briefText({ ...b, private: [] });
const FENCE = "Get a quote for a fence.";

// ---- What must stay private ----

test("a list of things not to share stays private as a whole", () => {
  const list = "Do not share the street address, any phone number or email for Robin, his budget, or any other quote he has.";
  const b = read(`Ask Corner Kitchen what a dinner for twelve costs. ${list}`);
  assert.deepEqual([b.goal, b.private], ["Ask Corner Kitchen what a dinner for twelve costs.", [list]]);
});

test("every way to say it keeps its whole list private", () => {
  const things = "the leak, the neighbor or the old contractor";
  for (const start of ["Don't share", "Don’t mention", "Do not say anything about", "Never give them", "Don't tell them about", "Don't reveal", "Do not disclose", "Don't discuss", "Don't bring up", "Don't provide", "Don't volunteer", "Avoid mentioning", "Say nothing about", "Please withhold", "No mention of", "Under no circumstances mention"]) {
    const b = read(`${FENCE} ${start} ${things}.`);
    assert.deepEqual([b.goal, b.private.length], [FENCE, 1], start);
    assert.ok(b.private[0].endsWith(`${things}.`), start);
  }
  for (const whole of ["Keep the leak, the neighbor and the budget private.", "The leak, the neighbor, and the budget are not to be shared.", "They shouldn't know about the leak, the neighbor or the budget."]) assert.deepEqual([read(`${FENCE} ${whole}`).goal, read(`${FENCE} ${whole}`).private], [FENCE, [whole]]);
});

test("a request beside something private stays a request", () => {
  for (const [text, goal, secret] of [
    ["Order a cake for Friday, don't mention the budget.", "Order a cake for Friday", /budget/],
    ["Order a cake for Friday, it's for Morgan, keep that quiet.", "Order a cake for Friday", /Morgan/],
    ["Order lunch. Don't mention the party or the guests, but do tell them I'm allergic to nuts.", "Order lunch. Do tell them I'm allergic to nuts.", /party or the guests/],
    ["Tell them the visit is off and don't mention the leak or the budget.", "Tell them the visit is off", /leak or the budget/],
    ["Ask them for a quote and please don't mention Morgan, the leak, or the budget.", "Ask them for a quote", /Morgan, the leak, or the budget/],
    ["Without mentioning the move, ask if they rent vans.", "Ask if they rent vans.", /move/],
  ]) {
    const b = read(text);
    assert.equal(b.goal, goal);
    assert.match(b.private.join(), secret);
  }
});

test("the value of something private is taken out wherever it stands", () => {
  const address = read("Get a quote for a fence at 12 Elm Street, about 40 feet long. Don't give out the address.");
  assert.equal(address.goal, "Get a quote for a fence, about 40 feet long.");
  assert.match(address.private.join(), /12 Elm Street/);
  for (const [value, kind] of [["The address is 12 Elm Street.", "address"], ["Robin's number is 415-555-0123.", "phone number"], ["You can reach Robin at robin@example.com.", "email"], ["We can spend $4,000.", "budget"]]) {
    const b = read(`${FENCE} ${value} Don't share the ${kind}.`);
    assert.equal(b.goal, FENCE, kind);
    assert.ok(b.private.includes(value), kind);
  }
  assert.match(read(`${FENCE} The address is 12 Elm Street.`).goal, /12 Elm Street/, "nothing said that it's private");
});

test("whatever is named as private is taken out where the text tells it", () => {
  for (const [told, order] of [
    ["The gate code is 4821.", "Don't share the gate code."],
    ["The alarm has been off since May.", "Never mention the dog or the alarm."],
    ["The house is at 12 Elm Street.", "Only give the city, not the address."],
    ["The tenant moves out in June.", "Keep the tenant private."],
  ]) {
    const b = read(`${FENCE} ${told} ${order}`);
    assert.deepEqual([b.goal, b.private.toSorted()], [FENCE, [told, order].toSorted()], told);
  }
  const inRequest = read("Get a quote for a fence, the gate code is 4821. Don't share the gate code.");
  assert.equal(inRequest.goal, "Get a quote for a fence");
  assert.match(inRequest.private.join(), /4821/);
  const facts = read({ goal: FENCE, facts: [{ label: "Gate code", detail: "4821" }, { label: "Size", detail: "40 feet" }], private: ["Don't share the gate code"] });
  assert.deepEqual(facts.facts, [{ label: "Size", detail: "40 feet" }]);
  assert.equal(read("Get a quote for a fence, gate code 4821. Don't share the gate code.").goal, "Get a quote for a fence");
  assert.equal(read(`${FENCE} Order number: 4821. Don't share the order number.`).goal, FENCE);
  assert.equal(read(`${FENCE} The house is at 12 Elm Street and has a big yard. Don't share the address.`).goal, FENCE, "no broken sentence is left");
  for (const open of ["Just tell them it's the front gate, not the back.", "Don't forget to ask about delivery or mention the slope."]) assert.deepEqual(read(`${FENCE} ${open}`).private, [], open);
  assert.match(read(`${FENCE} It's 40 feet long. Don't share the gate code.`).goal, /40 feet long/);
});

test("one sentence that refuses some things and keeps others private does both", () => {
  const list = "Do not book, agree to a visit, give payment details or share personal information.";
  const b = read(`${FENCE} ${list}`);
  assert.deepEqual([b.goal, b.private, b.must_refuse], [FENCE, [list], [list]]);
});

test("a name is hidden when a list of private things includes it, not when only its details are private", () => {
  for (const text of ["Don't share the address for Robin or his name", "Don't share Robin's address or his name", "Don't share Robin's budget or say it's for Robin", "Do not mention Robin"]) assert.equal(hidesName(text, "Robin"), true, text);
  for (const text of ["Don't share any email for Robin", "Don't share Robin's budget"]) assert.equal(hidesName(text, "Robin"), false, text);
});

test("a secret in any field is moved, with or without the model", () => {
  const b = read({ goal: "Order a cake for Saturday, don't tell them it's for Morgan.", facts: [{ label: "Budget", detail: "60 dollars, don't tell them" }, { label: "Size", detail: "small" }], questions: ["The price. Don't mention that we compare prices."] });
  assert.deepEqual([b.goal, b.facts, b.questions], ["Order a cake for Saturday", [{ label: "Size", detail: "small" }], ["The price."]]);
  assert.match(b.private.join(), /Morgan.*60 dollars.*compare prices/);
});

test("what the other side should hear isn't taken for a secret", () => {
  for (const text of ["Ask Corner Garage not to share my number with anyone.", "Tell them I don't want to give my email, but they can text me.", "Ask why they didn't tell Robin about the fee."]) assert.deepEqual([read(text).goal, read(text).private], [text, []]);
  const b = read("Ask if the budget option is still $40. Don't mention my budget.");
  assert.deepEqual([b.goal, b.private], ["Ask if the budget option is still $40.", ["Don't mention my budget."]]);
});

test("a private field that says not to share a kind of detail covers the facts and the goal", () => {
  const b = read({ goal: "Get a quote for a fence at 12 Elm Street.", facts: [{ label: "Address", detail: "12 Elm Street" }, { label: "Size", detail: "40 feet" }], private: ["Don't share the address"] });
  assert.doesNotMatch(shared(b), /Elm/);
  assert.deepEqual(b.facts, [{ label: "Size", detail: "40 feet" }]);
});

// ---- Refusals ----

test("a list of refusals stays whole, and never becomes a request or a permission", () => {
  for (const list of ["Don't agree to a deposit, book anything, or pay.", "Never pay, sign, or agree to a fee, any time after 8, or a contract."]) {
    const b = read(`${FENCE} ${list}`);
    assert.deepEqual([b.goal, b.must_refuse, b.may_agree], [FENCE, [list], []]);
  }
  assert.equal(read("Do not commit to anything; get the price of a fence.").goal, "Get the price of a fence.");
});

test("a model can't take a part out of a sentence with a not", () => {
  const text = `${FENCE} We don't need siding, gutters or paint.`;
  const b = checkReply({ goal: FENCE, facts: [{ label: "Item", detail: "gutters", quote: "gutters" }], questions: [{ text: "Price for gutters", quote: "gutters" }], may_agree: [{ quote: "gutters" }] }, text, parseBrief(text));
  assert.ok([...b.facts.map((f) => f.detail), ...b.questions, b.goal].every((part) => !/gutters/.test(part) || /don't need siding, gutters or paint/.test(part)));
  assert.deepEqual([b.questions, b.may_agree], [[], []]);
  const secret = checkReply({ goal: FENCE, private: [{ quote: "gutters" }] }, text, parseBrief(text));
  assert.deepEqual(secret.private, ["We don't need siding, gutters or paint."]);
});

// ---- Long texts ----

const LINES = `**Goal:** Get a rough price to insulate and drywall a two-car garage.

# Facts you may share:
- Size: about 400 square feet
- The walls are open studs, and the ceiling is 9 feet high.
* The address is 12 Elm Street.
- Morgan will be there to open the door.

FIND OUT
1. What the work costs, with materials
2. How soon they can start

Limits: Weekdays only. Don't agree to a deposit, book anything, or pay.
May agree: a site visit on Tuesday after 3
Check first: they want photos of the wiring

Don’t share:
- the street address, any phone number
- his budget of $4,000, or the quote from Pine Street Drywall

Done when they gave a price range and a start date.`;
const PARAGRAPH =
  "Get a rough price to insulate and drywall a two-car garage. Facts you may share: Size: about 400 square feet. The walls are open studs, and the ceiling is 9 feet high. The address is 12 Elm Street. Morgan will be there to open the door. Find out: What the work costs, with materials. How soon they can start. Limits: Weekdays only. Don't agree to a deposit, book anything, or pay. May agree: a site visit on Tuesday after 3. Check first: they want photos of the wiring. Don't share: the street address, any phone number, his budget of $4,000, or the quote from Pine Street Drywall. Done when they gave a price range and a start date.";
const STORY = [
  "Call Corner Kitchen about a dinner for twelve on 5 March at 7.",
  "Robin is hosting it for the whole team, and most of them come straight from work.",
  "The team finished a long project in February, and this is the first evening that suits all of them.",
  "Two of them can't eat nuts, and one of them doesn't eat meat or fish.",
  "They need a private room with a door, not a long table in the main hall, because there will be a short talk.",
  "The talk takes about 15 minutes and needs a power socket near the wall.",
  "The last dinner there was in October, for 9 people, and everyone liked the soup and the bread.",
  "Morgan arrives around 6:30 to put name cards on the table and to check the screen.",
  "The group will order from the menu, and drinks are paid separately by each guest.",
  "Three guests come by bike, so a place to lock up the bikes would help.",
  "One guest uses a wheelchair, so the room should be on the ground floor or near a lift.",
  "Coats and bags take up a lot of space, and a rack in the room would be useful.",
  "The evening should end by 10, since many of them take the last train home.",
  "Don't mention the budget of $900, the name of the project, or the other restaurant they looked at.",
  "Don't agree to a deposit, book anything extra, or pay by card.",
  "Any time from 6 to 8 is fine.",
  "Ask if they can print a small menu for each guest, and what the room costs for one evening.",
  "The dessert can be simple, like fruit or ice cream, and coffee afterwards is welcome.",
  "Music isn't needed, and the lights shouldn't be too low, so that people can read their cards.",
  "If the room is taken, the week after would suit them as well, on the same day of the week.",
  "The staff there were kind last time, and the team would be happy to come back.",
  "A quiet corner is a good second choice.",
  "Robin was there in the summer too, and still talks about the lemon cake that came with the coffee.",
  "The street gets busy in the evening, so most of the guests will walk over from the station together.",
  "Nobody has a birthday that day, so there is no need for candles.",
].join(" ");

// `parts` are the numbers, names and refusals of each text, and `secret` is what may stand only under private.
const TEXTS = [
  ["headings on their own lines", LINES, ["400", "9 feet", "12 Elm Street", "Morgan", "Tuesday after 3", "$4,000", "Pine Street Drywall", "Weekdays only", "Don't agree to a deposit, book anything, or pay", "photos of the wiring"], /Elm|4,000|Pine Street|phone number/, 600],
  ["headings in one paragraph", PARAGRAPH, ["400", "9 feet", "12 Elm Street", "Morgan", "Tuesday after 3", "$4,000", "Pine Street Drywall", "Weekdays only", "Don't agree to a deposit, book anything, or pay", "photos of the wiring"], /Elm|4,000|Pine Street|phone number/, 600],
  ["2,000 characters without headings", STORY, ["Corner Kitchen", "twelve", "5 March", "Robin", "February", "can't eat nuts", "15 minutes", "October", "9 people", "Morgan", "6:30", "wheelchair", "end by 10", "$900", "not a long table", "Don't agree to a deposit, book anything extra, or pay by card", "Any time from 6 to 8"], /900|name of the project|other restaurant/, 1950],
];

for (const [name, text, parts, secret, length] of TEXTS) {
  test(`a text with ${name} gets a short goal and loses nothing, whatever the model does`, () => {
    assert.ok(text.length >= length, `${text.length}`);
    const parsed = parseBrief(text);
    const goal = parsed.brief.goal.replace(/\.$/, "");
    const facts = [{ label: "Budget", detail: "$900", quote: "$900" }, { label: "Budget", detail: "$4,000", quote: "$4,000" }];
    for (const [situation, b] of [
      ["no model", parsed.brief],
      ["a good reply", checkReply({ goal, facts: [{ label: "Name", detail: "Morgan", quote: "Morgan" }] }, text, parsed)],
      ["a made-up goal", checkReply({ goal: "Book a table for Kim on Sunday at 9", facts }, text, parsed)],
    ]) {
      const all = briefText(b);
      for (const part of parts) assert.ok(all.includes(part), `${situation} lost: ${part}`);
      assert.ok(b.goal.length <= 160 && !/[.?!]\s/.test(b.goal), `${situation}: ${b.goal}`);
      assert.doesNotMatch(shared(b), secret, situation);
      assert.doesNotMatch(all, /Kim|Sunday|Facts you may|Limits:|Done when|Find out:.*Find out:|\. \.|,,|:\./, situation);
      assert.equal(new Set(b.facts.map((f) => f.detail)).size, b.facts.length, `${situation} repeats a fact`);
      assert.ok(!b.must_refuse.some((item) => /weekdays/i.test(item)), situation);
    }
  });
}

test("headings sort a text into the fields", () => {
  for (const text of [LINES, PARAGRAPH]) {
    const b = read(text);
    assert.deepEqual(b.questions.map((q) => q.replace(/\.$/, "")), ["What the work costs, with materials", "How soon they can start"]);
    assert.deepEqual(b.facts.map((f) => f.label), ["Size", "Detail", "Detail", "Limit"]);
    assert.deepEqual([b.done, b.may_agree.length, b.must_refuse.length, b.check_when.length], ["they gave a price range and a start date.", 1, 1, 1]);
  }
  assert.equal(read("Find out when they close.").goal, "Find out when they close.");
});

test("a long goal that is sent as a field is shortened too", () => {
  const b = read({ goal: STORY });
  assert.equal(b.goal, "Call Corner Kitchen about a dinner for twelve on 5 March at 7.");
  assert.doesNotMatch(shared(b), /900/);
});

// ---- Words in place of a name ----

test("words in place of a name never reach the caller, and there is a warning", () => {
  for (const sent of [
    "Get a price for a brake job for a customer.",
    "I'm calling for a customer. Get a price for a brake job.",
    "Get a price for a brake job on behalf of my client.",
    "Get a price for a brake job. Say you're calling for a customer.",
    "Get a price for a brake job. Don't give a customer name; if they ask, say you're just checking for a customer.",
    { goal: "Get a price for a brake job for a customer.", facts: [{ label: "Calling for", detail: "a customer" }] },
    { goal: "Get a price for a brake job.", private: ["Say you're calling for a customer"] },
  ]) {
    const { brief: b, warnings } = parseBrief(sent);
    assert.equal(b.goal, "Get a price for a brake job.");
    assert.doesNotMatch(briefText(b), /for a customer|client|if they ask|; ?$|\. \./m);
    assert.match(warnings.join(), /real name in "for", or leave it out/);
  }
  assert.deepEqual(read("Get a price. Don't give a customer name; if they ask, say you're just checking for a customer.").private, ["Don't give a customer name."]);
  for (const real of ["Ask about a refund for a customer who lost a receipt.", "Book a room for a client dinner on Friday."]) assert.deepEqual([read(real).goal, parseBrief(real).warnings], [real, []]);
});

// ---- Time and requests ----

test("a try gets more time for a longer input, and all tries together get 10 seconds", () => {
  assert.ok(tryTime(0) >= 4000 && tryTime(2000) > tryTime(100) && tryTime(4500) > tryTime(2000));
  assert.equal(tryTime(50_000), 10_000);
  for (const length of [0, 2000, 4500, 8000]) assert.ok(tryTime(length) + tryTime(length, tryTime(length)) <= 10_000);
  assert.equal(tryTime(100, 300), 9_700, "a quick failure leaves the rest");
  assert.equal(tryTime(100, 9_500), 0, "too little is left");
});

test("a timeout is tried again only if enough time is left, and a quick failure always is", async () => {
  const tries = async (brief, answer) => {
    w.preparing.answer = answer;
    const start = w.preparing.requests.length;
    const { body } = await w.api("POST", "/brief/check", { brief });
    assert.match(body.warnings.join(), /couldn't be prepared/);
    return w.preparing.requests.length - start;
  };
  const long = `${STORY} ${STORY} ${STORY}`.slice(0, 7000);
  assert.deepEqual([await tries(FENCE, never), await tries(long, never), await tries(long, status(500))], [2, 1, 2]);
});

test("a complete object of 4,500 characters makes no request, and still gets what code does", async () => {
  const facts = Array.from({ length: 45 }, (_, i) => ({ label: `Room ${i + 1}`, detail: `about ${100 + i} square feet, with two windows, a wooden floor and one door` }));
  const sent = { who: "Pine Street Drywall", goal: "Get a price for the drywall, don't tell them about the other quote.", facts, questions: ["What it costs"], must_refuse: [] };
  assert.ok(JSON.stringify(sent).length >= 4500, `${JSON.stringify(sent).length}`);
  const start = w.preparing.requests.length;
  const c = await w.call({}, { brief: sent });
  assert.equal(w.preparing.requests.length, start);
  assert.equal(c.started.body.warnings, undefined);
  const { brief: b } = await c.stub.storedJob();
  assert.deepEqual([b.goal, b.facts, b.private], ["Get a price for the drywall", facts, ["don't tell them about the other quote."]]);
  const { must_refuse: _none, ...partial } = sent;
  await w.api("POST", "/brief/check", { brief: partial });
  assert.equal(w.preparing.requests.length, start + 1, "without a word on limits it isn't complete");
});
