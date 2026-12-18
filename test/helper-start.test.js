// The helper (src-tauri/src/sheepy_agent.py) when its agent won't get going:
// it says so in its state at once, with why, and ends, so Sheepy starts the
// session in a terminal straight away instead of waiting 20 s (issue #43).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATIENCE_ENV, until } from "./patience.js";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;

// A Codex that answers initialize, then refuses the thread (or quits).
const CODEX = (thread) => `#!/usr/bin/env python3
import json, sys
open(sys.argv[0] + ".first", "w").close()
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m:
        continue
    if m.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {}}), flush=True)
    elif m.get("method", "").startswith("thread/"):
        ${thread}
        open(sys.argv[0] + ".last", "w").close()
`;

// "At once": the helper starts its agent, and says "exited" once the agent
// has quit, within 3 s of what it waits on, measured where the helper's own
// part begins: from the helper's start (its folder made) to the agent's
// first word, and from the agent's last word (written just before it quits
// or refuses) to the helper's "exited". How long Python or the agent take
// to start doesn't count, so a busy computer doesn't fail it, and a helper
// that waits seconds of its own (a limit, a retry) does. Sheepy gives a
// start 20 s before it falls back on a terminal (agentd.rs).
const AT_ONCE = 3000;
const FIRST = ': > "$0.first"';
const LAST = ': > "$0.last"';

// Runs the helper until its state says exited and the helper has ended (or
// PATIENT): the state, how long from the helper's start to its agent's
// first word and from the agent's last word to "exited", and whether the
// helper itself ended.
async function start(agent, script, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-start-"));
  const program = join(dir, agent);
  writeFileSync(program, script);
  chmodSync(program, 0o755);
  const p = spawn("python3", [HELPER, join(dir, "agent"), agent, dir, program, ...extra], { stdio: "ignore", env: { ...process.env, SHEEPY_SHELL_ENV: "0", ...PATIENCE_ENV } });
  let ended = false;
  p.on("exit", () => { ended = true; });
  const file = join(dir, "agent", "state");
  const read = () => {
    try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
  };
  let state = null;
  try {
    state = await until("its state to say exited", () => { const s = read(); return s?.state === "exited" && s; });
    await until("the helper's end", () => ended);
  } catch {
    state = read();
  } finally {
    if (!ended) p.kill();
  }
  const at = (file) => (existsSync(file) ? statSync(file).mtimeMs : null);
  const [helperStart, first, last] = [at(join(dir, "agent", "inbox")), at(program + ".first"), at(program + ".last")];
  const spawned = helperStart !== null && first !== null ? first - helperStart : null;
  const after = state?.state_at && last !== null ? state.state_at - last : null;
  return { state, spawned, after, ended };
}
const atOnce = ({ spawned, after }) => {
  assert.ok(spawned !== null && spawned < AT_ONCE, `its agent started ${spawned} ms after the helper did`);
  assert.ok(after !== null && after < AT_ONCE, `exited ${after} ms after its agent's last word`);
};

test("Codex refusing to resume the thread: exited at once, with its reason", async () => {
  const run = await start("codex", CODEX(`print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "error": {"message": "no rollout found for thread old-thread"}}), flush=True)`), ["--resume", "old-thread"]);
  const { state, ended } = run;
  assert.equal(state?.state, "exited");
  assert.equal(state.error, "no rollout found for thread old-thread");
  atOnce(run);
  assert.ok(ended, "the helper ends too, not left waiting for a message");
});

test("Codex quitting as it starts: exited at once, its last words the reason", async () => {
  const run = await start("codex", `#!/bin/sh\n${FIRST}\necho "codex: unknown subcommand app-server" >&2\n${LAST}\nexit 2\n`);
  const { state, ended } = run;
  assert.equal(state?.state, "exited");
  assert.equal(state.error, "codex: unknown subcommand app-server");
  atOnce(run);
  assert.ok(ended);
});

test("Codex gone before the helper's first request: still its own words, not a broken pipe", async () => {
  // Quits at once, before anything's sent to it, a few times over: the race CI hit.
  for (let i = 0; i < 5; i++) {
    const { state, ended } = await start("codex", `#!/bin/sh\nexec 0<&-\necho "codex: bad config at ~/.codex/config.toml" >&2\nexit 1\n`);
    assert.equal(state?.state, "exited");
    assert.equal(state.error, "codex: bad config at ~/.codex/config.toml", `try ${i + 1}`);
    assert.ok(ended);
  }
});

test("Claude Code quitting as it starts with a word on stderr: that's the reason", async () => {
  for (let i = 0; i < 3; i++) {
    const { state } = await start("claude", `#!/bin/sh\necho "error: unknown option --input-format" >&2\nexit 1\n`);
    assert.equal(state?.error, "error: unknown option --input-format", `try ${i + 1}`);
  }
});

test("Claude Code quitting as it starts, silently: exited at once, with its exit code", async () => {
  const run = await start("claude", `#!/bin/sh\n${FIRST}\n${LAST}\nexit 3\n`, ["--resume", "0412402d-2239-43de-b2a4-2e360538da88"]);
  const { state, ended } = run;
  assert.equal(state?.state, "exited");
  assert.match(state.error, /exit code 3/);
  atOnce(run);
  assert.ok(ended);
});

test("a program that isn't there: exited, saying so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-start-"));
  const p = spawn("python3", [HELPER, join(dir, "agent"), "codex", dir, join(dir, "no-such-codex")], { stdio: "ignore", env: { ...process.env, SHEEPY_SHELL_ENV: "0" } });
  await new Promise((r) => p.on("exit", r));
  const state = JSON.parse(readFileSync(join(dir, "agent", "state"), "utf8"));
  assert.equal(state.state, "exited");
  assert.match(state.error, /isn't installed there/);
});

test("a Codex that got going and quit later isn't called a failed start", async () => {
  const { state } = await start("codex", CODEX(`print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"thread": {"id": "t1", "path": "/tmp/r.jsonl"}, "model": "gpt"}}), flush=True)
        sys.exit(0)`));
  assert.equal(state?.state, "exited");
  assert.equal(state.error, undefined);
  assert.equal(state.session, "t1");
});

// Its input closed at once: the helper's first message can find it gone
// (a broken pipe), and its last words are still the reason.
for (const agent of ["claude", "codex"]) {
  test(`${agent === "claude" ? "Claude Code" : "Codex"} gone before its first message: its last words, not a broken pipe`, async () => {
    const run = await start(agent, `#!/bin/sh\n${FIRST}\nexec 0<&-\necho "${agent}: not signed in" >&2\n${LAST}\nexit 2\n`);
    const { state, ended } = run;
    assert.equal(state?.state, "exited");
    assert.equal(state.error, `${agent}: not signed in`);
    atOnce(run);
    assert.ok(ended);
  });
}

// The race itself, every time: an agent that's gone (its input closed) by
// the helper's first request, its words still on its stderr. The helper is
// run with Popen replaced by such a process.
const GONE = `
import importlib.util, io, json, os, sys
spec = importlib.util.spec_from_file_location("agent", sys.argv[1])
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)

class Gone(io.StringIO):
    def write(self, _):
        raise BrokenPipeError(32, "Broken pipe")
    def flush(self):
        raise BrokenPipeError(32, "Broken pipe")

class Quit:
    def __init__(self, *a, **k):
        self.stdin = Gone()
        self.stdout = io.StringIO("")
        self.stderr = io.StringIO(sys.argv[4] + "\\n")
    def poll(self): return 1
    def wait(self, timeout=None): return 1
    def terminate(self): pass
    def kill(self): pass

agent.subprocess.Popen = Quit
h = agent.Helper(sys.argv[2], sys.argv[3])
run = agent.run_codex if sys.argv[3] == "codex" else agent.run_claude
run(h, sys.argv[2], sys.argv[3], "0412402d-2239-43de-b2a4-2e360538da88", None, None)
print(json.dumps(h.state))
`;
for (const [agent, said] of [["codex", "codex: not signed in; run codex login"], ["claude", "error: unknown option --input-format"]]) {
  test(`${agent === "codex" ? "Codex" : "Claude Code"} already gone at the first request: its own words, every time`, () => {
    const dir = mkdtempSync(join(tmpdir(), "sheepy-race-"));
    const out = execFileSync("python3", ["-c", GONE, HELPER, join(dir, "agent"), agent, said], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const state = JSON.parse(out.trim().split("\n").pop());
    assert.equal(state.state, "exited");
    assert.equal(state.error, said);
  });
}
