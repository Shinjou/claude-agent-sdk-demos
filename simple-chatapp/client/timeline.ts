// Pure helpers for the chat timeline (kept free of React so they can be tested).
import type { TimelineItem } from "../server/types";

// Time order, keeping arrival order for equal timestamps. A model-call row is
// stored when the call ends but stamped with when it started, so stored order
// is not display order.
export function sortItems(items: TimelineItem[]): TimelineItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (a.item.timestamp < b.item.timestamp ? -1 : a.item.timestamp > b.item.timestamp ? 1 : a.index - b.index))
    .map((x) => x.item);
}

// Add one live row in time order; a row already present (same id) is ignored.
export function addItem(items: TimelineItem[], item: TimelineItem): TimelineItem[] {
  if (items.some((m) => m.id === item.id)) return items;
  const next = [...items, item];
  for (let i = next.length - 1; i > 0 && next[i - 1].timestamp > next[i].timestamp; i--) {
    [next[i - 1], next[i]] = [next[i], next[i - 1]];
  }
  return next;
}

// The socket stays subscribed to chats opened earlier, so rows for other chats
// are ignored. An error that names no chat is about this connection: keep it.
export function isForChat(message: { type?: string; chatId?: string | null; [key: string]: unknown }, selectedChatId: string | null): boolean {
  if (message.chatId == null) return message.type === "error";
  return message.chatId === selectedChatId;
}

// Session cost so far: the newest total the server has sent for this chat.
export function sessionCost(items: TimelineItem[]): { usd: number; complete: boolean; calls: number } {
  let usd = 0;
  let complete = true;
  let calls = 0;
  for (const m of items) {
    if (m.type === "llm_call") calls++;
    if (m.type === "llm_call" || m.type === "result") {
      if (m.sessionCostUsd >= usd) usd = m.sessionCostUsd;
      complete = complete && m.sessionCostComplete;
    }
  }
  return { usd, complete, calls };
}
