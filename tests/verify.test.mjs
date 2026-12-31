// Adapted from https://github.com/fiozxr/phonecall (MIT), tests/verify.test.mjs at b5f0583.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { safeEqual, verifyStandardWebhook, verifyTwilio } from "../src/verify.ts";
import { startWorker } from "./fakes.mjs";

test("safeEqual accepts only identical strings", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("", ""), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
});

test("verifyTwilio accepts a signed callback and rejects a changed or unsigned one", async () => {
  const token = "test-twilio-token";
  const url = "https://phonecall.test/twilio/status/job_abc";
  const params = new URLSearchParams({ CallStatus: "ringing", CallSid: "CA-test" });
  const signature = createHmac("sha1", token).update(`${url}CallSidCA-testCallStatusringing`).digest("base64");
  assert.equal(await verifyTwilio(token, url, params, signature), true);
  assert.equal(await verifyTwilio(token, url, params, "bogus"), false);
  assert.equal(await verifyTwilio(token, url, params, null), false);
  assert.equal(await verifyTwilio(token, url, new URLSearchParams({ CallStatus: "completed", CallSid: "CA-test" }), signature), false);
});

const BODY = JSON.stringify({ type: "realtime.call.incoming", data: { call_id: "xai-test" } });
const newSecret = () => `whsec_${randomBytes(32).toString("base64")}`;

function sign(secret, { ageSec = 0, prefix = "" } = {}) {
  const id = "wh-test";
  const ts = Math.floor(Date.now() / 1000) - ageSec;
  const key = Buffer.from(secret.replace("whsec_", ""), secret.startsWith("whsec_") ? "base64" : "utf8");
  const signature = createHmac("sha256", key).update(`${id}.${ts}.${BODY}`).digest("base64");
  return new Headers({ "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": `${prefix}v1,${signature}` });
}

test("verifyStandardWebhook accepts a signed webhook and rejects a changed or unsigned one", async () => {
  const secret = newSecret();
  assert.equal(await verifyStandardWebhook(secret, sign(secret), BODY), true);
  assert.equal(await verifyStandardWebhook("plain-secret", sign("plain-secret"), BODY), true);
  assert.equal(await verifyStandardWebhook(secret, sign(secret), `${BODY}x`), false);
  assert.equal(await verifyStandardWebhook(secret, sign(newSecret()), BODY), false);
  assert.equal(await verifyStandardWebhook(secret, new Headers(), BODY), false);
});

test("verifyStandardWebhook rejects a webhook older than five minutes", async () => {
  const secret = newSecret();
  assert.equal(await verifyStandardWebhook(secret, sign(secret, { ageSec: 400 }), BODY), false);
});

test("verifyStandardWebhook accepts any matching signature and any configured secret", async () => {
  const secret = newSecret();
  assert.equal(await verifyStandardWebhook(secret, sign(secret, { prefix: "v1,deadbeef " }), BODY), true);
  assert.equal(await verifyStandardWebhook(`${newSecret()},${secret}`, sign(secret), BODY), true);
});

for (const [name, token] of [["missing", undefined], ["empty", ""]]) {
  test(`the API refuses every request when PHONECALL_TOKEN is ${name}`, async () => {
    const w = await startWorker({ settings: { PHONECALL_TOKEN: token } });
    try {
      for (const path of ["/jobs", "/brief", "/mcp"]) {
        for (const Authorization of ["Bearer undefined", "Bearer ", "Bearer", ""]) {
          const res = await w.browse("GET", path, { headers: { Authorization } });
          assert.equal(res.status, 401, `${path} with "${Authorization}"`);
        }
      }
    } finally {
      await w.stop();
    }
  });
}
