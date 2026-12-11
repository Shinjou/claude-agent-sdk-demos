import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { setLogDir } from "./event-log.js";
import { chatStore } from "./chat-store.js";
import { Session } from "./session.js";
import type { LlmCall } from "./llm-proxy.js";

let logDir: string;
beforeEach(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-"));
  setLogDir(logDir);
});

function logLines(chatId: string): any[] {
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(logDir, day, `${chatId}.jsonl`);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

// A stand-in for the SDK: yields the given messages once a user message is sent.
function fakeAgent(messages: any[]) {
  const sent: string[] = [];
  return {
    sent,
    sendMessage: (c: string) => void sent.push(c),
    async *getOutputStream() {
      for (const m of messages) yield m;
    },
    close() {},
  };
}

function setup(messages: any[] = []) {
  const chat = chatStore.createChat();
  const agent = fakeAgent(messages);
  const session = new Session(chat.id, "http://127.0.0.1:0", agent);
  const received: any[] = [];
  const client: any = { OPEN: 1, readyState: 1, send: (s: string) => received.push(JSON.parse(s)) };
  session.subscribe(client);
  return { chat, agent, session, received };
}

function call(chatId: string, over: Partial<LlmCall>): LlmCall {
  return {
    callId: "call-" + Math.random().toString(36).slice(2),
    chatId,
    seqInChat: 1,
    startedAt: "2026-12-11T00:00:01.000Z",
    endedAt: "2026-12-11T00:00:02.000Z",
    durationMs: 1000,
    method: "POST",
    path: "/v1/messages?beta=true",
    status: 200,
    aborted: false,
    error: null,
    messageId: "msg_01",
    model: "claude-opus-5-5",
    usage: null,
    costUsd: 0.01,
    requestHeaders: {},
    requestBody: "{}",
    responseBody: "",
    ...over,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 20));
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("model calls accumulate into the session cost", () => {
  const { chat, session, received } = setup();
  session.onLlmCall(call(chat.id, { callId: "k1", costUsd: 0.01 }));
  session.onLlmCall(call(chat.id, { callId: "k2", costUsd: 0.02, seqInChat: 2 }));
  const rows = received.filter((m) => m.type === "llm_call");
  assert.equal(rows.length, 2);
  near(rows[0].sessionCostUsd, 0.01);
  near(rows[1].sessionCostUsd, 0.03);
  assert.equal(rows[1].sessionCostComplete, true);
  assert.equal(rows[1].id, "k2");
  assert.equal(rows[1].timestamp, "2026-12-11T00:00:01.000Z");
  assert.equal(rows[1].apiMessageId, "msg_01");
  assert.equal(rows[1].chatId, chat.id);
  assert.equal(rows[1].requestBody, undefined);
});

test("an unpriced call leaves the total unchanged and marks it incomplete", () => {
  const { chat, session, received } = setup();
  session.onLlmCall(call(chat.id, { costUsd: 0.01 }));
  session.onLlmCall(call(chat.id, { costUsd: null, model: "mystery" }));
  const rows = received.filter((m) => m.type === "llm_call");
  near(rows[1].sessionCostUsd, 0.01);
  assert.equal(rows[1].sessionCostComplete, false);
  assert.equal(rows[1].costUsd, null);
});

test("a failed call (no usage at all) does not mark the total incomplete", () => {
  const { chat, session, received } = setup();
  session.onLlmCall(call(chat.id, { costUsd: null, status: 429, model: null, usage: null }));
  assert.equal(received.find((m) => m.type === "llm_call").sessionCostComplete, true);
});

test("the SDK result is broadcast with both totals and a reconciliation is logged", async () => {
  const { chat, session, received } = setup([
    { type: "result", subtype: "success", total_cost_usd: 0.05, num_turns: 2, duration_ms: 900, duration_api_ms: 700 },
  ]);
  session.onLlmCall(call(chat.id, { costUsd: 0.03 }));
  session.sendMessage("hi");
  await tick();
  const result = received.find((m) => m.type === "result");
  assert.ok(result, "result broadcast");
  assert.equal(result.success, true);
  assert.equal(result.sdkTotalCostUsd, 0.05);
  near(result.sessionCostUsd, 0.03);
  assert.equal(result.numTurns, 2);
  assert.equal(result.durationMs, 900);
  const rec = logLines(chat.id).find((l) => l.kind === "sdk" && l.data?.event === "cost_reconciliation");
  assert.ok(rec, "cost_reconciliation logged");
  near(rec.data.deltaUsd, 0.02);
  assert.equal(rec.data.sdkTotalCostUsd, 0.05);
});

test("every SDK message is logged verbatim, including ones the screen ignores", async () => {
  const init = { type: "system", subtype: "init", model: "m", tools: [], cwd: "/", claude_code_version: "1", apiKeySource: "none", permissionMode: "default" };
  const odd = { type: "system", subtype: "status", status: "compacting" };
  const { chat, session } = setup([init, odd]);
  session.sendMessage("hi");
  await tick();
  const sdk = logLines(chat.id).filter((l) => l.kind === "sdk").map((l) => l.data);
  assert.ok(sdk.some((d) => JSON.stringify(d) === JSON.stringify(init)));
  assert.ok(sdk.some((d) => JSON.stringify(d) === JSON.stringify(odd)));
});

test("every broadcast row carries an id and a server timestamp, and is stored for history", async () => {
  const { chat, agent, session, received } = setup([
    { type: "system", subtype: "init", model: "m", tools: ["Bash"], cwd: "/", claude_code_version: "1", apiKeySource: "none", permissionMode: "default" },
    { type: "assistant", message: { id: "msg_01", content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] } },
    { type: "result", subtype: "success", total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1 },
  ]);
  session.sendMessage("hello");
  await tick();
  assert.deepEqual(agent.sent, ["hello"]);
  assert.deepEqual(
    received.map((m) => m.type),
    ["user_message", "session_init", "assistant_message", "tool_use", "tool_result", "result"]
  );
  for (const m of received) {
    assert.equal(typeof m.id, "string");
    assert.match(m.timestamp, /^\d{4}-\d{2}-\d{2}T.*Z$/);
    assert.equal(m.chatId, chat.id);
  }
  assert.deepEqual(chatStore.getMessages(chat.id), received);
  assert.equal(chatStore.getChat(chat.id)!.title, "hello");
  const out = logLines(chat.id).filter((l) => l.kind === "ws_out");
  assert.equal(out.length, received.length);
});

test("a stream failure is broadcast as an error row", async () => {
  const chat = chatStore.createChat();
  const agent = {
    sendMessage() {},
    async *getOutputStream(): AsyncGenerator<any> {
      throw new Error("subprocess died");
    },
    close() {},
  };
  const session = new Session(chat.id, "http://127.0.0.1:0", agent);
  const received: any[] = [];
  session.subscribe({ OPEN: 1, readyState: 1, send: (s: string) => received.push(JSON.parse(s)) } as any);
  session.sendMessage("hi");
  await tick();
  const err = received.find((m) => m.type === "error");
  assert.equal(err.error, "subprocess died");
  assert.equal(typeof err.timestamp, "string");
});

test("a 2xx call cut before the model identified itself still marks the total incomplete", () => {
  const { chat, session, received } = setup();
  session.onLlmCall(call(chat.id, { costUsd: null, status: 200, model: null, usage: null, aborted: true }));
  assert.equal(received.find((m) => m.type === "llm_call").sessionCostComplete, false);
});

test("a 2xx call that errored mid-stream marks the total incomplete", () => {
  const { chat, session, received } = setup();
  session.onLlmCall(call(chat.id, { costUsd: null, status: 200, model: null, usage: null, error: "terminated" }));
  assert.equal(received.find((m) => m.type === "llm_call").sessionCostComplete, false);
});
