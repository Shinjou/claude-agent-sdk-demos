import fs from "fs";
import path from "path";

export type EventKind = "http" | "ws_in" | "ws_out" | "sdk" | "llm_request" | "llm_response";

export interface LogEvent {
  ts: string;
  seq: number;
  chatId: string | null;
  kind: EventKind;
  data: unknown;
}

const REDACTED_HEADERS = new Set(["authorization", "x-api-key", "cookie", "proxy-authorization"]);

let logDir = path.join(process.cwd(), "logs");
let seq = 0;

export function setLogDir(dir: string): void {
  logDir = dir;
}

// Replace credential header values so they never reach disk or an API response.
export function redactHeaders(
  h: Record<string, string | string[] | undefined>
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(h)) {
    out[name] = REDACTED_HEADERS.has(name.toLowerCase()) ? "[redacted]" : value;
  }
  return out;
}

// Append one event to <logDir>/<YYYY-MM-DD>/<chatId | _server>.jsonl. Never throws:
// logging must not be able to break a request or a chat turn.
function logFile(chatId: string | null, day: string): string {
  const name = chatId === null ? "_server" : chatId.replace(/[^A-Za-z0-9_-]/g, "_");
  return path.join(logDir, day, `${name}.jsonl`);
}

// Read back one day's events for a chat. Returns [] if there is no such file.
export function readEvents(chatId: string | null, day: string): LogEvent[] {
  let text: string;
  try {
    text = fs.readFileSync(logFile(chatId, day), "utf8");
  } catch {
    return [];
  }
  const events: LogEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // a torn line: skip it
    }
  }
  return events;
}

export function logEvent(chatId: string | null, kind: EventKind, data: unknown): LogEvent {
  const event: LogEvent = { ts: new Date().toISOString(), seq: ++seq, chatId, kind, data };
  try {
    const file = logFile(chatId, event.ts.slice(0, 10));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(event) + "\n");
  } catch (error) {
    console.error("event-log: write failed:", (error as Error).message);
  }
  return event;
}
