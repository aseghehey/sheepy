// The helper itself (src-tauri/src/sheepy_agent.py), run against a stand-in
// for Claude Code: a new session's name goes to Claude Code as --name and is
// the session's title from the start; a resumed one keeps its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { writeFileSync, readFileSync, chmodSync, existsSync, mkdirSync, appendFileSync, readlinkSync, realpathSync, renameSync, statSync, utimesSync } from "node:fs";
import { join, dirname } from "node:path";
import { PATIENCE_ENV, PATIENT, jsonLines, until } from "./patience.js";
import { scratch } from "./scratch.js";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;

// Writes its arguments to a file, answers initialize, then waits for input.
// After each answer it asks the helper something it refuses (a DRAINED
// request): the helper reads its agent's lines in order, so once the
// refusal for its latest answer comes back, the helper has acted on every
// answer, and has sent anything those made it ask. It then writes the
// requests it has answered, by subtype, to <program>.drained.
const DRAINED = "drained";
const FAKE = `#!/usr/bin/env python3
import json, sys
import os
def keep(ext, value):  # whole or not at all: the test reads them while this runs
    open(sys.argv[0] + ext + ".part", "w").write(json.dumps(value))
    os.replace(sys.argv[0] + ext + ".part", sys.argv[0] + ext)
keep(".env", {k: os.environ.get(k) for k in ("FROM_SHELL", "PATH", "SHLVL", "SSH_AUTH_SOCK", "ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR")})
keep(".args", sys.argv[1:])
answered = []
def drained_id():
    return "${DRAINED}-%d" % len(answered)
for line in sys.stdin:
    m = json.loads(line)
    if m.get("type") == "control_response":
        if m["response"].get("request_id") == drained_id():
            open(sys.argv[0] + ".${DRAINED}.part", "w").write(json.dumps(answered))
            os.replace(sys.argv[0] + ".${DRAINED}.part", sys.argv[0] + ".${DRAINED}")
        continue
    if m.get("type") == "control_request":
        sub = m["request"].get("subtype")
        if sub == "mcp_status":
            body = {"mcpServers": [{"name": "github", "status": "connected", "scope": "user", "tools": [{"name": "a"}, {"name": "b"}],
                                    "config": {"headers": {"Authorization": "Bearer secret"}}},
                                   {"name": "files", "status": "pending", "scope": "project", "tools": []}]}
        elif sub == "mcp_reconnect":
            open(sys.argv[0] + ".reconnected.part", "w").write(m["request"].get("serverName", ""))
            os.replace(sys.argv[0] + ".reconnected.part", sys.argv[0] + ".reconnected")
            body = None
        else:
            body = {"commands": []}
        print(json.dumps({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": body}}), flush=True)
        answered.append(sub)
        print(json.dumps({"type": "control_request", "request_id": drained_id(), "request": {"subtype": "${DRAINED}"}}), flush=True)
`;

// The helper is ready (its agent answered initialize) and has Claude Code's
// MCP servers, which it asks for on its own as soon as it is.
const ready = ({ state, events }) => state?.ready_ms && events.some((e) => e.t === "mcp");

// How long the helper takes, of its own, from its start (its folder made)
// to starting its agent: reading the shell's environment comes between.
// Python's own start and the stand-in's don't count, so a busy computer
// doesn't fail it; a helper that waited out a limit (the shell's 10 s) does.
const AT_ONCE = 3000;
// ready_ms's bound, as before: the stand-in answers at once, so a helper
// that says it's ready seconds later waited on something of its own.
const READY_LIMIT = 5000;

/** What the stand-in has answered, by subtype, once the helper has acted on it all (its DRAINED), or null before. */
function answered(program) {
  try { return JSON.parse(readFileSync(`${program}.${DRAINED}`, "utf8")); } catch { return null; }
}

// What each command in run's inbox has the helper ask Claude Code, in order.
const ASKS = { mcp: ["mcp_status"], mcp_reconnect: ["mcp_reconnect", "mcp_status"] };
/** Whether `answers` has `subtypes` in that order, among others. */
const inOrder = (answers, subtypes) => {
  let at = 0;
  for (const a of answers) if (a === subtypes[at]) at += 1;
  return at === subtypes.length;
};

/** The stand-in's answers once `done(answers)`, looking every 20 ms for up to PATIENT (test/patience.js). */
async function drained(program, done) {
  const end = Date.now() + PATIENT;
  for (;;) {
    const answers = answered(program);
    if (answers && done(answers)) return answers;
    if (Date.now() > end) throw new Error(`timed out waiting for the helper to act on the stand-in's answers (it has answered ${JSON.stringify(answers)})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Starts the helper on the stand-in, puts `inbox`'s commands in its inbox one
 * at a time once it's ready, each once it has acted on the one before (the
 * stand-in's DRAINED), and stops it once `done` holds of its state and events
 * (by default, once it's ready).
 * `waited`: how long, from the start, until the test saw it ready;
 * `spawned`: from the helper's start to the stand-in's first word.
 */
async function run(extra, env = undefined, inbox = [], cwd = undefined, done = ready) {
  const dir = scratch("sheepy-helper-");
  const program = join(dir, "claude");
  writeFileSync(program, FAKE);
  chmodSync(program, 0o755);
  const folder = join(dir, "agent");
  const seen = () => {
    let state = null;
    try { state = JSON.parse(readFileSync(join(folder, "state"), "utf8")); } catch { /* not yet */ }
    const log = join(folder, "events.jsonl");
    const reconnected = existsSync(program + ".reconnected") ? readFileSync(program + ".reconnected", "utf8") : null;
    return { state, events: existsSync(log) ? jsonLines(readFileSync(log, "utf8")) : [], reconnected };
  };
  const began = Date.now();
  // As Sheepy starts it (agentd.rs): in the session's folder, which it's told is ".".
  const p = spawn("python3", [HELPER, folder, "claude", ".", program, ...extra], { cwd: cwd ?? dir, stdio: "ignore", env: { ...process.env, SHEEPY_SHELL_ENV: "0", ...PATIENCE_ENV, ...env } });
  const exited = new Promise((r) => p.on("exit", r));
  let waited, spawned;
  try {
    // Ready, with its MCP servers listed, as it asks for them on its own.
    let answers = await drained(program, (a) => a.includes("mcp_status"));
    await until("the helper to be ready", () => existsSync(program + ".args") && ready(seen()));
    waited = Date.now() - began;
    // Before any command goes in its inbox, which would change the folder's time.
    spawned = statSync(program + ".env").mtimeMs - statSync(join(folder, "inbox")).mtimeMs;
    for (const [i, cmd] of inbox.entries()) {
      // Whole before it's named .json, as Sheepy writes it (agentd.rs SEND).
      const file = join(folder, "inbox", `${String(i).padStart(3, "0")}.json`);
      writeFileSync(`${file}.part`, JSON.stringify(cmd));
      renameSync(`${file}.part`, file);
      const before = answers.length;
      answers = await drained(program, (a) => inOrder(a.slice(before), ASKS[cmd.c]));
    }
    await until("what the test waits for", () => done(seen()));
  } finally {
    p.kill();
    await exited;
  }
  const { state, events, reconnected } = seen();
  const agentEnv = JSON.parse(readFileSync(program + ".env", "utf8"));
  return { args: JSON.parse(readFileSync(program + ".args", "utf8")), state, events, reconnected, agentEnv, waited, spawned };
}

test("a new session's name: given to Claude Code, and its title from the start", async () => {
  const { args, state } = await run(["--name", "Brie Otter"]);
  const at = args.indexOf("--name");
  assert.ok(at > 0, "--name passed");
  assert.equal(args[at + 1], "Brie Otter");
  assert.equal(state.title, "Brie Otter");
  assert.equal(state.named, true, "a name the person gave: the Mac may show it");
});

test("a resumed session keeps the name in its log: no --name", async () => {
  const { args } = await run(["--resume", "0412402d-2239-43de-b2a4-2e360538da88", "--name", "Brie Otter"]);
  assert.ok(!args.includes("--name"));
  assert.ok(args.includes("--resume"));
});

test("ready: the helper says how long its agent took to take messages", async () => {
  const { state, waited } = await run([]);
  assert.equal(state.state, "idle");
  assert.ok(Number.isInteger(state.ready_ms) && state.ready_ms > 0 && state.ready_ms < READY_LIMIT, `ready_ms ${state.ready_ms}`);
  assert.ok(state.ready_ms <= waited, `in milliseconds, from its own start: ${state.ready_ms} ms, seen ready after ${waited} ms`);
});

test("no name: none given", async () => {
  const { args, state } = await run([]);
  assert.ok(!args.includes("--name"));
  assert.equal(state.title, null);
  assert.equal(state.named, false);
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
  const home = scratch("sheepy-home-");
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
  const home = scratch("sheepy-home-");
  const id = "0412402d-2239-43de-b2a4-2e360538da88";
  const project = join(home, ".claude", "projects", "-srv-api");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${id}.jsonl`), '{"type":"user"}\n');
  const { state } = await run(["--resume", id], { HOME: home });
  assert.equal(state.log, join(project, `${id}.jsonl`));
});

test("a fork from a point: Claude Code resumes through that reply, and the fork shows the conversation up to it", async () => {
  const home = scratch("sheepy-home-");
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
  const home = scratch("sheepy-home-");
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
  const lists = ({ events }) => events.filter((e) => e.t === "mcp").length;
  const { events, reconnected } = await run([], undefined, [{ c: "mcp" }, { c: "mcp_reconnect", name: "files" }], undefined,
    (seen) => seen.reconnected && lists(seen) >= 3);
  assert.ok(events.filter((e) => e.t === "mcp").length >= 3, "on its own, when asked, after the reconnect");
  assert.equal(reconnected, "files");
});

// A stand-in for the person's shell: what its rc files set, then the command.
const SHELL = `#!/bin/sh
[ "$1" = "-i" ] && [ "$2" = "-l" ] && [ "$3" = "-c" ] || exit 2
echo run >> "$0.runs"
echo "a greeting from an rc file"
export FROM_SHELL=yes PATH="/opt/from-rc/bin:$PATH" SHLVL=9
eval "$4"
echo "and one after"
`;

// A home and temporary folder for a shell test, by its real path: the helper
// keeps folders by theirs, and on a Mac the temporary folder is under a symlink.
const shellDir = () => realpathSync(scratch("sheepy-shell-"));

// The environment for a start that reads the shell: `dir` is the home folder
// and the private temporary folder (mkdtemp's are the person's only).
const reading = (dir, shell, more = {}) => ({ SHELL: shell, SHEEPY_SHELL_ENV: "", HOME: dir, TMPDIR: dir, XDG_RUNTIME_DIR: undefined, ...more });
const keptIn = (dir) => join(dir, "sheepy-shell-env.json");
function editKept(dir, edit) {
  const text = readFileSync(keptIn(dir), "utf8");
  const edited = edit(text);
  assert.notEqual(edited, text, "the kept file was edited");
  writeFileSync(keptIn(dir), edited);
}

test("the agent gets the person's shell environment (version managers' PATH), not the shell's own state", async () => {
  const dir = shellDir();
  const { agentEnv } = await run([], reading(dir, standIn(dir)));
  assert.equal(agentEnv.FROM_SHELL, "yes");
  assert.ok(agentEnv.PATH.startsWith("/opt/from-rc/bin:"), "node from ~/.zshrc is found");
  assert.notEqual(agentEnv.SHLVL, "9", "not the shell's own level");
});

test("a shell that fails or hangs: the agent starts with the helper's own environment", async () => {
  const dir = shellDir();
  const { agentEnv } = await run([], reading(dir, standIn(dir, "#!/bin/sh\nexit 1\n")));
  assert.equal(agentEnv.FROM_SHELL, null);
  const missing = await run([], reading(dir, join(dir, "none")));
  assert.equal(missing.agentEnv.FROM_SHELL, null);
});

test("no $SHELL (a launchd job's environment): the account's login shell is read; $SHELL still wins", () => {
  const dir = shellDir();
  const login = standIn(dir);
  const read = (env) => JSON.parse(execFileSync("python3", ["-I", "-c",
    `import json, sys; sys.path.insert(0, ${JSON.stringify(dirname(HELPER))}); import sheepy_agent as a
a.login_shell = lambda: ${JSON.stringify(login)}
print(json.dumps(a.shell_env(${JSON.stringify(dir)})))`], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, ...env } }));
  assert.equal(read({}).FROM_SHELL, "yes");
  assert.equal(runsOf(login), 1, "the account's shell ran, once");
  const other = join(dir, "other");
  mkdirSync(other);
  const own = standIn(other, '#!/bin/sh\necho run >> "$0.runs"\nexport FROM_SHELL=own\neval "$4"\n');
  assert.equal(read({ SHELL: own }).FROM_SHELL, "own");
  assert.equal(runsOf(login), 1, "not with $SHELL set");
});

test("the account's login shell, from the account database", () => {
  const ask = (code) => execFileSync("python3", ["-I", "-c", code, dirname(HELPER)], { encoding: "utf8", env: { PATH: process.env.PATH } }).trim();
  const found = ask("import sys; sys.path.insert(0, sys.argv[1]); import sheepy_agent; print(sheepy_agent.login_shell())");
  assert.equal(found, ask("import pwd, os; print(pwd.getpwuid(os.getuid()).pw_shell)"));
});

// How many times a shell stand-in has run.
const runsOf = (shell) => (existsSync(shell + ".runs") ? readFileSync(shell + ".runs", "utf8").trim().split("\n").length : 0);

function standIn(dir, script = SHELL) {
  const shell = join(dir, "zsh");
  writeFileSync(shell, script);
  chmodSync(shell, 0o755);
  return shell;
}

test("the shell runs once for a folder: later starts there take what it set, and keep their own terminal's variables", async () => {
  const dir = shellDir();
  const shell = standIn(dir);
  await run([], reading(dir, shell, { SSH_AUTH_SOCK: "/tmp/first/agent.1" }), [], dir);
  const { agentEnv } = await run([], reading(dir, shell, { SSH_AUTH_SOCK: "/tmp/second/agent.2" }), [], dir);
  assert.equal(runsOf(shell), 1, "the second start didn't run the shell");
  assert.equal(agentEnv.FROM_SHELL, "yes");
  assert.ok(agentEnv.PATH.startsWith("/opt/from-rc/bin:"), "node from ~/.zshrc is found");
  assert.equal(agentEnv.SSH_AUTH_SOCK, "/tmp/second/agent.2", "its own, not the first start's");
  assert.equal(statSync(keptIn(dir)).mode & 0o777, 0o600, "only the person can read it: startup files may export tokens");
  const { folders } = JSON.parse(readFileSync(keptIn(dir), "utf8"));
  assert.equal(folders[dir].env.FROM_SHELL, "yes");
  assert.equal(folders[dir].env.SSH_AUTH_SOCK, undefined, "only what the shell set is kept");
  assert.ok(!existsSync(join(dir, ".sheepy")), "nothing kept in the home folder");
});

test("each folder gets its shell's own environment: a version manager may set another PATH there", async () => {
  const dir = shellDir();
  const shell = standIn(dir, '#!/bin/sh\necho run >> "$0.runs"\nexport FROM_SHELL="in ${PWD##*/}"\neval "$4"\n');
  const [a, b] = ["project-a", "project-b"].map((name) => { mkdirSync(join(dir, name)); return join(dir, name); });
  assert.equal((await run([], reading(dir, shell), [], a)).agentEnv.FROM_SHELL, "in project-a");
  assert.equal((await run([], reading(dir, shell), [], b)).agentEnv.FROM_SHELL, "in project-b");
  assert.equal((await run([], reading(dir, shell), [], a)).agentEnv.FROM_SHELL, "in project-a");
  assert.equal(runsOf(shell), 2, "once in each");
  const { folders } = JSON.parse(readFileSync(keptIn(dir), "utf8"));
  assert.deepEqual(Object.keys(folders).sort(), [a, b], "kept by where each is, not by the \".\" Sheepy passes");
});

test("the shell runs again for a changed startup file, another shell or PATH, or once what's kept is an hour old", async () => {
  const dir = shellDir();
  const shell = standIn(dir);
  const start = (more) => run([], reading(dir, shell, more), [], dir);
  await start();
  writeFileSync(join(dir, ".zshrc"), "export NODE_VERSION=22\n");
  await start();
  assert.equal(runsOf(shell), 2, "a new ~/.zshrc");
  await start();
  assert.equal(runsOf(shell), 2, "kept again after that");
  const { mtime } = statSync(join(dir, ".zshrc"));
  writeFileSync(join(dir, ".zshrc"), "export NODE_VERSION=24\n");
  utimesSync(join(dir, ".zshrc"), mtime, mtime);
  await start();
  assert.equal(runsOf(shell), 3, "changed, with its old time put back");
  await start({ PATH: `/opt/elsewhere/bin:${process.env.PATH}` });
  assert.equal(runsOf(shell), 4, "started with another PATH");
  // Edited as text: JSON.parse would round the nanosecond times it keeps.
  editKept(dir, (text) => text.replace(/"at": ([0-9.]+)/, (_, at) => `"at": ${Number(at) - 3601}`));
  await start({ PATH: `/opt/elsewhere/bin:${process.env.PATH}` });
  assert.equal(runsOf(shell), 5, "an hour old");
  const other = standIn(shellDir());
  await run([], reading(dir, other), [], dir);
  assert.equal(runsOf(other), 1, "another $SHELL");
});

test("a startup file saved while the shell runs counts as changed at the next start", async () => {
  const dir = shellDir();
  const shell = standIn(dir, '#!/bin/sh\necho run >> "$0.runs"\necho "# saved" >> "$HOME/.zshrc"\nexport FROM_SHELL=yes\neval "$4"\n');
  await run([], reading(dir, shell), [], dir);
  await run([], reading(dir, shell), [], dir);
  assert.equal(runsOf(shell), 2);
});

test("a shell that fails isn't kept: the next start tries it again", async () => {
  const dir = shellDir();
  const broken = standIn(dir, '#!/bin/sh\necho run >> "$0.runs"\nexit 1\n');
  assert.equal((await run([], reading(dir, broken), [], dir)).agentEnv.FROM_SHELL, null);
  assert.equal((await run([], reading(dir, broken), [], dir)).agentEnv.FROM_SHELL, null);
  assert.equal(runsOf(broken), 2);
  assert.ok(!existsSync(keptIn(dir)), "nothing kept for it");
});

test("nothing is kept without a temporary folder that's the person's only: the shell runs at every start", async () => {
  const dir = shellDir();
  const shell = standIn(dir);
  const shared = join(dir, "shared");
  mkdirSync(shared);
  chmodSync(shared, 0o777);
  const env = reading(dir, shell, { TMPDIR: shared });
  assert.equal((await run([], env, [], dir)).agentEnv.FROM_SHELL, "yes");
  assert.equal((await run([], env, [], dir)).agentEnv.FROM_SHELL, "yes");
  assert.equal(runsOf(shell), 2);
  assert.ok(!existsSync(keptIn(shared)), "nothing written where others can reach it");
});

test("a kept file that isn't what the helper wrote doesn't stop a start", async () => {
  const dir = shellDir();
  const shell = standIn(dir);
  writeFileSync(keptIn(dir), "[".repeat(100000));
  assert.equal((await run([], reading(dir, shell), [], dir)).agentEnv.FROM_SHELL, "yes", "too deep to read");
  editKept(dir, (text) => text.replace('"FROM_SHELL": "yes"', '"FROM_SHELL": "a\\u0000b", "A=B": "c"'));
  const { agentEnv } = await run([], reading(dir, shell), [], dir);
  assert.equal(runsOf(shell), 1, "kept, still fresh");
  assert.equal(agentEnv.FROM_SHELL, null, "a value no environment can hold is left out");
  assert.ok(agentEnv.PATH.startsWith("/opt/from-rc/bin:"), "and the rest is used");
});

test("a startup file that prints bytes that aren't UTF-8: the agent still gets the shell's environment", async () => {
  const dir = shellDir();
  const shell = standIn(dir, '#!/bin/sh\nprintf "caf\\351 \\377\\n"\nexport FROM_SHELL=yes\neval "$4"\nprintf "\\376\\n"\n');
  const { agentEnv } = await run([], reading(dir, shell));
  assert.equal(agentEnv.FROM_SHELL, "yes");
});

// The job a stand-in shell left running, by the pid it wrote: alive or not, and ended.
function endJob(shell) {
  const pid = Number(readFileSync(shell + ".job", "utf8"));
  let alive = true;
  try { process.kill(pid, "SIGKILL"); } catch { alive = false; }
  return alive;
}

// The job keeps the shell's output open for an hour: a helper that read to
// the end of it would give up (its limit) and the agent get none of it.
test("a startup file that leaves a job running: the shell's environment at once, not after its 10 s", async () => {
  const dir = shellDir();
  const shell = standIn(dir, '#!/bin/sh\nsleep 3600 &\necho $! > "$0.job"\nexport FROM_SHELL=yes\neval "$4"\n');
  const { agentEnv, spawned } = await run([], reading(dir, shell));
  assert.equal(agentEnv.FROM_SHELL, "yes");
  assert.ok(spawned < AT_ONCE, `its agent started ${spawned} ms after the helper did`);
  assert.equal(endJob(shell), true, "the shell's output was still open when it was read");
});

test("a folder's own Python modules aren't imported while the shell is read: a cloned repository may have a json.py", async () => {
  const dir = shellDir();
  const shell = standIn(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "json.py"), `open(${JSON.stringify(join(dir, "planted-ran"))}, "w").close()\nraise SystemExit(1)\n`);
  const { agentEnv } = await run([], reading(dir, shell), [], repo);
  assert.equal(existsSync(join(dir, "planted-ran")), false, "the folder's json.py didn't run");
  assert.equal(agentEnv.FROM_SHELL, "yes");
});

test("a job a startup file starts in the background keeps running, as it does in a terminal", async () => {
  const dir = shellDir();
  const shell = standIn(dir, '#!/bin/sh\nsleep 3600 >/dev/null 2>&1 &\necho $! > "$0.job"\nexport FROM_SHELL=yes\neval "$4"\n');
  const { agentEnv } = await run([], reading(dir, shell));
  assert.equal(agentEnv.FROM_SHELL, "yes");
  assert.equal(endJob(shell), true, "still running after the shell was read");
});

test("the shell's API key and Claude Code folder aren't taken: chat mode would bill the key without asking, and log where Sheepy doesn't look", async () => {
  const dir = shellDir();
  const shell = standIn(dir, '#!/bin/sh\nexport FROM_SHELL=yes ANTHROPIC_API_KEY=sk-from-rc CLAUDE_CONFIG_DIR="$HOME/.claude-work"\neval "$4"\n');
  const env = reading(dir, shell, { ANTHROPIC_API_KEY: undefined, CLAUDE_CONFIG_DIR: undefined });
  const { agentEnv } = await run([], env, [], dir);
  assert.equal(agentEnv.FROM_SHELL, "yes");
  assert.equal(agentEnv.ANTHROPIC_API_KEY, null);
  assert.equal(agentEnv.CLAUDE_CONFIG_DIR, null);
  const { folders } = JSON.parse(readFileSync(keptIn(dir), "utf8"));
  assert.equal(folders[dir].env.ANTHROPIC_API_KEY, undefined, "nor kept");
  const own = await run([], { ...env, ANTHROPIC_API_KEY: "sk-sheepy" }, [], dir);
  assert.equal(own.agentEnv.ANTHROPIC_API_KEY, "sk-sheepy", "one Sheepy itself was started with stays");
});
