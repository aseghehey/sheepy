// The helper (src-tauri/src/sheepy_agent.py) against a stand-in for Codex's
// app-server: a fork asks for thread/fork, through a turn when it's from a
// point in the conversation, and names the new thread.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync, readFileSync, chmodSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { PATIENCE_ENV, PATIENT } from "./patience.js";
import { scratch } from "./scratch.js";
import { HELPER } from "./python.js";


// Keeps every request it's sent; answers initialize and the thread requests.
// After each answer it asks the helper something it doesn't know (a DRAINED
// request), which the helper shows as a card and the test declines (drained):
// the helper reads Codex's lines in order, so once the refusal for its latest
// answer comes back, the helper has acted on every answer, and has sent
// anything those made it ask. It then writes the methods it has answered to
// <program>.drained. The refusals aren't kept with the requests.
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
        # As Codex: the thread's model is the one asked for, else its own
        # (its config's for a new thread, its last turn's for a resumed one).
        # A new thread has no name yet; one resumed or forked has its own.
        given = None if os.environ.get("CODEX_IGNORES_MODEL") else (m.get("params") or {}).get("model")
        name = None if m["method"] == "thread/start" else "Old name"
        result = {"thread": {"id": "new-thread", "path": "/tmp/rollout.jsonl", "name": name}, "model": given or "codex-own",
                  "reasoningEffort": "high", "cwd": "/srv"}
    else:
        result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": result}), flush=True)
    answered.append(m["method"])
    print(json.dumps({"jsonrpc": "2.0", "id": drained_id(), "method": "${DRAINED}"}), flush=True)
`;
const THREAD = ["thread/fork", "thread/resume", "thread/start"];

/** The DRAINED requests the helper shows that the test hasn't declined yet, declined. */
function decline(folder, declined) {
  let events = [];
  try { events = readFileSync(join(folder, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { /* not yet */ }
  for (const e of events) {
    if (e.t !== "ask" || e.kind !== DRAINED || declined.has(e.id)) continue;
    declined.add(e.id);
    mkdirSync(join(folder, "inbox"), { recursive: true });
    const file = join(folder, "inbox", `${e.id}.json`);
    writeFileSync(file + ".part", JSON.stringify({ c: "answer", id: e.id, behavior: "deny" }));
    renameSync(file + ".part", file);
  }
}

/** Once the stand-in's answers, after the helper has acted on them all, are `done`, looking every 20 ms for up to PATIENT (test/patience.js). */
async function drained(program, folder, done) {
  const end = Date.now() + PATIENT;
  const declined = new Set();
  for (;;) {
    decline(folder, declined);
    let answered = null;
    try { answered = JSON.parse(readFileSync(`${program}.${DRAINED}`, "utf8")); } catch { /* not yet */ }
    if (answered && done(answered)) return;
    if (Date.now() > end) throw new Error(`timed out waiting for the helper to act on the stand-in's answers (it has answered ${JSON.stringify(answered)})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function run(extra, env = {}) {
  const dir = scratch("sheepy-codex-");
  const program = join(dir, "codex");
  writeFileSync(program, FAKE);
  chmodSync(program, 0o755);
  const p = spawn("python3", [HELPER, join(dir, "agent"), "codex", dir, program, ...extra], { stdio: "ignore", env: { ...process.env, SHEEPY_SHELL_ENV: "0", ...PATIENCE_ENV, ...env } });
  const exited = new Promise((r) => p.on("exit", r));
  try {
    // The thread answered, and the helper done with it (it names it, and asks for MCP servers).
    await drained(program, join(dir, "agent"), (answered) => answered.some((m) => THREAD.includes(m)));
  } finally {
    p.kill();
    await exited;
  }
  const requests = readFileSync(program + ".requests", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const events = readFileSync(join(dir, "agent", "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { requests, events, state: JSON.parse(readFileSync(join(dir, "agent", "state"), "utf8")) };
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

test("a Codex chat says the model its turns run on: the one chosen, given to the thread too", async () => {
  // Resumed with a model and effort chosen (a restart carries them): Codex
  // is told the model as the thread resumes, and the state says it, not
  // the model Codex would have taken by itself.
  const resumed = await run(["--resume", "old-thread", "--model", "chosen-model", "--effort", "medium"]);
  assert.equal(params(resumed.requests, "thread/resume").model, "chosen-model");
  assert.deepEqual([resumed.state.model, resumed.state.effort], ["chosen-model", "medium"]);
  const ready = resumed.events.find((e) => e.t === "ready");
  assert.deepEqual([ready.model, ready.effort], ["chosen-model", "medium"], "its ready event says the same");
  // A new chat and a fork with a model chosen: the same.
  const fresh = await run(["--model", "chosen-model"]);
  assert.equal(params(fresh.requests, "thread/start").model, "chosen-model");
  assert.equal(fresh.state.model, "chosen-model");
  const fork = await run(["--resume", "old-thread", "--fork", "1", "--name", "Brie Otter (fork)", "--model", "chosen-model"]);
  assert.equal(params(fork.requests, "thread/fork").model, "chosen-model");
  assert.equal(fork.state.model, "chosen-model");
  // A Codex that answers with its own model all the same (one that takes
  // no model as a thread resumes): the turns still run on the chosen one
  // (each turn/start names it), so that's what the state says.
  const deaf = await run(["--resume", "old-thread", "--model", "chosen-model"], { CODEX_IGNORES_MODEL: "1" });
  assert.equal(deaf.state.model, "chosen-model");
  // None chosen: Codex isn't told one, and its own is what runs.
  const own = await run(["--resume", "old-thread"]);
  assert.equal("model" in params(own.requests, "thread/resume"), false);
  assert.deepEqual([own.state.model, own.state.effort], ["codex-own", "high"]);
});

test("a resumed Codex thread keeps its name as the person's; a new one is named only when given one", async () => {
  // The name it was given as it began (Sheepy's, or the person's since),
  // as a restart finds it: still the person's, so the Mac shows it.
  const resumed = await run(["--resume", "old-thread"]);
  assert.deepEqual([resumed.state.title, resumed.state.named], ["Old name", true]);
  assert.equal(params(resumed.requests, "thread/name/set"), null, "not named again");
  // A new chat without a name has none yet.
  const fresh = await run([]);
  assert.deepEqual([fresh.state.title, fresh.state.named], [null, false]);
});
