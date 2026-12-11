import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeResponse } from "./llm-usage.js";

export const SSE_FIXTURE_MODEL = "claude-test-model-1";

export const SSE_FIXTURE = [
  `event: message_start`,
  `data: ${JSON.stringify({
    type: "message_start",
    message: {
      id: "msg_01",
      type: "message",
      role: "assistant",
      model: SSE_FIXTURE_MODEL,
      content: [],
      stop_reason: null,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 30,
        cache_read_input_tokens: 200,
        cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 0 },
        output_tokens: 1,
      },
    },
  })}`,
  ``,
  `event: content_block_delta`,
  `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}`,
  ``,
  `event: message_delta`,
  `data: ${JSON.stringify({
    type: "message_delta",
    delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { output_tokens: 57 },
  })}`,
  ``,
  `event: message_stop`,
  `data: {"type":"message_stop"}`,
  ``,
  ``,
].join("\n");

const EXPECTED_USAGE = {
  input_tokens: 10,
  output_tokens: 57,
  cache_read_input_tokens: 200,
  cache_creation_5m_input_tokens: 30,
  cache_creation_1h_input_tokens: 0,
  web_search_requests: 0,
};

test("SSE response: id, model and start usage from message_start, final usage from message_delta", () => {
  assert.deepEqual(summarizeResponse("text/event-stream; charset=utf-8", SSE_FIXTURE), {
    messageId: "msg_01",
    model: SSE_FIXTURE_MODEL,
    usage: EXPECTED_USAGE,
    stopReason: "tool_use",
  });
});

test("JSON message response gives the same shape", () => {
  const body = JSON.stringify({
    id: "msg_02",
    type: "message",
    model: SSE_FIXTURE_MODEL,
    stop_reason: "end_turn",
    usage: {
      input_tokens: 10,
      output_tokens: 57,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 0 },
      server_tool_use: { web_search_requests: 2 },
    },
  });
  assert.deepEqual(summarizeResponse("application/json", body), {
    messageId: "msg_02",
    model: SSE_FIXTURE_MODEL,
    usage: { ...EXPECTED_USAGE, web_search_requests: 2 },
    stopReason: "end_turn",
  });
});

test("cache_creation_input_tokens without a breakdown counts as 5-minute", () => {
  const body = JSON.stringify({
    id: "msg_03",
    model: SSE_FIXTURE_MODEL,
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 40 },
  });
  const s = summarizeResponse("application/json", body);
  assert.equal(s.usage?.cache_creation_5m_input_tokens, 40);
  assert.equal(s.usage?.cache_creation_1h_input_tokens, 0);
  assert.equal(s.usage?.cache_read_input_tokens, 0);
});

test("JSON error body has no usage and no message id", () => {
  const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } });
  const s = summarizeResponse("application/json", body);
  assert.equal(s.usage, null);
  assert.equal(s.messageId, null);
});

test("count_tokens body has no usage", () => {
  assert.equal(summarizeResponse("application/json", JSON.stringify({ input_tokens: 12 })).usage, null);
});

test("truncated SSE uses message_start usage and does not throw", () => {
  const truncated = SSE_FIXTURE.slice(0, SSE_FIXTURE.indexOf("event: content_block_delta"));
  const s = summarizeResponse("text/event-stream", truncated + 'event: message_delta\ndata: {"type":"mess');
  assert.equal(s.messageId, "msg_01");
  assert.equal(s.usage?.output_tokens, 1);
  assert.equal(s.usage?.input_tokens, 10);
  assert.equal(s.stopReason, null);
});

test("empty body gives all nulls", () => {
  assert.deepEqual(summarizeResponse(undefined, ""), { messageId: null, model: null, usage: null, stopReason: null });
});

test("a message_delta repeating the cumulative cache total keeps the 1-hour breakdown", () => {
  const body = [
    `data: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_1h",
        model: SSE_FIXTURE_MODEL,
        usage: {
          input_tokens: 3,
          cache_creation_input_tokens: 14077,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 14077 },
          output_tokens: 1,
        },
      },
    })}`,
    `data: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { input_tokens: 3, cache_creation_input_tokens: 14077, cache_read_input_tokens: 0, output_tokens: 50 },
    })}`,
    "",
  ].join("\n\n");
  const s = summarizeResponse("text/event-stream", body);
  assert.equal(s.usage?.cache_creation_1h_input_tokens, 14077);
  assert.equal(s.usage?.cache_creation_5m_input_tokens, 0);
  assert.equal(s.usage?.output_tokens, 50);
});

test("a stream that ends in an error event has no stop reason", () => {
  const body = SSE_FIXTURE.slice(0, SSE_FIXTURE.indexOf("event: message_delta")) +
    'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
  assert.equal(summarizeResponse("text/event-stream", body).stopReason, null);
});
