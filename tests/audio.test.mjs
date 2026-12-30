import assert from "node:assert/strict";
import { test } from "node:test";
import { JitterBuffer } from "../web/jitter-buffer.js";
import { decodeMulaw } from "../web/mulaw.js";

// An independent way to decode G.711: the start of each segment from the standard's table, plus steps within it.
const SEGMENTS = [0, 132, 396, 924, 1980, 4092, 8316, 16764];
function reference(byte) {
  const u = 255 - byte;
  const size = SEGMENTS[(u >> 4) % 8] + (u % 16) * 2 ** ((u >> 4) % 8 + 3);
  return u >= 128 ? -size : size;
}

test("mu-law decodes every byte to its G.711 value", () => {
  for (let byte = 0; byte < 256; byte++) assert.equal(Math.round(decodeMulaw(byte) * 32768) + 0, reference(byte) + 0, `byte ${byte}`);
});

test("mu-law keeps the loudest samples loud and with the right sign", () => {
  assert.equal(decodeMulaw(0x00) * 32768, -32124);
  assert.equal(decodeMulaw(0x80) * 32768, 32124);
  assert.equal(decodeMulaw(0x01) * 32768, -31100);
  assert.equal(Math.abs(decodeMulaw(0xff)), 0);
  assert.equal(Math.abs(decodeMulaw(0x7f)), 0);
});

const LOUD = 0x80;
const SILENT = 0xff;

function packet(track, at, bytes) {
  const buffer = new ArrayBuffer(8 + bytes.length);
  const view = new DataView(buffer);
  view.setUint8(0, track);
  view.setUint16(2, bytes.length, true);
  view.setUint32(4, at, true);
  new Uint8Array(buffer, 8).set(bytes);
  return buffer;
}
const chunk = (byte, ms) => new Uint8Array(ms * 8).fill(byte);
const pull = (buffer, ms, rate = 8000) => {
  const out = new Float32Array((ms * rate) / 1000);
  buffer.pull(out, rate);
  return out;
};
const peak = (samples) => samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
const firstLoud = (samples) => samples.findIndex((s) => Math.abs(s) > 0.4);

test("playback waits for a cushion of audio", () => {
  const b = new JitterBuffer();
  b.push(packet(0, 0, chunk(LOUD, 100)));
  assert.equal(peak(pull(b, 20)), 0);
  b.push(packet(0, 100, chunk(LOUD, 100)));
  b.push(packet(0, 200, chunk(LOUD, 100)));
  assert.ok(peak(pull(b, 20)) > 0.9);
});

test("both sides stay lined up when one side's packets arrive later", () => {
  const b = new JitterBuffer();
  const click = (track) => {
    const bytes = chunk(SILENT, 300);
    bytes.fill(LOUD, 1600, 1640);
    return packet(track, 0, bytes);
  };
  b.push(click(0));
  pull(b, 50);
  b.push(click(1));
  const out = pull(b, 200);
  assert.ok(Math.abs(firstLoud(out) - 1200) <= 2);
  assert.deepEqual(b.takePeaks().map((p) => p > 0.9), [true, true]);
});

test("a gap plays as silence, not as old audio", () => {
  const b = new JitterBuffer();
  b.push(packet(0, 0, chunk(LOUD, 300)));
  assert.ok(peak(pull(b, 400)) > 0.9);
  assert.equal(peak(pull(b, 100)), 0);
  b.push(packet(0, 9000, chunk(SILENT, 300)));
  assert.equal(peak(pull(b, 250)), 0);
});

test("after a stall, playback catches up instead of staying behind", () => {
  const b = new JitterBuffer();
  for (let at = 0; at < 3000; at += 100) b.push(packet(0, at, chunk(LOUD, 100)));
  assert.ok(b.end - b.head <= 8000, "no more than a second behind");
  assert.ok(peak(pull(b, 100)) > 0.9);
});

test("a tone keeps its pitch and level at the browser's sample rate", () => {
  const levels = Array.from({ length: 256 }, (_, i) => i);
  const encode = (x) => levels.reduce((best, i) => (Math.abs(decodeMulaw(i) - x) < Math.abs(decodeMulaw(best) - x) ? i : best));
  const b = new JitterBuffer();
  b.push(packet(0, 0, Uint8Array.from({ length: 4000 }, (_, i) => encode(0.5 * Math.sin((2 * Math.PI * 400 * i) / 8000)))));
  const out = pull(b, 400, 48000);
  let crossings = 0;
  for (let i = 1; i < out.length; i++) if (out[i - 1] < 0 && out[i] >= 0) crossings++;
  assert.ok(Math.abs(crossings - 160) <= 1, `${crossings} cycles in 400 ms`);
  assert.ok(Math.abs(peak(out) - 0.5) < 0.03);
});

test("a cut-off or unknown packet is ignored", () => {
  const b = new JitterBuffer();
  b.push(packet(0, 0, chunk(LOUD, 100)).slice(0, 100));
  b.push(packet(7, 0, chunk(LOUD, 300)));
  b.push(new ArrayBuffer(3));
  assert.equal(peak(pull(b, 50)), 0);
});
