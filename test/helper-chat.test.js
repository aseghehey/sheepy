// The helper (src-tauri/src/sheepy_agent.py) in a chat, against stand-ins
// for Claude Code and Codex: what Sheepy's commands become in each agent's
// protocol, and what the helper makes of each agent's answers, questions
// and failures, in its events and its state.
//
// Nothing here depends on timing: each step waits for what it causes to be
// written (the stand-in's record of what it got, the helper's events or
// state), and everything is checked once the helper has stopped and exited.
import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, renameSync, chmodSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helperArgs } from "./python.js";
import { PATIENCE_ENV, PATIENT, jsonLines, until } from "./patience.js";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;

// Time limits, so a helper that hangs fails its test, saying so, instead of
// hanging the run: a helper run to its end, and each test, which waits for
// several things. Long enough that only a helper that won't do it runs one
// out (test/patience.js).
const RUN_LIMIT = PATIENT;
// The helper's exit once it's told to stop, from when Sheepy tells it: Sheepy
// gives up on it after 20 s (agentd.rs), so it has to be over by then.
const EXIT_LIMIT = 20_000;
const TEST_LIMIT = 5 * PATIENT;
const test = (name, fn) => nodeTest(name, { timeout: TEST_LIMIT }, fn);

/** `promise`, or a failure saying what didn't happen within `ms`. */
function within(promise, ms, what) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} didn't happen within ${ms / 1000} s`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// Claude Code in stream-json mode, as its Agent SDK drives it (`claude -p
// --input-format stream-json --output-format stream-json`). It keeps every
// line it's sent, answers each control_request (control_response, success
// or error), and when a line matches the first of `reactions` ({ on: {dotted
// path: value}, say: [messages] }) it sends those messages: system init,
// can_use_tool and other control requests, assistant messages, result, as
// Claude Code sends them. With CLAUDE_CODE_SDK_READS_SESSION_STATE=1, which
// the helper always sets, it also says its state as the recordings in
// scratch/pr-72-correctness/rec show (ask.jsonl, plain-env.jsonl; plain-noenv.jsonl
// without it): session_state_changed "running" when a message arrives and
// after a question is answered, "requires_action" before it asks one, and
// "idle" after a turn's result. A plan with \`older: true\` is a Claude Code
// from before that (it never says its state). \`claude -p --no-session-persistence ...
// --output-format text <prompt>` is the helper asking for a title: it prints
// the .title file (Claude Code prints the reply as text).
const CLAUDE = `#!/usr/bin/env python3
import json, os, sys
base = sys.argv[0]
if "--no-session-persistence" in sys.argv:
    json.dump(sys.argv[1:], open(base + ".title-args", "w"))
    if os.path.exists(base + ".title-hang"):
        # A title run that never answers: half a title, its pid, whole, then a wait for good.
        sys.stdout.write("Half a title")
        sys.stdout.flush()
        open(base + ".title-pid.part", "w").write(str(os.getpid()))
        os.rename(base + ".title-pid.part", base + ".title-pid")
        import time
        while True:
            time.sleep(60)
    sys.stdout.write(open(base + ".title").read() if os.path.exists(base + ".title") else "")
    sys.exit(0)
json.dump(sys.argv[1:], open(base + ".args", "w"))
open(base + ".token", "w").write(os.environ.get("OSC7577_TOKEN", ""))
plan = json.load(open(base + ".plan"))
answers, reactions = plan.get("answers", {}), plan.get("reactions", [])
says_state = os.environ.get("CLAUDE_CODE_SDK_READS_SESSION_STATE") == "1" and not plan.get("older")
seen = open(base + ".requests", "a")
asked = set()
def out(o): print(json.dumps(o), flush=True)
def state(s):
    if says_state:
        out({"type": "system", "subtype": "session_state_changed", "state": s, "sdk_host_only": True, "session_id": "0412402d-2239-43de-b2a4-2e360538da88"})
def say(messages):
    questions = [o for o in messages if o.get("type") == "control_request" and o["request"]["subtype"] == "can_use_tool"]
    for o in messages:
        if questions and o is questions[0]:
            state("requires_action")
        if o.get("type") == "control_request":
            asked.add(o["request_id"])
        out(o)
        if o.get("type") == "result":
            state("idle")
def at(m, path):
    for key in path.split("."):
        m = m.get(key) if isinstance(m, dict) else None
    return m
for line in sys.stdin:
    seen.write(line); seen.flush()
    m = json.loads(line)
    if m.get("type") == "user" or (m.get("type") == "control_response" and m["response"].get("request_id") in asked):
        state("running")
    if m.get("type") == "control_request":
        queue = answers.get(m["request"]["subtype"]) or [{}]
        reply = queue.pop(0) if len(queue) > 1 else queue[0]
        if "error" in reply:
            out({"type": "control_response", "response": {"subtype": "error", "request_id": m["request_id"], "error": reply["error"]}})
        else:
            out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": reply.get("response", {})}})
    if reactions and all(at(m, k) == v for k, v in reactions[0]["on"].items()):
        say(reactions.pop(0)["say"])
`;

// Codex's app-server (\`codex app-server\`): JSON-RPC, one message a line,
// shaped as its protocol says (\`codex app-server generate-json-schema\`,
// Codex 0.178; fields Sheepy doesn't read are left out, and like Codex it
// sends no "jsonrpc" field). It keeps every
// line it's sent and answers each request: from `answers` (method -> list of
// { result } or { error }, the last one repeated), else a thread for
// thread/start, the next turn for turn/start, and {} for the rest. Then, as
// Claude Code's stand-in, the first of `reactions` a line matches says its
// notifications and requests.
const CODEX = `#!/usr/bin/env python3
import json, sys
base = sys.argv[0]
plan = json.load(open(base + ".plan"))
answers, reactions = plan.get("answers", {}), plan.get("reactions", [])
seen = open(base + ".requests", "a")
turns = [0]
def out(o): print(json.dumps(o), flush=True)
def at(m, path):
    for key in path.split("."):
        m = m.get(key) if isinstance(m, dict) else None
    return m
def default(method):
    if method == "thread/start":
        return {"result": {"thread": {"id": "thread-1", "path": "/srv/codex/rollout-thread-1.jsonl", "name": None, "cwd": "/srv/shop"},
                           "model": "gpt-5.5", "reasoningEffort": "medium", "approvalPolicy": "on-request", "cwd": "/srv/shop"}}
    if method == "turn/start":
        turns[0] += 1
        return {"result": {"turn": {"id": "T%d" % turns[0], "items": [], "status": "inProgress"}}}
    if method == "mcpServerStatus/list":
        return {"result": {"data": [], "nextCursor": None}}
    return {"result": {}}
for line in sys.stdin:
    seen.write(line); seen.flush()
    m = json.loads(line)
    if "id" in m and "method" in m:
        queue = answers.get(m["method"])
        reply = (queue.pop(0) if len(queue) > 1 else queue[0]) if queue else default(m["method"])
        out(dict(reply, id=m["id"]))
    if reactions and all(at(m, k) == v for k, v in reactions[0]["on"].items()):
        for o in reactions.pop(0)["say"]:
            out(o)
`;

// The helpers these tests started that are still running (a test that
// failed before stopping its own): ended when the tests are done.
const running = new Set();
after(() => {
  for (const p of running) p.kill();
});

const readLines = (file) => (existsSync(file) ? jsonLines(readFileSync(file, "utf8")) : []);

/**
 * The helper started on a stand-in `agent` that follows `plan`, in a
 * temporary home (`home`, or a new one) with the shell's environment off,
 * run as Sheepy runs it, with `env` besides; its folder is removed when
 * test `t` is done. `terminal()`: what it wrote on its terminal so far.
 */
function chat(t, agent, plan, { args = [], home, cwd, env = {}, folder: inFolder } = {}) {
  // Resolved: on macOS the temporary folder is a link (/var to /private/var),
  // and what the helper reports is where it really runs.
  const root = realpathSync(mkdtempSync(join(tmpdir(), `sheepy-chat-${agent}-`)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = join(root, agent);
  writeFileSync(program, agent === "claude" ? CLAUDE : CODEX);
  chmodSync(program, 0o755);
  writeFileSync(program + ".plan", JSON.stringify(plan));
  if (!home) {
    home = join(root, "home");
    mkdirSync(home);
  }
  const folder = inFolder ?? join(root, "agent");
  const p = spawn("python3", helperArgs(HELPER, [folder, agent, cwd ?? root, program, ...args]), {
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...without(process.env, IN_HERDR), HOME: home, SHEEPY_SHELL_ENV: "0", PYTHONDONTWRITEBYTECODE: "1", ...PATIENCE_ENV, ...env },
  });
  const written = [];
  p.stdout.on("data", (d) => written.push(d));
  const terminal = () => Buffer.concat(written).toString("utf8");
  running.add(p);
  const exited = new Promise((resolve) => p.on("exit", (code) => {
    running.delete(p);
    resolve(code);
  }));
  // Its events without their times.
  const events = (...types) => readLines(join(folder, "events.jsonl")).map(({ at, ...e }) => e).filter((e) => !types.length || types.includes(e.t));
  const state = () => {
    try { return JSON.parse(readFileSync(join(folder, "state"), "utf8")); } catch { return null; }
  };
  const requests = () => readLines(program + ".requests");
  let sent = 0;
  /** Puts a command in the inbox (whole, as Sheepy writes it) and waits until the helper has taken it. */
  const command = async (cmd, name = `${String(++sent).padStart(4, "0")}.json`) => {
    const file = join(folder, "inbox", name);
    await until("the inbox", () => existsSync(join(folder, "inbox")));
    writeFileSync(file + ".part", typeof cmd === "string" ? cmd : JSON.stringify(cmd));
    renameSync(file + ".part", file);
    await until(`the helper to take ${name}`, () => !existsSync(file));
  };
  const event = (what, match) => until(what, () => events().find(match));
  const request = (what, match) => until(what, () => requests().find(match));
  /** Stops it as Sheepy does, and its exit code once it has ended, within EXIT_LIMIT of the stop. */
  const stop = async () => {
    const exit = within(exited, EXIT_LIMIT, "the helper's exit after stop");
    await command({ c: "stop" });
    return exit;
  };
  return { root, home, folder, program, events, state, requests, command, event, request, stop, exited, terminal, pid: p.pid };
}

// What herdr-core gives each of its terminals: the helper reports to it
// only there. A test's own run (in a herdr-core terminal, say) gives none.
const IN_HERDR = ["HC_TERMINAL_ID", "OSC7577_TOKEN"];
const without = (env, keys) => Object.fromEntries(Object.entries(env).filter(([k]) => !keys.includes(k)));

// What the tests compare of a state: the fields a test is about; its
// questions without when each was asked (asked below), which varies.
const pick = (state, keys) => Object.fromEntries(keys.map((k) => [k, k === "asks" ? state.asks.map(({ at, ...q }) => q) : state[k]]));
/** Whether each question in the state says when it was asked, from `from` (ms) on, oldest first. */
const asked = (state, from) => state.asks.every((q, i) => Number.isFinite(q.at) && q.at >= from && (i === 0 || q.at >= state.asks[i - 1].at));

// ---------------------------------------------------------------- Claude Code

const SESSION = "0412402d-2239-43de-b2a4-2e360538da88";
// The initialize answer and an empty /mcp list, as Claude Code gives them.
const READY = {
  initialize: [{ response: { commands: [{ name: "review", description: "Review a pull request", argumentHint: "<pr>" }], output_style: "default" } }],
  mcp_status: [{ response: { mcpServers: [] } }],
};
const COMMANDS = { t: "commands", commands: [{ name: "review", help: "Review a pull request", args: "<pr>" }] };
// Claude Code's messages: system init when a session starts, a reply, a turn's end.
const init = (model = "claude-opus-5-5") => ({ type: "system", subtype: "init", session_id: SESSION, cwd: "/srv/shop", model, permissionMode: "default", tools: ["Bash"], mcp_servers: [] });
const reply = (text) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: SESSION });
const result = (more = {}) => ({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: SESSION, num_turns: 1, ...more });
const askOf = (id, tool_name, input, more = {}) => ({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name, input, tool_use_id: `toolu_${id}`, ...more } });

/** A Claude Code log in `home`, as Claude Code writes one: ~/.claude/projects/<folder>/<session>.jsonl. */
function claudeLog(home, records) {
  const project = join(home, ".claude", "projects", "-srv-shop");
  mkdirSync(project, { recursive: true });
  const file = join(project, `${SESSION}.jsonl`);
  writeFileSync(file, records.map((r) => JSON.stringify({ sessionId: SESSION, ...r }) + "\n").join(""));
  return file;
}
const FIRST = "Fix the checkout timeout when the cart has more than fifty items in it";
const firstMessages = [
  { type: "user", isMeta: true, message: { role: "user", content: "<local-command-caveat>Caveat: the messages below were generated by the user while running local commands.</local-command-caveat>" } },
  { type: "user", message: { role: "user", content: "<command-name>/model</command-name>\n<command-args>opus</command-args>" } },
  { type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: FIRST }] } },
  { type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "Looking." }] } },
];
const TITLE_ASK = "Write a title of two to six words for a coding session that starts with the request below: what it's about, in plain words, like a short task name. Reply with the title only, no quotes and no full stop.\n\n";

/** A temporary home with a Claude Code log of `records`, removed when test `t` is done. */
function homeWith(t, records) {
  const home = mkdtempSync(join(tmpdir(), "sheepy-chat-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, log: claudeLog(home, records) };
}

test("Claude Code: a new session's id and log come from its init, and a quick model names it from its first message", async (t) => {
  const { home, log } = homeWith(t, firstMessages);
  const s = chat(t, "claude", { answers: READY, reactions: [{ on: { type: "user" }, say: [init(), reply("Found it."), result()] }] },
    { home, args: ["--model", "opus", "--effort", "high"] });
  writeFileSync(s.program + ".title", '"Fix the checkout timeout."\n');
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: FIRST });
  await until("the title", () => s.state()?.title === "Fix the checkout timeout");
  assert.equal(await s.stop(), 0);
  assert.deepEqual(JSON.parse(readFileSync(s.program + ".args", "utf8")), ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--permission-prompt-tool", "stdio", "--dangerously-skip-permissions", "--model", "opus", "--effort", "high"]);
  assert.deepEqual(JSON.parse(readFileSync(s.program + ".title-args", "utf8")), ["-p", "--no-session-persistence", "--model", "haiku", "--output-format", "text", TITLE_ASK + FIRST],
    "asked with the first message the person wrote: not Claude Code's notes or a slash command");
  assert.deepEqual(s.events("ready", "commands", "mcp", "session", "error"), [
    { t: "ready", session: null, log: null, model: "opus" },
    COMMANDS,
    { t: "mcp", servers: [] },
    { t: "session", session: SESSION, log, model: "claude-opus-5-5", mode: "default" },
  ]);
  assert.deepEqual(pick(s.state(), ["state", "session", "log", "model", "effort", "mode", "title", "named", "turns", "error"]),
    { state: "exited", session: SESSION, log, model: "claude-opus-5-5", effort: "high", mode: "default", title: "Fix the checkout timeout", named: false, turns: 1, error: undefined },
    "a model's title: not a name the person gave");
});

// This machine's boot, as the helper and Sheepy's liveness checks read it
// (sheepy_agent.py `boot_id`, agentd.rs `helper_runs`).
const thisBoot = () => {
  try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { /* not Linux */ }
  return execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).trim();
};

test("the helper's state says which boot of its machine it runs in, and when its process began", async (t) => {
  const before = Date.now();
  const s = chat(t, "claude", { answers: READY });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  const state = s.state();
  assert.equal(state.boot, thisBoot(), "so a helper of an earlier boot is known gone, whatever has its pid now");
  assert.ok(state.started >= before - 1000 && state.started <= Date.now(), `started ${state.started}, the test began at ${before}`);
  assert.equal(state.pid, s.pid);
  assert.equal(await s.stop(), 0);
  assert.equal(s.state().started, state.started, "the same process: the same start");
});

test("a state that can't be written (a full disk) leaves the last one whole; the helper and its agent go on, and write it once they can", async (t) => {
  const s = chat(t, "claude", { answers: READY, reactions: [{ on: { type: "user" }, say: [init(), reply("Found it."), result()] }] });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  const last = readFileSync(join(s.folder, "state"), "utf8");
  // Where the state is written first, something that can't be written to:
  // every write fails, as on a full disk; and so do the events.
  mkdirSync(join(s.folder, "state.tmp"));
  rmSync(join(s.folder, "events.jsonl"));
  mkdirSync(join(s.folder, "events.jsonl"));
  await s.command({ c: "send", text: "Find the timeout" });
  await s.request("the message, at its agent", (r) => r.type === "user");
  await until("the helper to say it couldn't write", () => s.terminal().includes("couldn't write its state"));
  assert.equal(readFileSync(join(s.folder, "state"), "utf8"), last, "the last state, whole");
  assert.equal(s.terminal().split("couldn't write its state").length, 2, "said once");
  rmSync(join(s.folder, "state.tmp"), { recursive: true });
  rmSync(join(s.folder, "events.jsonl"), { recursive: true });
  assert.equal(await s.stop(), 0, "it went on, and stops as asked");
  assert.equal(s.state().state, "exited", "written again once it can be");
  assert.equal(s.state().session, SESSION, "with what happened meanwhile");
});

test("Claude Code: a title still being made when the session stops ends with the helper, so nothing it started runs on or is saved after", async (t) => {
  const { home } = homeWith(t, firstMessages);
  const s = chat(t, "claude", { answers: READY, reactions: [{ on: { type: "user" }, say: [init(), reply("Found it."), result()] }] }, { home });
  writeFileSync(s.program + ".title-hang", "");
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: FIRST });
  const pid = Number(await until("the title run's pid", () => existsSync(s.program + ".title-pid") && readFileSync(s.program + ".title-pid", "utf8")));
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch { /* ended, as it should be */ } });
  const shortTitle = s.state().title;
  assert.equal(await s.stop(), 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the title run was ended and waited for before the helper exited");
  assert.deepEqual(pick(s.state(), ["state", "title"]), { state: "exited", title: shortTitle }, "what the ended run printed isn't taken as the title");
});

test("Claude Code: a title being made when the helper fails ends with it too", async (t) => {
  const { home } = homeWith(t, firstMessages);
  const s = chat(t, "claude", { answers: READY, reactions: [{ on: { type: "user" }, say: [init(), reply("Found it."), result()] }] }, { home });
  writeFileSync(s.program + ".title-hang", "");
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: FIRST });
  const pid = Number(await until("the title run's pid", () => existsSync(s.program + ".title-pid") && readFileSync(s.program + ".title-pid", "utf8")));
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch { /* ended, as it should be */ } });
  // An image without its data: the helper itself fails, out of its loop.
  const exit = within(s.exited, EXIT_LIMIT, "the helper's exit after it failed");
  await s.command({ c: "send", text: "Look", images: [{ ext: "png" }] });
  assert.equal(await exit, 1);
  assert.match(s.state().error, /^the helper stopped: /);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the title run was ended and waited for before the helper exited");
});

// The title run's own rules, by calling the helper's functions: none starts
// once the helper is ending; one past its limit (made short here, for a
// stand-in that never answers) is ended and waited for, with no title;
// ending waits for each; and nothing beside the agent is saved once it ends.
test("title runs: not once ending, ended past their limit, waited for at the end, and saved only before it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-title-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prog = join(dir, "claude");
  writeFileSync(prog, "#!/usr/bin/env python3\nimport sys, time\nsys.stdout.write('Half a title')\nsys.stdout.flush()\nwhile True:\n    time.sleep(60)\n");
  chmodSync(prog, 0o755);
  const py = `import json, os, sys
sys.path.insert(0, sys.argv[1])
import sheepy_agent as a
prog = sys.argv[2]
def gone(pid):
    try:
        os.kill(pid, 0)
    except OSError:
        return True
    return False
ending = a.Beside()
ending.end()
late = a.make_title(prog, os.path.dirname(prog), "Fix it", ending)
a.TITLE_SECONDS = 0.5
slow = a.Beside()
over = a.make_title(prog, os.path.dirname(prog), "Fix it", slow)
b = a.Beside()
p = b.start([prog], stdout=a.subprocess.DEVNULL)
saved = []
b.keep(lambda: saved.append("before"))
b.end()
b.keep(lambda: saved.append("after"))
print(json.dumps({"late": [late, ending.running], "over": [over, gone(slow.running[0].pid)], "ended": gone(p.pid), "saved": saved}))`;
  const out = spawnSync("python3", ["-c", py, HELPER.replace(/\/[^/]+$/, ""), prog], { encoding: "utf8", timeout: 30000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { late: [null, []], over: [null, true], ended: true, saved: ["before"] });
});

test("Claude Code from before session_state_changed: its turn ends at its result, counted, and named then", async (t) => {
  // An older Claude Code, which never says its state (plain-noenv.jsonl): the helper's fallback.
  const { home } = homeWith(t, firstMessages);
  const s = chat(t, "claude", { older: true, answers: READY, reactions: [{ on: { type: "user" }, say: [init(), reply("Found it."), result()] }] }, { home });
  writeFileSync(s.program + ".title", "Fix the checkout timeout\n");
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: FIRST });
  await until("the title", () => s.state()?.title === "Fix the checkout timeout");
  await until("the turn's end", () => s.state()?.state === "idle");
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("status").map((e) => e.state), ["idle", "working", "idle", "exited"]);
  assert.deepEqual(pick(s.state(), ["state", "title", "turns"]), { state: "exited", title: "Fix the checkout timeout", turns: 1 });
});

test("Claude Code: without a title from the quick model, the first message cut short at a word", async (t) => {
  const { home } = homeWith(t, firstMessages);
  const s = chat(t, "claude", { answers: READY, reactions: [{ on: { type: "user" }, say: [init(), reply("Found it."), result()] }] }, { home });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: FIRST });
  await until("the title asked for", () => existsSync(s.program + ".title-args"));
  await until("the turn's end", () => s.state()?.turns === 1);
  assert.equal(await s.stop(), 0);
  assert.equal(s.state().title, "Fix the checkout timeout when the cart has more…");
  assert.equal(s.state().named, false, "the first message: not a name the person gave");
});

test("Claude Code: the quick model's first line as the title, at most 60 characters; asked about at most 2000 of the first message", async (t) => {
  // A first message with a pasted stack trace, longer than the title ask takes.
  const long = FIRST + "\n\n" + "    at Cart.total (src/cart.js:42:7)\n".repeat(80);
  const { home } = homeWith(t, [{ type: "user", uuid: "u1", message: { role: "user", content: long } }]);
  const s = chat(t, "claude", { answers: READY, reactions: [{ on: { type: "user" }, say: [init(), reply("Found it."), result()] }] }, { home });
  writeFileSync(s.program + ".title", "Fix the checkout timeout for carts with more than fifty items in them\nIt fails in Cart.total.\n");
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: long });
  await until("the title", () => s.state()?.title === "Fix the checkout timeout for carts with more than fifty item");
  assert.equal(await s.stop(), 0);
  assert.equal(long.length > 2000, true);
  assert.deepEqual(JSON.parse(readFileSync(s.program + ".title-args", "utf8")),
    ["-p", "--no-session-persistence", "--model", "haiku", "--output-format", "text", TITLE_ASK + long.slice(0, 2000)]);
});

test("Claude Code: a resumed session's name is the person's latest own from its log, else Claude Code's latest title", async (t) => {
  for (const [titles, want] of [
    // Renamed twice: the latest name, over any title Claude Code gave it before or after.
    [[{ type: "ai-title", aiTitle: "Checkout timeout fix" }, { type: "custom-title", customTitle: "Cart limits" },
      { type: "ai-title", aiTitle: "Later title" }, { type: "custom-title", customTitle: "Cart size limits" }], "Cart size limits"],
    // Titled twice by Claude Code: its latest.
    [[{ type: "ai-title", aiTitle: "Checkout timeout fix" }, { type: "ai-title", aiTitle: "Checkout and cart limits" }], "Checkout and cart limits"],
  ]) {
    const { home, log } = homeWith(t, [...firstMessages, ...titles]);
    const s = chat(t, "claude", { answers: READY }, { home, args: ["--resume", SESSION] });
    await s.event("ready", (e) => e.t === "ready");
    assert.equal(await s.stop(), 0);
    assert.deepEqual(s.events("ready"), [{ t: "ready", session: SESSION, log, model: null }]);
    assert.deepEqual(pick(s.state(), ["session", "log", "title"]), { session: SESSION, log, title: want });
    assert.equal(existsSync(s.program + ".title-args"), false, "no title asked for");
  }
});

test("Claude Code: Sheepy's commands become its control requests and messages; ones it can't take are errors", async (t) => {
  const s = chat(t, "claude", { answers: { ...READY, set_model: [{ error: "Model claude-sonnet-9 isn't available" }, { error: "" }, {}], mcp_reconnect: [{ error: "Server github not found" }] } },
    { args: ["--model", "opus"] });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "model", model: "claude-sonnet-9" });
  await s.event("the refused model", (e) => e.t === "error");
  assert.equal(s.state().model, "opus", "a model Claude Code refused isn't the session's: still the one in use");
  await s.command({ c: "model", model: "claude-haiku-9" });
  await s.event("the model refused without a reason", (e) => e.t === "error" && e.text === "Claude Code refused the model");
  assert.equal(s.state().model, "opus", "nor one refused without a reason");
  await s.command({ c: "model", model: "claude-sonnet-4-5" });
  await s.command({ c: "mode", mode: "plan" });
  await s.command({ c: "send", text: "/rename Checkout fix" });
  // Images as the window sends them (src/lib/images.js): a PNG, and a JPEG as "jpeg".
  await s.command({ c: "send", text: "what's this?", images: [{ ext: "png", data: "aGk=" }, { ext: "jpeg", data: "/9j/" }] });
  await s.command({ c: "interrupt" });
  await s.command({ c: "mcp_reconnect", name: "github" });
  await s.event("the refused reconnect", (e) => e.t === "mcp" && e.error);
  await s.command({ c: "answer", id: "sheepy-1", behavior: "allow" });
  await s.command({ c: "dance" });
  // There before the next command, so the helper looks at it when it takes that one.
  writeFileSync(join(s.folder, "inbox", "notes.txt"), "not a command");
  await s.command("{not json");
  await s.event("the last error", (e) => e.t === "error" && e.text.startsWith("unreadable"));
  assert.equal(await s.stop(), 0);
  const control = (n, subtype, more = {}) => ({ type: "control_request", request_id: `sheepy-${n}`, request: { ...more, subtype } });
  assert.deepEqual(s.requests(), [
    control(1, "initialize", { hooks: null }),
    control(2, "mcp_status"),
    control(3, "set_model", { model: "claude-sonnet-9" }),
    control(4, "set_model", { model: "claude-haiku-9" }),
    control(5, "set_model", { model: "claude-sonnet-4-5" }),
    control(6, "set_permission_mode", { mode: "plan" }),
    { type: "user", message: { role: "user", content: "/rename Checkout fix" } },
    { type: "user", message: { role: "user", content: [{ type: "text", text: "what's this?" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/" } }] } },
    control(7, "interrupt"),
    control(8, "mcp_reconnect", { serverName: "github" }),
  ]);
  assert.deepEqual(s.events("ready", "commands", "mcp", "error"), [
    { t: "ready", session: null, log: null, model: "opus" },
    COMMANDS,
    { t: "mcp", servers: [] },
    { t: "error", text: "Model claude-sonnet-9 isn't available" },
    { t: "error", text: "Claude Code refused the model" },
    { t: "mcp", error: "Server github not found", server: "github" },
    { t: "error", text: "that question was already answered" },
    { t: "error", text: "unknown command 'dance'" },
    { t: "error", text: "unreadable command 0011.json: Expecting property name enclosed in double quotes: line 1 column 2 (char 1)" },
  ]);
  assert.deepEqual(pick(s.state(), ["state", "model", "mode", "title", "stopped"]), { state: "exited", model: "claude-sonnet-4-5", mode: "plan", title: "Checkout fix", stopped: true });
  assert.equal(s.state().named, true, "/rename: a name the person gave");
  assert.deepEqual(readdirSync(join(s.folder, "inbox")), ["notes.txt"], "only commands are taken");
});

test("Claude Code: a command Sheepy sends again under its name (it couldn't tell it got there) is acted on once", async (t) => {
  const s = chat(t, "claude", { answers: READY });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  // As agentd.rs sends one again when herdr-core lost the line mid-call:
  // the same name, after the helper took the first.
  await s.command({ c: "send", text: "Add rate limits" }, "000000000000001-000001.json");
  await s.command({ c: "send", text: "Add rate limits" }, "000000000000001-000001.json");
  // The next command, under its own name, is taken as ever.
  await s.command({ c: "mode", mode: "plan" }, "000000000000002-000002.json");
  assert.equal(await s.stop(), 0);
  const sent = s.requests().filter((r) => r.type === "user");
  assert.deepEqual(sent, [{ type: "user", message: { role: "user", content: "Add rate limits" } }], "sent once");
  assert.equal(s.requests().filter((r) => r.request?.subtype === "set_permission_mode").length, 1);
  assert.deepEqual(s.events("error"), [], "nothing said of the second");
});

test("Claude Code: a command sent again after herdr-core started the helper again is passed over: the one before took it", async (t) => {
  const first = chat(t, "claude", { answers: READY });
  await first.event("the MCP servers", (e) => e.t === "mcp");
  await first.command({ c: "send", text: "Add rate limits" }, "000000000000001-000001.json");
  await first.request("the message", (r) => r.type === "user");
  // Ended without a word (its holder died), then started again in its
  // folder, as herdr-core does from OSC 7577; Sheepy, its answer lost,
  // sends the message again under its name.
  process.kill(first.pid, "SIGKILL");
  await first.exited;
  const again = chat(t, "claude", { answers: READY }, { folder: first.folder });
  await again.event("the MCP servers again", (e) => e.t === "mcp" && again.state()?.pid === again.pid);
  await again.command({ c: "send", text: "Add rate limits" }, "000000000000001-000001.json");
  await again.command({ c: "mode", mode: "plan" }, "000000000000002-000002.json");
  assert.equal(await again.stop(), 0);
  assert.deepEqual(again.requests().filter((r) => r.type === "user"), [], "not sent a second time");
  assert.equal(again.requests().filter((r) => r.request?.subtype === "set_permission_mode").length, 1, "the next is taken as ever");
  assert.equal(statSync(join(first.folder, "taken")).mode & 0o777, 0o600, "the names are the person's alone");
  assert.equal(statSync(first.folder).mode & 0o777, 0o700, "as is its folder: messages, questions and answers");
});

test("Claude Code: its questions answered as the window answers them: allowed with its answers and rules, or denied", async (t) => {
  const bash = { command: "npm publish", description: "Publish the package" };
  const write = { file_path: "/srv/shop/CHANGELOG.md", content: "## 2.0" };
  // AskUserQuestion's input as its tool takes it (the Agent SDK's sdk-tools.d.ts).
  const question = { questions: [{ question: "Which registry should it publish to?", header: "Registry", multiSelect: false,
    options: [{ label: "npm", description: "The public registry" }, { label: "GitHub Packages", description: "The org's registry" }] }] };
  const { home } = homeWith(t, firstMessages);
  const rule = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm publish" }], behavior: "allow", destination: "localSettings" }];
  const s = chat(t, "claude", { answers: READY, reactions: [
    { on: { type: "user" }, say: [
      init(),
      // An MCP server asking the person for input (the Agent SDK's
      // SDKControlElicitationRequest): Sheepy can't show one, and says so.
      { type: "control_request", request_id: "elicit-1", request: { subtype: "elicitation", mcp_server_name: "linear", message: "Which team?", mode: "form",
        requested_schema: { type: "object", properties: { team: { type: "string" } } } } },
      askOf("r1", "Bash", bash, { permission_suggestions: rule }),
      askOf("r2", "Write", write, { decision_reason: "Writes outside the plan" }),
      askOf("r3", "AskUserQuestion", question),
    ] },
    { on: { "response.request_id": "r2" }, say: [result({ is_error: true, result: "API Error: 529 Overloaded" })] },
  ] }, { home });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: "Ship it" });
  await until("the questions in the state", () => s.state()?.asks.length === 3);
  assert.ok(asked(s.state(), s.state().input_at), JSON.stringify(s.state().asks));
  const open = { r2: { id: "r2", text: "Write: /srv/shop/CHANGELOG.md", kind: "permission" }, r3: { id: "r3", text: "Which registry should it publish to?", kind: "question" } };
  // The helper writes the questions and "waiting" into the state together (and the send's
  // "working" before the message goes), so this is the state once they're listed.
  assert.deepEqual(pick(s.state(), ["state", "asks"]), { state: "waiting", asks: [{ id: "r1", text: "Wants to run npm publish", kind: "permission" }, open.r2, open.r3] });
  // The window's answers (src/lib/helper.js answerFor): "always" adds the rules Claude Code
  // suggested; an AskUserQuestion's choices go in its input; a deny is just that.
  await s.command({ c: "answer", id: "r1", behavior: "allow", updatedPermissions: rule });
  await until("the answer's state", () => s.state()?.asks.length === 2);
  assert.deepEqual(pick(s.state(), ["state", "asks"]), { state: "waiting", asks: [open.r2, open.r3] },
    "one answered, the others still open: waiting");
  const chosen = { ...question, answers: { "Which registry should it publish to?": "npm" } };
  await s.command({ c: "answer", id: "r3", behavior: "allow", updatedInput: chosen });
  await s.command({ c: "answer", id: "r2", behavior: "deny" });
  await s.event("the failed turn", (e) => e.t === "error");
  assert.equal(await s.stop(), 0);
  const answers = s.requests().filter((r) => r.type === "control_response");
  assert.deepEqual(answers, [
    { type: "control_response", response: { subtype: "error", request_id: "elicit-1", error: "not supported by Sheepy" } },
    { type: "control_response", response: { subtype: "success", request_id: "r1", response: { behavior: "allow", updatedInput: bash, updatedPermissions: rule } } },
    { type: "control_response", response: { subtype: "success", request_id: "r3", response: { behavior: "allow", updatedInput: chosen } } },
    { type: "control_response", response: { subtype: "success", request_id: "r2", response: { behavior: "deny", message: "The person said no." } } },
  ], "the question's own input when Sheepy changed none, the window's answers when it did, and the helper's words for a deny");
  // Apart: the questions and answers, and the failed turn (said by another of the helper's threads).
  assert.deepEqual(s.events("ask", "asked"), [
    { t: "ask", id: "r1", tool: "Bash", input: bash, suggestions: rule, reason: null, blocking: true },
    { t: "ask", id: "r2", tool: "Write", input: write, suggestions: [], reason: "Writes outside the plan", blocking: true },
    { t: "ask", id: "r3", tool: "AskUserQuestion", input: question, suggestions: [], reason: null, blocking: true },
    { t: "asked", id: "r1", behavior: "allow" },
    { t: "asked", id: "r3", behavior: "allow" },
    { t: "asked", id: "r2", behavior: "deny" },
  ]);
  assert.deepEqual(s.events("error"), [{ t: "error", text: "API Error: 529 Overloaded" }]);
  assert.deepEqual(pick(s.state(), ["state", "asks", "turns"]), { state: "exited", asks: [], turns: 1 });
});

test("Claude Code: a fork of a session with no log has none; a broken line naming the point doesn't stop the copy", async (t) => {
  const empty = mkdtempSync(join(tmpdir(), "sheepy-chat-home-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const none = chat(t, "claude", { answers: READY }, { home: empty, args: ["--resume", SESSION, "--fork", "1"] });
  await none.event("ready", (e) => e.t === "ready");
  assert.equal(await none.stop(), 0);
  assert.deepEqual(none.events("ready"), [{ t: "ready", session: null, log: null, model: null }]);

  const records = [firstMessages[2], firstMessages[3], { type: "user", uuid: "u2", message: { role: "user", content: "and the docs" } }];
  const { home, log } = homeWith(t, records);
  const lines = readFileSync(log, "utf8").split("\n");
  // A line cut short where Claude Code was stopped mid-write, then the conversation going on.
  writeFileSync(log, [lines[0], '{"type":"assistant","uuid":"a1","message":{"role"', lines[1], lines[2], ""].join("\n"));
  const s = chat(t, "claude", { answers: READY }, { home, args: ["--resume", SESSION, "--fork", "1", "--fork-at", "a1"] });
  await s.event("ready", (e) => e.t === "ready");
  assert.equal(await s.stop(), 0);
  const copy = s.state().log;
  assert.equal(copy, join(s.folder, `${SESSION}.jsonl`));
  assert.equal(readFileSync(copy, "utf8"), [lines[0], '{"type":"assistant","uuid":"a1","message":{"role"', lines[1], ""].join("\n"), "through the record itself");
});

// ---------------------------------------------------------------- Codex

// Codex's notifications and requests (its protocol's shapes).
const note = (method, params) => ({ method, params });
const ask = (id, method, params) => ({ id, method, params });
const turnStarted = (id) => note("turn/started", { threadId: "thread-1", turn: { id, items: [], status: "inProgress" } });
const turnCompleted = (id, status = "completed", error = null) => note("turn/completed", { threadId: "thread-1", turn: { id, items: [], status, error } });
const THREAD_READY = [
  { t: "ready", session: "thread-1", log: "/srv/codex/rollout-thread-1.jsonl", model: "gpt-5.5", effort: "medium", mode: "on-request" },
  { t: "session", session: "thread-1", log: "/srv/codex/rollout-thread-1.jsonl", model: "gpt-5.5" },
];
// What the helper sends Codex as it starts: initialize, initialized, a thread, and its MCP servers.
const opening = (cwd) => [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "sheepy", version: "1" } } },
  { jsonrpc: "2.0", method: "initialized" },
  { jsonrpc: "2.0", id: 2, method: "thread/start", params: { cwd } },
  { jsonrpc: "2.0", id: 3, method: "mcpServerStatus/list", params: { detail: "toolsAndAuthOnly", threadId: "thread-1" } },
];

test("Codex: a message sent during a turn waits for the next, and turns take the model, effort and images Sheepy chose", async (t) => {
  const s = chat(t, "codex", { reactions: [
    // Codex names a thread as its first turn starts.
    { on: { method: "turn/start" }, say: [turnStarted("T1"), note("thread/name/updated", { threadId: "thread-1", threadName: "Flaky checkout test" })] },
    { on: { method: "turn/interrupt" }, say: [turnCompleted("T1", "interrupted")] },
    { on: { method: "turn/start" }, say: [turnStarted("T2"), turnCompleted("T2")] },
  ] });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "model", model: "gpt-5.4" });
  await s.command({ c: "effort", effort: "high" });
  await s.command({ c: "send", text: "Fix the flaky checkout test", images: [{ ext: "png", data: "aGVsbG8=" }] });
  await until("the turn under way (Codex's name for it comes after)", () => s.state()?.title === "Flaky checkout test");
  await s.command({ c: "send", text: "and the docs" });
  await s.event("the queue", (e) => e.t === "queue");
  await s.command({ c: "interrupt" });
  await until("both turns' ends", () => s.state()?.turns === 2);
  assert.equal(await s.stop(), 0);
  const images = readdirSync(join(s.folder, "images"));
  assert.equal(images.length, 1);
  assert.match(images[0], /^\d+-0\.png$/);
  assert.equal(readFileSync(join(s.folder, "images", images[0]), "utf8"), "hello");
  assert.deepEqual(s.requests(), [
    ...opening(s.root),
    { jsonrpc: "2.0", id: 4, method: "turn/start", params: { threadId: "thread-1", model: "gpt-5.4", effort: "high",
      input: [{ type: "text", text: "Fix the flaky checkout test" }, { type: "localImage", path: join(s.folder, "images", images[0]) }] } },
    { jsonrpc: "2.0", id: 5, method: "turn/interrupt", params: { threadId: "thread-1", turnId: "T1" } },
    { jsonrpc: "2.0", id: 6, method: "turn/start", params: { threadId: "thread-1", model: "gpt-5.4", effort: "high", input: [{ type: "text", text: "and the docs" }] } },
  ]);
  assert.deepEqual(s.events("ready", "session", "mcp", "queue", "error"), [
    ...THREAD_READY,
    { t: "mcp", servers: [] },
    { t: "queue", texts: ["and the docs"] },
    { t: "queue", texts: [] },
  ]);
  assert.deepEqual(pick(s.state(), ["state", "model", "effort", "title", "turns", "queued", "stopped"]),
    { state: "exited", model: "gpt-5.4", effort: "high", title: "Flaky checkout test", turns: 2, queued: 0, stopped: false },
    "the queued message's turn is new work, not stopped");
  assert.equal(s.state().named, false, "Codex's own name for the thread: not one the person gave here");
});

test("Codex: a turn it ends as interrupted without Sheepy asking (stopped from another client) is marked stopped", async (t) => {
  const s = chat(t, "codex", { reactions: [{ on: { method: "turn/start" }, say: [turnStarted("T1"), turnCompleted("T1", "interrupted")] }] });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: "Fix the flaky checkout test" });
  await until("the turn's end", () => s.state()?.turns === 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.requests().slice(4).map((r) => r.method), ["turn/start"], "Sheepy sent no interrupt");
  assert.deepEqual(pick(s.state(), ["state", "turns", "stopped"]), { state: "exited", turns: 1, stopped: true });
});

test("Codex: its questions answered in the shape each kind takes; one answered of several still waits; a failed turn is said", async (t) => {
  const change = { type: "fileChange", id: "item-3", status: "inProgress",
    changes: [{ path: "/srv/shop/src/cart.js", kind: { type: "update", move_path: null }, diff: "@@" }, { path: "/srv/shop/README.md", kind: { type: "add" }, diff: "+" }] };
  const form = { type: "object", properties: { team: { type: "string" } }, required: ["team"] };
  const asks = [
    ask(90, "item/fileChange/requestApproval", { threadId: "thread-1", turnId: "T1", itemId: "item-3", startedAtMs: 1 }),
    ask(91, "item/commandExecution/requestApproval", { threadId: "thread-1", turnId: "T1", itemId: "item-5", startedAtMs: 2, command: "make deploy", cwd: "/srv/shop", reason: "Deploys to production" }),
    ask(92, "mcpServer/elicitation/request", { threadId: "thread-1", turnId: "T1", serverName: "linear", mode: "form", message: "Which team should own it?", requestedSchema: form }),
    ask(93, "item/tool/requestUserInput", { threadId: "thread-1", turnId: "T1", itemId: "item-4", isBlocking: true,
      questions: [{ id: "size", header: "Size", question: "Which size?", isOther: false, isSecret: false, options: [{ label: "S", description: "small" }] }] }),
  ];
  const sizes = { answers: { size: { answers: ["S"] } } };
  const failed = { message: "stream disconnected before completion", additionalDetails: null };
  const s = chat(t, "codex", { reactions: [
    { on: { method: "turn/start" }, say: [turnStarted("T1"), note("item/started", { threadId: "thread-1", turnId: "T1", item: change }), ...asks] },
    { on: { id: 93, result: sizes }, say: [turnCompleted("T1", "failed", failed)] },
  ] });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: "Ship it" });
  await until("four questions in the state", () => s.state()?.asks.length === 4);
  assert.ok(asked(s.state(), s.state().input_at), JSON.stringify(s.state().asks));
  // Written into the state together with "waiting" (and the send's "working" before the turn is asked for).
  assert.deepEqual(pick(s.state(), ["state", "asks"]), { state: "waiting", asks: [
    { id: 90, text: "Edit: cart.js, README.md", kind: "permission" },
    { id: 91, text: "Wants to run make deploy", kind: "permission" },
    { id: 92, text: "Which team should own it?", kind: "question" },
    { id: 93, text: "Which size?", kind: "question" },
  ] });
  await s.command({ c: "answer", id: 90, behavior: "allow", decision: "acceptForSession" });
  await until("the answer's state", () => s.state()?.asks.length === 3);
  assert.deepEqual(pick(s.state(), ["state", "asks"]), { state: "waiting", asks: [
    { id: 91, text: "Wants to run make deploy", kind: "permission" }, { id: 92, text: "Which team should own it?", kind: "question" }, { id: 93, text: "Which size?", kind: "question" },
  ] }, "one answered, three still open: waiting");
  await s.command({ c: "answer", id: 91, behavior: "deny", decision: "decline" });
  await s.command({ c: "answer", id: 92, behavior: "allow", result: { action: "accept", content: { team: "Payments" } } });
  await s.command({ c: "answer", id: 93, behavior: "allow", result: sizes });
  await until("the turn's end", () => s.state()?.turns === 1);
  await s.command({ c: "answer", id: 90, behavior: "allow", decision: "accept" });
  await s.event("the second answer refused", (e) => e.t === "error" && e.text.startsWith("that"));
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.requests().filter((r) => !r.method), [
    { jsonrpc: "2.0", id: 90, result: { decision: "acceptForSession" } },
    { jsonrpc: "2.0", id: 91, result: { decision: "decline" } },
    { jsonrpc: "2.0", id: 92, result: { action: "accept", content: { team: "Payments" } } },
    { jsonrpc: "2.0", id: 93, result: sizes },
  ], "an approval takes Sheepy's decision, a question or an MCP server's form the answer Sheepy made");
  assert.deepEqual(s.events("ask", "asked"), [
    { t: "ask", id: 90, tool: "Edit", kind: "item/fileChange/requestApproval", input: { ...asks[0].params, files: ["/srv/shop/src/cart.js", "/srv/shop/README.md"] }, reason: null, blocking: true },
    { t: "ask", id: 91, tool: "Bash", kind: "item/commandExecution/requestApproval", input: asks[1].params, reason: "Deploys to production", blocking: true },
    { t: "ask", id: 92, tool: "Question", kind: "mcpServer/elicitation/request", input: asks[2].params, reason: null, blocking: true },
    { t: "ask", id: 93, tool: "AskUserQuestion", kind: "item/tool/requestUserInput", input: asks[3].params, reason: null, blocking: true },
    { t: "asked", id: 90, behavior: "allow" },
    { t: "asked", id: 91, behavior: "deny" },
    { t: "asked", id: 92, behavior: "allow" },
    { t: "asked", id: 93, behavior: "allow" },
  ]);
  assert.deepEqual(s.events("error"), [
    { t: "error", text: "stream disconnected before completion" },
    { t: "error", text: "that question was already answered" },
  ], "the failed turn's reason, then the answer to a question already answered");
  assert.deepEqual(pick(s.state(), ["state", "asks", "turns", "title"]), { state: "exited", asks: [], turns: 1, title: "Ship it" },
    "a thread Codex hasn't named has its first message as its title");
});

test("Codex: /mcp's list in the window's words, a refused one said, and a reconnect lists them again", async (t) => {
  const server = (name, more) => ({ name, tools: {}, resources: [], resourceTemplates: [], authStatus: "unsupported", ...more });
  const s = chat(t, "codex", { answers: { "mcpServerStatus/list": [
    { result: { data: [
      server("github", { runtimeStatus: "connected", authStatus: "oAuth", tools: { search: {}, create_issue: {} } }),
      server("linear", { authStatus: "notLoggedIn", pluginId: "linear@openai-curated" }),
      server("sentry", { runtimeStatus: "failed", toolsError: "spawn sentry-mcp ENOENT" }),
      server("figma", { runtimeStatus: "authenticationRequired" }),
      server("notes", { runtimeStatus: "cancelled" }),
      server("old", { runtimeStatus: "disabled" }),
      server("plain", {}),
    ], nextCursor: null } },
    { error: { code: -32603, message: "MCP manager not ready" } },
    { result: { data: [server("github", { runtimeStatus: "connected" })], nextCursor: null } },
  ] } });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "mcp" });
  await s.event("the refusal", (e) => e.t === "mcp" && e.error);
  await s.command({ c: "mcp_reconnect", name: "github" });
  await until("the list again", () => s.events("mcp").length === 3);
  assert.equal(await s.stop(), 0);
  const list = { jsonrpc: "2.0", method: "mcpServerStatus/list", params: { detail: "toolsAndAuthOnly", threadId: "thread-1" } };
  assert.deepEqual(s.requests(), [...opening(s.root), { ...list, id: 4 }, { jsonrpc: "2.0", id: 5, method: "config/mcpServer/reload", params: null }, { ...list, id: 6 }],
    "Codex reloads its servers all together");
  const shown = (name, status, more = {}) => ({ name, status, scope: null, tools: 0, error: null, ...more });
  assert.deepEqual(s.events("mcp"), [
    { t: "mcp", servers: [
      shown("github", "connected", { tools: 2 }),
      shown("linear", "needs-auth", { scope: "plugin" }),
      shown("sentry", "failed", { error: "spawn sentry-mcp ENOENT" }),
      shown("figma", "needs-auth"),
      shown("notes", "failed"),
      shown("old", "disabled"),
      shown("plain", "unknown"),
    ] },
    { t: "mcp", error: "MCP manager not ready" },
    { t: "mcp", servers: [shown("github", "connected")] },
  ]);
});

test("Codex: /compact runs as a turn of its own, other slash commands are said to be unavailable, a refused turn is said, and no turn isn't interrupted", async (t) => {
  // A compaction as Codex 0.178's schema has it (no recording has one): thread/compact/start's
  // answer is {}, and the work is a turn with a contextCompaction item (ThreadItem); the schema
  // calls a manual /compact "the current active turn" (CodexErrorInfo).
  const compaction = { type: "contextCompaction", id: "item-1" };
  const s = chat(t, "codex", {
    // A turn Codex refuses. The message is illustrative: no recording has one, and the helper says whatever Codex does.
    // The helper's probe after /compact, answered with Codex 0.178's words (turn_processor.rs:1362-1385)
    // for the compaction's turn, here over before the answer comes.
    answers: { "turn/start": [{ error: { code: -32600, message: "turn/start was refused" } }],
      "turn/steer": [{ error: { code: -32600, message: "expected active turn id `sheepy-no-such-turn` but found `T1`" } }] },
    reactions: [{ on: { method: "thread/compact/start" }, say: [
      turnStarted("T1"),
      note("item/started", { threadId: "thread-1", turnId: "T1", item: compaction }),
      note("item/completed", { threadId: "thread-1", turnId: "T1", item: compaction }),
      turnCompleted("T1"),
    ] }],
  });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "interrupt" }); // no turn to interrupt: nothing to send
  await s.command({ c: "send", text: "/compact" });
  await until("the compaction's turn over", () => s.state()?.turns === 1);
  await s.command({ c: "send", text: "/review the diff" });
  await s.command({ c: "dance" });
  await s.command({ c: "send", text: "hi" });
  await s.event("the refused turn", (e) => e.t === "error" && e.text.startsWith("turn/start"));
  // Working before turn/start was asked for (#81), so the refusal's idle comes last and stays.
  await until("idle again after the refused turn", () => s.state()?.state === "idle");
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.requests().slice(4), [
    { jsonrpc: "2.0", id: 4, method: "thread/compact/start", params: { threadId: "thread-1" } },
    { jsonrpc: "2.0", id: 5, method: "turn/steer", params: { threadId: "thread-1", expectedTurnId: "sheepy-no-such-turn", input: [] } },
    { jsonrpc: "2.0", id: 6, method: "turn/start", params: { threadId: "thread-1", model: "gpt-5.5", input: [{ type: "text", text: "hi" }] } },
  ], "the probe right after /compact, which steers nothing");
  assert.deepEqual(s.events("error"), [
    { t: "error", text: "Codex's /review isn't available in Sheepy's chat: open the session in a terminal to use it." },
    { t: "error", text: "unknown command 'dance'" },
    { t: "error", text: "turn/start was refused" },
  ]);
  assert.deepEqual(pick(s.state(), ["state", "turns"]), { state: "exited", turns: 1 }, "the compaction's turn counted; the refused one not");
});

test("both agents: an MCP server still starting is asked about again, on its own, until it's up", async (t) => {
  // Claude Code's McpServerStatus (the Agent SDK's sdk.d.ts) and Codex's (its schema).
  const claude = chat(t, "claude", { answers: { ...READY, mcp_status: [
    { response: { mcpServers: [{ name: "github", status: "pending", scope: "user" }] } },
    { response: { mcpServers: [{ name: "github", status: "connected", scope: "user", tools: [{ name: "search" }] }] } },
  ] } });
  const server = (runtimeStatus, tools) => ({ name: "github", tools, resources: [], resourceTemplates: [], authStatus: "oAuth", runtimeStatus });
  const codex = chat(t, "codex", { answers: { "mcpServerStatus/list": [
    { result: { data: [server("starting", {})], nextCursor: null } },
    { result: { data: [server("connected", { search: {} })], nextCursor: null } },
  ] } });
  for (const s of [claude, codex]) await until("its second list", () => s.events("mcp").length === 2);
  assert.equal(await claude.stop(), 0);
  assert.equal(await codex.stop(), 0);
  assert.deepEqual(claude.requests().map((r) => r.request.subtype), ["initialize", "mcp_status", "mcp_status"]);
  assert.deepEqual(codex.requests().map((r) => r.method), ["initialize", "initialized", "thread/start", "mcpServerStatus/list", "mcpServerStatus/list"]);
  assert.deepEqual(claude.events("mcp"), [
    { t: "mcp", servers: [{ name: "github", status: "starting", scope: "user", tools: 0, error: null }] },
    { t: "mcp", servers: [{ name: "github", status: "connected", scope: "user", tools: 1, error: null }] },
  ]);
  assert.deepEqual(codex.events("mcp"), [
    { t: "mcp", servers: [{ name: "github", status: "starting", scope: null, tools: 0, error: null }] },
    { t: "mcp", servers: [{ name: "github", status: "connected", scope: null, tools: 1, error: null }] },
  ]);
});

// ---------------------------------------------------------------- Starting

test("the helper's usage, when it's started without what it needs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "sheepy-chat-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const done = spawnSync("python3", helperArgs(HELPER, [join(root, "agent"), "gemini", root, "gemini"]),
    { encoding: "utf8", timeout: RUN_LIMIT, env: { ...process.env, HOME: root, SHEEPY_SHELL_ENV: "0" } });
  assert.equal(done.status, 2);
  assert.deepEqual(readdirSync(root), [], "nothing made");
  assert.equal(done.stderr, "usage: sheepy_agent.py <dir> claude|codex <cwd> <program> [--resume id [--fork 1 [--fork-at p]]] [--model m] [--effort e] [--name n] [--hold 1]\n");
});

test("a session folder that isn't a folder: exited at once, saying why", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sheepy-chat-file-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const notFolder = join(root, "notes.txt");
  writeFileSync(notFolder, "");
  const s = chat(t, "codex", {}, { cwd: notFolder });
  assert.equal(await within(s.exited, EXIT_LIMIT, "the helper's exit"), 1);
  const why = `the helper stopped: [Errno 20] Not a directory: '${notFolder}'`;
  assert.deepEqual(s.events("error"), [{ t: "error", text: why }]);
  assert.deepEqual(pick(s.state(), ["state", "error"]), { state: "exited", error: why });
});

// ---------------------------------------------------------------- herdr-core

// What the helper tells herdr-core on its terminal (sheepy_agent.py:
// resume_report, status_report), read as herdr-core reads it: OSC 7577,
// `pid=..:time=..:argv=<base64>,..[:cwd=<base64>]:mac=..`, the mac the
// sha256 of what comes before it, ":" and the terminal's token (herdr-core's
// resume/protocol.rs); and OSC 7501, `state=..[:kind=..]:app=..`.
const TOKEN = "a-terminal-token";
const HERDR = { HC_TERMINAL_ID: "t7", OSC7577_TOKEN: TOKEN };

/** The OSC 7577 reports in `text`, each { pid, time, argv, cwd }, once its mac is checked. */
function resumeReports(text) {
  return [...text.matchAll(/\x1b\]7577;([^\x1b\x07]*)\x1b\\/g)].map(([, body]) => {
    const [, signed, mac] = body.match(/^(.*):mac=([0-9a-f]{64})$/);
    assert.equal(createHash("sha256").update(`${signed}:${TOKEN}`).digest("hex"), mac, "signed with the terminal's token");
    const f = Object.fromEntries(signed.split(":").map((kv) => kv.split(/=(.*)/s).slice(0, 2)));
    const words = (b) => Buffer.from(b, "base64").toString("utf8");
    return { pid: Number(f.pid), time: Number(f.time), argv: f.argv.split(",").map(words), cwd: f.cwd === undefined ? null : words(f.cwd) };
  });
}
/** The OSC 7501 reports in `text`. */
const statusReports = (text) => [...text.matchAll(/\x1b\]7501;([^\x1b\x07]*)\x1b\\/g)].map(([, body]) => body);
/** The latest report, once one says `word` in its command. */
const reportWith = (s, word) => until(`a report with ${word}`, () => resumeReports(s.terminal()).findLast((r) => r.argv.includes(word)));

test("herdr-core: the helper keeps a copy of itself and says how to start it again, as it started, then on its conversation with its model", async (t) => {
  const s = chat(t, "claude", { answers: READY, reactions: [{ on: { type: "user" }, say: [init(), reply("Found it."), result()] }] },
    { args: ["--effort", "high"], env: HERDR });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  const copy = join(s.folder, "helper.py");
  assert.equal(readFileSync(copy, "utf8"), readFileSync(HELPER, "utf8"), "its own source");
  assert.equal(statSync(copy).mode & 0o777, 0o600, "the person's alone");
  const start = ["python3", "-I", copy, s.folder, "claude", ".", s.program];
  const [first] = resumeReports(s.terminal());
  assert.ok(Math.abs(first.time - Date.now() / 1000) < 60, "its time is now");
  assert.deepEqual({ ...first, time: 0 }, { pid: s.pid, time: 0, argv: [...start, "--effort", "high"], cwd: s.root },
    "before its first message there's no conversation: started again, it's a new session, as it was");
  await s.command({ c: "send", text: "hi" });
  const later = await reportWith(s, SESSION);
  assert.deepEqual(later.argv, [...start, "--resume", SESSION, "--model", "claude-opus-5-5", "--effort", "high"],
    "its conversation, on the model Claude Code says it runs");
  assert.equal(readFileSync(s.program + ".token", "utf8"), "", "its agent doesn't get the token");
  await until("its turn's end", () => s.state()?.turns === 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(statusReports(s.terminal()), ["state=working:app=claude", "state=idle:app=claude", "state=working:app=claude", "state=idle:app=claude"],
    "starting, ready, the message's turn, its end; nothing once it has stopped");
});

test("herdr-core: waiting on the person is blocked, for a question or for leave to do something", async (t) => {
  const s = chat(t, "claude", { answers: READY, reactions: [
    { on: { type: "user" }, say: [init(), askOf("q1", "AskUserQuestion", { questions: [{ question: "Which one?" }] })] },
    { on: { type: "control_response", "response.request_id": "q1" }, say: [askOf("p1", "Bash", { command: "ls" })] },
    { on: { type: "control_response", "response.request_id": "p1" }, say: [result()] },
  ] }, { env: HERDR });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: "go" });
  await s.event("its question", (e) => e.t === "ask" && e.id === "q1");
  await s.command({ c: "answer", id: "q1", behavior: "allow", updatedInput: { answers: { "Which one?": "A" } } });
  await s.event("its ask to run a command", (e) => e.t === "ask" && e.id === "p1");
  await s.command({ c: "answer", id: "p1", behavior: "allow" });
  await until("its turn's end", () => s.state()?.turns === 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(statusReports(s.terminal()), [
    "state=working:app=claude", "state=idle:app=claude", "state=working:app=claude",
    "state=blocked:kind=question:app=claude", "state=working:app=claude",
    "state=blocked:kind=permission:app=claude", "state=working:app=claude", "state=idle:app=claude",
  ]);
});

test("herdr-core: started again as it said, from its copy, it goes on with the same conversation and counts its turns on", async (t) => {
  const plan = { answers: READY, reactions: [{ on: { type: "user" }, say: [init(), reply("Found it."), result()] }] };
  const s = chat(t, "claude", plan, { env: HERDR });
  await s.event("the MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "send", text: "hi" });
  await until("its first turn", () => s.state()?.turns === 1);
  const said = await reportWith(s, SESSION);
  // Lost as herdr-core loses it (its holder gone, its terminal hung up): then
  // herdr-core starts what it said, in its folder, in the same terminal.
  process.kill(s.pid, "SIGHUP");
  await within(s.exited, EXIT_LIMIT, "the lost helper's end");
  const copy = readFileSync(join(s.folder, "helper.py"), "utf8");
  const again = spawn(said.argv[0], said.argv.slice(1), {
    cwd: said.cwd, stdio: ["ignore", "pipe", "ignore"],
    env: { ...without(process.env, IN_HERDR), HOME: s.home, SHEEPY_SHELL_ENV: "0", PYTHONDONTWRITEBYTECODE: "1", ...PATIENCE_ENV, ...HERDR },
  });
  running.add(again);
  const written = [];
  again.stdout.on("data", (d) => written.push(d));
  const ended = new Promise((resolve) => again.on("exit", (code) => { running.delete(again); resolve(code); }));
  await until("the helper started again", () => s.state()?.pid === again.pid && s.state()?.state === "idle");
  const args = JSON.parse(readFileSync(s.program + ".args", "utf8"));
  assert.equal(args[args.indexOf("--resume") + 1], SESSION, "Claude Code resumes its conversation");
  assert.equal(s.state().session, SESSION);
  assert.equal(s.state().turns, 1, "its turns go on from the last one's");
  await until("its own report", () => resumeReports(Buffer.concat(written).toString("utf8")).length > 0);
  const [now] = resumeReports(Buffer.concat(written).toString("utf8"));
  assert.deepEqual({ ...now, time: 0 }, { ...said, pid: again.pid, time: 0 }, "the same command, from its new process");
  assert.equal(readFileSync(join(s.folder, "helper.py"), "utf8"), copy, "its copy as it was");
  await s.command({ c: "stop" });
  assert.equal(await within(ended, EXIT_LIMIT, "its exit"), 0);
});

test("herdr-core: Codex's thread is in its report at once, with the model and effort Codex says, and an effort chosen later", async (t) => {
  const s = chat(t, "codex", {}, { env: HERDR });
  const start = ["python3", "-I", join(s.folder, "helper.py"), s.folder, "codex", ".", s.program];
  const first = await reportWith(s, "thread-1");
  assert.deepEqual(first.argv, [...start, "--resume", "thread-1", "--model", "gpt-5.5", "--effort", "medium"]);
  await s.command({ c: "effort", effort: "high" });
  const later = await reportWith(s, "high");
  assert.deepEqual(later.argv, [...start, "--resume", "thread-1", "--model", "gpt-5.5", "--effort", "high"]);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(statusReports(s.terminal()), ["state=working:app=codex", "state=idle:app=codex"]);
});

test("herdr-core: outside its terminals the helper reports nothing", async (t) => {
  const s = chat(t, "claude", { answers: READY }, {});
  await s.event("the MCP servers", (e) => e.t === "mcp");
  assert.equal(await s.stop(), 0);
  assert.ok(existsSync(join(s.folder, "helper.py")), "its copy is kept all the same");
  assert.deepEqual([resumeReports(s.terminal()), statusReports(s.terminal())], [[], []]);
  assert.doesNotMatch(s.terminal(), /\x1b\]/, "nothing for herdr-core");
});

/** What the helper's function `name` gives for `args`. */
const withHelper = (name, ...args) => JSON.parse(execFileSync("python3", ["-I", "-c",
  `import json, sys\ng = {"__name__": "helper"}\nexec(open(sys.argv[1]).read(), g)\nprint(json.dumps(g[sys.argv[2]](*json.loads(sys.argv[3]))))`,
  HELPER, name, JSON.stringify(args)], { encoding: "utf8" }));

test("herdr-core: the command it's started again with, for each way it started", () => {
  const argv = (start, state) => withHelper("resume_argv", "/h/helper.py", "/h", "claude", "claude", start, state);
  const base = ["python3", "-I", "/h/helper.py", "/h", "claude", ".", "claude"];
  assert.deepEqual(argv({ "--name": "Brie Otter" }, { session: null }), [...base, "--name", "Brie Otter"], "a new session before its first message");
  assert.deepEqual(argv({ "--name": "Brie Otter" }, { session: "s-1", model: "opus" }), [...base, "--resume", "s-1", "--model", "opus", "--name", "Brie Otter"],
    "once it has its conversation (the name, kept in it, is no longer taken)");
  const fork = { "--resume": "p-1", "--fork": "1", "--fork-at": "m-9", "--name": "Fork" };
  assert.deepEqual(argv(fork, { session: null }), [...base, "--resume", "p-1", "--fork", "1", "--fork-at", "m-9", "--name", "Fork"],
    "a fork before its first message: forked again");
  assert.deepEqual(argv(fork, { session: "f-1" }), [...base, "--resume", "f-1", "--name", "Fork"], "a fork with its own conversation is no longer one");
  assert.deepEqual(argv({ "--resume": "s-1", "--model": "opus", "--effort": "low" }, { session: "s-1", model: "sonnet", effort: null }),
    [...base, "--resume", "s-1", "--model", "sonnet", "--effort", "low"], "the model it has now");
});

test("herdr-core: a report herdr-core would refuse isn't sent (it would take back the one before)", () => {
  const report = (argv, cwd = "/srv/shop") => withHelper("resume_report", 7, 1795543200, argv, cwd, "tok");
  const ok = report(["python3", "-I", "/h/helper.py"]);
  const body = "pid=7:time=1795543200:argv=cHl0aG9uMw==,LUk=,L2gvaGVscGVyLnB5:cwd=L3Nydi9zaG9w";
  assert.equal(ok, `\x1b]7577;${body}:mac=${createHash("sha256").update(`${body}:tok`).digest("hex")}\x1b\\`);
  assert.equal(report(["python3", ...Array(64).fill("a")]), null, "over 64 arguments");
  assert.equal(report(["python3", "a\nb"]), null, "a control character");
  assert.equal(report(["python3", "a\u0085b"]), null, "a C1 control character");
  assert.equal(report(["python3"], "/srv/a\tb"), null, "one in its folder");
  assert.equal(report(["python3", "x".repeat(6200)]), null, "over 8192 bytes");
  assert.equal(report([]), null, "no command");
});
