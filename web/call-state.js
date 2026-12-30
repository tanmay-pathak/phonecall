/** @typedef {import("../src/protocol").EventsMessage} EventsMessage */
/** @typedef {import("../src/protocol").JobEvent} JobEvent */
/** @typedef {{ id: string, text: string, askedAt: number, status: "pending" | "timed_out" | "answered", answer: string | null }} Question */

const STAGES = ["dialing", "ringing", "connected", "ended", "done"];

// Everything the page knows about one call, built from the Worker's messages.
export class CallState {
  /** @type {import("../src/protocol").CallView | null} */
  call = null;
  /** @type {import("../src/protocol").AudioState} */
  audio = "waiting";
  partial = "";
  speaking = false;
  /** @type {JobEvent[]} */
  events = [];
  /** @type {Map<string, Question>} */
  questions = new Map();
  /** How far the Worker's clock is ahead of this browser's. */
  clockOffset = 0;

  get lastSeq() {
    return this.events.at(-1)?.seq ?? 0;
  }

  get over() {
    return this.call?.status === "ended" || this.call?.status === "done";
  }

  now() {
    return Date.now() + this.clockOffset;
  }

  /** @param {EventsMessage} msg */
  apply(msg) {
    switch (msg.type) {
      case "hello":
        this.call = msg.call;
        this.audio = msg.audio;
        this.partial = msg.partial;
        this.speaking = msg.speaking;
        this.clockOffset = msg.now - Date.now();
        break;
      case "partial":
        this.partial = msg.text;
        break;
      case "speaking":
        this.speaking = msg.active;
        break;
      case "audio":
        this.audio = msg.state;
        break;
      case "event":
        if (msg.event.seq > this.lastSeq) this.add(msg.event);
    }
  }

  /** @param {JobEvent} e */
  add(e) {
    this.events.push(e);
    const { data } = e;
    const question = this.questions.get(data.id);
    if (e.type === "said" && data.who === "agent") this.partial = "";
    else if (e.type === "input_request") this.questions.set(data.id, { id: data.id, text: data.question ?? "", askedAt: e.at, status: "pending", answer: null });
    else if (e.type === "answer" && question) Object.assign(question, { status: "answered", answer: data.answer });
    else if (e.type === "input_timeout" && question) question.status = "timed_out";
    else if (e.type === "done" && this.call) this.call.report = data.report;
    // Old events are replayed after `hello`, so the status only moves forward.
    else if (e.type === "status" && this.call && STAGES.indexOf(data.status) > STAGES.indexOf(this.call.status)) {
      this.call.status = data.status;
      if (data.status === "connected") this.call.answeredAt ??= e.at;
      if (data.status === "ended") this.call.endedAt ??= e.at;
    }
  }
}
