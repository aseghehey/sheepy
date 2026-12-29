# Coding-agent sessions on this machine, for Sheepy.
#
# Discovery: every agent's session running here, wherever it was started (a
# terminal app, an editor, tmux), so Sheepy can show the ones it didn't
# start; the conversations an agent keeps; which log a running one writes,
# with its latest model and effort; and the models it offers.
#
# This file is what every agent shares. How each one's sessions are found is
# agents/<agent>/find.py (Finder), and agents/find.py starts it all. Sheepy
# joins them into one program (logs.rs AGENTS_PY), so they share these
# imports and names.
#
#   python3 agents.py locate <pid>      -> an agent log's path (exit 1: none yet)
#   python3 agents.py models <pid>...   -> pid<TAB>model<TAB>effort<TAB>time per line
#   python3 agents.py discover          -> {"sessions": [...]} as JSON
#   python3 agents.py saved <agent>     -> {"sessions": [...]}: the conversations it keeps
#   python3 agents.py offers <agent> <program> [<stamp>]
#                                       -> {"models": [{slug, name, efforts, effort}], "default": slug, "stamp": stamp}
#                                          or, while its version's stamp is still <stamp>, {"stamp": stamp, "same": true}
#   python3 agents.py claude-agents <folder>
#                                       -> {"agents": [{name, description, source, plugin, path}],
#                                           "skipped": [{path, why}], "partial": bool}
#   python3 agents.py handoff <log> <session> <was> <to> [cap]
#                                       -> {"text", "messages", "left_out", "end"}: the first
#                                          message of a conversation that takes over this one
import abc, functools, glob, hashlib, json, math, os, re, subprocess, sys, time
from datetime import datetime, timezone

# ps gives a process's age in whole seconds, and some filesystems keep a file's
# time in whole seconds: a write as a process started can look up to 2 s older.
CLOCK_SLACK = 2
# What a run of this script learns of a process or of Codex's files, kept for
# the run: telling one Codex's log asks about every other Codex running.
once_per_run = functools.lru_cache(maxsize=None)
# Where Linux shows each process's folder and open files; macOS has no /proc, so
# lsof is asked there. SHEEPY_PROC is a seam for the tests, which point it at a
# stand-in. It trusts no more than PATH does: whoever can set it in Sheepy's
# environment can as well put their own ps and lsof first on PATH, and a log
# still has to be a rollout file under ~/.codex/sessions (is_log).
PROC = os.environ.get("SHEEPY_PROC", "/proc")
# How long lsof may take for every agent process (Claude Code and Codex) at
# once. When it takes longer, what they have open can't be read (not
# "nothing"). Sheepy waits 30 s for all of discovery (src-tauri/src/logs.rs:99).
LSOF_LIMIT = 5
# The months as ps writes them in the C locale.
MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
# What a session runs in, from the names of the processes above it.
APPS = [("iterm", "iTerm"), ("terminal", "Terminal"), ("code helper", "VS Code"), ("code-insiders", "VS Code"),
        ("code-oss", "VS Code"), ("code-server", "VS Code"), ("code", "VS Code"),
        ("cursor", "Cursor"), ("ghostty", "Ghostty"), ("wezterm", "WezTerm"), ("kitty", "kitty"),
        ("alacritty", "Alacritty"), ("warp", "Warp"), ("tmux", "tmux"), ("screen", "screen"),
        ("herdr", "herdr"), ("sshd", "ssh")]


def patience(limit):
    """`limit` seconds, or more when one of Sheepy's tests asks for it: there
    the computer may be too busy for the programs a test stands in to answer
    in time, and a limit that runs out would decide the test, not what it
    tests. A test says so with SHEEPY_PATIENCE (seconds) beside
    SHEEPY_TEST_PROCESS, which only the tests set (test/patience.js,
    src-tauri/src/hc/fake.rs). In real use, a stray SHEEPY_PATIENCE, or one
    that isn't a finite number, leaves the limit as it is."""
    if not os.environ.get("SHEEPY_TEST_PROCESS"):
        return limit
    try:
        asked = float(os.environ.get("SHEEPY_PATIENCE") or 0)
    except ValueError:
        return limit
    return max(limit, asked) if math.isfinite(asked) else limit


# ps: each column its own -o (Linux's ps reads "-o pid=,ppid=" as one
# column with the rest as its heading).


def run(*a, limit=10, env=None, given=None):
    """What a program prints, given `given` as its input; "" when it fails to run or runs out of time."""
    try:
        return subprocess.run(a, input=given, capture_output=True, text=True, timeout=patience(limit), env=env).stdout
    except Exception:
        return ""


def tree(root):
    kids = {}
    for line in run("ps", "-e", "-o", "pid=", "-o", "ppid=").splitlines():
        p = line.split()
        if len(p) == 2 and p[0].isdigit() and p[1].isdigit():
            kids.setdefault(int(p[1]), []).append(int(p[0]))
    out, q = [root], [root]
    for _ in range(5):
        q = [k for p in q for k in kids.get(p, [])]
        out += q
    return out


@once_per_run
def cwd_of(pid):
    """The folder agent process `pid` (Claude Code or Codex) runs in, or None."""
    try:
        return os.path.realpath(os.readlink(os.path.join(PROC, str(pid), "cwd")))
    except Exception:
        pass
    return lsof_agents().get(pid, (None, None))[0]


def when(ts):
    try:
        return datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def epoch_ms(iso):
    """'2026-12-02T19:59:11.099Z' (any fraction) as ms since 1970, or 0."""
    try:
        return int(datetime.strptime(str(iso)[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp() * 1000)
    except Exception:
        return 0


def command_line(pid):
    """Process `pid`'s command line as words (ps drops quotes), or []."""
    return all_processes().get(pid, (0, []))[1]


@once_per_run
def open_files(pid):
    """The paths process `pid` has open, or None when they can't be read (it
    has ended, or is another user's): /proc/<pid>/fd on Linux, else lsof."""
    if not os.path.isdir(PROC):
        return lsof_agents().get(pid, (None, None))[1]
    fd = os.path.join(PROC, str(pid), "fd")
    try:
        names = os.listdir(fd)
    except OSError:
        return None
    paths = []
    for name in names:
        try:
            paths.append(os.readlink(os.path.join(fd, name)))
        except OSError:
            pass
    return paths


@once_per_run
def lsof_agents():
    """{pid: (folder, [paths open])} of every agent process (Claude Code or
    Codex: is_agent) lsof shows, asked once for them all, within LSOF_LIMIT.
    One it doesn't show (it has ended, is another user's, or lsof took too
    long) isn't there. lsof's field output is p<pid>, then f<descriptor> and
    n<name> for each file; -b and -w keep it from waiting on a network mount
    (lsof's manual)."""
    pids = [str(pid) for pid, (_, words) in all_processes().items() if is_agent(words)]
    shown = {}
    pid = fd = None
    out = run("lsof", "-n", "-P", "-b", "-w", "-Fpfn", "-p", ",".join(pids), limit=LSOF_LIMIT) if pids else ""
    for line in out.splitlines():
        kind, value = line[:1], line[1:]
        if kind == "p" and value.isdigit():
            pid = int(value)
            shown[pid] = (None, [])
        elif kind == "f":
            fd = value
        elif kind == "n" and pid in shown:
            if fd == "cwd":
                # Not one it can't read: "/proc/<pid>/cwd (readlink: Permission denied)".
                shown[pid] = (os.path.realpath(value) if os.path.isdir(value) else None, shown[pid][1])
            else:
                shown[pid][1].append(value)
    return shown


def written(path):
    """When `path` was last written, or None once it's gone: a log can go
    between listing and reading it (Claude Code deletes old ones, Codex moves
    the ones archived)."""
    try:
        return os.path.getmtime(path)
    except OSError:
        return None


def newest(paths):
    """The most recently written of `paths` that are still there, or None."""
    best = None
    for path in paths:
        t = written(path)
        if t is not None and (best is None or t > best[0]):
            best = (t, path)
    return best[1] if best else None


@once_per_run
def all_processes():
    """{pid: (ppid, command line words)} of every process running."""
    procs = {}
    for line in run("ps", "-e", "-o", "pid=", "-o", "ppid=", "-o", "args=").splitlines():
        p = line.split(None, 2)
        if len(p) == 3 and p[0].isdigit() and p[1].isdigit():
            procs[int(p[0])] = (int(p[1]), p[2].split())
    return procs


@once_per_run
def started_at(pid):
    """When process `pid` started (a time.time(), to the second), or None: ps's
    start time, not its age, which is older by the time it's used. ps is asked
    in the C locale's words ("Fri Dec 18 10:00:00 2026"), and they're read
    without this Python's locale, which may name months otherwise (Python
    takes LC_TIME from the environment when it starts in the C locale)."""
    began = run("ps", "-o", "lstart=", "-p", str(pid), env=dict(os.environ, LC_ALL="C")).split()
    try:
        _, month, day, clock, year = began
        hour, minute, second = (int(part) for part in clock.split(":"))
        return time.mktime((int(year), MONTHS.index(month) + 1, int(day), hour, minute, second, 0, 0, -1))
    except (ValueError, OverflowError):
        return None


def command_words(pid):
    """Process `pid`'s command line words: from /proc/<pid>/cmdline on Linux,
    which keeps them apart, a folder with a space in it whole; else ps's, which
    are cut at every space."""
    try:
        with open(os.path.join(PROC, str(pid), "cmdline"), "rb") as f:
            text = os.fsdecode(f.read())
    except OSError:
        text = ""
    return text.rstrip("\0").split("\0") if text else all_processes().get(pid, (0, []))[1]


@once_per_run
def processes():
    """{pid: (ppid, tty, name)} for every process."""
    out = {}
    for line in run("ps", "-e", "-o", "pid=", "-o", "ppid=", "-o", "tty=", "-o", "comm=").splitlines():
        p = line.split(None, 3)
        if len(p) == 4 and p[0].isdigit() and p[1].isdigit():
            out[int(p[0])] = (int(p[1]), p[2], os.path.basename(p[3].strip()))
    return out


def above(pid, procs):
    chain = []
    seen = set()
    p = procs.get(pid, (0,))[0]
    while p and p not in seen and len(chain) < 40:
        seen.add(p)
        chain.append(p)
        p = procs.get(p, (0,))[0]
    return chain


def app_of(chain, procs):
    for p in chain:
        name = procs.get(p, (0, "", ""))[2].lower()
        for key, label in APPS:
            if name == key or name.startswith(key + " ") or (key != "code" and name.startswith(key)):
                return label
    return None


class Finder(abc.ABC):
    """Finds one agent's sessions on this machine. What it's asked is the
    same for every agent and is here; how each agent answers is in its own
    class (agents/<agent>/find.py; docs/agents.md says how to add one). The
    steps without a body are abstract: a class that leaves one out can't be
    made (agent-runners.test.js)."""

    @abc.abstractmethod
    def runs(self, words):
        """Whether a command line runs this agent as its own program (not a
        wrapper that runs one: npm's node, or a shell script named for it)."""

    @abc.abstractmethod
    def running(self):
        """Its sessions running here, wherever they were started: each as
        `session` makes it."""

    @abc.abstractmethod
    def log_of(self, pid, pids):
        """The log of its process `pid`, the outermost agent of the processes
        `pids` (a terminal's), or None until which one it is can be told."""

    def latest(self, log):
        """The (model, effort, time) of a log's latest turn, or None."""
        return None

    def saved(self):
        """The conversations it keeps, the newest first, when it has a list of
        its own (encontra lists Claude Code's): { session, name, project,
        last_ts (ms), file... }."""
        return []

    def models(self, program):
        """The models it offers, for a new session: { models: [{ slug, name,
        efforts, effort }], default }."""
        return {"models": [], "default": None}


def version_stamp(program):
    """A short stamp of what `program --version` says, or None when it says
    nothing or fails: the window keeps an agent's models under it and asks for them
    again once it changes (src/lib/modelSource.js)."""
    try:
        done = subprocess.run([program, "--version"], capture_output=True, text=True, timeout=patience(10))
    except Exception:
        return None
    said = done.stdout.strip() if done.returncode == 0 else ""
    return hashlib.sha1(said.encode()).hexdigest()[:16] if said else None


def offers(finder, program, known=None):
    """The models `finder`'s agent offers, with its version's stamp; only the
    stamp, said to be the same, while it's still `known`."""
    stamp = version_stamp(program)
    if known and stamp == known:
        return {"stamp": stamp, "same": True}
    return dict(finder.models(program), stamp=stamp)


def session(agent, pid, cwd, sid, log, title=None, status=None, app=None):
    """A running session, as discovery gives it: `ancestors`, the processes
    above it (which terminal it's in), and `app`, what it runs in."""
    chain = above(pid, processes())
    return {"agent": agent, "pid": pid, "ancestors": chain, "cwd": cwd, "session": sid, "log": log,
            "title": title, "status": status, "app": app or app_of(chain, processes())}


def read_json(path):
    """The JSON object in the file at `path` (~ is the home folder); {} when
    it can't be read or isn't one."""
    try:
        with open(os.path.expanduser(path)) as f:
            d = json.load(f)
    except (OSError, ValueError):
        return {}
    return d if isinstance(d, dict) else {}

def is_agent(words):
    """Whether a command line runs one of the agents as its own program."""
    return any(finder.runs(words) for finder in FINDERS.values())


def outermost(root):
    """The outermost agent under process `root`, as (finder, pid, every
    process there); None for none. Only the outermost counts: what it starts
    (its sandbox, a command it runs, even another agent) isn't the terminal's
    session, and began later, so its start could match another session's log."""
    pids = tree(root)
    for pid in pids:
        for finder in FINDERS.values():
            if finder.runs(command_line(pid)):
                return finder, pid, pids
    return None


def locate(root):
    """The log of the outermost agent under process `root`, with its finder;
    None for either that can't be told."""
    found = outermost(root)
    return (found[0], found[0].log_of(*found[1:])) if found else (None, None)


def main(argv):
    mode, rest = argv[0], argv[1:]
    if mode == "locate":
        _, log = locate(int(rest[0])) if rest else (None, None)
        if not log:
            return 1
        print(log)
    elif mode == "models":
        for root in [int(a) for a in rest if a.isdigit()]:
            finder, log = locate(root)
            latest = finder.latest(log) if log else None
            if latest:
                print("%d\t%s\t%s\t%s" % (root, *latest))
    elif mode == "discover":
        print(json.dumps({"sessions": [s for finder in FINDERS.values() for s in finder.running()]}))
    elif mode == "saved":
        finder = FINDERS[rest[0]]
        # Running ones carry `live` ({ pid, ancestors }), as encontra's sessions do.
        live = {s["session"]: {"pid": s["pid"], "ancestors": s["ancestors"]} for s in finder.running() if s["session"]}
        print(json.dumps({"sessions": [dict(c, agent=rest[0], live=live.get(c["session"])) for c in finder.saved()]}))
    elif mode == "offers":
        program, known = (rest[1:] + ["", ""])[:2]
        print(json.dumps(offers(FINDERS[rest[0]], program, known or None)))
    elif mode == "claude-agents":
        print(json.dumps(claude_agents(rest[0] if rest else "~")))
    elif mode == "handoff":
        try:
            arg = lambda i: rest[i] if len(rest) > i else ""
            cap = int(rest[4]) if len(rest) > 4 else HANDOFF_CHARS
            print(json.dumps(handoff(arg(0), arg(1), arg(2), arg(3), cap)))
        except (OSError, ValueError) as e:
            sys.stderr.write("couldn't read the conversation: %s\n" % (e.strerror if isinstance(e, OSError) and e.strerror else e))
            return 1
    return 0
