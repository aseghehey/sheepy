// A chat's helper (src-tauri/src/sheepy_agent.py) run against a stand-in for
// its agent, as Sheepy runs it: what the tests of each agent's part of it
// share.
import { after } from "node:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER, helperArgs } from "./python.js";
import { PATIENCE_ENV, jsonLines, until } from "./patience.js";

// The helper's exit once it's told to stop, from when Sheepy tells it: Sheepy
// gives up on it after 20 s (agentd.rs), so it has to be over by then.
export const EXIT_LIMIT = 20_000;

/** `promise`, or a failure saying what didn't happen within `ms`. */
export function within(promise, ms, what) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} didn't happen within ${ms / 1000} s`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// What herdr-core gives each of its terminals: the helper reports to it
// only there. A test's own run (in a herdr-core terminal, say) gives none.
export const IN_HERDR = ["HC_TERMINAL_ID", "OSC7577_TOKEN"];
export const without = (env, keys) => Object.fromEntries(Object.entries(env).filter(([k]) => !keys.includes(k)));

// The helpers these tests started that are still running (a test that
// failed before stopping its own): ended when the tests are done.
export const running = new Set();
after(() => {
  for (const p of running) p.kill();
});

const readLines = (file) => (existsSync(file) ? jsonLines(readFileSync(file, "utf8")) : []);

/**
 * `chat(t, agent, plan, options)`, for agents whose stand-in programs are
 * `standIns` (by agent): the helper started on `agent`'s, following `plan`, in a
 * temporary home (`home`, or a new one) with the shell's environment off,
 * run as Sheepy runs it, with `env` besides (or by `launch`, the arguments
 * of python3 for the helper's own arguments); its folder is removed when
 * test `t` is done. `terminal()`: what it wrote on its terminal so far.
 */
export const chatWith = (standIns) => function chat(t, agent, plan, { args = [], home, cwd, env = {}, folder: inFolder, launch } = {}) {
  // Resolved: on macOS the temporary folder is a link (/var to /private/var),
  // and what the helper reports is where it really runs.
  const root = realpathSync(mkdtempSync(join(tmpdir(), `sheepy-chat-${agent}-`)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = join(root, agent);
  writeFileSync(program, standIns[agent]);
  chmodSync(program, 0o755);
  writeFileSync(program + ".plan", JSON.stringify(plan));
  if (!home) {
    home = join(root, "home");
    mkdirSync(home);
  }
  const folder = inFolder ?? join(root, "agent");
  const helperArgv = [folder, agent, cwd ?? root, program, ...args];
  const p = spawn("python3", launch ? launch(helperArgv) : helperArgs(HELPER, helperArgv), {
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
};

// What the tests compare of a state: the fields a test is about; its
// questions without when each was asked (asked below), which varies.
export const pick = (state, keys) => Object.fromEntries(keys.map((k) => [k, k === "asks" ? state.asks.map(({ at, ...q }) => q) : state[k]]));
/** Whether each question in the state says when it was asked, from `from` (ms) on, oldest first. */
export const asked = (state, from) => state.asks.every((q, i) => Number.isFinite(q.at) && q.at >= from && (i === 0 || q.at >= state.asks[i - 1].at));

// A stand-in for Codex's app-server (`codex app-server`): JSON-RPC, one
// message a line, shaped as its protocol says (`codex app-server
// generate-json-schema`, Codex 0.180; fields Sheepy doesn't read are left
// out, and like Codex it sends no "jsonrpc" field). It keeps every line it's
// sent and answers each request: from `answers` (method -> list of { result }
// or { error }, the last one repeated), else a thread for thread/start, the
// next turn for turn/start, and {} for the rest. Then, as Claude Code's
// stand-in (test/helper-chat.test.js) does, the first of `reactions` a line
// matches says its notifications and requests.
export const CODEX = `#!/usr/bin/env python3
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
