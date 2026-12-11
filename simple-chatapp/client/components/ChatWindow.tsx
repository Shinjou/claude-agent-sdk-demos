import React, { useState, useRef, useEffect } from "react";
import type { TimelineItem } from "../../server/types";
import { sessionCost } from "../timeline";

type Item<T extends TimelineItem["type"]> = Extract<TimelineItem, { type: T }>;

interface ChatWindowProps {
  chatId: string | null;
  messages: TimelineItem[];
  isConnected: boolean;
  isLoading: boolean;
  onSendMessage: (content: string) => void;
}

// Local wall-clock time with milliseconds, e.g. 14:03:21.482
function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

const formatCost = (usd: number | null) => (usd === null ? "n/a" : `$${usd.toFixed(4)}`);
const formatTokens = (n: number) => n.toLocaleString("en-US");
const formatSeconds = (ms: number | null) => (ms === null ? "–" : `${(ms / 1000).toFixed(1)} s`);

// One timeline row: the time on the left, the content on the right.
function Row({ timestamp, children }: { timestamp: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3 items-start">
      <span className="w-24 shrink-0 pt-2 text-xs font-mono text-gray-400 tabular-nums" title={timestamp}>
        {formatTime(timestamp)}
      </span>
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  );
}

// A bordered block with a one-line summary that expands to show detail.
function Expandable({
  label,
  summary,
  tone = "gray",
  children,
}: {
  label: string;
  summary: React.ReactNode;
  tone?: "gray" | "red" | "blue";
  children: () => React.ReactNode;
}) {
  const [isExpanded, setIsExpanded] = useState(false);
  const tones = {
    gray: "border-gray-200 bg-gray-50",
    red: "border-red-300 bg-red-50",
    blue: "border-blue-200 bg-blue-50",
  };
  return (
    <div className={`border rounded ${tones[tone]}`}>
      <button
        onClick={() => setIsExpanded(!isExpanded)}
        className="w-full p-2 flex items-center justify-between gap-2 text-left hover:bg-black/5"
      >
        <div className="flex items-baseline gap-2 min-w-0">
          <span className="text-xs font-semibold text-gray-600 uppercase shrink-0">{label}</span>
          <span className="text-xs text-gray-600 truncate">{summary}</span>
        </div>
        <span className="text-xs text-gray-400 shrink-0">{isExpanded ? "▼" : "▶"}</span>
      </button>
      {isExpanded && <div className="p-2 border-t border-inherit">{children()}</div>}
    </div>
  );
}

function Pre({ children }: { children: string }) {
  return (
    <pre className="text-xs bg-white p-2 rounded overflow-x-auto max-h-96 overflow-y-auto whitespace-pre-wrap break-words">
      {children}
    </pre>
  );
}

function ToolUseRow({ item }: { item: Item<"tool_use"> }) {
  const input = (item.toolInput ?? {}) as Record<string, any>;
  const summary = (() => {
    switch (item.toolName) {
      case "Read":
      case "Write":
      case "Edit":
        return input.file_path;
      case "Bash":
        return input.command;
      case "Grep":
        return `"${input.pattern}" in ${input.path || "."}`;
      case "Glob":
        return input.pattern;
      case "WebSearch":
        return input.query;
      case "WebFetch":
        return input.url;
      default:
        return JSON.stringify(input);
    }
  })();
  return (
    <Expandable label={item.toolName} summary={summary}>
      {() => <Pre>{JSON.stringify(item.toolInput, null, 2)}</Pre>}
    </Expandable>
  );
}

function ToolResultRow({ item }: { item: Item<"tool_result"> }) {
  return (
    <Expandable
      label={item.isError ? "Result (error)" : "Result"}
      summary={item.content.slice(0, 120) || "(empty)"}
      tone={item.isError ? "red" : "gray"}
    >
      {() => <Pre>{item.content || "(empty)"}</Pre>}
    </Expandable>
  );
}

function SessionInitRow({ item }: { item: Item<"session_init"> }) {
  return (
    <Expandable label="Session" summary={`${item.model} · ${item.tools.length} tools · cwd ${item.cwd}`}>
      {() => (
        <Pre>
          {JSON.stringify(
            {
              model: item.model,
              claudeCodeVersion: item.claudeCodeVersion,
              apiKeySource: item.apiKeySource,
              permissionMode: item.permissionMode,
              cwd: item.cwd,
              tools: item.tools,
            },
            null,
            2
          )}
        </Pre>
      )}
    </Expandable>
  );
}

// The Messages API `system` field is a string or a list of text blocks.
function systemText(system: unknown): string {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) return system.map((b: any) => b?.text ?? JSON.stringify(b)).join("\n\n");
  return "";
}

function Part({ title, children }: { title: string; children: string }) {
  return (
    <details className="mb-1">
      <summary className="text-xs font-semibold text-gray-700 cursor-pointer py-1">{title}</summary>
      <Pre>{children}</Pre>
    </details>
  );
}

// The verbatim request and response of one model call, fetched when opened.
function LlmCallDetail({ chatId, callId }: { chatId: string; callId: string }) {
  const [call, setCall] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/chats/${chatId}/calls/${callId}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((data) => !cancelled && setCall(data))
      .catch((e) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [chatId, callId]);

  if (error) {
    return <p className="text-xs text-red-600">Could not load this call ({error}). Recorded calls are lost when the server restarts; the log file still has it.</p>;
  }
  if (!call) return <p className="text-xs text-gray-500">Loading…</p>;

  let body: any = null;
  try {
    body = JSON.parse(call.requestBody);
  } catch {
    // not JSON: only the raw view applies
  }
  const system = body ? systemText(body.system) : "";
  const tools: any[] = Array.isArray(body?.tools) ? body.tools : [];
  const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];

  return (
    <div>
      {body && (
        <>
          <Part title={`System prompt (${formatTokens(system.length)} characters)`}>{system || "(none)"}</Part>
          <Part title={`Messages (${messages.length})`}>{JSON.stringify(messages, null, 2)}</Part>
          <Part title={`Tools (${tools.length}): ${tools.map((t) => t?.name).join(", ")}`}>
            {JSON.stringify(tools, null, 2)}
          </Part>
        </>
      )}
      <Part title="Raw request">
        {`${call.method} ${call.path}\n${JSON.stringify(call.requestHeaders, null, 2)}\n\n${call.requestBody}`}
      </Part>
      <Part title="Raw response">{call.responseBody || "(empty)"}</Part>
    </div>
  );
}

function LlmCallRow({ item }: { item: Item<"llm_call"> }) {
  const failed = item.error !== null || item.aborted || item.status === null || item.status < 200 || item.status >= 300;
  const u = item.usage;
  const cacheRead = u ? u.cache_read_input_tokens : 0;
  const cacheWrite = u ? u.cache_creation_5m_input_tokens + u.cache_creation_1h_input_tokens : 0;
  const parts = [
    item.model ?? item.path,
    u &&
      `in ${formatTokens(u.input_tokens + cacheRead + cacheWrite)} (cache read ${formatTokens(cacheRead)}, write ${formatTokens(cacheWrite)}) / out ${formatTokens(u.output_tokens)}`,
    formatSeconds(item.durationMs),
    failed && (item.aborted ? "aborted" : item.error ? `failed: ${item.error}` : `HTTP ${item.status}`),
    formatCost(item.costUsd),
    `session ${item.sessionCostComplete ? "" : "≥ "}${formatCost(item.sessionCostUsd)}`,
  ].filter(Boolean);
  return (
    <Expandable label={`Model call #${item.seqInChat}`} summary={parts.join(" · ")} tone={failed ? "red" : "blue"}>
      {() => <LlmCallDetail chatId={item.chatId} callId={item.id} />}
    </Expandable>
  );
}

function ResultRow({ item }: { item: Item<"result"> }) {
  return (
    <div className={`text-xs px-2 py-2 ${item.success ? "text-gray-500" : "text-red-600"}`}>
      <span className="font-semibold uppercase">{item.success ? "Done" : `Stopped (${item.subtype})`}</span>
      {` · ${item.numTurns} turns · ${formatSeconds(item.durationMs)} · SDK total ${formatCost(item.sdkTotalCostUsd)} · logged ${
        item.sessionCostComplete ? "" : "≥ "
      }${formatCost(item.sessionCostUsd)}`}
    </div>
  );
}

function MessageBubble({ item }: { item: Item<"user_message"> | Item<"assistant_message"> }) {
  const isUser = item.type === "user_message";
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={`max-w-[80%] rounded-lg px-4 py-2 ${isUser ? "bg-blue-600 text-white" : "bg-gray-100 text-gray-900"}`}>
        <p className="whitespace-pre-wrap">{item.content}</p>
      </div>
    </div>
  );
}

function TimelineRow({ item }: { item: TimelineItem }) {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return <MessageBubble item={item} />;
    case "tool_use":
      return <ToolUseRow item={item} />;
    case "tool_result":
      return <ToolResultRow item={item} />;
    case "session_init":
      return <SessionInitRow item={item} />;
    case "llm_call":
      return <LlmCallRow item={item} />;
    case "result":
      return <ResultRow item={item} />;
    case "error":
      return <div className="text-sm text-red-600 border border-red-300 bg-red-50 rounded p-2">Error: {item.error}</div>;
  }
}

export function ChatWindow({
  chatId,
  messages,
  isConnected,
  isLoading,
  onSendMessage,
}: ChatWindowProps) {
  const [input, setInput] = useState("");
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() || !chatId || isLoading || !isConnected) return;
    onSendMessage(input.trim());
    setInput("");
  };

  if (!chatId) {
    return (
      <div className="flex-1 flex items-center justify-center bg-gray-50">
        <div className="text-center text-gray-500">
          <p className="text-lg">Welcome to Simple Chat</p>
          <p className="text-sm mt-2">Select a chat or create a new one to get started</p>
        </div>
      </div>
    );
  }

  const cost = sessionCost(messages);

  return (
    <div className="flex-1 flex flex-col bg-white min-w-0">
      {/* Header */}
      <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between">
        <h2 className="font-semibold text-gray-800">Chat</h2>
        <div className="flex items-center gap-4">
          <span
            className="text-xs text-gray-600 tabular-nums"
            title={
              cost.complete
                ? "Sum of every model call made for this chat, at list price"
                : "Some calls could not be priced; the real total is higher"
            }
          >
            Session cost {cost.complete ? "" : "≥ "}
            {formatCost(cost.usd)} ({cost.calls} model {cost.calls === 1 ? "call" : "calls"})
          </span>
          {isConnected ? (
            <span className="text-xs text-green-600">● Connected</span>
          ) : (
            <span className="text-xs text-red-600">○ Disconnected</span>
          )}
        </div>
      </div>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        {messages.length === 0 ? (
          <div className="text-center text-gray-400 mt-8">
            <p>Start a conversation</p>
          </div>
        ) : (
          <>
            {messages.map((item) => (
              <Row key={item.id} timestamp={item.timestamp}>
                <TimelineRow item={item} />
              </Row>
            ))}
            {isLoading && (
              <div className="flex items-center gap-2 text-gray-500">
                <span className="animate-pulse">●</span>
                <span className="text-sm">Thinking...</span>
              </div>
            )}
          </>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Input */}
      <div className="p-4 border-t border-gray-200">
        <form onSubmit={handleSubmit} className="flex gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={isConnected ? "Type a message..." : "Connecting..."}
            disabled={!isConnected || isLoading}
            className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent disabled:bg-gray-100"
          />
          <button
            type="submit"
            disabled={!input.trim() || !isConnected || isLoading}
            className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            Send
          </button>
        </form>
      </div>
    </div>
  );
}
