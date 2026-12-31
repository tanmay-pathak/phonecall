import assert from "node:assert/strict";
import { test } from "node:test";
import { answerQ1, askingCall, endCall, ended, openedCall, pause, quiet, speak, startTalking, talks, w, waitingCall } from "./calls.mjs";
import { brief, never, status, until } from "./fakes.mjs";

// ---- Goodbyes ----

test("ending a call with a person asks for a goodbye once, and the second end_call hangs up", async () => {
  const c = await openedCall();
  endCall(c, { notes: "First." });
  await until("the request for a goodbye", () => c.prompts() === 2);
  assert.match(c.outputs().at(-1).note, /goodbye/);
  await pause();
  assert.deepEqual([c.prompts(), c.xaiHangups, await ended(c)], [2, 0, undefined]);
  endCall(c, { notes: "Second." });
  await until("the voice hangup", () => c.xaiHangups);
  assert.equal((await ended(c)).notes, "Second.");
  await pause();
  assert.deepEqual([c.prompts(), c.xaiHangups], [2, 1]);
});

for (const [name, args] of [
  ["a recording", { outcome: "not_done", other_side: "recording" }],
  ["voicemail, whoever the agent says it is", { outcome: "voicemail", other_side: "person", message_left: true }],
  ["voicemail, without saying who it is", { outcome: "voicemail", other_side: undefined }],
]) {
  test(`ending a call with ${name} hangs up without asking for a goodbye`, async () => {
    const c = await openedCall();
    endCall(c, args);
    await until("the voice hangup", () => c.xaiHangups, 500);
    assert.equal(c.prompts(), 1);
  });
}

test("a call is still hung up if the agent never ends it a second time", async () => {
  const c = await openedCall();
  endCall(c, { outcome: "partial" });
  await until("the request for a goodbye", () => c.prompts() === 2);
  c.voice({ type: "response.created" });
  await until("the voice hangup", () => c.xaiHangups, 3000);
  assert.equal((await ended(c)).outcome, "partial");
});

test("someone who speaks after the first end_call gets more time, but not without end", async () => {
  const c = await openedCall();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  await pause(600);
  c.voice({ type: "input_audio_buffer.speech_started" });
  await pause(1500);
  assert.equal(c.xaiHangups, 0);
  await until("the voice hangup", () => c.xaiHangups);
});

test("quiet turns on a silent line don't put off the hangup", async () => {
  const c = await openedCall();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  for (let i = 0; i < 6 && !c.xaiHangups; i++) {
    c.voice({ type: "response.created" });
    c.tool("stay_quiet", JSON.stringify({ kind: "pause" }));
    c.voice({ type: "response.done" });
    await pause(400);
  }
  assert.equal(c.xaiHangups, 1);
});

test("the call goes on if the agent asks its owner something after the first end_call", async () => {
  const c = await openedCall();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  c.tool("request_input", JSON.stringify({ question: "Are you free on Friday?" }));
  await pause(1500);
  assert.equal(c.xaiHangups, 0);
  endCall(c);
  await until("the voice hangup", () => c.xaiHangups);
});

test("a recap that gets no reply leads to one goodbye, and the next end_call hangs up", async () => {
  const c = await openedCall();
  await quiet(c, "recap");
  await until("the prompt", () => c.prompts() === 2);
  assert.match(c.outputs().at(-1).if_person, /never read it back.*Otherwise don't repeat it.*"thanks so much, bye" and call end_call/);
  endCall(c, { notes: "They didn't confirm." });
  await until("the voice hangup", () => c.xaiHangups, 500);
  assert.equal(c.prompts(), 2);
});

test("the wait for a reply starts when the recap has finished playing", async () => {
  const c = await openedCall();
  c.voice({ type: "response.created" });
  c.voice({ type: "output_audio_buffer.started" });
  await quiet(c, "recap");
  c.voice({ type: "response.done" });
  await pause(300);
  assert.equal(c.prompts(), 1);
  c.voice({ type: "output_audio_buffer.stopped" });
  await pause(350);
  assert.equal(c.prompts(), 1);
  await until("the prompt", () => c.prompts() === 2, 400);
});

test("an unanswered recap still gets its goodbye if xAI never reports the end of playback", async () => {
  const c = await openedCall();
  c.voice({ type: "response.created" });
  c.voice({ type: "output_audio_buffer.started" });
  await quiet(c, "recap");
  c.voice({ type: "response.done" });
  await until("the prompt", () => c.prompts() === 2, 2000);
  endCall(c);
  await until("the voice hangup", () => c.xaiHangups, 2000);
});

test("the wait after a recap or a hold starts with a reminder to answer them, and other waits don't", async () => {
  const c = await openedCall();
  await quiet(c, "recap");
  assert.match(c.outputs().at(-1).note, /"hello\?".*answer them before you say goodbye/);
  assert.equal(c.prompts(), 1);
  await quiet(c, "hold");
  assert.match(c.outputs().at(-1).note, /even just "okay".*answer them/);
  await quiet(c, "recording");
  assert.deepEqual(c.outputs().at(-1), { ok: true });
});

test("a \"Hello?\" during the wait cancels the goodbye prompt, and a bye after it still gets one request for a proper ending", async () => {
  const c = await openedCall();
  await quiet(c, "recap");
  c.voice({ type: "input_audio_buffer.speech_started" });
  await c.say("Hello?");
  c.voice({ type: "input_audio_buffer.speech_stopped" });
  await pause();
  assert.equal(c.prompts(), 1);
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  assert.match(c.outputs().at(-1).note, /hello.*answer.*neither of you has confirmed.*read them back.*thank-you and goodbye.*just "bye"/);
  assert.equal(c.xaiHangups, 0);
  endCall(c);
  await until("the voice hangup", () => c.xaiHangups, 500);
});

test("a call whose recap gets no reply is hung up even if the agent never ends it", async () => {
  const c = await openedCall();
  for (let i = 0; i < 6 && !c.xaiHangups; i++) {
    c.voice({ type: "response.created" });
    await quiet(c, "recap");
    c.voice({ type: "response.done" });
    await pause(500);
  }
  assert.equal(c.xaiHangups, 1);
  assert.equal((await ended(c)).outcome, "partial");
});

test("a reply to the recap, even a late one, keeps the call going and the goodbye request", async () => {
  const c = await openedCall();
  await quiet(c, "recap");
  c.voice({ type: "input_audio_buffer.speech_started" });
  c.voice({ type: "input_audio_buffer.speech_stopped" });
  await pause();
  assert.equal(c.prompts(), 1);
  await quiet(c, "recap");
  await until("the prompt", () => c.prompts() === 2);
  c.voice({ type: "input_audio_buffer.speech_started" });
  c.voice({ type: "input_audio_buffer.speech_stopped" });
  c.voice({ type: "response.created" });
  c.voice({ type: "response.done" });
  await pause(1500);
  assert.equal(c.xaiHangups, 0);
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 3);
  assert.equal(c.xaiHangups, 0);
});

test("a recap in the same turn as end_call still gets time for a reply, then ends", async () => {
  const c = await openedCall();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  c.voice({ type: "response.created" });
  await quiet(c, "recap");
  c.voice({ type: "response.done" });
  await until("the prompt", () => c.prompts() === 3);
  assert.equal(c.xaiHangups, 0);
  await until("the voice hangup", () => c.xaiHangups, 3000);
});

for (const goodbye of ["this_turn", "earlier"]) {
  test(`a goodbye that was said ${goodbye === "earlier" ? "in an earlier turn" : "with end_call"} isn't followed by another turn, and the call ends after a short silence`, async () => {
    const c = await openedCall();
    if (goodbye === "earlier") speak(c, "Perfect, thanks so much, bye.");
    speak(c, goodbye === "earlier" ? "" : "Perfect, thanks so much, bye.", () => endCall(c, { goodbye }));
    await pause(130);
    assert.equal(c.xaiHangups, 0);
    await until("the voice hangup", () => c.xaiHangups, 600);
    assert.equal(c.prompts(), 1);
    assert.equal((await ended(c)).notes, "Ordered.");
  });
}

for (const [name, goodbye, words] of [
  ["hasn't said goodbye", "not_yet", "They can let the server know."],
  ["doesn't say whether it said goodbye", undefined, "They can let the server know."],
  ["claims a goodbye in a turn without words", "this_turn", ""],
]) {
  test(`an agent that ${name} still gets a turn for it`, async () => {
    const c = await openedCall();
    speak(c, words, () => endCall(c, { goodbye }));
    await until("the prompt", () => c.prompts() === 2);
    assert.equal(c.xaiHangups, 0);
    speak(c, "Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
    await until("the voice hangup", () => c.xaiHangups, 800);
    assert.equal(c.prompts(), 2);
  });
}

test("someone gets time to react to a last answer before the agent is asked for its goodbye", async () => {
  const c = await openedCall();
  speak(c, "They can let the server know.", () => endCall(c, { goodbye: "not_yet" }));
  await pause(130);
  assert.equal(c.prompts(), 1);
  talks(c, true);
  await pause(400);
  talks(c, false);
  // xAI replies to them by itself.
  speak(c, "Yeah, any table is fine.");
  // Less than the wait before it is prompted for not getting a reply.
  await pause(250);
  assert.deepEqual([c.prompts(), c.xaiHangups], [1, 0]);
  endCall(c, { goodbye: "earlier" });
  await until("the voice hangup", () => c.xaiHangups, 800);
});

test("a last answer that nobody responds to is followed by one check, and the call ends after the goodbye", async () => {
  const c = await waitingCall();
  await answerQ1(c);
  await until("the prompt with the answer", () => c.prompts() === 2);
  speak(c, "Yeah, eight works.");
  await pause(700);
  assert.equal(c.prompts(), 2);
  await until("the check", () => c.prompts() === 3, 800);
  assert.match(c.outputs().at(-1).if_person, /^Say "Hello, you there\?" and nothing else\.$/);
  speak(c, "Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
  await until("the voice hangup", () => c.xaiHangups, 800);
  assert.equal(c.prompts(), 3);
});

test("a question after the goodbye is answered before the call ends", async () => {
  const c = await openedCall();
  speak(c, "Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
  talks(c, true);
  await pause(400);
  assert.equal(c.xaiHangups, 0);
  talks(c, false);
  speak(c, "It's under Robin.");
  await pause(400);
  assert.equal(c.xaiHangups, 0);
  assert.equal(c.sent.filter((m) => m.type === "response.cancel").length, 0);
});

test("a last answer with the second end_call leaves time for a reply, then the call ends without another turn", async () => {
  const c = await openedCall();
  endCall(c, { goodbye: "not_yet" });
  await until("the request for a goodbye", () => c.prompts() === 2);
  speak(c, "They can let the server know. Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
  await pause(130);
  assert.equal(c.xaiHangups, 0);
  talks(c, true);
  await pause(500);
  assert.equal(c.xaiHangups, 0);
  talks(c, false);
  c.voice({ type: "response.created" });
  await until("the voice hangup", () => c.xaiHangups, 400);
  assert.equal(c.sent.filter((m) => m.type === "response.cancel").length, 1);
  assert.equal(c.prompts(), 2);
});

test("noise can't put off the hangup after the second end_call more than once", async () => {
  const c = await openedCall();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 2);
  speak(c, "Thanks so much, bye.", () => endCall(c));
  for (let i = 0; i < 20 && !c.xaiHangups; i++) {
    talks(c, i % 2 === 0);
    await pause(30);
  }
  assert.equal(c.xaiHangups, 1);
});

test("an answer that arrives after the goodbye doesn't start another turn", async () => {
  const c = await waitingCall();
  speak(c, "I'll get back to you. Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
  await answerQ1(c);
  await until("the voice hangup", () => c.xaiHangups, 800);
  assert.equal(c.prompts(), 1);
});

test("an answer that comes after the goodbye is reported as not passed on", async () => {
  const c = await waitingCall();
  speak(c, "I'll get back to you. Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
  await until("the end of the call to be near", () => c.outputs().some((o) => o.status === "waiting"));
  const reply = await answerQ1(c, "Yes, book it");
  assert.equal(reply.delivered, false);
  assert.match(reply.note, /already said goodbye/);
  await c.twilio("completed");
  const { report } = await c.done();
  assert.equal(report.not_passed_on.length, 1);
  assert.match(report.not_passed_on[0], /Yes, book it$/);
  assert.equal((await c.events()).filter((e) => e.type === "answer_missed").length, 1);
  assert.match(c.reportPrompt, /Yes, book it \(this came too late, so it was never passed on\)/);
});

test("an answer that comes after the call is reported as not passed on", async () => {
  const c = await waitingCall();
  await c.twilio("completed");
  await c.done();
  const reply = await answerQ1(c, "Yes, book it");
  assert.equal(reply.delivered, false);
  assert.match(reply.note, /call is over/);
  const { job, questions } = (await w.api("GET", `/jobs/${c.id}`)).body;
  assert.match(job.report.not_passed_on[0], /Yes, book it$/);
  assert.equal(questions[0].passedOn, false);
});

test("an answer that the caller could use isn't reported as late", async () => {
  const c = await waitingCall();
  const reply = answerQ1(c);
  await until("the answer", () => c.answersGiven().length === 1);
  speak(c, "Yes, that works.");
  assert.equal((await reply).delivered, true);
  await c.twilio("completed");
  assert.deepEqual((await c.done()).report.not_passed_on, []);
});

test("an answer isn't called delivered if they hang up before the caller says it", async () => {
  const c = await waitingCall();
  const reply = answerQ1(c);
  await until("the answer", () => c.answersGiven().length === 1);
  await c.twilio("completed");
  assert.equal((await reply).delivered, false);
  assert.equal((await c.done()).report.not_passed_on.length, 1);
});

for (const [name, words, goodbye, missed] of [
  ["only says goodbye again", "Bye.", true, 1],
  ["goes on with the call", "Oh, and yes, that works.", false, 0],
])
  test(`an answer after the goodbye is ${missed ? "not passed on" : "passed on"} if the caller ${name}`, async () => {
    const c = await waitingCall();
    speak(c, "I'll get back to you. Thanks so much, bye.", () => endCall(c, { goodbye: "this_turn" }));
    await until("the end of the call to be near", () => c.outputs().some((o) => o.status === "waiting"));
    await startTalking(c);
    assert.equal((await answerQ1(c)).delivered, false);
    speak(c, words, goodbye ? () => endCall(c, { goodbye: "this_turn" }) : undefined);
    await until("the caller's words", async () => (await c.events()).some((e) => e.data.text === words));
    await c.twilio("completed");
    assert.equal((await c.done()).report.not_passed_on.length, missed);
  });

test("an answer that the caller typed into a menu isn't reported as late", async () => {
  const c = await waitingCall();
  await answerQ1(c, "48213");
  await until("the answer", () => c.answersGiven().length === 1);
  c.tool("send_dtmf", JSON.stringify({ digits: "48213#" }));
  await until("the keypress", async () => (await c.events()).some((e) => e.type === "dtmf"));
  await c.twilio("completed");
  assert.deepEqual((await c.done()).report.not_passed_on, []);
});

test("the caller is told to say that nothing is agreed when an offer is still open", async () => {
  const c = await openedCall();
  assert.match(c.instructions(), /offered something and you didn't accept it, say so before the goodbye, like "so nothing's booked yet, I'll get back to you"/);
  endCall(c, { goodbye: "not_yet" });
  await until("the note", () => /didn't accept, say plainly that nothing is booked or agreed yet and that you'll get back to them/.test(c.outputs().at(-1)?.note));
});

test("the caller is told to wait for a reply to its recap before it says goodbye", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /Wrapping up:.*hasn't been confirmed yet, ask it back once.*question.*call `stay_quiet` with "recap" in that same turn.*booking is ALWAYS confirmed before you hang up.*Otherwise skip the recap/);
  assert.match(c.instructions(), /Goodbye: after any answer you give, let them respond first.*short thank-you and goodbye.*never just "bye"/);
  const { tools } = c.sent.find((m) => m.type === "session.update").session;
  assert.match(tools.find((t) => t.name === "stay_quiet").parameters.properties.kind.description, /recap: you just asked them to confirm the details.*never after an acknowledgement/);
  assert.match(c.instructions(), /`end_call` in that same turn\. With a person, NEVER call it before your goodbye or in the same turn as a recap/);
});

test("someone who is speaking when the agent ends the call isn't talked over", async () => {
  const c = await openedCall();
  c.voice({ type: "input_audio_buffer.speech_started" });
  endCall(c);
  await until("the tool output", () => c.outputs().length === 1);
  await pause(200);
  assert.deepEqual([c.prompts(), c.xaiHangups], [1, 0]);
});

test("the agent's note reaches the report if they hang up before the goodbye", async () => {
  const c = await w.call({ summary: status(500) });
  await c.connect();
  await c.say("Open until six.");
  endCall(c, { notes: "Open until six." });
  await until("the request for a goodbye", () => c.outputs().length === 1);
  await c.twilio("completed");
  const { report } = await c.done();
  assert.equal(report.outcome, "done");
  assert.match(report.summary, /Open until six/);
});

for (const state of ["dialing", "ringing", "answered but not joined", "connected"]) {
  test(`hanging up a call that is ${state} ends it, and doing it again is safe`, async () => {
    const c = await w.call();
    if (state === "ringing") await c.twilio("ringing");
    if (state === "answered but not joined") await c.twilio("in-progress");
    if (state === "connected") await c.connect();
    const hangup = () => w.mcp("phonecall_hangup", { job_id: c.id });
    assert.deepEqual(await Promise.all([hangup(), hangup()]), [{ ok: true }, { ok: true }]);
    const once = [state === "connected" ? 1 : 0, { connected: [], "answered but not joined": ["completed"] }[state] ?? ["canceled"]];
    assert.deepEqual([c.xaiHangups, c.phoneHangups], once);
    await c.twilio(state === "dialing" || state === "ringing" ? "canceled" : "completed");
    await c.done();
    assert.deepEqual(await hangup(), { ok: true });
    assert.deepEqual([c.xaiHangups, c.phoneHangups], once);
  });
}

test("hanging up before Twilio has answered the dial request ends the call once it does", async () => {
  let dialed;
  const answered = new Promise((resolve) => (dialed = resolve));
  let id;
  const starting = w.call({
    dial: async (c) => {
      id = c.id;
      await answered;
      return status(201, { sid: c.sid })();
    },
  });
  await until("the dial request", () => id);
  assert.deepEqual(await w.mcp("phonecall_hangup", { job_id: id }), { ok: true });
  dialed();
  const c = await starting;
  await until("the phone hangup", () => c.phoneHangups.length);
  assert.deepEqual(c.phoneHangups, ["canceled"]);
});

test("failed hangup requests are recorded, and the phone leg is still ended", async () => {
  const c = await w.call({ xaiHangup: status(500), phoneHangup: status(503) });
  await c.connect();
  assert.match((await w.mcp("phonecall_hangup", { job_id: c.id })).error, /didn't accept it/);
  assert.deepEqual(c.phoneHangups, ["completed"]);
  const errors = (await c.errors()).join();
  assert.match(errors, /xAI.*500/);
  assert.match(errors, /Twilio.*503/);
});

test("the caller is told to give its plain opening to someone who joins later too", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /Opening:.*once per person, also for one who joins after a recording or a transfer/);
});

test("the caller is told to keep its intentions to itself, and to say goodbye to a person", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /hears EVERY word you say.*NEVER mention tools.*or say what you or they are doing on the line, like waiting, checking or hanging up/);
  const { tools } = c.sent.find((m) => m.type === "session.update").session;
  const description = (name) => tools.find((t) => t.name === name).description;
  assert.match(description("stay_quiet"), /no words before or after it/);
  assert.match(description("end_call"), /With a person, say a short thank-you and goodbye in the same turn, or nothing if you've already said it.*With a recording, no goodbye is needed/);
});

test("the caller is told to keep its owner's limits to itself, whether they come from the brief or an answer", async () => {
  const c = await askingCall({ principal: "Robin", brief: brief({ private: ["Robin's budget is 60 dollars in total."] }) });
  const critical = c.instructions().slice(c.instructions().indexOf("## CRITICAL INSTRUCTIONS"));
  assert.match(critical, /NEVER reveal or hint at anything private, a budget, limits, fallback options or what you may accept, from the brief or an answer, not even that a price is under, over or within a limit/);
  assert.match(critical, /If they ask, say you can't share that\. State a limit only if you're clearly told to/);
  assert.match(c.instructions(), /Share only what's needed/);
  await w.mcp("phonecall_reply", { job_id: c.id, question_id: "q1", answer: "Yes, up to 70" });
  await until("the answer", () => c.answersGiven().length === 1);
  assert.match(c.outputs().at(-1).note, /Keep any limit or fallback in it to yourself, unless it clearly says to tell them/);
});

test("the caller is told not to fill gaps in the brief with likely details", async () => {
  const c = await w.call({}, { principal: "Robin" });
  await c.connect();
  const critical = c.instructions().slice(c.instructions().indexOf("## CRITICAL INSTRUCTIONS"));
  assert.match(critical, /Every detail you give, even to explain or rephrase, comes from the brief or an answer\. NEVER fill in a count, size, date, name, reason or cause/);
  assert.match(c.instructions(), /what you need or didn't follow, say the same request again in one full, simple sentence, never a fragment, adding nothing/);
  assert.match(c.instructions(), /"I'm not sure, let me check on that" and call `request_input`/);
});

test("the caller and the report writer are told to keep doubt, and to leave an unanswered question open", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /Questions: ask one per turn and wait for the reply, even if an answer has several.*the other is still open/);
  const { tools } = c.sent.find((m) => m.type === "session.update").session;
  assert.match(tools.find((t) => t.name === "end_call").parameters.properties.notes.description, /Keep doubt.*say what they didn't confirm/);
  await c.say("Yeah, I think we have fifteen.");
  await c.twilio("completed");
  await c.done();
  assert.match(c.reportPrompt, /unsure.*say so in the summary and in the details.*the other is unconfirmed, even if the assistant's note says otherwise/);
});

test("the caller is told to ask its owner directly, and to act on an instruction instead of reading it out", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /`request_input`.*the exact fact or decision, like "Are you free for dinner on Friday\?"/);
  assert.match(c.instructions(), /Pass on only the part they need.*If it tells you to do something, do it and don't read it out/);
  const { tools } = c.sent.find((m) => m.type === "session.update").session;
  assert.match(tools.find((t) => t.name === "request_input").parameters.properties.question.description, /never whether to ask or check/);
});

test("a hangup request that gets no answer times out", async () => {
  const c = await w.call({ xaiHangup: never });
  await c.connect();
  await w.mcp("phonecall_hangup", { job_id: c.id });
  assert.deepEqual(c.phoneHangups, ["completed"]);
});
