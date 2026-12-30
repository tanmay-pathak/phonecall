// Fake call audio: a steady tone for each side, as Twilio would send it.
import { decodeMulaw } from "../web/mulaw.js";

const RATE = 8000;
const CHUNK = 160; // 20 ms, like Twilio.

const LEVELS = Array.from({ length: 256 }, (_, byte) => ({ byte, level: decodeMulaw(byte) }));
const nearest = (/** @type {number} */ x) => LEVELS.reduce((best, l) => (Math.abs(l.level - x) < Math.abs(best.level - x) ? l : best)).byte;

function tone(hz, volume) {
  // One second, which repeats without a click because `hz` is a whole number.
  const second = Uint8Array.from({ length: RATE }, (_, i) => nearest(volume * Math.sin((2 * Math.PI * hz * i) / RATE)));
  return (at) => second.subarray((at * 8) % RATE, ((at * 8) % RATE) + CHUNK);
}

export const THEM_HZ = 440;
export const AGENT_HZ = 1000;

// Sends one side and then the other, `seconds` each, all at once.
export function sendTones(stream, seconds) {
  const sides = [["inbound", tone(THEM_HZ, 0.3)], ["outbound", tone(AGENT_HZ, 0.15)]];
  sides.forEach(([track, sound], i) => {
    for (let at = i * seconds * 1000; at < (i + 1) * seconds * 1000; at += 20) stream.media(track, at, sound(at));
  });
}

// Plays both sides into a stream in real time. Returns a function that stops it.
export function playTones(stream) {
  const them = tone(THEM_HZ, 0.3);
  const agent = tone(AGENT_HZ, 0.15);
  const start = Date.now();
  let at = 0;
  const timer = setInterval(() => {
    for (; at < Date.now() - start; at += 20) {
      stream.media("inbound", at, them(at));
      stream.media("outbound", at, agent(at));
    }
  }, 20);
  return () => clearInterval(timer);
}
