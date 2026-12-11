import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import type { AddressInfo } from "net";
import express from "express";
import { setLogDir } from "./event-log.js";
import { costUsd } from "./pricing.js";
import { createLlmProxy, getCalls, getCall, clearCalls, type LlmCall } from "./llm-proxy.js";

const MODEL = "claude-opus-5-5";
const SSE_PARTS = [
  `event: message_start\ndata: ${JSON.stringify({
    type: "message_start",
    message: {
      id: "msg_01",
      model: MODEL,
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 30,
        cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 0 },
        output_tokens: 1,
      },
    },
  })}\n\n`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}\n\n`,
  `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 57 } })}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
];

type UpstreamHandler = (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void;

let upstream: http.Server;
let proxy: http.Server;
let upstreamHandler: UpstreamHandler;
let upstreamSaw: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }[];
let calls: LlmCall[];
let logDir: string;
let base: string;

const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, what: string) {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}
function logText(): string {
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.join(logDir, day);
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("") : "";
}

async function start(upstreamUrl?: string) {
  const upstreamPort = await listen(upstream);
  const app = express();
  app.use("/llm/:chatId", createLlmProxy({ upstream: upstreamUrl ?? `http://127.0.0.1:${upstreamPort}`, onCall: (c) => calls.push(c) }));
  proxy = http.createServer(app);
  base = `http://127.0.0.1:${await listen(proxy)}`;
}

beforeEach(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-"));
  setLogDir(logDir);
  calls = [];
  upstreamSaw = [];
  for (const id of ["c1", "c2"]) clearCalls(id);
  upstreamHandler = (_req, _body, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_j", model: MODEL, stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 4 } }));
  };
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      upstreamSaw.push({ method: req.method, url: req.url, headers: req.headers, body });
      upstreamHandler(req, body, res);
    });
  });
});

afterEach(async () => {
  proxy?.closeAllConnections();
  upstream?.closeAllConnections();
  await Promise.all([new Promise((r) => (proxy ? proxy.close(r) : r(null))), new Promise((r) => upstream.close(r))]);
});

test("forwards method, path, query, body and non-hop headers unchanged", async () => {
  await start();
  const body = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] });
  const res = await fetch(`${base}/llm/c1/v1/messages?beta=true`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "sk-test-SECRET", "anthropic-version": "2023-06-01", "accept-encoding": "gzip" },
    body,
  });
  assert.equal(res.status, 200);
  assert.equal(upstreamSaw.length, 1);
  assert.equal(upstreamSaw[0].method, "POST");
  assert.equal(upstreamSaw[0].url, "/v1/messages?beta=true");
  assert.equal(upstreamSaw[0].body, body);
  assert.equal(upstreamSaw[0].headers["x-api-key"], "sk-test-SECRET");
  assert.equal(upstreamSaw[0].headers["anthropic-version"], "2023-06-01");
  assert.equal(upstreamSaw[0].headers["accept-encoding"], "identity");
});

test("streams an SSE response through and records usage and cost", async () => {
  upstreamHandler = async (_req, _body, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const part of SSE_PARTS) {
      res.write(part);
      await sleep(20);
    }
    res.end();
  };
  await start();
  const res = await fetch(`${base}/llm/c1/v1/messages`, { method: "POST", body: "{}" });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(await res.text(), SSE_PARTS.join(""));
  await waitFor(() => calls.length === 1, "onCall");
  const c = calls[0];
  const usage = {
    input_tokens: 10,
    output_tokens: 57,
    cache_read_input_tokens: 200,
    cache_creation_5m_input_tokens: 30,
    cache_creation_1h_input_tokens: 0,
    web_search_requests: 0,
  };
  assert.equal(c.status, 200);
  assert.equal(c.chatId, "c1");
  assert.equal(c.messageId, "msg_01");
  assert.equal(c.model, MODEL);
  assert.deepEqual(c.usage, usage);
  assert.ok(c.costUsd !== null && c.costUsd > 0);
  assert.equal(c.costUsd, costUsd(MODEL, usage));
  assert.ok(c.durationMs !== null && c.durationMs >= 0);
  assert.equal(c.seqInChat, 1);
  assert.equal(c.aborted, false);
  assert.equal(c.error, null);
  assert.equal(c.responseBody, SSE_PARTS.join(""));
  assert.equal(c.requestBody, "{}");
  assert.equal(c.path, "/v1/messages");
  assert.deepEqual(getCall("c1", c.callId), c);
  const log = logText();
  assert.match(log, /"kind":"llm_request"/);
  assert.match(log, /"kind":"llm_response"/);
});

test("second call in the same chat gets seqInChat 2; another chat starts at 1", async () => {
  await start();
  await (await fetch(`${base}/llm/c1/v1/messages`, { method: "POST", body: "{}" })).text();
  await (await fetch(`${base}/llm/c1/v1/messages`, { method: "POST", body: "{}" })).text();
  await (await fetch(`${base}/llm/c2/v1/messages`, { method: "POST", body: "{}" })).text();
  await waitFor(() => calls.length === 3, "three calls");
  assert.deepEqual(getCalls("c1").map((c) => c.seqInChat), [1, 2]);
  assert.deepEqual(getCalls("c2").map((c) => c.seqInChat), [1]);
});

test("upstream 429 is forwarded with its body and recorded with costUsd null", async () => {
  const errBody = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } });
  upstreamHandler = (_req, _body, res) => {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "7" });
    res.end(errBody);
  };
  await start();
  const res = await fetch(`${base}/llm/c1/v1/messages`, { method: "POST", body: "{}" });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "7");
  assert.equal(await res.text(), errBody);
  await waitFor(() => calls.length === 1, "onCall");
  assert.equal(calls[0].status, 429);
  assert.equal(calls[0].costUsd, null);
  assert.equal(calls[0].responseBody, errBody);
});

test("upstream unreachable gives 502 and a record with error set", async () => {
  await start("http://127.0.0.1:1");
  const res = await fetch(`${base}/llm/c1/v1/messages`, { method: "POST", body: "{}" });
  assert.equal(res.status, 502);
  const j = await res.json();
  assert.equal(j.type, "error");
  await waitFor(() => calls.length === 1, "onCall");
  assert.ok(calls[0].error);
  assert.equal(calls[0].status, 502);
  assert.equal(calls[0].costUsd, null);
});

test("client abort mid-stream aborts upstream and records aborted: true", async () => {
  let upstreamClosed = false;
  upstreamHandler = (_req, _body, res) => {
    res.on("close", () => (upstreamClosed = true));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(SSE_PARTS[0]); // then hold the stream open
  };
  await start();
  const ac = new AbortController();
  const res = await fetch(`${base}/llm/c1/v1/messages`, { method: "POST", body: "{}", signal: ac.signal });
  const reader = res.body!.getReader();
  await reader.read();
  ac.abort();
  await waitFor(() => calls.length === 1, "onCall after abort");
  await waitFor(() => upstreamClosed, "upstream to see the close");
  assert.equal(calls[0].aborted, true);
  assert.equal(calls[0].responseBody, SSE_PARTS[0]);
  assert.equal(calls[0].messageId, "msg_01");
  // The stream was cut: output tokens are unknown, so no exact cost exists.
  assert.equal(calls[0].costUsd, null);
});

test("an upstream reset mid-stream is recorded as an error with no cost", async () => {
  upstreamHandler = (_req, _body, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(SSE_PARTS[0]);
    setTimeout(() => res.destroy(), 30);
  };
  await start();
  const res = await fetch(`${base}/llm/c1/v1/messages`, { method: "POST", body: "{}" });
  await res.text().catch(() => "");
  await waitFor(() => calls.length === 1, "onCall");
  assert.equal(calls[0].status, 200);
  assert.ok(calls[0].error);
  assert.equal(calls[0].model, MODEL);
  assert.equal(calls[0].costUsd, null);
});

test("a 200 stream that ends without a stop reason has no cost", async () => {
  upstreamHandler = (_req, _body, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(SSE_PARTS[0] + 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n');
  };
  await start();
  await (await fetch(`${base}/llm/c1/v1/messages`, { method: "POST", body: "{}" })).text();
  await waitFor(() => calls.length === 1, "onCall");
  assert.equal(calls[0].costUsd, null);
  assert.equal(calls[0].model, MODEL);
});

test("bodies are not held in memory after a call; getCall reads them back from the log", async () => {
  await start();
  const body = JSON.stringify({ system: "the real prompt", messages: [] });
  await (await fetch(`${base}/llm/c1/v1/messages`, { method: "POST", body })).text();
  await waitFor(() => calls.length === 1, "onCall");
  const listed = getCalls("c1")[0];
  assert.equal(listed.requestBody, "");
  assert.equal(listed.responseBody, "");
  const full = getCall("c1", listed.callId)!;
  assert.equal(full.requestBody, body);
  assert.equal(JSON.parse(full.responseBody).id, "msg_j");
  assert.equal(full.costUsd, listed.costUsd);
  assert.equal(getCall("c1", "no-such-call"), undefined);
});

test("a slow client slows the upstream instead of filling the proxy's memory", async () => {
  const CHUNK = Buffer.alloc(1024 * 1024, 97);
  const TOTAL = 64;
  let handedOff = 0;
  upstreamHandler = (_req, _body, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    const pump = () => {
      while (handedOff < TOTAL) {
        handedOff++;
        if (!res.write(CHUNK)) return void res.once("drain", pump);
      }
      res.end();
    };
    pump();
  };
  await start();
  const clientRes = await new Promise<http.IncomingMessage>((resolve) => {
    http.request(`${base}/llm/c1/v1/files`, { method: "POST" }, resolve).end("{}");
  });
  clientRes.pause();
  await sleep(400);
  assert.ok(handedOff < TOTAL / 2, `upstream handed off ${handedOff} MB while the client was not reading`);
  let received = 0;
  clientRes.on("data", (c: Buffer) => (received += c.length));
  clientRes.resume();
  await new Promise((r) => clientRes.on("end", r));
  assert.equal(received, TOTAL * CHUNK.length);
});

test("no credential reaches the log or the calls API", async () => {
  await start();
  await (
    await fetch(`${base}/llm/c1/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "sk-test-SECRET", authorization: "Bearer tok-SECRET", cookie: "s=SECRET" },
      body: "{}",
    })
  ).text();
  await waitFor(() => calls.length === 1, "onCall");
  assert.equal(upstreamSaw[0].headers.authorization, "Bearer tok-SECRET");
  assert.ok(logText().length > 0);
  assert.ok(!logText().includes("SECRET"));
  assert.ok(!JSON.stringify(getCalls("c1")).includes("SECRET"));
  assert.ok(!JSON.stringify(calls).includes("SECRET"));
});

test("count_tokens response is recorded with usage null and costUsd null", async () => {
  upstreamHandler = (_req, _body, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ input_tokens: 12 }));
  };
  await start();
  await (await fetch(`${base}/llm/c1/v1/messages/count_tokens`, { method: "POST", body: "{}" })).text();
  await waitFor(() => calls.length === 1, "onCall");
  assert.equal(calls[0].usage, null);
  assert.equal(calls[0].costUsd, null);
  assert.equal(calls[0].path, "/v1/messages/count_tokens");
});

test("a throwing onCall listener does not break the response", async () => {
  const upstreamPort = await listen(upstream);
  const app = express();
  app.use("/llm/:chatId", createLlmProxy({ upstream: `http://127.0.0.1:${upstreamPort}`, onCall: () => { throw new Error("listener bug"); } }));
  proxy = http.createServer(app);
  base = `http://127.0.0.1:${await listen(proxy)}`;
  const res = await fetch(`${base}/llm/c1/v1/messages`, { method: "POST", body: "{}" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, "msg_j");
});
