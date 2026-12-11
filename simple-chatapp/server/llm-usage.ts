// Pulls the message id, model and token usage out of a Messages API response
// body, whether it was streamed (SSE) or returned as plain JSON.

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_5m_input_tokens: number;
  cache_creation_1h_input_tokens: number;
  web_search_requests: number;
}

export interface CallSummary {
  messageId: string | null;
  model: string | null;
  usage: Usage | null;
  stopReason: string | null;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

// Fold one API `usage` object into the running total. Fields that are present
// overwrite (the API reports cumulative figures, with output_tokens final in
// message_delta); fields that are absent keep their earlier value.
function mergeUsage(prev: Usage | null, raw: any): Usage | null {
  if (!raw || typeof raw !== "object") return prev;
  const u: Usage = prev ?? {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_5m_input_tokens: 0,
    cache_creation_1h_input_tokens: 0,
    web_search_requests: 0,
  };
  if (raw.input_tokens != null) u.input_tokens = num(raw.input_tokens);
  if (raw.output_tokens != null) u.output_tokens = num(raw.output_tokens);
  if (raw.cache_read_input_tokens != null) u.cache_read_input_tokens = num(raw.cache_read_input_tokens);
  if (raw.cache_creation && typeof raw.cache_creation === "object") {
    u.cache_creation_5m_input_tokens = num(raw.cache_creation.ephemeral_5m_input_tokens);
    u.cache_creation_1h_input_tokens = num(raw.cache_creation.ephemeral_1h_input_tokens);
  } else if (raw.cache_creation_input_tokens != null) {
    // A total with no breakdown (message_delta repeats it this way). Keep the
    // 1-hour share already known from an earlier event; the rest is 5-minute.
    // With no earlier breakdown this counts it all at the 5-minute rate.
    const total = num(raw.cache_creation_input_tokens);
    u.cache_creation_1h_input_tokens = Math.min(u.cache_creation_1h_input_tokens, total);
    u.cache_creation_5m_input_tokens = total - u.cache_creation_1h_input_tokens;
  }
  if (raw.server_tool_use?.web_search_requests != null) {
    u.web_search_requests = num(raw.server_tool_use.web_search_requests);
  }
  return u;
}

function summarizeSse(body: string): CallSummary {
  const out: CallSummary = { messageId: null, model: null, usage: null, stopReason: null };
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    let ev: any;
    try {
      ev = JSON.parse(line.slice(5));
    } catch {
      continue; // truncated or non-JSON data line
    }
    if (ev?.type === "message_start" && ev.message) {
      out.messageId = typeof ev.message.id === "string" ? ev.message.id : null;
      out.model = typeof ev.message.model === "string" ? ev.message.model : null;
      out.usage = mergeUsage(out.usage, ev.message.usage);
    } else if (ev?.type === "message_delta") {
      out.usage = mergeUsage(out.usage, ev.usage);
      if (typeof ev.delta?.stop_reason === "string") out.stopReason = ev.delta.stop_reason;
    }
  }
  return out;
}

function summarizeJson(body: string): CallSummary {
  const out: CallSummary = { messageId: null, model: null, usage: null, stopReason: null };
  let j: any;
  try {
    j = JSON.parse(body);
  } catch {
    return out;
  }
  // Only a message carries billable usage; errors and count_tokens do not.
  if (!j || typeof j !== "object" || !j.usage || typeof j.usage !== "object") return out;
  out.messageId = typeof j.id === "string" ? j.id : null;
  out.model = typeof j.model === "string" ? j.model : null;
  out.usage = mergeUsage(null, j.usage);
  out.stopReason = typeof j.stop_reason === "string" ? j.stop_reason : null;
  return out;
}

export function summarizeResponse(contentType: string | undefined, body: string): CallSummary {
  if ((contentType ?? "").toLowerCase().includes("text/event-stream")) return summarizeSse(body);
  return summarizeJson(body);
}
