---
name: verify-phonecall
description: Check a change to phonecall (Worker, CLI, MCP or prompts) without placing a call. Use after any edit in this repo and before opening a PR.
---

# Verify phonecall

Run this after `npm ci`:

```sh
npm run verify
```

It runs the type check, the tests, and a Wrangler dry-run build. It needs no credentials. Never check a change by placing a call, deploying, or running `npm run setup`.

If you changed `web/`, `dev/`, `src/web.ts`, `src/live.ts`, `src/recording.ts` or `src/wav.ts`, also check the pages in Chromium:

```sh
npm run check:browser
```

It signs in, follows a fake call, listens to generated tones, answers a question and hangs up. It also plays, searches, keeps and deletes a recording. If the browser is missing, run `npx playwright-core install chromium`. For a change to how a page looks, run `node dev/shots.mjs <folder>` with a folder outside the repo, and open the screenshots.

To run one test, use `node --test --test-name-pattern="watch" tests/call-endings.test.mjs`.

## The fakes

The `tests/call-*.test.mjs` files, `tests/web.test.mjs` and `tests/recording.test.mjs` run the real Worker and Durable Objects in local workerd. `tests/audio.test.mjs` tests the audio decoder and playback buffer in Node.

- `tests/calls.mjs` has what the call tests share. Files run at the same time, so add slow tests to a short file or a new one.
- `tests/fakes.mjs` answers every request that leaves the Worker, as Twilio or xAI. A request with no fake fails the run. Pass `fakes` to `w.call()` to change an answer for one call.
- `w.signIn()`, `w.browse()` and `w.socket()` act as a browser. `c.openStream()` acts as Twilio's copy of the audio.
- `tests/worker.ts` wraps the Worker so tests can seed storage, restart an object and fire its alarm. It runs `setTimeout` and request timeouts 20 times faster. Alarms keep real time, so tests fire them with `fireAlarm()`.

The fakes can't show how real Twilio, xAI or audio behave. Say so when a change depends on that, and point to `docs/live-checks.md`. Those checks cost money and are run only when the owner asks.
