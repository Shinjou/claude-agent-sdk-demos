# Full Activity Logging — Design

Date: 2026-12-11. Approved approach: option 2 (SDK event log + local recording proxy).

## Intent

The Owner wants to know exactly what the app and the agent do: every API call, every prompt
sent to the model, every step of the agent loop, every tool call and its result — each
timestamped — and what each model call costs, per call and accumulated per chat session.

## Premise check

- **What happens today with this input.** `server/session.ts` receives every SDK message but
  keeps only assistant text, tool name + input, and the final `result`. Tool results, the
  `system/init` message and per-message `usage` are dropped. The server stamps stored
  messages (`chat-store.ts`) but the client ignores that and stamps its own clock, and renders
  no time at all. The model calls themselves are made by the Claude Code subprocess the SDK
  spawns; the app never sees the request body.
- **What improves, and how it is measured.** After one chat turn, (a) a JSONL log on disk
  holds every event with a timestamp; (b) every row on screen shows a time; (c) each model
  call shows tokens and cost, and the header shows the session total; (d) the verbatim
  request body of each model call can be opened. Measured by reading the real log and screen
  after a real turn, and by reconciling summed per-call cost against the SDK's
  `total_cost_usd`.
- **Cheapest alternative, and why it is not enough.** Logging only what the SDK emits
  (option 1) covers steps, tools, results and tokens, but shows only the app's six-line
  system prompt, not what is really sent. The Owner asked for "exactly".

## Goals

1. Log to disk, timestamped: REST requests, WebSocket messages in and out, every SDK message
   verbatim (including `system/init`, tool results, usage), and every model API request and
   response verbatim.
2. Show a timestamp on every row in the chat screen, taken from the server clock.
3. Show tool results in the chat screen.
4. Show cost per model call and the accumulated cost of the chat session.
5. Let the Owner open the real prompt (system, messages, tool definitions) of any model call.

## Non-goals

- Persisting chats across restarts (the log files persist; the chat store stays in-memory).
- Log rotation, search, or a separate log-viewer app.
- Changing the agent's behaviour, model or tools.

## Anti-goals

- A credential written to disk. `authorization`, `x-api-key`, `cookie` and
  `proxy-authorization` header values are replaced with `"[redacted]"` before anything is logged.
- A cost shown as a guess without saying so. An unknown model gives `null`, shown as "n/a",
  never `$0`.
- Logging that can break the chat. A failed log write is reported on stderr and the request
  carries on.

## Approaches considered

1. **SDK event log only.** Small; cannot show the real prompt. Rejected as the end state, kept
   as the first stage.
2. **SDK event log + recording proxy (chosen).** The server sets `ANTHROPIC_BASE_URL` for the
   subprocess to `http://127.0.0.1:<PORT>/llm/<chatId>`; an Express route records each request
   and response verbatim and forwards it to the real API. Gives the real prompt and exact
   per-call usage. Owner picked this.
3. **SDK hooks / `includePartialMessages`.** More granular events but still no request body.
   Adds nothing option 2 lacks.
4. **OpenTelemetry export from Claude Code.** Needs a collector; metrics, not the prompt.

## Design (builder's calls unless marked)

- **Log file:** `logs/<YYYY-MM-DD>/<chatId>.jsonl`, one JSON object per line:
  `{ ts, seq, chatId, kind, data }`. Events with no chat (e.g. `GET /api/chats`) go to
  `logs/<YYYY-MM-DD>/_server.jsonl`. `logs/` is git-ignored.
- **Kinds:** `http`, `ws_in`, `ws_out`, `sdk`, `llm_request`, `llm_response`.
- **Cost per call:** tokens from the API response × a price table in `server/pricing.ts`.
  Prices are copied from Anthropic's published pricing page at build time, with the source
  URL and date in the file — not from memory. On every SDK `result`, the log records the
  SDK's `total_cost_usd` next to the summed per-call cost so drift is visible.
- **Session cost:** running sum of per-call cost for the chat; flagged incomplete if any
  call's cost is `null`.
- **Screen:** each model call is a row in the chat timeline (time, model, tokens, cost,
  session total) that expands to the verbatim request. Header shows the session total.

## Verified by the zero-cost probe (2026-12-11, `scripts/probe-base-url.ts`)

- The subprocess honours `ANTHROPIC_BASE_URL` including the path prefix: it called
  `POST /llm/probe-chat/v1/messages?beta=true`.
- It authenticates with an `authorization` header; the SDK reports `apiKeySource: "none"`, i.e. a
  subscription login. Dollar figures are therefore list-price equivalents.
- It retries a 401 indefinitely.

## Observed by accident (2026-12-11, see `docs/pitfalls.md`)

- Under SDK 0.1.53 the `opus` alias runs as `claude-opus-4-5-20251101`; background calls use
  `claude-haiku-4-5-20251001`.
- Constructing a session makes start-up model calls (one on each model) before any user message.

## Verified by a real turn (2026-12-11, chat 82f27054, log `logs/2026-12-11/82f27054-….jsonl`)

- A real answer passes through the proxy under the subscription login; the turn completed.
- The API response's message `id` equals the SDK assistant message's `message.id`.
- Per-call cost reconciles: SDK `total_cost_usd` $0.103129 vs logged $0.103142 at the moment of
  the result. The $0.000013 difference is an 8-token start-up probe the SDK does not count.
- The SDK total is NOT the whole cost: a start-up call on the main model (34 s, $0.0775) finished
  after the result and is in no SDK total. Real session cost was $0.1807 for 7 calls.
- The main call's system prompt is the app's own (311 characters, with one line prepended by the
  SDK). What the app's source does not show is the 17 tool definitions sent with every call
  (about 13,900 tokens), although `allowedTools` lists 8.
- No credential in the log (`authorization` is `[redacted]` on all 7 requests).

## Still unverified

- Whether `total_cost_usd` is cumulative across turns (only one turn was run).
- That deleting a chat stops the real agent.
- Model ids in `server/pricing.ts` other than the four the published models page lists and the
  two seen in this run.

## Owner decisions needed later

- A real end-to-end turn costs a few cents; it needs his go (Task 7).
- If he is logged in with a subscription rather than an API key, the dollar figures are
  list-price equivalents, not a bill.
