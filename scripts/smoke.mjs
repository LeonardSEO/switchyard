/** Loads the built package and starts its gateway, on the Node version running this. */
import assert from "node:assert/strict";

const dist = new URL("../packages/adapter-pi/dist/", import.meta.url);
await import(new URL("pi.js", dist));
await import(new URL("opencode.js", dist));
const { createGateway } = await import(new URL("gateway.js", dist));

const gateway = await createGateway({ models: [] });
const health = await fetch(`http://127.0.0.1:${gateway.port}/healthz`);
assert.equal((await health.json()).ok, true);
await gateway.close();
console.log(`package works on Node ${process.version}`);
