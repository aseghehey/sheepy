# Coding-agent sessions on this machine, for Sheepy.
#
# Codex: which log a running Codex writes, and the model and effort of its
# latest turn. Codex records no process id. A Codex that runs its session
# itself has its log open, and that's its log. Otherwise (Codex's shared
# background server has it open) it's found the way a person would: a resumed
# session's id or label is on its command line (`codex resume <id or label>`);
# a new one is the log in the process's folder that began when the process
# did. When which one can't be told, none (for now: Sheepy asks again).
#
# Discovery: every Claude Code and Codex session running here, wherever it
# was started (a terminal app, an editor, tmux), so Sheepy can show the ones
# it didn't start. Claude Code writes ~/.claude/sessions/<pid>.json for each.
# A Claude that leaves none is found by the id it was resumed with, when its
# transcript can be told to be its own (resumed_claude).
#
#   python3 agents.py locate <pid>      -> an agent log's path (exit 1: none yet)
#   python3 agents.py models <pid>...   -> pid<TAB>model<TAB>effort<TAB>time per line
#   python3 agents.py discover          -> {"sessions": [...]} as JSON
#   python3 agents.py codex-models <codex path>
#                                       -> {"models": [{slug, name, efforts, effort}], "default": slug}
#   python3 agents.py claude-agents <folder>
#                                       -> {"agents": [{name, description, source, plugin, path}],
#                                           "skipped": [{path, why}], "partial": bool}
#   python3 agents.py handoff <log> <session> <was> <to> [cap]
#                                       -> {"text", "messages", "left_out", "end"}: the first
#                                          message of a conversation that takes over this one
import functools, glob, json, math, os, re, subprocess, sys, time
from datetime import datetime, timezone

HOME = os.path.expanduser("~/.codex/sessions")
# What Codex takes for a session's id in `codex resume <id>`: its ThreadId::from_string
# (codex-rs/protocol/src/thread_id.rs:41-45, tried first at tui/src/lib.rs:826), which is
# uuid 1.20's Uuid::parse_str (src/parser.rs:147-163): 32 hex digits, or 8-4-4-4-12 ones
# with dashes, alone, in braces or after "urn:uuid:", in either case.
_DASHED = "[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}"
SESSION_ID = re.compile(r"[0-9A-Fa-f]{32}|(?:urn:uuid:)?%s|\{%s\}" % (_DASHED, _DASHED))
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
# Where Codex keeps a lock for each session being written (every session from
# 0.147; in 0.146 only paginated ones): <id>.lock, taken in the process that
# runs the session as it's created or resumed, before its first write, and
# held while it runs (codex-rs/rollout/src/writer_lock.rs:20, 46-97, there
# since 0.156; thread-store/src/local/live_writer.rs:74-75, 98, 169-172).
# Listing or reading a log never takes it. Any Codex on the machine makes the
# folder, so its being there doesn't say that a given Codex keeps locks.
LOCKS = os.path.expanduser("~/.codex/thread-writer-locks")
# How long lsof may take for every agent process (Claude Code and Codex) at
# once. When it takes longer, what they have open can't be read (not
# "nothing"). Sheepy waits 30 s for all of discovery (src-tauri/src/logs.rs:99).
LSOF_LIMIT = 5
# A new session's log begins as its thread does, while the terminal program
# starts (codex-rs/rollout/src/recorder.rs:933-941), and long before its first
# write: one begun more than this many seconds after a Codex process started is
# another's. Its cost: a Codex whose sign-in, folder-trust or model-migration
# screen (shown before the thread starts: tui/src/lib.rs:1472, 2043;
# startup.rs:665, 803) waits longer has none.
NEW_SESSION_START = 30
# The months as ps writes them in the C locale.
MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
# Codex's options that take a value: codex-rs/utils/cli/src/shared_options.rs,
# config_override.rs:26-33, tui/src/cli.rs:87, cli/src/main.rs:345, 956-970.
# --image (-i) takes any number of files, so it isn't here: its first file is
# taken for the word after the options, and the answer is none.
VALUED_OPTIONS = ("-c", "--config", "--enable", "--disable", "-m", "--model", "--local-provider", "-p",
                  "--profile", "-s", "--sandbox", "-a", "--ask-for-approval", "-C", "--cd", "--add-dir",
                  "--env", "--remote", "--remote-auth-token-env")
# The sources (threads.source) of the sessions `codex resume` resumes: its own
# and VS Code's (codex-rs/tui/src/lib.rs:769-778). An older database without the
# column (None) counts too: a label that counts when Codex's wouldn't only gives
# none more often.
RESUMABLE_SOURCES = (None, "cli", "vscode")
# Claude Code options after which the id it resumes isn't the transcript a
# person watches it write: a fork writes a new session of its own (Claude Code
# gives it a new id: sheepy_agent.py's run_claude), and -p (--print) answers
# one prompt and isn't a terminal session (Sheepy's own helper runs it so).
NOT_WATCHED_RESUME = ("--fork-session", "-p", "--print")
# How much of a transcript's end is read for the folder Claude Code last wrote
# it in (transcript_folder): as much as latest_turn reads of a Codex log.
# Claude Code writes the folder in every message's record, so the end holds
# many; the bound keeps a long session's transcript from being read whole.
TRANSCRIPT_TAIL = 3_000_000
# The JavaScript runtimes Claude Code's npm install runs under (lib.rs INTERPRETERS).
JS_RUNTIMES = ("node", "nodejs", "bun")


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
def run(*a, limit=10, env=None):
    try:
        return subprocess.run(a, capture_output=True, text=True, timeout=patience(limit), env=env).stdout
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


def meta_of(path):
    try:
        with open(path) as f:
            first = json.loads(f.readline())
        meta = first.get("payload") if first.get("type") == "session_meta" else None
        return meta if isinstance(meta, dict) else None
    except Exception:
        return None


def claude_log(session):
    if not isinstance(session, str) or not re.fullmatch(r"[0-9A-Za-z-]+", session):
        return None
    logs = glob.glob(os.path.expanduser("~/.claude/projects/*/%s.jsonl" % session))
    return newest(logs)


def command_line(pid):
    """Process `pid`'s command line as words (ps drops quotes), or []."""
    return all_processes().get(pid, (0, []))[1]


def is_claude(words):
    """Whether a command line runs Claude Code: its program is named claude."""
    return bool(words) and os.path.basename(words[0]) == "claude"


def runs_claude_code(words):
    """Whether a command line runs Claude Code as its program (is_claude), or
    through a JavaScript runtime: npm's `node …/bin/claude`, or its package's
    `node …/claude-code/cli.js`. Generous, as it's only asked to give none."""
    if is_claude(words):
        return True
    if not words or os.path.basename(words[0]) not in JS_RUNTIMES:
        return False
    return any(os.path.basename(word) in ("claude", "claude-code") or "/claude-code/" in word for word in words[1:])


def is_agent(words):
    """Whether a command line runs Claude Code or Codex (not a wrapper that
    runs one: npm's node, or a shell script named for it)."""
    return is_claude(words) or is_codex(words)


def resumed_claude(pid, words):
    """The (session, transcript) of Claude process `pid`, whose command line
    is `words`, from the id after its --resume (or -r); None unless that
    transcript can be told to be the one it writes. Some Claude versions leave
    no record of a process's session (~/.claude/sessions/<pid>.json), and a
    command line never changes, so its id can be another session's:
      - a fork or -p (NOT_WATCHED_RESUME);
      - a prompt's words, which ps shows without their quotes;
      - after /clear or /resume inside it, which move it to another transcript.
    So it counts only when its transcript has been written since the process
    started, no other transcript in the same project folder has been since
    (one /clear began, one /resume took up, or a new session's own), and
    Claude Code last wrote it in the process's own folder (a prompt can name a
    session running in another), and no other running Claude could be that
    session (could_be). None when either folder can't be read."""
    if not is_claude(words) or any(word in NOT_WATCHED_RESUME for word in words):
        return None
    session = claude_resumed_id(words)
    log = claude_log(session) if session else None
    start = started_at(pid)
    t = written(log) if log else None
    if t is None or start is None or t < start - CLOCK_SLACK:
        return None
    # Another transcript that's gone since the listing isn't being written.
    others = [written(path) for path in glob.glob(os.path.join(os.path.dirname(log), "*.jsonl")) if path != log]
    if any(other is not None and other >= start - CLOCK_SLACK for other in others):
        return None
    folder = cwd_of(pid)
    if folder is None or transcript_folder(log) != folder:
        return None
    if any(could_be(other, session, folder) for other in other_claudes(pid)):
        return None
    return session, log


@once_per_run
def claude_records():
    """Claude Code's records of the sessions it runs (~/.claude/sessions/<pid>.json),
    as (pid it names, record) pairs: every one, two naming one pid too. One that
    can't be read, or is being written, is (the pid its file is named for, None):
    that process has a record, but which session it names can't be told."""
    records = []
    for f in glob.glob(os.path.expanduser("~/.claude/sessions/*.json")):
        try:
            with open(f) as fh:
                d = json.load(fh)
            records.append((int(d.get("pid") or 0), d))
        except Exception:
            name = os.path.basename(f)[:-len(".json")]
            if name.isdecimal():
                records.append((int(name), None))
    return records


def recorded_pids():
    """The processes a Claude Code record names, readable or not."""
    return {pid for pid, _ in claude_records()}


def other_claudes(pid):
    """The running Claude Code processes other than `pid` (by command line, or
    by a record), and not above or below it: a wrapper and the Claude it runs
    are one session."""
    procs = all_processes()
    mine = set(above(pid, procs)) | {pid}
    recorded = recorded_pids()
    return [other for other, (_, words) in procs.items()
            if (runs_claude_code(words) or other in recorded) and other not in mine and pid not in above(other, procs)]


def could_be(other, session, folder):
    """Whether Claude process `other` could be running session `session`,
    which is written in `folder`: it runs there or its folder can't be read
    (a new session's first write, or /resume, would make it that one), it was
    resumed with that id, or a record of it names it or can't be read."""
    return (cwd_of(other) in (None, folder) or claude_resumed_id(command_line(other)) == session
            or any(d is None or d.get("sessionId") == session for p, d in claude_records() if p == other))


def claude_resumed_id(words):
    """The id after a Claude command line's last --resume (or -r), as Claude
    Code takes it, or None."""
    ids = [after for word, after in zip(words, words[1:]) if word in ("--resume", "-r")]
    return ids[-1] if ids else None


def transcript_folder(log):
    """The real path of the folder Claude Code last wrote transcript `log` in:
    the cwd of its latest record that has one, in its last TRANSCRIPT_TAIL
    bytes. None when none there says, or it can't be read."""
    try:
        with open(log, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - TRANSCRIPT_TAIL))
            tail = f.read().decode("utf-8", "replace").splitlines()
    except OSError:
        return None
    for line in reversed(tail):
        try:
            cwd = json.loads(line).get("cwd")
        except Exception:
            continue  # cut by the read, half-written, or not a record
        if isinstance(cwd, str) and cwd:
            return os.path.realpath(cwd)
    return None


def locate_transcript(root):
    """The log of the outermost agent under process `root`, or None: a resumed
    Claude's transcript (resumed_claude), else a Codex's (locate). Only the
    outermost counts: what it starts, even another agent, isn't the pane's
    session. A Claude there with a record is its record's session, whose
    transcript logs.rs reads first: none here, even before that exists."""
    pids = tree(root)
    for pid in pids:
        words = command_line(pid)
        if is_claude(words):
            if recorded_pids() & set(pids):
                return None
            resumed = resumed_claude(pid, words)
            return resumed[1] if resumed else None
        if is_codex(words):
            break
    return locate(root)


def locate(root):
    """The log of the outermost Codex under process `root`, or None. Only the
    outermost is asked, whatever its answer: the processes it starts (its
    sandbox, its code-mode host, a command it runs, even another Codex) begin
    later, so their start could match another session's log. npm's node
    wrapper isn't codex-named, so the native codex under it is the outermost."""
    for pid in tree(root):
        args = run("ps", "-o", "args=", "-p", str(pid)).strip()
        if args and os.path.basename(args.split()[0]).startswith("codex"):
            return codex_log(pid, args.split())
    return None


def codex_log(pid, words):
    """The log of Codex process `pid`, whose command line is `words`, or None
    until which one it is can be told: the log it has open, when that could be
    its session's, else what its command line and the logs' times show."""
    return held_log(pid, words) or told_log(pid, words)


def held_log(pid, words):
    """The log Codex process `pid` (command line `words`) has open, when it
    could be its session's; else None. Codex keeps a session's log open while
    it runs (codex-rs/rollout/src/recorder.rs:1741-1743): from the start of a
    resume (:983-985), and from a new session's first write (:1881-1893). It's
    open in the process the session runs in, which is this one only without
    Codex's shared background server: that's on by default
    (codex-rs/features/src/lib.rs:1277-1281), and holds the logs of every
    session it runs. Codex also opens other sessions' logs for a moment, to
    list them (its resume picker: rollout/src/recorder.rs:406-437), so a log
    counts only when it's the session its command line names, or a terminal
    session begun in its folder since it started (a `/new` too). With two
    sessions' logs that count, which is this one's can't be told from them."""
    named = named_sessions(words) or set()
    start, folder, locks = started_at(pid), session_folder(pid), locks_held(pid)
    sessions = {}
    for path in open_logs(pid) or []:
        meta = meta_of(path) or {}
        session = session_id(meta.get("id"))
        if locks is not None and session not in locks:
            continue  # only being read
        if session in named or begun_here(meta, start, folder):
            sessions.setdefault(session, []).append(path)
    return newest(sessions.popitem()[1]) if len(sessions) == 1 else None


def begun_here(meta, start, cwd):
    """Whether the log whose first line is `meta` is a terminal session begun
    in folder `cwd` since `start` (each may be None: then no)."""
    began = when(meta.get("timestamp"))
    return (terminal_session(meta) and start is not None and began is not None and began >= start - CLOCK_SLACK
            and cwd is not None and bool(meta.get("cwd")) and os.path.realpath(meta["cwd"]) == cwd)


def terminal_session(meta):
    """Whether a log's first line says it's a session of Codex's terminal
    program: `cli` when the program runs it itself (codex-rs/tui/src/lib.rs:713),
    else `vscode`, which Codex's shared background server, an app-server, writes
    for every session (cli/src/main.rs:1406), with the "user" thread source the
    terminal program asks for (tui/src/app_server_session.rs:3342; written in the
    first line, rollout/src/recorder.rs:964). Not Sheepy's own chats (an
    app-server too, asked for no thread source: sheepy_agent.py's thread/start),
    `codex exec` or MCP jobs, or a sub-agent (its source is an object)."""
    source = meta.get("source")
    return source == "cli" or (source == "vscode" and meta.get("thread_source") == "user")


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


def open_logs(pid):
    """The session logs process `pid` has open, or None when what it has open
    can't be read."""
    paths = open_files(pid)
    return None if paths is None else [path for path in paths if is_log(path)]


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


def is_log(path):
    """Whether `path` is one of Codex's session logs."""
    name = os.path.basename(path)
    return (name.startswith("rollout-") and name.endswith(".jsonl")
            and os.path.realpath(path).startswith(os.path.realpath(HOME) + os.sep))


def told_log(pid, words):
    """The log of Codex process `pid` by its command line, `words`, and the
    logs' times, or None until which one it is can be told."""
    session = resumed_id(words)
    if session:
        # `codex resume <id>`: that session's log, or none when it isn't here.
        return newest(session_logs(session))
    if words[1:2] == ["resume"]:
        # `codex resume <label>`, or a new Codex's prompt that begins with
        # "resume" (ps shows both the same way): a log only once it's shown
        # which session it is.
        ids = named_sessions(words)
        if ids is None or len(ids) > 1:
            return None  # --last, the picker, or a label more than one session could be
        if ids:
            return resumed_log(next(iter(ids)), pid)
        # No session has that label, so Codex wouldn't be resuming one: a
        # prompt that begins with "resume".
    elif "resume" in words[2:]:
        # Codex's options can come before its command (`codex [OPTIONS]
        # <COMMAND>`, codex-rs/cli/src/main.rs:124), so this is `codex -m o3
        # resume <label>` or a prompt with the word in it: which can't be told.
        return None
    return begun_with(pid)


def named_sessions(words):
    """The ids of the sessions Codex command line `words` names: the one it
    resumes by its id, or those its label could be (codex_candidates); none
    when it names none; None when it resumes one that isn't on it (--last,
    the picker) or that can't be told."""
    session = resumed_id(words)
    if session:
        return {session}
    at = resume_at(words)
    if at is None:
        return set()
    rest = " ".join(words[at + 1:])
    return None if not rest or rest.startswith("-") else codex_candidates(rest)


def session_id(text):
    """The session id `text` is, if Codex would take it for one (SESSION_ID),
    as its logs' names hold it (lowercase, with dashes); else None."""
    if not isinstance(text, str) or not SESSION_ID.fullmatch(text):
        return None
    digits = text[len("urn:uuid:"):] if text.startswith("urn:uuid:") else text
    digits = digits.strip("{}").replace("-", "").lower()
    return "-".join((digits[:8], digits[8:12], digits[12:16], digits[16:20], digits[20:]))


def resumed_id(words):
    """The id of the session a Codex command line resumes by its id, or None."""
    at = resume_at(words)
    return session_id(words[at + 1]) if at and at + 1 < len(words) else None


def resume_at(words):
    """Where Codex's `resume` command is on a command line: the first word
    after the program (or `codex exec`) that isn't an option or an option's
    value, since a prompt can't begin with "-" (codex-rs/cli/src/main.rs:124).
    None when that word isn't "resume": anywhere else it's a prompt's. An
    option not in VALUED_OPTIONS is taken to have no value; were it to have
    one, its value would be that word, and the answer none."""
    at = after_options(words, 2 if words[1:2] == ["exec"] else 1)
    return at if words[at:at + 1] == ["resume"] else None


def after_options(words, at):
    """Where the options that begin at `at` on a command line end: the first
    word that isn't an option or an option's value (VALUED_OPTIONS)."""
    while at < len(words) and words[at].startswith("-"):
        at += 2 if words[at] in VALUED_OPTIONS else 1
    return at


def session_logs(session):
    """The log files of the session with id `session`: rollout-<time>-<id>.jsonl,
    and rollout-<time>-<id>_<rollout id>.jsonl, which Codex writes once a prompt
    of it is edited (codex-rs/rollout/src/rollout_file_name.rs:62-73,
    recorder.rs:95-101)."""
    days = os.path.join(HOME, "*", "*", "*")
    return (glob.glob(os.path.join(days, "rollout-*%s.jsonl" % session))
            + glob.glob(os.path.join(days, "rollout-*%s_*.jsonl" % session)))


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


def resumed_log(session, pid):
    """The log of the one session Codex process `pid` could be resuming by its
    label, or None until that's shown. A new Codex's prompt can begin with
    "resume <that label>", and ps shows it the same way. The proof is that
    the session's log has been written since the process started: a resumed
    session appends to its log (codex-rs/rollout/src/recorder.rs:983-985), and
    a new one writes its own instead. A resume writes at its start only when
    the session's settings changed, else with its first turn
    (codex-rs/core/src/session/mod.rs:2045-2060), so until then it's none.
    It's none too when a log began as `pid` started, in its folder, or when
    another Codex could be that session (it wrote the log, then): which one
    this is can't be told."""
    log = newest(session_logs(session))
    start = started_at(pid)
    t = written(log) if log else None
    if t is None or start is None or t < start - CLOCK_SLACK:
        return None
    new = begun_with(pid)
    if new and new != log:
        return None
    for other, words in other_codexes(pid):
        sessions = sessions_of(other, words)
        if sessions is None or session in sessions:
            return None
    return log


@once_per_run
def all_processes():
    """{pid: (ppid, command line words)} of every process running."""
    procs = {}
    for line in run("ps", "-e", "-o", "pid=", "-o", "ppid=", "-o", "args=").splitlines():
        p = line.split(None, 2)
        if len(p) == 3 and p[0].isdigit() and p[1].isdigit():
            procs[int(p[0])] = (int(p[1]), p[2].split())
    return procs


def is_codex(words):
    """Whether a command line runs Codex: its program is codex-named."""
    return bool(words) and os.path.basename(words[0]).startswith("codex")


def is_app_server(words):
    """Whether a Codex command line is an app-server."""
    return words[1:2] == ["app-server"]


def shared_server(words):
    """Whether a Codex command line is its shared background server: an
    app-server started with --managed-daemon, or by an older Codex, listening
    on a socket (codex-rs/app-server-daemon/src/backend/pid_start.rs:146-165).
    Not one a program talks to over stdin and stdout, as Sheepy's chats and
    editors do (cli/src/main.rs:589-600: --listen stdio://, the default)."""
    if not is_app_server(words):
        return False
    listens = [word.split("=", 1)[1] for word in words if word.startswith("--listen=")]
    listens += [after for word, after in zip(words, words[1:]) if word == "--listen"]
    return "--managed-daemon" in words or any(not listen.startswith("stdio") for listen in listens)


@once_per_run
def codex_processes():
    """{pid: command line words} of every outermost Codex running, app-servers
    that serve one program over stdin and stdout among them: not one a Codex
    started (its sandbox, a command it runs), nor Codex's shared background
    server (started apart from any terminal and running every terminal's
    sessions: codex-rs/app-server-daemon/src/backend/pid_start.rs:130-190)."""
    procs = all_processes()
    found = {}
    for pid, (ppid, words) in procs.items():
        if is_codex(words) and not shared_server(words) and not any(is_codex(procs[p][1]) for p in above(pid, procs) if p in procs):
            found[pid] = words
    return found


def other_codexes(pid):
    """The outermost Codex processes other than `pid`, and their command lines."""
    return [(other, words) for other, words in codex_processes().items() if other != pid]


def sessions_of(pid, words):
    """The ids of the sessions Codex process `pid` (command line `words`) could
    be running, from what shows of it: the logs it has open, the id or label on
    its command line, the log begun as it started; None when it could be any.
    An app-server shows its sessions only by their logs open."""
    logs = open_logs(pid)
    sessions = {log_session(path) for path in logs or []}
    if is_app_server(words):
        return sessions if logs is not None else None
    named = named_sessions(words)
    if named is None:
        return None
    new = begun_with(pid)
    return sessions | named | ({log_session(new)} if new else set())


def log_session(path):
    """The id of the session whose log `path` is."""
    return session_id((meta_of(path) or {}).get("id"))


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


@once_per_run
def session_folder(pid):
    """The folder Codex process `pid` gives its sessions, or None when that
    can't be told: the one -C (--cd) names, against the folder it runs in,
    since Codex doesn't move there (codex-rs/utils/cli/src/shared_options.rs:70-72),
    else that folder. With --worktree it's a new checkout, which its command
    line doesn't name (shared_options.rs:75-76). -C takes its folder as the
    next word or joined to it (-C<dir>, -C=<dir>), as --cd does (--cd=<dir>).
    Only the options before its prompt or command count: with ps's words, a
    prompt's are among them (one could begin with -C)."""
    words = command_words(pid)
    options = words[1:after_options(words, 1)]
    cwd = cwd_of(pid)
    if cwd is None or "--worktree" in options:
        return None
    for word, after in zip(options, options[1:] + [None]):
        if word in ("-C", "--cd"):
            named = after
        elif word.startswith("--cd="):
            named = word[len("--cd="):]
        elif word.startswith("-C"):
            named = word[len("-C"):]
            named = named[1:] if named.startswith("=") else named
        else:
            continue
        return os.path.realpath(os.path.join(cwd, named)) if named else None
    return cwd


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


def locks_held(pid):
    """The ids of the sessions whose writer lock (LOCKS) process `pid` has open;
    None when no Codex here keeps locks (all older than 0.146: no LOCKS) or
    what `pid` has open can't be read."""
    paths = open_files(pid)
    if paths is None or not os.path.isdir(LOCKS):
        return None
    locks = os.path.realpath(LOCKS)
    return {session_id(os.path.basename(path)[:-len(".lock")]) for path in paths
            if path.endswith(".lock") and os.path.dirname(os.path.realpath(path)) == locks} - {None}


@once_per_run
def log_holders():
    """{real path: pids} of the session logs Codex processes have open."""
    holders = {}
    for pid, (_, words) in all_processes().items():
        if is_codex(words):
            for path in open_logs(pid) or []:
                holders.setdefault(os.path.realpath(path), set()).add(pid)
    return holders


@once_per_run
def begun_with(pid):
    """A new Codex's log: the terminal session's (terminal_session) in process
    `pid`'s folder that began closest to when it did, at most NEW_SESSION_START
    s after, or None. A session's log begins as the session does
    (codex-rs/rollout/src/recorder.rs:933-941), so another Codex in that folder
    that began as close to it could be its own: then None. When what Codex
    processes have open can be read, one no Codex has open has ended, and one
    another Codex has open (not the shared background server, which holds every
    terminal's) is that one's: neither is this one's. A Codex that holds writer
    locks runs its sessions itself and holds each one's lock from its start: a
    log whose lock it doesn't hold isn't its own, though it has it open (its
    /resume picker reading it) or the shared server does."""
    start, folder = started_at(pid), session_folder(pid)
    if start is None:
        return None
    seen = open_files(pid) is not None
    locks = locks_held(pid)
    best = None
    for path in glob.glob(os.path.join(HOME, "*", "*", "*", "rollout-*.jsonl")):
        try:
            if os.path.getmtime(path) < start - CLOCK_SLACK:
                continue
        except OSError:
            continue
        meta = meta_of(path) or {}
        t = when(meta.get("timestamp"))
        if not begun_here(meta, start, folder) or t > start + NEW_SESSION_START:
            continue
        if locks and session_id(meta.get("id")) not in locks:
            continue  # this Codex writes its sessions itself, and not this one
        holders = log_holders().get(os.path.realpath(path), set())
        if seen and (not holders or any(not shared_server(all_processes()[h][1]) for h in holders - {pid})):
            continue
        gap = abs(t - start)
        if best is None or gap < best[0]:
            best = (gap, path, t)
    if not best:
        return None
    gap, path, t = best
    for other, _ in other_codexes(pid):
        began = started_at(other)
        if began is not None and abs(t - began) <= gap + CLOCK_SLACK and session_folder(other) == folder:
            return None
    return path


def latest_turn(path):
    """The model and effort of the log's latest turn, and when it was."""
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 3_000_000))
            tail = f.read().decode("utf-8", "replace").splitlines()
    except Exception:
        return None
    for line in reversed(tail):
        if '"turn_context"' not in line:
            continue
        try:
            d = json.loads(line)
        except Exception:
            continue
        p = d.get("payload") or {}
        effort = p.get("effort") or ((p.get("collaboration_mode") or {}).get("settings") or {}).get("reasoning_effort")
        return p.get("model") or "", effort or "", d.get("timestamp") or ""
    return None


# What a session runs in, from the names of the processes above it.
APPS = [("iterm", "iTerm"), ("terminal", "Terminal"), ("code helper", "VS Code"), ("code-insiders", "VS Code"),
        ("code-oss", "VS Code"), ("code-server", "VS Code"), ("code", "VS Code"),
        ("cursor", "Cursor"), ("ghostty", "Ghostty"), ("wezterm", "WezTerm"), ("kitty", "kitty"),
        ("alacritty", "Alacritty"), ("warp", "Warp"), ("tmux", "tmux"), ("screen", "screen"),
        ("herdr", "herdr"), ("sshd", "ssh")]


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


def codex_db():
    """Codex's state database (~/.codex/state_<n>.sqlite, the newest), or None."""
    dbs = glob.glob(os.path.expanduser("~/.codex/state_*.sqlite"))
    num = lambda p: int(re.sub(r"\D", "", os.path.basename(p)) or 0)
    return max(dbs, key=num) if dbs else None


def codex_tasks(limit=200):
    """Codex's own list of its tasks, as its agents view shows them: the ones
    not archived, the newest first, without the helpers it starts itself
    (guardian reviews, sub-agents: their source is a JSON object). Each
    { session, name, project, last_ts (ms), file, model, effort }. Read only;
    an older Codex without some columns, or none at all, gives what it has."""
    path = codex_db()
    if not path:
        return codex_tasks_from_files(limit)
    try:
        import sqlite3
        con = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=2)
        con.row_factory = sqlite3.Row
        rows = con.execute("select * from threads where archived = 0 order by updated_at desc limit ?", (limit * 2,)).fetchall()
        con.close()
    except Exception:
        # An old SQLite can't read Codex's database (its indexes need 3.8).
        return codex_tasks_from_files(limit)
    out = []
    for r in rows:
        d = dict(r)
        if str(d.get("source") or "").startswith("{"):
            continue
        name = next((d[k] for k in ("name", "title") if isinstance(d.get(k), str) and d[k].strip()), None)
        last = max(d.get("recency_at_ms") or 0, d.get("updated_at_ms") or 0, (d.get("updated_at") or 0) * 1000)
        out.append({"agent": "codex", "session": d.get("id"), "name": name, "first": d.get("first_user_message") or None,
                    "project": d.get("cwd"), "last_ts": last, "file": d.get("rollout_path"),
                    "model": d.get("model"), "effort": d.get("reasoning_effort")})
    out.sort(key=lambda t: -t["last_ts"])
    return out[:limit]


def epoch_ms(iso):
    """'2026-12-02T19:59:11.099Z' (any fraction) as ms since 1970, or 0."""
    try:
        return int(datetime.strptime(str(iso)[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp() * 1000)
    except Exception:
        return 0


def codex_tasks_from_files(limit=200):
    """Codex's tasks without its database: its session index for names (the
    latest name of each wins), its session files for the rest. Archived ones
    are moved out of sessions/, so they aren't found; its helpers' files say
    so (their source is an object). Unnamed ones are listed too."""
    names, stamps = {}, {}
    try:
        with open(os.path.expanduser("~/.codex/session_index.jsonl")) as f:
            for line in f:
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                if d.get("id"):
                    if d.get("thread_name"):
                        names[d["id"]] = d["thread_name"]
                    stamps[d["id"]] = max(stamps.get(d["id"], 0), epoch_ms(d.get("updated_at")))
    except Exception:
        pass
    files = []
    for p in glob.glob(os.path.join(HOME, "*", "*", "*", "rollout-*.jsonl")):
        m = re.search(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$", p)
        if not m:
            continue
        try:
            mtime = int(os.path.getmtime(p) * 1000)
        except OSError:
            continue
        files.append((max(mtime, stamps.get(m.group(1), 0)), m.group(1), p))
    files.sort(reverse=True)
    out = []
    for last, sid, p in files:
        meta = meta_of(p) or {}
        if isinstance(meta.get("source"), dict):
            continue
        out.append({"agent": "codex", "session": sid, "name": names.get(sid), "first": None if sid in names else "Untitled task",
                    "project": meta.get("cwd"), "last_ts": last, "file": p, "model": None, "effort": None})
        if len(out) >= limit:
            break
    return out


@once_per_run
def codex_candidates(text):
    """The ids of the sessions `codex resume <text>` could resume, where `text`
    is what follows `resume` on its command line; None when that can't be told.

    Codex resumes the one session, not archived, of its own or VS Code's
    (RESUMABLE_SOURCES: not `codex exec`'s, nor a sub-agent or review it
    started itself), whose label is exactly its session argument: its name, or,
    without one, its preview, which is usually its first message
    (codex-rs/tui/src/named_session_lookup.rs:46-53, 129-131; tui/src/lib.rs:863-871).
    ps shows that argument and any prompt after it as one line, so a session
    counts when a label of its is `text` or its first words. Its labels here:
    every name its session index has given it, its database's name, a legacy
    session's title when that isn't its first message, else its preview
    (codex-rs/thread-store/src/local/helpers.rs:131-134, 273-303). Counting a
    label Codex wouldn't only gives none more often.

    None: an entry that counts has no session's id; or Codex's database,
    which holds the previews, is there and can't be read, and no label is the
    whole of `text` (any other could be the first words of a preview there)."""
    found = []  # (session id, whether its label is the whole of text)

    def take(sid, label):
        label = " ".join(str(label or "").split())
        if label and (text == label or text.startswith(label + " ")):
            found.append((sid, text == label))
    try:
        with open(os.path.expanduser("~/.codex/session_index.jsonl")) as f:
            for line in f:
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                if isinstance(d, dict):
                    take(d.get("id"), d.get("thread_name"))
    except Exception:
        pass
    rows = codex_threads()
    if rows is None and not (found and all(whole for _, whole in found)):
        return None
    unresumable = set()
    for row in rows or []:
        if row.get("archived") or row.get("source") not in RESUMABLE_SOURCES:
            unresumable.add(row.get("id"))
            continue
        for label in codex_labels(row):
            take(row.get("id"), label)
    ids = [session_id(sid) for sid, _ in found if sid not in unresumable]
    if not all(ids):
        return None
    return frozenset(ids)


@once_per_run
def codex_threads():
    """Every row of Codex's database's threads table, each a dict of the
    columns it has (an older Codex's has no name or preview); [] without a
    database; None when it's there but can't be read: locked, damaged, or an
    SQLite before 3.8 (its partial indexes need it). Read only."""
    path = codex_db()
    if not path:
        return []
    try:
        import sqlite3
        con = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=2)
        con.row_factory = sqlite3.Row
        try:
            return [dict(r) for r in con.execute("select * from threads")]
        finally:
            con.close()
    except Exception:
        return None


def codex_labels(row):
    """The labels a row of Codex's threads table gives its session: its name,
    a legacy session's title when that isn't its first message, and its
    preview (else its first message) when it has no name."""
    strip = lambda v: v.strip() if isinstance(v, str) else ""
    name = strip(row.get("name"))
    title = strip(row.get("title"))
    first = strip(row.get("first_user_message"))
    labels = [name]
    if row.get("history_mode", "legacy") == "legacy" and title != first:
        labels.append(title)
    if not name:
        labels.append(strip(row["preview"]) if "preview" in row else first)
    return [label for label in labels if label]


def codex_names():
    """Codex's names for its tasks, by id: its database, else its session index."""
    names = {t["session"]: t["name"] for t in codex_tasks(500) if t["name"]}
    if names:
        return names
    try:
        with open(os.path.expanduser("~/.codex/session_index.jsonl")) as f:
            for line in f:
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                if d.get("id") and d.get("thread_name"):
                    names[d["id"]] = d["thread_name"]
    except Exception:
        pass
    return names


def discover():
    procs = processes()
    found = []
    claude_pids = set()
    # Claude Code: its own record of each running session.
    for pid, d in claude_records():
        if pid not in procs:
            continue
        # Every record claims its process, whatever its kind and even one that
        # can't be read yet, so the search below doesn't list one that isn't a
        # terminal session, or guess at one whose record is being written.
        claude_pids.add(pid)
        if d is None or d.get("kind", "interactive") != "interactive":
            continue
        sid = d.get("sessionId") or ""
        chain = above(pid, procs)
        app = "VS Code" if str(d.get("entrypoint", "")).endswith("vscode") else app_of(chain, procs)
        found.append({"agent": "claude", "pid": pid, "ancestors": chain, "cwd": d.get("cwd"),
                      "session": sid, "log": claude_log(sid) if sid else None,
                      "title": d.get("name"), "status": d.get("status"), "app": app})
    # Claude with no record of its own, started with --resume (resumed_claude),
    # on a terminal. Only the outermost agent there (is_agent) counts: not one
    # a Claude or Codex started, and not one above a recorded Claude, whose
    # session that is.
    above_recorded = {p for pid in claude_pids for p in above(pid, procs)}
    for pid, (_, tty, name) in procs.items():
        if name != "claude" or tty in ("?", "??", "-", "") or pid in claude_pids or pid in above_recorded:
            continue
        chain = above(pid, procs)
        if any(p in claude_pids or is_agent(command_line(p)) for p in chain):
            continue
        resumed = resumed_claude(pid, command_line(pid))
        if resumed:
            session, log = resumed
            found.append({"agent": "claude", "pid": pid, "ancestors": chain, "cwd": cwd_of(pid),
                          "session": session, "log": log, "title": None, "status": None,
                          "app": app_of(chain, procs)})
    # Codex: interactive codex processes (on a terminal), the outermost one,
    # named as Codex names the task.
    names = None
    for pid, (ppid, tty, name) in procs.items():
        if not name.startswith("codex") or tty in ("?", "??", "-", ""):
            continue
        chain = above(pid, procs)
        if any(procs.get(p, (0, "", ""))[2].startswith("codex") for p in chain):
            continue
        log = locate(pid)
        meta = meta_of(log) if log else None
        sid = (meta or {}).get("id")
        if sid and names is None:
            names = codex_names()
        found.append({"agent": "codex", "pid": pid, "ancestors": chain, "cwd": (meta or {}).get("cwd") or cwd_of(pid),
                      "session": sid, "log": log, "title": (names or {}).get(sid), "status": None,
                      "app": app_of(chain, procs)})
    return found


def codex_default():
    """The model Codex's config chooses (~/.codex/config.toml's top-level
    `model`), if it says: what a new session gets without -m."""
    try:
        with open(os.path.expanduser("~/.codex/config.toml")) as f:
            for line in f:
                s = line.strip()
                if s.startswith("["):
                    break
                m = re.match(r'model\s*=\s*"([^"]+)"', s)
                if m:
                    return m.group(1)
    except Exception:
        pass
    return None


def codex_models(codex):
    """Codex's own list of models (`codex debug models`), just what a picker
    needs: the ones it lists, with their names and reasoning efforts."""
    try:
        d = json.loads(run(codex, "debug", "models") or "{}")
    except Exception:
        d = {}
    out = []
    for m in d.get("models") or []:
        if m.get("visibility") not in (None, "list") or not m.get("slug"):
            continue
        out.append({"slug": m["slug"], "name": m.get("display_name") or m["slug"],
                    "efforts": [e.get("effort") for e in m.get("supported_reasoning_levels") or [] if e.get("effort")],
                    "effort": m.get("default_reasoning_level")})
    return out


# ------------------------------------------------------------ Claude Code's agents

# Claude Code's agents (`claude --agent <name>`), as Claude Code finds them
# for a session in a folder: it has no command that lists them, so they're
# read from their files, read-only. What Claude Code 2.1 does, as tried in a
# home of its own (`claude --agent <none> -p`, which lists the ones it has,
# and the `agents` of its stream-json initialize answer):
#   - yours: ~/.claude/agents/**/*.md, a name and a description in the
#     frontmatter (a file without either isn't an agent), its subfolders not
#     part of its name;
#   - the folder's: <folder>/.claude/agents/**/*.md, and each folder above it
#     (the nearest first), the same way; one of these goes before one of
#     yours with the same name;
#   - each enabled plugin's (settings.json `enabledPlugins`, the folder's own
#     settings after yours): <plugin>/agents/**/*.md, named
#     "<plugin>:<subfolders>:<name>", its name the frontmatter's or the
#     file's, its description optional. A plugin from a marketplace that's a
#     folder (`claude plugin marketplace add <folder>`) runs from that folder,
#     not from its copy in installed_plugins.json; any other from its copy.
#   - two files with one name in the same place: the later (by path) counts;
#   - symbolic links followed; a file that can't be read, or whose
#     frontmatter doesn't end, is passed over.
# The frontmatter is read as Claude Code reads it, forgivingly: `key: value`
# lines, quoted or not, block scalars (| and >), other keys and lists
# passed over.
CLAUDE_HOME = "~/.claude"
# A name Sheepy passes to `claude --agent` (lib.rs valid_agent_name,
# sheepy_agent.py AGENT_NAME): a plugin's own, then a name, each letters,
# digits, ".", "_" or "-", starting with a letter or digit. Claude Code takes
# names with spaces or slashes too; those are listed as skipped.
AGENT_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}\Z")
# How much of each file is read (the frontmatter is at its start), how deep
# folders are looked into, how many files each place may have, how long a
# description is kept, and how long the whole look may take before it stops
# with what it has (partial).
AGENT_FILE_BYTES = 64 * 1024
AGENT_DEPTH = 6
AGENT_FILES = 400
AGENT_DESCRIPTION = 300
AGENT_SECONDS = 8


def frontmatter(text):
    """The top-level `key: value`s of a markdown file's frontmatter (between a
    first line `---` and the next), as strings; None when it has none, or it
    doesn't end."""
    if text.startswith("\ufeff"):
        text = text[1:]
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    if not lines or lines[0].strip() != "---":
        return None
    try:
        end = next(i for i in range(1, len(lines)) if lines[i].strip() in ("---", "..."))
    except StopIteration:
        return None
    body, out, i = lines[1:end], {}, 0
    while i < len(body):
        m = re.match(r"([A-Za-z_][\w-]*)\s*:(?:\s+(.*?))?\s*\Z", body[i])
        i += 1
        if not m:
            continue
        key, value = m.group(1), m.group(2) or ""
        # The lines that go on with it: indented ones (and blank ones between).
        more = []
        while i < len(body) and (not body[i].strip() or body[i][:1] in (" ", "\t")):
            more.append(body[i])
            i += 1
        while more and not more[-1].strip():
            more.pop()
        out[key] = scalar(value, more)
    return out


def scalar(value, more):
    """A YAML scalar as Claude Code's agents write them: a block (| keeps the
    lines, > folds them), quoted ('' and "" with escapes), or plain (its
    lines folded with spaces). A list or a mapping (a value on the lines
    below) is None."""
    if value[:1] in ("|", ">"):
        lines = [l.strip() for l in more]
        return ("\n" if value[0] == "|" else " ").join(lines).strip()
    if value[:1] == '"':
        whole = " ".join([value] + [l.strip() for l in more])
        end = whole.rfind('"')
        try:
            return json.loads(whole[:end + 1]) if end > 0 else whole[1:]
        except ValueError:
            return whole[1:end] if end > 0 else whole[1:]
    if value[:1] == "'":
        whole = " ".join([value] + [l.strip() for l in more])
        end = whole.rfind("'")
        return (whole[1:end] if end > 0 else whole[1:]).replace("''", "'")
    lines = [l.strip() for l in more if not l.strip().startswith("#")]
    if not value and (not lines or lines[0].startswith("- ") or lines[0] == "-" or re.match(r"[\w-]+\s*:(\s|\Z)", lines[0])):
        return None
    # A comment ends a plain line (" #"); a "#" inside a word doesn't.
    return " ".join(re.sub(r"(^|\s)#.*\Z", "", l).strip() for l in [value] + lines if l).strip()


def one_line(text, n=AGENT_DESCRIPTION):
    text = " ".join(str(text or "").split())
    return text if len(text) <= n else text[:n - 1].rstrip() + "…"


class AgentLook:
    """One look for a folder's agents: what's found and passed over, its files
    counted per place and its time kept, so no folder holds it up."""

    def __init__(self):
        self.until = time.monotonic() + patience(AGENT_SECONDS)
        self.skipped = []
        self.partial = False

    def skip(self, path, why):
        self.skipped.append({"path": path, "why": why})

    def late(self):
        if time.monotonic() > self.until:
            self.partial = True
        return self.partial

    def files(self, root):
        """The .md files under `root`, with the folders between, by path;
        links followed, each folder once."""
        found, seen = [], set()

        def walk(folder, parts):
            if len(parts) > AGENT_DEPTH or len(found) >= AGENT_FILES or self.late():
                if len(found) >= AGENT_FILES or len(parts) > AGENT_DEPTH:
                    self.partial = True
                return
            try:
                real = os.path.realpath(folder)
                if real in seen:
                    return
                seen.add(real)
                names = sorted(os.listdir(folder))
            except OSError as e:
                if parts:
                    self.skip(folder, "can't be read (%s)" % (e.strerror or e))
                return
            for name in names:
                path = os.path.join(folder, name)
                if name.startswith("."):
                    continue
                if os.path.isdir(path):
                    walk(path, parts + [name])
                elif name.endswith(".md"):
                    if len(found) >= AGENT_FILES:
                        self.partial = True
                        return
                    found.append((path, parts))
        walk(root, [])
        return found

    def read(self, path, bare):
        """The frontmatter of `path`, or None (passed over, saying why). `bare`:
        a file without one counts, with none ({}), as a plugin's does."""
        try:
            with open(path, "rb") as f:
                text = f.read(AGENT_FILE_BYTES).decode("utf-8", "replace")
        except OSError as e:
            self.skip(path, "can't be read (%s)" % (e.strerror or e))
            return None
        fm = frontmatter(text)
        if fm is None and not bare:
            self.skip(path, "has no frontmatter")
        return {} if fm is None and bare else fm

    def place(self, root, source, plugin=None):
        """The agents in `root` for `source` ("user", "project", "plugin"), by
        name, a later file's over an earlier one's."""
        out = {}
        for path, parts in self.files(root):
            fm = self.read(path, plugin is not None)
            if fm is None:
                continue
            name = fm.get("name") if isinstance(fm.get("name"), str) else None
            description = fm.get("description") if isinstance(fm.get("description"), str) else None
            if plugin is not None:
                name = ":".join([plugin] + parts + [(name or os.path.basename(path)[:-3]).strip()])
            elif not name or not name.strip():
                self.skip(path, "has no name")
                continue
            elif not description or not description.strip():
                self.skip(path, "has no description")
                continue
            name = name.strip()
            if not AGENT_NAME.match(name):
                self.skip(path, "its name (%s) isn't one Sheepy starts" % one_line(name, 80))
                continue
            if name in out:
                self.skip(out[name]["path"], "another file, %s, names the same agent" % path)
            out[name] = {"name": name, "description": one_line(description), "source": source,
                         "plugin": plugin, "path": path}
        return out


def read_json(path):
    try:
        with open(os.path.expanduser(path)) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def project_folders(folder):
    """`folder` and each folder above it, nearest first; the home folder's own
    .claude is yours, not a project's."""
    home = os.path.realpath(os.path.expanduser("~"))
    here = os.path.abspath(os.path.expanduser(folder or "~"))
    out = []
    while True:
        if os.path.realpath(here) != home:
            out.append(here)
        up = os.path.dirname(here)
        if up == here:
            return out
        here = up


def enabled_plugins(folder):
    """The plugins enabled for a session in `folder`: "<plugin>@<marketplace>"
    keys, as settings.json's `enabledPlugins` says, the folder's own settings
    (.claude/settings.json, then settings.local.json) after yours."""
    on = {}
    folder = os.path.abspath(os.path.expanduser(folder or "~"))
    for path in (CLAUDE_HOME + "/settings.json", os.path.join(folder, ".claude", "settings.json"),
                 os.path.join(folder, ".claude", "settings.local.json")):
        said = read_json(path).get("enabledPlugins")
        if isinstance(said, dict):
            on.update({k: v for k, v in said.items() if isinstance(k, str)})
    return [k for k, v in on.items() if v is True]


def plugin_folder(key, installed, markets):
    """Where plugin `key` ("<plugin>@<marketplace>") runs from: its
    marketplace's folder for a marketplace that's a folder, else its copy."""
    plugin, _, market = key.partition("@")
    source = ((markets.get(market) or {}).get("source") or {}) if isinstance(markets.get(market), dict) else {}
    if isinstance(source, dict) and source.get("source") == "directory" and isinstance(source.get("path"), str):
        listing = read_json(os.path.join(source["path"], ".claude-plugin", "marketplace.json"))
        for p in listing.get("plugins") or []:
            if isinstance(p, dict) and p.get("name") == plugin and isinstance(p.get("source"), str):
                return os.path.normpath(os.path.join(source["path"], p["source"]))
    for copy in (installed.get(key) or []) if isinstance(installed.get(key), list) else []:
        if isinstance(copy, dict) and isinstance(copy.get("installPath"), str) and os.path.isdir(copy["installPath"]):
            return copy["installPath"]
    return None


def claude_agents(folder):
    """Claude Code's agents for a session in `folder`: yours, the folder's (and
    those above it), and the enabled plugins', each once, as Claude Code
    would choose between two of one name; and the files passed over, why."""
    look = AgentLook()
    chosen = {}

    def keep(found):
        for name, a in found.items():
            if name in chosen:
                look.skip(a["path"], "%s agent of the same name counts" % ("the project's" if chosen[name]["source"] == "project" else "another"))
            else:
                chosen[name] = a

    for here in project_folders(folder):
        if look.late():
            break
        root = os.path.join(here, ".claude", "agents")
        if os.path.isdir(root):
            keep(look.place(root, "project"))
    if not look.late():
        keep(look.place(os.path.expanduser(CLAUDE_HOME + "/agents"), "user"))
    installed = read_json(CLAUDE_HOME + "/plugins/installed_plugins.json").get("plugins") or {}
    markets = read_json(CLAUDE_HOME + "/plugins/known_marketplaces.json")
    for key in sorted(enabled_plugins(folder)):
        if look.late():
            break
        where = plugin_folder(key, installed if isinstance(installed, dict) else {}, markets)
        if not where:
            continue
        name = read_json(os.path.join(where, ".claude-plugin", "plugin.json")).get("name")
        name = name if isinstance(name, str) and name.strip() else key.partition("@")[0]
        if os.path.isdir(os.path.join(where, "agents")):
            keep(look.place(os.path.join(where, "agents"), "plugin", name.strip()))
    order = {"project": 0, "user": 1, "plugin": 2}
    agents = sorted(chosen.values(), key=lambda a: (order[a["source"]], a["plugin"] or "", a["name"].lower()))
    return {"agents": agents, "skipped": look.skipped, "partial": look.partial}


# --- A Claude Code agent switched mid-conversation: the handoff -----------
#
# Claude Code can't switch a conversation's agent: `claude --resume <id>
# --agent <other>` (and --fork-session) keeps the system prompt the
# conversation began with but takes the other agent's tools, so it runs as
# neither. Sheepy switches by handing off instead (lib.rs `switch_agent`):
# a new conversation as the new agent, whose first message is this one so
# far, made here from its log. The marker on its first line lets the window
# show the earlier messages above it (src/lib/parse.js).

HANDOFF_CHARS = 60_000
HANDOFF_TOOL = 160
HANDOFF_ID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")
# What Claude Code logs as the person's that isn't what they said.
HANDOFF_NOISE = ("<command-", "<local-command-", "Caveat: The messages below were generated", "<bash-", "<task-notification")


def tool_line(name, inp):
    """One line for a tool call: its name and what it was given that says
    most (a command, a file, a pattern, an address, a task)."""
    inp = inp if isinstance(inp, dict) else {}
    what = ""
    for k in ("command", "file_path", "notebook_path", "pattern", "url", "query", "path", "description", "prompt", "skill"):
        v = inp.get(k)
        if isinstance(v, str) and v.strip():
            what = v.strip().splitlines()[0]
            break
    line = "%s: %s" % (name, what) if what else str(name)
    return line if len(line) <= HANDOFF_TOOL else line[:HANDOFF_TOOL - 1] + "\u2026"


def handoff_items(log, session):
    """What was said in conversation `session`, from its log, in order:
    ("you", text), ("agent", text) and ("tool", line). Only its own lines:
    not another conversation's (a log can hold a fork's parent's), not a
    sub-agent's, not Claude Code's own notes."""
    items = []
    with open(log, "rb") as f:
        for raw in f:
            try:
                d = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(d, dict) or d.get("sessionId", session) != session:
                continue
            if d.get("isSidechain") or d.get("isMeta") or d.get("isVisibleInTranscriptOnly"):
                continue
            m = d.get("message") if isinstance(d.get("message"), dict) else {}
            c = m.get("content")
            if d.get("type") == "user":
                if d.get("isCompactSummary"):
                    if isinstance(c, str) and c.strip():
                        items.append(("summary", c.strip()))
                    continue
                texts = [c] if isinstance(c, str) else [b.get("text") for b in c if isinstance(b, dict) and b.get("type") == "text"] if isinstance(c, list) else []
                images = sum(1 for b in c if isinstance(b, dict) and b.get("type") == "image") if isinstance(c, list) else 0
                text = "\n".join(t for t in texts if isinstance(t, str)).strip()
                if text.startswith(HANDOFF_NOISE):
                    continue
                # An earlier handoff's: as it was passed on, not its wrapping.
                if text.startswith("<sheepy-handoff "):
                    inner = text.split("\n", 1)[1] if "\n" in text else ""
                    text = inner.split("</sheepy-handoff>", 1)[0].strip()
                    if text:
                        items.append(("earlier", text))
                    continue
                if images:
                    text = (text + "\n" if text else "") + ("[an image]" if images == 1 else "[%d images]" % images)
                if text:
                    items.append(("you", text))
            elif d.get("type") == "assistant" and isinstance(c, list):
                for b in c:
                    if not isinstance(b, dict):
                        continue
                    if b.get("type") == "text" and isinstance(b.get("text"), str) and b["text"].strip():
                        items.append(("agent", b["text"].strip()))
                    elif b.get("type") == "tool_use":
                        items.append(("tool", tool_line(b.get("name") or "a tool", b.get("input"))))
    return items


def handoff(log, session, was, to="", cap=HANDOFF_CHARS):
    """The first message of the conversation that takes over `session` (its
    log `log`, run as agent `was`, "" for none) as agent `to` ("": none):
    its marker (both agents in it, for the window), a word on what
    it is, and the conversation, the most recent part when it's longer than
    `cap` characters, saying what was left out. {"text", "messages",
    "left_out", "end"}: `end` the log's size as read, where its earlier
    messages end for the window."""
    if not HANDOFF_ID.match(session or ""):
        raise ValueError("not a conversation's id")
    if any(a and not AGENT_NAME.match(a) for a in (was, to)):
        raise ValueError("not an agent's name")
    end = os.path.getsize(log)
    items = handoff_items(log, session)
    who = "Claude (as %s)" % was if was else "Claude"
    def said(kind, text):
        if kind == "tool":
            return "- " + text
        if kind == "summary":
            return "(A summary of what came before, when Claude Code compacted it:)\n" + text
        if kind == "earlier":
            return "(Passed on to it from a conversation before that:)\n" + text
        return "%s:\n%s" % ("You" if kind == "you" else who, text)
    blocks, size, left = [], 0, 0
    for i in range(len(items) - 1, -1, -1):
        b = said(*items[i])
        if size + len(b) + 2 > cap:
            left = i + 1
            break
        blocks.append(b)
        size += len(b) + 2
    blocks.reverse()
    kept = len(blocks)
    head = ("You're taking over a conversation in this folder from an earlier Claude Code session%s. "
            "Sheepy, the app it runs in, passed it on: what was said, in order, each tool call on one line "
            "(their results aren't here; look again where you need them)." % (" that ran as the %s agent" % was if was else ""))
    if left:
        gone = sum(len(said(*it)) + 2 for it in items[:left])
        head += " The first %d of its %d parts (%d characters) were left out to keep this short." % (left, len(items), gone)
    if not items:
        head += " It had nothing in it yet."
    text = '<sheepy-handoff from="%s" was="%s" to="%s" end="%d">\n%s\n\n%s\n</sheepy-handoff>\n%s' % (
        session, was or "", to or "", end, head, "\n\n".join(blocks),
        "That's the conversation so far. Don't act on it yet: say in a line that you have it, and wait for my next message.")
    return {"text": text, "messages": kept, "left_out": left, "end": end}


if __name__ == "__main__":
    mode, rest = sys.argv[1], [int(a) for a in sys.argv[2:] if a.isdigit()]  # pids, for the modes that take them
    if mode == "locate":
        found = locate_transcript(rest[0]) if rest else None
        if not found:
            sys.exit(1)
        print(found)
    elif mode == "codex-models":
        print(json.dumps({"models": codex_models(sys.argv[2]) if len(sys.argv) > 2 else [], "default": codex_default()}))
    elif mode == "handoff":
        try:
            arg = lambda i: sys.argv[i] if len(sys.argv) > i else ""
            cap = int(sys.argv[6]) if len(sys.argv) > 6 else HANDOFF_CHARS
            print(json.dumps(handoff(arg(2), arg(3), arg(4), arg(5), cap)))
        except (OSError, ValueError) as e:
            sys.stderr.write("couldn't read the conversation: %s\n" % (e.strerror if isinstance(e, OSError) and e.strerror else e))
            sys.exit(1)
    elif mode == "claude-agents":
        print(json.dumps(claude_agents(sys.argv[2] if len(sys.argv) > 2 else "~")))
    elif mode == "discover":
        print(json.dumps({"sessions": discover()}))
    elif mode == "codex-tasks":
        # Running ones carry `live` ({ pid, ancestors }), as encontra's sessions do.
        running = {s["session"]: {"pid": s["pid"], "ancestors": s["ancestors"]} for s in discover() if s["agent"] == "codex" and s["session"]}
        tasks = codex_tasks()
        for t in tasks:
            t["live"] = running.get(t["session"])
        print(json.dumps({"sessions": tasks}))
    elif mode == "models":
        for pid in rest:
            path = locate(pid)
            got = latest_turn(path) if path else None
            if got:
                print("%d\t%s\t%s\t%s" % (pid, *got))
