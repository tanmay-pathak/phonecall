// A made-up call, played through the real Worker with Twilio and xAI faked. Every name and number is invented.
import { fileURLToPath } from "node:url";
import { brief, Response, startWorker, until } from "../tests/fakes.mjs";
import { playTones } from "./tones.mjs";

export const startPreview = (port) => startWorker({ assets: fileURLToPath(new URL("../web", import.meta.url)), port, speed: 1 });

export const BRIEF = brief({
  who: "Bright Smile Dental, a dentist's office",
  goal: "I'd like to move Robin's cleaning on Thursday at 2pm to a weekday morning next week.",
  done: "They confirmed a new day and time.",
  facts: [{ label: "Date of birth", detail: "March 3, 1990" }],
  questions: ["Which mornings are open"],
  unknowns: ["Whether the insurance has changed"],
  may_agree: ["Any weekday morning next week"],
  must_refuse: ["Paying by card over the phone"],
  private: ["Robin would pay up to 40 dollars to move it"],
  check_when: ["They ask for a fee"],
});

const REPORT = {
  outcome: "done",
  summary: "Robin's cleaning moved from Thursday at 2pm to Tuesday at 9:40am with Dr. Osei. The office agreed to waive the $25 change fee this once.",
  details: { new_time: "Tuesday at 9:40am", dentist: "Dr. Osei", fee: "Waived" },
  commitments: ["Robin will arrive 10 minutes early to update the insurance form."],
  follow_ups: ["Bring the new insurance card."],
  unsupported_facts: ["The caller said that Robin has a new insurance card."],
};

const summary = () => Response.json({ choices: [{ message: { content: JSON.stringify(REPORT) } }], usage: { cost_in_usd_ticks: 31_250_000 } });

export async function startCall(w, to = "+14155550123", about = BRIEF, answerTimeout = 60) {
  return w.call({ summary }, { to, brief: about, for: "Robin", answer_timeout: answerTimeout, record: true });
}

const agent = async (c, text, ms = 5000) => {
  c.voice({ type: "response.created" });
  c.voice({ type: "response.output_audio_transcript.done", transcript: text });
  c.voice({ type: "response.done" });
  await until("the caller's line", async () => (await c.events()).some((e) => e.data.text === text));
  await c.stub.age(ms);
};
const them = async (c, text, ms = 4000) => {
  await c.say(text);
  await c.stub.age(ms);
};

// From the first ring to the middle of the conversation.
export async function converse(c) {
  await c.twilio("ringing");
  await c.stub.age(6000);
  await c.connect();
  await them(c, "Thank you for calling Bright Smile Dental. For appointments, press 1. For billing, press 2.", 3000);
  c.tool("send_dtmf", JSON.stringify({ digits: "1" }));
  await until("the keypress", async () => (await c.events()).some((e) => e.type === "dtmf"));
  await c.stub.age(9000);
  await them(c, "Bright Smile, this is Dana.");
  await agent(c, "Hi Dana, this is Alex, I'm calling for Robin. I'd like to move a cleaning from Thursday at 2pm to a morning next week, if you have one.", 8000);
  await them(c, "Sure, give me one second to pull that up.");
  c.tool("stay_quiet", JSON.stringify({ kind: "hold" }));
  await until("the quiet turn", async () => (await c.events()).some((e) => e.type === "quiet"));
  await c.stub.age(17_000);
  await them(c, "Okay, I've got Tuesday at 9:40 with Dr. Osei. There's a $25 fee for changes inside of 48 hours, though.", 7000);
}

export const QUESTION = "Tuesday at 9:40am is open, but there's a $25 fee to move it. Is that okay?";

export async function ask(c, question = QUESTION, ms = 14_000) {
  await agent(c, "Let me check on that fee with Robin. One moment, please.", 3000);
  c.tool("request_input", JSON.stringify({ question }));
  await until("the question", async () => (await c.events()).some((e) => e.type === "input_request" && e.data.question === question));
  await c.stub.age(ms);
}

// The agent is halfway through a sentence.
export function speak(c, words = "Tuesday at 9:40 works well. Could you waive the fee this once, since") {
  c.voice({ type: "response.created" });
  for (const word of words.split(/(?= )/)) c.voice({ type: "response.output_audio_transcript.delta", delta: word });
}

export async function finish(c) {
  await agent(c, "Tuesday at 9:40 works well. Is there any way to waive the fee this once?", 5000);
  await them(c, "I can do that. You're all set for Tuesday.");
  await agent(c, "Thank you, Dana. Have a good day.", 3000);
  await c.twilio("completed", { CallDuration: "96" });
  await c.done();
}

export async function listenIn(c) {
  const stream = await c.openStream();
  const stop = playTones(stream);
  return () => {
    stop();
    stream.send({ event: "stop" });
    stream.ws.close();
  };
}

// Calls for the list, oldest first.
export async function pastCalls(w) {
  const past = [
    ["+14155550117", "I'm looking for two copies of Moby Dick.", 26 * 3600_000],
    ["+14155550142", "I'd like to book a haircut for Friday at 3pm.", 5 * 3600_000],
    ["+14155550168", "I'd like to know when order 48213 arrives.", 2 * 3600_000],
  ];
  for (const [to, goal, ago] of past) {
    const c = await startCall(w, to, brief({ goal }));
    await c.twilio("no-answer");
    await c.done();
    await w.registry.age(c.id, ago);
  }
}
