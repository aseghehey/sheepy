// The helper (src-tauri/src/sheepy_agent.py) against a stand-in for Codex's
// app-server: a fork asks for thread/fork, through a turn when it's from a
// point in the conversation, and names the new thread.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATIENCE_ENV, jsonLines, until } from "./patience.js";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;

// Keeps every request it's sent; answers initialize and the thread requests.
const FAKE = `#!/usr/bin/env python3
import json, sys
seen = open(sys.argv[0] + ".requests", "a")
for line in sys.stdin:
    m = json.loads(line)
    seen.write(line if line.endswith("\\n") else line + "\\n")
    seen.flush()
    if "id" not in m:
        continue
    if m.get("method") == "initialize":
        result = {}
    elif m.get("method") in ("thread/fork", "thread/resume", "thread/start"):
        result = {"thread": {"id": "new-thread", "path": "/tmp/rollout.jsonl", "name": "Old name"}, "model": "gpt", "cwd": "/srv"}
    else:
        result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": result}), flush=True)
`;

async function run(extra) {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-codex-"));
  const program = join(dir, "codex");
  writeFileSync(program, FAKE);
  chmodSync(program, 0o755);
  const p = spawn("python3", [HELPER, join(dir, "agent"), "codex", dir, program, ...extra], { stdio: "ignore", env: { ...process.env, SHEEPY_SHELL_ENV: "0", ...PATIENCE_ENV } });
  const exited = new Promise((r) => p.on("exit", r));
  const file = program + ".requests";
  const requests = () => (existsSync(file) ? jsonLines(readFileSync(file, "utf8")) : []);
  try {
    // The last it asks for as it starts, after the thread (and its name).
    await until("the helper to ask for Codex's MCP servers", () => requests().some((r) => r.method === "mcpServerStatus/list"));
  } finally {
    p.kill();
    await exited;
  }
  return { requests: requests(), state: JSON.parse(readFileSync(join(dir, "agent", "state"), "utf8")) };
}
const params = (requests, method) => requests.find((r) => r.method === method)?.params ?? null;

test("a Codex fork from a turn: thread/fork through it, the new thread named as the fork", async () => {
  const { requests, state } = await run(["--resume", "old-thread", "--fork", "1", "--fork-at", "T1", "--name", "Brie Otter (fork)"]);
  const fork = params(requests, "thread/fork");
  assert.equal(fork.threadId, "old-thread");
  assert.equal(fork.lastTurnId, "T1", "through that turn");
  assert.equal(params(requests, "thread/resume"), null, "not a resume");
  assert.deepEqual(params(requests, "thread/name/set"), { threadId: "new-thread", name: "Brie Otter (fork)" });
  assert.equal(state.fork, "old-thread");
  assert.equal(state.fork_at, "T1");
  assert.equal(state.state, "idle");
  assert.ok(Number.isInteger(state.ready_ms) && state.ready_ms > 0, "how long Codex took to take messages");
});

test("a Codex fork of all of it has no turn; a resume isn't a fork", async () => {
  const all = await run(["--resume", "old-thread", "--fork", "1", "--name", "Brie Otter (fork)"]);
  assert.ok(params(all.requests, "thread/fork"));
  assert.equal("lastTurnId" in params(all.requests, "thread/fork"), false);
  const resumed = await run(["--resume", "old-thread", "--fork-at", "T1"]);
  assert.equal(params(resumed.requests, "thread/fork"), null);
  assert.equal(params(resumed.requests, "thread/resume").threadId, "old-thread");
  assert.equal(resumed.state.fork, null);
});
