# Claude Code's sessions (part of the discovery script: agents.py). It
# writes ~/.claude/sessions/<pid>.json for each it runs. One that leaves none
# is found by the id it was resumed with, when its transcript can be told to
# be its own (resumed_claude).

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
# How Claude Code is asked for its models: its stream-json control protocol's
# `initialize`, whose answer lists them as its /model menu does (its Agent
# SDK's supportedModels), the ones its settings add too. Without MCP servers
# or hooks it answers in a second or two, keeps no session, and ends with its
# input.
CLAUDE_ASK_MODELS = ("-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                     "--no-session-persistence", "--strict-mcp-config", "--settings", '{"disableAllHooks": true}')
CLAUDE_INITIALIZE = {"type": "control_request", "request_id": "sheepy-models", "request": {"subtype": "initialize", "hooks": None}}


def claude_log(session):
    if not isinstance(session, str) or not re.fullmatch(r"[0-9A-Za-z-]+", session):
        return None
    logs = glob.glob(os.path.expanduser("~/.claude/projects/*/%s.jsonl" % session))
    return newest(logs)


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


def claude_models(program):
    """Claude Code's own list of models (CLAUDE_ASK_MODELS): each one's id
    for --model and /model, its name, the efforts it takes ([] for one without
    an effort setting), and the model an alias stands for now. [] when it
    can't be asked."""
    said = run(program, *CLAUDE_ASK_MODELS, given=json.dumps(CLAUDE_INITIALIZE) + "\n", limit=30) if program else ""
    for line in said.splitlines():
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict) and d.get("type") == "control_response":
            answer = (d.get("response") or {}).get("response") or {}
            return [{"slug": m["value"], "name": m.get("displayName") or m["value"],
                     "efforts": (m.get("supportedEffortLevels") or []) if m.get("supportsEffort") else [],
                     "effort": None, "resolved": m.get("resolvedModel") or None}
                    for m in answer.get("models") or [] if isinstance(m, dict) and m.get("value")]
    return []


class ClaudeFinder(Finder):
    def runs(self, words):
        return is_claude(words)

    def running(self):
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
            app = "VS Code" if str(d.get("entrypoint", "")).endswith("vscode") else None
            log = claude_log(sid) if sid else None
            found.append(session("claude", pid, d.get("cwd"), sid, log, d.get("name"), d.get("status"), app))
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
                found.append(session("claude", pid, cwd_of(pid), *resumed))
        return found

    def log_of(self, pid, pids):
        """A resumed Claude's transcript (resumed_claude). One with a record is
        its record's session, whose transcript logs.rs reads first: none here,
        even before that exists."""
        if recorded_pids() & set(pids):
            return None
        resumed = resumed_claude(pid, command_line(pid))
        return resumed[1] if resumed else None

    def models(self, program):
        """Claude Code's list. What a session gets without --model is what its
        "default" entry stands for now."""
        models = claude_models(program)
        return {"models": models, "default": next((m["resolved"] for m in models if m["slug"] == "default"), None)}
