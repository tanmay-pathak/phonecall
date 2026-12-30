import { retryDelay, socketUrl } from "./api.js";

/** @typedef {"idle" | "connecting" | "playing" | "muted" | "failed"} PlayerState */

// Plays a call's live audio. It only receives: it never asks for a microphone and never sends audio.
export class Player {
  /** @type {PlayerState} */
  state = "idle";
  /** Peak level of each side, from 0 to 1: them, then the agent. */
  levels = [0, 0];
  onChange = () => {};
  onLevels = () => {};
  /** @type {AudioContext | null} */
  context = null;
  /** @type {WebSocket | null} */
  socket = null;
  /** @type {AudioWorkletNode | null} */
  node = null;
  /** @type {GainNode | null} */
  volume = null;
  attempts = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  retry;

  /** @param {string} callId */
  constructor(callId) {
    this.callId = callId;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) void this.resume();
    });
  }

  /** @param {PlayerState} state */
  set(state) {
    if (this.state === state) return;
    this.state = state;
    this.onChange();
  }

  // Call this from a tap. iPhone Safari only starts audio from one.
  async start() {
    if (this.context) return;
    this.set("connecting");
    // Without this, an iPhone on silent plays nothing.
    if (navigator.audioSession) navigator.audioSession.type = "playback";
    try {
      const context = new AudioContext();
      this.context = context;
      const running = context.resume();
      await context.audioWorklet.addModule("/player-worklet.js");
      await running;
      if (this.context !== context) return;
      this.volume = new GainNode(context);
      this.node = new AudioWorkletNode(context, "call-audio", { numberOfInputs: 0, outputChannelCount: [1] });
      this.node.port.onmessage = (m) => {
        this.levels = m.data;
        this.onLevels();
      };
      this.node.connect(this.volume).connect(context.destination);
      context.onstatechange = () => void this.resume();
      this.connect();
    } catch {
      this.stop();
      this.set("failed");
    }
  }

  // A phone call or another app can take the audio away. If it can't be taken back without a tap, offer Listen again.
  async resume() {
    const { context } = this;
    if (!context || document.hidden || context.state === "running" || context.state === "closed") return;
    await Promise.race([context.resume().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1000))]);
    if (this.context === context && /** @type {string} */ (context.state) !== "running") this.stop();
  }

  connect() {
    const socket = new WebSocket(socketUrl(`/app/calls/${this.callId}/audio`));
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.onmessage = (m) => {
      if (typeof m.data === "string") return;
      socket.send("ack");
      this.attempts = 0;
      this.node?.port.postMessage(m.data, [m.data]);
      if (this.state === "connecting") this.set(this.volume?.gain.value === 0 ? "muted" : "playing");
    };
    socket.onclose = (e) => {
      if (this.socket !== socket) return;
      // The call is over, or this browser was signed out.
      if (e.code === 4000 || e.code === 4001) return this.stop();
      this.set("connecting");
      this.retry = setTimeout(() => this.connect(), retryDelay(this.attempts++));
    };
  }

  /** @param {boolean} muted */
  mute(muted) {
    if (!this.volume) return;
    this.volume.gain.value = muted ? 0 : 1;
    if (this.state !== "connecting") this.set(muted ? "muted" : "playing");
  }

  stop() {
    const { context, socket } = this;
    clearTimeout(this.retry);
    this.context = this.socket = this.node = this.volume = null;
    this.levels = [0, 0];
    socket?.close();
    if (context) {
      context.onstatechange = null;
      void context.close().catch(() => {});
    }
    this.set("idle");
    this.onLevels();
  }
}
