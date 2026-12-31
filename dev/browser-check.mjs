#!/usr/bin/env node
// Uses the real pages in Chromium against the local Worker, with Twilio and xAI faked: npm run check:browser
// It needs a browser once: npx playwright-core install chromium
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { parseBrief, sentText } from "../src/brief.ts";
import { brief, price, Response, TOKEN, until } from "../tests/fakes.mjs";
import { ask, BRIEF, converse, finish, listenIn, QUESTION, speak, startCall, startPreview } from "./story.mjs";
import { AGENT_HZ, sendTones, THEM_HZ } from "./tones.mjs";

const w = await startPreview();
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
  const refresh = async () => {
    const refreshed = list.waitForResponse((r) => r.url().endsWith("/app/calls"));
    await list.clock.runFor(15_000);
    await (await refreshed).finished();
    await list.waitForTimeout(100);
  };
  await refresh();
  await c.twilio("ringing");
  await refresh();
  await list.getByText("Ringing").waitFor();
  step("the list keeps itself up to date");

  await converse(c);
  await page.getByText("Alex pressed 1").waitFor();
  await page.getByText("Alex is staying quiet").waitFor();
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
  await until("the hangup", () => c.xaiHangups === 1);
  await c.twilio("completed");
  await page.getByRole("heading", { name: "Done" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Hang up" }).count(), 0);
  step("one tap hangs up, and then the report shows");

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
  await checkLayout();
  await checkHangup();
  await checkBrief();
  await checkBriefParts();
  await checkRecording();
  await checkCosts();
} finally {
  await browser.close();
  await w.stop();
}

// What must be right on a phone and on a computer.
async function checkLayout() {
  const w = await startPreview();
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
      assert.match(await words.locator("..").innerText(), /^Alex\n/);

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
    step(`words being spoken have a name, and Hang up is away from the sound buttons`);

    await ask(c, QUESTION, 0);
    await each(async (p) => {
      await p.getByRole("heading", { name: QUESTION }).waitFor();
      await p.getByText(/^0:\d\d left to answer$/).waitFor();
      assert.equal(await p.getByRole("log").getByText(QUESTION).count(), 0);
      assert.equal(await p.getByRole("alert").filter({ hasText: QUESTION }).count(), 1);
    });
    const [a, s, form] = [await box(answerBox), await box(send), await box(page.locator(".question form"))];
    assert.ok(Math.abs(a.width - form.width) < 1 && form.width > 300, `the answer box is ${a.width}px of ${form.width}px`);
    assert.ok(s.y >= a.y + a.height, "Send answer is below the answer box");
    const panel = await pages[1].evaluate(() => {
      const [q, column] = [".question", ".dock"].map((x) => document.querySelector(x).getBoundingClientRect());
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
    step(`a waiting question shows once, can be answered above a phone keyboard, and joins the transcript with its answer`);

    await ask(c, "Is Dr. Osei okay?", 0);
    await each((p) => p.getByRole("log").getByText("The time ran out.").waitFor({ timeout: 25_000 }));
    await page.getByText("Time's up. Alex tells them you'll get back to them, and carries on. You can still answer.").waitFor();
    await answerBox.fill("Yes, anyone is fine.");
    await send.tap();
    await each((p) => p.getByRole("log").getByText("You answered late").waitFor());
    await ask(c, "Can Robin arrive early?", 0);
    await page.getByRole("heading", { name: "Can Robin arrive early?" }).waitFor();
    await c.twilio("completed");
    await each((p) => p.getByRole("log").getByRole("listitem").filter({ hasText: "Can Robin arrive early?" }).getByText("The call ended first.").waitFor());
    stopAudio();
    assert.deepEqual(problems, []);
    step(`a question that runs out of time, or that the call outlives, is in the transcript as not answered`);
  } finally {
    await w.stop();
  }
}

// One tap ends a call, from its page and from the list, and a failure can be tried again.
async function checkHangup() {
  const w = await startPreview();
  const RED = "rgb(179, 38, 30)";
  try {
    for (const [size, tens, options] of [["phone", 3, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }], ["computer", 4, { viewport: { width: 1440, height: 900 } }]]) {
      const context = await browser.newContext(options);
      const press = (button) => (options.hasTouch ? button.tap() : button.click());
      const looks = (button) =>
        button.evaluate((el) => {
          const { backgroundColor, color, opacity } = getComputedStyle(el);
          return { text: el.textContent, backgroundColor, color, opacity, off: el.getAttribute("aria-disabled"), height: el.getBoundingClientRect().height >= 44, inLink: !!el.closest("a"), focused: el === document.activeElement };
        });
      const READY = { text: "Hang up", backgroundColor: RED, color: "rgb(255, 255, 255)", opacity: "1", off: "false", height: true, inLink: false };
      const BUSY = { ...READY, text: "Hanging up", off: "true" };
      const noDialog = async (p) => assert.equal(await p.locator("dialog[open]").count(), 0);
      // Holds the next hangup request back until it is told how to answer.
      const holdHangup = async (p) => {
        const held = Promise.withResolvers();
        await p.route("**/hangup", (route) => held.resolve(route), { times: 1 });
        return () => held.promise;
      };
      const refuse = (route) => route.fulfill({ status: 502, json: { error: "The phone network didn't accept it" } });

      const c = await startCall(w, `+141555501${tens}1`);
      await c.connect();
      await c.say("Hello?");
      const page = await context.newPage();
      page.on("pageerror", (e) => problems.push(e.message));
      await page.goto(`${w.url}calls/${c.id}`);
      await page.getByLabel("Token").fill(TOKEN);
      await press(page.getByRole("button", { name: "Sign in" }));
      await page.getByText("Recording this call", { exact: true }).waitFor();
      const button = page.locator(".hangup button");
      const redThings = await page.evaluate((red) => [...document.querySelectorAll("body *")].filter((el) => el.checkVisibility() && getComputedStyle(el).backgroundColor === red).map((el) => el.textContent), RED);
      assert.deepEqual(redThings, ["Hang up"], "the only solid red thing");
      let route = await holdHangup(page);
      await press(button);
      await noDialog(page);
      assert.partialDeepStrictEqual(await looks(button), BUSY);
      await refuse(await route());
      await page.getByRole("alert").filter({ hasText: "Couldn't hang up. The phone network didn't accept it. Try again." }).waitFor();
      assert.partialDeepStrictEqual(await looks(button), READY);
      assert.equal(c.xaiHangups, 0);

      await page.evaluate(() => {
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        AbortSignal.timeout = (ms) => timeout((globalThis.limit = ms) / 50);
      });
      await page.route("**/hangup", () => {}, { times: 1 });
      await press(button);
      await page.getByRole("alert").filter({ hasText: "There was no answer" }).waitFor();
      assert.equal(await page.evaluate(() => globalThis.limit), 25_000);
      assert.equal(c.xaiHangups, 0);

      await press(button);
      await until("the second try to hang up", () => c.xaiHangups === 1);
      await noDialog(page);
      await c.twilio("completed");
      await page.getByRole("heading", { name: "Done" }).waitFor();
      assert.equal(await button.isVisible(), false);
      step(`one tap hangs up on the call page, and a refused or unanswered try can be repeated (${size})`);

      const ringing = await startCall(w, `+141555501${tens}2`);
      await ringing.twilio("ringing");
      const other = await startCall(w, `+141555501${tens}3`);
      const listContext = await browser.newContext({ ...options, storageState: await context.storageState() });
      const list = await listContext.newPage();
      list.on("pageerror", (e) => problems.push(e.message));
      let loads = 0;
      list.on("request", (r) => (loads += r.url().endsWith("/app/calls") ? 1 : 0));
      await list.clock.install();
      await list.goto(w.url);
      const row = (number) => list.getByRole("listitem").filter({ hasText: number });
      const [mine, others] = [row(`(415) 555-01${tens}2`), row(`(415) 555-01${tens}3`)];
      await mine.getByText("Ringing").waitFor();
      assert.equal(await list.getByRole("button", { name: /^Hang up/ }).count(), 2);
      assert.equal(await row(`(415) 555-01${tens}1`).getByRole("button").count(), 0);
      const end = mine.locator(".hangup button");
      assert.ok(await mine.getByRole("button", { name: `Hang up (415) 555-01${tens}2`, exact: true }).isVisible());
      assert.partialDeepStrictEqual(await looks(end), READY);
      const [b, l] = [await end.boundingBox(), await mine.getByRole("link").boundingBox()];
      const gap = Math.max(b.y - l.y - l.height, b.x - l.x - l.width);
      assert.ok(gap >= 16, `Hang up is ${gap}px from the link`);
      const brief = await mine.locator(".calls-brief").boundingBox();
      assert.ok(brief.width >= 180, `the brief has ${brief.width}px`);
      assert.ok(await list.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scrolling");
      // The fake clock also runs the time limits of requests, so it moves once and then waits.
      const refresh = async () => {
        const answered = list.waitForResponse((r) => r.url().endsWith("/app/calls"));
        await list.clock.runFor(15_000);
        await answered;
      };

      route = await holdHangup(list);
      await press(end);
      assert.partialDeepStrictEqual(await looks(end), BUSY);
      await refuse(await route());
      const failed = mine.getByRole("alert").filter({ hasText: "Couldn't hang up." });
      await failed.waitFor();
      await end.focus();
      await other.twilio("ringing");
      await refresh();
      await others.getByText("Ringing").waitFor();
      assert.ok(await failed.isVisible());
      assert.partialDeepStrictEqual(await looks(end), { ...READY, focused: true });
      assert.deepEqual(ringing.phoneHangups, []);

      route = await holdHangup(list);
      await list.keyboard.press("Enter");
      const held = await route();
      assert.equal(await failed.count(), 0);
      await other.connect();
      await refresh();
      await others.getByText("On the call", { exact: true }).waitFor();
      assert.partialDeepStrictEqual(await looks(end), { ...BUSY, focused: true });
      const accepted = list.waitForResponse("**/hangup");
      await held.continue();
      assert.equal((await accepted).status(), 204);
      await until("the ringing call to be canceled", () => ringing.phoneHangups[0] === "canceled");
      await until("the call to be reported as still up", async () => {
        await list.clock.runFor(5000);
        return mine.getByRole("alert").filter({ hasText: "The call still seems to be up. Try again." }).isVisible();
      });
      assert.partialDeepStrictEqual(await looks(end), { ...READY, focused: true });
      await list.keyboard.press("Enter");
      await until("the second try", async () => (await looks(end)).text === "Hanging up");
      await ringing.twilio("canceled");
      await until("the button to go", async () => {
        await list.clock.runFor(2000);
        return (await end.count()) === 0;
      });
      assert.ok(await mine.getByRole("link").evaluate((el) => el === document.activeElement), "focus moves to the call");
      assert.equal(list.url(), w.url);
      await noDialog(list);
      await list.waitForTimeout(300);
      loads = 0;
      await list.clock.runFor(14_000);
      await list.waitForTimeout(300);
      assert.ok(loads <= 1, `one refresh loop, not ${loads} loads in 14 seconds`);

      await listContext.clearCookies();
      await press(others.locator(".hangup button"));
      await list.getByText("You were signed out.").waitFor();
      assert.equal(other.xaiHangups, 0);
      await other.twilio("completed");
      await other.done();
      assert.deepEqual(problems, []);
      step(`a live call can be ended from the list by tap and by keyboard, and a refresh keeps its state (${size})`);
      await context.close();
      await listContext.close();
    }
  } finally {
    await w.stop();
  }
}

// A finished call can be played, searched, kept and deleted on a phone.
async function checkRecording() {
  const w = await startPreview();
  const SIDE = 15;
  try {
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await phone.newPage();
    page.on("pageerror", (e) => problems.push(e.message));
    const signIn = async () => {
      await page.getByLabel("Token").fill(TOKEN);
      await page.getByRole("button", { name: "Sign in" }).tap();
    };
    const player = page.getByRole("region", { name: "Recording" });
    const button = (name) => player.getByRole("button", { name, exact: true });

    const plain = await w.call({}, { record: false });
    await plain.connect();
    await plain.say("Hello?");
    await page.goto(`${w.url}calls/${plain.id}`);
    await signIn();
    await page.getByText("Not recording", { exact: true }).waitFor();
    await plain.twilio("completed");
    await page.getByRole("heading", { name: "Done" }).waitFor();
    assert.equal(await player.count(), 0);
    await page.getByText("This call wasn't recorded, so there's nothing to play back.").waitFor();
    assert.equal(await page.getByRole("region", { name: "Live audio" }).count(), 0);
    step("a call that isn't recorded says so, and has no player");

    const c = await startCall(w);
    await c.connect();
    await c.say("Hello?");
    await page.goto(`${w.url}calls/${c.id}`);
    await page.getByText("Recording this call", { exact: true }).waitFor();
    assert.equal(await player.count(), 0);
    const stream = await c.openStream();
    sendTones(stream, SIDE);
    stream.send({ event: "stop" });
    await until("the stream to close", () => stream.closed !== null);
    // The first try to play it fails.
    const file = (url) => url.pathname.endsWith("/recording");
    await phone.route(file, (route) => route.abort());
    await c.twilio("completed");
    await player.waitFor();
    assert.equal(await page.getByText("Recording this call", { exact: true }).isVisible(), false);
    await button("Try again").waitFor();
    await player.getByText("The recording can't be played.").waitFor();
    await phone.unroute(file);

    // Listens to what the audio element plays.
    const audio = page.locator("audio");
    const loudest = () =>
      audio.evaluate(async (el, tones) => {
        if (!globalThis.playing) {
          const context = new AudioContext();
          globalThis.playing = new AnalyserNode(context, { fftSize: 8192, smoothingTimeConstant: 0 });
          context.createMediaElementSource(el).connect(globalThis.playing).connect(context.destination);
        }
        const { playing } = globalThis;
        const bins = new Float32Array(playing.frequencyBinCount);
        playing.getFloatFrequencyData(bins);
        const at = (hz) => bins[Math.round((hz * playing.fftSize) / playing.context.sampleRate)];
        const [first, second] = tones.map(at);
        return Math.max(first, second) < -60 ? null : first > second + 30 ? tones[0] : second > first + 30 ? tones[1] : null;
      }, [THEM_HZ, AGENT_HZ]);
    const now = () => audio.evaluate((el) => el.currentTime);

    await button("Try again").tap();
    await button("Pause").waitFor();
    await until("the recording to play", async () => (await now()) > 0.5);
    await until("their side", async () => (await loudest()) === THEM_HZ);
    assert.equal(await player.getByText("The recording can't be played.").count(), 0);
    const seek = player.getByLabel("Position in the recording");
    const bar = await seek.boundingBox();
    await seek.tap({ position: { x: bar.width * 0.7, y: bar.height / 2 } });
    await until("the new position", async () => (await now()) > SIDE + 3);
    await until("the caller's side", async () => (await loudest()) === AGENT_HZ);
    await button("Pause").tap();
    await button("Play").waitFor();
    const stopped = await now();
    await page.waitForTimeout(300);
    assert.equal(await now(), stopped);
    await player.getByText(/^0:2\d \/ 0:30$/).waitFor();
    step("a recording can be retried, played, searched and paused, and both sides are in it");

    const controls = [button("Play"), seek, player.getByRole("link", { name: "Download" }), button("Keep"), button("Delete")];
    for (const el of controls) {
      const b = await el.boundingBox();
      assert.ok(b.height >= 44 && b.width >= 44 && b.x >= 0 && b.x + b.width <= 390, `big enough for a thumb: ${JSON.stringify(b)}`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scrolling");
    const downloading = page.waitForEvent("download");
    await player.getByRole("link", { name: "Download" }).tap();
    assert.equal((await downloading).suggestedFilename(), `phonecall-${c.id}.wav`);

    await player.getByText(/^It will be deleted on .+, unless you keep it\.$/).waitFor();
    await button("Keep").tap();
    await player.getByText("Kept until you delete it.").waitFor();
    assert.equal(await button("Keep").count(), 0);

    await phone.clearCookies();
    await button("Delete").tap();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).tap();
    await page.getByText("You were signed out.").waitFor();
    await signIn();
    await button("Delete").tap();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).tap();
    assert.ok(await button("Play").isVisible());
    await button("Delete").tap();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).tap();
    await player.getByText("You deleted this recording.").waitFor();
    assert.equal(await button("Play").count(), 0);
    assert.deepEqual(await c.stub.recordingRows(), []);
    assert.deepEqual(problems, []);
    step("a recording can be downloaded, kept, and deleted after a confirmation, and a signed-out page asks for the token");
  } finally {
    await w.stop();
  }
}

// A finished call and the list show what it cost, on a phone.
async function checkCosts() {
  const w = await startPreview();
  try {
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await phone.newPage();
    page.on("pageerror", (e) => problems.push(e.message));
    const c = await startCall(w);
    let ready = false;
    c.fakes.price = () => Response.json(price(ready ? "-0.04200" : null));
    await c.connect();
    const stream = await c.openStream();
    await c.say("Hello?");
    await c.stub.age(136_000);
    await page.goto(`${w.url}calls/${c.id}`);
    await page.getByLabel("Token").fill(TOKEN);
    await page.getByRole("button", { name: "Sign in" }).tap();
    await page.getByText("On the call", { exact: true }).waitFor();
    const costs = page.getByRole("region", { name: "Cost" });
    assert.equal(await costs.count(), 0);
    stream.send({ event: "stop" });
    await c.twilio("completed", { CallDuration: "136" });
    await costs.getByText("partly estimated, waiting for Twilio").first().waitFor();
    const row = (label) => costs.getByRole("listitem").filter({ hasText: label });
    assert.match(await row("Phone call").innerText(), /Waiting for Twilio/);
    ready = true;
    await c.stub.age(60_000);
    await c.stub.fireAlarm();
    await row("Phone call").getByText("$0.0420").waitFor({ timeout: 20_000 });
    assert.match(await row("Phone call").innerText(), /billed/);
    assert.match(await row("Copy of the audio").innerText(), /\$0\.0132\s+estimated/);
    assert.match(await row("Caller's voice").innerText(), /\$0\.1\d{3}\s+estimated/);
    assert.match(await row("Writing the report").innerText(), /\$0\.0031\s+billed/);

    const top = async (locator) => (await locator.boundingBox()).y;
    const order = [page.getByRole("region", { name: "Report", exact: true }), costs, costs.locator(".cost-total"), row("Phone call"), page.getByRole("region", { name: "Conversation" })];
    const tops = await Promise.all(order.map(top));
    assert.deepEqual(tops, [...tops].sort((a, b) => a - b), "the report, then the total, then the lines");
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    assert.ok(await fits(), "no sideways scrolling");
    await page.getByRole("link", { name: "All calls" }).tap();
    const listed = page.getByRole("listitem");
    await listed.getByText(/^about \$0\.\d\d$/).waitFor();
    await listed.getByText("Done", { exact: true }).waitFor();
    assert.ok(await fits(), "no sideways scrolling in the list");
    assert.deepEqual(problems, []);
    step("a finished call shows what it cost, marks each amount, and fills in a late price, and the list shows how it went");
  } finally {
    await w.stop();
  }
}

// The brief shows whole lines only and never ends on a heading, all of it can be read, and a question takes its place without changing the owner's choice.
async function checkBrief() {
  const w = await startPreview();
  const SHORT = brief();
  const WRAPPED = brief(
    Object.fromEntries(
      Object.entries(BRIEF).map(([name, value]) => {
        const wrap = (text) => `${text} ${"Robin is free on weekday mornings, and would like Dr. Osei. ".repeat(3)}`.trim();
        return [name, name === "facts" ? value.map((f) => ({ ...f, detail: wrap(f.detail) })) : Array.isArray(value) ? value.map(wrap) : value];
      }),
    ),
  );
  const LONG = brief({ facts: Array.from({ length: 60 }, (_, i) => ({ label: `Fact ${i + 1}`, detail: "Robin is free on weekday mornings, and would like Dr. Osei." })) });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", (e) => problems.push(e.message));
    await page.goto(w.url);
    await page.getByLabel("Token").fill(TOKEN);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("heading", { name: "Calls" }).waitFor();
    const details = page.locator("details.brief");
    const more = page.getByRole("button", { name: "Read the whole brief" });
    const short = page.getByRole("button", { name: "Read the brief" });
    const dialog = page.getByRole("dialog", { name: "The brief" });
    const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const checkText = async (long, at) => {
      await settle();
      const t = await page.locator(".brief-text").evaluate((el) => {
        const line = parseFloat(getComputedStyle(el).lineHeight);
        const { bottom, height } = el.getBoundingClientRect();
        const head = el.closest(".call-head");
        return { lines: height / line, hidden: el.scrollHeight - el.clientHeight, bottom, dock: document.querySelector(".dock").getBoundingClientRect().top, headScrolls: head.scrollHeight - head.clientHeight };
      });
      const about = `${at}: ${JSON.stringify(t)}`;
      assert.ok(Math.abs(t.lines - Math.round(t.lines)) < 0.05 && t.lines > 1.9, `whole lines at ${about}`);
      assert.ok(t.bottom <= t.dock && t.headScrolls <= 1, `the brief is clear of the dock at ${about}`);
      assert.equal(await more.isVisible(), t.hidden > 1, `a button when text is hidden at ${about}`);
      if (long) assert.ok(t.hidden > 1, `the long brief is cut at ${about}`);
    };
    // What can really be seen of the brief. Returns whether a heading had room but its first item didn't.
    const checkEnd = async (page, height, at) => {
      const t = await page.evaluate(async (height) => {
        const frame = () => new Promise((r) => requestAnimationFrame(r));
        while (innerHeight !== height) await frame();
        await frame();
        await frame();
        const el = document.querySelector(".brief-text");
        const line = parseFloat(getComputedStyle(el).lineHeight);
        const { bottom } = el.getBoundingClientRect();
        const lines = [];
        const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        while (texts.nextNode()) {
          const { parentElement: parent } = texts.currentNode;
          const range = new Range();
          range.selectNodeContents(texts.currentNode);
          for (const r of range.getClientRects()) {
            const middle = (r.top + r.bottom) / 2;
            lines.push({ heading: !!parent.closest("h3"), shown: getComputedStyle(parent).visibility === "visible", top: middle - line / 2, end: middle + line / 2, text: texts.currentNode.data.slice(0, 40) });
          }
        }
        const seen = lines.filter((l) => l.shown && l.top < bottom - 1.5);
        return {
          last: seen.at(-1),
          bottom,
          cut: seen.filter((l) => l.end > bottom + 1.5).length,
          hidden: lines.length - seen.length,
          button: document.querySelector(".brief-more").checkVisibility(),
          hard: lines.some((l) => l.heading && !l.shown && l.end <= bottom + 1.5),
        };
      }, height);
      const about = `${at}, ${height}px: ${JSON.stringify(t)}`;
      assert.ok(t.last, `the brief shows something at ${about}`);
      assert.ok(!t.last.heading, `the brief ends on a heading at ${about}`);
      assert.equal(t.cut, 0, `whole lines at ${about}`);
      assert.equal(t.button, t.hidden > 0, `a button when text is hidden at ${about}`);
      return t.hard;
    };
    const checkDialog = async (button, expected) => {
      await button.focus();
      await page.keyboard.press("Enter");
      await dialog.waitFor();
      // The prepared brief comes first, and what was sent is below it.
      const [ready, sent] = (await dialog.locator(".brief-all").textContent()).split("As it was sent");
      assert.equal(ready, expected);
      assert.match(sent, /^who: /);
      const text = dialog.getByRole("region");
      const left = () => text.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      const hint = dialog.getByText("Scroll down for the rest.");
      if ((await left()) > 2) {
        assert.ok(await hint.isVisible());
        await page.keyboard.press("End");
        await until("the end of the brief, by keyboard", async () => (await left()) < 2);
        await page.keyboard.press("Home");
        await until("the start of the brief", async () => text.evaluate((el) => el.scrollTop === 0));
        await text.hover();
        await page.mouse.wheel(0, 100_000);
        await until("the end of the brief, by mouse", async () => (await left()) < 2);
      }
      await until("no scroll hint at the end", async () => !(await hint.isVisible()));
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
    };

    for (const [name, about] of [["short", SHORT], ["long", LONG]]) {
      const c = await startCall(w, undefined, about);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${w.url}calls/${c.id}`);
      await converse(c);
      await page.getByText("Okay, I've got Tuesday").waitFor();
      const whole = await page.locator(".brief-text").textContent();
      for (const height of [900, 720, 600]) {
        await page.setViewportSize({ width: 1440, height });
        await checkText(about === LONG, `${name}, ${height}px`);
      }
      if (about === LONG) await checkDialog(more, whole);
      await page.setViewportSize({ width: 390, height: 844 });
      await checkText(about === LONG, `${name}, phone`);

      let asked = 0;
      for (const open of [true, false]) {
        await page.setViewportSize({ width: 1440, height: 900 });
        if ((await details.evaluate((el) => el.open)) !== open) await details.locator("summary").click();
        const reading = open && about === LONG;
        if (reading) await more.click();
        await ask(c, `Question ${++asked}: is Dr. Osei okay?`, 0);
        await short.waitFor();
        if (reading) {
          assert.equal(await dialog.isVisible(), false, "a question isn't covered by the brief");
          assert.ok(await short.evaluate((el) => el === document.activeElement), "keyboard focus stays on the brief");
        }
        assert.equal(await details.isVisible(), false);
        for (const height of [900, 720]) {
          await page.setViewportSize({ width: 1440, height });
          await settle();
          const head = await page.locator(".call-head").evaluate((el) => el.scrollHeight - el.clientHeight);
          assert.ok(head <= 1, `everything above the question fits at ${height}px`);
          await checkDialog(short, whole);
        }
        await page.getByLabel("Your answer").fill("Yes.");
        await page.getByRole("button", { name: "Send answer" }).click();
        await details.waitFor();
        assert.equal(await details.evaluate((el) => el.open), open, "the owner's choice is kept");
        assert.equal(await short.isVisible(), false);
      }
    }

    // Every place where the brief can be cut, reached from both sides. A step is less than a line.
    const hard = {};
    const sweep = async (name, id, width, from, to) => {
      const at = `${name}, ${width}px wide`;
      const page = await context.newPage();
      page.on("pageerror", (e) => problems.push(e.message));
      await page.setViewportSize({ width, height: from });
      await page.goto(`${w.url}calls/${id}`);
      await page.locator(".brief-goal").first().waitFor({ state: "attached" });
      const details = page.locator("details.brief");
      if (!(await details.evaluate((el) => el.open))) await details.locator("summary").click();
      const heights = Array.from({ length: Math.floor((to - from) / 20) + 1 }, (_, i) => from + i * 20);
      const found = (hard[at] = []);
      for (const height of [...heights, ...heights.toReversed()]) {
        await page.setViewportSize({ width, height });
        if (await checkEnd(page, height, at)) found.push(height);
      }
      assert.ok(found.length, `a heading had to be hidden at some height, ${at}`);
      await page.close();
    };
    const swept = [];
    for (const [name, about] of [["every part", BRIEF], ["wrapped", WRAPPED]]) {
      const c = await startCall(w, undefined, about);
      swept.push(c);
      await Promise.all([[1440, 480, 1100], [900, 480, 1100], [390, 500, 950]].map((size) => sweep(name, c.id, ...size)));
    }

    // The same after the brief was out of sight while the window changed.
    const [parts] = swept;
    const cutAt = hard["every part, 1440px wide"];
    const height = cutAt[0];
    // The tallest window that cuts no heading, which depends on how long the brief is.
    let tall = 1100;
    while (cutAt.includes(tall)) tall -= 20;
    assert.ok(tall > height);
    const resize = (height) => page.setViewportSize({ width: 1440, height });
    await resize(tall);
    await page.goto(`${w.url}calls/${parts.id}`);
    await converse(parts);
    await page.getByText("Okay, I've got Tuesday").waitFor();
    if (!(await details.evaluate((el) => el.open))) await details.locator("summary").click();
    for (const [from, to] of [[tall, height], [height, tall]]) {
      await resize(from);
      await checkEnd(page, from, "before closing");
      await details.locator("summary").click();
      await resize(to);
      await settle();
      await details.locator("summary").click();
      assert.equal(await checkEnd(page, to, "opened again"), to === height);
    }
    await details.locator("summary").click();
    await parts.say("Said while the brief was closed.");
    await page.getByText("Said while the brief was closed.").waitFor();
    await resize(height);
    await parts.say("Said after the window changed.");
    await page.getByText("Said after the window changed.").waitFor();
    await details.locator("summary").click();
    assert.ok(await checkEnd(page, height, "opened after the call went on"));
    await details.locator("summary").click();
    await parts.say("Said while it was closed again.");
    await page.getByText("Said while it was closed again.").waitFor();
    await details.locator("summary").click();
    assert.ok(await checkEnd(page, height, "opened again at the same size"));
    await ask(parts, QUESTION, 0);
    await short.waitFor();
    await resize(height);
    await page.getByLabel("Your answer").fill("Yes.");
    await page.getByRole("button", { name: "Send answer" }).click();
    await details.waitFor();
    assert.ok(await checkEnd(page, height, "after a question"));

    const c = await startCall(w, undefined, LONG);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${w.url}calls/${c.id}`);
    await converse(c);
    await page.getByText("Okay, I've got Tuesday").waitFor();
    if (!(await details.evaluate((el) => el.open))) await details.locator("summary").click();
    await settle();
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await settle();
    await ask(c, QUESTION, 0);
    await short.waitFor();
    await page.waitForTimeout(300);
    const fromEnd = () => page.evaluate(() => document.documentElement.scrollHeight - scrollY - innerHeight);
    assert.ok((await fromEnd()) < 80, `the transcript still follows the call, ${await fromEnd()}px from the end`);
    await page.evaluate(() => scrollTo(0, 0));
    await settle();
    await c.say("Are you still there?");
    const jump = page.getByRole("button", { name: "Jump to latest" });
    await jump.waitFor();
    await jump.click({ timeout: 2000 });
    await until("the newest line", async () => (await fromEnd()) < 80);
    assert.deepEqual(problems, []);
    step("the brief never shows part of a line or ends on a heading, can be read in full by mouse and keyboard, and comes back as it was after a question");
  } finally {
    await w.stop();
  }
}

// Every part of the brief can be read at both widths, and the list and the report show what came of it.
async function checkBriefParts() {
  const w = await startPreview();
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", (e) => problems.push(e.message));
    await page.goto(w.url);
    await page.getByLabel("Token").fill(TOKEN);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("heading", { name: "Calls" }).waitFor();
    const c = await startCall(w);
    await converse(c);
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    const shown = parseBrief(BRIEF).brief;
    const items = Object.values(shown).flat().map((v) => (typeof v === "string" ? v : `${v.label}: ${v.detail}`));
    for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport);
      await page.goto(w.url);
      const row = page.getByRole("listitem").filter({ hasText: "(415) 555-0123" });
      assert.equal(await row.locator(".calls-brief").textContent(), shown.goal);
      assert.ok(!(await row.textContent()).includes(BRIEF.private[0]));
      await page.goto(`${w.url}calls/${c.id}`);
      await page.getByText("Okay, I've got Tuesday").waitFor();
      const details = page.locator("details.brief");
      if (!(await details.evaluate((el) => el.open))) await details.locator("summary").click();
      await page.getByRole("button", { name: "Read the whole brief" }).click();
      const dialog = page.getByRole("dialog", { name: "The brief" });
      for (const text of items) {
        const line = dialog.locator("section:not(.brief-original), .brief-goal").getByText(text, { exact: true }).or(dialog.locator(".brief-goal").filter({ hasText: text })).first();
        await line.scrollIntoViewIfNeeded();
        assert.ok(await line.isVisible(), text);
      }
      const hidden = dialog.locator("section").filter({ has: page.getByRole("heading", { name: "Private, never said on the call" }) });
      assert.deepEqual(await hidden.getByRole("listitem").allTextContents(), BRIEF.private);
      const sent = dialog.locator("section").filter({ has: page.getByRole("heading", { name: "As it was sent" }) });
      await sent.scrollIntoViewIfNeeded();
      assert.equal(await sent.locator("p").textContent(), sentText(BRIEF));
      assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), "no sideways scrolling in the brief");
      assert.ok(await fits(), "no sideways scrolling");
      await page.keyboard.press("Escape");
    }

    // An answer that the caller can't use yet doesn't look delivered.
    await ask(c, QUESTION, 0);
    const note = "The caller gets this at its next turn.";
    await page.route("**/reply", (route) => route.fulfill({ json: { delivered: false, note } }));
    await page.getByLabel("Your answer").fill("Yes.");
    await page.getByRole("button", { name: "Send answer" }).click();
    await page.getByRole("status").filter({ hasText: note }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Sent" }).count(), 0);
    await page.unroute("**/reply");

    await finish(c);
    await c.api("POST", `/jobs/${c.id}/reply`, { question_id: "q1", answer: "Yes, pay the fee." });
    for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport);
      await page.goto(`${w.url}calls/${c.id}`);
      const report = page.getByRole("region", { name: "Report" });
      await report.getByRole("heading", { name: "Check this" }).waitFor();
      await report.getByText("Robin has a new insurance card").waitFor();
      await report.getByRole("heading", { name: /^Not passed on/ }).waitFor();
      await report.getByText(/Yes, pay the fee\.$/).waitFor();
      assert.ok(await fits(), "no sideways scrolling");
    }
    assert.deepEqual(problems, []);
    step("the page shows every part of the brief, marks private items, and shows late answers and facts to check");
  } finally {
    await w.stop();
  }
}
