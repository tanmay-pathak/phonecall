#!/usr/bin/env node
// Uses the real pages in Chromium against the local Worker, with Twilio and xAI faked: npm run check:browser
// It needs a browser once: npx playwright-core install chromium
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { TOKEN, until } from "../tests/fakes.mjs";
import { ask, converse, DESIGNS, listenIn, QUESTION, speak, startCall, startPreview } from "./story.mjs";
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
  await page.getByRole("button", { name: "Listen", exact: true }).tap();
  await page.getByText("Listening live").waitFor();
  await until("sound", async () => (await heard()).peak > 0.3);
  await page.waitForTimeout(500);
  const sound = await heard();
  for (const hz of [THEM_HZ, AGENT_HZ]) assert.ok(sound[hz] > sound[2500] + 30, `${hz} Hz stands out: ${JSON.stringify(sound)}`);
  step(`both sides are heard (peak ${sound.peak.toFixed(2)}, ${THEM_HZ} Hz and ${AGENT_HZ} Hz)`);

  await page.getByRole("button", { name: "Mute sound", exact: true }).tap();
  await page.getByText("Only your sound is off.").waitFor();
  await until("silence", async () => (await heard()).peak === 0);
  await page.getByRole("button", { name: "Unmute sound" }).tap();
  await until("sound again", async () => (await heard()).peak > 0.3);
  await page.getByRole("button", { name: "Stop listening" }).tap();
  await page.getByRole("button", { name: "Listen", exact: true }).tap();
  await page.getByText("Listening live").waitFor();
  assert.equal((await c.watch()).status, "connected");
  assert.deepEqual([...sentByAudioPage], ["ack"]);
  assert.equal(await page.evaluate(() => globalThis.micRequests), 0);
  step("mute and stop change only the sound here, and the page never sends audio or asks for a microphone");

  await ask(c);
  await page.getByLabel("Your answer").fill("Ask if they can waive it.");
  await page.getByRole("button", { name: "Send answer" }).tap();
  await page.getByText("You answered").waitFor();
  assert.ok((await c.events()).some((e) => e.type === "answer" && e.data.answer === "Ask if they can waive it."));
  step("a question can be answered");

  stopAudio();
  await page.getByText("The live audio stopped, and can't be restarted for this call.").waitFor();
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
  for (const design of DESIGNS) await checkLayout(design);
} finally {
  await browser.close();
  await w.stop();
}

// What both designs must get right, on a phone and on a computer.
async function checkLayout(design) {
  const w = await startPreview(design);
  try {
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    // Stands in for a phone keyboard, which covers the page and changes only the visual viewport.
    await phone.addInitScript(() => {
      const view = Object.assign(new EventTarget(), { height: innerHeight, offsetTop: 0, scale: 1 });
      Object.defineProperty(globalThis, "visualViewport", { value: view });
      globalThis.keyboard = (px) => {
        view.height = innerHeight - px;
        view.dispatchEvent(new Event("resize"));
      };
    });
    const computer = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const pages = [await phone.newPage(), await computer.newPage()];
    const [page] = pages;
    const each = (fn) => Promise.all(pages.map(fn));
    const box = (locator) => locator.boundingBox();
    const answerBox = page.getByLabel("Your answer");
    const send = page.getByRole("button", { name: "Send answer" });

    const c = await startCall(w, undefined, undefined, 15);
    await each(async (p) => {
      p.on("pageerror", (e) => problems.push(e.message));
      await p.goto(`${w.url}calls/${c.id}`);
      await p.getByLabel("Token").fill(TOKEN);
      await p.getByRole("button", { name: "Sign in" }).click();
    });
    await converse(c);
    speak(c);
    const stopAudio = await listenIn(c);
    await each(async (p) => {
      const words = p.getByText("Could you waive the fee this once, since");
      await words.waitFor();
      assert.match(await words.locator("..").innerText(), /^Sam\n/);

      await p.getByRole("button", { name: "Listen", exact: true }).click();
      await p.getByText("Listening live").waitFor();
      const hangup = p.getByRole("button", { name: "Hang up" });
      assert.equal(await p.getByRole("region", { name: "Live audio" }).getByRole("button", { name: "Hang up" }).count(), 0);
      const h = await box(hangup);
      for (const name of ["Mute sound", "Stop listening"]) {
        const b = await box(p.getByRole("button", { name, exact: true }));
        const gap = Math.max(b.y - h.y - h.height, h.y - b.y - b.height, b.x - h.x - h.width, h.x - b.x - b.width);
        assert.ok(gap > 100, `${name} is ${gap}px from Hang up`);
      }
    });
    step(`${design}: words being spoken have a name, and Hang up is away from the sound buttons`);

    await ask(c, QUESTION, 0);
    await each(async (p) => {
      await p.getByRole("heading", { name: QUESTION }).waitFor();
      await p.getByText(/seconds left\. Then Sam says they'll have to get back to them on that part, and carries on\./).waitFor();
      assert.equal(await p.getByRole("log").getByText(QUESTION).count(), 0);
      assert.equal(await p.getByRole("alert").filter({ hasText: QUESTION }).count(), 1);
    });
    const [a, s, form] = [await box(answerBox), await box(send), await box(page.locator(".question form"))];
    assert.ok(Math.abs(a.width - form.width) < 1 && form.width > 300, `the answer box is ${a.width}px of ${form.width}px`);
    assert.ok(s.y >= a.y + a.height, "Send answer is below the answer box");
    const panel = await pages[1].evaluate(() => {
      const [q, column] = [".question", ".question"].map((x, i) => (i ? document.querySelector(x).closest(".dock, .stage") : document.querySelector(x)).getBoundingClientRect());
      return [q.left - column.left, column.right - q.right];
    });
    assert.ok(Math.abs(panel[0] - panel[1]) <= 2 && panel[0] > 8, `the question panel is inset evenly: ${panel}`);

    // Whatever is drawn at the middle of these is what a click there would reach.
    for (const height of [900, 720]) {
      await pages[1].setViewportSize({ width: 1440, height });
      for (const el of [pages[1].getByRole("heading", { name: QUESTION }), pages[1].getByRole("button", { name: "Send answer" }), pages[1].getByRole("button", { name: "Hang up" })])
        await until(`nothing to cover the question at ${height}px`, () => el.evaluate((x) => {
          const r = x.getBoundingClientRect();
          return [r.top + 2, r.bottom - 2].every((y) => x.contains(document.elementFromPoint(r.left + r.width / 2, y)));
        }));
      const [brief, end] = [await box(pages[1].locator("details")), await box(pages[1].getByRole("button", { name: "Hang up" }))];
      assert.ok(brief.y >= end.y + end.height || brief.x >= end.x + end.width, `the brief is clear of Hang up at ${height}px`);
    }

    await answerBox.tap();
    await page.evaluate(() => globalThis.keyboard(380));
    await page.waitForTimeout(500);
    for (const el of [answerBox, send]) {
      const b = await box(el);
      assert.ok(b.y >= 0 && b.y + b.height <= 844 - 380, `the keyboard covers it: ${JSON.stringify(b)}`);
    }
    await answerBox.fill("Ask if they can waive it.");
    await send.tap();
    await page.evaluate(() => globalThis.keyboard(0));
    await each(async (p) => {
      const row = p.getByRole("log").getByRole("listitem").filter({ hasText: QUESTION });
      await row.getByText("Ask if they can waive it.").waitFor();
      assert.equal(await row.count(), 1);
      assert.equal(await p.getByRole("heading", { name: QUESTION }).count(), 0);
    });
    step(`${design}: a waiting question shows once, can be answered above a phone keyboard, and joins the transcript with its answer`);

    await ask(c, "Is Dr. Osei okay?", 0);
    await each((p) => p.getByRole("log").getByText("The time ran out.").waitFor({ timeout: 25_000 }));
    await page.getByText("Time's up. Sam says they'll have to get back to them on that part, and carries on. You can still answer.").waitFor();
    await answerBox.fill("Yes, anyone is fine.");
    await send.tap();
    await each((p) => p.getByRole("log").getByText("You answered late").waitFor());
    await ask(c, "Can Robin arrive early?", 0);
    await page.getByRole("heading", { name: "Can Robin arrive early?" }).waitFor();
    await c.twilio("completed");
    await each((p) => p.getByRole("log").getByRole("listitem").filter({ hasText: "Can Robin arrive early?" }).getByText("The call ended first.").waitFor());
    stopAudio();
    assert.deepEqual(problems, []);
    step(`${design}: a question that runs out of time, or that the call outlives, is in the transcript as not answered`);
  } finally {
    await w.stop();
  }
}
