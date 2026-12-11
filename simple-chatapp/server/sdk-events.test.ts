import { test } from "node:test";
import assert from "node:assert/strict";
import { sdkMessageToItems } from "./sdk-events.js";

function fixed() {
  let n = 0;
  return { now: () => "2026-12-11T00:00:00.000Z", newId: () => `id${++n}` };
}
const run = (m: any) => {
  const f = fixed();
  return sdkMessageToItems(m, f.now, f.newId);
};

test("system/init becomes one session_init row", () => {
  const items = run({
    type: "system",
    subtype: "init",
    model: "claude-x",
    tools: ["Bash", "Read"],
    cwd: "/tmp/w",
    claude_code_version: "2.0.1",
    apiKeySource: "none",
    permissionMode: "default",
    session_id: "s1",
  });
  assert.deepEqual(items, [
    {
      type: "session_init",
      id: "id1",
      timestamp: "2026-12-11T00:00:00.000Z",
      model: "claude-x",
      tools: ["Bash", "Read"],
      cwd: "/tmp/w",
      claudeCodeVersion: "2.0.1",
      apiKeySource: "none",
      permissionMode: "default",
    },
  ]);
});

test("assistant text and tool_use blocks become rows in order, tagged with the API message id", () => {
  const items = run({
    type: "assistant",
    message: {
      id: "msg_01",
      content: [
        { type: "text", text: "Let me look." },
        { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
        { type: "text", text: "Done." },
      ],
    },
  });
  assert.deepEqual(items, [
    { type: "assistant_message", id: "id1", timestamp: "2026-12-11T00:00:00.000Z", content: "Let me look.", apiMessageId: "msg_01" },
    {
      type: "tool_use",
      id: "id2",
      timestamp: "2026-12-11T00:00:00.000Z",
      toolId: "toolu_1",
      toolName: "Bash",
      toolInput: { command: "ls" },
      apiMessageId: "msg_01",
    },
    { type: "assistant_message", id: "id3", timestamp: "2026-12-11T00:00:00.000Z", content: "Done.", apiMessageId: "msg_01" },
  ]);
});

test("assistant with string content becomes one assistant_message", () => {
  const items = run({ type: "assistant", message: { id: "msg_02", content: "plain" } });
  assert.equal(items.length, 1);
  assert.equal(items[0].type, "assistant_message");
  assert.equal((items[0] as any).content, "plain");
});

test("tool_result blocks in a user message become tool_result rows", () => {
  const items = run({
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: "boom" },
        { type: "tool_result", tool_use_id: "toolu_2", content: [{ type: "text", text: "a" }, { type: "image", source: {} }] },
      ],
    },
  });
  assert.deepEqual(
    items.map((i: any) => [i.type, i.toolId, i.isError, i.content]),
    [
      ["tool_result", "toolu_1", true, "boom"],
      ["tool_result", "toolu_2", false, "a\n[image]"],
    ]
  );
});

test("a tool_result with no content has empty text", () => {
  const items = run({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_3" }] } });
  assert.equal((items[0] as any).content, "");
});

test("a user message with string content produces nothing", () => {
  assert.deepEqual(run({ type: "user", message: { role: "user", content: "hello" } }), []);
});

test("unknown and malformed messages produce nothing", () => {
  assert.deepEqual(run({ type: "stream_event", event: {} }), []);
  assert.deepEqual(run({ type: "system", subtype: "status" }), []);
  assert.deepEqual(run({ type: "assistant" }), []);
  assert.deepEqual(run(null), []);
  assert.deepEqual(run(undefined), []);
});
