# Pitfalls

## 2026-12-11 — A test started the real agent and made real model calls

❌ Ran a new test file against the old `Session`, whose constructor built a real `AgentSession`.
The test passed a stand-in agent as a third argument that the old constructor silently ignored,
so 7 Claude Code subprocesses started and 3 real prompts were sent (about $0.59 at list price)
before the run was killed.
Why it is wrong: constructing `AgentSession` calls the SDK's `query()`, which spawns Claude Code
and makes model calls at once, before any user message. A "failing test first" run executes
against the old code, so the old code's side effects are what run.

✅ Before the first run of a test that touches code with a paid or external side effect, check
what the *current* code does when constructed, and put the guard in first. `AgentSession` now
throws when `NODE_TEST_CONTEXT` is set, and `Session` takes an injected agent. Bound every test
run with a timeout (`gtimeout 60 npm test`).

## 2026-12-11 — Opening a chat costs money

❌ Assuming no model call happens until a message is sent.
Why it is wrong: the server builds a `Session` on WebSocket `subscribe`; the subprocess makes
start-up calls (one on the main model, one on the small model) immediately.

✅ Treat any step that opens a chat in the browser as a paid run that needs the Owner's go.

## 2026-12-11 — `package-lock.json` pointed at a private registry

❌ Running `npm install` with the lockfile as committed upstream: every `resolved` URL pointed at
`artifactory.infra.ant.dev`, unreachable from outside, so the install failed with ECONNRESET.

✅ Rewrite the `resolved` URLs to `https://registry.npmjs.org/` (integrity hashes unchanged). Two
entries also had a non-standard path (`/<name>/<version>/…` instead of `/<name>/-/…`).
