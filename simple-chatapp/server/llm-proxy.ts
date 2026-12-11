// Recording proxy for the model API. The Claude Code subprocess is pointed here
// (ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/llm/<chatId>); every request and
// response is logged verbatim, priced, and forwarded unchanged to the real API.
import type { Request, Response, RequestHandler } from "express";
import { v4 as uuidv4 } from "uuid";
import { logEvent, readEvents, redactHeaders } from "./event-log.js";
import { summarizeResponse, type Usage } from "./llm-usage.js";
import { costUsd } from "./pricing.js";

export interface LlmCall {
  callId: string;
  chatId: string;
  seqInChat: number; // 1-based order of request start within the chat
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  method: string;
  path: string; // path (and query) after /llm/<chatId>
  status: number | null;
  aborted: boolean;
  error: string | null;
  messageId: string | null;
  model: string | null;
  usage: Usage | null;
  costUsd: number | null;
  requestHeaders: Record<string, unknown>; // credentials redacted
  // Verbatim bodies. Present on the call handed to onCall and returned by
  // getCall; empty in getCalls once the call has ended (they live in the log).
  requestBody: string;
  responseBody: string;
}

export type LlmCallListener = (call: LlmCall) => void; // fired once, when the call ends

const callsByChat = new Map<string, LlmCall[]>();

export function getCalls(chatId: string): LlmCall[] {
  return callsByChat.get(chatId) ?? [];
}

// One call with its verbatim bodies. Finished calls keep only a summary in
// memory (every request resends the whole conversation, so holding the bodies
// would grow without bound); the bodies are read back from the log file.
export function getCall(chatId: string, callId: string): LlmCall | undefined {
  const call = getCalls(chatId).find((c) => c.callId === callId);
  if (!call || call.endedAt === null) return call;
  const full = { ...call };
  const days = new Set([call.startedAt.slice(0, 10), call.endedAt.slice(0, 10)]);
  for (const day of days) {
    for (const ev of readEvents(chatId, day)) {
      const data = ev.data as any;
      if (data?.callId !== callId) continue;
      if (ev.kind === "llm_request") full.requestBody = String(data.body ?? "");
      if (ev.kind === "llm_response") full.responseBody = String(data.body ?? "");
    }
  }
  return full;
}

export function clearCalls(chatId: string): void {
  callsByChat.delete(chatId);
}

// Not forwarded to the upstream: fetch sets its own, and we want an
// uncompressed response so the recorded body is readable.
const DROP_REQUEST_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "keep-alive"]);
// Not copied back: Node re-frames the body we stream.
const DROP_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);

function readBody(req: Request): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function createLlmProxy(opts: { upstream: string; onCall: LlmCallListener }): RequestHandler {
  const upstream = opts.upstream.replace(/\/+$/, "");

  return async (req: Request, res: Response) => {
    const chatId = req.params.chatId;
    const started = Date.now();
    const list = callsByChat.get(chatId) ?? [];
    callsByChat.set(chatId, list);

    const call: LlmCall = {
      callId: uuidv4(),
      chatId,
      seqInChat: list.length + 1,
      startedAt: new Date(started).toISOString(),
      endedAt: null,
      durationMs: null,
      method: req.method,
      path: req.url,
      status: null,
      aborted: false,
      error: null,
      messageId: null,
      model: null,
      usage: null,
      costUsd: null,
      requestHeaders: redactHeaders(req.headers),
      requestBody: "",
      responseBody: "",
    };
    list.push(call);

    let contentType: string | undefined;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      const ended = Date.now();
      call.endedAt = new Date(ended).toISOString();
      call.durationMs = ended - started;
      const summary = summarizeResponse(contentType, call.responseBody);
      call.messageId = summary.messageId;
      call.model = summary.model;
      call.usage = summary.usage;
      // Priced only when the answer arrived whole: a successful status, not cut
      // short, and the model reported why it stopped. A cut stream's output
      // tokens are unknown, so any figure for it would be a guess.
      const whole =
        call.status !== null && call.status >= 200 && call.status < 300 && !call.aborted && call.error === null && summary.stopReason !== null;
      call.costUsd = whole ? costUsd(summary.model, summary.usage) : null;
      logEvent(chatId, "llm_response", {
        callId: call.callId,
        seqInChat: call.seqInChat,
        status: call.status,
        durationMs: call.durationMs,
        aborted: call.aborted,
        error: call.error,
        messageId: call.messageId,
        model: call.model,
        usage: call.usage,
        costUsd: call.costUsd,
        stopReason: summary.stopReason,
        body: call.responseBody,
      });
      // Keep only the summary in memory; hand the full record to the listener.
      const stored = callsByChat.get(chatId);
      const index = stored ? stored.indexOf(call) : -1;
      if (stored && index !== -1) stored[index] = { ...call, requestBody: "", responseBody: "" };
      try {
        opts.onCall(call);
      } catch (error) {
        console.error("llm-proxy: onCall listener failed:", error);
      }
    };

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        call.aborted = true;
        controller.abort();
      }
    });

    try {
      const body = await readBody(req);
      call.requestBody = body.toString("utf8");
      logEvent(chatId, "llm_request", {
        callId: call.callId,
        seqInChat: call.seqInChat,
        method: call.method,
        path: call.path,
        headers: call.requestHeaders,
        body: call.requestBody,
      });

      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined || DROP_REQUEST_HEADERS.has(name)) continue;
        headers[name] = Array.isArray(value) ? value.join(", ") : value;
      }
      // Ask for an uncompressed response (fetch would otherwise add gzip itself).
      headers["accept-encoding"] = "identity";

      const upstreamRes = await fetch(upstream + req.url, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(body),
        signal: controller.signal,
      });

      call.status = upstreamRes.status;
      contentType = upstreamRes.headers.get("content-type") ?? undefined;
      res.status(upstreamRes.status);
      upstreamRes.headers.forEach((value, name) => {
        if (!DROP_RESPONSE_HEADERS.has(name)) res.setHeader(name, value);
      });
      res.flushHeaders();

      if (upstreamRes.body) {
        const decoder = new TextDecoder();
        for await (const chunk of upstreamRes.body as any as AsyncIterable<Uint8Array>) {
          call.responseBody += decoder.decode(chunk, { stream: true });
          // Respect a slow reader: wait for it rather than buffering in memory.
          if (!res.write(chunk)) {
            await new Promise<void>((resolve) => {
              const done = () => {
                res.off("drain", done);
                res.off("close", done);
                resolve();
              };
              res.once("drain", done);
              res.once("close", done);
            });
            if (call.aborted) break;
          }
        }
        call.responseBody += decoder.decode();
      }
      res.end();
    } catch (error) {
      if (!call.aborted) {
        call.error = (error as Error).message || String(error);
        if (!res.headersSent) {
          call.status = 502;
          contentType = "application/json";
          call.responseBody = JSON.stringify({
            type: "error",
            error: { type: "api_error", message: `llm-proxy: upstream request failed: ${call.error}` },
          });
          res.status(502).type("application/json").send(call.responseBody);
        } else {
          res.destroy(); // upstream died mid-stream: let the client see the break
        }
      }
    } finally {
      finish();
    }
  };
}
