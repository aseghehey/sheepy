// The helper (src-tauri/src/sheepy_agent.py) started held (`--hold 1`), as
// Move to chat starts it (docs/design/sessions-plan.md, decision 7): it
// checks that its agent's program runs and is signed in, says "held" and
// waits, while the session's old copy still runs. Sheepy then ends the old
// copy and says begin, and the agent starts as it would have without
// --hold; or Sheepy says stop, or nothing comes, and the agent never starts.
//
// Each test waits for what decides it (the helper's state, its agent's
// start, its end), so a helper that goes on without holding fails at once,
// saying so. Only the tests of a limit wait for one, kept short.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { helperArgs } from "./python.js";
import { PATIENCE_ENV, PATIENT, jsonLines, until } from "./patience.js";
import { scratch } from "./scratch.js";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;
const test = (name, fn) => nodeTest(name, { timeout: 5 * PATIENT }, fn);
// The helper's exit once it's told to stop: Sheepy gives up on it after 20 s (agentd.rs).
const EXIT_LIMIT = 20_000;

// A stand-in for Claude Code and Codex. Their checks (`--version`, Claude
// Code's `auth status`, Codex's `login status`) it answers as its .plan says
// ({ code, out, err } for each, by its words; else exit 0, saying nothing),
// noting each in .checks: what it was asked, in which folder, and whether
// its input was /dev/null. Started as the agent, it notes its start in
// .starts and answers as each agent does, just enough to take messages:
// Claude Code's stream-json control requests (initialize, mcp_status), or
// Codex's app-server requests (initialize, the thread, its MCP servers).
const AGENT = `#!/usr/bin/env python3
import json, os, sys
base, args = sys.argv[0], sys.argv[1:]
plan = json.load(open(base + ".plan"))
def note(name, what):
    with open(base + "." + name, "a") as f:
        f.write(json.dumps(what) + "\\n")
check = " ".join(args)
if check in ("--version", "auth status", "login status"):
    try:
        null = os.path.samestat(os.fstat(0), os.stat(os.devnull))
    except OSError:
        null = False
    note("checks", {"args": args, "cwd": os.getcwd(), "stdin_null": null})
    how = plan.get(check, {})
    sys.stdout.write(how.get("out", ""))
    sys.stderr.write(how.get("err", ""))
    sys.exit(how.get("code", 0))
note("starts", args)
def out(o):
    print(json.dumps(o), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    if args[:1] == ["-p"]:
        if m.get("type") == "control_request":
            reply = {"initialize": {"commands": []}, "mcp_status": {"mcpServers": []}}.get(m["request"]["subtype"], {})
            out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": reply}})
    elif "id" in m and "method" in m:
        if m["method"] in ("thread/resume", "thread/start"):
            thread = {"id": (m.get("params") or {}).get("threadId") or "thread-new", "path": "/srv/codex/rollout.jsonl", "name": None}
            result = {"thread": thread, "model": "gpt-5.5", "reasoningEffort": "medium"}
        elif m["method"] == "mcpServerStatus/list":
            result = {"data": []}
        else:
            result = {}
        out({"id": m["id"], "result": result})
`;

// What herdr-core gives each of its terminals, so the helper tells it, on
// its output, how to start it again (OSC 7577) and its state (OSC 7501).
// Made up: nothing here reaches a herdr-core, and none of the caller's HC_
// variables (a run from a herdr-core terminal has them) is passed on.
const TOKEN = "a-terminal-token";
const HERDR = { HC_TERMINAL_ID: "t7", OSC7577_TOKEN: TOKEN };
const outsideHerdr = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("HC_") && k !== "OSC7577_TOKEN"));

/** The OSC 7577 reports in `text`, each { pid, time, argv, cwd }, once its mac is checked (herdr-core's resume/protocol.rs). */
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
const pick = (state, keys) => Object.fromEntries(keys.map((k) => [k, state?.[k]]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readLines = (file) => (existsSync(file) ? jsonLines(readFileSync(file, "utf8")) : []);

const SESSION = "0412402d-2239-43de-b2a4-2e360538da88";
const HOLD = ["--hold", "1"];

/**
 * The helper started as Sheepy starts it, for `agent` at the stand-in, which
 * answers its checks as `plan` says (or at a program that isn't there, when
 * `missing`), in a temporary home with the shell's environment off and `env`
 * besides; ended when test `t` is done, if it hasn't ended by then.
 */
function start(t, agent, { args = [], plan = {}, env = {}, missing = false } = {}) {
  const root = scratch(`sheepy-hold-${agent}-`);
  const home = join(root, "home");
  mkdirSync(home);
  const program = join(root, missing ? `no-such-${agent}` : agent);
  if (!missing) {
    writeFileSync(program, AGENT);
    chmodSync(program, 0o755);
    writeFileSync(`${program}.plan`, JSON.stringify(plan));
  }
  const folder = join(root, "agent");
  const spawnedAt = Date.now();
  const p = spawn("python3", helperArgs(HELPER, [folder, agent, root, program, ...args]), {
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...outsideHerdr(process.env), HOME: home, SHEEPY_SHELL_ENV: "0", PYTHONDONTWRITEBYTECODE: "1", ...PATIENCE_ENV, ...HERDR, ...env },
  });
  const written = [];
  p.stdout.on("data", (d) => written.push(d));
  let code; // its exit code, once it has ended
  const exited = new Promise((resolve) => p.on("exit", (c) => { code = c; resolve(c); }));
  t.after(() => { if (code === undefined) p.kill(); });
  const ended = () => code !== undefined;
  const state = () => {
    try { return JSON.parse(readFileSync(join(folder, "state"), "utf8")); } catch { return null; }
  };
  // Its events without their times.
  const events = (...types) => readLines(join(folder, "events.jsonl")).map(({ at, ...e }) => e).filter((e) => !types.length || types.includes(e.t));
  const statuses = () => events("status").map((e) => e.state);
  const checks = () => readLines(`${program}.checks`);
  const starts = () => readLines(`${program}.starts`);
  const terminal = () => Buffer.concat(written).toString("utf8");
  let sent = 0;
  /** Puts a command in the inbox (whole, as Sheepy writes it) and waits until the helper has taken it. */
  const command = async (cmd) => {
    const file = join(folder, "inbox", `${String(++sent).padStart(4, "0")}.json`);
    await until("the inbox", () => existsSync(join(folder, "inbox")));
    writeFileSync(`${file}.part`, JSON.stringify(cmd));
    renameSync(`${file}.part`, file);
    await until(`the helper to take ${JSON.stringify(cmd)} or end`, () => !existsSync(file) || ended());
    assert.equal(existsSync(file), false, `the helper took ${JSON.stringify(cmd)}`);
  };
  /** Once it says held, its agent starts, or it ends, whichever is first: it must be held. */
  const held = async () => {
    await until("the helper to say held, start its agent or end", () => state()?.state === "held" || starts().length > 0 || ended());
    assert.equal(state()?.state, "held", `held before its agent starts (its state ${JSON.stringify(state())}, its agent's starts ${JSON.stringify(starts())})`);
  };
  /** Once it ends or its agent starts, whichever is first: it must end with its agent never started. Its exit code. */
  const ends = async () => {
    await until("the helper to end or start its agent", () => ended() || starts().length > 0);
    assert.deepEqual(starts(), [], "its agent never started");
    return exited;
  };
  /** Once its agent takes messages (and has listed its MCP servers: the helper is done with its start). */
  const ready = async () => {
    await until("its agent to take messages, or the helper to end", () => events("mcp").length > 0 || ended());
    assert.ok(events("mcp").length > 0, `its agent took messages (its state ${JSON.stringify(state())})`);
  };
  /** Stops it as Sheepy does: its exit code. */
  const stop = async () => {
    await command({ c: "stop" });
    await until("the helper's exit after stop", () => ended(), EXIT_LIMIT);
    return exited;
  };
  return { root, folder, program, pid: p.pid, spawnedAt, state, events, statuses, checks, starts, terminal, command, held, ends, ready, stop };
}

// How long a held helper is kept waiting before begin, so that how long its
// agent took (ready_ms) is seen to count from begin, not from its start.
const PAUSE = 1000;

/**
 * The same start without --hold, and with it, told to begin once it says
 * held (after a command that isn't begin, which it drops): with it, all its
 * agent's start and what it says after are as without it.
 */
async function heldThenBegun(t, agent, resume) {
  const plain = start(t, agent, { args: ["--resume", resume] });
  await plain.ready();
  assert.equal(await plain.stop(), 0);
  assert.deepEqual(plain.checks(), [], "a start without --hold checks nothing");
  assert.deepEqual(pick(plain.state(), ["held", "signin"]), { held: false, signin: undefined });

  const s = start(t, agent, { args: ["--resume", resume, ...HOLD] });
  await s.held();
  const heldAt = Date.now();
  const where = realpathSync(s.root);
  assert.deepEqual(pick(s.state(), ["state", "held", "signin", "pid", "session"]), { state: "held", held: true, signin: "yes", pid: s.pid, session: null },
    "held, by this helper (its pid, for Sheepy's check that it still runs), signed in");
  assert.deepEqual(s.checks(), [
    { args: ["--version"], cwd: where, stdin_null: true },
    { args: agent === "claude" ? ["auth", "status"] : ["login", "status"], cwd: where, stdin_null: true },
  ], "its program run, then its sign-in asked, in the session's folder, with no input");
  assert.deepEqual(s.starts(), [], "its agent waits for begin");
  const prefix = ["python3", "-I", join(s.folder, "helper.py"), s.folder, agent, ".", s.program];
  await until("its report", () => resumeReports(s.terminal()).length > 0);
  for (const r of resumeReports(s.terminal())) {
    assert.deepEqual(r.argv, [...prefix, "--resume", resume, ...HOLD], "started again while held, it holds again: the old copy may still run");
  }
  assert.deepEqual(statusReports(s.terminal()), [], "no status for herdr-core while held: its agent isn't working");

  await s.command({ c: "send", text: "hello" });
  await until("an error naming what it dropped", () => s.events("error").length > 0);
  const dropped = { t: "error", text: "'send' was dropped: a held chat takes only begin or stop" };
  assert.deepEqual(s.events("error"), [dropped]);
  assert.equal(s.state().state, "held", "it goes on waiting");
  assert.deepEqual(s.starts(), []);

  await sleep(Math.max(0, PAUSE - (Date.now() - heldAt)));
  await s.command({ c: "begin" });
  await s.ready();
  const readyAfter = Date.now() - s.spawnedAt;
  // Sheepy saying begin again (a retry): it has begun, and that's no error.
  await s.command({ c: "begin" });
  assert.equal(await s.stop(), 0);

  assert.equal(s.starts().length, 1, "its agent started once");
  assert.deepEqual(s.starts(), plain.starts(), "with what it would have been started with without --hold");
  // A helper's state is "starting" from the first; a held one's goes back to it on begin.
  assert.deepEqual(s.statuses(), ["held", "starting", ...plain.statuses()], "held, then on as without --hold");
  assert.deepEqual(statusReports(s.terminal()), statusReports(plain.terminal()), "what herdr-core is told of its state, as without --hold");
  assert.deepEqual(s.events("error"), [dropped], "nothing else went wrong, the second begin included");
  const reports = resumeReports(s.terminal()).map((r) => r.argv);
  const begun = reports.findIndex((argv) => !argv.includes("--hold"));
  assert.ok(begun > 0 && reports.slice(begun).every((argv) => !argv.includes("--hold")), `held in its reports until begin, never after: ${JSON.stringify(reports)}`);
  assert.deepEqual(reports.at(-1).slice(prefix.length), resumeReports(plain.terminal()).at(-1).argv.slice(prefix.length),
    "after begin, started again it resumes at once, as without --hold");
  const last = s.state();
  assert.deepEqual(pick(last, ["state", "held", "signin", "session"]), { state: "exited", held: false, signin: "yes", session: resume });
  assert.ok(Number.isInteger(last.ready_ms) && last.ready_ms <= readyAfter - PAUSE,
    `how long its agent took counts from begin, not the hold (${last.ready_ms} ms, its start ${readyAfter} ms after the helper's)`);
}

test("held start: Claude Code, held, then begun, starts as it would have without --hold, and herdr-core is told to resume it at once", async (t) => {
  await heldThenBegun(t, "claude", SESSION);
});

test("held start: Codex, held, then begun, starts as it would have without --hold", async (t) => {
  await heldThenBegun(t, "codex", "thread-1");
});

test("held start: a stop while held ends it, the move called off, and its agent never starts", async (t) => {
  const s = start(t, "claude", { args: ["--resume", SESSION, ...HOLD] });
  await s.held();
  assert.equal(await s.stop(), 0, "an end of its own, not a failure");
  assert.deepEqual(pick(s.state(), ["state", "error", "held", "signin"]), { state: "exited", error: "the move was called off", held: true, signin: "yes" });
  assert.deepEqual(s.starts(), [], "its agent never started");
  assert.deepEqual(s.statuses(), ["held", "exited"]);
  assert.deepEqual(s.events("error"), [], "nothing failed");
  assert.deepEqual(statusReports(s.terminal()), []);
});

test("held start: with nothing to start it within SHEEPY_HOLD_SECS it ends, and its agent never starts", async (t) => {
  const s = start(t, "codex", { args: ["--resume", "thread-1", ...HOLD], env: { SHEEPY_HOLD_SECS: "1" } });
  await s.held();
  const heldAt = s.state().state_at;
  assert.equal(await s.ends(), 0, "an end of its own, not a failure");
  const last = s.state();
  assert.deepEqual(pick(last, ["state", "error", "held", "signin"]), { state: "exited", error: "nothing came to start it", held: true, signin: "yes" });
  // Both times are whole milliseconds, cut down: a second can read as 999.
  assert.ok(last.state_at - heldAt >= 999, `held for the second asked (${last.state_at - heldAt} ms)`);
  assert.deepEqual(s.statuses(), ["held", "exited"]);
  assert.deepEqual(s.events("error"), []);
  assert.deepEqual(statusReports(s.terminal()), []);
});

test("held start: Claude Code not signed in there: it ends saying how to sign in, and its agent never starts", async (t) => {
  const status = { loggedIn: false, authMethod: "none", apiProvider: "firstParty" };
  const s = start(t, "claude", { args: ["--resume", SESSION, ...HOLD], plan: { "auth status": { code: 1, out: `${JSON.stringify(status, null, 2)}\n` } } });
  assert.equal(await s.ends(), 1, "a failure: Sheepy leaves the old copy running");
  const why = "Claude Code isn't signed in there: run `claude auth login` there";
  // Only "held" and the error: "signin" is said only of one that goes on.
  assert.deepEqual(pick(s.state(), ["state", "error", "held", "signin"]), { state: "exited", error: why, held: false, signin: undefined });
  assert.deepEqual(s.events("error"), [{ t: "error", text: why }]);
  assert.deepEqual(s.checks().map((c) => c.args), [["--version"], ["auth", "status"]]);
  assert.deepEqual(s.statuses(), ["exited"], "never held");
  assert.deepEqual(statusReports(s.terminal()), []);
});

test("held start: Codex not signed in there: it ends saying how to sign in, and its agent never starts", async (t) => {
  const s = start(t, "codex", { args: ["--resume", "thread-1", ...HOLD], plan: { "login status": { code: 1, err: "Not logged in\n" } } });
  assert.equal(await s.ends(), 1);
  const why = "Codex isn't signed in there: run `codex login` there";
  assert.deepEqual(pick(s.state(), ["state", "error", "held"]), { state: "exited", error: why, held: false });
  assert.deepEqual(s.checks().map((c) => c.args), [["--version"], ["login", "status"]]);
  assert.deepEqual(s.statuses(), ["exited"]);
});

test("held start: a sign-in Sheepy can't tell (Claude Code's auth status unknown to it) is held all the same, its sign-in unknown", async (t) => {
  const usage = "error: unknown command 'auth'\nUsage: claude [options] [command] [prompt]\n";
  const s = start(t, "claude", { args: ["--resume", SESSION, ...HOLD], plan: { "auth status": { code: 2, err: usage } } });
  await s.held();
  assert.deepEqual(pick(s.state(), ["state", "held", "signin"]), { state: "held", held: true, signin: "unknown" });
  assert.deepEqual(s.starts(), []);
  assert.equal(await s.stop(), 0);
});

test("held start: a program that isn't there: it says so at once, never held", async (t) => {
  const s = start(t, "claude", { args: ["--resume", SESSION, ...HOLD], missing: true });
  assert.equal(await s.ends(), 1);
  assert.deepEqual(pick(s.state(), ["state", "error", "held", "signin"]),
    { state: "exited", error: `claude isn't installed there (${s.program})`, held: false, signin: undefined });
  assert.deepEqual(s.statuses(), ["exited"]);
});

test("held start: a program that won't run (its --version fails): it ends with the last line it printed, and its agent never starts", async (t) => {
  const err = "node:internal/modules/cjs/loader:1228\n  throw err;\n  ^\n\nError: Cannot find module '/opt/claude/cli.js'\n\n";
  const s = start(t, "claude", { args: ["--resume", SESSION, ...HOLD], plan: { "--version": { code: 1, out: "", err } } });
  assert.equal(await s.ends(), 1);
  const why = `couldn't run ${s.program}: Error: Cannot find module '/opt/claude/cli.js'`;
  assert.deepEqual(pick(s.state(), ["state", "error", "held", "signin"]), { state: "exited", error: why, held: false, signin: undefined });
  assert.deepEqual(s.checks().map((c) => c.args), [["--version"]], "its sign-in isn't asked");
  assert.deepEqual(s.statuses(), ["exited"]);
});

/**
 * What `code` prints (JSON) with the helper loaded as module `a`, run by the
 * logic tests' python3 (so coverage.py counts it) with the limits as given:
 * none of the tests' patience, nor a hold set from outside.
 */
function withHelper(code, ...args) {
  const py = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("sheepy_agent", sys.argv[1])
a = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a)
${code}`;
  const env = Object.fromEntries(Object.entries(outsideHerdr(process.env)).filter(([k]) => !["SHEEPY_PATIENCE", "SHEEPY_TEST_PROCESS", "SHEEPY_HOLD_SECS"].includes(k)));
  const out = spawnSync("python3", ["-c", py, HELPER, ...args], { encoding: "utf8", timeout: PATIENT, env: { ...env, PYTHONDONTWRITEBYTECODE: "1" } });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}

test("held start: a check past its limit is ended with everything it started, and what it printed is kept", () => {
  const dir = scratch("sheepy-hold-check-");
  const program = join(dir, "hang");
  // A program that starts another which keeps its output open, says
  // something on each, then hangs.
  writeFileSync(program, `#!/bin/sh\nsleep 60 &\necho $! > "$0.child"\necho "starting up"\necho "waiting on a lock" >&2\nsleep 60\n`);
  chmodSync(program, 0o755);
  // Its limit, 2 s: time for the stand-in to start what it starts and say
  // its lines first, on a busy computer too. What it started is gone once
  // it has ended: killed, even if not yet reaped (a zombie), which is up to
  // whoever it was handed to.
  const got = withHelper(`import os, subprocess, time
began = time.monotonic()
code, out, err = a.run_check([sys.argv[2]], sys.argv[3], 2)
took = time.monotonic() - began
child = int(open(sys.argv[2] + ".child").read())
def gone(pid):
    try:
        os.kill(pid, 0)
    except OSError:
        return True
    st = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], stdout=subprocess.PIPE, universal_newlines=True).stdout.strip()
    return not st or st.startswith("Z")
until = time.monotonic() + 10
while not gone(child) and time.monotonic() < until:
    time.sleep(0.05)
print(json.dumps({"code": code, "out": out, "err": err, "took": took, "gone": gone(child)}))`, program, dir);
  assert.deepEqual(pick(got, ["code", "out", "err", "gone"]), { code: null, out: "starting up\n", err: "waiting on a lock\n", gone: true },
    "ended, what it started too, and what it said kept");
  assert.ok(got.took >= 2 && got.took < 30, `ended at its limit, not when what it started ended (${got.took} s)`);
});

test("held start: why a program won't run, and whether it's signed in, from what its checks say", () => {
  const got = withHelper(`asked = []
def answering(code, out, err):
    def check(argv, cwd, limit=a.CHECK_SECS):
        asked.append(argv)
        return code, out, err
    return check
cases = json.loads(sys.argv[2])
runs = []
for code, out, err in cases["runs"]:
    a.run_check = answering(code, out, err)
    runs.append(a.cant_run("/opt/claude", ".", 0.5))
signins = []
for agent, code, out, err in cases["signins"]:
    a.run_check = answering(code, out, err)
    signins.append(a.signed_in(agent, agent, "."))
print(json.dumps({"runs": runs, "signins": signins, "asked": asked}))`, JSON.stringify({
    runs: [
      [0, "2.1.0 (Claude Code)\n", ""],
      [3, "", ""],
      [null, "", ""],
      [null, "starting up\n", "waiting on a lock\n"],
      [1, "only on stdout\n", "  \n"],
    ],
    signins: [
      ["claude", 0, '{"loggedIn": true}', ""],
      ["claude", 0, "not JSON", ""],
      ["claude", 1, '{"loggedIn": false}', "a note on stderr\n"],
      ["claude", 1, '{"loggedIn": true}', ""],
      ["claude", 1, "Not logged in", ""],
      ["claude", 1, "[false]", ""],
      ["claude", 2, "", "error: unknown command 'auth'"],
      ["claude", null, "", ""],
      ["codex", 0, "", "Logged in using ChatGPT\n"],
      ["codex", 1, "", "Not logged in\n"],
      ["codex", 1, "NOT LOGGED IN\n", ""],
      ["codex", 1, "", "error: Login is not required here: this Codex signs in on its own\n"],
      ["codex", 2, "", "error: unrecognized subcommand 'status'\n"],
      ["codex", null, "", ""],
    ],
  }));
  assert.deepEqual(got.runs, [
    null,
    "couldn't run /opt/claude: it stopped with code 3",
    "couldn't run /opt/claude: it didn't answer within 0.5 s",
    "couldn't run /opt/claude: waiting on a lock",
    "couldn't run /opt/claude: only on stdout",
  ]);
  assert.deepEqual(got.signins, ["yes", "yes", "no", "unknown", "unknown", "unknown", "unknown", "unknown", "yes", "no", "no", "unknown", "unknown", "unknown"]);
  assert.deepEqual(got.asked.slice(0, 5).map((argv) => argv.slice(1)), Array(5).fill(["--version"]));
  assert.deepEqual(got.asked.slice(5, 13).map((argv) => argv.slice(1)), Array(8).fill(["auth", "status"]));
  assert.deepEqual(got.asked.slice(13).map((argv) => argv.slice(1)), Array(6).fill(["login", "status"]));
});

test("held start: SHEEPY_HOLD_SECS sets the wait for begin when it's a number of seconds, else it's 300 s", () => {
  const values = ["", "abc", "inf", "nan", "-1", "0", "2.5", "45"];
  const got = withHelper(`import os
waits = [a.hold_secs()]
for v in json.loads(sys.argv[2]):
    os.environ["SHEEPY_HOLD_SECS"] = v
    waits.append(a.hold_secs())
print(json.dumps(waits))`, JSON.stringify(values));
  assert.deepEqual(got, [300, 300, 300, 300, 300, 300, 300, 2.5, 45]);
});

test("held start: --hold is in the command herdr-core starts it again with until begin; a held helper tells herdr-core no status", () => {
  const got = withHelper(`argv = lambda start, state: a.resume_argv("/h/helper.py", "/h", "claude", "claude", start, state)
print(json.dumps({
    "held": argv({"--resume": "s-1", "--hold": "1"}, {"session": None}),
    "begun": argv({"--resume": "s-1"}, {"session": "s-1", "model": "opus"}),
    "status": a.status_report("held", [], "claude"),
}))`);
  const base = ["python3", "-I", "/h/helper.py", "/h", "claude", ".", "claude"];
  assert.deepEqual(got, {
    held: [...base, "--resume", "s-1", "--hold", "1"],
    begun: [...base, "--resume", "s-1", "--model", "opus"],
    status: null,
  });
});
