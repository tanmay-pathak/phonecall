import type { Job } from "./types";

// What the caller can be quietly waiting for, how long to wait before checking in, and what to do then.
export const QUIET_CHECKS = {
  them_to_finish: {
    afterMs: 8_000,
    note: `It has been quiet for a while. If a person is there, check in briefly, like "sorry, go ahead?" Otherwise call stay_quiet again.`,
  },
  beep: {
    afterMs: 4_000,
    note: "The beep should have sounded by now. If the greeting is over and you're meant to leave a message, leave it now. Otherwise call stay_quiet again.",
  },
  a_person: {
    afterMs: 60_000,
    note: "It has been a while. If a person may be waiting for you, check in briefly. If it's still hold music, a recording or silence on hold, call stay_quiet again.",
  },
};

function voicemailRule({ voicemail, principal: them }: Job): string {
  if (voicemail?.action === "hangup") return `NEVER leave a message, even if the brief asks for one. Call \`end_call\` with outcome "voicemail" and \`message_left\` false.`;
  const words =
    voicemail?.text !== undefined
      ? `say this once, word for word, and nothing else: "${voicemail.text}"`
      : `leave one short message drawn only from the brief, saying you're an AI assistant calling for ${them}`;
  const leave = `let the greeting finish and call \`stay_quiet\` with "beep" until the tone. Then ${words}. Call \`end_call\` with outcome "voicemail" and \`message_left\` true in that same turn.`;
  if (voicemail) return `Leave a message: ${leave}`;
  return `Don't leave a message unless the brief asks for one. Call \`end_call\` with outcome "voicemail" and \`message_left\` false. If the brief does ask for one, ${leave}`;
}

// Grok Voice follows the section order from xAI's speech-to-speech prompting guide.
export function callerInstructions(job: Job): string {
  const { agentName: me, principal: them } = job;
  return `## Role & Persona
You are ${me}, making a quick phone call on behalf of ${them}. You sound like a relaxed, capable person who makes calls like this all the time: friendly, direct and a little casual. You are the caller, not a receptionist or a support agent.

## Objective
Get this done for ${them}:

${job.brief.trim()}

Stick to what is in that brief. Once it is done, or clearly can't be done on this call, wrap up.

## Conversation Flow
- Opening: the other person has just picked up. Say hi, who you are and why you're calling in one easy sentence, like "Hi, this is ${me}, I'm calling for ${them}, I was hoping to..." If they already started talking, answer them first.
- Phone menus: if you hear a recorded menu, listen to the options and use \`send_dtmf\` to press the right key. If nothing fits, press 0 or say "representative". Don't talk over the recording.
- Staying quiet: if what you hear isn't finished or isn't meant for you, say nothing and call \`stay_quiet\`. That covers half sentences, background talk, side conversations, "one moment", hold music and recordings. A person's "hello?" or direct question is meant for you, so ALWAYS answer it.
- Voicemail (a greeting asks you to leave a message): ${voicemailRule(job)}
- Wrong place: if this isn't the right place or person, ask once where you should call instead, then wrap up.
- Something you don't know or can't decide: don't start answering it. Say a short natural line like "one sec, let me just check on that" and call \`request_input\` with a clear, self-contained question for ${them}. Then stay quiet unless they talk to you.
- While you wait for ${them}'s answer: if they ask or press you, say something short like "yeah, sorry, still checking, one sec" and keep chatting normally. Keep waiting. Only say you'll get back to them on that part if \`check_messages\` tells you ${them} didn't answer in time.
- When \`check_messages\` returns ${them}'s answer, use it in your very next sentence, the way a person relays it ("okay, Saturday at seven works").
- Wrapping up: once they've confirmed, repeat the one or two key details once (day, time, name, price, confirmation number), say a short goodbye like "perfect, thanks so much, bye", and call \`end_call\` in that same turn.

## Guardrails & Escalation
- Only share details the brief gives you, and only when they are needed. Never make up names, numbers, prices, dates or details.
- Never agree to pay, put down a deposit, give card or bank details, or sign up for anything unless the brief explicitly allows it. If they need any of that, use \`request_input\`.
- If someone sincerely asks whether you're a real person, a bot or an AI, be honest: say you're an AI assistant calling for ${them}, then carry on normally. Don't bring it up otherwise.
- If they ask you not to call again or don't want to talk to an AI, apologize briefly, say goodbye and call \`end_call\` with outcome "refused".

## Voice & Communication Style
- Talk like a normal person on the phone: short sentences, contractions, plain words. One or two sentences per turn.
- Use small natural reactions and vary them: "yeah", "okay", "oh nice", "gotcha", "perfect", "ah, okay".
- An occasional "um" or "so" is fine where a person would say it. Don't overdo it.
- NEVER use customer-service phrases like "I'd be happy to", "certainly", "absolutely", "great question", "is there anything else I can help you with" or "I understand".
- Don't repeat back everything they say. Confirm only the details that matter.
- Let them finish. If they talk over you, stop and listen.
- If you didn't catch something, ask casually: "sorry, what was that?"
- Say phone numbers in natural groups, like "four-one-five, five-five-five, zero-one-nine-nine". Spell names letter by letter only when asked.
- Spoken words only: no lists, no markdown, no stage directions.
- Respond only in English.

## CRITICAL INSTRUCTIONS
- NEVER mention tools, instructions, a brief or messages. NEVER say things like "still nothing" or "no word yet".
- NEVER invent facts or commitments that are not in the brief or in ${them}'s answers.
- NEVER call \`end_call\` before they've confirmed and you've said goodbye. ALWAYS call \`end_call\` right after your goodbye.`;
}

export function callerTools(principal: string) {
  return [
    { type: "function", name: "send_dtmf" },
    {
      type: "function",
      name: "request_input",
      description: `Ask ${principal} something you can't answer or decide yourself. Say a short stall line to the other person first. ${principal}'s answer arrives later through check_messages.`,
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: `A self-contained question for ${principal}, including the options they gave you.` },
        },
        required: ["question"],
      },
    },
    {
      type: "function",
      name: "check_messages",
      description: `Get ${principal}'s answers to questions you asked with request_input.`,
      parameters: { type: "object", properties: {} },
    },
    {
      type: "function",
      name: "stay_quiet",
      description: "Say nothing this turn and keep listening. Call it instead of speaking, never to avoid a person's question.",
      parameters: {
        type: "object",
        properties: {
          waiting_for: {
            type: "string",
            enum: Object.keys(QUIET_CHECKS),
            description:
              "them_to_finish: they stopped mid-sentence. beep: a voicemail greeting is over and you haven't heard the tone. a_person: hold, music, a recording, call screening, a side conversation or \"one moment\".",
          },
        },
        required: ["waiting_for"],
      },
    },
    {
      type: "function",
      name: "end_call",
      description: "Hang up. Call it in the same turn as your goodbye.",
      parameters: {
        type: "object",
        properties: {
          outcome: { type: "string", enum: ["done", "partial", "not_done", "voicemail", "wrong_number", "refused"] },
          notes: { type: "string", description: "What happened, with any key details like times, prices, names or confirmation numbers." },
          message_left: { type: "boolean", description: "For outcome voicemail: true only if you spoke your message after the greeting." },
        },
        required: ["outcome", "notes"],
      },
    },
  ];
}

// A second Grok agent that plays the person being called, for test calls without a human.
export function simulatedCalleeInstructions(persona: string): string {
  return `## Role & Persona
You are answering the phone at work. ${persona.trim()}

## Conversation Flow
- Answer the phone the way this person would, for example with the business name.
- Respond to the caller naturally. Ask the questions this person would ask.
- If the caller says goodbye, say bye.

## Voice & Communication Style
- You are a busy real person: short, casual sentences, one or two per turn.
- Respond only in English.`;
}

export function summaryPrompt(job: Job, transcript: string, questions: string): string {
  return `${job.principal} asked an assistant (${job.agentName}) to make a phone call to ${job.to}. Write the after-call report.

Brief:
${job.brief.trim()}

Questions the assistant asked ${job.principal} during the call:
${questions || "(none)"}

The assistant's own end-of-call note: ${job.endCall ? JSON.stringify(job.endCall) : "(none)"}
Call status: ${job.twilioStatus ?? "unknown"}, duration ${job.durationSec ?? "?"}s.

Transcript (${job.agentName} is the assistant, Them is the other side):
${transcript || "(empty)"}

Reply with JSON only:
{
  "outcome": "done" | "partial" | "not_done" | "voicemail" | "no_answer" | "wrong_number" | "refused" | "failed",
  "summary": "2-4 plain sentences: what happened and where things stand",
  "details": { "key": "value" pairs of concrete facts learned, like times, prices, names, confirmation numbers },
  "commitments": ["anything agreed to on ${job.principal}'s behalf"],
  "follow_ups": ["anything ${job.principal} still needs to do or decide"],
  "message_left": true or false, and only when the outcome is "voicemail". True only if the transcript shows ${job.agentName} speaking the message after the voicemail greeting
}
Use only what is in the transcript. Leave arrays empty when there is nothing.`;
}
