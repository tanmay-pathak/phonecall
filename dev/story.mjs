// A made-up call, played through the real Worker with Twilio and xAI faked. Every name and number is invented.
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Response, startWorker, until } from "../tests/fakes.mjs";
import { playTones } from "./tones.mjs";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export const DESIGNS = ["script", "stage"];

// Only the "script" design is in web/, so only it can be deployed. "stage" replaces two files in a temporary copy.
export function startPreview(design, port) {
  if (!DESIGNS.includes(design)) throw new Error(`the design must be one of: ${DESIGNS.join(", ")}`);
  let assets = here("../web");
  if (design !== "script") {
    assets = mkdtempSync(join(tmpdir(), "phonecall-"));
    cpSync(here("../web"), assets, { recursive: true });
    cpSync(here(`./${design}`), assets, { recursive: true });
  }
  return startWorker({ assets, port, speed: 1 });
}

const BRIEF = `Move Robin's cleaning at Bright Smile Dental from Thursday at 2pm to any weekday morning next week.
Robin's date of birth is March 3, 1990, if they need it.
Don't agree to any fee without asking.`;

const REPORT = {
  outcome: "done",
  summary: "Robin's cleaning moved from Thursday at 2pm to Tuesday at 9:40am with Dr. Osei. The office agreed to waive the $25 change fee this once.",
  details: { new_time: "Tuesday at 9:40am", dentist: "Dr. Osei", fee: "Waived" },
  commitments: ["Robin will arrive 10 minutes early to update the insurance form."],
  follow_ups: ["Bring the new insurance card."],
};

const summary = () => Response.json({ choices: [{ message: { content: JSON.stringify(REPORT) } }] });

export async function startCall(w, to = "+14155550123", brief = BRIEF, answerTimeout = 60) {
  return w.call({ summary }, { to, brief, for: "Robin", answer_timeout: answerTimeout });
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
  await agent(c, "Hi Dana, I'm an AI assistant calling for Robin. I'd like to move a cleaning from Thursday at 2pm to a morning next week, if you have one.", 8000);
  await them(c, "Sure, give me one second to pull that up.");
  c.tool("stay_quiet", JSON.stringify({ seconds: 30, waiting_for: "them_to_finish" }));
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
    ["+14155550117", "Ask Blue Door Books if they have two copies of Moby Dick.", 26 * 3600_000],
    ["+14155550142", "Book a haircut at Corner Cuts for Friday at 3pm, under the name Robin.", 5 * 3600_000],
    ["+14155550168", "Check when order 48213 arrives from Parcel Post.", 2 * 3600_000],
  ];
  for (const [to, brief, ago] of past) {
    const c = await startCall(w, to, brief);
    await c.twilio("no-answer");
    await c.done();
    await w.registry.age(c.id, ago);
  }
}
