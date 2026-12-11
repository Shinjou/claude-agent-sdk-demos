import { test } from "node:test";
import assert from "node:assert/strict";
import { addItem, sortItems, isForChat, sessionCost } from "./timeline";

const row = (id: string, timestamp: string, extra: any = {}): any => ({ type: "assistant_message", id, chatId: "c1", timestamp, content: id, apiMessageId: null, ...extra });
const llm = (id: string, timestamp: string, sessionCostUsd: number, sessionCostComplete = true): any => ({ type: "llm_call", id, chatId: "c1", timestamp, sessionCostUsd, sessionCostComplete });

test("history is put in time order, so a model call sits above the rows it produced", () => {
  // Stored order: the call row is stored when the call ends, stamped with its start.
  const stored = [row("a", "2026-12-11T00:00:03.000Z"), row("b", "2026-12-11T00:00:04.000Z"), llm("k", "2026-12-11T00:00:01.000Z", 0.01)];
  assert.deepEqual(sortItems(stored).map((i) => i.id), ["k", "a", "b"]);
  assert.deepEqual(stored.map((i) => i.id), ["a", "b", "k"], "input not mutated");
});

test("rows with equal timestamps keep their arrival order", () => {
  const t = "2026-12-11T00:00:01.000Z";
  assert.deepEqual(sortItems([row("x", t), row("y", t), row("z", t)]).map((i) => i.id), ["x", "y", "z"]);
});

test("a live row is inserted by time and a repeated id is ignored", () => {
  let items = [row("a", "2026-12-11T00:00:03.000Z")];
  items = addItem(items, llm("k", "2026-12-11T00:00:01.000Z", 0.01));
  items = addItem(items, row("b", "2026-12-11T00:00:04.000Z"));
  items = addItem(items, row("a", "2026-12-11T00:00:09.000Z"));
  assert.deepEqual(items.map((i) => i.id), ["k", "a", "b"]);
});

test("messages for another chat are ignored, but an error with no chat is not", () => {
  assert.equal(isForChat({ type: "tool_use", chatId: "c1" }, "c1"), true);
  assert.equal(isForChat({ type: "tool_use", chatId: "c2" }, "c1"), false);
  assert.equal(isForChat({ type: "error", error: "boom" }, "c1"), true);
  assert.equal(isForChat({ type: "error", chatId: null, error: "boom" }, "c1"), true);
  assert.equal(isForChat({ type: "error", chatId: "c2", error: "boom" }, "c1"), false);
  assert.equal(isForChat({ type: "tool_use" }, "c1"), false);
});

test("session cost is the latest total, with the call count and completeness", () => {
  const items = [llm("k1", "2026-12-11T00:00:01.000Z", 0.01), row("a", "2026-12-11T00:00:02.000Z"), llm("k2", "2026-12-11T00:00:03.000Z", 0.03, false)];
  assert.deepEqual(sessionCost(items), { usd: 0.03, complete: false, calls: 2 });
  assert.deepEqual(sessionCost([]), { usd: 0, complete: true, calls: 0 });
});
