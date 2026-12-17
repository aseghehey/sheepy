// The helper itself (src-tauri/src/sheepy_agent.py), run against a stand-in
// for Claude Code: a new session's name goes to Claude Code as --name and is
// the session's title from the start; a resumed one keeps its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, mkdirSync, appendFileSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;

// Writes its arguments to a file, answers initialize, then waits for input.
const FAKE = `#!/usr/bin/env python3
import json, sys
import os
open(sys.argv[0] + ".args", "w").write(json.dumps(sys.argv[1:]))
open(sys.argv[0] + ".env", "w").write(json.dumps({k: os.environ.get(k) for k in ("FROM_SHELL", "PATH", "SHLVL")}))
for line in sys.stdin:
    m = json.loads(line)
    if m.get("type") == "control_request":
        sub = m["request"].get("subtype")
        if sub == "mcp_status":
            body = {"mcpServers": [{"name": "github", "status": "connected", "scope": "user", "tools": [{"name": "a"}, {"name": "b"}],
                                    "config": {"headers": {"Authorization": "Bearer secret"}}},
                                   {"name": "files", "status": "pending", "scope": "project", "tools": []}]}
        elif sub == "mcp_reconnect":
            open(sys.argv[0] + ".reconnected", "w").write(m["request"].get("serverName", ""))
            body = None
        else:
            body = {"commands": []}
        print(json.dumps({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": body}}), flush=True)
`;

async function run(extra, env = undefined, inbox = []) {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-helper-"));
  const program = join(dir, "claude");
  writeFileSync(program, FAKE);
  chmodSync(program, 0o755);
  const folder = join(dir, "agent");
  const p = spawn("python3", [HELPER, folder, "claude", dir, program, ...extra], { stdio: "ignore", env: { ...process.env, SHEEPY_SHELL_ENV: "0", ...env } });
  const deadline = Date.now() + 5000;
  while (!existsSync(program + ".args") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  for (const [i, cmd] of inbox.entries()) {
    writeFileSync(join(folder, "inbox", `${String(i).padStart(3, "0")}.json`), JSON.stringify(cmd));
    await new Promise((r) => setTimeout(r, 900));
  }
  p.kill();
  const state = JSON.parse(readFileSync(join(folder, "state"), "utf8"));
  const events = readFileSync(join(folder, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const reconnected = existsSync(program + ".reconnected") ? readFileSync(program + ".reconnected", "utf8") : null;
  const agentEnv = JSON.parse(readFileSync(program + ".env", "utf8"));
  return { args: JSON.parse(readFileSync(program + ".args", "utf8")), state, events, reconnected, agentEnv };
}

test("a new session's name: given to Claude Code, and its title from the start", async () => {
  const { args, state } = await run(["--name", "Brie Otter"]);
  const at = args.indexOf("--name");
  assert.ok(at > 0, "--name passed");
  assert.equal(args[at + 1], "Brie Otter");
  assert.equal(state.title, "Brie Otter");
});

test("a resumed session keeps the name in its log: no --name", async () => {
  const { args } = await run(["--resume", "0412402d-2239-43de-b2a4-2e360538da88", "--name", "Brie Otter"]);
  assert.ok(!args.includes("--name"));
  assert.ok(args.includes("--resume"));
});

test("ready: the helper says how long its agent took to take messages", async () => {
  const { state } = await run([]);
  assert.equal(state.state, "idle");
  assert.ok(Number.isInteger(state.ready_ms) && state.ready_ms > 0 && state.ready_ms < 5000, `ready_ms ${state.ready_ms}`);
});

test("no name: none given", async () => {
  const { args, state } = await run([]);
  assert.ok(!args.includes("--name"));
  assert.equal(state.title, null);
});

test("a fork: the conversation resumed as a new session, with Sheepy's name, and no session of its own yet", async () => {
  const id = "0412402d-2239-43de-b2a4-2e360538da88";
  const { args, state } = await run(["--resume", id, "--fork", "1", "--name", "Brie Otter (fork)"]);
  assert.deepEqual(args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 3), ["--resume", id, "--fork-session"]);
  assert.equal(args[args.indexOf("--name") + 1], "Brie Otter (fork)", "its own name, so it isn't its parent's");
  assert.equal(state.title, "Brie Otter (fork)");
  assert.equal(state.fork, id);
  assert.equal(state.session, null, "not the one it came from: Claude Code gives it an id with the first message");
});

test("a plain resume isn't a fork", async () => {
  const { args, state } = await run(["--resume", "0412402d-2239-43de-b2a4-2e360538da88"]);
  assert.ok(!args.includes("--fork-session"));
  assert.equal(state.fork, null);
  assert.equal(state.session, "0412402d-2239-43de-b2a4-2e360538da88");
});

test("a fork shows the conversation as it was when forked, not the original going on", async () => {
  const home = mkdtempSync(join(tmpdir(), "sheepy-home-"));
  const id = "0412402d-2239-43de-b2a4-2e360538da88";
  const project = join(home, ".claude", "projects", "-srv-api");
  mkdirSync(join(project, id, "subagents"), { recursive: true });
  const original = join(project, `${id}.jsonl`);
  writeFileSync(original, '{"type":"user","n":1}\n{"type":"assistant","n":2}\n{"type":"assi');
  const { state } = await run(["--resume", id, "--fork", "1"], { HOME: home });
  assert.notEqual(state.log, original, "a copy, not the original's log");
  assert.ok(state.log.endsWith(`${id}.jsonl`), "named as the conversation it holds");
  assert.equal(readFileSync(state.log, "utf8"), '{"type":"user","n":1}\n{"type":"assistant","n":2}\n', "whole lines only");
  appendFileSync(original, 'stant","n":3}\n{"type":"user","n":4}\n');
  assert.equal(readFileSync(state.log, "utf8").split("\n").length, 3, "the original going on doesn't reach it");
  assert.equal(readlinkSync(state.log.replace(/\.jsonl$/, "")), join(project, id), "its sub-agents beside it");
});

test("a plain resume shows the conversation's own log", async () => {
  const home = mkdtempSync(join(tmpdir(), "sheepy-home-"));
  const id = "0412402d-2239-43de-b2a4-2e360538da88";
  const project = join(home, ".claude", "projects", "-srv-api");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${id}.jsonl`), '{"type":"user"}\n');
  const { state } = await run(["--resume", id], { HOME: home });
  assert.equal(state.log, join(project, `${id}.jsonl`));
});

test("a fork from a point: Claude Code resumes through that reply, and the fork shows the conversation up to it", async () => {
  const home = mkdtempSync(join(tmpdir(), "sheepy-home-"));
  const id = "0412402d-2239-43de-b2a4-2e360538da88";
  const project = join(home, ".claude", "projects", "-srv-api");
  mkdirSync(project, { recursive: true });
  const lines = [
    { type: "user", uuid: "u1", message: { content: "Find it" } },
    { type: "assistant", uuid: "a1", message: { content: [{ type: "text", text: "Found" }] } },
    { type: "system", uuid: "x1", subtype: "turn_duration" },
    { type: "user", uuid: "u2", message: { content: "Fix it" } },
    { type: "assistant", uuid: "a2", message: { content: [{ type: "text", text: "Fixed" }] } },
  ].map((r) => JSON.stringify(r) + "\n");
  writeFileSync(join(project, `${id}.jsonl`), lines.join(""));
  const { args, state } = await run(["--resume", id, "--fork", "1", "--fork-at", "a1", "--name", "Brie Otter (fork)"], { HOME: home });
  const at = args.indexOf("--resume-session-at");
  assert.ok(args.includes("--fork-session"));
  assert.equal(args[at + 1], "a1", "through that reply");
  assert.equal(state.fork, id);
  assert.equal(state.fork_at, "a1");
  assert.equal(readFileSync(state.log, "utf8"), lines.slice(0, 2).join("") + JSON.stringify({ type: "custom-title", customTitle: "Brie Otter (fork)" }) + "\n",
    "the conversation through it, nothing after, and the fork's own name");
  assert.equal(args[args.indexOf("--name") + 1], "Brie Otter (fork)", "its name in its own log");
});

test("a fork from a point that isn't in the log shows all of it; a point without a fork is no fork", async () => {
  const home = mkdtempSync(join(tmpdir(), "sheepy-home-"));
  const id = "0412402d-2239-43de-b2a4-2e360538da88";
  const project = join(home, ".claude", "projects", "-srv-api");
  mkdirSync(project, { recursive: true });
  const all = '{"type":"user","uuid":"u1"}\n{"type":"assistant","uuid":"a1"}\n';
  writeFileSync(join(project, `${id}.jsonl`), all);
  const { state } = await run(["--resume", id, "--fork", "1", "--fork-at", "gone", "--name", "Brie Otter (fork)"], { HOME: home });
  assert.equal(readFileSync(state.log, "utf8"), all + JSON.stringify({ type: "custom-title", customTitle: "Brie Otter (fork)" }) + "\n");
  const plain = await run(["--resume", id, "--fork-at", "a1"], { HOME: home });
  assert.ok(!plain.args.includes("--resume-session-at"));
  assert.ok(!plain.args.includes("--fork-session"));
  assert.equal(plain.state.fork_at, null);
});

test("/mcp: Claude Code's servers asked for on their own once it's ready, never their configuration", async () => {
  const { events } = await run([]);
  const lists = events.filter((e) => e.t === "mcp");
  assert.ok(lists.length >= 1, "without being asked: /mcp shows them at once");
  assert.deepEqual(lists[0].servers, [
    { name: "github", status: "connected", scope: "user", tools: 2, error: null },
    { name: "files", status: "starting", scope: "project", tools: 0, error: null },
  ]);
  assert.ok(!JSON.stringify(events).includes("secret"), "no server's headers or tokens");
});

test("/mcp: asked, and a server reconnected, then the list again", async () => {
  const { events, reconnected } = await run([], undefined, [{ c: "mcp" }, { c: "mcp_reconnect", name: "files" }]);
  assert.ok(events.filter((e) => e.t === "mcp").length >= 3, "on its own, when asked, after the reconnect");
  assert.equal(reconnected, "files");
});

// A stand-in for the person's shell: what its rc files set, then the command.
const SHELL = `#!/bin/sh
[ "$1" = "-i" ] && [ "$2" = "-l" ] && [ "$3" = "-c" ] || exit 2
echo "a greeting from an rc file"
export FROM_SHELL=yes PATH="/opt/from-rc/bin:$PATH" SHLVL=9
eval "$4"
echo "and one after"
`;

test("the agent gets the person's shell environment (version managers' PATH), not the shell's own state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-shell-"));
  const shell = join(dir, "zsh");
  writeFileSync(shell, SHELL);
  chmodSync(shell, 0o755);
  const { agentEnv } = await run([], { SHELL: shell, SHEEPY_SHELL_ENV: "" });
  assert.equal(agentEnv.FROM_SHELL, "yes");
  assert.ok(agentEnv.PATH.startsWith("/opt/from-rc/bin:"), "node from ~/.zshrc is found");
  assert.notEqual(agentEnv.SHLVL, "9", "not the shell's own level");
});

test("a shell that fails or hangs: the agent starts with the helper's own environment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-shell-"));
  const broken = join(dir, "zsh");
  writeFileSync(broken, "#!/bin/sh\nexit 1\n");
  chmodSync(broken, 0o755);
  const { agentEnv } = await run([], { SHELL: broken, SHEEPY_SHELL_ENV: "" });
  assert.equal(agentEnv.FROM_SHELL, null);
  const missing = await run([], { SHELL: join(dir, "none"), SHEEPY_SHELL_ENV: "" });
  assert.equal(missing.agentEnv.FROM_SHELL, null);
});
