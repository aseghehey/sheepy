// The helper (src-tauri/src/sheepy_agent.py) and Claude Code's agents
// (`claude --agent <name>`), against a stand-in for Claude Code: the agent a
// session runs as goes to Claude Code, into the helper's state and into how
// herdr-core starts it again (OSC 7577); a resumed or forked conversation
// runs as the agent its log says; and a session whose agent Claude Code
// doesn't have isn't started without it (Claude Code would, in stream-json
// mode, without a word).
import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, renameSync, chmodSync, existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { helperArgs } from "./python.js";
import { PATIENCE_ENV, PATIENT, jsonLines, until } from "./patience.js";
import { scratch } from "./scratch.js";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;
const test = (name, fn) => nodeTest(name, { timeout: 5 * PATIENT }, fn);

// Claude Code in stream-json mode, just what these tests need: it keeps its
// arguments (<program>.args), answers initialize with the agents in
// <program>.agents (no `agents` at all without that file, as an older one),
// every other request with nothing, and ends when its input does. With
// <program>.refuse it says what `claude --agent <none>` says outside
// stream-json mode, and quits.
const CLAUDE = `#!/usr/bin/env python3
import json, os, sys
base = sys.argv[0]
open(base + ".args.part", "w").write(json.dumps(sys.argv[1:]))
os.replace(base + ".args.part", base + ".args")
if os.path.exists(base + ".refuse"):
    sys.stderr.write("--agent 'reviewer' not found. Available agents: claude, Explore\\n")
    sys.exit(1)
agents = json.load(open(base + ".agents")) if os.path.exists(base + ".agents") else None
for line in sys.stdin:
    m = json.loads(line)
    if m.get("type") != "control_request":
        continue
    body = {}
    if m["request"]["subtype"] == "initialize":
        body = {"commands": []}
        if agents is not None:
            body["agents"] = agents
    elif m["request"]["subtype"] == "mcp_status":
        body = {"mcpServers": []}
    print(json.dumps({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": body}}), flush=True)
`;

const SESSION = "0412402d-2239-43de-b2a4-2e360538da88";
const PARENT = "5b0a4e1c-9d1e-4f6a-8c2b-3e7f9a1d2c4b";
// herdr-core's terminal: the helper reports how to start it again only there.
const TOKEN = "a-terminal-token";
const HERDR = { HC_TERMINAL_ID: "t7", OSC7577_TOKEN: TOKEN };

const running = new Set();
after(() => {
  for (const p of running) p.kill();
});

/** A Claude Code log of `records` for conversation `session` in `home`. */
function claudeLog(home, session, records) {
  const project = join(home, ".claude", "projects", "-srv-shop");
  mkdirSync(project, { recursive: true });
  const file = join(project, `${session}.jsonl`);
  writeFileSync(file, records.map((r) => (typeof r === "string" ? r : JSON.stringify({ sessionId: session, ...r })) + "\n").join(""));
  return file;
}
const agentSetting = (name) => ({ type: "agent-setting", agentSetting: name });
const said = (text) => ({ type: "user", uuid: "u1", message: { role: "user", content: text } });

/**
 * The helper started on the stand-in with `args`, in a home of its own
 * (`home`, or a new one), as Sheepy starts it; `agents`: what Claude Code
 * lists (undefined: it doesn't say). `state()`, `events()`, `args()` (what
 * Claude Code was started with), `terminal()` (what it wrote there) and
 * `stop()` (its exit code).
 */
function helper({ args = [], agents, refuse = false, home, env = {} } = {}) {
  const root = realpathSync(scratch("sheepy-agent-as-"));
  const program = join(root, "claude");
  writeFileSync(program, CLAUDE);
  chmodSync(program, 0o755);
  if (agents !== undefined) writeFileSync(program + ".agents", JSON.stringify(agents));
  if (refuse) writeFileSync(program + ".refuse", "");
  if (!home) {
    home = join(root, "home");
    mkdirSync(home);
  }
  const folder = join(root, "agent");
  const p = spawn("python3", helperArgs(HELPER, [folder, "claude", root, program, ...args]), {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HC_") && k !== "OSC7577_TOKEN")),
      HOME: home, SHEEPY_SHELL_ENV: "0", PYTHONDONTWRITEBYTECODE: "1", ...PATIENCE_ENV, ...env },
  });
  running.add(p);
  const out = [];
  const err = [];
  p.stdout.on("data", (d) => out.push(d));
  p.stderr.on("data", (d) => err.push(d));
  const exited = new Promise((resolve) => p.on("exit", (code) => { running.delete(p); resolve(code); }));
  const state = () => {
    try { return JSON.parse(readFileSync(join(folder, "state"), "utf8")); } catch { return null; }
  };
  const events = () => (existsSync(join(folder, "events.jsonl")) ? jsonLines(readFileSync(join(folder, "events.jsonl"), "utf8")).map(({ at, ...e }) => e) : []);
  const stop = async () => {
    await until("the inbox", () => existsSync(join(folder, "inbox")));
    const file = join(folder, "inbox", "9999.json");
    writeFileSync(file + ".part", JSON.stringify({ c: "stop" }));
    renameSync(file + ".part", file);
    return exited;
  };
  return {
    home, folder, program, state, events, stop, exited,
    args: () => JSON.parse(readFileSync(program + ".args", "utf8")),
    terminal: () => Buffer.concat(out).toString("utf8"),
    stderr: () => Buffer.concat(err).toString("utf8"),
  };
}

/** The OSC 7577 reports in `text`: each one's command, once its mac is checked. */
function resumeArgvs(text) {
  return [...text.matchAll(/\x1b\]7577;([^\x1b\x07]*)\x1b\\/g)].map(([, body]) => {
    const [, signed, mac] = body.match(/^(.*):mac=([0-9a-f]{64})$/);
    assert.equal(createHash("sha256").update(`${signed}:${TOKEN}`).digest("hex"), mac);
    const argv = signed.split(":").find((kv) => kv.startsWith("argv=")).slice(5);
    return argv.split(",").map((b) => Buffer.from(b, "base64").toString("utf8"));
  });
}
const after_ = (argv, flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const ready = (h) => until("the helper ready", () => h.state()?.state === "idle" && h.events().some((e) => e.t === "mcp"));
const ended = (h) => until("the helper's end", () => h.state()?.state === "exited" && h.state());

test("a new session runs as the agent asked for: Claude Code is told, and the state and the report to herdr-core say it", async () => {
  const h = helper({ args: ["--effort", "high", "--agent", "shop:oncall", "--name", "Brie Otter"], agents: [{ name: "shop:oncall", description: "Answers pages" }], env: HERDR });
  await ready(h);
  assert.deepEqual(h.args().slice(-6), ["--name", "Brie Otter", "--effort", "high", "--agent", "shop:oncall"]);
  assert.equal(h.state().agent_name, "shop:oncall");
  const [report] = resumeArgvs(h.terminal());
  assert.deepEqual(report.slice(-6), ["--effort", "high", "--agent", "shop:oncall", "--name", "Brie Otter"],
    "started again by herdr-core, as the same agent, before its first message too");
  assert.equal(await h.stop(), 0);
});

test("a resumed conversation runs as the agent its log says it ran as, the latest; one with none, as none", async () => {
  const root = scratch("sheepy-agent-home-");
  claudeLog(root, SESSION, [agentSetting("reviewer"), said("hi"), "not json", { type: "agent-setting", agentSetting: 7 }, agentSetting("oncall"), said("again")]);
  const h = helper({ args: ["--resume", SESSION], home: root, agents: [{ name: "oncall" }], env: HERDR });
  await ready(h);
  assert.equal(after_(h.args(), "--agent"), "oncall", "its latest agent-setting");
  assert.equal(h.state().agent_name, "oncall");
  const reports = resumeArgvs(h.terminal());
  assert.equal(after_(reports.at(-1), "--agent"), "oncall", "herdr-core starts it again as it, from now on without its log's help");
  assert.equal(await h.stop(), 0);

  const plain = scratch("sheepy-agent-home-");
  claudeLog(plain, SESSION, [said("hi")]);
  const none = helper({ args: ["--resume", SESSION], home: plain, agents: [] });
  await ready(none);
  assert.equal(none.args().includes("--agent"), false);
  assert.equal(none.state().agent_name, null);
  assert.equal(await none.stop(), 0);
});

test("the agent asked for goes before the one its log says", async () => {
  const root = scratch("sheepy-agent-home-");
  claudeLog(root, SESSION, [agentSetting("oncall")]);
  const h = helper({ args: ["--resume", SESSION, "--agent", "reviewer"], home: root, agents: [{ name: "reviewer" }, { name: "oncall" }] });
  await ready(h);
  assert.equal(after_(h.args(), "--agent"), "reviewer");
  assert.equal(await h.stop(), 0);
});

test("a fork runs as the agent of the conversation it's forked from", async () => {
  const root = scratch("sheepy-agent-home-");
  claudeLog(root, PARENT, [agentSetting("reviewer"), said("hi")]);
  const h = helper({ args: ["--resume", PARENT, "--fork", "1", "--name", "Brie fork"], home: root, agents: [{ name: "reviewer" }] });
  await ready(h);
  const args = h.args();
  assert.ok(args.includes("--fork-session"), "a fork");
  assert.equal(after_(args, "--agent"), "reviewer");
  assert.equal(h.state().agent_name, "reviewer");
  assert.equal(await h.stop(), 0);
});

test("Claude Code without the agent: the session doesn't start, saying which, and never takes a message as no agent", async () => {
  const h = helper({ args: ["--agent", "reviewer"], agents: [{ name: "claude" }, { name: "Explore" }, { name: "shop:oncall" }] });
  const state = await ended(h);
  assert.equal(await h.exited, 0);
  assert.equal(state.agent_missing, "reviewer");
  assert.equal(state.error, "Claude Code has no agent ‘reviewer’ here (it was removed or renamed)");
  assert.equal(h.events().some((e) => e.t === "ready"), false, "never ready");
  assert.equal(state.ready_ms, undefined);
});

test("Claude Code that refuses an agent it doesn't have, as outside stream-json, is the same: not started", async () => {
  const h = helper({ args: ["--agent", "reviewer"], refuse: true });
  const state = await ended(h);
  assert.equal(state.agent_missing, "reviewer");
});

test("a plugin's agent by its own name counts as Claude Code's, and an older Claude Code that doesn't list them isn't doubted", async () => {
  const bare = helper({ args: ["--agent", "oncall"], agents: [{ name: "shop:oncall" }] });
  await ready(bare);
  assert.equal(await bare.stop(), 0);
  const older = helper({ args: ["--agent", "reviewer"] });
  await ready(older);
  assert.equal(after_(older.args(), "--agent"), "reviewer");
  assert.equal(await older.stop(), 0);
});

test("an agent by a name that isn't one, or for Codex, is refused before anything starts", () => {
  for (const [agent, name] of [["claude", "--dangerously-skip-permissions"], ["claude", "../x"], ["claude", "a b"], ["claude", "x:"], ["codex", "reviewer"]]) {
    const root = scratch("sheepy-agent-no-");
    const r = spawnSync("python3", helperArgs(HELPER, [join(root, "agent"), agent, root, join(root, "nothing"), "--agent", name]),
      { encoding: "utf8", env: { ...process.env, HOME: root, SHEEPY_SHELL_ENV: "0", ...PATIENCE_ENV } });
    assert.equal(r.status, 2, `${agent} ${name}`);
    assert.match(r.stderr, /^not an agent Sheepy starts/);
    assert.equal(existsSync(join(root, "agent")), false, "nothing made");
  }
});

/** What the helper's function `name` gives for `args`. */
const withHelper = (name, ...args) => JSON.parse(execFileSync("python3", ["-I", "-c",
  `import json, sys\ng = {"__name__": "helper"}\nexec(open(sys.argv[1]).read(), g)\nprint(json.dumps(g[sys.argv[2]](*json.loads(sys.argv[3]))))`,
  HELPER, name, JSON.stringify(args)], { encoding: "utf8" }));

test("herdr-core: the command it's started again with carries the agent it runs as, and only a plausible one", () => {
  const argv = (start, state) => withHelper("resume_argv", "/h/helper.py", "/h", "claude", "claude", start, state);
  const base = ["python3", "-I", "/h/helper.py", "/h", "claude", ".", "claude"];
  assert.deepEqual(argv({ "--agent": "reviewer", "--name": "Brie" }, { session: null }), [...base, "--agent", "reviewer", "--name", "Brie"]);
  assert.deepEqual(argv({ "--name": "Brie" }, { session: "s-1", model: "opus", agent_name: "shop:oncall" }),
    [...base, "--resume", "s-1", "--model", "opus", "--agent", "shop:oncall", "--name", "Brie"], "the one it found in its log");
  assert.deepEqual(argv({ "--resume": "p-1", "--fork": "1" }, { session: "f-1", agent_name: "reviewer" }), [...base, "--resume", "f-1", "--agent", "reviewer"]);
  assert.deepEqual(argv({}, { session: "s-1", agent_name: "Quoted Name" }), [...base, "--resume", "s-1"], "not a name for a command line");
});

test("a session switched to another agent (a fresh one: --agent, no --resume) is started again as that agent on its own conversation", () => {
  const argv = (start, state) => withHelper("resume_argv", "/h/helper.py", "/h", "claude", "claude", start, state);
  const base = ["python3", "-I", "/h/helper.py", "/h", "claude", ".", "claude"];
  // Before its first message is taken it has no conversation yet: started as the agent, fresh.
  assert.deepEqual(argv({ "--agent": "oncall", "--name": "Brie" }, { session: null, agent_name: "oncall" }), [...base, "--agent", "oncall", "--name", "Brie"]);
  // After: its own conversation (the one the handoff began), as the agent it began as; the handoff isn't sent again.
  assert.deepEqual(argv({ "--agent": "oncall", "--name": "Brie" }, { session: "n-1", agent_name: "oncall" }), [...base, "--resume", "n-1", "--agent", "oncall", "--name", "Brie"]);
});

test("an agent is read from a log forgivingly: none for a log that isn't there or says none", () => {
  const root = scratch("sheepy-agent-log-");
  const log = claudeLog(root, SESSION, ["{\"type\":\"agent-setting\",", agentSetting("  "), said("x")]);
  assert.equal(withHelper("log_agent", log), null);
  assert.equal(withHelper("log_agent", join(root, "nothing.jsonl")), null);
  assert.equal(withHelper("log_agent", null), null);
});
