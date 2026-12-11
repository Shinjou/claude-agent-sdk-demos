import "dotenv/config";
import express from "express";
import cors from "cors";
import { createServer } from "http";
import { WebSocketServer, WebSocket } from "ws";
import path from "path";
import { fileURLToPath } from "url";
import { v4 as uuidv4 } from "uuid";
import type { WSClient, IncomingWSMessage } from "./types.js";
import { chatStore } from "./chat-store.js";
import { Session } from "./session.js";
import { logEvent } from "./event-log.js";
import { createLlmProxy, getCalls, getCall, clearCalls } from "./llm-proxy.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3001;
// Local only by default: the recorded prompts include whatever the agent read.
const HOST = process.env.HOST || "127.0.0.1";

// Where the recording proxy forwards model calls. Read once, before any
// subprocess is given our own address as its ANTHROPIC_BASE_URL.
const LLM_UPSTREAM = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
// The address the Claude Code subprocess uses to reach this server.
const PROXY_BASE_URL = `http://127.0.0.1:${PORT}`;

// Express app
const app = express();

// Session management
const sessions: Map<string, Session> = new Map();

function getOrCreateSession(chatId: string): Session {
  let session = sessions.get(chatId);
  if (!session) {
    session = new Session(chatId, PROXY_BASE_URL);
    sessions.set(chatId, session);
  }
  return session;
}

// Log every REST API request once it has been answered.
app.use("/api", (req, res, next) => {
  const started = Date.now();
  res.on("finish", () => {
    const chatId = req.originalUrl.match(/^\/api\/chats\/([^/?]+)/)?.[1] ?? null;
    logEvent(chatId, "http", {
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Date.now() - started,
    });
  });
  next();
});

// Recording proxy for the model API. Mounted before express.json() because it
// needs the raw request body, and before cors() (as are the recorded-call
// routes below) so that no other web page can read the prompts.
app.use(
  "/llm/:chatId",
  createLlmProxy({
    upstream: LLM_UPSTREAM,
    onCall: (call) => {
      const session = sessions.get(call.chatId);
      if (session) {
        session.onLlmCall(call);
      } else if (!chatStore.getChat(call.chatId)) {
        // A call for a chat that is gone (deleted mid-turn) or never existed:
        // it is in the log file; don't keep it in memory.
        clearCalls(call.chatId);
      }
    },
  })
);

// REST API: Model API calls recorded for a chat (without the bodies)
app.get("/api/chats/:id/calls", (req, res) => {
  res.json(getCalls(req.params.id).map(({ requestBody, responseBody, ...summary }) => summary));
});

// REST API: One recorded model API call, with the verbatim request and response
app.get("/api/chats/:id/calls/:callId", (req, res) => {
  const call = getCall(req.params.id, req.params.callId);
  if (!call) {
    return res.status(404).json({ error: "Call not found" });
  }
  res.json(call);
});

app.use(cors());
app.use(express.json());

// Serve static files from client directory
app.use("/client", express.static(path.join(__dirname, "../client")));

// Serve index.html at root
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "../client/index.html"));
});

// REST API: Get all chats
app.get("/api/chats", (req, res) => {
  const chats = chatStore.getAllChats();
  res.json(chats);
});

// REST API: Create new chat
app.post("/api/chats", (req, res) => {
  const chat = chatStore.createChat(req.body?.title);
  res.status(201).json(chat);
});

// REST API: Get single chat
app.get("/api/chats/:id", (req, res) => {
  const chat = chatStore.getChat(req.params.id);
  if (!chat) {
    return res.status(404).json({ error: "Chat not found" });
  }
  res.json(chat);
});

// REST API: Delete chat
app.delete("/api/chats/:id", (req, res) => {
  const deleted = chatStore.deleteChat(req.params.id);
  if (!deleted) {
    return res.status(404).json({ error: "Chat not found" });
  }
  const session = sessions.get(req.params.id);
  if (session) {
    session.close();
    sessions.delete(req.params.id);
  }
  clearCalls(req.params.id);
  res.json({ success: true });
});

// REST API: Get chat messages
app.get("/api/chats/:id/messages", (req, res) => {
  const messages = chatStore.getMessages(req.params.id);
  res.json(messages);
});

// Create HTTP server
const server = createServer(app);

// WebSocket server
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws: WSClient) => {
  console.log("WebSocket client connected");
  logEvent(null, "ws_in", { event: "connect" });
  ws.isAlive = true;

  ws.send(JSON.stringify({ type: "connected", message: "Connected to chat server" }));

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (data) => {
    let chatId: string | null = null;
    try {
      const message: IncomingWSMessage = JSON.parse(data.toString());
      chatId = typeof (message as any)?.chatId === "string" ? (message as any).chatId : null;
      logEvent((message as any)?.chatId ?? null, "ws_in", message);

      switch (message.type) {
        case "subscribe": {
          const session = getOrCreateSession(message.chatId);
          session.subscribe(ws);
          console.log(`Client subscribed to chat ${message.chatId}`);

          // Send existing messages
          const messages = chatStore.getMessages(message.chatId);
          // The rows are already in the log; record only that history was sent.
          logEvent(message.chatId, "ws_out", { type: "history", count: messages.length });
          ws.send(JSON.stringify({ type: "history", messages, chatId: message.chatId }));
          break;
        }

        case "chat": {
          const session = getOrCreateSession(message.chatId);
          session.subscribe(ws);
          session.sendMessage(message.content);
          break;
        }

        default:
          console.warn("Unknown message type:", (message as any).type);
      }
    } catch (error) {
      console.error("Error handling WebSocket message:", error);
      // Stamped like a timeline row so the client can show it and stop waiting.
      const failure = {
        type: "error",
        id: uuidv4(),
        timestamp: new Date().toISOString(),
        chatId,
        error: (error as Error)?.message || "Invalid message format",
      };
      logEvent(chatId, "ws_out", failure);
      ws.send(JSON.stringify(failure));
    }
  });

  ws.on("close", () => {
    console.log("WebSocket client disconnected");
    logEvent(ws.sessionId ?? null, "ws_in", { event: "disconnect" });
    // Unsubscribe from all sessions
    for (const session of sessions.values()) {
      session.unsubscribe(ws);
    }
  });
});

// Heartbeat to detect dead connections
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    const client = ws as WSClient;
    if (client.isAlive === false) {
      return client.terminate();
    }
    client.isAlive = false;
    client.ping();
  });
}, 30000);

wss.on("close", () => {
  clearInterval(heartbeat);
});

// Start server
server.listen(PORT, HOST, () => {
  console.log(`Server running at http://localhost:${PORT}`);
  console.log(`WebSocket endpoint available at ws://localhost:${PORT}/ws`);
  console.log(`Visit http://localhost:${PORT} to view the chat interface`);
});
