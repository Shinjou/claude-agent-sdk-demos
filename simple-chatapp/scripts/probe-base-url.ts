// Zero-cost probe: does the Claude Code subprocess send its model calls to
// ANTHROPIC_BASE_URL (including a path prefix)? The fake endpoint answers 401
// to everything and never forwards, so nothing is billed.
import http from "http";
import { query } from "@anthropic-ai/claude-agent-sdk";

const seen: unknown[] = [];

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    let topLevelBodyKeys: string[] = [];
    try {
      topLevelBodyKeys = Object.keys(JSON.parse(body.toString("utf8")));
    } catch {}
    seen.push({
      method: req.method,
      url: req.url,
      headerNames: Object.keys(req.headers).sort(),
      bodyBytes: body.length,
      topLevelBodyKeys,
    });
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "probe" } }));
  });
});

server.listen(0, "127.0.0.1", async () => {
  const port = (server.address() as any).port;
  const sdkMessages: unknown[] = [];
  // The subprocess may retry the 401 for a long time; report after 25 s regardless.
  setTimeout(() => {
    console.log(JSON.stringify({ timedOut: true, requests: seen, sdkMessages }, null, 2));
    process.exit(0);
  }, 25000);
  try {
    for await (const m of query({
      prompt: "hi",
      options: {
        model: "opus",
        maxTurns: 1,
        env: { ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/llm/probe-chat` },
      },
    })) {
      const mm = m as any;
      sdkMessages.push({ type: mm.type, subtype: mm.subtype, apiKeySource: mm.apiKeySource, error: mm.error, is_error: mm.is_error, total_cost_usd: mm.total_cost_usd });
    }
  } catch (e) {
    sdkMessages.push({ thrown: (e as Error).message });
  }
  console.log(JSON.stringify({ requests: seen, sdkMessages }, null, 2));
  server.close();
  process.exit(0);
});
