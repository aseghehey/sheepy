# Sheepy's agent helper: runs a coding agent through its own structured
# protocol, in a herdr-core terminal, so the agent outlives Sheepy's window. Sheepy talks to it through files in its
# folder, written and read over herdr-core like any other:
#
#   <dir>/inbox/<n>.json   Sheepy's commands, taken in name order, then removed:
#                          send, answer, interrupt, model, effort, mode, stop,
#                          steer (Codex: the queued messages into the turn that runs);
#                          and begin, for a held start (see hold)
#   <dir>/events.jsonl     what happens, one JSON object a line: ready (it takes
#                          messages), session (its id and log, once known),
#                          status, ask, asked, commands, queue, notice, error, exit;
#                          doing (what it's doing now: see Doing)
#   <dir>/state            the latest of it, for the sidebar: agent, state,
#                          session, log, model, effort, agent_name (Claude
#                          Code's agent it runs as, --agent), title, turns
#                          (finished, for unread), pid, updated, started
#                          (when its process began), boot (its machine's
#                          boot, so a helper of an earlier boot is known
#                          gone); and for notifications:
#                          state_at (when state last changed), asks (the
#                          questions it's waiting on: id, text), background
#                          (work still running: kind agent|command, since),
#                          queued (messages waiting for the next turn),
#                          input_at (when the person last sent or answered),
#                          stopped (the person interrupted this work), reply
#                          (the first line of its last answer), failed (a
#                          turn that failed: at, text); and for Move to chat:
#                          held (it waits to be told to begin), signin (yes,
#                          or unknown: its agent's sign-in, once checked)
#
# The conversation itself is the agent's own log (Claude Code's
# ~/.claude/projects/…/<id>.jsonl, Codex's rollout): Sheepy reads it as
# before, and `claude --resume <id>` / `codex resume <id>` open it in a
# terminal once this has stopped.
#
#   python3 sheepy_agent.py <dir> <agent> <cwd> <program> [--resume <id> [--fork 1 [--fork-at <point>]]]
#                           [--model <m>] [--effort <e>] [--agent <a>] [--name <n>] [--trust 1] [--hold 1]
#
# --agent: Claude Code's agent the session runs as (`claude --agent <a>`).
# A conversation resumed (or forked) without one runs as the agent its log
# says it ran as, so it keeps it however it's started again.
#
# Sheepy starts it in a terminal kept by herdr-core (`--keep`), as
# `python3 -I -c <helper_boot.py> <n> <this source, in n parts> <dir> …`:
# the source comes as arguments, so it keeps a copy of itself,
# <dir>/helper.py. It tells
# herdr-core, on the terminal:
#
#   OSC 7577   how to start it again when herdr-core loses it (its holder
#              died, the computer restarted): `python3 -I <dir>/helper.py`
#              on the conversation it has now, with its model, effort and agent,
#              signed with the terminal's OSC7577_TOKEN; again whenever
#              those change, and every RESUME_EVERY seconds;
#   OSC 7501   its state as herdr-core's status: idle, working, blocked
#              (with permission or question), so herdr-core and Sheepy read
#              the agent's real state from herdr-core.
#
# Python 3.7 and the standard library only, like agents.py.
#
# This file is what every agent shares: the helper's state and commands
# (Helper), and the order of things for running an agent (Runner). Each
# agent's own part is agents/<agent>/run.py, and agents/run.py starts it all.
# Sheepy joins them into one program (agentd.rs HELPER), so they share these
# imports and names.
import abc, base64, collections, glob, hashlib, itertools, json, math, os, pwd, re, select, signal, stat, subprocess, sys, tempfile, threading, time

POLL = 0.15
# How many taken command names it remembers: a command sent again comes
# within seconds, well inside the last thousand.
TAKEN = 1000
# This helper's version, in its state: Sheepy restarts an idle session's
# helper on its own when it's older (src/lib/helper.js HELPER_VERSION).
# 14: it says which efforts its model takes (`efforts`), and an effort for a
# model without one is no error. 13: it records its machine's boot and its own
# start, and writes its state whole, through a full disk. 12: a Codex chat's
# state says the model its turns run on, and a resumed thread keeps its name
# as the person's. 11: each agent's part of the helper is its own (Kiro is
# one of them). 10: it says what the agent is doing.
VERSION = 14
# When this helper started: how long its agent took to take messages is
# kept in its state (ready_ms), for Sheepy's timings.
STARTED = time.time()
# When this process began, in its state (`started`, ms) as it was: STARTED
# starts over when a held start begins.
BORN_MS = int(STARTED * 1000)


def boot_id():
    """Which boot of its machine this helper runs in: Linux's boot id, a
    Mac's boot session; None where neither can be read. In its state
    (`boot`), so Sheepy knows a helper of an earlier boot is gone, whatever
    process has its pid now (agentd.rs `helper_runs`)."""
    try:
        with open("/proc/sys/kernel/random/boot_id") as f:
            return f.read().strip() or None
    except OSError:
        pass
    try:
        said = subprocess.run(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, universal_newlines=True, timeout=5)
        return said.stdout.strip() or None
    except (OSError, subprocess.SubprocessError):
        return None


# Read once: a process runs in one boot.
BOOT = boot_id()


def since_start():
    return int((time.time() - STARTED) * 1000)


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


# ------------------------------------------------------------- herdr-core

# The terminal: what a person attached to it sees, and the reports for
# herdr-core, each written whole whichever thread writes it.
TERMINAL = threading.Lock()


def to_terminal(text):
    """`text` on the terminal; nothing once the terminal has gone (herdr-core
    lost it: this helper ends with it)."""
    with TERMINAL:
        try:
            sys.stdout.write(text)
            sys.stdout.flush()
        except (OSError, ValueError):
            pass


# OSC 7577 (herdr-core's resume/protocol.rs): a frame holds at most this
# many bytes and a command this many arguments, none with a control
# character; herdr-core refuses any other report, and a refused report
# also takes back the one before it. It takes a report only within a
# minute of its time: one sent while herdr-core was down is sent again,
# every RESUME_EVERY seconds.
RESUME_FRAME_MAX = 8192
RESUME_ARGS_MAX = 64
RESUME_EVERY = 30


def resume_argv(script, folder, agent, program, start, state):
    """What starts this helper again where it was (OSC 7577): its copy
    (`script`), with the options it started with (`start`), on the
    conversation it has now (`state`'s, no longer a fork once it has its
    own) with its model and effort now, and the agent it runs as. Until it has a conversation (a new
    session or a fork, before its first message): as it started. A held
    start's --hold stays until it's told to begin (Helper.begin), so one
    started again while held waits again, and never resumes its
    conversation beside the copy Move to chat hasn't ended yet."""
    opts = dict(start)
    if state.get("session"):
        opts.update({"--resume": state["session"], "--fork": None, "--fork-at": None})
    for field in ("model", "effort"):
        if state.get(field):
            opts["--" + field] = state[field]
    if plausible_agent(state.get("agent_name")):
        opts["--agent"] = state["agent_name"]
    argv = ["python3", "-I", script, folder, agent, ".", program]
    for flag in ("--resume", "--fork", "--fork-at", "--model", "--effort", "--agent", "--name", "--trust", "--hold"):
        if opts.get(flag):
            argv += [flag, opts[flag]]
    return argv


def b64(text):
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


def resume_report(pid, at, argv, cwd, token):
    """OSC 7577's report that `argv`, in `cwd`, starts process `pid`'s
    program again (`at`: now, in seconds), signed with the terminal's
    `token`; None for one herdr-core would refuse."""
    words = list(argv) + [cwd or ""]
    if not argv or len(argv) > RESUME_ARGS_MAX or any(ord(c) < 32 or 127 <= ord(c) < 160 for w in words for c in w):
        return None
    try:
        body = "pid=%d:time=%d:argv=%s" % (pid, at, ",".join(b64(a) for a in argv))
        if cwd:
            body += ":cwd=" + b64(cwd)
        mac = hashlib.sha256((body + ":" + token).encode("utf-8")).hexdigest()
    except UnicodeError:  # a name that isn't text: herdr-core takes only UTF-8
        return None
    frame = "\x1b]7577;%s:mac=%s\x1b\\" % (body, mac)
    return frame if len(frame) <= RESUME_FRAME_MAX else None


# The helper's state as herdr-core's status (OSC 7501); a helper whose agent
# has ended says nothing more (its terminal ends with it), and a held one
# nothing yet: its agent hasn't started (hold), so it isn't working.
STATUS = {"starting": "working", "working": "working", "waiting": "blocked", "idle": "idle"}
# The tools whose asks are the agent's questions (herdr-core's kind
# `question`); any other ask is for leave to do something (`permission`).
QUESTIONS = ("AskUserQuestion", "Question")


def ask_kind(tool):
    return "question" if tool in QUESTIONS else "permission"


def status_report(state, asks, app):
    """OSC 7501's report of `state` (blocked on the oldest of `asks`), from
    `app`; None for a state herdr-core has no word for."""
    word = STATUS.get(state)
    if not word:
        return None
    fields = ["state=" + word]
    if word == "blocked":
        fields.append("kind=" + ((asks[0] if asks else {}).get("kind") or "permission"))
    fields.append("app=" + app)
    return "\x1b]7501;%s\x1b\\" % ":".join(fields)


def keep_copy(folder, source):
    """This helper's `source` in its folder (helper.py, the person's alone):
    what herdr-core starts it again from (the source itself, as Sheepy
    starts it, makes too long a command for OSC 7577). Its path, else None."""
    path = os.path.join(folder, "helper.py")
    tmp = path + ".tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(source)
        os.replace(tmp, path)
    except OSError:
        return None
    return path


class Helper:
    def __init__(self, folder, agent):
        self.dir = folder
        self.agent = agent
        # Reentrant: a change of state writes its status event while it holds it.
        self.lock = threading.RLock()
        self.state = {"agent": agent, "state": "starting", "session": None, "log": None, "model": None,
                      "effort": None, "agent_name": None, "title": None, "turns": 0, "pid": os.getpid(), "updated": 0, "version": VERSION,
                      "state_at": None, "asks": [], "background": [], "queued": 0, "input_at": None, "stopped": False,
                      "reply": None, "failed": None, "named": False, "held": False, "trust": False,
                      "boot": BOOT, "started": BORN_MS}
        # Why its state couldn't be written last (a full disk), till it can
        # be; and how many events couldn't, in a row.
        self.unsaved = None
        self.unsent = 0
        # Started again in its own folder (herdr-core lost it): its turns go on
        # counting from the last one's, so a turn after this one is unread.
        try:
            with open(os.path.join(folder, "state")) as f:
                turns = json.load(f).get("turns")
            if isinstance(turns, int) and turns > 0:
                self.state["turns"] = turns
        except (OSError, ValueError, AttributeError):
            pass
        # The person's alone: what's in it (their messages, the agent's
        # questions and answers) is no one else's to read on a shared
        # machine. The folder itself, so the agent's own files keep the
        # umask they had.
        os.makedirs(os.path.join(folder, "inbox"), mode=0o700, exist_ok=True)
        try:
            os.chmod(folder, 0o700)
        except OSError:
            pass
        open(os.path.join(folder, "events.jsonl"), "a").close()
        # How herdr-core starts it again (resumable), and its status told last.
        self.resume = None
        self.told = None
        # In a terminal of herdr-core's: its status goes there too (OSC 7501).
        self.in_herdr = bool(os.environ.get("HC_TERMINAL_ID"))
        # The names of the commands taken, the last TAKEN, oldest first:
        # kept in its folder, so a helper herdr-core started again (OSC 7577)
        # passes over a command the one before it took.
        self.taken = self.taken_before()

    def taken_before(self):
        """The names of the commands the helpers in this folder took, as
        `remember_taken` kept them, oldest first."""
        try:
            with open(os.path.join(self.dir, "taken")) as f:
                names = [line.strip() for line in f if line.strip()]
        except (OSError, ValueError):
            names = []
        return dict.fromkeys(names[-TAKEN:])

    def remember_taken(self):
        """Keeps the names taken (`taken_before`), written whole."""
        path = os.path.join(self.dir, "taken")
        tmp = path + ".tmp"
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write("".join(name + "\n" for name in self.taken))
            os.replace(tmp, path)
        except OSError as e:
            self.emit("error", text="couldn't keep the commands taken: %s" % e)

    def resumable(self, script, program, cwd, start):
        """From now on, tells herdr-core how to start this helper again in
        `cwd` (OSC 7577) when its terminal can be (herdr-core gave it a
        token): now, whenever its conversation, model or effort change, and
        every RESUME_EVERY seconds. The token is the helper's: its agent, and
        what that runs, don't get it."""
        token = os.environ.pop("OSC7577_TOKEN", None)
        if not token or not script:
            return
        try:
            where = os.path.abspath(cwd)
        except OSError:  # its folder is gone: herdr-core starts a shell then
            where = None
        with self.lock:
            self.resume = (os.path.abspath(script), program, where, dict(start), token)
            self.report()

        def again():
            while True:
                time.sleep(RESUME_EVERY)
                with self.lock:
                    self.report()
        threading.Thread(target=again, daemon=True).start()

    def report(self):
        """How to start it again, to herdr-core (OSC 7577). Under lock."""
        if not self.resume:
            return
        script, program, cwd, start, token = self.resume
        argv = resume_argv(script, os.path.abspath(self.dir), self.agent, program, start, self.state)
        frame = resume_report(os.getpid(), int(time.time()), argv, cwd, token)
        if frame:
            to_terminal(frame)

    def begin(self):
        """A held start told to begin, just before its agent starts. From
        now on, herdr-core starts it again resuming at once, not held: its
        OSC 7577 report drops --hold, and is sent now. How long its agent
        takes to take messages (ready_ms) counts from now: the wait before
        was Sheepy's, not the agent's."""
        global STARTED
        STARTED = time.time()
        with self.lock:
            if self.resume:
                script, program, cwd, start, token = self.resume
                self.resume = (script, program, cwd, {k: v for k, v in start.items() if k != "--hold"}, token)
            self.set(held=False)
            self.report()

    def tell_status(self):
        """Its state as herdr-core's status (OSC 7501), when that changed. Under lock."""
        if not self.in_herdr:
            return
        frame = status_report(self.state.get("state"), self.state.get("asks") or [], self.agent)
        if frame and frame != self.told:
            self.told = frame
            to_terminal(frame)

    def emit(self, event_type, **fields):
        # Not "kind": an event's fields may have one (Codex's asks do).
        event = dict(fields, t=event_type, at=int(time.time() * 1000))
        with self.lock:
            try:
                with open(os.path.join(self.dir, "events.jsonl"), "a") as f:
                    # After a write that failed, which may have left half a
                    # line, this one starts on a line of its own: that half
                    # can't be read, this one can (readers pass over a line
                    # that isn't an event, and an empty one).
                    f.write(("\n" if self.unsent else "") + json.dumps(event) + "\n")
            except OSError as e:
                # A full disk: the event is lost, the helper and its agent
                # go on (its state says what's so once it can be written).
                # Said once while they can't be written.
                if not self.unsent:
                    say("couldn't write its events: %s" % e)
                self.unsent += 1
                return
            self.unsent = 0

    def set(self, **fields):
        # Its status events in the order its state changed, whichever thread changed it.
        with self.lock:
            changed = "state" in fields and fields["state"] != self.state.get("state")
            moved = any(k in fields and fields[k] != self.state.get(k) for k in ("session", "model", "effort", "agent_name"))
            self.state.update(fields)
            self.state["updated"] = int(time.time() * 1000)
            if changed:
                self.state["state_at"] = self.state["updated"]
            self.save()
            if changed:
                self.emit("status", state=fields["state"])
            self.tell_status()
            if moved:
                self.report()

    def save(self):
        """Its state in its folder, whole or not at all: written to a file
        beside it, on disk (fsync: a machine that stops a moment later
        keeps this state, not an empty file), then put in its place. One
        that can't be written (a full disk) leaves the last one there and
        is said once on its terminal; the helper and its agent go on, and
        the next change writes it all. Under lock."""
        tmp = os.path.join(self.dir, "state.tmp")
        try:
            with open(tmp, "w") as f:
                json.dump(self.state, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, os.path.join(self.dir, "state"))
        except OSError as e:
            if self.unsaved is None:
                say("couldn't write its state: %s" % e)
            self.unsaved = str(e)
            try:
                os.unlink(tmp)
            except OSError:
                pass
            return
        self.unsaved = None

    def exited(self, **fields):
        """Its agent is gone: nothing waits on the person and nothing runs any more."""
        self.set(state="exited", asks=[], background=[], queued=0, **fields)

    def commands(self, alive=None):
        """Sheepy's commands, oldest first, each read once; done when
        `alive()` says the agent is gone (it quit, or wouldn't start), or a
        held start's wait is over. A name already taken is passed over:
        Sheepy sends a command again under its name when it can't tell
        whether it got here (a core restarting, agentd.rs `command`)."""
        inbox = os.path.join(self.dir, "inbox")
        while True:
            if alive is not None and not alive():
                return
            for name in sorted(os.listdir(inbox)):
                if not name.endswith(".json"):
                    continue
                path = os.path.join(inbox, name)
                again = name in self.taken
                cmd = None
                if not again:
                    try:
                        with open(path) as f:
                            cmd = json.load(f)
                    except Exception as e:
                        self.emit("error", text="unreadable command %s: %s" % (name, e))
                try:
                    os.remove(path)
                except OSError:
                    pass
                if again:
                    continue
                self.taken[name] = None
                while len(self.taken) > TAKEN:
                    del self.taken[next(iter(self.taken))]
                # Before it's acted on: a helper started again after this
                # one acted passes over it when Sheepy sends it again.
                self.remember_taken()
                if cmd:
                    yield cmd
            time.sleep(POLL)


def first_line(text):
    """An answer's first line that says something (not a heading's marks), cut short."""
    for line in str(text or "").splitlines():
        line = line.strip().lstrip("#>*-` ").strip()
        if line:
            return clip(line)
    return None


def clip(text, n=200):
    text = " ".join(str(text or "").split())
    return text if len(text) <= n else text[:n - 1].rstrip() + "…"


def ask_text(tool, inp, reason=None):
    """What a question is about, in a line: for a notification. The
    agent's own words when it asked something, else what it wants to do."""
    inp = inp if isinstance(inp, dict) else {}
    qs = inp.get("questions")
    if isinstance(qs, list) and qs and isinstance(qs[0], dict) and qs[0].get("question"):
        return clip(qs[0]["question"])
    if tool == "ExitPlanMode":
        return "A plan is ready for review"
    if inp.get("message"):  # an MCP server's question
        return clip(inp["message"])
    what = inp.get("command") or inp.get("file_path") or inp.get("path") or inp.get("url")
    if isinstance(what, list):
        what = " ".join(str(w) for w in what)
    if tool == "Edit" and inp.get("files"):
        what = ", ".join(os.path.basename(f) for f in inp["files"][:3])
    if what:
        return clip("Wants to run %s" % what if tool == "Bash" else "%s: %s" % (tool, what))
    return clip(reason or "Wants to use %s" % (tool or "a tool"))


# ------------------------------------------------------------ what it's doing

# How often, at most, the helper says it still hears from its agent when
# nothing it does has changed (a `doing` event with only `heard` new). Half of
# Claude Code's heartbeat (a tool_progress line every 30 s while a tool runs,
# measured with Claude Code 2.1.358), so the chat's "no word for…" is never
# more than this behind; at most four events a minute.
BEAT_SECS = 15
# How many background tasks it lists, the running and the latest finished:
# the terminal lists a handful; a long session's finished ones would
# otherwise pile up.
TASKS_KEPT = 20


def beat_secs():
    """BEAT_SECS, or less when one of Sheepy's tests asks (SHEEPY_BEAT_SECS
    beside SHEEPY_TEST_PROCESS, as `patience`): a test of the beat needn't
    wait a quarter of a minute for each."""
    if os.environ.get("SHEEPY_TEST_PROCESS"):
        try:
            asked = float(os.environ.get("SHEEPY_BEAT_SECS") or BEAT_SECS)
            if math.isfinite(asked) and asked > 0:
                return asked
        except ValueError:
            pass
    return BEAT_SECS


def what_of(tool, inp):
    """What a tool call is about, in its own words: a command's description
    (else its first line), a sub-agent's description, the file it reads or
    changes, what it searches for, the address it fetches. None for none."""
    inp = inp if isinstance(inp, dict) else {}
    for key in ("description", "file_path", "notebook_path", "pattern", "query", "url", "path", "skill", "command", "prompt"):
        v = inp.get(key)
        if isinstance(v, list):
            v = " ".join(str(x) for x in v)
        if isinstance(v, str) and v.strip():
            return clip(v.strip().splitlines()[0], 120)
    return None


class Doing:
    """What the agent is doing, for the chat: the steps of its turn that run
    now (tool calls: what each is about, since when), its background tasks
    (commands and sub-agents: running, done, failed or stopped), how full its
    context is, and when it last said anything (`heard`). Said whole, as a
    `doing` event, whenever any of it changes, and every BEAT_SECS while the
    agent says anything else. Used from the reader's thread and the
    commands' (Codex's steer), so under its own lock; never while holding
    the helper's other locks."""

    def __init__(self, h):
        self.h = h
        self.lock = threading.Lock()
        self.steps = {}   # id -> {"id", "tool", "what", "since", "now"}: in the order they started
        self.tasks = {}   # id -> {"id", "kind", "what", "state", "since", "ended", "now"}
        self.context = None
        self.heard = None
        self.told = 0
        self.last = None
        self.beat = beat_secs()

    def snapshot(self):
        return {"steps": [dict(x) for x in self.steps.values()], "tasks": [dict(x) for x in self.tasks.values()],
                "context": dict(self.context) if self.context else None}

    def tell(self):
        """The doing event, if anything changed or a beat is due. Under self.lock."""
        now = now_ms()
        snap = self.snapshot()
        if snap == self.last and now - self.told < self.beat * 1000:
            return
        self.last, self.told = snap, now
        self.h.emit("doing", heard=self.heard, **snap)

    def heard_now(self):
        """The agent said something."""
        with self.lock:
            self.heard = now_ms()
            self.tell()

    def step(self, sid, tool, what):
        with self.lock:
            if sid and sid not in self.steps:
                self.steps[sid] = {"id": sid, "tool": tool, "what": what, "since": now_ms(), "now": None}
                self.tell()

    def step_now(self, sid, now):
        """What a step's own work is doing (a sub-agent's latest step)."""
        with self.lock:
            if sid in self.steps and self.steps[sid].get("now") != now:
                self.steps[sid]["now"] = now
                self.tell()

    def done(self, sid):
        with self.lock:
            if self.steps.pop(sid, None) is not None:
                self.tell()

    def turn_over(self):
        """The turn ended: none of its steps runs any more."""
        with self.lock:
            if self.steps:
                self.steps.clear()
                self.tell()

    def task(self, tid, kind, what, since=None):
        with self.lock:
            t = self.tasks.get(tid)
            if t is None:
                self.tasks[tid] = {"id": tid, "kind": kind, "what": what, "state": "running", "since": since or now_ms(),
                                   "ended": None, "now": None}
                self.prune()
                self.tell()
            elif what and not t.get("what"):
                t["what"] = what
                self.tell()

    def task_now(self, tid, now):
        with self.lock:
            t = self.tasks.get(tid)
            if t is not None and t["state"] == "running" and t.get("now") != now:
                t["now"] = now
                self.tell()

    def task_end(self, tid, state, ended=None):
        """A task is over: done, failed or stopped. A task never listed
        running (a foreground one's end) isn't one of these."""
        with self.lock:
            t = self.tasks.get(tid)
            if t is not None and t["state"] == "running":
                t.update(state=state, ended=ended or now_ms(), now=None)
                self.tell()

    def running(self, listed):
        """The tasks the agent says still run (`listed`: id -> (kind, what,
        since)): one not known yet is added, and a running one it no longer
        lists has ended, done."""
        with self.lock:
            changed = False
            for tid, (kind, what, since) in listed.items():
                if tid not in self.tasks:
                    self.tasks[tid] = {"id": tid, "kind": kind, "what": what, "state": "running", "since": since or now_ms(),
                                       "ended": None, "now": None}
                    changed = True
            for tid, t in self.tasks.items():
                if t["state"] == "running" and tid not in listed:
                    t.update(state="done", ended=now_ms(), now=None)
                    changed = True
            if changed:
                self.prune()
                self.tell()

    def forget_finished(self):
        """The person went on: the tasks that have ended go from the list."""
        with self.lock:
            kept = {tid: t for tid, t in self.tasks.items() if t["state"] == "running"}
            if len(kept) != len(self.tasks):
                self.tasks = kept
                self.tell()

    def prune(self):
        """At most TASKS_KEPT: the oldest finished go first. Under self.lock."""
        while len(self.tasks) > TASKS_KEPT:
            gone = next((tid for tid, t in self.tasks.items() if t["state"] != "running"), None)
            if gone is None:
                break
            del self.tasks[gone]

    def set_context(self, **fields):
        """How full its context is: `used` tokens, of `max`, compacting at
        `threshold` (None: it doesn't compact on its own), as the agent says."""
        with self.lock:
            ctx = dict(self.context or {})
            ctx.update({k: v for k, v in fields.items()})
            if ctx != self.context:
                self.context = ctx
                self.tell()


def say(text):
    """What a person attached to this terminal sees."""
    to_terminal(text + "\n")


# A name passed on to `claude --agent` (lib.rs valid_agent_name, agents.py
# AGENT_NAME): a plugin's own and its folders, then a name, each letters,
# digits, ".", "_" or "-", starting with a letter or digit.
AGENT_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}\Z")


def plausible_agent(name):
    return isinstance(name, str) and bool(AGENT_NAME.match(name))


# How often, and how many times, the MCP servers are asked for again on their
# own while any is still starting.
MCP_RECHECK_SECS = 3
MCP_RECHECKS = 5


def later(secs, fn):
    """`fn` in `secs` seconds, on its own thread, never keeping the helper from ending."""
    t = threading.Timer(secs, fn)
    t.daemon = True
    t.start()


# An MCP server's state, the same words for every agent.
MCP_STATES = {"connected": "connected", "pending": "starting", "starting": "starting", "connecting": "starting",
              "notStarted": "starting", "failed": "failed", "cancelled": "failed", "needs-auth": "needs-auth",
              "authenticationRequired": "needs-auth", "disabled": "disabled"}


class Beside:
    """Programs the helper runs beside its agent (a session's title): ended
    with it, so none runs on after the helper has exited."""

    def __init__(self):
        self.lock = threading.Lock()
        self.running = []
        self.over = False

    def start(self, argv, **how):
        """`argv` started as subprocess.Popen(argv, **how); None once the helper is ending."""
        with self.lock:
            if self.over:
                return None
            p = subprocess.Popen(argv, **how)
            self.running.append(p)
            return p

    def keep(self, save):
        """save() unless the helper is ending: what a program beside the agent
        gave is kept only while the helper runs, never after it says "exited"."""
        with self.lock:
            if not self.over:
                save()

    def end(self):
        """Ends every one still running, and waits for each: none starts after,
        and nothing is kept after (keep)."""
        with self.lock:
            self.over = True
            running = list(self.running)
        for p in running:
            if p.poll() is None:
                p.kill()
            p.wait()


def short(text, n=48):
    """A first message cut to a title's length, at a word."""
    text = " ".join(str(text).split())
    if len(text) <= n:
        return text
    cut = text[:n].rsplit(" ", 1)[0]
    return (cut or text[:n]) + "…"


IMAGE_EXTS = {"png", "jpeg", "jpg", "gif", "webp"}


def save_images(folder, images):
    """Pasted images, as files in this session's folder: Codex takes a path."""
    paths = []
    for i in images or []:
        ext = i.get("ext") if i.get("ext") in IMAGE_EXTS else "png"
        os.makedirs(os.path.join(folder, "images"), exist_ok=True)
        path = os.path.join(folder, "images", "%d-%d.%s" % (time.time() * 1000, len(paths), ext))
        with open(path, "wb") as f:
            f.write(base64.b64decode(i.get("data") or ""))
        paths.append(path)
    return paths


def to_agent(h, p, lock, obj):
    """A line to the agent. When it has quit (its input is gone), nothing
    more: the helper notices it ended and says why, in its own words when
    it said any. One that's still running but won't take input is an error,
    as before."""
    try:
        with lock:
            p.stdin.write(json.dumps(obj) + "\n")
            p.stdin.flush()
    except (BrokenPipeError, ValueError):  # ValueError: its input closed here
        try:
            p.wait(timeout=patience(2))
        except Exception:
            pass
        if p.poll() is None:
            raise
        if h.state.get("state") != "starting":
            h.emit("error", text="%s quit" % RUNNERS[h.agent].NAME)


def ended(h, p, why):
    """Why it ended, when it never got going: Sheepy says so, and starts the
    session in a terminal at once rather than waiting."""
    if h.state.get("state") != "starting":
        return {}
    code = p.poll()
    return {"error": why or ("it quit as it started (exit code %s)" % code if code is not None else "it didn't start")}


def stop(p):
    try:
        p.stdin.close()
    except Exception:
        pass
    try:
        p.wait(timeout=5)
    except Exception:
        p.terminate()
        try:
            p.wait(timeout=5)
        except Exception:
            p.kill()

# --------------------------------------------------------------- the agents

# What starts a session: its folder, its agent's program, the conversation to
# go on with, if any (`fork`: as a new one, from `fork_at` when given), and
# the model, effort and name asked for. `trust`: the person had told it to run
# any tool without asking, where that's not kept with the conversation.
Plan = collections.namedtuple("Plan", "cwd program resume model effort name fork fork_at trust agent_name")
Plan.__new__.__defaults__ = (None, None, None, None, False, None, False, None)

# A question the agent asked the person: `about`, what its runner needs to
# answer it, and `shown`, how the state lists it (None: the agent goes on
# without an answer, so it isn't waiting on it).
Ask = collections.namedtuple("Ask", "about shown")


def now_ms():
    return int(time.time() * 1000)


class Runner(abc.ABC):
    """Runs one agent for a session. The order of things is the same for
    every agent and is here (`run`): start its program, connect to it, act on
    each of Sheepy's commands, read all it says, end it and say why. What
    differs is in the steps, which each agent's own class fills in
    (agents/<agent>/run.py; docs/agents.md says how to add one):

      argv, env        how its program starts
      connect          the first thing said to it
      heard            a message from it
      do_<command>     Sheepy's commands it takes: send, interrupt, model...
      reply            the person's answer to one of its questions
      after_ask        its state once its questions have changed
      closing          the last thing before it's ended
      ending           why it ended, when it never got going
      signed_in        whether the person is signed in to it there
      ask_mcp          its MCP servers, for /mcp

    The steps without a body here are abstract: a class that leaves one out
    can't be made, so a new agent's helper fails at once, by name, never at
    the first command that needs the step (agent-runners.test.js).
    """

    # Its name as the person knows it, and what signs them in to it.
    NAME = None
    SIGN_IN = None
    # Whether it runs as one of its agents by name (--agent: Claude Code's).
    TAKES_AGENTS = False

    def __init__(self, h, plan):
        self.h = h
        self.plan = plan
        self.process = None
        self.out_lock = threading.Lock()
        # Numbers its requests. (next() on a count is one step: threads share it.)
        self.ids = itertools.count(1)
        # The questions it's waiting on, by id, oldest first (Ask). The reader
        # adds and withdraws them and the person's answers take them, on two
        # threads: each use is under asks_lock, and so is writing them into
        # the state, so the state never has an older list. Never held while
        # writing to the agent (it may be waiting for its own output to be read).
        self.asks = {}
        self.asks_lock = threading.Lock()
        self.said_last = None  # its latest words in this conversation (not a sub-agent's)
        self.stderr_last = None  # its latest line on stderr: why, when it quits as it starts
        self.refused = None  # why it won't start or resume the conversation: this helper is done
        self.mcp_rechecks = 0
        self.beside = Beside()
        # What it's doing, for the chat (Doing): an agent that says it sets
        # one up; each line it says is then heard (its `heard`).
        self.doing = None

    # ---- the steps

    @abc.abstractmethod
    def argv(self):
        """Its program and arguments."""

    def env(self):
        """Its environment; None for the helper's own."""
        return None

    @abc.abstractmethod
    def connect(self):
        """The first thing said to it."""

    @abc.abstractmethod
    def heard(self, message):
        """A message from it."""

    @abc.abstractmethod
    def reply(self, rid, ask, cmd):
        """Tells the agent the person's answer (`cmd`) to its question `rid`."""

    @abc.abstractmethod
    def after_ask(self):
        """The state's fields once its questions have changed. Under asks_lock."""

    @abc.abstractmethod
    def ask_mcp(self):
        """Asks for its MCP servers, for show_mcp."""

    def closing(self):
        pass

    @classmethod
    @abc.abstractmethod
    def signed_in(cls, program, cwd):
        """Whether the person is signed in to it there: "yes", "no", or
        "unknown" when it can't be told (an answer Sheepy doesn't know, or
        none in time)."""

    # ---- the order of things

    def run(self):
        h, plan = self.h, self.plan
        argv = self.argv()
        p = self.process = subprocess.Popen(argv, cwd=plan.cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                            stderr=subprocess.PIPE, universal_newlines=True, bufsize=1, env=self.env())
        reading = threading.Thread(target=self.read, daemon=True)
        hearing = threading.Thread(target=self.read_errors, daemon=True)
        # The agent and what runs beside it end with the helper, however it ends.
        try:
            h.set(state="starting", session=None if plan.fork else plan.resume, fork=plan.resume if plan.fork else None,
                  fork_at=plan.fork_at if plan.fork else None, model=plan.model, effort=plan.effort, trust=plan.trust,
                  agent_name=plan.agent_name)
            # An agent already gone takes nothing (to_agent): the loop below
            # sees it ended, and its last words are why.
            self.connect()
            reading.start()
            hearing.start()
            say("Sheepy runs %s here%s. Open it in a terminal from Sheepy to use it here."
                % (self.NAME, " (session %s)" % plan.resume if plan.resume else ""))
            # The agent quitting, or refusing the conversation, is noticed at
            # once, not at the next message: Sheepy waits for this helper to
            # start, and stops waiting then.
            for cmd in h.commands(alive=lambda: p.poll() is None and not self.refused):
                if p.poll() is not None or cmd.get("c") == "stop":
                    break
                try:
                    self.obey(cmd)
                except (BrokenPipeError, OSError) as e:
                    h.emit("error", text="%s stopped taking input: %s" % (self.NAME, e))
                    break
                except Exception as e:  # one command that fails isn't the end of the session
                    h.emit("error", text="couldn't do %s: %r" % (cmd.get("c"), e))
        finally:
            self.closing()
            stop(p)
            self.beside.end()
        # All it said and sent, before saying why it ended.
        hearing.join(2)
        reading.join(2)
        h.exited(**self.ending())

    def ending(self):
        """What its `exit` says of why it ended (`ended`)."""
        return ended(self.h, self.process, self.refused or self.stderr_last)

    def read(self):
        for line in self.process.stdout:
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if self.doing:
                self.doing.heard_now()
            try:
                self.heard(message)
            except Exception as e:  # one it can't take isn't the end of reading: the agent would wait on us
                self.h.emit("notice", text="couldn't take what it said: %r" % e)
        self.h.emit("exit", code=self.process.wait())

    def read_errors(self):
        for line in self.process.stderr:
            line = line.strip()
            if line:
                self.stderr_last = line[:500]
                self.h.emit("notice", text=self.stderr_last)

    def obey(self, cmd):
        """Acts on one of Sheepy's commands."""
        name = cmd.get("c")
        if name == "begin":  # a held start's, again (Sheepy said it twice): it has begun
            return
        do = getattr(self, "do_%s" % name, None)
        if do is None:
            self.h.emit("error", text="unknown command %r" % name)
        else:
            do(cmd)

    def write(self, obj):
        to_agent(self.h, self.process, self.out_lock, obj)

    # ---- its questions

    def ask(self, rid, tool, inp, reason=None, blocking=True, about=None, plain=False, **event):
        """The agent asks the person: into the events, and the state's list
        when it waits for the answer (`blocking`). `plain`: `tool` is only
        a name to show (an ACP tool call's title), not one a card knows; the
        window then shows it with its whole input."""
        if plain:
            shown = {"text": clip(reason or "Wants to use %s" % tool), "at": now_ms(), "kind": "permission"} if blocking else None
            event["plain"] = True
        else:
            shown = {"text": ask_text(tool, inp, reason), "at": now_ms(), "kind": ask_kind(tool)} if blocking else None
        with self.asks_lock:
            self.asks[rid] = Ask(about, shown)
            self.h.emit("ask", id=rid, tool=tool, input=inp, reason=reason, blocking=blocking, **event)
            if blocking:
                self.asking()

    def waiting(self):
        """Whether it's waiting on an answer. Under asks_lock."""
        return any(ask.shown for ask in self.asks.values())

    def asking(self, **fields):
        """The questions it's waiting on into the state, oldest first, with
        `fields`, and what it's doing now. Under asks_lock."""
        listed = [dict({"id": rid}, **ask.shown) for rid, ask in self.asks.items() if ask.shown]
        self.h.set(asks=listed, **dict(self.after_ask(), **fields))

    def withdraw(self, rid):
        """A question settled without the person's answer: whether it was still open."""
        with self.asks_lock:
            if self.asks.pop(rid, None) is None:
                return False
            self.h.emit("asked", id=rid, cancelled=True)
            self.asking()
            return True

    def do_answer(self, cmd):
        rid = cmd.get("id")
        with self.asks_lock:
            ask = self.asks.pop(rid, None)
            if ask is not None:
                self.h.emit("asked", id=rid, behavior=cmd.get("behavior"))
                self.asking(input_at=now_ms())
        if ask is None:
            self.h.emit("error", text="that question was already answered")
        else:
            self.reply(rid, ask, cmd)

    # ---- its MCP servers

    def show_mcp(self, servers):
        """Its MCP servers, for the window; asked for again while any is still
        starting (a few times), so /mcp shows them at once instead of a round
        trip to the machine later."""
        self.h.emit("mcp", servers=servers)
        if any(sv["status"] == "starting" for sv in servers) and self.mcp_rechecks < MCP_RECHECKS:
            self.mcp_rechecks += 1
            later(MCP_RECHECK_SECS, self.ask_mcp)

    def do_mcp(self, _cmd):
        self.mcp_rechecks = 0
        self.ask_mcp()


class RpcRunner(Runner):
    """An agent that speaks JSON-RPC 2.0, a message a line: both sides ask
    and answer. Its class says what follows from each kind of message."""

    def __init__(self, h, plan):
        super().__init__(h, plan)
        self.pending = {}  # our request's id -> what it was
        self.first = True  # the person hasn't sent anything here yet

    def new_id(self):
        return next(self.ids)

    def request(self, method, params, what=None, rid=None):
        rid = rid or self.new_id()
        self.pending[rid] = what or method
        self.write({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})

    def notify(self, method, params=None):
        self.write(dict({"jsonrpc": "2.0", "method": method}, **({} if params is None else {"params": params})))

    def respond(self, rid, result):
        self.write({"jsonrpc": "2.0", "id": rid, "result": result})

    def heard(self, message):
        method = message.get("method")
        if "id" not in message:
            self.told(method, message.get("params") or {})
        elif not method:
            self.answered(self.pending.pop(message["id"], None), message)
        elif not self.asked_to(method, message["id"], message.get("params") or {}):
            self.write({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": "not supported by Sheepy"}})

    @abc.abstractmethod
    def told(self, method, params):
        """It says something happened."""

    @abc.abstractmethod
    def answered(self, what, message):
        """Its answer to our request, which was `what`."""

    @abc.abstractmethod
    def asked_to(self, method, rid, params):
        """It asks for something: whether this helper does that."""

    def sent(self, text):
        """The person sent `text`: the first one titles a session without a
        title, and a Stop or a failed turn before it is over."""
        if self.first and text and not self.h.state.get("title"):
            self.h.set(title=short(text))
        self.first = False
        self.h.set(input_at=now_ms(), stopped=False, failed=None)

    @abc.abstractmethod
    def own_turn(self):
        """Whether a turn of this conversation runs, or was asked for."""

    def now(self):
        """What it's doing: waiting while it lists a question, else working
        while a turn runs or one asked for isn't settled, else idle. Under asks_lock."""
        return "waiting" if self.waiting() else "working" if self.own_turn() else "idle"

    def after_ask(self):
        return {"state": self.now()}

    def busy(self, **fields):
        """A turn of its own runs: working, or waiting while it lists a question
        (a sub-agent's, say). Takes asks_lock."""
        with self.asks_lock:
            self.h.set(state="waiting" if self.waiting() else "working", **fields)


# What a shell's environment has that the agent shouldn't take: its own state.
SHELL_ONLY = {"PWD", "OLDPWD", "SHLVL", "_", "PS1", "PS2", "PS3", "PS4", "PROMPT", "RPROMPT", "TERM", "COLUMNS", "LINES"}
# Not taken from the shell, as before Sheepy read it. In chat mode (-p)
# Claude Code always uses an ANTHROPIC_API_KEY, where a terminal asks first,
# so one exported in ~/.zshrc would quietly move a subscription to API
# billing. And with CLAUDE_CONFIG_DIR its logs go where Sheepy doesn't look.
NOT_FROM_SHELL = {"ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR"}
# What the person's shell sets, kept a while for each folder so that a chat
# start doesn't run their shell every time (about a second, more with slow
# startup files). It's read again after SHELL_ENV_MAX_AGE seconds, for another
# $SHELL or PATH, or once a startup file changes. Kept only in a folder of the
# person's own that the system clears (shell_env_dir), since startup files may
# export tokens: nothing is kept where there's none.
SHELL_ENV_NAME = "sheepy-shell-env.json"
SHELL_ENV_MAX_AGE = 3600
SHELL_ENV_FOLDERS = 32
# How long a shell that printed its environment gets to exit before it's killed.
SHELL_EXIT_SECONDS = 2
# What a login shell reads: in the home folder (and zsh's in $ZDOTDIR), fish's
# under ~/.config/fish, and the system's (macOS's path_helper reads /etc/paths
# and /etc/paths.d, where installers add to PATH). A folder counts as changed
# when files are added to it or removed.
STARTUP_FILES = (".zshenv", ".zprofile", ".zshrc", ".zlogin", ".profile", ".bash_profile", ".bash_login", ".bashrc",
                 ".config/fish/config.fish", ".config/fish/conf.d", ".config/fish/fish_variables")
ZSH_FILES = (".zshenv", ".zprofile", ".zshrc", ".zlogin")
SYSTEM_STARTUP_FILES = ("/etc/zshenv", "/etc/zprofile", "/etc/zshrc", "/etc/zlogin", "/etc/profile", "/etc/profile.d",
                        "/etc/bashrc", "/etc/bash.bashrc", "/etc/paths", "/etc/paths.d")


def shell_env(cwd, timeout=10):
    """What the person's own shell sets in the environment (an interactive
    login shell, in `cwd`: ~/.zshrc, ~/.bashrc and the like, where version
    managers put node, python and the rest on PATH). Sheepy starts this helper
    without one, so the agent, and the MCP servers it starts, would miss them.
    Only what the shell changes, so that a later start keeps its own
    terminal's variables (SSH_AUTH_SOCK, say), and kept a while for the
    folder: a version manager may set another PATH in each. None when it
    can't be had (no shell, or one that failed or took too long)."""
    if os.environ.get("SHEEPY_SHELL_ENV") == "0":
        return None
    shell = os.environ.get("SHELL") or login_shell()
    if not shell or not os.path.exists(shell):
        return None
    # Sheepy passes "." and starts the helper in the folder: key by where that is.
    folder = os.path.abspath(cwd) if os.path.isdir(cwd) else os.path.expanduser("~")
    env = kept_shell_env(shell, folder)
    if env is None:
        # Before the shell runs, so a file saved while it runs counts as changed.
        stamp = startup_stamp(startup_paths())
        made = read_shell_env(shell, folder, patience(timeout))
        if made is None:  # not kept: the next start tries again
            return None
        env = {k: v for k, v in made.items() if os.environ.get(k) != v}
        stamp.update(startup_stamp(zsh_files(env.get("ZDOTDIR"))))  # as ~/.zshenv set it
        keep_shell_env(shell, folder, stamp, env)
    return env or None


def login_shell():
    """The person's login shell from the account database, for a start whose
    environment has no $SHELL (a launchd job's: it sets only what its plist
    lists, so ~/.local/bin and the rest of the shell's PATH were never read)."""
    try:
        return pwd.getpwuid(os.getuid()).pw_shell
    except (KeyError, OSError):
        return ""


def startup_paths():
    """The startup files a login shell may read: STARTUP_FILES in the home
    folder, the system's, and zsh's in $ZDOTDIR."""
    home = os.path.expanduser("~")
    return [os.path.join(home, name) for name in STARTUP_FILES] + list(SYSTEM_STARTUP_FILES) + zsh_files(os.environ.get("ZDOTDIR"))


def zsh_files(zdotdir):
    """zsh's startup files in `zdotdir` (none without one)."""
    return [os.path.join(zdotdir, name) for name in ZSH_FILES] if zdotdir else []


def startup_stamp(paths):
    """What each of `paths` is now: when it last changed, its inode and size
    (None: it isn't there). Saving it, replacing it, pointing its link
    elsewhere, or touching it back to an old time changes one of them."""
    stamp = {}
    for path in paths:
        try:
            st = os.stat(path)
            stamp[path] = [st.st_mtime_ns, st.st_ctime_ns, st.st_ino, st.st_size]
        except OSError:
            stamp[path] = None
    return stamp


def shell_env_dir():
    """Where what the shell set is kept: a folder on this machine that only
    the person can use and that the system clears ($XDG_RUNTIME_DIR on Linux,
    $TMPDIR on macOS). None when there's none such."""
    for name in ("XDG_RUNTIME_DIR", "TMPDIR"):
        folder = (os.environ.get(name) or "").rstrip("/")
        try:
            st = os.lstat(folder)
        except OSError:
            continue
        if stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and not st.st_mode & 0o077:
            return folder
    return None


def env_entries(env):
    """The entries of `env` that can be a process's environment."""
    return {k: v for k, v in env.items()
            if isinstance(k, str) and isinstance(v, str) and k and "=" not in k and "\0" not in k + v}


def kept_folders(path):
    """The folders kept at `path` that are under SHELL_ENV_MAX_AGE old, or
    none when it can't be read: an unreadable file is as good as none."""
    try:
        with open(path) as f:
            kept = json.load(f)
        if kept.get("version") != 1:
            return {}
        now = time.time()
        return {folder: entry for folder, entry in kept["folders"].items() if 0 <= now - entry["at"] < SHELL_ENV_MAX_AGE}
    except Exception:  # missing, half written, or not this helper's
        return {}


def kept_shell_env(shell, folder):
    """What an earlier start in `folder` kept (keep_shell_env), or None when
    there's none or it's stale: over SHELL_ENV_MAX_AGE old, from another shell
    or PATH, or kept before a startup file changed."""
    where = shell_env_dir()
    if not where:
        return None
    entry = kept_folders(os.path.join(where, SHELL_ENV_NAME)).get(folder)
    try:
        fresh = (entry["shell"] == shell and entry["path"] == os.environ.get("PATH")
                 and entry["stamp"] == startup_stamp(entry["stamp"]))
        return env_entries(entry["env"]) if fresh else None
    except Exception:  # none kept, or not this helper's shape
        return None


def keep_shell_env(shell, folder, stamp, env):
    """Keeps `env` for the next starts in `folder` (kept_shell_env), with the
    other folders still fresh, the newest SHELL_ENV_FOLDERS."""
    where = shell_env_dir()
    if not where:
        return
    path = os.path.join(where, SHELL_ENV_NAME)
    folders = kept_folders(path)
    folders[folder] = {"shell": shell, "path": os.environ.get("PATH"), "at": time.time(), "stamp": stamp, "env": env}
    newest = dict(sorted(folders.items(), key=lambda kept: kept[1]["at"])[-SHELL_ENV_FOLDERS:])
    tmp = None
    try:
        fd, tmp = tempfile.mkstemp(dir=where, prefix="." + SHELL_ENV_NAME)  # only the person can read it
        with os.fdopen(fd, "w") as f:
            json.dump({"version": 1, "folders": newest}, f)
        os.replace(tmp, path)
    except OSError:  # not kept: the next start reads the shell again
        if tmp:
            try:
                os.remove(tmp)
            except OSError:
                pass


def read_shell_env(shell, cwd, timeout):
    """The environment `shell` makes as an interactive login shell in `cwd`, without
    its own state (SHELL_ONLY) or NOT_FROM_SHELL, or None when it fails or
    takes over `timeout` seconds. Read up to the end of the dump rather than
    of the output, which a job a startup file leaves running keeps open; what
    the startup files print around it may be in any encoding."""
    mark = ("__sheepy_env_%d__" % os.getpid()).encode()
    dump = "%s -I -c %s" % (sh_quote(sys.executable), sh_quote(
        "import json, os; print(%r + json.dumps(dict(os.environ)) + %r)" % (mark.decode(), mark.decode())))
    try:
        p = subprocess.Popen([shell, "-i", "-l", "-c", dump], cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError:
        return None
    out = b""
    until = time.monotonic() + timeout
    read = False
    try:
        while out.count(mark) < 2:
            left = until - time.monotonic()
            if left <= 0 or not select.select([p.stdout], [], [], left)[0]:
                return None
            more = os.read(p.stdout.fileno(), 65536)
            if not more:
                return None
            out += more
        read = True
    finally:
        p.stdout.close()
        end_shell(p, read)
    try:
        env = json.loads(out.split(mark)[1].decode("utf-8"))
    except ValueError:
        return None
    return {k: v for k, v in env_entries(env).items() if k not in SHELL_ONLY and k not in NOT_FROM_SHELL}


def end_shell(p, read):
    """A shell that gave its environment ends by itself: wait for it, and leave
    the jobs its startup files started running, as a terminal does. One that
    failed or hung is killed with everything it started."""
    if read:
        try:
            p.wait(patience(SHELL_EXIT_SECONDS))
            return
        except subprocess.TimeoutExpired:
            pass
    try:
        os.killpg(p.pid, 9)
    except OSError:
        pass
    p.wait()


def sh_quote(s):
    return "'" + s.replace("'", "'\\''") + "'"


# ------------------------------------------------------------- a held start

# Move to chat (docs/design/sessions-plan.md, decision 7) ends nothing until
# everything is ready. Sheepy starts this helper with `--hold 1` while the
# session's old copy still runs. The helper checks that its agent's program
# runs and is signed in, says "held", and waits. Sheepy then ends the old
# copy and says begin, and the agent resumes the conversation at once.

# How long each check may take. They answer at once (Claude Code's sign-in
# check in about a quarter of a second): this only ends one that hangs.
CHECK_SECS = 15
# How long a held helper waits for begin or stop before it ends on its own.
# Ending the old copy takes seconds. SHEEPY_HOLD_SECS sets another wait, for
# the tests.
HOLD_SECS = 300


def hold_secs():
    """HOLD_SECS, or SHEEPY_HOLD_SECS when that's a number of seconds over 0."""
    try:
        asked = float(os.environ.get("SHEEPY_HOLD_SECS") or HOLD_SECS)
    except ValueError:
        return HOLD_SECS
    return asked if math.isfinite(asked) and asked > 0 else HOLD_SECS


def run_check(argv, cwd, limit=CHECK_SECS):
    """Runs `argv` in `cwd` with no input (/dev/null), and returns its exit
    code with what it printed on stdout and on stderr, kept apart (Claude
    Code's JSON is on stdout alone). The code is None when it took over
    `limit` seconds: then it's ended with everything it started, since
    anything left running could keep its output open."""
    p = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         start_new_session=True)
    try:
        out, err = p.communicate(timeout=patience(limit))
        code = p.returncode
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        out, err = p.communicate()
        code = None
    return code, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


def last_line(text):
    """The last line of `text` that says something, cut short; None for none."""
    lines = [line for line in text.splitlines() if line.strip()]
    return clip(lines[-1]) if lines else None


def cant_run(program, cwd, limit=CHECK_SECS):
    """Why `program` won't run there, as `program --version` says (it failed,
    or didn't answer within `limit` seconds); None when it runs. One that
    isn't there raises FileNotFoundError, as it would starting the agent."""
    code, out, err = run_check([program, "--version"], cwd, limit)
    if code == 0:
        return None
    said = last_line(err) or last_line(out)
    if not said:
        said = "it didn't answer within %g s" % patience(limit) if code is None else "it stopped with code %d" % code
    return "couldn't run %s: %s" % (program, said)


def hold(h, runner, program, cwd):
    """A held start (`--hold 1`): checks that its agent's program runs and
    is signed in, then says "held" and waits until Sheepy says begin or
    stop, or HOLD_SECS pass. Returns None when told to begin: the agent
    starts now, as it would have without --hold. Else the helper has ended
    (its state "exited", with why), its agent never started, and it returns
    the exit code: 1 when the agent can't start there (its program won't
    run, or isn't signed in), 0 when the move was called off or nothing
    came to start it (an end of its own, not a failure)."""
    why = cant_run(program, cwd)
    signin = None if why else runner.signed_in(program, cwd)
    if signin == "no":
        why = "%s isn't signed in there: run `%s` there" % (runner.NAME, runner.SIGN_IN)
    if why:
        h.emit("error", text=why)
        h.exited(error=why)
        return 1
    # No status for herdr-core while held (STATUS has no word for it).
    h.set(state="held", held=True, signin=signin)
    until = time.monotonic() + hold_secs()
    for cmd in h.commands(alive=lambda: time.monotonic() < until):
        c = cmd.get("c")
        if c == "begin":
            h.begin()
            return None
        if c == "stop":
            h.exited(error="the move was called off")
            return 0
        h.emit("error", text="%r was dropped: a held chat takes only begin or stop" % c)
    h.exited(error="nothing came to start it")
    return 0


def main(argv):
    if len(argv) < 4 or argv[1] not in RUNNERS:
        sys.stderr.write("usage: sheepy_agent.py <dir> " + "|".join(RUNNERS) + " <cwd> <program> [--resume id [--fork 1 [--fork-at p]]] [--model m] [--effort e] [--agent a] [--name n] [--trust 1] [--hold 1]\n")
        return 2
    folder, agent, cwd, program = argv[0], argv[1], argv[2], argv[3]
    opts = {"--resume": None, "--fork": None, "--fork-at": None, "--model": None, "--effort": None, "--agent": None, "--name": None,
            "--trust": None, "--hold": None}
    rest = argv[4:]
    for i in range(0, len(rest) - 1, 2):
        if rest[i] in opts:
            opts[rest[i]] = rest[i + 1] or None
    # An agent only an agent with agents has (Claude Code), by a name that
    # can't be taken for anything else.
    if opts["--agent"] and (not RUNNERS[agent].TAKES_AGENTS or not plausible_agent(opts["--agent"])):
        sys.stderr.write("not an agent Sheepy starts %s with: %r\n" % (agent, opts["--agent"]))
        return 2
    h = Helper(os.path.expanduser(folder), agent)
    # Started by Sheepy, its source came as arguments (helper_boot.py):
    # kept as helper.py, which herdr-core starts it again from; started
    # from that (herdr-core did), it is the file.
    source = globals().get("SOURCE")
    script = keep_copy(h.dir, source) if isinstance(source, str) else globals().get("__file__")
    h.resumable(script, program, os.path.expanduser(cwd), opts)
    env = shell_env(os.path.expanduser(cwd))
    if env:
        os.environ.update(env)
    runner = RUNNERS[agent]
    fork = bool(opts["--resume"] and opts["--fork"] == "1")
    plan = Plan(os.path.expanduser(cwd), program, resume=opts["--resume"], model=opts["--model"], effort=opts["--effort"],
                name=opts["--name"], fork=fork, fork_at=opts["--fork-at"] if fork else None, trust=opts["--trust"] == "1",
                agent_name=opts["--agent"])
    try:
        if opts["--hold"] == "1":
            code = hold(h, runner, program, plan.cwd)
            if code is not None:
                return code
        runner(h, plan).run()
    except FileNotFoundError:
        h.emit("error", text="%s isn't installed there (%s)" % (agent, program))
        h.exited(error="%s isn't installed there (%s)" % (agent, program))
        return 1
    except Exception as e:
        # Whatever it was, Sheepy hears of it now, not after its wait.
        h.emit("error", text="the helper stopped: %s" % e)
        h.exited(error="the helper stopped: %s" % e)
        return 1
    return 0
