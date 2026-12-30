import { CLOSED, retryDelay, signedIn, socketUrl } from "./api.js";

const PING_MS = 20_000;
const REPLY_MS = 10_000;

// Follows one call, and picks up from the last event it saw whenever the connection drops.
export class Connection {
  /** @type {"connecting" | "open" | "retrying" | "closed"} */
  state = "connecting";
  attempts = 0;
  /** @type {WebSocket | null} */
  socket = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  timer;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  pings;

  /**
   * @param {string} callId
   * @param {import("./call-state.js").CallState} call
   * @param {{ onChange: () => void, onSignedOut: () => void, onUnknown: () => void }} handlers
   */
  constructor(callId, call, handlers) {
    this.callId = callId;
    this.call = call;
    this.handlers = handlers;
    addEventListener("online", () => this.retryNow());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      if (this.state === "open") this.ping();
      else this.retryNow();
    });
    this.connect();
  }

  connect() {
    const socket = new WebSocket(socketUrl(`/app/calls/${this.callId}/events?after=${this.call.lastSeq}`));
    this.socket = socket;
    this.waitForReply();
    // Even when messages keep coming: the Worker drops a page that stops pinging.
    this.pings = setInterval(() => this.ping(), PING_MS);
    socket.onmessage = (m) => {
      if (this.socket !== socket) return;
      this.attempts = 0;
      this.state = "open";
      this.call.apply(JSON.parse(m.data));
      clearTimeout(this.timer);
      this.handlers.onChange();
    };
    socket.onclose = (e) => {
      if (this.socket === socket) void this.closed(e.code);
    };
  }

  ping() {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send("ping");
    this.waitForReply();
  }

  // A phone that changed networks can hold a dead socket for minutes without noticing.
  waitForReply() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const { socket } = this;
      void this.closed(1006);
      socket?.close();
    }, REPLY_MS);
  }

  /** @param {number} code */
  async closed(code) {
    this.socket = null;
    clearTimeout(this.timer);
    clearInterval(this.pings);
    this.state = code === CLOSED.done || code === CLOSED.signedOut || code === CLOSED.unknown ? "closed" : "retrying";
    if (code === CLOSED.signedOut) return this.handlers.onSignedOut();
    if (code === CLOSED.unknown) return this.handlers.onUnknown();
    this.handlers.onChange();
    if (this.state === "closed") return;
    // A browser can't see why an upgrade was refused, so ask.
    if (!(await signedIn())) {
      this.state = "closed";
      return this.handlers.onSignedOut();
    }
    if (!this.socket) this.timer = setTimeout(() => this.retryNow(), retryDelay(this.attempts++));
  }

  retryNow() {
    if (this.state !== "retrying" || this.socket) return;
    clearTimeout(this.timer);
    this.connect();
  }
}
