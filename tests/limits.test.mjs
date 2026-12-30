import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startWorker } from "./fakes.mjs";

const CLI = fileURLToPath(new URL("../cli/phonecall.mjs", import.meta.url));
const running = [];
let w;

async function worker(settings) {
  const started = await startWorker({ settings });
  running.push(started);
  return started;
}

before(async () => {
  w = await worker();
});
after(async () => {
  for (const started of running) await started.stop();
  assert.deepEqual(running.flatMap((r) => r.unexpected), [], "the Worker made a request that has no fake");
});

const list = async (on) => (await on.api("GET", "/jobs?limit=100")).body;

// ---- Allowed numbers ----

const REFUSED = {
  "911": /911, 988 or other N11/,
  "+1911": /911, 988 or other N11/,
  "988": /911, 988 or other N11/,
  "+1988": /911, 988 or other N11/,
  "411": /911, 988 or other N11/,
  "+19115550123": /911, 988 or other N11/,
  "+14159115550": /911, 988 or other N11/,
  "+19005550123": /premium/,
  "+19765550123": /premium/,
  "+14159760123": /premium/,
  "+18765550123": /876 isn't on phonecall's list/,
  "+12425550123": /242 isn't on phonecall's list/,
  "+18095550123": /809 isn't on phonecall's list/,
  "+17875550123": /US territory/,
  "+16715550123": /US territory/,
  "+17005550123": /700 isn't on phonecall's list/,
  "+19995550123": /999 isn't on phonecall's list/,
  "+14511555012": /isn't a valid US or Canadian number/,
  "+141555501234": /isn't a valid US or Canadian number/,
  "+442079460123": /only calls US and Canadian numbers/,
  "4155550123": /E\.164/,
};

test("numbers outside the US and Canada, and emergency, premium and unknown ones, are refused before dialing", async () => {
  const jobs = (await list(w)).length;
  for (const [to, reason] of Object.entries(REFUSED)) {
    const res = await w.api("POST", "/jobs", { to, brief: "Say hello." });
    assert.equal(res.status, 400, to);
    assert.match(res.body.error, reason, to);
    assert.deepEqual(await w.mcp("phonecall_start", { to, brief: "Say hello." }), { error: res.body.error }, to);
  }
  assert.equal(w.dials, 0);
  assert.equal((await list(w)).length, jobs);
});

test("US, Canadian and toll-free numbers are dialed", async () => {
  for (const to of ["+14155550123", "+19075550123", "+18085550123", "+14165550123", "+18005550123", "+18885550123"]) {
    const c = await w.call({}, { to });
    assert.equal(c.started.status, 201, to);
    assert.equal(c.dials, 1, to);
    await c.twilio("completed", { CallDuration: "0" });
  }
});
