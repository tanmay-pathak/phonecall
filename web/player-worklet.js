import { JitterBuffer } from "./jitter-buffer.js";

const LEVEL_EVERY = sampleRate / 10;

registerProcessor(
  "call-audio",
  class extends AudioWorkletProcessor {
    buffer = new JitterBuffer();
    sinceLevels = 0;

    constructor() {
      super();
      this.port.onmessage = (m) => this.buffer.push(m.data);
    }

    /** @param {Float32Array[][]} _inputs @param {Float32Array[][]} outputs */
    process(_inputs, [[out]]) {
      this.buffer.pull(out, sampleRate);
      this.sinceLevels += out.length;
      if (this.sinceLevels >= LEVEL_EVERY) {
        this.sinceLevels = 0;
        this.port.postMessage(this.buffer.takePeaks());
      }
      return true;
    }
  },
);
