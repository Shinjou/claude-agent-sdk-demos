# Full Activity Logging Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record and show everything the chat app and its agent do — every API call, the real prompt of every model call, every loop step, every tool call and result — with timestamps and per-call and per-session cost.

**Architecture:** One append-only JSONL event log per chat, written by a small logger that every layer calls. The Claude Code subprocess is pointed (via `ANTHROPIC_BASE_URL`) at a recording proxy mounted in the existing Express server, which saves each model request and response verbatim, extracts token usage, prices it, and forwards to the real API. The session forwards the new events over the existing WebSocket and the React client renders them in the chat timeline.

**Tech Stack:** Node 24, TypeScript, Express 4, `ws`, `@anthropic-ai/claude-agent-sdk` 0.1.53, React 18 + Tailwind. Tests: Node's built-in `node:test` run through `tsx` (no new dependency).

**Spec:** `docs/superpowers/specs/2026-12-11-full-activity-logging-design.md`

## Premise check

- **What the app does today with this input.** `server/session.ts` receives every SDK message but keeps only assistant text, tool name + input, and the final `result`; tool results, the `system/init` message and per-message `usage` are dropped. `server/chat-store.ts` stamps stored messages, but `client/App.tsx` stamps incoming messages with the browser clock and `ChatWindow.tsx` renders no time. The model calls are made by the Claude Code subprocess the SDK spawns, so the app never sees a request body. The SDK reports dollars once per answer (`total_cost_usd`), not per call.
- **What the Owner sees improve, and how it is measured.** After one real chat turn: every row on screen has a time; tool results are visible; each model call shows tokens and cost, and the header shows the session total; the verbatim prompt of any model call can be opened; a JSONL file on disk holds every event. Measured in Task 7 by reading the real screen and the real log file, and by reconciling the summed per-call cost against the SDK's `total_cost_usd`.
- **Cheapest alternative, and why it is not enough.** Logging only what the SDK emits (Tasks 2, 3, 5, 6 without the proxy) covers steps, tools, results and tokens, but shows only the app's own six-line system prompt, not what is really sent to the model. The Owner asked to know exactly what is going on and chose the proxy.
- **Unverified, settled first by Task 1:** that the subprocess honours `ANTHROPIC_BASE_URL` with a path prefix under the Owner's login; that the API message id matches the SDK's `message.id`; whether `total_cost_usd` is cumulative across turns.

## Global Constraints

- No new npm dependencies.
- Header values of `authorization`, `x-api-key`, `cookie`, `proxy-authorization` are replaced by the string `"[redacted]"` before any log write or API response. Never log `process.env`.
- `logs/` is git-ignored.
- Every timestamp is the server clock, ISO-8601 UTC (`new Date().toISOString()`). The client only formats it.
- A cost that cannot be computed is `null` (shown "n/a"), never `0`.
- A log-write failure is printed to stderr and swallowed; it never fails a request or a chat turn.
- The proxy forwards request and response bytes unchanged, except that it removes the `accept-encoding` request header (so recorded responses are readable) and rewrites `host`.
- Prices in `server/pricing.ts` come from Anthropic's published pricing page, with source URL and retrieval date in a comment. Not from memory.
- Do not start a real model call without the Owner's go (Task 1 makes none; Task 7 asks).
- All paths below are relative to `simple-chatapp/`. Commit only when the Owner asks; the "Commit" steps mean "stage a commit-sized unit and report it".

## Review Focus

1. **Upstream error (401, 429, 529, network failure).** The error is forwarded unchanged, logged with its status and body, cost `null`; the chat shows the error rather than hanging. → Task 4 tests.
2. **Stream cut mid-response** (chat deleted, browser closed, upstream reset). The upstream request is aborted, the partial response is logged with `aborted: true`, nothing throws. → Task 4 test.
3. **Model id not in the price table** (a new model, or a background call on a small model). Cost `null`, session total marked incomplete, no crash. → Task 3 test, Task 5 test.
4. **Credentials in logs.** No log line or `/api/.../calls` response contains the key or token. → Task 2 and Task 4 tests.
5. **Model calls with no usage** (`/v1/messages/count_tokens`, non-message endpoints) and non-SSE JSON responses. Logged, cost `null` for no-usage, priced correctly for plain JSON. → Task 3 and Task 4 tests.

## File Structure

| File | Responsibility |
|---|---|
| `scripts/probe-base-url.ts` (create) | Zero-cost probe: does the subprocess call our URL, with what paths and headers |
| `server/event-log.ts` (create) | Append events to JSONL; redaction |
| `server/pricing.ts` (create) | Price table; `costUsd(model, usage)` |
| `server/llm-usage.ts` (create) | Pull `{messageId, model, usage}` out of an SSE or JSON response body |
| `server/llm-proxy.ts` (create) | Express handler: record, forward, price; in-memory call store |
| `server/sdk-events.ts` (create) | Pure mapping: one SDK message → WebSocket messages to broadcast |
| `server/session.ts` (modify) | Log every SDK message; broadcast via `sdk-events`; session cost |
| `server/ai-client.ts` (modify) | Accept `chatId`, pass `env` with the proxy URL |
| `server/server.ts` (modify) | Mount proxy before `express.json()`; log REST and WS traffic; calls endpoints |
| `server/chat-store.ts`, `server/types.ts` (modify) | Store timeline items of all kinds so history replays them |
| `client/App.tsx`, `client/components/ChatWindow.tsx` (modify) | Timestamps, tool results, model-call rows, session total |

---

### Task 1: Zero-cost probe of the proxy premise

Settles the unverified items the design rests on, before anything is built on them. Makes no billable call: the fake endpoint answers every request with HTTP 401 and never forwards.

**Files:**
- Create: `scripts/probe-base-url.ts`

- [ ] **Step 1: Write the probe.** Start an `http` server on an ephemeral port that, for every request, records `{method, url, headerNames (names only), bodyBytes, topLevelBodyKeys}` and replies `401 {"type":"error","error":{"type":"authentication_error","message":"probe"}}`. Then call `query({ prompt: "hi", options: { model: "opus", maxTurns: 1, env: { ...process.env, ANTHROPIC_BASE_URL: \`http://127.0.0.1:${port}/llm/probe-chat\` } } })`, drain it (catch errors), print the recorded requests as JSON, exit.

- [ ] **Step 2: Run it.** `npx tsx scripts/probe-base-url.ts`
  Expected: at least one recorded request whose `url` starts with `/llm/probe-chat/v1/messages`, with either `authorization` or `x-api-key` among the header names.

- [ ] **Step 3: Decide from the output.**
  - Requests arrive with the prefix → continue as planned.
  - Requests arrive without the `/llm/probe-chat` prefix → the per-chat path is unusable. Stop and report; the fallback is one proxy port per chat (changes Task 4's mount and Task 5's URL only).
  - No requests arrive → the subprocess ignores the variable under this login. Stop and report to the Owner; the proxy is blocked and the plan falls back to Tasks 2, 3, 5, 6 using SDK-reported usage only.
  - Record in the design doc's "Unverified" section what was observed, including which endpoints besides `/v1/messages` were called.

- [ ] **Step 4: Commit** `chore: add zero-cost probe for proxy base URL`

---

### Task 2: Event log

**Files:**
- Create: `server/event-log.ts`, `server/event-log.test.ts`
- Modify: `package.json` (add `"test": "tsx --test server/*.test.ts"`), `.gitignore` (add `logs/`)

**Interfaces:**
- Produces:
  ```ts
  export type EventKind = "http" | "ws_in" | "ws_out" | "sdk" | "llm_request" | "llm_response";
  export interface LogEvent { ts: string; seq: number; chatId: string | null; kind: EventKind; data: unknown }
  export function logEvent(chatId: string | null, kind: EventKind, data: unknown): LogEvent; // never throws
  export function redactHeaders(h: Record<string, string | string[] | undefined>): Record<string, string | string[] | undefined>;
  export function setLogDir(dir: string): void; // default: path.join(process.cwd(), "logs")
  ```
- File path: `<logDir>/<YYYY-MM-DD of ts>/<chatId ?? "_server">.jsonl`. `seq` is a process-wide counter starting at 1. Writes are synchronous appends (`fs.appendFileSync`) so line order equals `seq` order. `chatId` is sanitised to `[A-Za-z0-9_-]` before use in a path.

- [ ] **Step 1: Write the failing tests** (each uses `fs.mkdtempSync` + `setLogDir`):
  - `writes one JSON line per event with ts, seq, chatId, kind, data` — log two events for chat `"c1"`; file has 2 lines; parsed `seq` values are consecutive; `ts` matches `/^\d{4}-\d{2}-\d{2}T.*Z$/`.
  - `events without a chat go to _server.jsonl`.
  - `redactHeaders replaces credential headers case-insensitively` — input `{ Authorization: "Bearer sk-secret", "X-Api-Key": "sk-secret", cookie: "a=b", "content-type": "application/json" }` → the three become `"[redacted]"`, `content-type` unchanged, input object not mutated.
  - `a chatId with path characters cannot escape the log dir` — `logEvent("../../x", ...)` writes inside the temp dir.
  - `logEvent does not throw when the directory is unwritable` — `setLogDir("/dev/null/nope")`; call returns an event.
- [ ] **Step 2: Run** `npm test` → FAIL (module not found).
- [ ] **Step 3: Implement** `server/event-log.ts` to the interface above.
- [ ] **Step 4: Run** `npm test` → PASS.
- [ ] **Step 5: Commit** `feat: add JSONL event log with header redaction`

---

### Task 3: Usage extraction and pricing

**Files:**
- Create: `server/llm-usage.ts`, `server/llm-usage.test.ts`, `server/pricing.ts`, `server/pricing.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // llm-usage.ts
  export interface Usage {
    input_tokens: number; output_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_5m_input_tokens: number; cache_creation_1h_input_tokens: number;
    web_search_requests: number;
  }
  export interface CallSummary { messageId: string | null; model: string | null; usage: Usage | null; stopReason: string | null }
  export function summarizeResponse(contentType: string | undefined, body: string): CallSummary;

  // pricing.ts
  export interface Price { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok: number; cacheWrite5mPerMTok: number; cacheWrite1hPerMTok: number }
  export const PRICES: { prefix: string; price: Price }[];       // longest prefix wins
  export const WEB_SEARCH_USD_PER_REQUEST: number;
  export function costUsd(model: string | null, usage: Usage | null): number | null;
  ```
- `summarizeResponse` rules: for `text/event-stream`, take `message.id`, `message.model` and starting usage from the `message_start` event, then overwrite any usage field present in later `message_delta` events (`output_tokens` is final there). For `application/json`, read `id`, `model`, `usage`, `stop_reason` at top level. When the API gives `cache_creation_input_tokens` without the `cache_creation` breakdown, count it all as 5-minute. Anything unparseable or without a message `usage` object → `usage: null`.

- [ ] **Step 1: Write failing tests for `summarizeResponse`:**
  - SSE fixture with `message_start` (usage `input_tokens: 10, cache_read_input_tokens: 200, cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 0 }, output_tokens: 1`) and `message_delta` (`usage.output_tokens: 57`, `stop_reason: "tool_use"`) → `{ messageId: "msg_01", model: <fixture model>, usage: { input_tokens: 10, output_tokens: 57, cache_read_input_tokens: 200, cache_creation_5m_input_tokens: 30, cache_creation_1h_input_tokens: 0, web_search_requests: 0 }, stopReason: "tool_use" }`.
  - JSON fixture (non-streaming message) → same shape.
  - JSON error body `{"type":"error",...}` → `usage: null`, `messageId: null`.
  - `count_tokens` body `{"input_tokens": 12}` → `usage: null`.
  - Truncated SSE (ends after `message_start`) → usage from `message_start` only, no throw.
  - Empty string → all `null`.
- [ ] **Step 2: Run** `npm test` → FAIL.
- [ ] **Step 3: Implement** `server/llm-usage.ts`; run `npm test` → those tests PASS.
- [ ] **Step 4: Fill `PRICES`.** Fetch Anthropic's published pricing page; add a row for every current model the page lists; put the URL and the fetch date in a comment above the table. If the page cannot be fetched, stop and report — do not fill from memory.
- [ ] **Step 5: Write failing tests for `costUsd`**, asserting against the real `PRICES` table (no test-only price injection):
  - for the first row `p`: `costUsd(p.prefix + "-20990101", { input_tokens: 1e6, ...zeros })` equals `p.price.inputPerMTok`; one such test per token class; `web_search_requests: 1` alone → `WEB_SEARCH_USD_PER_REQUEST`.
  - mixed usage equals the sum of the parts (within `1e-9`).
  - `costUsd("some-unknown-model", usage)` → `null`.
  - `costUsd(null, usage)` and `costUsd(model, null)` → `null`.
  - when two prefixes match, the longer one is used.
- [ ] **Step 6: Implement `costUsd`; run** `npm test` → PASS.
- [ ] **Step 7: Commit** `feat: add model usage extraction and price table`

---

### Task 4: Recording proxy

**Files:**
- Create: `server/llm-proxy.ts`, `server/llm-proxy.test.ts`
- Modify: `server/server.ts`

**Interfaces:**
- Consumes: `logEvent`, `redactHeaders` (Task 2); `summarizeResponse`, `costUsd`, `Usage` (Task 3).
- Produces:
  ```ts
  export interface LlmCall {
    callId: string;            // uuid
    chatId: string;
    seqInChat: number;         // 1-based order of request start within the chat
    startedAt: string; endedAt: string | null; durationMs: number | null;
    method: string; path: string;            // path after /llm/<chatId>
    status: number | null; aborted: boolean; error: string | null;
    messageId: string | null; model: string | null; usage: Usage | null;
    costUsd: number | null;
    requestHeaders: Record<string, unknown>; // redacted
    requestBody: string;                     // verbatim
    responseBody: string;                    // verbatim
  }
  export type LlmCallListener = (call: LlmCall) => void;       // fired once, when the call ends
  export function createLlmProxy(opts: { upstream: string; onCall: LlmCallListener }): express.RequestHandler;
  export function getCalls(chatId: string): LlmCall[];
  export function getCall(chatId: string, callId: string): LlmCall | undefined;
  export function clearCalls(chatId: string): void;
  ```
- Behaviour: mounted at `/llm/:chatId`. Reads the raw request body itself (it is mounted **before** `express.json()`). Logs `llm_request` at start and `llm_response` at end to the chat's log (bodies verbatim, headers redacted). Forwards with Node's global `fetch` to `opts.upstream + path + query`, streaming the response body to the client chunk by chunk while accumulating it. Copies upstream status and headers, dropping `content-encoding`, `content-length`, `transfer-encoding`, `connection`. If the client disconnects, aborts the upstream fetch and finishes the record with `aborted: true`. If the upstream fetch throws before headers, replies `502` with a JSON error body and records `error`.
- `server.ts`: `const upstream = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com"` read once at startup; `app.use("/llm/:chatId", createLlmProxy({ upstream, onCall }))` placed above `app.use(express.json())`; `onCall` hands the call to the chat's `Session` if one exists (Task 5 defines `Session.onLlmCall`). Add:
  - `GET /api/chats/:id/calls` → list without `requestBody`/`responseBody`.
  - `GET /api/chats/:id/calls/:callId` → the full `LlmCall`.
  - `DELETE /api/chats/:id` additionally calls `clearCalls`.

- [ ] **Step 1: Write failing tests.** Each starts a fake upstream `http` server and an Express app with the proxy on ephemeral ports, with `setLogDir` on a temp dir:
  - `forwards method, path, query, body and non-hop headers unchanged` — POST `/llm/c1/v1/messages?beta=true` with JSON body; upstream saw `/v1/messages?beta=true`, identical body, `x-api-key` intact, no `accept-encoding`.
  - `streams an SSE response through and records usage and cost` — upstream sends the Task 3 SSE fixture in three delayed chunks; client receives the identical bytes; `onCall` fired once with `status: 200`, the fixture's `messageId`, `usage.output_tokens: 57`, `costUsd` equal to `costUsd(model, usage)`, `durationMs >= 0`, `seqInChat: 1`.
  - `second call in the same chat gets seqInChat 2; another chat starts at 1`.
  - `upstream 429 is forwarded with its body and recorded with costUsd null`.
  - `upstream unreachable gives 502 and a record with error set`.
  - `client abort mid-stream aborts upstream and records aborted: true` — upstream observes its socket closing.
  - `no credential reaches the log or the calls API` — send `x-api-key: sk-test-SECRET` and `authorization: Bearer tok-SECRET`; the log file text and `JSON.stringify(getCalls("c1"))` do not contain `SECRET`.
  - `count_tokens response is recorded with usage null and costUsd null`.
- [ ] **Step 2: Run** `npm test` → FAIL.
- [ ] **Step 3: Implement** `server/llm-proxy.ts`.
- [ ] **Step 4: Run** `npm test` → PASS.
- [ ] **Step 5: Mount in `server/server.ts`** and add the two GET endpoints as specified.
- [ ] **Step 6: Verify the mount.** With `npm run dev:server` running: `curl -s -X POST localhost:3001/llm/test-chat/v1/messages -H 'content-type: application/json' -H 'x-api-key: invalid' -d '{}'`
  Expected: Anthropic's own `authentication_error` JSON (proves forwarding; costs nothing), and `curl -s localhost:3001/api/chats/test-chat/calls` lists one call with `status: 401`, `costUsd: null`.
- [ ] **Step 7: Commit** `feat: add recording proxy for model API calls`

---

### Task 5: Server wiring — log everything, stamp everything, cost per session

**Files:**
- Create: `server/sdk-events.ts`, `server/sdk-events.test.ts`, `server/session.test.ts`
- Modify: `server/ai-client.ts`, `server/session.ts`, `server/server.ts`, `server/chat-store.ts`, `server/types.ts`

**Interfaces:**
- Consumes: `logEvent` (Task 2), `Usage` (Task 3), `LlmCall` (Task 4).
- Produces — the WebSocket messages the client (Task 6) renders. Every one carries `chatId`, `id` and `timestamp` (server clock), defined in `server/types.ts`:
  ```ts
  type TimelineItem =
    | { type: "user_message";      id; timestamp; content: string }
    | { type: "assistant_message"; id; timestamp; content: string; apiMessageId: string | null }
    | { type: "tool_use";          id; timestamp; toolId: string; toolName: string; toolInput: unknown; apiMessageId: string | null }
    | { type: "tool_result";       id; timestamp; toolId: string; isError: boolean; content: string }
    | { type: "session_init";      id; timestamp; model: string; tools: string[]; cwd: string; claudeCodeVersion: string; apiKeySource: string; permissionMode: string }
    | { type: "llm_call";          id /* = callId */; timestamp /* = startedAt */; seqInChat: number; path: string; status: number | null; model: string | null;
                                   durationMs: number | null; usage: Usage | null; costUsd: number | null;
                                   sessionCostUsd: number; sessionCostComplete: boolean; apiMessageId: string | null; aborted: boolean; error: string | null }
    | { type: "result";            id; timestamp; success: boolean; subtype: string; numTurns: number; durationMs: number; durationApiMs: number;
                                   sdkTotalCostUsd: number; sessionCostUsd: number; sessionCostComplete: boolean }
    | { type: "error";             id; timestamp; error: string };
  // sdk-events.ts
  export function sdkMessageToItems(message: any, now: () => string, newId: () => string): Omit<TimelineItem, "chatId">[];
  ```
- `sdkMessageToItems` rules: `system/init` → one `session_init`. `assistant` → one `assistant_message` per text block and one `tool_use` per tool_use block, each with `apiMessageId = message.message.id`. `user` whose content is an array → one `tool_result` per `tool_result` block (`content` flattened to text; non-text parts rendered as `[<type>]`); a `user` message with string content → nothing (it is the echo of the user's own turn). `result` is built by `Session` (it needs the session cost), not here. Anything else → `[]`.
- `chat-store.ts`: `ChatMessage` becomes the stored `TimelineItem`; `addItem(chatId, item)` replaces `addMessage` for all kinds; the `history` payload replays them all. Title auto-generation keeps using the first `user_message`.
- `ai-client.ts`: `new AgentSession(chatId: string, proxyBaseUrl: string)`; add `env: { ...process.env, ANTHROPIC_BASE_URL: \`${proxyBaseUrl}/llm/${chatId}\` }` to the `query` options. Log one `sdk` event `{ event: "query_options", options }` containing the options actually passed, with `env` reduced to the single `ANTHROPIC_BASE_URL` key.
- `session.ts`: constructor becomes `new Session(chatId, proxyBaseUrl, agent?)` where the optional `agent` has the shape `{ sendMessage(c: string): void; getOutputStream(): AsyncIterable<any>; close(): void }` and defaults to a real `AgentSession`. For every SDK message, first `logEvent(chatId, "sdk", message)` verbatim, then store + broadcast `sdkMessageToItems(...)`. `onLlmCall(call: LlmCall)`: add `call.costUsd` to `sessionCostUsd` (if `null`, set `sessionCostComplete = false`), store + broadcast an `llm_call` item. On SDK `result`: broadcast `result` with `sdkTotalCostUsd` and the session figures, and log an `sdk` event `{ event: "cost_reconciliation", sdkTotalCostUsd, sessionCostUsd, deltaUsd, sessionCostComplete }`. Every `broadcast` also does `logEvent(chatId, "ws_out", message)`.
- `server.ts`: one middleware logging `http` `{ method, path, status, durationMs }` for every `/api` request on `res.finish` (chat id from `req.params.id` when present); `logEvent(chatId, "ws_in", message)` for every parsed WebSocket message; `ws_in` with `{ event: "connect" | "disconnect" }` on open/close.

- [ ] **Step 1: Write failing tests for `sdkMessageToItems`** with fixed `now`/`newId`:
  - `system/init` fixture → one `session_init` carrying `model`, `tools`, `cwd`, `claudeCodeVersion`, `apiKeySource`, `permissionMode`.
  - assistant with `[text, tool_use, text]` → three items in that order, all with `apiMessageId: "msg_01"`, the tool item with `toolId`, `toolName`, `toolInput`.
  - assistant with string content → one `assistant_message`.
  - user with two `tool_result` blocks, one `is_error: true`, one whose content is `[{type:"text",text:"a"},{type:"image",...}]` → two `tool_result` items; `isError` true/false; second content `"a\n[image]"`.
  - user with string content → `[]`.
  - unknown `type` → `[]`; `null`/`undefined` → `[]` without throwing.
- [ ] **Step 2: Run** `npm test` → FAIL.
- [ ] **Step 3: Implement** `server/sdk-events.ts`; run `npm test` → PASS.
- [ ] **Step 4: Write failing tests for session cost** in `server/session.test.ts`, using a fake `agent` and a fake subscriber that collects broadcasts:
  - two `onLlmCall` with `costUsd` 0.01 and 0.02 → second broadcast has `sessionCostUsd` 0.03 (±1e-9), `sessionCostComplete: true`.
  - a call with `costUsd: null` → `sessionCostComplete: false`, `sessionCostUsd` unchanged.
  - an SDK `result` with `total_cost_usd: 0.05` → broadcast `result` has `sdkTotalCostUsd: 0.05` and the log contains a `cost_reconciliation` event with `deltaUsd` = 0.05 − session cost.
  - every broadcast item has a `timestamp` and an `id`.
- [ ] **Step 5: Implement** the `ai-client.ts`, `session.ts`, `chat-store.ts`, `types.ts`, `server.ts` changes; run `npm test` → PASS.
- [ ] **Step 6: Type-check.** `npx tsc --noEmit` → no new errors (record the count before starting; the repo may have existing ones).
- [ ] **Step 7: Commit** `feat: log all SDK, REST and WebSocket activity; add per-session cost`

---

### Task 6: Client — timestamps, tool results, model-call rows, session total

**Files:**
- Modify: `client/App.tsx`, `client/components/ChatWindow.tsx`

**Interfaces:**
- Consumes: `TimelineItem` messages (Task 5); `GET /api/chats/:id/calls/:callId` (Task 4).

**What the screen shows** (the client has no test runner; this task is verified in the browser in Step 4):

```
Chat                         Session cost $0.0911 (3 model calls)   ● Connected
────────────────────────────────────────────────────────────────────────────────
14:03:21.482                                            [ list the files here ]
14:03:21.905  SESSION  <model> · 8 tools · cwd /Users/…                  ▶
14:03:24.118  MODEL CALL #1  <model>  in 12,345 (cache 11,900) / out 210
              2.1 s · $0.0312 · session $0.0312                          ▶
14:03:24.130  BASH  ls -la                                               ▶
14:03:24.377  RESULT  total 48 drwxr-xr-x …                              ▶
14:03:26.902  [ Here are the files: … ]
14:03:26.950  DONE  2 turns · 5.4 s · SDK total $0.0911 · logged $0.0911
```

- [ ] **Step 1: `App.tsx`.** Replace the `Message` type with the `TimelineItem` union. Every WebSocket case appends the server's item as-is (server `id` and `timestamp`; delete every `new Date().toISOString()` and `crypto.randomUUID()` used for incoming messages). The user's own message is no longer added locally — it is appended when `user_message` arrives, so its time is the server's. `history` replaces the list. Keep items sorted by `timestamp` (an `llm_call` arrives when the call ends but carries its start time). Track `sessionCostUsd`, `sessionCostComplete` and call count from the latest `llm_call`/`result`, reset on chat switch.
- [ ] **Step 2: `ChatWindow.tsx`.** Add a `formatTime(iso)` helper → local `HH:mm:ss.SSS`, with the full ISO string as the `title` tooltip; render it at the left of every row. Add rows: `tool_result` (collapsed to first 120 chars, expands to full text, red border when `isError`), `session_init`, `llm_call` (as sketched; cost `null` → "n/a"; non-2xx status, `aborted` or `error` shown in red), `result`. Expanding an `llm_call` fetches `/api/chats/:id/calls/:callId` once and shows three collapsible parts from the parsed `requestBody` — **System prompt**, **Messages**, **Tools** — plus **Raw request** and **Raw response**. Header shows `Session cost $X.XXXX (N model calls)`, with `≥` in front and a "some calls unpriced" tooltip when `sessionCostComplete` is false. Costs render with 4 decimals.
- [ ] **Step 3: Build.** `npm run build` → succeeds.
- [ ] **Step 4: Verify in the browser without a model call.** With `npm run dev` running, open http://localhost:5173, create a chat. Expected: `logs/<today>/_server.jsonl` gains `http` lines for `GET /api/chats` and `POST /api/chats`; `logs/<today>/<chatId>.jsonl` gains `ws_in` subscribe and `ws_out` history lines; header shows `Session cost $0.0000 (0 model calls)`; no console errors.
- [ ] **Step 5: Commit** `feat: show timestamps, tool results, model calls and cost in chat`

---

### Task 7: Real turn, read the real output (needs the Owner's go — costs a few cents)

**Files:**
- Modify: `CLAUDE.md` (document the log location, event kinds, the `/llm` proxy and the two calls endpoints), `docs/superpowers/specs/2026-12-11-full-activity-logging-design.md` (replace "Unverified" with what was observed)

- [ ] **Step 1: Ask the Owner for the go** to send one message that forces a tool call: `Run "ls" in the current directory and tell me how many entries there are.`
- [ ] **Step 2: Send it in the browser and read the screen.** Expected, in time order: the user row; a session row; at least two model-call rows with tokens and cost; a Bash row; a tool-result row containing the `ls` output; the assistant answer; a done row. Every row has a time. Expand model call #1: the system prompt shown is the real one (much longer than the six lines in `server/ai-client.ts`) and the Tools part lists tool definitions.
- [ ] **Step 3: Read the log file itself**, `logs/<today>/<chatId>.jsonl`, top to bottom. Check: `seq` strictly increasing; kinds present `ws_in`, `ws_out`, `sdk`, `llm_request`, `llm_response`; one `sdk` line per SDK message including `system/init` and the tool-result `user` message; `grep -c -i -E 'sk-ant|Bearer [A-Za-z0-9]' <file>` prints `0`.
- [ ] **Step 4: Reconcile cost.** Read the `cost_reconciliation` event. If `|deltaUsd|` > 1% of `sdkTotalCostUsd`, do not adjust numbers to fit: list each call's model, usage and computed cost next to the SDK's `modelUsage`, find which token class or model differs, and report. Record whether `total_cost_usd` was cumulative on a second turn (send a second message only with the Owner's go).
- [ ] **Step 5: Check the join.** Confirm `llm_call.apiMessageId` equals the `apiMessageId` on the assistant/tool rows from the same call; if it never matches, report it and drop the field from the screen rather than show a wrong link.
- [ ] **Step 6: Update `CLAUDE.md` and the design doc; commit** `docs: document activity logging`
