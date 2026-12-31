#!/usr/bin/env node
// Takes a screenshot of every page and state. Usage: node dev/shots.mjs <folder>
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { TOKEN } from "../tests/fakes.mjs";
import { ask, converse, finish, listenIn, pastCalls, speak, startCall, startPreview } from "./story.mjs";

const out = process.argv[2];
if (!out) throw new Error("say where to save the screenshots");
mkdirSync(out, { recursive: true });

const SCREENS = [
  { size: "390x844", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
  { size: "1440x900", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
];
const browser = await chromium.launch({ args: ["--autoplay-policy=user-gesture-required"] });

const w = await startPreview();
const pages = [];
for (const { size, ...options } of SCREENS)
  for (const colorScheme of ["light", "dark"]) {
    const context = await browser.newContext({ ...options, colorScheme });
    pages.push({ page: await context.newPage(), size, colorScheme });
  }
const each = (fn) => Promise.all(pages.map(({ page }) => fn(page)));
const shoot = async (name) => {
  for (const { page, size, colorScheme } of pages) await page.screenshot({ path: `${out}/script-${name}-${size}-${colorScheme}.png` });
};
const open = (path) => each((page) => page.goto(w.url + path).then(() => page.waitForSelector("h1")));

await open("");
await shoot("sign-in");
await each(async (page) => {
  await page.getByLabel("Token").fill(TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("heading", { name: "Calls" }).waitFor();
});
await pastCalls(w);
const c = await startCall(w);
await converse(c);
const stopAudio = await listenIn(c);
speak(c);
await open("");
await each((page) => page.getByText("On the call", { exact: true }).waitFor());
await shoot("calls");
const failHangup = async (page) => {
  await page.getByRole("button", { name: "Hang up" }).click();
  await page.getByText("Couldn't hang up.").waitFor();
};
await each((page) => page.route("**/hangup", (route) => route.fulfill({ status: 502, json: { error: "The phone network didn't accept it." } })));
await each(failHangup);
await shoot("calls-hangup-failed");
await open(`calls/${c.id}`);
await each((page) => page.getByText("Could you waive").first().waitFor());
await shoot("live");
// A phone starts with the brief closed.
await each(async (page) => {
  if (!(await page.locator("details.brief").evaluate((el) => el.open))) await page.locator("details.brief summary").click();
});
await shoot("brief-open");
await each((page) => page.getByRole("button", { name: "Read the whole brief" }).click());
await shoot("brief");
await each((page) => page.locator(".brief-all").evaluate((el) => (el.scrollTop = el.scrollHeight)));
await shoot("brief-private");
await each((page) => page.keyboard.press("Escape"));
await each(failHangup);
await shoot("live-hangup-failed");
await each((page) => page.unroute("**/hangup"));

await each((page) => page.getByRole("button", { name: "Listen", exact: true }).click());
await each((page) => page.getByText("Listening live").waitFor());
await each((page) => page.waitForTimeout(800));
await shoot("listening");
await each((page) => page.getByRole("button", { name: "Stop listening" }).click());

await ask(c);
await open(`calls/${c.id}`);
await each((page) => page.getByLabel("Your answer").waitFor());
await shoot("question");

c.tool("check_messages", "{}");
await c.api("POST", `/jobs/${c.id}/reply`, { question_id: "q1", answer: "Ask if they can waive it. If not, the fee is fine." });
stopAudio();
await each((page) => page.getByText("Audio unavailable").waitFor());
await shoot("unavailable");

await finish(c);
await open(`calls/${c.id}`);
await each((page) => page.getByRole("heading", { name: "Done" }).waitFor());
await each((page) => page.getByRole("region", { name: "Cost" }).getByText("$0.0420").waitFor());
await shoot("ended");
await each((page) => page.locator(".report-check").evaluate((el) => el.scrollIntoView({ block: "center" })));
await shoot("check-this");
await each((page) => page.locator(".costs").evaluate((el) => el.scrollIntoView()));
await shoot("cost");
await open("");
await each((page) => page.locator(".calls-cost").first().waitFor());
await shoot("calls-cost");
await w.stop();
await browser.close();
