import { v4 as uuidv4 } from "uuid";
import type { WSClient, TimelineItem, TimelineItemDraft } from "./types.js";
import { AgentSession } from "./ai-client.js";
import { chatStore } from "./chat-store.js";
import { logEvent } from "./event-log.js";
import { sdkMessageToItems } from "./sdk-events.js";
import type { LlmCall } from "./llm-proxy.js";

// What Session needs from the agent. AgentSession is the real one.
export interface AgentLike {
  sendMessage(content: string): void;
  getOutputStream(): AsyncIterable<any>;
  close(): void;
}

const now = () => new Date().toISOString();

// Session manages a single chat conversation with a long-lived agent
export class Session {
  public readonly chatId: string;
  private subscribers: Set<WSClient> = new Set();
  private agentSession: AgentLike;
  private isListening = false;
  // Sum of the priced model calls made for this chat (see llm-proxy.ts).
  private sessionCostUsd = 0;
  // False once a model response arrived that the price table could not price.
  private sessionCostComplete = true;

  constructor(chatId: string, proxyBaseUrl: string, agent?: AgentLike) {
    this.chatId = chatId;
    this.agentSession = agent ?? new AgentSession(chatId, proxyBaseUrl);
  }

  // Start listening to agent output (call once)
  private async startListening() {
    if (this.isListening) return;
    this.isListening = true;

    try {
      for await (const message of this.agentSession.getOutputStream()) {
        this.handleSDKMessage(message);
      }
    } catch (error) {
      console.error(`Error in session ${this.chatId}:`, error);
      this.broadcastError((error as Error).message);
    }
  }

  // Send a user message to the agent
  sendMessage(content: string) {
    this.emit({ type: "user_message", id: uuidv4(), timestamp: now(), content });

    // Send to agent first (this starts the session if needed)
    this.agentSession.sendMessage(content);

    // Start listening if not already
    if (!this.isListening) {
      this.startListening();
    }
  }

  private handleSDKMessage(message: any) {
    // The full record: every SDK message, verbatim, whether or not it is shown.
    logEvent(this.chatId, "sdk", message);

    for (const item of sdkMessageToItems(message, now, uuidv4)) {
      this.emit(item);
    }

    if (message?.type === "result") {
      const sdkTotalCostUsd = typeof message.total_cost_usd === "number" ? message.total_cost_usd : 0;
      this.emit({
        type: "result",
        id: uuidv4(),
        timestamp: now(),
        success: message.subtype === "success",
        subtype: String(message.subtype ?? ""),
        numTurns: message.num_turns ?? 0,
        durationMs: message.duration_ms ?? 0,
        durationApiMs: message.duration_api_ms ?? 0,
        sdkTotalCostUsd,
        sessionCostUsd: this.sessionCostUsd,
        sessionCostComplete: this.sessionCostComplete,
      });
      // The SDK's own total next to ours, so drift in the price table shows.
      logEvent(this.chatId, "sdk", {
        event: "cost_reconciliation",
        sdkTotalCostUsd,
        sessionCostUsd: this.sessionCostUsd,
        deltaUsd: sdkTotalCostUsd - this.sessionCostUsd,
        sessionCostComplete: this.sessionCostComplete,
      });
    }
  }

  // A model API call made on this chat's behalf has finished (from the proxy).
  onLlmCall(call: LlmCall) {
    if (call.costUsd !== null) {
      this.sessionCostUsd += call.costUsd;
    } else if (
      call.model !== null ||
      call.usage !== null ||
      (call.status !== null && call.status >= 200 && call.status < 300 && (call.aborted || call.error !== null))
    ) {
      // A model answered (or began to) but the call has no exact price: an
      // unknown model, or a successful response cut short. Rejected calls and
      // calls with no usage (count_tokens) cost nothing and don't count here.
      this.sessionCostComplete = false;
    }
    this.emit({
      type: "llm_call",
      id: call.callId,
      timestamp: call.startedAt,
      seqInChat: call.seqInChat,
      path: call.path,
      status: call.status,
      model: call.model,
      durationMs: call.durationMs,
      usage: call.usage,
      costUsd: call.costUsd,
      sessionCostUsd: this.sessionCostUsd,
      sessionCostComplete: this.sessionCostComplete,
      apiMessageId: call.messageId,
      aborted: call.aborted,
      error: call.error,
    });
  }

  subscribe(client: WSClient) {
    this.subscribers.add(client);
    client.sessionId = this.chatId;
  }

  unsubscribe(client: WSClient) {
    this.subscribers.delete(client);
  }

  hasSubscribers(): boolean {
    return this.subscribers.size > 0;
  }

  // Store a timeline item (so history replays it) and send it to subscribers.
  private emit(draft: TimelineItemDraft) {
    const item: TimelineItem = { ...draft, chatId: this.chatId };
    chatStore.addItem(this.chatId, item);
    this.broadcast(item);
  }

  private broadcast(message: TimelineItem) {
    logEvent(this.chatId, "ws_out", message);
    const messageStr = JSON.stringify(message);
    for (const client of this.subscribers) {
      try {
        if (client.readyState === client.OPEN) {
          client.send(messageStr);
        }
      } catch (error) {
        console.error("Error broadcasting to client:", error);
        this.subscribers.delete(client);
      }
    }
  }

  private broadcastError(error: string) {
    this.emit({ type: "error", id: uuidv4(), timestamp: now(), error });
  }

  // Close the session
  close() {
    this.agentSession.close();
  }
}
