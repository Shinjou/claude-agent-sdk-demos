import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentSession, MessageQueue } from "./ai-client.js";

test("the real agent refuses to start under the test runner", () => {
  assert.throws(() => new AgentSession("c1", "http://127.0.0.1:0"), /must not be constructed under the test runner/);
});

test("closing the input queue ends an iteration that is waiting for a message", async () => {
  const q = new MessageQueue();
  const seen: string[] = [];
  const done = (async () => {
    for await (const m of q) seen.push(m.message.content);
  })();
  q.push("one");
  await new Promise((r) => setTimeout(r, 10));
  q.close();
  const ended = await Promise.race([done.then(() => true), new Promise((r) => setTimeout(() => r(false), 200))]);
  assert.equal(ended, true);
  assert.deepEqual(seen, ["one"]);
});
