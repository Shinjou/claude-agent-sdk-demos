# Simple Chat App

A minimal chat application demonstrating the Claude Agent SDK.

## Architecture

- **Frontend**: React + Vite + Tailwind CSS
- **Backend**: Node.js + Express + WebSocket (ws)
- **Agent**: Claude Agent SDK integrated directly on the server

## Running the App

```bash
cd simple-chatapp
npm install
npm run dev
```

This starts both:
- Backend server on http://localhost:3001
- Vite dev server on http://localhost:5173

Visit http://localhost:5173

## Project Structure

```
simple-chatapp/
├── client/                    # React frontend
│   ├── App.tsx               # Main app component
│   ├── index.tsx             # Entry point
│   ├── index.html            # HTML template
│   ├── globals.css           # Tailwind CSS
│   ├── components/
│   │   ├── ChatList.tsx      # Left sidebar with chat list
│   │   └── ChatWindow.tsx    # Main chat interface
│   └── hooks/
│       └── useWebSocket.ts   # WebSocket hook
├── server/
│   ├── server.ts             # Express server (REST + WebSocket)
│   ├── ai-client.ts          # Claude Agent SDK wrapper
│   ├── session.ts            # Chat session management
│   ├── chat-store.ts         # In-memory chat storage
│   └── types.ts              # TypeScript types
├── package.json
├── tsconfig.json
├── vite.config.ts
├── tailwind.config.js
└── postcss.config.js
```

## API Endpoints

### REST API

- `GET /api/chats` - List all chats
- `POST /api/chats` - Create new chat
- `GET /api/chats/:id` - Get chat details
- `DELETE /api/chats/:id` - Delete chat
- `GET /api/chats/:id/messages` - Get chat messages

### WebSocket (`ws://localhost:3001/ws`)

**Client -> Server:**
- `{ type: "subscribe", chatId: string }` - Subscribe to a chat
- `{ type: "chat", chatId: string, content: string }` - Send message

**Server -> Client:**
- `{ type: "connected" }` - Connection established
- `{ type: "history", messages: [...] }` - Chat history (all timeline rows below)

Timeline rows (each also carries `id`, `chatId` and a server `timestamp`; see `TimelineItem` in
`server/types.ts`):
- `user_message`, `assistant_message` - chat text
- `tool_use` - tool being used; `tool_result` - what the tool returned
- `session_init` - agent start-up info (model, tools, cwd)
- `llm_call` - one model API call: tokens, cost, running session cost
- `result` - query complete, with the SDK's total cost and the logged total
- `error` - error occurred

## Activity Logging

Everything the app and the agent do is recorded, with server-clock timestamps.

- **Log files:** `logs/<YYYY-MM-DD>/<chatId>.jsonl` (git-ignored), one JSON object per line:
  `{ ts, seq, chatId, kind, data }`. Events with no chat go to `_server.jsonl`.
- **Kinds:** `http` (REST request), `ws_in` / `ws_out` (WebSocket traffic), `sdk` (every Agent SDK
  message verbatim, plus `query_options` and `cost_reconciliation` events), `llm_request` /
  `llm_response` (every model API call, verbatim body).
- **Recording proxy:** the server mounts `/llm/:chatId` and starts the Claude Code subprocess with
  `ANTHROPIC_BASE_URL=http://127.0.0.1:<PORT>/llm/<chatId>`, so every model call passes through
  `server/llm-proxy.ts`, which logs it, prices it (`server/pricing.ts`) and forwards it unchanged.
  Credential headers are replaced with `[redacted]` before anything is stored.
- **Recorded calls:** `GET /api/chats/:id/calls` (summaries) and `GET /api/chats/:id/calls/:callId`
  (verbatim request and response — the real prompt). Summaries are held in memory; the bodies are
  read back from the log file. These routes and the proxy send no CORS headers, on purpose.
- **Local only:** the server binds `127.0.0.1`. Set `HOST=0.0.0.0` to reach it from another device;
  the recorded prompts (including files the agent read) are then readable on the network.
- **A cut-short model call has no cost** (`n/a`) and marks the session total as a lower bound (`≥`).
- **Cost:** per call = token usage x the price table in `server/pricing.ts` (list prices; update
  the table when prices or models change). An unpriced call shows `n/a`, never `$0`. With a
  subscription login the figures are list-price equivalents, not a bill.
- **Tests:** `npm test` (Node's test runner via tsx). Tests must inject a stand-in agent into
  `Session`; `AgentSession` refuses to start under the test runner because it makes real model calls.
- Opening a chat starts the agent subprocess, which makes start-up model calls before any message
  is sent. These appear in the timeline and the session cost.

## Notes

- In-memory storage (data lost on restart)
- Pre-approved tools: Bash, Read, Write, Edit, Glob, Grep, WebSearch, WebFetch. The model is
  sent 17 tool definitions in all (see any recorded model call).
- Uses Vite for frontend development with hot reload
- Uses tsx for TypeScript execution on the backend
