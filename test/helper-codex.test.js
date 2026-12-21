// The helper (src-tauri/src/sheepy_agent.py) against a stand-in for Codex's
// app-server: a fork asks for thread/fork, through a turn when it's from a
// point in the conversation, and names the new thread.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync, readFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { PATIENCE_ENV, PATIENT } from "./patience.js";
import { scratch } from "./scratch.js";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;

// Keeps every request it's sent; answers initialize and the thread requests.
// After each answer it asks the helper something it refuses (a DRAINED
// request): the helper reads Codex's lines in order, so once the refusal for
// its latest answer comes back, the helper has acted on every answer, and
// has sent anything those made it ask. It then writes the methods it has
// answered to <program>.drained. The refusals aren't kept with the requests.
const DRAINED = "drained";
const FAKE = `#!/usr/bin/env python3
import json, os, sys
seen = open(sys.argv[0] + ".requests", "a")
answered = []
def drained_id():
    return "${DRAINED}-%d" % len(answered)
for line in sys.stdin:
    m = json.loads(line)
    if "method" not in m:
        if m.get("id") == drained_id():
            open(sys.argv[0] + ".${DRAINED}.part", "w").write(json.dumps(answered))
            os.replace(sys.argv[0] + ".${DRAINED}.part", sys.argv[0] + ".${DRAINED}")
        continue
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
    answered.append(m["method"])
    print(json.dumps({"jsonrpc": "2.0", "id": drained_id(), "method": "${DRAINED}"}), flush=True)
`;
const THREAD = ["thread/fork", "thread/resume", "thread/start"];

/** Once the stand-in's answers, after the helper has acted on them all, are `done`, looking every 20 ms for up to PATIENT (test/patience.js). */
async function drained(program, done) {
  const end = Date.now() + PATIENT;
  for (;;) {
    let answered = null;
    try { answered = JSON.parse(readFileSync(`${program}.${DRAINED}`, "utf8")); } catch { /* not yet */ }
    if (answered && done(answered)) return;
    if (Date.now() > end) throw new Error(`timed out waiting for the helper to act on the stand-in's answers (it has answered ${JSON.stringify(answered)})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function run(extra) {
  const dir = scratch("sheepy-codex-");
  const program = join(dir, "codex");
  writeFileSync(program, FAKE);
  chmodSync(program, 0o755);
  const p = spawn("python3", [HELPER, join(dir, "agent"), "codex", dir, program, ...extra], { stdio: "ignore", env: { ...process.env, SHEEPY_SHELL_ENV: "0", ...PATIENCE_ENV } });
  const exited = new Promise((r) => p.on("exit", r));
  try {
    // The thread answered, and the helper done with it (it names it, and asks for MCP servers).
    await drained(program, (answered) => answered.some((m) => THREAD.includes(m)));
  } finally {
    p.kill();
    await exited;
  }
  const requests = readFileSync(program + ".requests", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { requests, state: JSON.parse(readFileSync(join(dir, "agent", "state"), "utf8")) };
}
const params = (requests, method) => requests.find((r) => r.method === method)?.params ?? null;

test("a Codex fork from a turn: thread/fork through it, the new thread named as the fork", async () => {
  const { requests, state } = await run(["--resume", "old-thread", "--fork", "1", "--fork-at", "T1", "--name", "Brie Otter (fork)"]);
  const fork = params(requests, "thread/fork");
  assert.equal(fork.threadId, "old-thread");
  assert.equal(fork.lastTurnId, "T1", "through that turn");
  assert.equal(params(requests, "thread/resume"), null, "not a resume");
  assert.deepEqual(params(requests, "thread/name/set"), { threadId: "new-thread", name: "Brie Otter (fork)" });
  assert.deepEqual([state.title, state.named], ["Brie Otter (fork)", true], "the name Sheepy was given, the person's");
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
