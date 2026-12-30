import { decodeMulaw } from "./mulaw.js";

const RATE = 8000;
const ms = (/** @type {number} */ n) => (n * RATE) / 1000;
const SIZE = 65_536; // About eight seconds.
// Packets hold about 100 ms, so this rides out one that arrives late.
const TARGET = ms(240);
// After a stall, skip ahead instead of playing further and further behind.
const MAX_DELAY = ms(1000);
// Twilio's timestamps can wobble. Following them exactly would click.
const SLACK = ms(40);

// Lines up both sides of the call by timestamp and plays them slightly late, so that late packets leave no holes.
export class JitterBuffer {
  tracks = [0, 1].map(() => ({ ring: new Float32Array(SIZE), end: 0 }));
  /** Peak level of each track since it was last read. */
  peaks = [0, 0];
  playing = false;
  // Positions count samples at 8 kHz on the stream's own clock.
  head = 0;
  end = 0;

  /** Adds an audio packet, in the layout that src/protocol.ts describes. @param {ArrayBuffer} packet */
  push(packet) {
    const view = new DataView(packet);
    for (let at = 0; at + 8 <= packet.byteLength; ) {
      const length = view.getUint16(at + 2, true);
      if (at + 8 + length > packet.byteLength) return;
      this.write(this.tracks[view.getUint8(at)], ms(view.getUint32(at + 4, true)), new Uint8Array(packet, at + 8, length));
      at += 8 + length;
    }
    if (this.end - this.head > MAX_DELAY) this.skipTo(this.end - TARGET);
    if (this.end - this.head >= TARGET) this.playing = true;
  }

  /** @param {{ ring: Float32Array, end: number } | undefined} track @param {number} start @param {Uint8Array} bytes */
  write(track, start, bytes) {
    if (!track) return;
    if (!this.end) this.head = this.end = start;
    if (track.end && Math.abs(start - track.end) <= SLACK) start = track.end;
    track.end = start + bytes.length;
    if (track.end - this.head > SIZE) this.skipTo(track.end - TARGET);
    for (let i = 0; i < bytes.length; i++) if (start + i >= this.head) track.ring[(start + i) % SIZE] = decodeMulaw(bytes[i]);
    this.end = Math.max(this.end, track.end);
  }

  /** @param {number} position */
  skipTo(position) {
    const from = Math.floor(this.head);
    for (let i = from; i < Math.min(position, from + SIZE); i++) for (const { ring } of this.tracks) ring[i % SIZE] = 0;
    this.head = Math.max(position, this.head);
  }

  /** Fills `out` with both sides mixed, at `rate` samples a second. @param {Float32Array} out @param {number} rate */
  pull(out, rate) {
    const step = RATE / rate;
    for (let i = 0; i < out.length; i++) {
      // Two samples of lookahead for the curve below.
      if (this.head + 2 >= this.end) this.playing = false;
      if (!this.playing) {
        out[i] = 0;
        continue;
      }
      const base = Math.floor(this.head);
      const t = this.head - base;
      let mixed = 0;
      this.tracks.forEach(({ ring }, n) => {
        const [a, b, c, d] = [base - 1, base, base + 1, base + 2].map((p) => ring[(p + SIZE) % SIZE]);
        // Catmull-Rom: a smooth curve through the samples, without the dullness of straight lines.
        const s = b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
        this.peaks[n] = Math.max(this.peaks[n], Math.abs(s));
        mixed += s;
      });
      out[i] = Math.max(-1, Math.min(1, mixed));
      this.head += step;
      // Clear what was played, so a gap is silence and not old audio.
      for (let p = base; p < Math.floor(this.head); p++) for (const { ring } of this.tracks) ring[(p - 2 + SIZE) % SIZE] = 0;
    }
  }

  takePeaks() {
    const peaks = this.peaks;
    this.peaks = [0, 0];
    return peaks;
  }
}
