#!/usr/bin/env node
// Shows the web app with a made-up call, for development only. Nothing here is deployed, and nobody is called.
//   npm run preview
import { TOKEN } from "../tests/fakes.mjs";
import { ask, converse, listenIn, pastCalls, speak, startCall, startPreview } from "./story.mjs";

const w = await startPreview(8788);
await pastCalls(w);
const c = await startCall(w);
await converse(c);
await ask(c);
await listenIn(c);
speak(c);
console.log(`Page:    http://localhost:8788/calls/${c.id}\nToken:   ${TOKEN}\nPress Ctrl+C to stop.`);
process.on("SIGINT", () => w.stop().then(() => process.exit()));
