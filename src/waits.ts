// Every wait in a conversation, counted from the end of the caller's last words.
// `checks` is how many of these waits in a row, with nobody heard, lead to a goodbye and the hangup.
export const WAITS = {
  // Nobody has answered the agent's first hello, or a noise came before it. A person who heard it replies within a second or two,
  // and by 5 seconds a silent caller sounds like a dead line. Only the first wait is this short, so someone slow isn't hung up on.
  hello: { afterMs: 5_000, checks: 2 },
  // An ordinary question. Long enough to think, short enough that a person would ask if you're there.
  reply: { afterMs: 20_000, checks: 2 },
  // They stopped in the middle of a sentence, so they are probably working something out.
  pause: { afterMs: 30_000, checks: 2 },
  // They asked for a moment. Measuring or looking something up can take a minute or more.
  hold: { afterMs: 90_000, checks: 3 },
  // They spoke during a hold, but the agent stayed quiet. They may be back, so it gets one more look at what they said.
  back: { afterMs: 2_000, checks: Infinity },
  // Hold music can last as long as the call may, so only the call's time limit ends this one.
  recording: { afterMs: 60_000, checks: Infinity },
  // A menu listed choices and stopped. Longer than the pause between two choices, shorter than most menus wait for a key.
  menu: { afterMs: 3_000, checks: Infinity },
  // The tone follows a greeting within seconds.
  beep: { afterMs: 4_000, checks: 5 },
  // A yes or no at the end of the call, but they may compare it with what they wrote down.
  recap: { afterMs: 10_000, checks: 1 },
};
export type Wait = keyof typeof WAITS;
export type QuietKind = Exclude<Wait, "hello" | "reply" | "back" | "menu">;

// How long the line gets to speak first. The callee usually said "hello" before the bridge connected.
export const OPENER_MS = 1_500;
// How long a keypress or a transfer notice keeps the agent from hanging up, unless something else is heard sooner.
export const PUT_THROUGH_MS = 60_000;

// How long a reply waits to see the caller use the answer, before it says that it hasn't been passed on yet.
export const ANSWER_USED_MS = 5_000;

// The call is finishing from here on, so these are short.
// How long they get to reply to the agent's last words before the call moves on to its end.
export const LAST_REPLY_MS = 4_000;
// After asking the agent for a goodbye, hang up anyway once nothing has happened for this long.
export const GOODBYE_MS = 20_000;
// Longer while they talk, so that a long last remark isn't cut off.
export const GOODBYE_SPEECH_MS = 60_000;
