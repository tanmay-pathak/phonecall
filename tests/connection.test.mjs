import assert from "node:assert/strict";
import { test } from "node:test";

class FakeWebSocket {
  static OPEN = 1;
  static all = [];
  readyState = 1;
  sent = [];

  constructor(url) {
    this.url = url;
    FakeWebSocket.all.push(this);
  }
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  receive(data) {
    this.onmessage({ data });
  }
}
Object.assign(globalThis, { WebSocket: FakeWebSocket, addEventListener: () => {}, document: { addEventListener: () => {} }, location: { origin: "https://phonecall.test" } });
globalThis.fetch = async () => ({ ok: true, status: 204, headers: new Headers() });
const { CallState } = await import("../web/call-state.js");
const { Connection } = await import("../web/connection.js");
const { Player } = await import("../web/player.js");

const handlers = { onChange() {}, onSignedOut: () => assert.fail("signed out"), onUnknown: () => assert.fail("unknown") };
const pong = JSON.stringify({ type: "pong" });
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a page pings every 20 seconds, however busy the call is", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const page = new Connection("job_1", new CallState(), handlers);
  for (let s = 0; s < 60; s++) {
    page.socket.receive(pong);
    t.mock.timers.tick(1000);
  }
  assert.deepEqual(page.socket.sent, ["ping", "ping", "ping"]);
});

test("a page whose connection died without a word reconnects", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const page = new Connection("job_1", new CallState(), handlers);
  const first = page.socket;
  first.receive(pong);
  t.mock.timers.tick(20_000);
  t.mock.timers.tick(10_000);
  assert.equal(page.state, "retrying");
  await settle();
  t.mock.timers.tick(1000);
  assert.ok(page.socket && page.socket !== first);
});

test("a listener whose audio stops without a word reconnects", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const player = new Player("job_1");
  player.connect();
  const first = player.socket;
  first.receive(JSON.stringify({ type: "audio", state: "waiting" }));
  t.mock.timers.tick(60_000);
  assert.equal(player.socket, first, "waiting for the pickup is fine");
  first.receive(new ArrayBuffer(8));
  t.mock.timers.tick(10_000);
  assert.equal(player.state, "connecting");
  t.mock.timers.tick(1000);
  assert.ok(player.socket && player.socket !== first);
});
