import assert from "node:assert/strict";
import { test } from "node:test";
import { cli, endCall, ended, openedCall, pause, w } from "./calls.mjs";
import { brief, briefFile, never, Response, status, until } from "./fakes.mjs";

// ---- Voice session ----

test("losing the voice session ends the phone leg through Twilio, once", async () => {
  const c = await w.call();
  await c.connect();
  c.ws.close(1011, "internal error");
  await until("the phone hangup", () => c.phoneHangups.length, 6000);
  assert.deepEqual(c.phoneHangups, ["completed"]);
  assert.match((await c.errors()).join(), /voice session/i);
  await c.twilio("completed");
  await c.done();
  assert.deepEqual([c.phoneHangups.length, c.xaiHangups], [1, 0]);
});

test("a restart during a live call ends the phone leg", async () => {
  const c = await w.call();
  await c.connect();
  await c.restart();
  await c.watch();
  await until("the phone hangup", () => c.phoneHangups.length, 6000);
});

test("failing to join the voice session ends the phone leg", async () => {
  const c = await w.call({ voice: status(503) });
  await c.answer();
  await until("the phone hangup", () => c.phoneHangups.length);
  assert.match((await c.errors()).join(), /503/);
});

test("an answered call that the voice agent never joins is hung up", async () => {
  const c = await w.call();
  await c.twilio("in-progress");
  await c.stub.fireAlarm();
  await until("the check", async () => (await c.stub.alarmAt()) > Date.now() + 1000);
  assert.deepEqual(c.phoneHangups, [], "it was hung up before the agent had time to join");
  await c.stub.storeJob({ ...(await c.stub.storedJob()), answeredAt: Date.now() - 60_000 });
  await c.restart();
  await c.stub.fireAlarm();
  await until("the phone hangup", () => c.phoneHangups.length);
});

test("a hangup for a call that Twilio says is already over finishes it", async () => {
  const c = await w.call({ phoneHangup: status(400, { code: 21220 }) });
  await c.connect();
  c.ws.close(1011);
  await until("the hangup", async () => (await c.stub.storedJob()).phoneEnded, 6000);
  await c.stub.fireAlarm();
  await c.done();
  assert.equal(c.phoneHangups.length, 1);
});

test("a voice session that never connects ends the phone leg", async () => {
  const c = await w.call({ voice: never });
  await c.answer();
  await until("the Worker to be connecting", async () => (await c.stub.storedJob()).xaiCallId);
  await c.stub.fireAlarm();
  await until("the phone hangup", () => c.phoneHangups.length);
});

test("a failed phone hangup is tried again, and the call finishes without a final callback", async () => {
  let attempts = 0;
  const c = await w.call({ phoneHangup: () => status(++attempts === 1 ? 500 : 200)() });
  await c.connect();
  c.ws.close(1011);
  await until("the first hangup", () => attempts === 1, 6000);
  await until("the error", async () => (await c.errors()).some((e) => /Twilio.*500/.test(e)));
  await c.stub.fireAlarm();
  await until("the second hangup", async () => (await c.stub.storedJob()).phoneEnded);
  await c.stub.fireAlarm();
  await c.done();
  assert.equal(attempts, 2);
});

test("a healthy call is left alone by the alarm", async () => {
  const c = await w.call();
  await c.connect();
  await c.stub.fireAlarm();
  await until("the next check", async () => (await c.stub.alarmAt()) > Date.now() + 1000);
  assert.deepEqual([(await c.watch()).status, c.phoneHangups, c.xaiHangups], ["connected", [], 0]);
});

test("a callee who picks up while the call is being canceled is hung up", async () => {
  const c = await w.call({
    phoneHangup: async (c) => {
      if (c.phoneHangups.length === 1) await c.twilio("in-progress");
      return status(200)();
    },
  });
  await c.twilio("ringing");
  await w.mcp("phonecall_hangup", { job_id: c.id });
  assert.deepEqual(c.phoneHangups, ["canceled", "completed"]);
});

test("a call answered after its dial request failed is hung up, even if Twilio had reported it before", async () => {
  const c = await w.call({
    dial: async (c) => {
      await c.twilio("initiated");
      return status(500)();
    },
    phoneHangup: (c) => status(c.phoneHangups.length === 1 ? 500 : 200)(),
  });
  await c.done();
  await c.twilio("in-progress");
  assert.deepEqual(c.phoneHangups, ["canceled", "completed"]);
});

test("a voice session that closes before the hangup request returns isn't reported as lost", async () => {
  const c = await w.call({
    xaiHangup: async (c) => {
      c.ws.close(1000);
      await until("the close", async () => (await c.events()).some((e) => e.data.status === "voice_session_closed"));
      await c.stub.fireAlarm();
      await new Promise((resolve) => setTimeout(resolve, 200));
      return status(200)();
    },
  });
  await c.connect();
  await w.mcp("phonecall_hangup", { job_id: c.id });
  assert.deepEqual(await c.errors(), []);
});

test("a second webhook for the same call doesn't join it twice", async () => {
  const c = await w.call();
  await c.connect();
  const { ws } = c;
  await c.answer();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(c.ws, ws);
});

test("the other side hanging up doesn't trigger a hangup", async () => {
  const c = await w.call();
  await c.connect();
  c.ws.close(1000);
  await until("the close", async () => (await c.events()).some((e) => e.data.status === "voice_session_closed"));
  await c.twilio("completed");
  await c.done();
  await new Promise((resolve) => setTimeout(resolve, 3500));
  assert.deepEqual([c.phoneHangups, c.xaiHangups], [[], 0]);
  assert.deepEqual(await c.errors(), []);
});

test("the agent saying goodbye hangs up once", async () => {
  const c = await w.call();
  await c.connect();
  endCall(c);
  await until("the request for a goodbye", () => c.prompts() === 1);
  endCall(c);
  c.voice({ type: "response.done" });
  await until("the voice hangup", () => c.xaiHangups);
  c.ws.close(1000);
  await c.twilio("completed");
  await c.done();
  await new Promise((resolve) => setTimeout(resolve, 3500));
  assert.deepEqual([c.phoneHangups, c.xaiHangups], [[], 1]);
  assert.deepEqual(await c.errors(), []);
});

test("the hangup waits until the agent's last words have played", async () => {
  const c = await w.call();
  await c.connect();
  c.voice({ type: "output_audio_buffer.started" });
  c.voice({ type: "response.output_audio_transcript.done", transcript: "Call 415-555-0123." });
  c.tool("end_call", JSON.stringify({ outcome: "voicemail", notes: "", message_left: true }));
  c.voice({ type: "response.done" });
  await pause(400);
  assert.equal(c.xaiHangups, 0);
  c.voice({ type: "output_audio_buffer.stopped" });
  await until("the voice hangup", () => c.xaiHangups, 300);
  await pause(1000);
  assert.equal(c.xaiHangups, 1);
});

test("the call still ends if xAI never says that playback finished", async () => {
  const c = await w.call();
  await c.connect();
  c.voice({ type: "output_audio_buffer.started" });
  endCall(c, { other_side: "recording" });
  c.voice({ type: "response.done" });
  await until("the voice hangup", () => c.xaiHangups);
});

test("ending the call again after the hangup started keeps the outcome and hangs up once", async () => {
  const c = await w.call({ summary: status(500) });
  await c.connect();
  await c.say("All set, bye.");
  endCall(c);
  endCall(c);
  endCall(c, { outcome: "not_done", notes: "Third." });
  await until("every output", () => c.outputs().length === 3);
  await until("the voice hangup", () => c.xaiHangups);
  await c.twilio("completed");
  const { report } = await c.done();
  assert.equal(report.outcome, "done");
  assert.match(report.summary, /Ordered/);
  assert.equal((await c.events()).filter((e) => e.type === "end_call").length, 1);
  assert.equal(c.xaiHangups, 1);
});

// ---- Joining ----

test("the log times the answer, the voice session and the first audio once each", async () => {
  const c = await w.call();
  await c.connect();
  await c.twilio("in-progress");
  for (let i = 0; i < 2; i++) {
    c.voice({ type: "session.updated", session: {} });
    c.voice({ type: "input_audio_buffer.speech_started" });
    c.voice({ type: "output_audio_buffer.started" });
  }
  await c.say("Hello?");
  const timed = (await c.events()).filter((e) => e.type === "debug" && e.data.timing);
  assert.deepEqual(timed.map((e) => e.data.timing), ["answered", "voice_session_ready", "first_speech_heard", "first_audio_played"]);
  assert.equal(timed[0].data.ms_since_answer, 0);
  for (const e of timed) assert.ok(e.data.ms_since_answer >= 0 && e.data.ms_since_answer < 10_000);
});

test("the voice session is timed even if xAI joins before Twilio reports the answer", async () => {
  const c = await w.call();
  await c.sipLeg(c.xaiCallId, "X-Job-Id");
  await until("the voice session", () => c.ws);
  c.voice({ type: "session.updated", session: {} });
  const ready = await until("the timing", async () => (await c.events()).find((e) => e.data.timing === "voice_session_ready"));
  assert.equal(ready.data.ms_since_answer, null);
});

test("the caller is told to give its name and reason once if it joins partway through call screening", async () => {
  const c = await w.call();
  await c.connect();
  assert.match(c.instructions(), /Call screening.*join partway.*haven't given your name and reason, give them once/);
});

// ---- Voicemail ----

const GREETING = "Hi, you've reached Bright Smile. Please leave a message after the beep.";

for (const [name, fields, error] of [
  ["an unknown action", { voicemail: "text" }, /hangup or message/],
  ["an action that isn't text", { voicemail: true }, /hangup or message/],
  ["a blank message", { voicemail_message: "  " }, /must be text/],
  ["a message that isn't text", { voicemail_message: 5 }, /must be text/],
  ["a message that is too long", { voicemail_message: "x".repeat(1001) }, /too long/],
  ["a message together with hangup", { voicemail: "hangup", voicemail_message: "Hi." }, /can't be used/],
]) {
  test(`${name} for voicemail is rejected before dialing`, async () => {
    const { dials } = w;
    const input = { to: "+14155550123", brief: brief(), ...fields };
    const http = await w.api("POST", "/jobs", input);
    assert.equal(http.status, 400);
    assert.match(http.body.error, error);
    assert.match((await w.mcp("phonecall_start", input)).error, error);
    assert.equal(w.dials, dials);
  });
}

test("the CLI passes the voicemail options on", async () => {
  const { dials } = w;
  const bad = await cli("call", "+14155550123", "--brief-file", briefFile(brief()), "--voicemail", "hangup", "--voicemail-message", "Hi.");
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /can't be used/);
  assert.equal(w.dials, dials);

  const c = w.expectCall();
  const good = await cli("call", "+14155550123", "--brief-file", briefFile(c.brief), "--voicemail-message", "Please call Robin back.");
  assert.equal(JSON.parse(good.stdout).job_id, c.id);
  await c.connect();
  assert.match(c.instructions(), /exactly these words.*"Please call Robin back\."/);
});

test("the voicemail choice reaches the voice agent", async () => {
  const instructions = async (options) => {
    const c = await w.call({}, options);
    await c.connect();
    return c.instructions();
  };
  const unset = await instructions();
  assert.match(unset, /NEVER leave a message, even if the brief asks for one/);
  assert.match(await instructions({ voicemail: "hangup" }), /NEVER leave a message/);
  const fromBrief = await instructions({ voicemail: "message" });
  assert.match(fromBrief, /leave a message.*only from what you may share/);
  assert.doesNotMatch(fromBrief, /unless the brief asks/);
  assert.match(await instructions({ voicemail: "message", voicemail_message: "Hi, Robin called." }), /exactly these words.*"Hi, Robin called\."/);
});

const voicemailSummary = (fields) => () => Response.json({ choices: [{ message: { content: JSON.stringify({ outcome: "voicemail", summary: "Voicemail.", ...fields }) } }] });

for (const [name, { reply, spoke = true, claimed = true }, expected] of [
  ["comes from the summary", { reply: voicemailSummary({ message_left: true }), claimed: false }, true],
  ["comes from the summary when the agent claims otherwise", { reply: voicemailSummary({ message_left: false }) }, false],
  ["comes from the agent when the summary fails", { reply: status(500) }, true],
  ["is false when the agent never spoke", { reply: voicemailSummary({ message_left: true }), spoke: false }, false],
  ["is false when the agent never spoke and the summary fails", { reply: status(500), spoke: false }, false],
  ["is left out when nobody knows", { reply: status(500), claimed: null }, undefined],
  ["is left out for other outcomes", { reply: voicemailSummary({ outcome: "done", message_left: true }) }, undefined],
]) {
  test(`whether a voicemail message was left ${name}`, async () => {
    const c = await w.call({ summary: reply });
    await c.connect();
    await c.say(GREETING);
    if (spoke) c.voice({ type: "response.output_audio_transcript.done", transcript: "Please call Robin back." });
    c.tool("end_call", JSON.stringify({ outcome: "voicemail", notes: "Voicemail.", message_left: claimed }));
    await until("the end of the call", async () => (await c.events()).some((e) => e.type === "end_call"));
    await c.twilio("completed");
    assert.equal((await c.done()).report.message_left, expected);
    const line = `agent hung up: voicemail${{ true: ", left a message", false: ", no message left" }[claimed] ?? ""}`;
    const { progress } = await w.mcp("phonecall_watch", { job_id: c.id });
    assert.equal(progress.find((l) => l.includes("hung up")), `· ${line}`);
    assert.ok((await cli("watch", c.id)).stderr.includes(`${line} (Voicemail.)`));
  });
}

// ---- Simulated calls ----

async function simulatedCall() {
  const c = await w.call({}, { to: undefined, simulate: "You are a phone menu. Say: press 1 for orders." });
  assert.equal(c.started.status, 201);
  await c.connectSim();
  return c;
}

async function simQuiet(c, args) {
  const outputs = () => c.simSent.filter((m) => m.item?.type === "function_call_output").length;
  const before = outputs();
  c.sim({ type: "response.function_call_arguments.done", name: "stay_quiet", call_id: "sim-tool", arguments: JSON.stringify(args) });
  await until("the tool output", () => outputs() > before);
}

test("a simulated callee gets its persona, and both sides join the call", async () => {
  const c = await simulatedCall();
  await c.connect();
  const { session } = c.simSent.find((m) => m.type === "session.update");
  assert.match(session.instructions, /You are a phone menu\. Say: press 1 for orders\./);
  assert.deepEqual(session.tools.map((t) => t.name), ["stay_quiet"]);
  assert.doesNotMatch(c.instructions(), /press 1 for orders/);
  await c.twilio("completed");
  await c.done();
});

test("a simulated callee that stays quiet speaks again only if it said when", async () => {
  const c = await simulatedCall();
  await simQuiet(c, {});
  await pause(300);
  assert.equal(c.simPrompts(), 1);
  await simQuiet(c, { seconds: 10 });
  await pause(200);
  assert.equal(c.simPrompts(), 1);
  await until("the next turn", () => c.simPrompts() === 2);
  await pause();
  assert.equal(c.simPrompts(), 2);
});

test("a simulated callee's pause starts after its line has played, and lasts a minute at most", async () => {
  const c = await simulatedCall();
  c.sim({ type: "response.output_audio_transcript.done", transcript: "x".repeat(200) }); // 14 seconds of speech
  await simQuiet(c, { seconds: 1 });
  await pause(400);
  assert.equal(c.simPrompts(), 1);
  await until("the next turn", () => c.simPrompts() === 2);
  await simQuiet(c, { seconds: 3600 });
  await until("the turn after the longest pause", () => c.simPrompts() === 3);
});

test("a simulated callee's pause ends when it speaks sooner or the call ends", async () => {
  const c = await simulatedCall();
  await simQuiet(c, { seconds: 5 });
  c.sim({ type: "response.created" });
  await pause();
  assert.equal(c.simPrompts(), 1);
  await simQuiet(c, { seconds: 5 });
  await c.twilio("completed");
  await c.done();
  await pause();
  assert.equal(c.simPrompts(), 1);
});

// ---- Keypad ----

test("keypad presses are readable in the MCP log and the CLI, whatever shape xAI sends", async () => {
  const c = await w.call();
  await c.connect();
  const shapes = ['{"digits":"12#"}', '{"digit":0}', '{"keys":["1","*"]}', '"07"', "#", '{"digits":""}', "{}", "null", '{"other":"x"}', '{"duration_ms":250}', ""];
  for (const args of shapes) c.tool("send_dtmf", args);
  await until("the presses", async () => (await c.events()).filter((e) => e.type === "dtmf").length === shapes.length);
  await c.twilio("completed");
  await c.done();
  const expected = ["12#", "0", "1*", "07", "#", ...Array(6).fill("unknown keys")].map((k) => `# pressed ${k}`);
  const { progress } = await w.mcp("phonecall_watch", { job_id: c.id });
  assert.deepEqual(progress.filter((l) => l.startsWith("#")), expected);
  const { stderr } = await cli("watch", c.id);
  assert.deepEqual(stderr.split("\n").filter((l) => l.includes("# pressed")).map((l) => l.slice(l.indexOf("#"))), expected);
  const setup = c.sent.find((m) => m.type === "session.update");
  assert.deepEqual(setup.session.tools.find((t) => t.name === "send_dtmf"), { type: "function", name: "send_dtmf" });
});

const MENU = "For orders, press 1. For hours, press 2.";

async function press(c, digits) {
  const presses = async () => (await c.events()).filter((e) => e.type === "dtmf").length;
  const before = await presses();
  c.tool("send_dtmf", JSON.stringify({ digits }));
  await until("the press", async () => (await presses()) > before);
}

test("the fourth press answering the same menu prompt ends the call", async () => {
  const c = await openedCall();
  for (const parts of [[MENU], [MENU.toLowerCase()], ["For orders, press 1.", "For hours, press 2."]]) {
    for (const part of parts) await c.say(part);
    await press(c, "3");
  }
  assert.equal(await ended(c), undefined);
  await c.say(MENU);
  await press(c, "0");
  assert.deepEqual(await ended(c), { outcome: "not_done", notes: "The phone menu kept repeating the same prompt." });
  await until("the voice hangup", () => c.xaiHangups);
});

test("a menu that keeps rejecting the choice ends the call", async () => {
  const c = await openedCall();
  await c.say(MENU);
  for (let i = 0; i < 5; i++) {
    await press(c, "3");
    await c.say(`Sorry, that isn't a valid option. ${MENU}`);
  }
  assert.equal((await ended(c)).outcome, "not_done");
});

test("typing digits one by one, nested menus and repeated hold messages don't end the call", async () => {
  const c = await openedCall();
  await c.say("Enter your ten digit phone number.");
  for (const digit of "4155550123#") await press(c, digit);
  for (let level = 1; level <= 5; level++) {
    await c.say(`You entered code ${level}.`);
    await c.say("If that's correct, press 1.");
    await press(c, "1");
  }
  for (let i = 0; i < 5; i++) await c.say("Your call is important to us.");
  await press(c, "0");
  await pause(200);
  assert.deepEqual([await ended(c), c.xaiHangups], [undefined, 0]);
});
