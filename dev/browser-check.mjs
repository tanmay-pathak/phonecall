#!/usr/bin/env node
// Uses the real pages in Chromium against the local Worker, with Twilio and xAI faked: npm run check:browser
// It needs a browser once: npx playwright-core install chromium
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { TOKEN, until } from "../tests/fakes.mjs";
import { ask, converse, listenIn, speak, startCall, startPreview } from "./story.mjs";
import { AGENT_HZ, THEM_HZ } from "./tones.mjs";

const w = await startPreview("script");
const browser = await chromium.launch({ args: ["--autoplay-policy=user-gesture-required"] });
const problems = [];
const step = (text) => console.log(`ok  ${text}`);

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  // Measures the sound right before the speakers, and notes any attempt to use a microphone.
  await context.addInitScript(() => {
    globalThis.micRequests = 0;
    if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => { globalThis.micRequests++; throw new Error("no microphone"); };
    globalThis.sockets = [];
    globalThis.WebSocket = class extends WebSocket {
      constructor(url) {
        super(url);
        globalThis.sockets.push(this);
      }
    };
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (to, ...rest) {
      if (to === this.context.destination) {
        globalThis.heard = new AnalyserNode(this.context, { fftSize: 8192, smoothingTimeConstant: 0 });
        connect.call(this, globalThis.heard);
      }
      return connect.call(this, to, ...rest);
    };
  });
  const page = await context.newPage();
  const sentByAudioPage = new Set();
  const requests = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/status of 401/.test(m.text()) && problems.push(m.text()));
  page.on("dialog", (d) => problems.push(`dialog: ${d.message()}`));
  page.on("request", (r) => requests.push(r.url()));
  page.on("websocket", (s) => {
    requests.push(s.url());
    if (s.url().endsWith("/audio")) s.on("framesent", (f) => sentByAudioPage.add(f.payload));
  });

  const c = await startCall(w);
  await page.goto(`${w.url}calls/${c.id}`);
  await page.getByLabel("Token").fill("wrong");
  await page.getByRole("button", { name: "Sign in" }).tap();
  await page.getByText("That token isn't right.").waitFor();
  assert.ok(!(await page.locator("body").innerText()).includes("555-0123"));
  await page.getByLabel("Token").fill(TOKEN);
  await page.getByRole("button", { name: "Sign in" }).tap();
  await page.getByText("Dialing").first().waitFor();
  const [cookie] = await context.cookies();
  assert.deepEqual([cookie.name, cookie.httpOnly, cookie.secure, cookie.sameSite], ["__Host-phonecall", true, true, "Strict"]);
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length + document.cookie.length), 0);
  step("the link alone shows nothing, and signing in opens the call");

  // Its own browser context, because the fake clock covers a whole one.
  const list = await (await browser.newContext({ storageState: await context.storageState() })).newPage();
  await list.clock.install();
  await list.goto(w.url);
  await list.getByText("Dialing").waitFor();
  // One refresh that finds nothing new comes first.
  const refreshed = list.waitForResponse((r) => r.url().endsWith("/app/calls"));
  await list.clock.runFor(15_000);
  await refreshed;
  await c.twilio("ringing");
  await until("the list to refresh again", async () => {
    await list.clock.runFor(15_000);
    return list.getByText("Ringing").isVisible();
  });
  step("the list keeps itself up to date");

  await converse(c);
  await page.getByText("Sam pressed 1").waitFor();
  await page.getByText("Sam is staying quiet").waitFor();
  speak(c);
  await page.getByText("Could you waive the fee this once, since").waitFor();
  const hostile = `<img src=x onerror=alert(1)><script>alert(2)</script>`;
  await c.say(hostile);
  await page.getByRole("log").getByText(hostile).waitFor();
  assert.equal(await page.locator("#app img, #app script").count(), 0);
  step("the transcript follows the call, and shows HTML as plain text");

  const lines = () => page.getByRole("log").locator("li p").allInnerTexts();
  const before = await lines();
  await page.evaluate(() => globalThis.sockets.at(-1).close());
  await c.say("Said while the page was disconnected.");
  await page.getByText("Said while the page was disconnected.").waitFor();
  assert.deepEqual(await lines(), [...before, "Said while the page was disconnected."]);
  assert.equal(await page.evaluate(() => globalThis.sockets.length), 2);
  step("a dropped connection comes back without missing or repeated lines");

  const stopAudio = await listenIn(c);
  const heard = () =>
    page.evaluate(() => {
      const { heard } = globalThis;
      const wave = new Float32Array(heard.fftSize);
      heard.getFloatTimeDomainData(wave);
      const bins = new Float32Array(heard.frequencyBinCount);
      heard.getFloatFrequencyData(bins);
      const at = (hz) => bins[Math.round((hz * heard.fftSize) / heard.context.sampleRate)];
      return { peak: Math.max(...wave.map(Math.abs)), 440: at(440), 1000: at(1000), 2500: at(2500) };
    });
  await page.getByRole("button", { name: "Listen" }).tap();
  await page.getByText("Listening live").waitFor();
  await until("sound", async () => (await heard()).peak > 0.3);
  await page.waitForTimeout(500);
  const sound = await heard();
  for (const hz of [THEM_HZ, AGENT_HZ]) assert.ok(sound[hz] > sound[2500] + 30, `${hz} Hz stands out: ${JSON.stringify(sound)}`);
  step(`both sides are heard (peak ${sound.peak.toFixed(2)}, ${THEM_HZ} Hz and ${AGENT_HZ} Hz)`);

  await page.getByRole("button", { name: "Mute" }).tap();
  await page.getByText("Muted").waitFor();
  await until("silence", async () => (await heard()).peak === 0);
  await page.getByRole("button", { name: "Unmute" }).tap();
  await until("sound again", async () => (await heard()).peak > 0.3);
  assert.deepEqual([...sentByAudioPage], ["ack"]);
  assert.equal(await page.evaluate(() => globalThis.micRequests), 0);
  step("mute works, and the page never sends audio or asks for a microphone");

  await ask(c);
  await page.getByLabel("Your answer").fill("Ask if they can waive it.");
  await page.getByRole("button", { name: "Send answer" }).tap();
  await page.getByText("You answered").waitFor();
  assert.ok((await c.events()).some((e) => e.type === "answer" && e.data.answer === "Ask if they can waive it."));
  step("a question can be answered");

  stopAudio();
  await page.getByText("The live audio stopped. The call is still going.").waitFor();
  assert.equal((await c.watch()).status, "connected");
  step("losing the audio is shown, and the call goes on");

  await page.getByRole("button", { name: "Hang up" }).tap();
  await page.getByRole("button", { name: "Keep going" }).tap();
  assert.equal(c.xaiHangups, 0);
  await page.getByRole("button", { name: "Hang up" }).tap();
  await page.getByRole("dialog").getByRole("button", { name: "Hang up" }).tap();
  await until("the hangup", () => c.xaiHangups === 1);
  await c.twilio("completed");
  await page.getByRole("heading", { name: "Done" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Hang up" }).count(), 0);
  step("hanging up asks first, and then shows the report");

  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scrolling");
  await page.getByRole("link", { name: "All calls" }).tap();
  await page.getByRole("button", { name: "Sign out", exact: true }).tap();
  await page.getByLabel("Token").waitFor();
  await list.evaluate(() => dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await list.getByLabel("Token").waitFor();
  const host = new URL(w.url).host;
  assert.deepEqual(requests.filter((r) => new URL(r).host !== host || r.includes(TOKEN)), []);
  assert.deepEqual(problems, []);
  step("signing out works, with no page errors, outside requests or token in a URL");
} finally {
  await browser.close();
  await w.stop();
}
