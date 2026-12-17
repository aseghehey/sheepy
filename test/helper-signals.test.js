// The helper (src-tauri/src/sheepy_agent.py) against stand-ins for Claude
// Code and Codex that replay their protocols, as recorded from the real
// ones: what its state says for notifications. When a session is idle
// with nothing left to do, which questions block, work still running in
// the background, messages queued, and the person stopping it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;

// Claude Code: answers initialize, then for each message plays the next
// script: lines out, a wait (ms), or "answer" (until Sheepy answers a question).
const CLAUDE = `#!/usr/bin/env python3
import json, os, sys, time
base = sys.argv[0]
open(base + ".env", "w").write(os.environ.get("CLAUDE_CODE_SDK_READS_SESSION_STATE", "unset"))
scripts = json.load(open(base + ".script"))
seen = open(base + ".requests", "a")
def out(o): print(json.dumps(o), flush=True)
lines = iter(sys.stdin)
for line in lines:
    seen.write(line); seen.flush()
    m = json.loads(line)
    if m.get("type") == "control_request" and m["request"].get("subtype") == "initialize":
        out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": {}}})
    elif m.get("type") == "user" and scripts:
        for step in scripts.pop(0):
            if isinstance(step, (int, float)):
                time.sleep(step / 1000)
            elif step == "answer":
                for l in lines:
                    seen.write(l); seen.flush()
                    if json.loads(l).get("type") == "control_response":
                        break
            else:
                out(step)
`;

// Codex's app-server: answers initialize and the thread, then plays a
// script for each turn/start.
const CODEX = `#!/usr/bin/env python3
import json, sys, time
base = sys.argv[0]
scripts = json.load(open(base + ".script"))
seen = open(base + ".requests", "a")
def out(o): print(json.dumps(o), flush=True)
for line in sys.stdin:
    seen.write(line); seen.flush()
    m = json.loads(line)
    if "id" not in m or "method" not in m:
        continue
    if m["method"] == "thread/start":
        out({"jsonrpc": "2.0", "id": m["id"], "result": {"thread": {"id": "main", "path": "/tmp/rollout.jsonl"}, "model": "gpt"}})
    elif m["method"] == "turn/start":
        out({"jsonrpc": "2.0", "id": m["id"], "result": {"turn": {"id": "T1"}}})
        for step in (scripts.pop(0) if scripts else []):
            if isinstance(step, (int, float)):
                time.sleep(step / 1000)
            else:
                out(step)
    else:
        out({"jsonrpc": "2.0", "id": m["id"], "result": {}})
`;

const sys = (subtype, more = {}) => ({ type: "system", subtype, ...more });
const state = (s) => sys("session_state_changed", { state: s });
const tasks = (...types) => sys("background_tasks_changed", { tasks: types.map((task_type, i) => ({ task_id: `t${i}`, task_type, description: "x", start_time: 1000 + i })) });
const said = (text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const result = (more = {}) => ({ type: "result", subtype: "success", is_error: false, ...more });
const askOf = (id, tool_name, input, more = {}) => ({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name, input, tool_use_id: "u1", ...more } });
const note = (method, params) => ({ jsonrpc: "2.0", method, params });

/**
 * Runs the helper on a stand-in playing `scripts` (one per message), sends
 * `commands` (each after `gap` ms), and records every change of the state's
 * notification fields. Returns { states, events, dir, program }.
 */
async function run(agent, scripts, commands, { gap = 300, settle = 600 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `sheepy-signals-${agent}-`));
  const program = join(dir, agent);
  writeFileSync(program, agent === "claude" ? CLAUDE : CODEX);
  writeFileSync(program + ".script", JSON.stringify(scripts));
  chmodSync(program, 0o755);
  const home = join(dir, "agent");
  const p = spawn("python3", [HELPER, home, agent, dir, program], { stdio: "ignore" });
  const states = [];
  let last = "";
  const look = () => {
    try {
      const s = JSON.parse(readFileSync(join(home, "state"), "utf8"));
      const pick = { state: s.state, turns: s.turns, asks: s.asks, background: (s.background ?? []).map((b) => b.kind), queued: s.queued, stopped: s.stopped, input_at: s.input_at, state_at: s.state_at, reply: s.reply, failed: s.failed?.text ?? null };
      const key = JSON.stringify({ ...pick, input_at: Boolean(pick.input_at), state_at: undefined });
      if (key !== last) { last = key; states.push(pick); }
    } catch { /* not written yet, or mid-write */ }
  };
  const poll = setInterval(look, 10);
  const deadline = Date.now() + 5000;
  while (!(states.at(-1)?.state === "idle") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  let n = 0;
  for (const c of commands) {
    writeFileSync(join(home, "inbox", `${String(++n).padStart(4, "0")}.json`), JSON.stringify(c));
    await new Promise((r) => setTimeout(r, gap));
  }
  await new Promise((r) => setTimeout(r, settle));
  clearInterval(poll);
  look();
  p.kill();
  const events = readFileSync(join(home, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { states, events, dir, program };
}
// Its states in order, from its own status events (every change, however quick).
const words = (events) => events.filter((e) => e.t === "status").map((e) => e.state).filter((s) => s !== "starting");
const send = (text = "go") => ({ c: "send", text });

test("Claude Code is asked for its session state, as its Agent SDK asks", async () => {
  const { program } = await run("claude", [], [], { settle: 100 });
  assert.equal(readFileSync(program + ".env", "utf8"), "1");
});

test("Claude Code: a turn ending while a sub-agent runs isn't idle; idle is when it says so", async () => {
  // As recorded: results come while its sub-agent runs; idle once, at the end.
  const { states, events } = await run("claude", [[
    state("running"), tasks("local_agent"), said("started"), result(), 80,
    result(), 80, tasks(), said("all done"), result(), state("idle"),
  ]], [send()]);
  assert.deepEqual(words(events), ["idle", "working", "idle"], "no idle in between");
  const end = states.at(-1);
  assert.equal(end.turns, 1, "one finished turn, not three");
  assert.deepEqual(end.background, []);
  assert.ok(states.some((s) => s.state === "working" && s.background.includes("agent")), "the sub-agent was running");
});

test("Claude Code: idle while a background command still runs, then a turn of its own when it ends", async () => {
  // As recorded: idle at once with the command running; it wakes when it's done.
  const { states, events } = await run("claude", [[
    state("running"), tasks("local_bash"), said("started"), 80, result(), state("idle"), 150,
    tasks(), state("running"), said("all done"), 80, result(), state("idle"),
  ]], [send()]);
  assert.deepEqual(words(events), ["idle", "working", "idle", "working", "idle"]);
  const pause = states.find((s) => s.state === "idle" && s.turns === 1);
  assert.deepEqual(pause.background, ["command"], "idle, with a command still running");
  assert.deepEqual(states.at(-1).background, []);
  assert.equal(states.at(-1).turns, 2);
});

test("Claude Code without session state (an older one): a turn's end is idle, as before", async () => {
  const { states, events } = await run("claude", [[said("hi"), 100, result()]], [send()]);
  assert.deepEqual(words(events), ["idle", "working", "idle"]);
  assert.equal(states.at(-1).turns, 1);
});

test("Claude Code's question: waiting, with the question in the state; answered, gone", async () => {
  const q = { questions: [{ question: "Tea or coffee?", header: "Drink", options: [{ label: "Tea" }, { label: "Coffee" }] }] };
  const { states, events } = await run("claude", [[
    state("running"), askOf("r1", "AskUserQuestion", q, { requires_user_interaction: true }), state("requires_action"), "answer",
    state("running"), said("Tea it is"), result(), state("idle"),
  ]], [send(), { c: "answer", id: "r1", behavior: "allow", updatedInput: q }]);
  const waiting = states.find((s) => s.state === "waiting");
  assert.deepEqual(waiting.asks, [{ id: "r1", text: "Tea or coffee?" }]);
  assert.deepEqual(states.at(-1).asks, []);
  assert.equal(states.at(-1).state, "idle");
  assert.equal(events.find((e) => e.t === "ask").blocking, true);
  const answered = states.filter((s) => s.input_at).map((s) => s.input_at);
  assert.ok(answered.at(-1) > answered[0], "answering is the person's word too");
});

test("Claude Code: a question it doesn't wait for isn't waiting; a withdrawn one goes", async () => {
  const { states, events } = await run("claude", [[
    state("running"), askOf("r1", "Bash", { command: "rm -rf build" }, { non_blocking: true }), 80,
    askOf("r2", "Bash", { command: "npm publish" }), 80,
    { type: "control_cancel_request", request_id: "r2" }, 80, said("ok"), 80, result(), state("idle"),
  ]], [send()]);
  assert.equal(events.find((e) => e.t === "ask" && e.id === "r1").blocking, false);
  assert.ok(!states.some((s) => s.asks.some((a) => a.id === "r1")), "not one to notify about");
  assert.deepEqual(states.find((s) => s.state === "waiting").asks, [{ id: "r2", text: "Wants to run npm publish" }]);
  assert.ok(events.some((e) => e.t === "asked" && e.id === "r2" && e.cancelled));
  assert.deepEqual(words(events), ["idle", "working", "waiting", "working", "idle"]);
});

test("Claude Code: the person stopping it is kept until their next message; queued messages counted", async () => {
  const { states } = await run("claude", [
    [state("running"), said("working on it"), 400, result({ subtype: "error_during_execution", is_error: false, queued_turn_count: 1 }), state("idle")],
    [state("running"), said("done"), result({ queued_turn_count: 0 }), state("idle")],
  ], [send(), { c: "interrupt" }, send("again")], { gap: 500 });
  const stopped = states.find((s) => s.stopped);
  assert.ok(stopped, "stopped by the person");
  assert.ok(states.some((s) => s.queued === 1));
  const end = states.at(-1);
  assert.equal(end.stopped, false, "a new message is new work");
  assert.equal(end.queued, 0);
});

test("Codex: a retried error isn't an error; a final one is", async () => {
  const { events } = await run("codex", [[
    note("turn/started", { threadId: "main", turn: { id: "T1" } }),
    note("error", { threadId: "main", turnId: "T1", willRetry: true, error: { message: "stream disconnected, retrying" } }),
    note("error", { threadId: "main", turnId: "T1", willRetry: false, error: { message: "usage limit reached" } }),
    note("turn/completed", { threadId: "main", turn: { id: "T1", status: "failed", error: { message: "usage limit reached" } } }),
  ]], [send()]);
  const errors = events.filter((e) => e.t === "error").map((e) => e.text);
  assert.ok(!errors.some((t) => t.includes("retrying")), "retried: not one");
  assert.ok(errors.includes("usage limit reached"));
});

test("Codex: a withdrawn question goes, and a turn that ended stays idle", async () => {
  const ask = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
  const { states, events } = await run("codex", [[
    note("turn/started", { threadId: "main", turn: { id: "T1" } }),
    ask(90, "item/commandExecution/requestApproval", { threadId: "main", turnId: "T1", itemId: "i1", command: "make deploy" }), 80,
    note("serverRequest/resolved", { threadId: "main", requestId: 90 }), 80,
    ask(91, "item/tool/requestUserInput", { threadId: "main", turnId: "T1", itemId: "i2", isBlocking: false, questions: [{ id: "q", header: "h", question: "Any notes?" }] }), 80,
    ask(92, "item/fileChange/requestApproval", { threadId: "main", turnId: "T1", itemId: "i3" }), 80,
    note("turn/completed", { threadId: "main", turn: { id: "T1", status: "completed" } }),
    note("serverRequest/resolved", { threadId: "main", requestId: 92 }),
  ]], [send()]);
  assert.deepEqual(states.find((s) => s.state === "waiting").asks, [{ id: 90, text: "Wants to run make deploy" }]);
  assert.ok(events.some((e) => e.t === "asked" && e.id === 90 && e.cancelled));
  assert.equal(events.find((e) => e.t === "ask" && e.id === 91).blocking, false);
  assert.ok(!states.some((s) => s.asks.some((a) => a.id === 91)), "one it goes on without isn't asked");
  const end = states.at(-1);
  assert.equal(end.state, "idle", "resolved after the turn ended: still idle, not working");
  assert.deepEqual(end.asks, []);
});

test("Codex: a sub-agent's thread is background work, not this session's turns", async () => {
  const { states } = await run("codex", [[
    note("turn/started", { threadId: "main", turn: { id: "T1" } }),
    note("turn/started", { threadId: "sub-1", turn: { id: "S1" } }),
    note("turn/completed", { threadId: "main", turn: { id: "T1", status: "completed" } }), 150,
    note("turn/completed", { threadId: "sub-1", turn: { id: "S1", status: "completed" } }),
  ]], [send()]);
  const pause = states.find((s) => s.state === "idle" && s.turns === 1 && s.background.length);
  assert.deepEqual(pause?.background, ["agent"], "idle, its sub-agent still at work");
  const end = states.at(-1);
  assert.deepEqual(end.background, []);
  assert.equal(end.turns, 1, "the sub-agent's turn isn't one of this session's");
});

test("Codex: an interrupted turn is stopped; the next message clears it", async () => {
  const { states } = await run("codex", [
    [note("turn/started", { threadId: "main", turn: { id: "T1" } }), 300, note("turn/completed", { threadId: "main", turn: { id: "T1", status: "interrupted" } })],
    [note("turn/started", { threadId: "main", turn: { id: "T2" } }), note("turn/completed", { threadId: "main", turn: { id: "T2", status: "completed" } })],
  ], [send(), { c: "interrupt" }, send("again")], { gap: 500 });
  assert.ok(states.some((s) => s.state === "idle" && s.stopped));
  assert.equal(states.at(-1).stopped, false);
  assert.equal(states.at(-1).turns, 2);
});

test("what a question is about, in a line, for any kind of question", async () => {
  const { execFileSync } = await import("node:child_process");
  const cases = [
    ["AskUserQuestion", { questions: [{ question: "Tea\n or   coffee?" }] }, null, "Tea or coffee?"],
    ["ExitPlanMode", { plan: "# Plan\n..." }, null, "A plan is ready for review"],
    ["Question", { message: "Pick a region" }, null, "Pick a region"],
    ["Bash", { command: ["git", "push"] }, null, "Wants to run git push"],
    ["Edit", { files: ["/srv/shop/a.js", "/srv/shop/b.js", "/srv/shop/c.js", "/srv/shop/d.js"] }, null, "Edit: a.js, b.js, c.js"],
    ["Write", { file_path: "/srv/shop/x.md", content: "lots" }, null, "Write: /srv/shop/x.md"],
    ["Permissions", { permissions: {} }, "needs network access", "needs network access"],
    ["mcp__x__y", {}, null, "Wants to use mcp__x__y"],
    [null, "not a dict", null, "Wants to use a tool"],
  ];
  const py = `import json, sys; sys.path.insert(0, ${JSON.stringify(HELPER.replace(/\/[^/]+$/, ""))})
from sheepy_agent import ask_text
for tool, inp, reason in json.loads(sys.argv[1]): print(ask_text(tool, inp, reason))`;
  const out = execFileSync("python3", ["-c", py, JSON.stringify(cases.map(([a, b, c]) => [a, b, c]))], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } }).trimEnd().split("\n");
  assert.deepEqual(out, cases.map((c) => c[3]));
  const long = execFileSync("python3", ["-c", py, JSON.stringify([["Bash", { command: "x".repeat(500) }, null]])], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } }).trim();
  assert.equal([...long].length, 200, "cut to a notification's length");
  assert.ok(long.endsWith("…"));
});

test("Claude Code: the first line of its last answer (not a sub-agent's), and a failed turn, until the next message", async () => {
  const sub = { type: "assistant", parent_tool_use_id: "u9", message: { content: [{ type: "text", text: "sub-agent words" }] } };
  const { states } = await run("claude", [
    [state("running"), said("Looking."), sub, said("## Done\n\nAll 12 tests pass.\nMore below."), 80, result(), state("idle")],
    [state("running"), 80, result({ subtype: "error_during_execution", is_error: true, result: "API error: overloaded" }), state("idle")],
    [state("running"), said("Fine now."), 80, result(), state("idle")],
  ], [send(), send("again"), send("third")], { gap: 600 });
  const firstIdle = states.find((s) => s.state === "idle" && s.turns === 1);
  assert.equal(firstIdle.reply, "Done", "its first line, without the heading's marks");
  assert.ok(states.some((s) => s.failed === "API error: overloaded"));
  const end = states.at(-1);
  assert.equal(end.failed, null, "a new message clears it");
  assert.equal(end.reply, "Fine now.");
});

test("Codex: the first line of its last answer, and a failed turn", async () => {
  const { states } = await run("codex", [[
    note("turn/started", { threadId: "main", turn: { id: "T1" } }),
    note("item/completed", { threadId: "sub-1", item: { type: "agentMessage", id: "x", text: "a sub-agent's" } }),
    note("item/completed", { threadId: "main", item: { type: "agentMessage", id: "a", text: "\nShipped the fix.\nDetails…" } }), 80,
    note("turn/completed", { threadId: "main", turn: { id: "T1", status: "failed", error: { message: "context window exceeded" } } }),
  ]], [send()]);
  const end = states.at(-1);
  assert.equal(end.reply, "Shipped the fix.");
  assert.equal(end.failed, "context window exceeded");
});
