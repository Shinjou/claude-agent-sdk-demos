// Pure mapping from one Agent SDK message to the timeline rows the chat shows.
// The `result` row is built by Session, because it needs the session cost.
import type { TimelineItemDraft } from "./types.js";

// Tool results can be a string or a list of content parts; flatten to text.
function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: any) => (part?.type === "text" && typeof part.text === "string" ? part.text : `[${part?.type ?? "unknown"}]`))
    .join("\n");
}

export function sdkMessageToItems(message: any, now: () => string, newId: () => string): TimelineItemDraft[] {
  if (!message || typeof message !== "object") return [];
  const base = () => ({ id: newId(), timestamp: now() });

  if (message.type === "system" && message.subtype === "init") {
    return [
      {
        type: "session_init",
        ...base(),
        model: String(message.model ?? ""),
        tools: Array.isArray(message.tools) ? message.tools : [],
        cwd: String(message.cwd ?? ""),
        claudeCodeVersion: String(message.claude_code_version ?? ""),
        apiKeySource: String(message.apiKeySource ?? ""),
        permissionMode: String(message.permissionMode ?? ""),
      },
    ];
  }

  if (message.type === "assistant" && message.message) {
    const apiMessageId = typeof message.message.id === "string" ? message.message.id : null;
    const content = message.message.content;
    if (typeof content === "string") {
      return [{ type: "assistant_message", ...base(), content, apiMessageId }];
    }
    if (!Array.isArray(content)) return [];
    const items: TimelineItemDraft[] = [];
    for (const block of content) {
      if (block?.type === "text") {
        items.push({ type: "assistant_message", ...base(), content: String(block.text ?? ""), apiMessageId });
      } else if (block?.type === "tool_use") {
        items.push({
          type: "tool_use",
          ...base(),
          toolId: String(block.id ?? ""),
          toolName: String(block.name ?? ""),
          toolInput: block.input,
          apiMessageId,
        });
      }
    }
    return items;
  }

  // A user message with array content carries tool results back to the model.
  // String content is the echo of the user's own turn, already shown.
  if (message.type === "user" && Array.isArray(message.message?.content)) {
    const items: TimelineItemDraft[] = [];
    for (const block of message.message.content) {
      if (block?.type === "tool_result") {
        items.push({
          type: "tool_result",
          ...base(),
          toolId: String(block.tool_use_id ?? ""),
          isError: block.is_error === true,
          content: flattenContent(block.content),
        });
      }
    }
    return items;
  }

  return [];
}
