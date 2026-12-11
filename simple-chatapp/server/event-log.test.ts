import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { logEvent, redactHeaders, setLogDir } from "./event-log.js";

function tmpLogDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evlog-"));
  setLogDir(dir);
  return dir;
}

function readLines(dir: string, file: string): any[] {
  const day = new Date().toISOString().slice(0, 10);
  return fs
    .readFileSync(path.join(dir, day, file), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

test("writes one JSON line per event with ts, seq, chatId, kind, data", () => {
  const dir = tmpLogDir();
  logEvent("c1", "sdk", { a: 1 });
  logEvent("c1", "ws_out", { b: 2 });
  const lines = readLines(dir, "c1.jsonl");
  assert.equal(lines.length, 2);
  assert.equal(lines[1].seq, lines[0].seq + 1);
  assert.match(lines[0].ts, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.equal(lines[0].chatId, "c1");
  assert.equal(lines[0].kind, "sdk");
  assert.deepEqual(lines[0].data, { a: 1 });
  assert.equal(lines[1].kind, "ws_out");
});

test("events without a chat go to _server.jsonl", () => {
  const dir = tmpLogDir();
  logEvent(null, "http", { path: "/api/chats" });
  const lines = readLines(dir, "_server.jsonl");
  assert.equal(lines.length, 1);
  assert.equal(lines[0].chatId, null);
});

test("redactHeaders replaces credential headers case-insensitively", () => {
  const input = {
    Authorization: "Bearer sk-secret",
    "X-Api-Key": "sk-secret",
    cookie: "a=b",
    "Proxy-Authorization": "Basic zzz",
    "content-type": "application/json",
  };
  const out = redactHeaders(input);
  assert.equal(out.Authorization, "[redacted]");
  assert.equal(out["X-Api-Key"], "[redacted]");
  assert.equal(out.cookie, "[redacted]");
  assert.equal(out["Proxy-Authorization"], "[redacted]");
  assert.equal(out["content-type"], "application/json");
  assert.equal(input.Authorization, "Bearer sk-secret");
});

test("a chatId with path characters cannot escape the log dir", () => {
  const dir = tmpLogDir();
  logEvent("../../x", "sdk", {});
  const day = new Date().toISOString().slice(0, 10);
  const files = fs.readdirSync(path.join(dir, day));
  assert.equal(files.length, 1);
  assert.ok(!fs.existsSync(path.join(dir, "..", "x.jsonl")));
  assert.ok(!fs.existsSync(path.join(dir, "..", "..", "x.jsonl")));
});

test("logEvent does not throw when the directory is unwritable", () => {
  setLogDir("/dev/null/nope");
  const ev = logEvent("c1", "sdk", { a: 1 });
  assert.equal(ev.kind, "sdk");
});
