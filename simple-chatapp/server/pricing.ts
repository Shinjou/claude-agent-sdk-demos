import type { Usage } from "./llm-usage.js";

// Prices in USD per million tokens (MTok).
//
// Source: https://platform.claude.com/docs/en/about-claude/pricing ("Model pricing"
// table and its footnotes), retrieved 2026-12-11. Standard API prices only: this
// table does not apply the batch discount, fast-mode premium or the 1.1x
// data-residency multiplier, so a call using any of those is mispriced here.
//
// Model ids: the four marked "id confirmed" are listed on
// https://platform.claude.com/docs/en/about-claude/models/overview. The others are
// INFERRED from the same naming pattern (claude-<family>-<major>[-<minor>]) and are
// UNVERIFIED; the published pages give their prices but not their ids.
export interface Price {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWrite5mPerMTok: number;
  cacheWrite1hPerMTok: number;
}

export interface PriceRow {
  // Matches a model id that is exactly this, or this followed by -YYYYMMDD.
  prefix: string;
  price: Price;
  // Higher tier used when the request's prompt (input + cache reads + cache
  // writes) exceeds promptTokens. Only Claude Haiku 5.5 has one.
  over?: { promptTokens: number; price: Price };
}

const p = (
  inputPerMTok: number,
  cacheWrite5mPerMTok: number,
  cacheWrite1hPerMTok: number,
  cacheReadPerMTok: number,
  outputPerMTok: number
): Price => ({ inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWrite5mPerMTok, cacheWrite1hPerMTok });

//                                   input  5m write  1h write  cache read  output
export const PRICES: PriceRow[] = [
  { prefix: "claude-fable-5-2", price: p(8, 10, 16, 0.2, 40) }, // id confirmed
  { prefix: "claude-mythos-5-2", price: p(8, 10, 16, 0.2, 40) },
  { prefix: "claude-fable-5-1", price: p(10, 12.5, 20, 0.25, 50) },
  { prefix: "claude-mythos-5-1", price: p(10, 12.5, 20, 0.25, 50) },
  { prefix: "claude-fable-5", price: p(10, 12.5, 20, 1, 50) },
  { prefix: "claude-mythos-5", price: p(10, 12.5, 20, 1, 50) },
  { prefix: "claude-opus-5-5", price: p(4, 5, 8, 0.2, 20) }, // id confirmed
  { prefix: "claude-opus-5", price: p(5, 6.25, 10, 0.5, 25) },
  { prefix: "claude-opus-4-8", price: p(5, 6.25, 10, 0.5, 25) },
  { prefix: "claude-opus-4-7", price: p(5, 6.25, 10, 0.5, 25) },
  { prefix: "claude-opus-4-6", price: p(5, 6.25, 10, 0.5, 25) },
  { prefix: "claude-opus-4-5", price: p(5, 6.25, 10, 0.5, 25) },
  { prefix: "claude-opus-4-1", price: p(15, 18.75, 30, 1.5, 75) },
  { prefix: "claude-opus-4", price: p(15, 18.75, 30, 1.5, 75) },
  { prefix: "claude-sonnet-5-5", price: p(2, 2.5, 4, 0.1, 10) }, // id confirmed
  { prefix: "claude-sonnet-5", price: p(2, 2.5, 4, 0.2, 10) },
  { prefix: "claude-sonnet-4-6", price: p(3, 3.75, 6, 0.3, 15) },
  { prefix: "claude-sonnet-4-5", price: p(3, 3.75, 6, 0.3, 15) },
  { prefix: "claude-sonnet-4", price: p(3, 3.75, 6, 0.3, 15) },
  {
    prefix: "claude-haiku-5-5", // id confirmed
    price: p(0.1, 0.125, 0.2, 0.01, 0.5),
    over: { promptTokens: 100_000, price: p(0.5, 0.625, 1, 0.05, 2.5) },
  },
  { prefix: "claude-haiku-4-5", price: p(1, 1.25, 2, 0.1, 5) },
];

// "$10 USD per 1,000 searches" (same page).
export const WEB_SEARCH_USD_PER_REQUEST = 10 / 1000;

function findRow(model: string): PriceRow | undefined {
  // Exact id, or id plus a -YYYYMMDD snapshot date. A looser prefix match would
  // silently price an unlisted model (e.g. a new minor version) as its sibling.
  return PRICES.find((r) => model === r.prefix || (model.startsWith(r.prefix + "-") && /^\d{8}$/.test(model.slice(r.prefix.length + 1))));
}

// Cost of one model call, or null when it cannot be priced (unknown model, or
// a response that carried no usage). Never returns 0 for "don't know".
export function costUsd(model: string | null, usage: Usage | null): number | null {
  if (!model || !usage) return null;
  const row = findRow(model);
  if (!row) return null;
  const promptTokens =
    usage.input_tokens +
    usage.cache_read_input_tokens +
    usage.cache_creation_5m_input_tokens +
    usage.cache_creation_1h_input_tokens;
  const price = row.over && promptTokens > row.over.promptTokens ? row.over.price : row.price;
  return (
    (usage.input_tokens * price.inputPerMTok +
      usage.output_tokens * price.outputPerMTok +
      usage.cache_read_input_tokens * price.cacheReadPerMTok +
      usage.cache_creation_5m_input_tokens * price.cacheWrite5mPerMTok +
      usage.cache_creation_1h_input_tokens * price.cacheWrite1hPerMTok) /
      1e6 +
    usage.web_search_requests * WEB_SEARCH_USD_PER_REQUEST
  );
}
