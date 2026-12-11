import type { WebSocket } from "ws";
import type { Usage } from "./llm-usage.js";

// WebSocket client with session data
export interface WSClient extends WebSocket {
  sessionId?: string;
  isAlive?: boolean;
}

// Chat stored in memory
export interface Chat {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

// One row of a chat's timeline. Stored in memory, sent over the WebSocket and
// replayed as history. `id` and `timestamp` (server clock, ISO-8601 UTC) are
// always set by the server.
interface ItemBase {
  id: string;
  timestamp: string;
}

export type TimelineItemBody =
  | { type: "user_message"; content: string }
  | { type: "assistant_message"; content: string; apiMessageId: string | null }
  | { type: "tool_use"; toolId: string; toolName: string; toolInput: unknown; apiMessageId: string | null }
  | { type: "tool_result"; toolId: string; isError: boolean; content: string }
  | {
      type: "session_init";
      model: string;
      tools: string[];
      cwd: string;
      claudeCodeVersion: string;
      apiKeySource: string;
      permissionMode: string;
    }
  | {
      type: "llm_call"; // id = callId, timestamp = when the request started
      seqInChat: number;
      path: string;
      status: number | null;
      model: string | null;
      durationMs: number | null;
      usage: Usage | null;
      costUsd: number | null;
      sessionCostUsd: number;
      sessionCostComplete: boolean;
      apiMessageId: string | null;
      aborted: boolean;
      error: string | null;
    }
  | {
      type: "result";
      success: boolean;
      subtype: string;
      numTurns: number;
      durationMs: number;
      durationApiMs: number;
      sdkTotalCostUsd: number;
      sessionCostUsd: number;
      sessionCostComplete: boolean;
    }
  | { type: "error"; error: string };

// A timeline item before the chat id is attached.
export type TimelineItemDraft = ItemBase & TimelineItemBody;
export type TimelineItem = TimelineItemDraft & { chatId: string };

// WebSocket incoming messages
export interface WSChatMessage {
  type: "chat";
  content: string;
  chatId: string;
}

export interface WSSubscribeMessage {
  type: "subscribe";
  chatId: string;
}

export type IncomingWSMessage = WSChatMessage | WSSubscribeMessage;
