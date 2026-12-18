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
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, chmodSync, utimesSync, realpathSync, rmSync, symlinkSync } from "node:fs";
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

// Node's SQLite (node:sqlite: Node 22.13 and later, as CONTRIBUTING.md asks), loaded by the
// tests that make a stand-in for Codex's database. Without it they skip, saying why.
let DatabaseSync = null;
async function withSqlite(t) {
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
    return true;
  } catch {
    t.skip(`needs Node's SQLite (node:sqlite, Node 22.13 or later) for its stand-in database; this is Node ${process.versions.node}`);
    return false;
  }
}

// Whether the python3 the tests run can read Codex's database: its partial indexes need SQLite 3.8.
const READS_CODEX_DATABASE = spawnSync("python3", ["-I", "-c", "import sqlite3, sys; sys.exit(sqlite3.sqlite_version_info < (3, 8))"]).status === 0;

// ps(1): the processes in procs.json beside it ({ pid, ppid, tty, comm, args,
// etime, cwd }), in the columns asked for (-o name=), every one (-e) or one
// (-p pid). Its columns are padded as procps pads them; a -p for a process
// that isn't there prints nothing and fails, as ps does. A process's start
// (lstart) is its age (etime) before the time in `clock` beside it, which is
// when the machine was made: however long a run takes, its start stays put.
// Its age grows from then, as a real one does. It's written as macOS's ps
// writes it ("Fri Dec  4 10:00:00 2026", the day padded). In a French locale
// (machine() runs agents.py in one), its weekday and month are French words,
// none of them English ones (without accents here). A process's `weekday`
// takes the place of its start's weekday, in any locale.
const PS = `#!/usr/bin/env python3
import json, os, sys, time
here = os.path.dirname(sys.argv[0])
clock = float(open(os.path.join(here, "clock")).read())
locale = os.environ.get("LC_ALL") or os.environ.get("LC_TIME") or os.environ.get("LANG") or "C"
DAYS, MONTHS = "Mon Tue Wed Thu Fri Sat Sun".split(), "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()
if locale.startswith("fr"):
    DAYS, MONTHS = "lun. mar. mer. jeu. ven. sam. dim.".split(), "janv. fevr. mars avr. mai juin juil. aout sept. oct. nov. dec.".split()

def lstart(t, weekday):
    return "%s %s %2d %02d:%02d:%02d %d" % (weekday or DAYS[t.tm_wday], MONTHS[t.tm_mon - 1], t.tm_mday, t.tm_hour, t.tm_min, t.tm_sec, t.tm_year)

def age(etime):
    e = etime.strip()
    days = int(e.split("-")[0]) if "-" in e else 0
    parts = [int(x) for x in e.split("-")[-1].split(":")]
    while len(parts) < 3:
        parts.insert(0, 0)
    return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2]

def start(etime, weekday=None):
    return lstart(time.localtime(clock - age(etime)), weekday) if etime.strip() else ""

def elapsed(etime):
    if not etime.strip():
        return ""
    s = age(etime) + int(time.time() - clock)
    d, s = divmod(s, 86400)
    h, s = divmod(s, 3600)
    m, s = divmod(s, 60)
    return "%d-%02d:%02d:%02d" % (d, h, m, s) if d else "%02d:%02d:%02d" % (h, m, s) if h else "%02d:%02d" % (m, s)

with open(os.path.join(here, "calls.log"), "a") as log:
    log.write(" ".join(["ps"] + sys.argv[1:]) + "\\n")
procs = json.load(open(os.path.join(here, "procs.json")))
cols, only, args = [], None, sys.argv[1:]
for i, a in enumerate(args):
    if a == "-o":
        cols.append(args[i + 1].rstrip("="))
    elif a == "-p":
        only = int(args[i + 1])
picked = [p for p in procs if only is None or p["pid"] == only]
for p in picked:
    cells = {"pid": "%7d" % p["pid"], "ppid": "%7d" % p["ppid"], "tty": "%-8s" % p.get("tty", "?"),
             "comm": p["comm"], "args": p.get("args") or p["comm"], "lstart": start(p.get("etime", "00:01"), p.get("weekday")), "etime": "%11s" % elapsed(p.get("etime", "00:01"))}
    print(" ".join(cells[c] for c in cols))
sys.exit(0 if picked else 1)
`;

// lsof in field output (p<pid>, then f<descriptor> and n<name> for each file), from the same
// procs.json: `-p <pid>,<pid>... -Fpfn` gives each process's folder and the files it has open
// (`files`, none if not given). A process with `lsof: false` it can't see, as another user's:
// nothing for it, and it fails, as for a process that isn't there. With a file `lsof-hangs`
// beside it, it hangs. Both stand-ins add each command line they're given to calls.log.
const LSOF = `#!/usr/bin/env python3
import json, os, sys, time
here = os.path.dirname(sys.argv[0])
with open(os.path.join(here, "calls.log"), "a") as log:
    log.write(" ".join(["lsof"] + sys.argv[1:]) + "\\n")
if os.path.exists(os.path.join(here, "lsof-hangs")):
    time.sleep(120)
procs = json.load(open(os.path.join(here, "procs.json")))
args = sys.argv[1:]
pids = [int(pid) for pid in args[args.index("-p") + 1].split(",")]
shown = [p for p in procs if p["pid"] in pids and p.get("lsof", True)]
for p in shown:
    print("p%d" % p["pid"])
    if p.get("cwd"):
        print("fcwd\\nn%s" % p["cwd"])
    for i, name in enumerate(p.get("files", [])):
        print("f%d\\nn%s" % (i + 3, name))
sys.exit(0 if len(shown) == len(pids) else 1)
`;

/** A machine for agents.py: a home, a bin folder with ps and lsof, a stand-in for /proc (empty: the
 * open files of its processes can't be read there), and `procs` running; gone when test `t` is done.
 * `holds(pid, paths)` gives a process those open files in the stand-in /proc; `noProc()` makes it a
 * machine without /proc, as macOS is, where lsof is asked. */
function machine(t, procs = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sheepy-agents-")));
  const home = join(root, "home");
  const bin = join(root, "bin");
  // A French locale, as Sheepy may take from the login shell: ps is to be asked in C's words.
  const env = { SHEEPY_PROC: join(root, "proc"), LC_TIME: "fr_FR.UTF-8" };
  mkdirSync(home);
  mkdirSync(bin);
  mkdirSync(env.SHEEPY_PROC);
  const holds = (pid, paths) => {
    const fd = join(env.SHEEPY_PROC, String(pid), "fd");
    mkdirSync(fd, { recursive: true });
    paths.forEach((path, i) => symlinkSync(path, join(fd, String(i + 3))));
  };
  const noProc = () => { env.SHEEPY_PROC = join(root, "no-proc"); };
  // Patient, as Sheepy's own tests are (src-tauri/src/hc/fake.rs PATIENT):
  // on a busy computer a stand-in can take longer than agents.py's limits.
  // A test of a limit itself makes it impatient: agents.py's own limits.
  let patience = PATIENCE_ENV;
  const impatient = () => { patience = {}; };
  for (const [name, script] of [["ps", PS], ["lsof", LSOF]]) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(bin, "procs.json"), JSON.stringify(procs));
  writeFileSync(join(bin, "clock"), String(Date.now() / 1000));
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
      env: { ...process.env, ...env, HOME: home, PATH: `${bin}:${process.env.PATH}`, PYTHONDONTWRITEBYTECODE: "1", ...patience },
    });
    assert.equal(done.error?.code, undefined, `agents.py ${args.join(" ")} ended within ${RUN_LIMIT / 1000} s`);
    assert.equal(done.stderr, "", "agents.py said nothing on stderr");
    return { code: done.status, out: done.stdout };
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, bin, env, write, run, holds, noProc, impatient };
}

const lines = (...records) => records.map((r) => JSON.stringify(r) + "\n").join("");
// A rollout's first line, as Codex writes it (keys from a real rollout).
// `threadSource`: what the program that asked for the session called it, if anything.
const sessionMeta = (id, cwd, timestamp, source = "cli", threadSource = undefined) =>
  ({ timestamp, type: "session_meta", payload: { id, timestamp, cwd, originator: "codex_cli_rs", cli_version: "0.178.0", source,
    ...(threadSource ? { thread_source: threadSource } : {}) } });
// A turn's context, as Codex writes one before each turn.
const turnContext = (timestamp, model, effort, collaborationEffort) => ({
  timestamp, type: "turn_context",
  payload: { cwd: "/srv/shop", approval_policy: "on-request", model, effort, summary: "auto",
    collaboration_mode: { mode: "default", settings: { model, reasoning_effort: collaborationEffort } } },
});
const ID = { a: "01a23855-5da6-7f80-8d85-de4997dc944b", b: "01a23855-5da6-7f80-8d85-de4997dc944c", c: "01a23855-5da6-7f80-8d85-de4997dc944d", d: "01a23855-5da6-7f80-8d85-de4997dc944e",
  e: "01a23855-5da6-7f80-8d85-de4997dc944f", f: "01a23855-5da6-7f80-8d85-de4997dc9450", g: "01a23855-5da6-7f80-8d85-de4997dc9451",
  h: "01a23855-5da6-7f80-8d85-de4997dc9452", k: "01a23855-5da6-7f80-8d85-de4997dc9453", l: "01a23855-5da6-7f80-8d85-de4997dc9454",
  n: "01a23855-5da6-7f80-8d85-de4997dc9455", p: "01a23855-5da6-7f80-8d85-de4997dc9456", q: "01a23855-5da6-7f80-8d85-de4997dc9457",
  s: "01a23855-5da6-7f80-8d85-de4997dc9458", r: "01a23855-5da6-7f80-8d85-de4997dc9459", x: "01a23855-5da6-7f80-8d85-de4997dc945a",
  y: "01a23855-5da6-7f80-8d85-de4997dc945b", v: "01a23855-5da6-7f80-8d85-de4997dc945c" };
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

test("locate: a log begun well before the Codex, or well after, isn't its own", (t) => {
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

// `codex resume [SESSION_ID] [PROMPT]`. What isn't an id (Codex's ThreadId, a UUID) is a
// label: Codex resumes the one session, not archived and not a sub-agent, whose label is
// exactly that argument. A label is the session's name, or, when it has none, its preview
// (usually its first message); a legacy session's name is its title when that isn't its first
// message, else its name in the session index (codex-rs/tui/src/named_session_lookup.rs:46-53,
// 129-131; codex-rs/thread-store/src/local/helpers.rs:131-134, 273-303). ps shows the label
// and any prompt after it as one line, and a new Codex's prompt that begins with "resume <a
// label>" the same way. A resumed session appends to its log, and writes to it once the session
// starts work (codex-rs/core/src/session/mod.rs:2045-2060); a new one writes a log of its own.
//
// The sessions here, by their key in ID:
//   a  index names "First try", then "Checkout timeout fix"; two logs (`newer` is written
//      last) and a copy whose file name only contains a's id
//   b, h  both named "Review" in the index
//   c  named "Payments review" in the database; k, a sub-agent of it, has the same name
//   d  the log begun in the folder as this Codex started, when `started`
//   e  index name "Lost", no log
//   f  index name "Nightly  build" (spaces as Codex keeps them)
//   l  a legacy session whose title, "Old checkout notes", isn't its first message
//   n  named "Release prep", with the preview "Draft the release notes"
//   p  no name; preview "Nightly build fails on arm64" (begins with f's name)
//   q  no name; preview "Speed up the API tests"
//   s  named "Shelved", archived; "Parked work" in the index
//   k  also "Totals check" in the index; its log begins `subagent` s after this Codex, if given
//   x  named "Nightly report", a `codex exec` session (Codex resumes only its own and VS Code's)
//   v  named "Editor work", a VS Code session
//   outside, notes  when `outside`: a copy of b's log outside ~/.codex/sessions, and a file
//      in a day's folder there that isn't a log
//   g  the log begun 10 s before the codex-linux-sandbox child started, when `child`
//   a_ a's log since a prompt of it was edited (rollout-<time>-<a>_<r>.jsonl), when `edited`
//   late  a new session's log begun 11 minutes after this Codex started, when `late`
// and damaged index entries: "Weird" (id "*"), "Starred" (an id with more than one), and
// "Unnumbered" (no id).
//
// A machine where a Codex, run for 5 minutes in ~/shop (`etime`, as ps gives it), has `args`
// on its command line. `fresh`: the keys whose logs have been written since it started;
// `before`: those written 30 s before it started (the rest were written two hours ago).
// `database`: Codex's ("codex"); one from a Codex between migrations 0041 and 0064, with names
// and previews but not yet the partial index, which an SQLite before 3.8 can read too
// ("unindexed"); an older Codex's without name, preview or history_mode ("older"); one that
// can't be read ("unreadable"); or none ("none"). A database other than "unreadable" or "none"
// needs withSqlite first. `others(project, logs)`: more processes running. `holds`: { pid:
// [keys] }, the logs those processes have open, seen `via` the stand-in /proc ("proc") or lsof
// ("lsof", on a machine without /proc).
function resumedByLabel(t, args, { fresh = [], before = [], started = false, child = false, newer = 0, database = "codex",
  etime = "05:00", subagent = null, edited = false, late = false, outside = false, others = () => [], holds = {}, via = "proc" } = {}) {
  const began = Date.now() - 300 * SECOND;
  const m = machine(t);
  const project = join(m.root, "shop");
  mkdirSync(project);
  const procs = codexUnder(5000001, 5000003, args, { etime, cwd: project });
  if (child) {
    procs.push({ pid: 5000004, ppid: 5000003, tty: "ttys003", comm: "codex-linux-sandbox", etime: "00:10", cwd: project,
      args: "/opt/homebrew/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex-linux-sandbox --sandbox-policy-cwd . -- npm test" });
  }
  const day = ".codex/sessions/2026/12";
  const now = Date.now() / 1000;
  const written = (key) => (fresh.includes(key) ? now - 60 : before.includes(key) ? now - 330 : now - 7200);
  const log = (key, date, at, mtime = written(key)) =>
    m.write(`${day}/${date.slice(8, 10)}/rollout-${date}T10-00-00-${ID[key]}.jsonl`, lines(sessionMeta(ID[key], project, iso(at))), mtime);
  const a = [log("a", "2026-12-01", began - 400 * HOUR, written("a") - (newer === 0 ? 0 : 60)), log("a", "2026-12-05", began - 300 * HOUR, written("a") - (newer === 1 ? 0 : 60))];
  const logs = { a: a[newer] };
  for (const [key, date] of [["b", "2026-12-02"], ["h", "2026-12-07"], ["c", "2026-12-03"], ["f", "2026-12-04"], ["l", "2026-11-20"], ["n", "2026-11-21"], ["p", "2026-11-22"], ["q", "2026-11-23"], ["s", "2026-11-24"], ["v", "2026-11-25"]]) {
    logs[key] = log(key, date, began - 100 * HOUR);
  }
  m.write(`${day}/06/rollout-2026-12-06T10-00-00-${ID.a}.copy.jsonl`, lines(sessionMeta(ID.a, project, iso(began - 200 * HOUR))), now);
  if (started) logs.d = m.write(`${day}/18/rollout-2026-12-18T10-00-00-${ID.d}.jsonl`, lines(sessionMeta(ID.d, project, iso(began + 2 * SECOND))));
  if (child) logs.g = m.write(`${day}/18/rollout-2026-12-18T10-04-40-${ID.g}.jsonl`, lines(sessionMeta(ID.g, project, iso(Date.now() - 20 * SECOND))));
  if (subagent !== null) {
    const source = { subagent: { thread_spawn: { parent_thread_id: ID.c } } };
    logs.k = m.write(`${day}/18/rollout-2026-12-18T10-01-00-${ID.k}.jsonl`, lines(sessionMeta(ID.k, project, iso(began + subagent * SECOND), source)));
  }
  if (edited) {
    logs.a_ = m.write(`${day}/08/rollout-2026-12-08T10-00-00-${ID.a}_${ID.r}.jsonl`, lines(sessionMeta(ID.a, project, iso(began - 400 * HOUR))),
      fresh.includes("a_") ? now - 30 : written("a") + 30);
  }
  if (outside) {
    logs.outside = join(m.root, "export", `rollout-2026-12-02T10-00-00-${ID.b}.jsonl`);
    mkdirSync(dirname(logs.outside));
    writeFileSync(logs.outside, lines(sessionMeta(ID.b, project, iso(began - 100 * HOUR))));
    logs.notes = m.write(`${day}/18/notes.txt`, "not a log\n");
  }
  if (late) logs.late = m.write(`${day}/18/rollout-2026-12-18T10-11-00-${ID.y}.jsonl`, lines(sessionMeta(ID.y, project, iso(began + 660 * SECOND))));
  m.write(".codex/session_index.jsonl", lines(
    { id: ID.a, thread_name: "First try", updated_at: "2026-12-01T10:00:00Z" },
    ["a line that isn't an object"],
    { id: ID.a, thread_name: "Checkout timeout fix", updated_at: "2026-12-01T11:00:00Z" },
    { id: ID.b, thread_name: "Review", updated_at: "2026-12-02T11:00:00Z" },
    { id: ID.h, thread_name: "Review", updated_at: "2026-12-07T11:00:00Z" },
    { id: ID.f, thread_name: "Nightly  build\t", updated_at: "2026-12-04T11:00:00Z" },
    { id: ID.e, thread_name: "Lost", updated_at: "2026-12-05T11:00:00Z" },
    { id: ID.s, thread_name: "Parked work", updated_at: "2026-11-24T11:00:00Z" },
    { id: ID.k, thread_name: "Totals check", updated_at: "2026-12-03T12:00:00Z" },
    { id: "*", thread_name: "Weird", updated_at: "2026-12-06T11:00:00Z" },
    { id: `*${ID.b}`, thread_name: "Starred", updated_at: "2026-12-06T11:30:00Z" },
    { thread_name: "Unnumbered", updated_at: "2026-12-06T12:00:00Z" },
  ) + "not json\n");
  const row = (key, { source = "cli", title = "", name = null, archived = 0, first = "", preview = first, mode = "paginated" } = {}) =>
    [ID[key], logs[key] ?? `/r/${key}.jsonl`, 100, null, null, source, project, title, name, archived, first, "gpt-5.5", null, preview, mode];
  const rows = [
    row("c", { title: "Payments code review", name: "Payments review", first: "review payments" }),
    row("k", { source: JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: ID.c } } }), name: "Payments review", first: "check the totals" }),
    row("d", { title: "Review", first: "" }),
    row("l", { title: "Old checkout notes", first: "fix checkout", mode: "legacy" }),
    row("n", { name: "Release prep", first: "Draft the release notes" }),
    row("p", { title: "Nightly build fails on arm64", first: "Nightly build fails on arm64" }),
    row("q", { title: "Speed up the API tests", first: "Speed up the API tests" }),
    row("s", { name: "Shelved", archived: 1, first: "park this" }),
    row("x", { source: "exec", name: "Nightly report", first: "write the nightly report" }),
    row("v", { source: "vscode", name: "Editor work", first: "tidy the editor settings" }),
  ];
  const db = join(m.home, ".codex/state_5.sqlite");
  if (["codex", "unindexed", "older"].includes(database)) {
    codexDatabase(m.home, ".codex/state_5.sqlite", rows, { older: database === "older", indexed: database === "codex" });
  }
  if (database === "unreadable") m.write(".codex/state_5.sqlite", "not a database");
  procs.push(...others(project, logs));
  if (via === "lsof") m.noProc();
  for (const [pid, keys] of Object.entries(holds)) {
    const paths = keys.map((key) => logs[key]);
    if (via === "proc") m.holds(pid, paths);
    else procs.find((p) => p.pid === Number(pid)).files = paths;
  }
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify(procs));
  return { m, logs, db, project };
}

const found = (log) => (log ? { code: 0, out: log + "\n" } : { code: 1, out: "" });
// What a python3 whose SQLite can't read Codex's database gives instead: none, since a label
// only the database holds can't be told from a prompt, nor a name and a prompt from a preview.
const readable = (key, database) => (database === "unindexed" || READS_CODEX_DATABASE ? key : null);
// The databases with names and previews: Codex's, and one every SQLite reads (so the label
// rules run on Python 3.7 too).
const LABELLED = ["codex", "unindexed"];

test("locate: a Codex resumed by a label has that session's log once it's been written since the Codex started, its database only read", async (t) => {
  if (!(await withSqlite(t))) return;
  const cases = (database) => [
    ["resume Checkout timeout fix", "a", "a", "its name in the index (its latest)"],
    ["resume Checkout timeout fix go on with the tests", "a", readable("a", database), "a name, then a prompt"],
    ["resume First try", "a", "a", "the name it had before (the index keeps it)"],
    ["resume Nightly build", "f", "f", "a name with its spaces as ps shows them"],
    ["resume Payments review", "c", readable("c", database), "its name in the database (not its sub-agent's, the same)"],
    ["resume Speed up the API tests", "q", readable("q", database), "no name: its preview"],
    ["resume Old checkout notes", "l", readable("l", database), "a legacy session's title"],
    ["resume Editor work", "v", readable("v", database), "a VS Code session's name"],
  ];
  for (const database of LABELLED) {
    for (const newer of [0, 1]) {
      for (const [args, fresh, want, note] of cases(database)) {
        const { m, logs, db } = resumedByLabel(t, args, { fresh: [fresh], newer, database });
        const before = [readFileSync(db), readFileSync(db + "-wal")];
        assert.deepEqual(m.run("locate", "5000001"), found(logs[want]), `${database} database, ${args}: ${note} (log ${newer} of a's written last)`);
        assert.deepEqual([readFileSync(db), readFileSync(db + "-wal")], before, `${args}: Codex's database and its -wal are as they were`);
      }
    }
  }
});

test("locate: a Codex resumed by a label whose log hasn't been written since it started has none yet", async (t) => {
  if (!(await withSqlite(t))) return;
  const cases = [
    ["resume Checkout timeout fix", "a resume before its first turn, or a new Codex's prompt before its own log"],
    ["resume Checkout timeout fix and add tests", "a session's name, then words: a new Codex's prompt can begin so"],
    ["resume Speed up the API tests", "a preview"],
  ];
  for (const database of LABELLED) {
    const got = cases.map(([args, note]) => [args, note, resumedByLabel(t, args, { database }).m.run("locate", "5000001")]);
    assert.deepEqual(got, cases.map(([args, note]) => [args, note, found(null)]), `${database} database`);
    const both = resumedByLabel(t, "resume Review", { fresh: ["b", "h"], database });
    assert.deepEqual(both.m.run("locate", "5000001"), found(null), `${database} database: two sessions named so, both written since it started`);
    const closed = resumedByLabel(t, "resume Checkout timeout fix", { before: ["a"], database });
    assert.deepEqual(closed.m.run("locate", "5000001"), found(null), `${database} database: its log last written 30 s before this Codex started`);
    const prefixed = resumedByLabel(t, "resume Nightly build fails on arm64", { fresh: ["f", "p"], database });
    assert.deepEqual(prefixed.m.run("locate", "5000001"), found(null), `${database} database: a preview that begins with another session's name: either could be meant`);
  }
});

test("locate: a Codex resumed by a label that can't be told has no log, not one begun as it started or a process under it's", async (t) => {
  if (!(await withSqlite(t))) return;
  const cases = [
    ["resume Checkout timeout fix", ["a"], "a session's name and its log written since, but also a log begun as it started"],
    ["resume Checkout timeout fix and add tests", ["a"], "the same, with words after the name"],
    ["resume Review", ["b", "h"], "two sessions named so"],
    ["resume --last", [], "the most recent one Codex chose: not on its command line"],
    ["resume", [], "Codex's picker: not on its command line"],
    ["resume Lost", [], "the one session so named has no log here"],
    [`resume ${ID.e}`, [], "the session by its id, which has no log here"],
    ["resume Weird", [], "the index's entry for that name has no session's id"],
    ["resume Unnumbered", [], "the index's entry for that name has no id"],
    ["resume Starred", [], "the index's entry for that name has more than a session's id"],
    ["resume Payments review", ["c"], "named in the database, but also a log begun as it started"],
    ["resume Nightly build fails on arm64", ["p"], "a preview that begins with another session's name: two could be meant"],
    ["resume Speed up the API tests", ["q"], "a preview, but also a log begun as it started"],
  ];
  for (const database of LABELLED) {
    const got = cases.map(([args, fresh, note]) => [args, note, resumedByLabel(t, args, { fresh, started: true, child: true, database }).m.run("locate", "5000001")]);
    assert.deepEqual(got, cases.map(([args, , note]) => [args, note, found(null)]), `${database} database`);
  }
});

test("locate: a new Codex whose prompt begins with \"resume\" and no session's label: its own log", async (t) => {
  if (!(await withSqlite(t))) return;
  const cases = [
    ["resume Reviewer notes", "a prompt that begins with a name's first word"],
    ["resume Draft the release notes", "a named session's preview isn't its label"],
    ["resume Shelved", "an archived session's name: Codex doesn't resume those"],
    ["resume Payments code review", "a session's title isn't its label once it has a name in the database"],
    ["resume Parked work", "an archived session's name in the index"],
    ["resume Totals check", "a sub-agent's name in the index"],
    ["resume Nightly report", "a `codex exec` session's name: Codex resumes only its own and VS Code's (tui/src/lib.rs:769-778)"],
  ];
  for (const database of LABELLED) {
    for (const [args, note] of cases) {
      const { m, logs } = resumedByLabel(t, args, { started: true, child: true, database });
      assert.deepEqual(m.run("locate", "5000001"), found(logs[readable("d", database)]), `${database} database, ${args}: ${note}`);
    }
  }
});

test("locate: without Codex's database, by its index alone", (t) => {
  const none = [
    ["resume --last", "the most recent one Codex chose"],
    [`resume ${ID.e}`, "the session by its id, which has no log here"],
    ["resume Review", "two sessions named so"],
  ];
  const got = none.map(([args, note]) => [args, note, resumedByLabel(t, args, { fresh: ["b", "h"], started: true, child: true, database: "none" }).m.run("locate", "5000001")]);
  assert.deepEqual(got, none.map(([args, note]) => [args, note, found(null)]));
  const prompt = resumedByLabel(t, "resume Reviewer notes", { started: true, child: true, database: "none" });
  assert.deepEqual(prompt.m.run("locate", "5000001"), found(prompt.logs.d), "a prompt: its own log");
  const named = resumedByLabel(t, "resume Checkout timeout fix", { fresh: ["a"], database: "none" });
  assert.deepEqual(named.m.run("locate", "5000001"), found(named.logs.a), "a name in the index");
  const ageless = resumedByLabel(t, "resume Checkout timeout fix", { fresh: ["a"], etime: "", database: "none" });
  assert.deepEqual(ageless.m.run("locate", "5000001"), found(null), "a name, but ps doesn't say when the Codex started (it has just ended)");
});

test("locate: an older Codex's database, without names or previews, is read for what it has", async (t) => {
  if (!(await withSqlite(t))) return;
  const prompt = resumedByLabel(t, "resume the work on payments", { started: true, database: "older" });
  assert.deepEqual(prompt.m.run("locate", "5000001"), found(prompt.logs.d), "a prompt: its own log, as it can't be a name there");
  const legacy = resumedByLabel(t, "resume Old checkout notes", { fresh: ["l"], database: "older" });
  assert.deepEqual(legacy.m.run("locate", "5000001"), found(legacy.logs.l), "a title it has");
  const first = resumedByLabel(t, "resume Speed up the API tests", { fresh: ["q"], database: "older" });
  assert.deepEqual(first.m.run("locate", "5000001"), found(first.logs.q), "without previews, an unnamed session's first message");
  for (const [args, note] of [["resume park this", "an archived session's first message"], ["resume check the totals", "a sub-agent's first message"]]) {
    const { m, logs } = resumedByLabel(t, args, { started: true, database: "older" });
    assert.deepEqual(m.run("locate", "5000001"), found(logs.d), `${args}: ${note} isn't a label Codex resumes by: a prompt, its own log`);
  }
});

test("locate: when Codex's database can't be read, its index still names sessions, and a label only the database could hold can't be told", (t) => {
  const cases = [
    ["resume Payments review", { started: true }, null, "a name in the database: not the log begun as it started"],
    ["resume Reviewer notes", { started: true }, null, "a prompt, which can't be told from a label there: not the log begun as it started"],
    ["resume Checkout timeout fix", { fresh: ["a"] }, "a", "a name in the index: still that session's log"],
    ["resume Checkout timeout fix go on with the tests", { fresh: ["a"] }, null, "a name, then words: they could be another session's preview there"],
  ];
  for (const [args, options, want, note] of cases) {
    const { m, logs } = resumedByLabel(t, args, { ...options, database: "unreadable" });
    assert.deepEqual(m.run("locate", "5000001"), found(logs[want]), `${args}: ${note}`);
  }
});

test("locate: an id as Codex takes one, written any of its ways, is that session's; a name that only looks like one is a name", (t) => {
  const simple = ID.f.replaceAll("-", "");
  const cases = [
    [`resume {${ID.a}}`, "a", "in braces"],
    [`resume urn:uuid:${ID.b}`, "b", "after urn:uuid:"],
    [`resume ${simple.toUpperCase()}`, "f", "32 hex digits, in capitals"],
    ["resume checkout-timeout-fix-2", null, "16 or more letters and dashes: a name, and no session has it"],
    [`exec resume ${ID.a}`, "a", "`codex exec resume <id>`"],
    [`exec --json resume ${ID.a}`, "a", "`codex exec` with an option, then `resume <id>` (codex-rs/cli/src/main.rs:3218)"],
  ];
  for (const [args, want, note] of cases) {
    const { m, logs } = resumedByLabel(t, args, { database: "none" });
    assert.deepEqual(m.run("locate", "5000001"), found(logs[want]), `${args}: ${note}`);
  }
  for (const name of ["checkout-timeout-fix-2", `ticket-${ID.b}`]) {
    const named = resumedByLabel(t, `resume ${name}`, { fresh: ["a"], database: "none" });
    named.m.write(".codex/session_index.jsonl", lines({ id: ID.a, thread_name: name, updated_at: "2026-12-01T11:00:00Z" }));
    assert.deepEqual(named.m.run("locate", "5000001"), found(named.logs.a), `${name}: a name that looks like an id, or has one in it, is that session's name`);
  }
});

test("locate: only the outermost Codex is asked, not a codex-named process under it begun near another session's log", (t) => {
  // A new Codex, run for 20 minutes in ~/shop through npm's node wrapper (not codex-named, so the
  // native codex under it is the outermost), whose own log isn't written yet. 10 s ago it started
  // a process with a codex name; another session's log began in the folder 10 s before that.
  const under = [
    ["codex-linux-sandbox", "/opt/homebrew/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex-linux-sandbox --sandbox-policy-cwd . -- npm test", "its sandbox"],
    ["codex-code-mode-host", "/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex-code-mode-host", "its code-mode host"],
    ["codex", "codex exec summarise the diff", "a Codex one of its commands runs"],
  ];
  for (const own of [false, true]) {
    for (const [comm, args, note] of under) {
      const m = machine(t);
      const project = join(m.root, "shop");
      mkdirSync(project);
      writeFileSync(join(m.bin, "procs.json"), JSON.stringify([
        ...codexUnder(5000001, 5000003, "", { etime: "20:00", cwd: project }),
        { pid: 5000004, ppid: 5000003, tty: "ttys003", comm: "bash", args: "/bin/bash -lc npm test", etime: "00:11", cwd: project },
        { pid: 5000005, ppid: 5000004, tty: "ttys003", comm, args, etime: "00:10", cwd: project },
      ]));
      const day = ".codex/sessions/2026/12/18";
      m.write(`${day}/rollout-2026-12-18T10-19-40-${ID.g}.jsonl`, lines(sessionMeta(ID.g, project, iso(Date.now() - 20 * SECOND))));
      const log = own ? m.write(`${day}/rollout-2026-12-18T10-00-02-${ID.d}.jsonl`, lines(sessionMeta(ID.d, project, iso(Date.now() - 1198 * SECOND)))) : null;
      assert.deepEqual(m.run("locate", "5000001"), found(log), own ? `${note}: its own log, once written` : `${note}: none yet, not the log begun as that process started`);
    }
  }
});

test("locate: \"resume\" after other words, Codex's options or a prompt's, can't be told: none", (t) => {
  // Codex takes its options before a command (`codex [OPTIONS] <COMMAND> [ARGS]`,
  // codex-rs/cli/src/main.rs:124; its own tests parse `codex --profile work resume`, :3106), and
  // ps shows a prompt with the word "resume" in it the same way.
  const none = [
    ["-m o3 resume Checkout timeout fix", ["a"], "options, then a session's name"],
    ["--search resume Checkout timeout fix", ["a"], "a flag without a value (codex-rs/tui/src/cli.rs:91-92), then a name"],
    ["--profile work resume", [], "options, then Codex's picker"],
    ["-c model=o3 resume Review", ["b"], "options, then a name"],
    ["fix the resume flow", [], "a prompt with the word in it"],
    [`why does codex resume ${ID.a} pick the wrong log`, ["a"], "a prompt with \"resume <an id>\" in it"],
  ];
  const got = none.map(([args, fresh, note]) => [args, note, resumedByLabel(t, args, { fresh, started: true, database: "none" }).m.run("locate", "5000001")]);
  assert.deepEqual(got, none.map(([args, , note]) => [args, note, found(null)]), "not the log begun as it started, nor the named session's");
  const prompt = resumedByLabel(t, "fix the resumed upload", { started: true, database: "none" });
  assert.deepEqual(prompt.m.run("locate", "5000001"), found(prompt.logs.d), "a word that only begins with it: a prompt, its own log");
  const id = resumedByLabel(t, `-m o3 resume ${ID.a}`, { database: "none" });
  assert.deepEqual(id.m.run("locate", "5000001"), found(id.logs.a), "options, then an id: that session's log");
});

test("locate: the log the outermost Codex has open is its own, whatever its command line", (t) => {
  // Codex keeps its log open while the session runs (codex-rs/rollout/src/recorder.rs:1741-1743,
  // opened as a resume starts, :983-985, and as a new session first writes, :1881-1893), in the
  // process the session runs in: the Codex itself without its shared background server.
  const cases = [
    ["resume Checkout timeout fix", { holds: ["a"] }, "a", "a label, before the session has written"],
    [`resume ${ID.a}`, { holds: ["a_"], edited: true }, "a_", "an id: the log it has open, since a prompt was edited"],
    ["-m o3 resume Checkout timeout fix", { holds: ["a"] }, "a", "options, then a label"],
    ["resume Review", { holds: ["h"] }, "h", "a label two sessions have"],
    ["fix the resume flow", { holds: ["d"], started: true }, "d", "a prompt with the word in it"],
    ["", { holds: ["late"], late: true }, "late", "a new Codex whose log began 11 minutes after it started"],
    ["resume Checkout timeout fix", { holds: ["a", "k"], subagent: 20 }, "a", "its log and a sub-agent's: its own"],
    ["resume Checkout timeout fix", { holds: ["a", "outside"], outside: true }, "a", "its log and a copy outside Codex's sessions: its own"],
    ["resume Checkout timeout fix", { holds: ["a", "notes"], outside: true }, "a", "its log and a file beside Codex's logs that isn't one: its own"],
    ["resume Review", { holds: ["b", "h"], fresh: ["b", "h"] }, null, "two sessions' logs: as by its command line, none"],
    [`resume ${ID.b}`, { holds: ["b", "h"] }, "b", "two sessions' logs: as by its command line, the id's"],
    [`resume ${ID.a}`, { holds: ["a", "a_"], edited: true }, "a_", "both of its session's logs: the one written last"],
  ];
  for (const via of ["proc", "lsof"]) {
    for (const [args, options, want, note] of cases) {
      const { m, logs } = resumedByLabel(t, args, { ...options, holds: { 5000003: options.holds }, via, database: "none" });
      assert.deepEqual(m.run("locate", "5000001"), found(logs[want]), `${via}, ${args}: ${note}`);
    }
  }
  const host = resumedByLabel(t, "", { started: true, database: "none", others: (project) => [{ pid: 5000005, ppid: 5000003, tty: "ttys003",
    comm: "codex-code-mode-host", etime: "04:58", cwd: project, args: "/opt/homebrew/lib/node_modules/@openai/codex/vendor/codex/codex-code-mode-host" }] });
  assert.deepEqual(host.m.run("locate", "5000001"), found(host.logs.d), "a process of its own begun as its log did: not another Codex");
  const unseen = resumedByLabel(t, "resume Checkout timeout fix", { fresh: ["a"], via: "lsof", database: "none" });
  assert.deepEqual(unseen.m.run("locate", "5000001"), found(unseen.logs.a), "lsof shows it has no log open: by its command line");
});

test("locate: a label's session running in another Codex isn't this one's, though its log was written since this one started", (t) => {
  // A new Codex whose prompt begins "resume <that label>" looks so in ps. `others`: the other
  // processes, in another terminal.
  const elsewhere = (args, more = {}) => () => codexUnder(5000020, 5000022, args, { tty: "ttys009", etime: "01:00:00", cwd: "/srv/other", ...more });
  const cases = [
    [elsewhere("resume Checkout timeout fix"), {}, null, "resumed by that label there"],
    [elsewhere(`resume ${ID.a}`), {}, null, "resumed by its id there"],
    [(project) => codexUnder(5000020, 5000022, "", { tty: "ttys009", etime: "16-16:05:00", cwd: project }), {}, null,
      "a new Codex there that became it: its log began as that one started"],
    [elsewhere(""), { 5000022: ["a"] }, null, "a Codex there with its log open"],
    [elsewhere("resume --last"), {}, null, "a Codex there resuming one that isn't on its command line"],
    [() => [{ pid: 5000030, ppid: 1, tty: "??", comm: "codex", etime: "2-00:00:00", cwd: "/srv/codex-daemon",
      args: "/Users/me/.codex/packages/standalone/current/codex app-server --managed-daemon" }], { 5000030: ["a"] }, "a",
      "Codex's shared background server, which has every session it runs open: not counted"],
    [elsewhere("resume Review"), {}, "a", "another session in another terminal"],
  ];
  for (const [others, holds, want, note] of cases) {
    const { m, logs } = resumedByLabel(t, "resume Checkout timeout fix go on with the tests", { fresh: ["a"], others, holds, database: "none" });
    assert.deepEqual(m.run("locate", "5000001"), found(logs[want]), note);
  }
});

test("locate: two new Codex processes in one folder: each has its own log, not the other's", (t) => {
  // X started 5 minutes ago, Y 2 minutes after it; the person typed into Y first, and a new
  // session writes its log only with its first turn (codex-rs/core/src/session/mod.rs:1984-1990).
  const m = machine(t);
  const project = join(m.root, "shop");
  mkdirSync(project);
  const day = ".codex/sessions/2026/12/18";
  const procs = (yAge) => [...codexUnder(5000001, 5000003, "", { etime: "05:00", cwd: project }),
    ...codexUnder(5000011, 5000013, "", { tty: "ttys004", etime: yAge, cwd: project })];
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify(procs("03:00")));
  const y = m.write(`${day}/rollout-2026-12-18T10-02-01-${ID.y}.jsonl`, lines(sessionMeta(ID.y, project, iso(Date.now() - 179 * SECOND))));
  assert.deepEqual(m.run("locate", "5000001"), found(null), "X, before its own log: not Y's");
  assert.deepEqual(m.run("locate", "5000011"), found(y), "Y: its own");
  const away = [...procs("03:00"), ...codexUnder(5000021, 5000023, "", { tty: "ttys005", etime: "02:59", cwd: join(m.root, "other") })];
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify(away));
  assert.deepEqual(m.run("locate", "5000011"), found(y), "Y, beside a Codex in another folder begun as its log did: its own");
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify(procs("03:00")));
  const x = m.write(`${day}/rollout-2026-12-18T10-00-02-${ID.a}.jsonl`, lines(sessionMeta(ID.a, project, iso(Date.now() - 298 * SECOND))));
  assert.deepEqual(m.run("locate", "5000001"), found(x), "X, once it has written: its own");
  assert.deepEqual(m.run("locate", "5000011"), found(y), "Y: still its own");
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify(procs("04:59")));
  rmSync(x);
  rmSync(y);
  m.write(`${day}/rollout-2026-12-18T10-00-01-${ID.b}.jsonl`, lines(sessionMeta(ID.b, project, iso(Date.now() - 299.5 * SECOND))));
  assert.deepEqual([m.run("locate", "5000001"), m.run("locate", "5000011")], [found(null), found(null)],
    "begun a second apart, one log as close to both: neither can be told");
});

// Codex's shared background server, which runs every terminal's sessions (codex-rs/tui/src/
// startup_orchestration.rs:439-451), and a Sheepy chat: Sheepy's helper and the app-server it
// talks to over stdin and stdout (src-tauri/src/sheepy_agent.py: `[program, "app-server"]`).
const DAEMON = 5000030;
const daemon = (args = "app-server --managed-daemon") => ({ pid: DAEMON, ppid: 1, tty: "??", comm: "codex", etime: "2-00:00:00",
  cwd: "/srv/codex-daemon", args: `/Users/me/.codex/packages/standalone/current/codex ${args}` });
const CHAT = 5000041;
// The chat has run for an hour: its log here is of a session it began later.
const sheepyChat = (cwd, server = "/opt/homebrew/bin/codex app-server") => [
  { pid: CHAT - 1, ppid: 1, tty: "??", comm: "python3", etime: "01:00:00", args: "python3 -I -c <sheepy_agent.py> codex" },
  { pid: CHAT, ppid: CHAT - 1, tty: "??", comm: "codex", etime: "01:00:00", cwd, args: server },
];

/** A new terminal Codex (5000003, under shell 5000001), run for 5 minutes in ~/shop, beside
 * `others(project)`, with `logs`: [key, seconds after it began, source, thread source]. `seen`:
 * what Codex processes have open can be read ("proc", or "lsof" on a machine without /proc), and
 * `holds` { pid: [keys] } is what they have; else it can't be. `locks`: Codex keeps writer locks
 * (every session from 0.147), for the sessions with these keys; `lock:<key>` in `holds` is one
 * open. `args` (or `args(project)`) is its options, or a list of its words, which /proc's
 * stand-in also gives as its cmdline, apart. `at`: the folder the Codex runs in, and `logFolder`
 * the one its logs name, each "shop", "home" (the machine's root), "link" (a link to ~/shop, as
 * macOS's /tmp is to /private/tmp) or "spaced" (~/my shop). */
function newCodex(t, { args = "", logs = [], others = () => [], seen = null, holds = {}, locks = null, at = "shop", logFolder = "shop" } = {}) {
  const began = Date.now() - 300 * SECOND;
  const m = machine(t);
  const project = join(m.root, "shop");
  mkdirSync(project);
  mkdirSync(join(m.root, "my shop"));
  symlinkSync(project, join(m.root, "link"));
  const folders = { shop: project, home: m.root, link: join(m.root, "link"), spaced: join(m.root, "my shop") };
  const options = typeof args === "function" ? args(project) : args;
  const procs = [...codexUnder(5000001, 5000003, [].concat(options).join(" "), { etime: "05:00", cwd: folders[at] }),
    ...others(project)];
  if (Array.isArray(options)) {
    const codex = procs.find((p) => p.pid === 5000003);
    mkdirSync(join(m.root, "proc", "5000003"), { recursive: true });
    writeFileSync(join(m.root, "proc", "5000003", "cmdline"), [codex.args.split(" ")[0], ...options].join("\0") + "\0");
  }
  const paths = {};
  for (const [key, after, source = "cli", threadSource] of logs) {
    paths[key] = m.write(`.codex/sessions/2026/12/18/rollout-2026-12-18T10-00-00-${ID[key]}.jsonl`,
      lines(sessionMeta(ID[key], folders[logFolder], iso(began + after * SECOND), source, threadSource)));
  }
  if (locks) {
    mkdirSync(join(m.home, ".codex/thread-writer-locks"), { recursive: true });
    for (const key of locks) paths[`lock:${key}`] = m.write(`.codex/thread-writer-locks/${ID[key]}.lock`, "");
    // The lock Codex holds a moment while it takes or lets go of one (rollout/src/writer_lock.rs:21, 121-129).
    paths["lock:coordination"] = m.write(".codex/thread-writer-locks/.coordination.lock", "");
  }
  if (seen === "lsof") m.noProc();
  const held = { 5000003: [], ...holds };
  for (const [pid, keys] of Object.entries(seen ? held : {})) {
    const files = keys.map((key) => paths[key]);
    if (seen === "proc") m.holds(pid, files);
    else procs.find((p) => p.pid === Number(pid)).files = files;
  }
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify(procs));
  return { m, paths, project };
}

test("locate: where Codex keeps writer locks, an open log is a Codex's own only with its session's lock", (t) => {
  // A terminal Codex's picker (`/resume` before its first message) reads other sessions' logs
  // (codex-rs/rollout/src/recorder.rs:404-437); the process that writes a session holds its
  // lock, ~/.codex/thread-writer-locks/<id>.lock (rollout/src/writer_lock.rs:46-97).
  const sibling = (cwd) => codexUnder(5000011, 5000013, "", { tty: "ttys004", etime: "04:00", cwd });
  const cases = [
    [{ logs: [["y", 60]], locks: ["y"], holds: { 5000003: ["y"] } }, null,
      "the picker reading a sibling's log begun in its folder 60 s after it; the sibling has quit"],
    [{ logs: [["y", 60]], locks: ["y"], others: sibling, holds: { 5000003: ["y"], 5000013: ["y", "lock:y"] } }, null,
      "the same, the sibling still running it"],
    [{ logs: [["y", 10]], locks: ["y", "a"], holds: { 5000003: ["y", "lock:a"] } }, null,
      "the picker reading a quit sibling's log begun 10 s after it, holding its own session's lock, whose log isn't written yet"],
    [{ logs: [["y", 10]], locks: ["y", "a"], holds: { 5000003: ["lock:a"] } }, null, "the same, not reading it"],
    [{ logs: [["y", 10, "vscode", "user"]], locks: ["y", "a"], others: () => [daemon()], holds: { 5000003: ["y", "lock:a"], [DAEMON]: ["y", "lock:y"] } }, null,
      "a sibling begun 10 s after it in the shared server, quit, its log still held there"],
    [{ logs: [["a", 3]], locks: [], holds: { 5000003: ["a", "lock:coordination"] } }, "a",
      "a Codex holding only Codex's coordination lock, which is no session's: its log begun as it started"],
    [{ logs: [["a", 3]], locks: ["v"], holds: { 5000003: ["a"] } }, "a",
      "a Codex that keeps no locks (older than 0.147, beside a newer one that made the folder): its log begun as it started"],
    [{ logs: [["a", 3]], locks: ["a"], holds: { 5000003: ["a", "lock:a"] } }, "a", "its own log and lock"],
    [{ logs: [["y", 400]], locks: ["y"], holds: { 5000003: ["y", "lock:y"] } }, "y", "after a /new: that session's log and lock"],
  ];
  for (const seen of ["proc", "lsof"]) {
    for (const [options, want, note] of cases) {
      const { m, paths } = newCodex(t, { args: "--no-daemon", seen, ...options });
      assert.deepEqual(m.run("locate", "5000001"), found(paths[want]), `${seen}: ${note}`);
    }
  }
});

test("locate: a Codex started with -C (--cd) gives its sessions that folder; with --worktree, which can't be told: none", (t) => {
  // Codex doesn't move to the folder -C names; it gives it to the session (codex-rs/utils/cli/src/
  // shared_options.rs:70-72). --worktree gives a new checkout's (shared_options.rs:75-76). Each
  // Codex here runs in the machine's root, and its log names ~/shop.
  const cases = [
    [(shop) => `-C ${shop}`, {}, "a", "run from another folder, its log run by the shared server"],
    [(shop) => `--cd=${shop}`, {}, "a", "--cd="],
    [(shop) => `-C${shop}`, {}, "a", "-C joined to its folder"],
    [(shop) => `-C=${shop}`, {}, "a", "-C="],
    [() => "-C shop", {}, "a", "a folder relative to the one it runs in"],
    [(shop) => ["-C", join(dirname(shop), "my shop")], { logFolder: "spaced" }, "a", "a folder with a space in it, its words apart in /proc"],
    [(shop) => `--no-daemon -C ${shop}`, { seen: "proc", locks: ["a"], holds: { 5000003: ["a", "lock:a"] } }, "a", "its own log open in it"],
    [(shop) => `--no-daemon -C ${shop}`, { logs: [["y", 400]], seen: "proc", locks: ["y"], holds: { 5000003: ["y", "lock:y"] } }, "y",
      "after a /new, its log and lock open"],
    [() => "--worktree", { at: "shop" }, null, "run in ~/shop, but its sessions are a new checkout's, which its command line doesn't name"],
    [() => "-m o3 --worktree", { at: "shop" }, null, "--worktree after other options"],
    [() => "fix -CamelCase names", { at: "shop" }, "a", "a prompt with a word that begins with -C, in ps's words: no -C"],
    [() => "why does --worktree fail", { at: "shop" }, "a", "a prompt with --worktree in it: no --worktree"],
    [() => "", {}, null, "without -C, the log of a folder it doesn't run in isn't its own"],
    [() => "", { at: "shop", logs: [["a", 0.5]], others: (shop) => codexUnder(5000011, 5000013, `-C ${shop}`, { tty: "ttys004", etime: "04:59", cwd: dirname(shop) }) },
      null, "run in ~/shop, beside a Codex begun a second later elsewhere with -C ~/shop: either one's"],
  ];
  for (const [args, options, want, note] of cases) {
    const { m, paths } = newCodex(t, { args, logs: [["a", 3]], at: "home", ...options });
    assert.deepEqual(m.run("locate", "5000001"), found(paths[want]), note);
  }
});

test("locate: a folder reached through a link is the folder", (t) => {
  // macOS's /tmp is a link to /private/tmp: the folder a process runs in is the real one, and a
  // log may name either.
  const cases = [
    [{ logFolder: "link" }, "the log names the link, the process runs in the folder"],
    [{ at: "link" }, "lsof names the link, the log the folder"],
    [{ at: "home", args: (shop) => `-C ${join(dirname(shop), "link")}` }, "-C names the link, the log the folder"],
  ];
  for (const [options, note] of cases) {
    const { m, paths } = newCodex(t, { logs: [["a", 3]], ...options });
    assert.deepEqual(m.run("locate", "5000001"), found(paths.a), note);
  }
});

test("locate: a Codex's start is read in ps's C words whatever the locale agents.py runs in", (t) => {
  // Without LANG, LC_ALL or LC_CTYPE, Python 3.12 starts in the C locale, which it changes from
  // the environment: then LC_TIME (French here, where the machine has it) names its months.
  const { m, paths } = newCodex(t, { logs: [["a", 3]] });
  Object.assign(m.env, { LANG: undefined, LC_ALL: undefined, LC_CTYPE: undefined });
  assert.deepEqual(m.run("locate", "5000001"), found(paths.a), "Python's locale from LC_TIME");
  // Only its month, day, time and year are read: not its weekday, which strptime would want in
  // this Python's words. A weekday no locale has keeps that so on any machine.
  const weekdayless = newCodex(t, { logs: [["a", 3]] });
  const procs = JSON.parse(readFileSync(join(weekdayless.m.bin, "procs.json"), "utf8"));
  procs.find((p) => p.pid === 5000003).weekday = "xyz";
  writeFileSync(join(weekdayless.m.bin, "procs.json"), JSON.stringify(procs));
  assert.deepEqual(weekdayless.m.run("locate", "5000001"), found(weekdayless.paths.a), "a weekday in no locale's words");
});

test("discover: a folder lsof can't read isn't a folder", (t) => {
  // lsof names what it can't read so: /proc/<pid>/cwd (readlink: Permission denied).
  const m = machine(t, codexUnder(5000001, 5000003, "", { etime: "05:00", cwd: "/proc/5000003/cwd (readlink: Permission denied)" }));
  const codex = JSON.parse(m.run("discover").out).sessions.filter((s) => s.agent === "codex");
  assert.deepEqual(codex.map((s) => s.cwd), [null]);
});

test("locate: a new terminal Codex's log is a terminal session's: not a Sheepy chat's, a job's or one that has ended", (t) => {
  // In its own process a terminal Codex's sessions are `cli` (codex-rs/tui/src/lib.rs:713). Run by
  // the shared server they're `vscode`, as every app-server's are (cli/src/main.rs:1406), with the
  // thread source "user" the terminal asks for (tui/src/app_server_session.rs:3342).
  const daemonMode = ["vscode", "user"];
  const cases = [
    [{ logs: [["a", 3]] }, "a", "its own, in its own process"],
    [{ logs: [["a", 3, ...daemonMode]], others: () => [daemon()] }, "a", "its own, run by the shared server"],
    [{ logs: [["c", 10, "vscode"]], others: sheepyChat }, null, "a Sheepy chat's begun in its folder 10 s after it"],
    [{ logs: [["c", 10, "vscode"]], others: sheepyChat, seen: "proc", holds: { [CHAT]: ["c"] } }, null, "the same, the chat's log open in its app-server"],
    [{ logs: [["x", 5, "exec", "user"]] }, null, "a `codex exec` job's"],
    [{ logs: [["n", 5, "mcp"]] }, null, "an MCP job's"],
    [{ logs: [["a", 3, "vscode", "user"]], others: sheepyChat, seen: "proc", holds: { [CHAT]: ["a"] } }, null,
      "a terminal-like session another Codex (an editor's app-server) has open"],
    [{ logs: [["y", 120]] }, null, "one begun 2 minutes after it: another Codex's, since ended"],
    [{ logs: [["y", 31]] }, null, "one begun 31 s after it"],
    [{ logs: [["y", -3]] }, null, "one begun 3 s before it"],
    [{ logs: [["y", 10]], seen: "proc" }, null, "begun 10 s after it, and no Codex has it open: one that has ended"],
    [{ logs: [["y", 10]], seen: "lsof" }, null, "the same, seen by lsof"],
    [{ logs: [["a", 3, ...daemonMode]], others: () => [daemon()], seen: "proc", holds: { [DAEMON]: ["a"] } }, "a", "its own, open in the shared server"],
    [{ logs: [["a", 3, ...daemonMode]], others: () => [daemon()], seen: "lsof", holds: { [DAEMON]: ["a"] } }, "a", "the same, seen by lsof"],
  ];
  for (const [options, want, note] of cases) {
    const { m, paths } = newCodex(t, options);
    assert.deepEqual(m.run("locate", "5000001"), found(paths[want]), note);
  }
});

test("locate: a log a Codex has open is its own only when it could be its session", (t) => {
  // Codex opens other sessions' logs for a moment to list them (its resume picker:
  // codex-rs/rollout/src/recorder.rs:406-437); `b` here is an old session's.
  const old = (key) => [key, -100 * 3600];
  const cases = [
    ["--no-daemon resume", { logs: [old("b")], holds: { 5000003: ["b"] } }, null, "the picker, reading another session's log"],
    ["--no-daemon", { logs: [old("b")], holds: { 5000003: ["b"] } }, null, "a new Codex, reading another session's log"],
    [`--no-daemon resume ${ID.a}`, { logs: [old("a"), old("b")], holds: { 5000003: ["b"] } }, "a",
      "an id, another session's log open: the id wins"],
    [`--no-daemon resume ${ID.a}`, { logs: [old("a"), ["y", 400]], holds: { 5000003: ["y"] } }, "y",
      "an id, and a terminal session begun in its folder since (a /new): the open log wins"],
    ["--no-daemon", { logs: [["y", 400, "exec"]], holds: { 5000003: ["y"] } }, null, "a new Codex with a job's log open"],
  ];
  for (const seen of ["proc", "lsof"]) {
    for (const [args, options, want, note] of cases) {
      const { m, paths } = newCodex(t, { args, seen, ...options });
      assert.deepEqual(m.run("locate", "5000001"), found(paths[want]), `${seen}, ${args}: ${note}`);
    }
  }
});

test("locate: a label's session open in an app-server a program talks to (a Sheepy chat, an editor) isn't this one's", (t) => {
  const prompt = "resume Checkout timeout fix go on with the tests";
  const editor = (cwd) => [{ pid: CHAT, ppid: 5000040, tty: "??", comm: "codex", etime: "01:00:00", cwd,
    args: "/Users/me/.vscode/extensions/openai.chatgpt-26.5.0-darwin-arm64/bin/macos-aarch64/codex app-server" }];
  const cases = [
    [(cwd) => sheepyChat(cwd), { [CHAT]: ["a"] }, "proc", null, "a Sheepy chat's app-server has its log open"],
    [(cwd) => sheepyChat(cwd), { [CHAT]: ["a"] }, "lsof", null, "the same, seen by lsof"],
    [editor, { [CHAT]: ["a"] }, "proc", null, "an editor's app-server has it open"],
    [(cwd) => sheepyChat(cwd).map((p) => (p.pid === CHAT ? { ...p, lsof: false } : p)), {}, "lsof", null,
      "an app-server whose open files lsof can't see: it could be running it"],
    [(cwd) => sheepyChat(cwd), { [CHAT]: ["b"] }, "proc", "a", "a Sheepy chat running another session"],
    [() => [daemon("app-server --listen unix:///Users/me/.codex/app-server.sock")], { [DAEMON]: ["a"] }, "proc", "a",
      "an older Codex's shared server (a socket, not stdin): not counted"],
  ];
  for (const [others, holds, via, want, note] of cases) {
    const { m, logs } = resumedByLabel(t, prompt, { fresh: ["a"], others, holds, via, database: "none" });
    assert.deepEqual(m.run("locate", "5000001"), found(logs[want]), note);
  }
});

test("locate: an id in a prompt after an option without a value isn't resumed", (t) => {
  const cases = [
    [`--no-daemon why does resume ${ID.b} pick the wrong log`, null, "a prompt with \"resume <an id>\" after a flag"],
    [`--no-daemon resume ${ID.a}`, "a", "a flag, then `resume <id>`"],
    [`--search -m o3 resume ${ID.a}`, "a", "a flag and an option with its value, then `resume <id>`"],
    [`-m o3 why does resume ${ID.b} pick`, null, "an option with its value, then a prompt"],
    [`-i shot.png resume ${ID.a}`, null, "--image takes any number of files: which word ends them can't be told"],
    [`-c model="o3" resume ${ID.a}`, "a", "-c takes a value"],
  ];
  for (const [args, want, note] of cases) {
    const { m, logs } = resumedByLabel(t, args, { database: "none" });
    assert.deepEqual(m.run("locate", "5000001"), found(logs[want]), `${args}: ${note}`);
  }
});

test("locate: when a Codex's folder can't be told, no log begun as it started is its own", (t) => {
  const { m } = newCodex(t, { others: () => [] });
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify(codexUnder(5000001, 5000003, "", { etime: "05:00", lsof: false })));
  m.write(".codex/sessions/2026/12/18/rollout-2026-12-18T10-00-00-elsewhere.jsonl",
    lines(sessionMeta(ID.g, join(m.root, "other"), iso(Date.now() - 297 * SECOND))));
  assert.deepEqual(m.run("locate", "5000001"), found(null), "a log in another folder begun as it started");
});

test("discover: lsof is asked once a run, for every Codex, and each process's start once; one that hangs costs its limit once", (t) => {
  const m = machine(t);
  m.noProc();
  const project = join(m.root, "shop");
  mkdirSync(project);
  const procs = [];
  for (let i = 0; i < 16; i++) {
    procs.push(...codexUnder(5000100 + 10 * i, 5000103 + 10 * i, i % 2 ? `resume ${ID.a}` : "resume Checkout timeout fix",
      { tty: `ttys${100 + i}`, etime: `0${i % 10}:00`, cwd: project, files: [] }));
  }
  writeFileSync(join(m.bin, "procs.json"), JSON.stringify(procs));
  m.write(".codex/session_index.jsonl", lines({ id: ID.a, thread_name: "Checkout timeout fix", updated_at: "2026-12-01T11:00:00Z" }));
  const a = m.write(`.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-${ID.a}.jsonl`, lines(sessionMeta(ID.a, project, iso(Date.now() - HOUR))));
  const calls = () => readFileSync(join(m.bin, "calls.log"), "utf8").trim().split("\n");
  const timed = () => {
    const began = Date.now();
    return [m.run("discover"), (Date.now() - began) / SECOND];
  };
  const [out, normal] = timed();
  assert.equal(out.code, 0);
  const codex = JSON.parse(out.out).sessions.filter((s) => s.agent === "codex");
  assert.equal(codex.length, 16, "every Codex found");
  assert.deepEqual(codex.filter((s) => s.log === a).length, 8, "the 8 resumed by its id have its log");
  const made = calls();
  assert.equal(made.filter((c) => c.startsWith("lsof")).length, 1, "one lsof");
  const starts = made.filter((c) => c.startsWith("ps -o lstart="));
  assert.deepEqual(starts, [...new Set(starts)], "each process's start asked once");
  writeFileSync(join(m.bin, "calls.log"), "");
  writeFileSync(join(m.bin, "lsof-hangs"), "");
  m.impatient();
  const [hung, took] = timed();
  assert.equal(hung.code, 0);
  assert.ok(took - normal < 10, `with lsof hanging, discover took ${took} s, ${normal} s without: one 5 s limit, not one for each Codex`);
  assert.equal(calls().filter((c) => c.startsWith("lsof")).length, 1, "one lsof, though it hung");
  assert.equal(JSON.parse(hung.out).sessions.filter((s) => s.agent === "codex" && s.log === a).length, 8,
    "by their ids still: what they have open can't be read, not \"nothing\"");
});

test("locate: a sub-agent's log begun in its folder is no Codex's own, nor keeps a resumed one from its log", (t) => {
  const fresh = resumedByLabel(t, "", { subagent: 10, database: "none" });
  assert.deepEqual(fresh.m.run("locate", "5000001"), found(null), "a new Codex before its own log: not a sub-agent's begun 10 s after it");
  const resumed = resumedByLabel(t, "resume Checkout timeout fix", { fresh: ["a"], subagent: 240, database: "none" });
  assert.deepEqual(resumed.m.run("locate", "5000001"), found(resumed.logs.a), "resumed by a label, a sub-agent begun 4 minutes after: the session's log");
});

test("locate: since a prompt of it was edited, a session's log is the newer file, rollout-<time>-<id>_<rollout id>.jsonl", (t) => {
  // codex-rs/rollout/src/rollout_file_name.rs:62-73; recorder.rs:95-101 (thread/revert).
  const byId = resumedByLabel(t, `resume ${ID.a}`, { edited: true, database: "none" });
  assert.deepEqual(byId.m.run("locate", "5000001"), found(byId.logs.a_), "by its id");
  const byLabel = resumedByLabel(t, "resume Checkout timeout fix", { fresh: ["a_"], edited: true, database: "none" });
  assert.deepEqual(byLabel.m.run("locate", "5000001"), found(byLabel.logs.a_), "by a label, written since this Codex started");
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

// Codex's state database: the threads table with the columns agents.py reads (named as in a
// real ~/.codex/state_5.sqlite), one row per [id, ...values]. A shorter row gets the columns'
// defaults for the rest, as Codex's migrations make them (preview '', history_mode 'legacy').
const THREADS = ["id", "rollout_path", "updated_at", "updated_at_ms", "recency_at_ms", "source", "cwd", "title", "name", "archived", "first_user_message", "model", "reasoning_effort",
  "preview", "history_mode"];
const DEFAULTS = { preview: "", history_mode: "legacy" };
// What an older Codex's table doesn't have: name (codex-rs/state/migrations/0041), history_mode
// (0040) and preview (0032). Its partial indexes came later still (0064).
const NEWER = ["name", "history_mode", "preview"];
// Codex's state database at `path` in `home`, as a running Codex leaves it: in WAL mode, as
// Codex opens it (codex-rs/state/src/sqlite/connection.rs), with its writes still in the -wal
// file, and with Codex's partial index (codex-rs/state/migrations/0064_thread_listing_indexes.sql,
// on this table's columns), which an SQLite before 3.8 can't read, as it can't read the real
// one. `indexed`: false leaves the partial index out, as before migration 0064. `older`: an
// older Codex's, without NEWER (or the partial index). Made with Node's SQLite (withSqlite
// first), whatever python3 the tests run. Its path.
function codexDatabase(home, path, rows, { older = false, indexed = !older } = {}) {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  const making = join(mkdtempSync(join(dirname(home), "codex-db-")), "state.sqlite");
  const db = new DatabaseSync(making);
  db.exec("pragma journal_mode = wal; pragma wal_autocheckpoint = 0");
  const columns = THREADS.filter((c) => !(older && NEWER.includes(c)));
  db.exec(`create table threads (${columns.join(", ")})`);
  if (indexed) {
    db.exec(`create index idx_threads_interactive_recency_at_ms on threads(archived, recency_at_ms desc, id desc)
      where archived = 0 and source in ('cli', 'vscode')`);
  }
  const insert = db.prepare(`insert into threads values (${columns.map(() => "?").join(", ")})`);
  for (const row of rows) insert.run(...columns.map((c) => { const i = THREADS.indexOf(c); return i < row.length ? row[i] : DEFAULTS[c]; }));
  // Copied while it's open: closing it would move its writes into the file and remove the -wal.
  for (const end of ["", "-wal"]) copyFileSync(making + end, file + end);
  db.close();
  return file;
}

test("codex-tasks: Codex's own list, newest first, with the running ones live", async (t) => {
  if (!READS_CODEX_DATABASE) return t.skip("this python3's SQLite can't read Codex's database: the next test is what it does");
  if (!(await withSqlite(t))) return;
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
