import { test } from "node:test";
import assert from "node:assert/strict";
import { PRICES, WEB_SEARCH_USD_PER_REQUEST, costUsd } from "./pricing.js";
import type { Usage } from "./llm-usage.js";

const zeros: Usage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_5m_input_tokens: 0,
  cache_creation_1h_input_tokens: 0,
  web_search_requests: 0,
};
const row = PRICES[0];
const dated = row.prefix + "-20990101";
const close = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("one million input tokens cost the input price", () => {
  close(costUsd(dated, { ...zeros, input_tokens: 1e6 }), row.price.inputPerMTok);
});
test("one million output tokens cost the output price", () => {
  close(costUsd(dated, { ...zeros, output_tokens: 1e6 }), row.price.outputPerMTok);
});
test("one million cache-read tokens cost the cache-read price", () => {
  close(costUsd(dated, { ...zeros, cache_read_input_tokens: 1e6 }), row.price.cacheReadPerMTok);
});
test("one million 5-minute cache-write tokens cost the 5m write price", () => {
  close(costUsd(dated, { ...zeros, cache_creation_5m_input_tokens: 1e6 }), row.price.cacheWrite5mPerMTok);
});
test("one million 1-hour cache-write tokens cost the 1h write price", () => {
  close(costUsd(dated, { ...zeros, cache_creation_1h_input_tokens: 1e6 }), row.price.cacheWrite1hPerMTok);
});
test("one web search costs the per-request price", () => {
  close(costUsd(dated, { ...zeros, web_search_requests: 1 }), WEB_SEARCH_USD_PER_REQUEST);
});
test("mixed usage is the sum of its parts", () => {
  const u: Usage = {
    input_tokens: 1234,
    output_tokens: 567,
    cache_read_input_tokens: 89_000,
    cache_creation_5m_input_tokens: 4321,
    cache_creation_1h_input_tokens: 111,
    web_search_requests: 3,
  };
  const pr = row.price;
  const expected =
    (1234 * pr.inputPerMTok +
      567 * pr.outputPerMTok +
      89_000 * pr.cacheReadPerMTok +
      4321 * pr.cacheWrite5mPerMTok +
      111 * pr.cacheWrite1hPerMTok) /
      1e6 +
    3 * WEB_SEARCH_USD_PER_REQUEST;
  close(costUsd(row.prefix, u), expected);
});
test("an unknown model has no cost", () => {
  assert.equal(costUsd("some-unknown-model", { ...zeros, input_tokens: 5 }), null);
});
test("a missing model or missing usage has no cost", () => {
  assert.equal(costUsd(null, zeros), null);
  assert.equal(costUsd(dated, null), null);
});
test("an unlisted minor version is not priced as its listed sibling", () => {
  // claude-opus-5 is listed; a hypothetical claude-opus-5-7 must not borrow its price.
  assert.ok(PRICES.some((r) => r.prefix === "claude-opus-5"));
  assert.equal(costUsd("claude-opus-5-7", { ...zeros, input_tokens: 1e6 }), null);
});
test("a dated id is priced by its own row, not a shorter sibling's", () => {
  close(costUsd("claude-opus-4-5-20251101", { ...zeros, input_tokens: 1e6 }), 5);
  close(costUsd("claude-opus-4-20250514", { ...zeros, input_tokens: 1e6 }), 15);
});
test("Haiku 5.5 uses the higher tier only when the prompt exceeds 100,000 tokens", () => {
  // Prompt length counts input + cache reads + cache writes.
  close(costUsd("claude-haiku-5-5", { ...zeros, input_tokens: 40_000, cache_read_input_tokens: 60_000 }), (40_000 * 0.1 + 60_000 * 0.01) / 1e6);
  close(costUsd("claude-haiku-5-5", { ...zeros, input_tokens: 40_000, cache_read_input_tokens: 60_001 }), (40_000 * 0.5 + 60_001 * 0.05) / 1e6);
});
