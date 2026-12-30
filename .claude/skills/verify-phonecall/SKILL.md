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

To run one test, use `node --test --test-name-pattern="watch" tests/call.test.mjs`.

## The fakes

`tests/call.test.mjs` runs the real Worker, Durable Objects and CLI in local workerd.

- `tests/fakes.mjs` answers every request that leaves the Worker, as Twilio or xAI. A request with no fake fails the run. Pass `fakes` to `w.call()` to change an answer for one call.
- `tests/worker.ts` wraps the Worker so tests can seed storage, restart an object and fire its alarm. It runs `setTimeout` and request timeouts 20 times faster. Alarms keep real time, so tests fire them with `fireAlarm()`.

The fakes can't show how real Twilio, xAI or audio behave. Say so when a change depends on that, and point to `docs/live-checks.md`, which a person runs after a deploy.
