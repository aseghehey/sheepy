// agents.py (src-tauri/src/agents.py), run with python3 as logs.rs runs it
// (isolated, its source given to -c: test/python.js), against a temporary home and stand-ins for ps, lsof and codex on PATH: which
// log a running Codex writes, its latest model, the sessions running outside
// Sheepy, Codex's task list and its models.
//
// The stand-ins' processes have ids from 5000000 up. Linux never gives out a
// process id over 4194304 and macOS none over 99999, so /proc never has them,
// and agents.py asks lsof (the stand-in) for their folders on both.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, utimesSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pythonArgs } from "./python.js";
import { PATIENCE_ENV, PATIENT } from "./patience.js";

const AGENTS = new URL("../src-tauri/src/agents.py", import.meta.url).pathname;

// Time limits, so an agents.py that hangs fails its test, saying so, instead of
// hanging the run: each run of it, and each test. Long enough that only one
// that won't finish runs one out (test/patience.js).
const RUN_LIMIT = PATIENT;
const test = (name, fn) => nodeTest(name, { timeout: 5 * PATIENT }, fn);

// ps(1): the processes in procs.json beside it ({ pid, ppid, tty, comm, args,
// etime, cwd }), in the columns asked for (-o name=), every one (-e) or one
// (-p pid). Its columns are padded as procps pads them; a -p for a process
// that isn't there prints nothing and fails, as ps does.
const PS = `#!/usr/bin/env python3
import json, os, sys
procs = json.load(open(os.path.join(os.path.dirname(sys.argv[0]), "procs.json")))
cols, only, args = [], None, sys.argv[1:]
for i, a in enumerate(args):
    if a == "-o":
        cols.append(args[i + 1].rstrip("="))
    elif a == "-p":
        only = int(args[i + 1])
picked = [p for p in procs if only is None or p["pid"] == only]
for p in picked:
    cells = {"pid": "%7d" % p["pid"], "ppid": "%7d" % p["ppid"], "tty": "%-8s" % p.get("tty", "?"),
             "comm": p["comm"], "args": p.get("args") or p["comm"], "etime": "%11s" % p.get("etime", "00:01")}
    print(" ".join(cells[c] for c in cols))
sys.exit(0 if picked else 1)
`;

// lsof -a -d cwd -p <pid> -Fn: the process's folder in lsof's field output
// (p<pid>, f<descriptor>, n<name>), from the same procs.json.
const LSOF = `#!/usr/bin/env python3
import json, os, sys
procs = json.load(open(os.path.join(os.path.dirname(sys.argv[0]), "procs.json")))
pid = int(sys.argv[sys.argv.index("-p") + 1])
for p in procs:
    if p["pid"] == pid and p.get("cwd"):
        print("p%d\\nfcwd\\nn%s" % (pid, p["cwd"]))
        sys.exit(0)
sys.exit(1)
`;

/** A machine for agents.py: a home, a bin folder with ps and lsof, and `procs` running; gone when test `t` is done. */
function machine(t, procs = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sheepy-agents-")));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  for (const [name, script] of [["ps", PS], ["lsof", LSOF]]) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(bin, "procs.json"), JSON.stringify(procs));
  const write = (path, text, mtime) => {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    if (mtime !== undefined) utimesSync(file, mtime, mtime);
    return file;
  };
  const run = (...args) => {
    const done = spawnSync("python3", pythonArgs(AGENTS, args), {
      encoding: "utf8",
      timeout: RUN_LIMIT,
      // Patient, as Sheepy's own tests are (src-tauri/src/hc/fake.rs PATIENT):
      // on a busy computer a stand-in can take longer than agents.py's limits.
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, PYTHONDONTWRITEBYTECODE: "1", ...PATIENCE_ENV },
    });
    assert.equal(done.error?.code, undefined, `agents.py ${args.join(" ")} ended within ${RUN_LIMIT / 1000} s`);
    assert.equal(done.stderr, "", "agents.py said nothing on stderr");
    return { code: done.status, out: done.stdout };
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, bin, write, run };
}

const lines = (...records) => records.map((r) => JSON.stringify(r) + "\n").join("");
// A rollout's first line, as Codex writes it (keys from a real rollout).
const sessionMeta = (id, cwd, timestamp, source = "cli") =>
  ({ timestamp, type: "session_meta", payload: { id, timestamp, cwd, originator: "codex_cli_rs", cli_version: "0.178.0", source } });
// A turn's context, as Codex writes one before each turn.
const turnContext = (timestamp, model, effort, collaborationEffort) => ({
  timestamp, type: "turn_context",
  payload: { cwd: "/srv/shop", approval_policy: "on-request", model, effort, summary: "auto",
    collaboration_mode: { mode: "default", settings: { model, reasoning_effort: collaborationEffort } } },
});
const ID = { a: "01a23855-5da6-7f80-8d85-de4997dc944b", b: "01a23855-5da6-7f80-8d85-de4997dc944c", c: "01a23855-5da6-7f80-8d85-de4997dc944d", d: "01a23855-5da6-7f80-8d85-de4997dc944e" };
const iso = (ms) => new Date(ms).toISOString();
const SECOND = 1000;
const HOUR = 3600 * SECOND;

// A terminal's shell, and Codex as npm installs it: a node wrapper that runs
// the native codex with the same arguments.
const codexUnder = (shell, codex, args, more = {}) => [
  { pid: shell, ppid: 1, tty: "ttys003", comm: "-zsh" },
  { pid: codex - 1, ppid: shell, tty: "ttys003", comm: "node", args: `node /opt/homebrew/bin/codex ${args}`.trim() },
  { pid: codex, ppid: codex - 1, tty: "ttys003", comm: "codex", args: `/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex ${args}`.trim(), ...more },
];

test("locate: a resumed Codex's log is the newest one with the id on its command line", (t) => {
  const m = machine(t, codexUnder(5000001, 5000003, `resume ${ID.a}`));
  // The one written last, whatever its name says: here the first one, written to again.
  const newer = m.write(`.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-${ID.a}.jsonl`, lines(sessionMeta(ID.a, "/srv/shop", iso(Date.now()))), Date.now() / 1000 - 60);
  const older = m.write(`.codex/sessions/2026/12/02/rollout-2026-12-02T10-00-00-${ID.a}.jsonl`, lines(sessionMeta(ID.a, "/srv/shop", iso(Date.now()))), Date.now() / 1000 - 7200);
  m.write(`.codex/sessions/2026/12/03/rollout-2026-12-03T10-00-00-${ID.b}.jsonl`, lines(sessionMeta(ID.b, "/srv/shop", iso(Date.now()))));
  assert.notEqual(older, newer);
  assert.deepEqual(m.run("locate", "5000001"), { code: 0, out: newer + "\n" }, "from the terminal's shell, two levels down");
});

test("locate: a new Codex's log is the one in its folder that began closest to when it did", (t) => {
  // Three logs begun in its time, 5 s after it, 90 s after and 30 s before. A folder lists
  // its files in no set order, so the closest is put in each of the three files in turn.
  const offsets = [5, 90, -30];
  for (const turn of [0, 1, 2]) {
    const began = Date.now() - 300 * SECOND; // ps says it has run for 5 minutes
    const m = machine(t);
    const project = join(m.root, "shop");
    mkdirSync(project);
    writeFileSync(join(m.bin, "procs.json"), JSON.stringify(codexUnder(5000001, 5000003, "", { etime: "05:00", cwd: project })));
    const day = ".codex/sessions/2026/12/17";
    const logs = [ID.a, ID.b, ID.c].map((id, i) =>
      m.write(`${day}/rollout-${id}.jsonl`, lines(sessionMeta(id, project, iso(began + offsets[(i + turn) % 3] * SECOND)))));
    m.write(`${day}/rollout-elsewhere.jsonl`, lines(sessionMeta(ID.d, join(m.root, "other"), iso(began))));
    m.write(`${day}/rollout-before.jsonl`, lines(sessionMeta(ID.d, project, iso(began - HOUR))));
    m.write(`${day}/rollout-untouched.jsonl`, lines(sessionMeta(ID.d, project, iso(began))), (began - HOUR) / 1000);
    m.write(`${day}/rollout-no-meta.jsonl`, lines(turnContext(iso(began), "gpt-5.5", "low", "low")));
    m.write(`${day}/rollout-empty.jsonl`, "");
    assert.deepEqual(m.run("locate", "5000001"), { code: 0, out: logs[(3 - turn) % 3] + "\n" },
      `turn ${turn}: not one begun earlier or later in its time, one from another folder, one begun an hour before, one not written to since, or one without a session's first line`);
  }
});

test("locate: a log begun over a minute before the Codex, or over ten minutes after, isn't its own", (t) => {
  const began = Date.now() - 1200 * SECOND; // ps says it has run for 20 minutes
  for (const [offset, note] of [[-90, "90 s before"], [630, "630 s after"]]) {
    const m = machine(t);
    const project = join(m.root, "shop");
    mkdirSync(project);
    writeFileSync(join(m.bin, "procs.json"), JSON.stringify(codexUnder(5000001, 5000003, "", { etime: "20:00", cwd: project })));
    m.write(`.codex/sessions/2026/12/17/rollout-${ID.a}.jsonl`, lines(sessionMeta(ID.a, project, iso(began + offset * SECOND))));
    assert.deepEqual(m.run("locate", "5000001"), { code: 1, out: "" }, note);
  }
});

test("locate: a new Codex whose prompt begins with \"resume\" isn't taken for a resumed one", (t) => {
  // codex "resume 2026-12-17 handoff": ps shows the prompt without its quotes. Only an id
  // (Codex's are UUIDs) after "resume" means a resumed session, not a date in a log's name.
  const began = Date.now() - 300 * SECOND;
  const m = machine(t);
  const project = join(m.root, "shop");
  mkdirSync(project);
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify(codexUnder(5000001, 5000003, "resume 2026-12-17 handoff", { etime: "05:00", cwd: project })));
  m.write(`.codex/sessions/2026/12/17/rollout-2026-12-17T09-00-00-${ID.a}.jsonl`, lines(sessionMeta(ID.a, join(m.root, "other"), iso(began - HOUR))));
  const own = m.write(`.codex/sessions/2026/12/18/rollout-2026-12-18T10-00-00-${ID.b}.jsonl`, lines(sessionMeta(ID.b, project, iso(began + 2 * SECOND))));
  assert.deepEqual(m.run("locate", "5000001"), { code: 0, out: own + "\n" }, "its own log, not the one with the date in its name");
});

test("locate: a Codex that has run for days, as ps writes it (dd-hh:mm:ss)", (t) => {
  const began = Date.now() - (2 * 86400 + 3 * 3600 + 4 * 60 + 5) * SECOND;
  const m = machine(t);
  const project = join(m.root, "shop");
  mkdirSync(project);
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify(codexUnder(5000001, 5000003, "", { etime: "2-03:04:05", cwd: project })));
  const day = ".codex/sessions/2026/12/15";
  const log = m.write(`${day}/rollout-a-${ID.a}.jsonl`, lines(sessionMeta(ID.a, project, iso(began + 2 * SECOND))));
  m.write(`${day}/rollout-b-${ID.b}.jsonl`, lines(sessionMeta(ID.b, project, "yesterday")));
  assert.deepEqual(m.run("locate", "5000001"), { code: 0, out: log + "\n" }, "not one whose time can't be read");
});

test("locate: nothing, and exit 1, without a Codex under the process or before its log is written", (t) => {
  const m = machine(t);
  const project = join(m.root, "shop");
  mkdirSync(project);
  // An editor on a file named for Codex, opened when a Codex log in its folder began.
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify([
    { pid: 5000001, ppid: 1, comm: "-zsh" }, { pid: 5000002, ppid: 5000001, comm: "vim", args: "vim codex.md", etime: "05:00", cwd: project },
    ...codexUnder(5000010, 5000012, `resume ${ID.a}`)]));
  m.write(`.codex/sessions/2026/12/17/rollout-${ID.b}.jsonl`, lines(sessionMeta(ID.b, project, iso(Date.now() - 300 * SECOND))));
  assert.deepEqual(m.run("locate", "5000001"), { code: 1, out: "" }, "no Codex there");
  assert.deepEqual(m.run("locate", "5000010"), { code: 1, out: "" }, "a resumed Codex whose log isn't there");
  assert.deepEqual(m.run("locate", "5009999"), { code: 1, out: "" }, "no such process");
  assert.deepEqual(m.run("locate"), { code: 1, out: "" }, "no process given");
});

test("models: each Codex's model and effort from its latest turn, the collaboration mode's effort when the turn has none", (t) => {
  // The second as Codex's older npm package ran it: bin/codex-<target>.
  const older = codexUnder(5000011, 5000013, `resume ${ID.b}`).map((p) => (p.pid === 5000013 ? { ...p, comm: "codex-aarch64-apple-darwin",
    args: `/opt/homebrew/lib/node_modules/@openai/codex/bin/codex-aarch64-apple-darwin resume ${ID.b}` } : p));
  const m = machine(t, [...codexUnder(5000001, 5000003, `resume ${ID.a}`), ...older, { pid: 5000021, ppid: 1, comm: "-zsh" }]);
  m.write(`.codex/sessions/2026/12/17/rollout-a-${ID.a}.jsonl`, lines(
    sessionMeta(ID.a, "/srv/shop", "2026-12-17T10:00:00.000Z"),
    turnContext("2026-12-17T10:00:01.000Z", "gpt-5.4", "low", "low"),
    turnContext("2026-12-17T10:05:00.000Z", "gpt-5.5", null, "high"),
  ) + '{"timestamp":"2026-12-17T10:06:00.000Z","type":"turn_context","payload":{"model":"gpt-5.5","eff');
  m.write(`.codex/sessions/2026/12/17/rollout-b-${ID.b}.jsonl`, lines(
    sessionMeta(ID.b, "/srv/api", "2026-12-17T11:00:00.000Z"),
    turnContext("2026-12-17T11:00:01.000Z", "gpt-5.5", "medium", "low"),
  ));
  assert.deepEqual(m.run("models", "5000001", "5000011", "5000021", "not-a-pid"), {
    code: 0,
    out: "5000001\tgpt-5.5\thigh\t2026-12-17T10:05:00.000Z\n5000011\tgpt-5.5\tmedium\t2026-12-17T11:00:01.000Z\n",
  }, "a half-written last line is skipped; the shell without Codex has no line");
});

test("models: a Codex whose log has no turn yet has no line", (t) => {
  const m = machine(t, codexUnder(5000001, 5000003, `resume ${ID.a}`));
  m.write(`.codex/sessions/2026/12/17/rollout-a-${ID.a}.jsonl`, lines(sessionMeta(ID.a, "/srv/shop", "2026-12-17T10:00:00.000Z")));
  assert.deepEqual(m.run("models", "5000001"), { code: 0, out: "" });
});

test("discover: every interactive Claude Code and outermost terminal Codex running, with its log, name and app", (t) => {
  const procs = [
    { pid: 1, ppid: 0, comm: "/sbin/launchd" },
    // Claude Code in tmux: its server, a pane's shell, then claude.
    { pid: 5000100, ppid: 1, comm: "tmux" },
    { pid: 5000101, ppid: 5000100, tty: "ttys001", comm: "-zsh" },
    { pid: 5000102, ppid: 5000101, tty: "ttys001", comm: "claude" },
    // Claude Code in VS Code's extension, under its helper process.
    { pid: 5000200, ppid: 1, comm: "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)" },
    { pid: 5000201, ppid: 5000200, comm: "claude" },
    // Codex in iTerm2, with a Codex it started under it; another Codex with no terminal.
    { pid: 5000300, ppid: 1, comm: "/Applications/iTerm.app/Contents/MacOS/iTerm2" },
    ...codexUnder(5000301, 5000303, `resume ${ID.a}`).map((p) => (p.ppid === 1 ? { ...p, ppid: 5000300 } : p)),
    { pid: 5000304, ppid: 5000303, tty: "ttys003", comm: "codex", args: "codex exec --json review" },
    { pid: 5000400, ppid: 1, tty: "??", comm: "codex", args: "codex app-server" },
    { pid: 5000401, ppid: 1, tty: "?", comm: "codex", args: "codex app-server" }, // Linux's "no terminal"
    // Claude Code in VS Code's extension over Remote-SSH: on the remote host it runs under
    // VS Code's server (node), started by sshd; it says it's the extension.
    { pid: 5000210, ppid: 1, comm: "sshd" },
    { pid: 5000211, ppid: 5000210, comm: "bash" },
    { pid: 5000212, ppid: 5000211, comm: "node" },
    { pid: 5000213, ppid: 5000212, comm: "claude" },
    // Claude Code in an attached GNU screen in iTerm2: the nearest app is the one it runs in.
    { pid: 5000500, ppid: 1, comm: "/Applications/iTerm.app/Contents/MacOS/iTerm2" },
    { pid: 5000501, ppid: 5000500, tty: "ttys005", comm: "-zsh" },
    { pid: 5000502, ppid: 5000501, tty: "ttys005", comm: "screen" },
    { pid: 5000503, ppid: 5000502, comm: "SCREEN" },
    { pid: 5000504, ppid: 5000503, tty: "ttys006", comm: "-zsh" },
    { pid: 5000505, ppid: 5000504, tty: "ttys006", comm: "claude" },
    // A Claude Code session that isn't a person's terminal.
    { pid: 5000600, ppid: 1, comm: "claude" },
  ];
  const m = machine(t, procs);
  // Claude Code's own records (~/.claude/sessions/<pid>.json, keys as it writes them).
  const record = (pid, sessionId, more) => JSON.stringify({ pid, sessionId, cwd: "/srv/shop", startedAt: 1797540000000, kind: "interactive", entrypoint: "cli", version: "2.1.0", status: "busy", ...more });
  m.write(".claude/sessions/5000102.json", record(5000102, "s-tmux", { name: "Fix checkout", status: "waiting" }));
  m.write(".claude/sessions/5000201.json", record(5000201, "s-code", { entrypoint: "claude-vscode", status: "idle" }));
  m.write(".claude/sessions/5000213.json", record(5000213, "s-remote", { entrypoint: "claude-vscode", status: "idle" }));
  m.write(".claude/sessions/5000505.json", record(5000505, "s-screen", {}));
  // agents.py lists only "interactive" records (the only kind on this host's; the other kinds' names unverified).
  m.write(".claude/sessions/5000600.json", record(5000600, "s-other", { kind: "background" }));
  m.write(".claude/sessions/5000999.json", record(5000999, "s-gone", {})); // not running any more
  m.write(".claude/sessions/5000998.json", "{\"pid\": 50009"); // being written
  const oldLog = m.write(".claude/projects/-srv-old/s-tmux.jsonl", "{}\n", Date.now() / 1000 - 600);
  const tmuxLog = m.write(".claude/projects/-srv-shop/s-tmux.jsonl", "{}\n");
  m.write(`.codex/sessions/2026/12/17/rollout-a-${ID.a}.jsonl`, lines(sessionMeta(ID.a, "/srv/api", "2026-12-17T10:00:00.000Z")));
  m.write(".codex/session_index.jsonl", lines({ id: ID.a, thread_name: "Speed up the API tests", updated_at: "2026-12-17T10:00:00Z" }));
  assert.notEqual(oldLog, tmuxLog);
  const { code, out } = m.run("discover");
  assert.equal(code, 0);
  // The window orders them itself (src/lib/elsewhere.js); agents.py lists them as the filesystem does.
  const byPid = (list) => [...list].sort((a, b) => a.pid - b.pid);
  assert.deepEqual(byPid(JSON.parse(out).sessions), [
    { agent: "claude", pid: 5000102, ancestors: [5000101, 5000100, 1], cwd: "/srv/shop", session: "s-tmux", log: tmuxLog, title: "Fix checkout", status: "waiting", app: "tmux" },
    { agent: "claude", pid: 5000201, ancestors: [5000200, 1], cwd: "/srv/shop", session: "s-code", log: null, title: null, status: "idle", app: "VS Code" },
    { agent: "claude", pid: 5000213, ancestors: [5000212, 5000211, 5000210, 1], cwd: "/srv/shop", session: "s-remote", log: null, title: null, status: "idle", app: "VS Code" },
    { agent: "codex", pid: 5000303, ancestors: [5000302, 5000301, 5000300, 1], cwd: "/srv/api", session: ID.a, log: join(m.home, `.codex/sessions/2026/12/17/rollout-a-${ID.a}.jsonl`), title: "Speed up the API tests", status: null, app: "iTerm" },
    { agent: "claude", pid: 5000505, ancestors: [5000504, 5000503, 5000502, 5000501, 5000500, 1], cwd: "/srv/shop", session: "s-screen", log: null, title: null, status: "busy", app: "screen" },
  ], "the newest copy of a log; not a session that ended, one of another kind, a record being written, the Codex another started, or one with no terminal");
});

test("discover: a Codex with no log yet is still found, in the folder it runs in", (t) => {
  const m = machine(t);
  const project = join(m.root, "shop");
  mkdirSync(project);
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify([{ pid: 5000001, ppid: 1, tty: "pts/3", comm: "codex", args: "codex", cwd: project }]));
  assert.deepEqual(JSON.parse(m.run("discover").out), { sessions: [
    { agent: "codex", pid: 5000001, ancestors: [1], cwd: project, session: null, log: null, title: null, status: null, app: null },
  ] });
});

// Codex's state database: the threads table with the columns agents.py reads
// (named as in a real ~/.codex/state_5.sqlite), one row per [id, ...values].
const THREADS = ["id", "rollout_path", "updated_at", "updated_at_ms", "recency_at_ms", "source", "cwd", "title", "name", "archived", "first_user_message", "model", "reasoning_effort"];
function codexDatabase(home, path, rows) {
  const file = join(home, path);
  const make = `import json, sqlite3, sys
con = sqlite3.connect(sys.argv[1])
cols = json.loads(sys.argv[2])
con.execute("create table threads (%s)" % ", ".join(cols))
con.executemany("insert into threads values (%s)" % ", ".join("?" * len(cols)), json.loads(sys.argv[3]))
con.commit()`;
  mkdirSync(dirname(file), { recursive: true });
  // Isolated (-I) and in the test's home, so nothing of the developer's own Python setup runs.
  execFileSync("python3", ["-I", "-c", make, file, JSON.stringify(THREADS), JSON.stringify(rows)],
    { env: { ...process.env, HOME: home }, timeout: RUN_LIMIT });
}

test("codex-tasks: Codex's own list, newest first, with the running ones live", (t) => {
  const m = machine(t, codexUnder(5000001, 5000003, `resume ${ID.a}`));
  m.write(`.codex/sessions/2026/12/17/rollout-a-${ID.a}.jsonl`, lines(sessionMeta(ID.a, "/srv/api", "2026-12-17T10:00:00.000Z")));
  codexDatabase(m.home, ".codex/state_9.sqlite", [[ID.c, "/r/stale.jsonl", 900, 900000, 900000, "cli", "/srv/x", "From an older database", null, 0, "x", "m", null]]);
  codexDatabase(m.home, ".codex/state_10.sqlite", [
    [ID.a, "/r/a.jsonl", 300, 300000, 300500, "cli", "/srv/api", "Ignored title", "Speed up the API tests", 0, "make them fast", "gpt-5.5", "high"],
    [ID.b, "/r/b.jsonl", 100, null, null, "vscode", "/srv/shop", "Fix checkout", "  ", 0, "", "gpt-5.4", null],
    ["t-archived", "/r/x.jsonl", 400, 400000, 400000, "cli", "/srv/x", "Archived", null, 1, "", "m", null],
    ["t-guardian", "/r/g.jsonl", 500, 500000, 500000, '{"subagent":{"other":"guardian"}}', "/srv/api", "Guardian review", null, 0, "", "m", null],
  ]);
  const { code, out } = m.run("codex-tasks");
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), { sessions: [
    { agent: "codex", session: ID.a, name: "Speed up the API tests", first: "make them fast", project: "/srv/api", last_ts: 300500, file: "/r/a.jsonl", model: "gpt-5.5", effort: "high",
      live: { pid: 5000003, ancestors: [5000002, 5000001, 1] } },
    { agent: "codex", session: ID.b, name: "Fix checkout", first: null, project: "/srv/shop", last_ts: 100000, file: "/r/b.jsonl", model: "gpt-5.4", effort: null, live: null },
  ] }, "the newest database by its number; a blank name gives way to the title, an empty first message is none; not archived ones or Codex's helpers");
});

test("codex-tasks: without a database it can read, from Codex's session index and session files", (t) => {
  const m = machine(t);
  m.write(".codex/state_5.sqlite", "not a database"); // as an old SQLite finds Codex's
  const day = ".codex/sessions/2026/12/03";
  const at = (s) => Date.UTC(2026, 11, 3, 0, 0, s) / 1000;
  const named = m.write(`${day}/rollout-2026-12-03T00-00-00-${ID.a}.jsonl`, lines(sessionMeta(ID.a, "/srv/api", "2026-12-03T00:00:00.000Z")), at(10));
  m.write(`${day}/rollout-2026-12-03T00-00-01-${ID.b}.jsonl`, lines(sessionMeta(ID.b, "/srv/api", "2026-12-03T00:00:01.000Z", { subagent: "review" })), at(30));
  const unnamed = m.write(`${day}/rollout-2026-12-03T00-00-02-${ID.c}.jsonl`, lines(sessionMeta(ID.c, "/srv/shop", "2026-12-03T00:00:02.000Z")), at(20));
  m.write(`${day}/rollout-not-a-session.jsonl`, "{}\n");
  m.write(".codex/session_index.jsonl", lines(
    { id: ID.a, thread_name: "First name", updated_at: "2026-12-03T00:00:05.5Z" },
    { id: ID.a, thread_name: "Speed up the API tests", updated_at: "2030-01-02T00:00:00.123456789Z" },
    { id: ID.b, thread_name: "Review", updated_at: "2026-12-03T00:00:31Z" },
  ) + "not json\n");
  const { code, out } = m.run("codex-tasks");
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), { sessions: [
    { agent: "codex", session: ID.a, name: "Speed up the API tests", first: null, project: "/srv/api", last_ts: Date.UTC(2030, 0, 2), file: named, model: null, effort: null, live: null },
    { agent: "codex", session: ID.c, name: null, first: "Untitled task", project: "/srv/shop", last_ts: at(20) * 1000, file: unnamed, model: null, effort: null, live: null },
  ] }, "the latest name and its time; an unnamed one too; not Codex's helper or a file that isn't a session's");
});

test("codex-tasks: a home without Codex has none", (t) => {
  const m = machine(t);
  assert.deepEqual(m.run("codex-tasks"), { code: 0, out: '{"sessions": []}\n' });
});

// codex debug models: Codex's model list (keys as Codex 0.178 prints them).
const CODEX = (output) => `#!/bin/sh
[ "$1 $2" = "debug models" ] || exit 2
cat <<'EOF'
${output}
EOF
`;
const model = (slug, more = {}) => ({
  slug, display_name: slug.toUpperCase(), description: "x", default_reasoning_level: "medium", visibility: "list", priority: 1,
  supported_reasoning_levels: [{ effort: "low", description: "Fast" }, { effort: "medium", description: "Balanced" }, { effort: "high", description: "Deep" }], ...more,
});

test("codex-models: the models Codex lists, with their efforts, and the one its config chooses", (t) => {
  const m = machine(t);
  const codex = join(m.bin, "codex");
  writeFileSync(codex, CODEX(JSON.stringify({ models: [
    model("gpt-5.5"),
    model("gpt-5.4-mini", { display_name: "GPT-5.4 mini", supported_reasoning_levels: [{ effort: "low", description: "Fast" }], default_reasoning_level: "low" }),
    model("codex-auto-review", { visibility: "hide" }),
  ] })));
  chmodSync(codex, 0o755);
  m.write(".codex/config.toml", '# mine\nmodel_reasoning_effort = "high"\nmodel = "gpt-5.4-mini"\n\n[profiles.fast]\nmodel = "gpt-5.5"\n');
  assert.deepEqual(JSON.parse(m.run("codex-models", codex).out), {
    models: [
      { slug: "gpt-5.5", name: "GPT-5.5", efforts: ["low", "medium", "high"], effort: "medium" },
      { slug: "gpt-5.4-mini", name: "GPT-5.4 mini", efforts: ["low"], effort: "low" },
    ],
    default: "gpt-5.4-mini",
  }, "not hidden ones; the top-level model, not a profile's");
});

test("codex-models: a Codex that won't list them, or none, gives no models; a config without a model, no default", (t) => {
  const m = machine(t);
  const codex = join(m.bin, "codex");
  writeFileSync(codex, "#!/bin/sh\necho 'error: unknown command debug' >&2\nexit 2\n");
  chmodSync(codex, 0o755);
  m.write(".codex/config.toml", '[profiles.fast]\nmodel = "gpt-5.5"\n');
  assert.deepEqual(JSON.parse(m.run("codex-models", codex).out), { models: [], default: null });
  writeFileSync(codex, CODEX("not json"));
  assert.deepEqual(JSON.parse(m.run("codex-models", codex).out), { models: [], default: null });
  assert.deepEqual(JSON.parse(m.run("codex-models", join(m.bin, "no-codex")).out), { models: [], default: null });
  assert.deepEqual(JSON.parse(m.run("codex-models").out), { models: [], default: null });
});

// agents.py and the helper (sheepy_agent.py) wait on the programs they run the same way.
for (const [name, script] of [["agents.py", AGENTS], ["the helper", new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname]]) {
  test(`patience (${name}): a limit, or more only when Sheepy's tests ask for it`, () => {
    const say = (env) => execFileSync("python3", ["-I", "-c", `import importlib.util
spec = importlib.util.spec_from_file_location("script", ${JSON.stringify(script)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(m.patience(10), m.patience(200))`], { encoding: "utf8", timeout: RUN_LIMIT, env: { PATH: process.env.PATH, ...env } }).trim();
    const inTest = (patience) => say({ SHEEPY_PATIENCE: patience, SHEEPY_TEST_PROCESS: "4242" });
    assert.equal(say({}), "10 200", "real use: the limit as it is");
    assert.equal(say({ SHEEPY_PATIENCE: "120" }), "10 200", "real use with one set by chance: the limit as it is");
    assert.equal(inTest("120"), "120.0 200", "a test: at least what's asked, never less than the limit");
    assert.equal(inTest("0"), "10 200", "an impatient test: the limit");
    assert.equal(inTest("soon"), "10 200", "not a number: the limit");
    assert.equal(inTest("inf"), "10 200", "not a finite number: the limit, never no limit");
  });
}
