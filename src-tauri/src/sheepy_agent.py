# Sheepy's agent helper: runs Claude Code or Codex through their own
# structured protocols (Claude Code's stream-json control protocol, the one
# its Agent SDK speaks; Codex's app-server), in a herdr-core terminal, so the
# agent outlives Sheepy's window. Sheepy talks to it through files in its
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
#                          session, log, model, effort, title, turns (finished,
#                          for unread), pid, updated, started (when its
#                          process began), boot (its machine's boot, so a
#                          helper of an earlier boot is known gone); and
#                          for notifications:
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
#   python3 sheepy_agent.py <dir> claude|codex <cwd> <program> [--resume <id> [--fork 1 [--fork-at <point>]]]
#                           [--model <m>] [--effort <e>] [--name <n>] [--hold 1]
#
# Sheepy starts it in a terminal kept by herdr-core (`--keep`), as
# `python3 -I -c <helper_boot.py> <n> <this source, in n parts> <dir> …`:
# the source comes as arguments, so it keeps a copy of itself,
# <dir>/helper.py. It tells
# herdr-core, on the terminal:
#
#   OSC 7577   how to start it again when herdr-core loses it (its holder
#              died, the computer restarted): `python3 -I <dir>/helper.py`
#              on the conversation it has now, with its model and effort,
#              signed with the terminal's OSC7577_TOKEN; again whenever
#              those change, and every RESUME_EVERY seconds;
#   OSC 7501   its state as herdr-core's status: idle, working, blocked
#              (with permission or question), so herdr-core and Sheepy read
#              the agent's real state from herdr-core.
#
# Python 3.7 and the standard library only, like agents.py.
import base64, glob, hashlib, json, math, os, pwd, re, select, signal, stat, subprocess, sys, tempfile, threading, time

POLL = 0.15
# How many taken command names it remembers: a command sent again comes
# within seconds, well inside the last thousand.
TAKEN = 1000
# This helper's version, in its state: Sheepy restarts an idle session's
# helper on its own when it's older (src/lib/helper.js HELPER_VERSION).
VERSION = 11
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
    own) with its model and effort now. Until it has a conversation (a new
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
    argv = ["python3", "-I", script, folder, agent, ".", program]
    for flag in ("--resume", "--fork", "--fork-at", "--model", "--effort", "--name", "--hold"):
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
                      "effort": None, "title": None, "turns": 0, "pid": os.getpid(), "updated": 0, "version": VERSION,
                      "state_at": None, "asks": [], "background": [], "queued": 0, "input_at": None, "stopped": False,
                      "reply": None, "failed": None, "named": False, "held": False,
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
            moved = any(k in fields and fields[k] != self.state.get(k) for k in ("session", "model", "effort"))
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


# Claude Code's background work that's an agent of its own (Sheepy waits for
# it); anything else (a command, a monitor) may run for good.
AGENT_TASKS = ("local_agent", "local_workflow", "remote_agent", "in_process_teammate")


# How Claude Code says a task ended (task_notification's status, or
# task_updated's patch), as the chat says it.
TASK_ENDS = {"completed": "done", "failed": "failed", "killed": "stopped", "stopped": "stopped", "cancelled": "stopped"}


def task_kind(t):
    return "agent" if t.get("task_type") in AGENT_TASKS else "command"


def background_of(tasks):
    return [{"kind": "agent" if t.get("task_type") in AGENT_TASKS else "command",
             "since": t.get("start_time") or int(time.time() * 1000)} for t in tasks or [] if isinstance(t, dict)]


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


def now_ms():
    return int(time.time() * 1000)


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


# ---------------------------------------------------------------- Claude Code

def claude_log(session):
    hits = glob.glob(os.path.expanduser("~/.claude/projects/*/%s.jsonl" % session))
    return hits[0] if hits else None


def upto(data, at):
    """A log's whole lines, through the one whose record is `at` (its uuid);
    all of them when there's no `at` or it isn't there."""
    end = data.rfind(b"\n")
    data = data[:end + 1] if end >= 0 else b""
    if not at:
        return data
    pos = 0
    needle = at.encode()
    while pos < len(data):
        nl = data.find(b"\n", pos)
        line = data[pos:nl + 1]
        if needle in line:
            try:
                if json.loads(line).get("uuid") == at:
                    return data[:nl + 1]
            except ValueError:
                pass
        pos = nl + 1
    return data


def fork_point(log, folder, at=None, name=None):
    """A copy of a log as it is now, in `folder`: what a fork shows until it
    has its own, so it doesn't follow the original on (Claude Code reads the
    conversation when it starts, and a fork gets its own log with its first
    message). Whole lines only, through record `at` when the fork is from
    there; its sub-agents' folder linked beside it. `name`: the fork's, after
    the conversation's own (the copy is the fork's, not Claude Code's). The
    copy's path, or the log itself if it can't be copied."""
    if not log:
        return log
    copy = os.path.join(folder, os.path.basename(log))
    try:
        with open(log, "rb") as f:
            data = f.read()
        with open(copy, "wb") as f:
            f.write(upto(data, at))
            if name:
                f.write((json.dumps({"type": "custom-title", "customTitle": name}, separators=(",", ":")) + "\n").encode())
        subs = log[:-len(".jsonl")] if log.endswith(".jsonl") else None
        link = copy[:-len(".jsonl")] if copy.endswith(".jsonl") else None
        if subs and link and os.path.isdir(subs) and not os.path.lexists(link):
            os.symlink(subs, link)
        return copy
    except OSError:
        return log


# How often, and how many times, the MCP servers are asked for again on their
# own while any is still starting.
MCP_RECHECK_SECS = 3
MCP_RECHECKS = 5

def later(secs, fn):
    """`fn` in `secs` seconds, on its own thread, never keeping the helper from ending."""
    t = threading.Timer(secs, fn)
    t.daemon = True
    t.start()


# An MCP server's state, the same words for both agents.
MCP_STATES = {"connected": "connected", "pending": "starting", "starting": "starting", "notStarted": "starting",
              "failed": "failed", "cancelled": "failed", "needs-auth": "needs-auth",
              "authenticationRequired": "needs-auth", "disabled": "disabled"}


def mcp_claude(servers):
    """Claude Code's mcp_status servers as the window shows them: name, state,
    scope, tool count, error. Never their configuration (it can hold headers
    and tokens)."""
    out = []
    for sv in servers or []:
        if not isinstance(sv, dict) or not sv.get("name"):
            continue
        out.append({"name": sv["name"], "status": MCP_STATES.get(sv.get("status"), sv.get("status") or "unknown"),
                    "scope": sv.get("scope"), "tools": len(sv.get("tools") or []),
                    "error": sv.get("error") or None})
    return out


def mcp_codex(data):
    """Codex's mcpServerStatus/list servers, the same way."""
    out = []
    for sv in data or []:
        if not isinstance(sv, dict) or not sv.get("name"):
            continue
        status = sv.get("runtimeStatus")
        if not status:
            status = "needs-auth" if sv.get("authStatus") == "notLoggedIn" else "unknown"
        out.append({"name": sv["name"], "status": MCP_STATES.get(status, status),
                    "scope": "plugin" if sv.get("pluginId") else None, "tools": len(sv.get("tools") or {}),
                    "error": sv.get("toolsError") or None})
    return out


def log_names(log):
    """A Claude Code log's name for its session, and its first message: the
    name the person gave (/rename, --name) or Claude Code's own title."""
    named, title, first = None, None, None
    try:
        with open(log) as f:
            for line in f:
                if '"custom-title"' not in line and '"ai-title"' not in line and (first or '"type":"user"' not in line.replace(" ", "")):
                    continue
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                if d.get("type") == "custom-title" and d.get("customTitle"):
                    named = d["customTitle"]
                elif d.get("type") == "ai-title" and d.get("aiTitle"):
                    title = d["aiTitle"]
                elif d.get("type") == "user" and not first and not d.get("isMeta"):
                    c = (d.get("message") or {}).get("content")
                    text = c if isinstance(c, str) else " ".join(b.get("text", "") for b in c or [] if isinstance(b, dict) and b.get("type") == "text")
                    if text and not text.lstrip().startswith(("<", "/")):
                        first = text
    except OSError:
        pass
    return named, title, first


TITLE_ASK = ("Write a title of two to six words for a coding session that starts with the request below: "
             "what it's about, in plain words, like a short task name. Reply with the title only, "
             "no quotes and no full stop.\n\n")


TITLE_SECONDS = 60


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


def make_title(program, cwd, first, beside):
    """A short title for a session from its first message, by a small, fast
    model, saved nowhere (Claude Code titles its own sessions this way).
    None when it can't, or the helper ends first (`beside`)."""
    try:
        p = beside.start([program, "-p", "--no-session-persistence", "--model", "haiku", "--output-format", "text",
                          TITLE_ASK + first[:2000]], cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, universal_newlines=True)
        if p is None:
            return None
    except Exception:
        return None
    try:
        out = p.communicate(timeout=TITLE_SECONDS)[0]
    except subprocess.TimeoutExpired:
        p.kill()
        p.wait()
        return None
    line = (out or "").strip().splitlines()[0].strip().strip('"\'`*#. ') if (out or "").strip() else ""
    return line[:60] or None


def short(text, n=48):
    """A first message cut to a title's length, at a word."""
    text = " ".join(str(text).split())
    if len(text) <= n:
        return text
    cut = text[:n].rsplit(" ", 1)[0]
    return (cut or text[:n]) + "…"


def run_claude(h, cwd, program, resume, model, effort, name=None, fork=False, fork_at=None):
    argv = [program, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
            "--permission-prompt-tool", "stdio", "--dangerously-skip-permissions"]
    if resume:
        argv += ["--resume", resume]
        # A fork: the same conversation so far, as a new session (Claude Code
        # gives it its own id with the first message; until then it's
        # `fork`, and its log the one it came from).
        if fork:
            argv += ["--fork-session"]
            # Its own name, kept in its own log (else it has its parent's).
            if name:
                argv += ["--name", name]
            # From a point in it: the conversation through that reply only.
            if fork_at:
                argv += ["--resume-session-at", fork_at]
    elif name:
        # Its name from the start, kept in its log as the person's own
        # (as /rename does): it's never renamed from the conversation.
        argv += ["--name", name]
    if model:
        argv += ["--model", model]
    if effort:
        argv += ["--effort", effort]
    # A fork's conversation as it is now, before Claude Code starts on it.
    frozen = fork_point(claude_log(resume), h.dir, fork_at, name) if fork else None
    # Claude Code says when it's running, waiting on the person, or idle with
    # nothing left to do (session_state_changed), as it does for its Agent
    # SDK: a turn's end alone isn't that, when sub-agents still run.
    env = dict(os.environ)
    env.setdefault("CLAUDE_CODE_SDK_READS_SESSION_STATE", "1")
    p = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         universal_newlines=True, bufsize=1, env=env)
    out_lock = threading.Lock()
    # The questions it's waiting on (can_use_tool: every one blocks), by
    # request id, oldest first. The reader adds and withdraws them and the
    # person's answers take them, on two threads: each use is under
    # asks_lock, and so is writing them into the state, so the state never
    # has an older list. Never held while writing to the agent (it may be
    # waiting for its own output to be read).
    asks = {}
    asks_lock = threading.Lock()
    seq = [0]
    says_state = [False]  # it sends session_state_changed (older ones don't)
    said_last = [None]    # its latest words in this conversation (not a sub-agent's)
    # The person stopped this turn: Claude Code ends it as an error
    # (error_during_execution), which isn't one to show them. Once only: the
    # turn's end, or the person's next message, clears it.
    interrupting = [False]
    # A turn runs: from the person's message, or the `init` Claude Code says as
    # each turn starts, to its result. Its own turns too: once its sub-agents
    # are done it starts one with `init` alone (no `running`: it never said
    # idle). A Stop between turns stops no turn, so it hides no error.
    in_turn = [False]

    def asking(**fields):
        """The questions it's waiting on into the state, with `fields`:
        waiting while there are any, working again once the last one goes.
        Under asks_lock."""
        listed = [{"id": rid, "text": ask_text(r.get("tool_name"), r.get("input"), r.get("decision_reason")), "at": r["asked_at"],
                   "kind": ask_kind(r.get("tool_name"))}
                  for rid, r in asks.items()]
        if listed:
            fields.setdefault("state", "waiting")
        elif h.state["state"] == "waiting":
            fields.setdefault("state", "working")
        h.set(asks=listed, **fields)

    def send(obj):
        to_agent(h, p, out_lock, obj)

    # Our requests whose answer matters, waiting for it: request id -> (what,
    # its MCP server or model).
    mcp_asked = {}
    seq_lock = threading.Lock()

    def control(subtype, track=None, **fields):
        with seq_lock:
            seq[0] += 1
            rid = "sheepy-%d" % seq[0]
        # Noted before it's sent, so an answer that comes at once is known.
        if track:
            mcp_asked[rid] = track
        send({"type": "control_request", "request_id": rid, "request": dict(fields, subtype=subtype)})
        return rid

    # The MCP servers asked for on their own: once the session is ready, and
    # again while any is still starting (a few times), so /mcp shows them at
    # once instead of a round trip to the machine later.
    rechecks = [0]

    def ask_mcp(auto=False):
        if not auto:
            rechecks[0] = 0
        control("mcp_status", track=("status", None))

    # What it's doing, for the chat (Doing). How full its context is comes
    # from Claude Code itself (get_context_usage, the numbers its /context
    # shows: tokens used, its window, where it compacts), asked when it's
    # ready, as each turn ends and after a compaction: it takes a few seconds
    # (about 4 s, measured with Claude Code 2.1.358), so not at every step.
    # Between those, each reply's usage says how much it has used.
    doing = Doing(h)
    context_asked = [False]  # one ask at a time: a turn's end and a compaction come together
    context_seq = [0]  # its own numbers, so the person's requests' ids don't depend on when it asked

    def ask_context():
        if not context_asked[0]:
            context_asked[0] = True
            context_seq[0] += 1
            rid = "sheepy-context-%d" % context_seq[0]
            mcp_asked[rid] = ("context", None)
            send({"type": "control_request", "request_id": rid, "request": {"subtype": "get_context_usage"}})

    # An agent already gone takes nothing (to_agent): the loop below sees it
    # ended, and its last words are why.
    init = control("initialize", hooks=None)
    h.set(state="starting", session=None if fork else resume, fork=resume if fork else None,
          fork_at=fork_at if fork else None, model=model, effort=effort)
    naming = {"named": False, "asked": False, "done": False}
    beside = Beside()
    # A fork's name is the one Sheepy gave it, not the log's it came from.
    if name and (not resume or fork):
        naming["named"] = naming["done"] = True
        h.set(title=name, named=True)

    def name_it():
        """The session's title: the person's name for it, else Claude Code's,
        else one made from its first message (once), shown meanwhile cut short."""
        log = h.state.get("log")
        if naming["named"] or naming["done"] or not log:
            return
        named, title, first = log_names(log)
        if named:
            naming["named"] = naming["done"] = True
            h.set(title=named, named=True)
            return
        if title:
            naming["done"] = True
            h.set(title=title)
            return
        if first and not h.state.get("title"):
            h.set(title=short(first))
        if first and not naming["asked"]:
            naming["asked"] = True

            def ask():
                t = make_title(program, cwd, first, beside)

                def save():
                    if t and not naming["named"]:
                        naming["done"] = True
                        h.set(title=t)
                beside.keep(save)
            threading.Thread(target=ask, daemon=True).start()

    def read():
        for line in p.stdout:
            try:
                m = json.loads(line)
            except ValueError:
                continue
            doing.heard_now()
            t = m.get("type")
            if t == "system" and m.get("subtype") == "init":
                # Each turn's answer is its own: none until it says one.
                said_last[0] = None
                if not in_turn[0]:
                    # A turn it starts on its own: new work, not what the person stopped.
                    in_turn[0] = True
                    h.set(stopped=False)
                session = m.get("session_id")
                h.set(session=session, model=m.get("model"), mode=m.get("permissionMode"))
                log = None
                for _ in range(40):
                    log = claude_log(session)
                    if log:
                        break
                    time.sleep(0.25)
                h.set(log=log)
                # Claude Code names a new session with its first message.
                h.emit("session", session=session, log=log, model=m.get("model"), mode=m.get("permissionMode"))
            elif t == "control_response":
                r = m.get("response") or {}
                asked = mcp_asked.pop(r.get("request_id"), None)
                if asked:
                    what, server = asked
                    if what == "context":
                        context_asked[0] = False
                        # Older Claude Code has no get_context_usage: then only
                        # the replies' usage says how full it is.
                        c = r.get("response") or {}
                        if r.get("subtype") == "success" and isinstance(c.get("totalTokens"), int):
                            doing.set_context(used=c["totalTokens"], max=c.get("maxTokens") or c.get("rawMaxTokens"),
                                              threshold=c.get("autoCompactThreshold") if c.get("isAutoCompactEnabled") else None)
                    elif what == "model":
                        # The session's model once Claude Code has taken it; a refused one isn't.
                        if r.get("subtype") == "success":
                            h.set(model=server)
                        else:
                            h.emit("error", text=r.get("error") or "Claude Code refused the model")
                    elif r.get("subtype") != "success":
                        h.emit("mcp", error=r.get("error") or "Claude Code refused it", server=server)
                    elif what == "status":
                        servers = mcp_claude((r.get("response") or {}).get("mcpServers"))
                        h.emit("mcp", servers=servers)
                        if any(sv["status"] == "starting" for sv in servers) and rechecks[0] < MCP_RECHECKS:
                            rechecks[0] += 1
                            later(MCP_RECHECK_SECS, lambda: ask_mcp(auto=True))
                    else:
                        # Reconnected: the list again, with its new state.
                        ask_mcp()
                elif r.get("request_id") == init and r.get("subtype") == "success":
                    h.set(state="idle", ready_ms=since_start())
                    if resume:
                        h.set(log=frozen or claude_log(resume))
                        name_it()
                    h.emit("ready", session=h.state.get("session"), log=h.state.get("log"), model=model)
                    cmds = (r.get("response") or {}).get("commands") or []
                    h.emit("commands", commands=[{"name": c.get("name"), "help": c.get("description"), "args": c.get("argumentHint")} for c in cmds])
                    ask_mcp()
                    ask_context()
                elif r.get("subtype") == "error":
                    h.emit("error", text=r.get("error") or "the agent refused a command")
            elif t == "system" and m.get("subtype") == "session_state_changed":
                says_state[0] = True
                s = m.get("state")
                if s == "idle":
                    h.set(state="idle", turns=h.state.get("turns", 0) + 1, reply=first_line(said_last[0]))
                    name_it()
                elif s == "running":
                    with asks_lock:
                        if not asks:
                            h.set(state="working")
                # requires_action comes just before the question (can_use_tool),
                # which makes it waiting, and for requests refused below: none
                # is the person's to answer here.
            elif t == "system" and m.get("subtype") == "background_tasks_changed":
                h.set(background=background_of(m.get("tasks")))
                doing.running({x.get("task_id"): (task_kind(x), x.get("description"), x.get("start_time"))
                               for x in m.get("tasks") or [] if isinstance(x, dict) and x.get("task_id")})
            elif t == "system" and m.get("subtype") == "task_started":
                # A task of the session's own sent to the background (a
                # sub-agent's own tasks and the turn's foreground ones are its steps').
                if m.get("is_backgrounded") and not m.get("owned_by_subagent") and m.get("task_id"):
                    doing.task(m["task_id"], task_kind(m), m.get("description"))
            elif t == "system" and m.get("subtype") == "task_progress":
                # What a sub-agent is doing now: its task's, or the step that runs it.
                doing.task_now(m.get("task_id"), m.get("description"))
                doing.step_now(m.get("tool_use_id"), m.get("description"))
            elif t == "system" and m.get("subtype") in ("task_updated", "task_notification"):
                status = m.get("status") or (m.get("patch") or {}).get("status")
                if status in TASK_ENDS:
                    doing.task_end(m.get("task_id"), TASK_ENDS[status], (m.get("patch") or {}).get("end_time"))
            elif t == "system" and m.get("subtype") == "status":
                # Compacting (/compact, or on its own as its context fills): a
                # step of its own while it lasts.
                if m.get("status") == "compacting":
                    doing.step("compacting", "Compact", None)
                else:
                    doing.done("compacting")
            elif t == "system" and m.get("subtype") == "compact_boundary":
                # Compacted: as full as what it kept (post_tokens, as
                # recorded), at once; then Claude Code's own count.
                doing.done("compacting")
                kept = (m.get("compact_metadata") or {}).get("post_tokens")
                if isinstance(kept, int):
                    doing.set_context(used=kept)
                ask_context()
            elif t == "control_request":
                r = m.get("request") or {}
                if r.get("subtype") == "can_use_tool":
                    with asks_lock:
                        asks[m["request_id"]] = dict(r, asked_at=int(time.time() * 1000))  # when, for the window
                        h.emit("ask", id=m["request_id"], tool=r.get("tool_name"), input=r.get("input"),
                               suggestions=r.get("permission_suggestions") or [], reason=r.get("decision_reason"),
                               blocking=True)
                        asking()
                else:
                    # Nothing else is asked of a host like this one: say it isn't done.
                    send({"type": "control_response", "response": {"subtype": "error", "request_id": m["request_id"], "error": "not supported by Sheepy"}})
            elif t == "control_cancel_request":
                rid = m.get("request_id")
                with asks_lock:
                    if asks.pop(rid, None) is not None:
                        h.emit("asked", id=rid, cancelled=True)
                        asking()
            elif t in ("assistant", "user", "stream_event"):
                blocks = [b for b in ((m.get("message") or {}).get("content") or []) if isinstance(b, dict)] \
                    if isinstance((m.get("message") or {}).get("content"), list) else []
                if t == "assistant" and not m.get("parent_tool_use_id"):
                    words = [b.get("text") for b in blocks if b.get("type") == "text" and b.get("text")]
                    if words:
                        said_last[0] = words[-1]
                    for b in blocks:
                        if b.get("type") == "tool_use":
                            doing.step(b.get("id"), b.get("name"), what_of(b.get("name"), b.get("input")))
                    # How much of its context it has used: what this reply was sent.
                    u = (m.get("message") or {}).get("usage")
                    if isinstance(u, dict):
                        doing.set_context(used=sum(u.get(k) or 0 for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")))
                elif t == "user" and not m.get("parent_tool_use_id"):
                    for b in blocks:
                        if b.get("type") == "tool_result":
                            doing.done(b.get("tool_use_id"))
                if h.state["state"] not in ("working", "waiting"):
                    h.set(state="working")
            elif t == "result":
                doing.turn_over()
                ask_context()
                stop_asked = interrupting[0] and m.get("subtype") == "error_during_execution"
                interrupting[0] = False
                in_turn[0] = False
                if m.get("is_error") and not stop_asked:
                    h.emit("error", text=m.get("result") or m.get("subtype") or "the turn failed")
                    h.set(failed={"at": int(time.time() * 1000), "text": clip(m.get("result") or "Its turn failed")})
                else:
                    # `failed` is the latest turn's: one queued behind a failed turn that then
                    # ends well, or one the person stopped, has none.
                    h.set(failed=None)
                h.set(queued=m.get("queued_turn_count") or 0)
                # A turn's end; idle is when Claude Code says so (more turns
                # follow while its sub-agents run), else, on one that doesn't, now.
                if not says_state[0]:
                    h.set(state="idle", turns=h.state.get("turns", 0) + 1, reply=first_line(said_last[0]))
                    name_it()
        h.emit("exit", code=p.wait())

    said = [None]  # its latest line on stderr: why, when it quits as it starts

    def errors():
        for line in p.stderr:
            line = line.strip()
            if line:
                said[0] = line[:500]
                h.emit("notice", text=line[:500])

    reading = threading.Thread(target=read, daemon=True)
    reading.start()
    heard = threading.Thread(target=errors, daemon=True)
    heard.start()
    say("Sheepy runs Claude Code here%s. Open it in a terminal from Sheepy to use it here." % (" (session %s)" % resume if resume else ""))

    # Claude Code quitting is noticed at once, not at the next message:
    # Sheepy waits for this helper to start, and stops waiting then.
    # The agent and what runs beside it end with the helper, however it ends.
    try:
        for cmd in h.commands(alive=lambda: p.poll() is None):
            if p.poll() is not None:
                break
            c = cmd.get("c")
            try:
                if c == "send":
                    content = cmd.get("text") or ""
                    if content.startswith("/rename ") and content[8:].strip():
                        naming["named"] = True
                        h.set(title=content[8:].strip(), named=True)
                    if cmd.get("images"):
                        content = ([{"type": "text", "text": content}] if content else []) + [
                            {"type": "image", "source": {"type": "base64", "media_type": "image/%s" % i.get("ext", "png"), "data": i["data"]}}
                            for i in cmd["images"]]
                    # Working before it's sent: a turn that ends at once then ends
                    # here too. Still waiting while a question is open; and a Stop
                    # is over once the person goes on.
                    interrupting[0] = False
                    in_turn[0] = True
                    doing.forget_finished()
                    with asks_lock:
                        h.set(state="waiting" if asks else "working", input_at=int(time.time() * 1000), stopped=False, failed=None)
                    send({"type": "user", "message": {"role": "user", "content": content}})
                elif c == "answer":
                    rid = cmd.get("id")
                    with asks_lock:
                        r = asks.pop(rid, None)
                        if r is not None:
                            if cmd.get("behavior") == "allow":
                                resp = {"behavior": "allow", "updatedInput": cmd.get("updatedInput") or r.get("input") or {}}
                                if cmd.get("updatedPermissions"):
                                    resp["updatedPermissions"] = cmd["updatedPermissions"]
                            else:
                                resp = {"behavior": "deny", "message": cmd.get("message") or "The person said no."}
                                if cmd.get("interrupt"):
                                    resp["interrupt"] = True
                            h.emit("asked", id=rid, behavior=resp["behavior"])
                            asking(input_at=int(time.time() * 1000))
                    if r is None:
                        h.emit("error", text="that question was already answered")
                        continue
                    send({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": resp}})
                elif c == "interrupt":
                    interrupting[0] = in_turn[0]
                    h.set(stopped=True)
                    control("interrupt")
                elif c == "model":
                    control("set_model", ("model", cmd.get("model")), model=cmd.get("model"))
                elif c == "mode":
                    control("set_permission_mode", mode=cmd.get("mode"))
                    h.set(mode=cmd.get("mode"))
                elif c == "mcp":
                    ask_mcp()
                elif c == "mcp_reconnect" and cmd.get("name"):
                    rechecks[0] = 0
                    control("mcp_reconnect", track=("reconnect", cmd["name"]), serverName=cmd["name"])
                elif c == "stop":
                    break
                elif c == "begin":
                    # A held start's, again (Sheepy said it twice): it has begun.
                    pass
                else:
                    h.emit("error", text="unknown command %r" % c)
            except (BrokenPipeError, OSError) as e:
                h.emit("error", text="the agent stopped taking input: %s" % e)
                break
    finally:
        stop(p)
        beside.end()
    # All it said and sent, before saying why it ended.
    heard.join(2)
    reading.join(2)
    h.exited(**ended(h, p, said[0]))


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
            h.emit("error", text="%s quit" % ("Codex" if h.agent == "codex" else "Claude Code"))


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


# ---------------------------------------------------------------- Codex

# Codex's requests for a decision, and what each is about.
CODEX_ASKS = {
    "item/commandExecution/requestApproval": "Bash",
    "execCommandApproval": "Bash",
    "item/fileChange/requestApproval": "Edit",
    "applyPatchApproval": "Edit",
    "item/permissions/requestApproval": "Permissions",
    "item/tool/requestUserInput": "AskUserQuestion",
    "mcpServer/elicitation/request": "Question",
}

# The one Codex slash command Sheepy's chat runs: its own request
# (thread/compact/start), a turn of its own once Codex starts it.
COMPACT = "/compact"
# Codex answers /compact ({}) once it has queued the compaction, and only then
# sets its turn up, or rejects it with an error event (Codex 0.178: codex-rs/
# app-server/src/request_processors/thread_processor.rs:2770-2787, core/src/
# session/handlers.rs:377-411, session/turn_context.rs:1351-1366; 0.173 is
# the first that can: turn_context.rs:1255-1269). So right after it the
# helper asks Codex to steer a turn that can't exist (STEER_PROBE): Codex
# handles a thread's requests one at a time, in order (app-server-protocol/
# src/protocol/common.rs:1198-1221), after the compaction has been set up or
# rejected (core/src/session/handlers.rs:819-835, :1090), and answers
# "expected active turn id `<STEER_PROBE>` but found `<the compaction's
# turn>`" while one runs,
# else "no active turn to steer" (app-server/src/request_processors/
# turn_processor.rs:1362-1385). The id is checked before anything is changed
# (core/src/session/turn_input.rs:1131-1146), and the input is empty, which
# Codex refuses even for a turn that matches: it steers nothing.
STEER_PROBE = "sheepy-no-such-turn"
STEER_FOUND = re.compile(r"expected active turn id `[^`]*` but found `([^`]+)`")
STEER_NONE = "no active turn to steer"
# Codex handles nothing else on the thread, a Stop included, until it has
# answered /compact and the probe: if it hasn't in this long, the person is
# told why the session can't go on.
COMPACT_ANSWER_SECS = 5
# Codex's words, lowercase, for a turn/start it won't take because the turn it
# runs can't be steered (a compaction's, a review's): "failed to submit turn
# input: ActiveTurnNotSteerable { turn_kind: Compact }" (codex-rs/core/src/
# session/turn_input.rs:1147-1158, answered as app-server/src/
# request_processors/turn_processor.rs:853-860); the schema's
# activeTurnNotSteerable. Only Codex 0.148 and later answer a turn/start with
# it. Codex 0.120 to 0.147 answer it with the id of the turn they mean to
# start, then refuse the message in core with an error event that doesn't
# affect the turn's status (codex-rs/protocol/src/protocol.rs:1683 at 0.140),
# which the app-server passes on only as the thread's status, systemError, and
# not even that when the thread already reads so (app-server/src/
# thread_status.rs:145-180, :405-416 at 0.140). So the helper sends no message
# while a compaction of its own is set up or runs (see starts).
NOT_STEERABLE = "activeturnnotsteerable"

# The pending kind of interrupt_unnamed's request, whose error isn't shown.
UNNAMED_INTERRUPT = "interrupt the unnamed turn"
# The pending kind of a Stop sent once Codex names a turn that an
# UNNAMED_INTERRUPT was sent for. Codex 0.130 on take that first ask if their
# core already runs the turn, and stop it; this one then finds it ended and
# is refused with NO_TURN_TO_INTERRUPT, which isn't shown. Its other errors are.
FOLLOW_UP_INTERRUPT = "interrupt the turn once named"
# Codex's words refusing a Stop for a turn that has ended, or when none runs
# (turn_interrupt_inner, app-server/src/request_processors/
# turn_processor.rs:1268-1273 at 0.140; the same at 0.130 to 0.178).
NO_TURN_TO_INTERRUPT = "no active turn to interrupt"
# Codex's words refusing a Stop for a turn that isn't the one running, which
# they name: "expected active turn id <the Stop's> but found <the running
# one>" (turn_interrupt_inner, app-server/src/request_processors/
# turn_processor.rs:1029-1037 at 0.130, :1755-1760 at 0.178).
STOP_ELSEWHERE = re.compile(r"expected active turn id `?([^`\s]+)`? but found `?([^`\s]+)`?")


IMAGE_EXTS = {"png", "jpeg", "jpg", "gif", "webp"}


def save_images(folder, images):
    """Pasted images, as files in this session's folder: Codex takes a path."""
    import base64
    paths = []
    for i in images or []:
        ext = i.get("ext") if i.get("ext") in IMAGE_EXTS else "png"
        os.makedirs(os.path.join(folder, "images"), exist_ok=True)
        path = os.path.join(folder, "images", "%d-%d.%s" % (time.time() * 1000, len(paths), ext))
        with open(path, "wb") as f:
            f.write(base64.b64decode(i.get("data") or ""))
        paths.append(path)
    return paths


def codex_step(item):
    """A Codex item that's a step of its turn, as (tool, what): a command,
    a change to files, an MCP tool, a web search, a sub-agent, a wait, a
    compaction. None for one that isn't (its words, its reasoning)."""
    kind = item.get("type")
    if kind == "commandExecution":
        cmd = item.get("command")
        return ("Bash", clip(" ".join(cmd) if isinstance(cmd, list) else cmd or "", 120) or None)
    if kind == "fileChange":
        paths = [c.get("path") for c in item.get("changes") or [] if isinstance(c, dict) and c.get("path")]
        return ("Edit", ", ".join(paths[:3]) or None)
    if kind == "mcpToolCall":
        return ("mcp__%s__%s" % (item.get("server") or "", item.get("tool") or ""), None)
    if kind == "webSearch":
        return ("WebSearch", item.get("query") or None)
    if kind == "collabAgentToolCall":
        return ("Agent", clip(item.get("prompt") or "", 120) or None)
    if kind == "sleep":
        return ("Sleep", None)
    if kind == "contextCompaction":
        return ("Compact", None)
    return None


def run_codex(h, cwd, program, resume, model, effort, name=None, fork=False, fork_at=None):
    p = subprocess.Popen([program, "app-server"], cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, universal_newlines=True, bufsize=1)
    out_lock = threading.Lock()
    seq = [0]
    pending = {}  # our request id -> what it was
    asks = {}     # Codex's request id -> (method, the turn that asks; None when Codex doesn't say)
    thread = [None]
    # Codex's turns on this thread, by the id its answers and events give:
    # those that run (it runs one at a time, but its answer and its
    # turn/started come on separate paths), and those that have ended, so a
    # late answer for one doesn't bring it back.
    running = []
    finished = set()
    # The turns a Stop has asked Codex to stop: a start settled later names
    # one, and Codex isn't asked again.
    interrupted = set()
    # A message's turn Codex answered for but hasn't said started ->
    # {"stop": a Stop meant for it, not yet sent (Codex 0.130 on refuse one
    # for a turn that hasn't started), "late": a turn has ended since}. It
    # starts, or went into a turn that runs (0.120 to 0.147 answer a message
    # steered into one with its own id), so a turn's end frees the queue from
    # it, and the next turn that starts forgets it.
    unstarted = {}
    # The starts of its own asked for (turn/start, or /compact's) that Codex
    # hasn't settled yet, oldest first; while one is, nothing else is sent. A
    # turn/start's answer names its turn. A /compact's is settled once Codex
    # says its compaction's turn started (turn/started, or its probe,
    # STEER_PROBE, naming it), or that none will run: an error while no turn
    # runs (Codex 0.173 on reject a /compact so: core/src/session/
    # turn_context.rs:1255-1269 at 0.173, session/handlers.rs:377-411 at
    # 0.178), an error answer, or a turn's end that isn't an interruption: on
    # Codex 0.147's default path (remote compaction v2) a compaction whose
    # setup fails ends with no turn/started and no error (core/src/
    # compact_remote_v2.rs:96-107, tasks/compact.rs:79-84 at 0.147); an
    # interrupted one asks again (see compacted). The probe's "none" doesn't
    # settle it: Codex 0.133 to 0.147 answer the probe before the compaction
    # is set up (turn/steer isn't queued behind it, request_processors/
    # turn_processor.rs:819 at 0.140), and every Codex read sets one up once
    # it has queued it, or says why not (compact(), core/src/session/
    # handlers.rs at 0.140, 0.147, 0.148, 0.160, 0.172, 0.173 and 0.178). So
    # Codex never has a message of the helper's while a compaction of its
    # own is set up, and can't drop one then. "stop": the person pressed Stop
    # before then, which stops that turn once it's named, and goes with the
    # start when it has none. "again": its turn is asked for again after
    # this helper sent a Stop to a turn that settled it (see compacted),
    # which may have been the compaction, so Codex's "none", or an answer it
    # doesn't know, settles it. A start with no request (rid
    # None) is a turn Codex runs that Codex couldn't name (one without
    # turn/steer): a /compact's, or the one that refused a message, until it
    # names or ends it.
    starts = []
    # The turn that settled a /compact -> {"rid": the /compact's request id,
    # "again": its start's}, until it ends well (one ended as interrupted
    # stays, for a Stop Codex refuses for it: see STOP_ELSEWHERE; turn ids
    # don't repeat). Codex 0.140 and 0.147
    # start a turn of their own on mail for an idle thread (core/src/tasks/
    # mod.rs:452-470 at 0.140, :434-470 at 0.147), and a /compact replaces a
    # turn that runs (spawn_task's abort_all_tasks(Replaced), :313 at 0.140,
    # :282 at 0.147), which then ends as interrupted. So such a turn, started
    # just before the /compact, can be the one that settled it. One that ends
    # as interrupted isn't known to have been the compaction: the /compact is
    # unsettled again, and Codex is asked once more which turn runs. By the
    # time Codex says the replaced turn ended, the compaction is its turn. A
    # Stop already sent isn't carried over: Codex 0.130 on refuse a Stop for
    # the replaced turn naming the compaction's, which the Stop then goes to
    # (see STOP_ELSEWHERE); 0.96 to 0.120 stop whatever turn runs; and one
    # that stopped the compaction itself mustn't stop the turn Codex starts
    # next for work waiting, such as a sub-agent's mail (abort_all_tasks,
    # then maybe_start_turn_for_pending_work: core/src/tasks/mod.rs:510-512
    # at 0.140, :504-506 at 0.147, :762-764 at 0.178).
    compacted = {}
    # A /compact an error ended the wait for while its probe was unanswered
    # -> a Stop is meant for it: on Codex 0.148 and later the probe's answer,
    # after the compaction is set up, says whether one runs, which the Stop
    # then stops.
    released = {}
    # A probe's request id -> the start its answer settles: a /compact's, or
    # its own, asked for when Codex refused a message (which turn refused it).
    probes = {}
    queue = []     # messages (and /compact) sent while a turn starts or runs: the next turns'
    asked = {}     # a start's request id -> (text, images): a refused message goes back
    closing = [False]  # the session is ending: no more turns
    # running, finished, interrupted, unstarted, starts, compacted, released, probes, queue, asked and closing
    # are changed by the reader (Codex's answers and events), by the person's
    # messages and Stops, on two threads (a timer only reads starts): each
    # change is under queue_lock, so a message sent as a turn ends is either
    # started at once or queued before the reader looks for the next one.
    # Never held while writing to Codex, nor with asks_lock.
    queue_lock = threading.Lock()
    settings = {"model": model, "effort": effort}
    changes = {}   # a proposed change's item id -> the files it touches
    first = [True]
    refused = [None]  # why Codex wouldn't start or resume the thread
    others = {}    # other threads' turns in progress (its sub-agents) -> since
    doing = Doing(h)  # what it's doing, for the chat
    agent_names = {}  # a sub-agent's thread -> what it was asked (collabAgentToolCall's prompt)
    texts = {}     # Codex's request id -> what it's asking and when, for the state (the ones it waits on)
    said_last = [None]  # its latest answer in this thread
    # asks and texts are used by the reader and by the person's answers, on
    # two threads: each use is under asks_lock, and so is writing them into
    # the state. Never held while writing to Codex.
    asks_lock = threading.Lock()

    def asking(**fields):
        """The questions it's waiting on into the state, oldest first, with `fields`. Under asks_lock."""
        h.set(asks=[dict(texts[rid], id=rid) for rid in asks if rid in texts], **fields)

    def own_turn():
        """A turn holds the queue: one runs, or one asked for isn't settled. Under queue_lock."""
        return bool(running or starts)

    def now():
        """What it's doing: waiting while it lists a question, else working
        while a turn runs or one asked for isn't settled, else idle. Under asks_lock."""
        return "waiting" if texts else "working" if own_turn() else "idle"

    def withdraw(ended):
        """A turn's end withdraws the questions that turn asked, whichever
        thread's turn it is: Codex may never say so (serverRequest/resolved).
        One it didn't tie to a turn stays answerable (an MCP server's
        question may outlive the turn). True when any went. Under asks_lock."""
        gone = [rid for rid, (_, asked_in) in asks.items() if rid in texts and asked_in == ended]
        for rid in gone:
            del asks[rid], texts[rid]
            h.emit("asked", id=rid, cancelled=True)
        return bool(gone)

    def busy(**fields):
        """A turn of its own runs: working, or waiting while it lists a question
        (a sub-agent's, say). Not under asks_lock: it takes it."""
        with asks_lock:
            h.set(state="waiting" if texts else "working", **fields)

    def queued():
        """The messages waiting for a turn, into the state. Takes queue_lock."""
        with queue_lock:
            h.emit("queue", texts=[t for t, _ in queue])
            h.set(queued=len(queue))

    def write(obj):
        to_agent(h, p, out_lock, obj)

    seq_lock = threading.Lock()

    def new_id():
        with seq_lock:
            seq[0] += 1
            return seq[0]

    def request(method, params, what=None, rid=None):
        rid = rid or new_id()
        pending[rid] = what or method
        write({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})

    rechecks = [0]

    def mcp_params():
        params = {"detail": "toolsAndAuthOnly"}
        if thread[0]:
            params["threadId"] = thread[0]
        return params

    def start_turn(rid, text, images=()):
        inputs = [{"type": "text", "text": text}] if text else []
        params = {"threadId": thread[0], "input": inputs + [{"type": "localImage", "path": i} for i in images]}
        if settings["model"]:
            params["model"] = settings["model"]
        if settings["effort"]:
            params["effort"] = settings["effort"]
        # Working before it's asked for: a turn that ends at once then ends here
        # too. New work, even a message queued before the person stopped the last.
        busy(stopped=False)
        request("turn/start", params, rid=rid)

    def start(rid, text, images=()):
        """A turn of its own for what the person sent, as request `rid`: /compact's, or the message's."""
        # Its answer is its own: none until it says one.
        said_last[0] = None
        if text == COMPACT:
            busy()
            request("thread/compact/start", {"threadId": thread[0]}, rid=rid)
            with queue_lock:
                probe = next(pid for pid, settles in probes.items() if settles == rid)
            ask_turn(probe)
            later(COMPACT_ANSWER_SECS, lambda: unanswered(rid))
        else:
            start_turn(rid, text, images)

    def begin(text, images):
        """A start of its own for `text`, asked for now: its request id (and
        its probe's, for /compact). Under queue_lock, with nothing holding the queue."""
        rid = new_id()
        starts.append({"rid": rid, "stop": False})
        asked[rid] = (text, images)
        if text == COMPACT:
            probes[new_id()] = rid
        return rid

    def ask_turn(probe):
        """The probe `probe`: which turn Codex runs, if any (STEER_PROBE)."""
        request("turn/steer", {"threadId": thread[0], "expectedTurnId": STEER_PROBE, "input": []}, "probe", rid=probe)

    def unsettled(rid):
        """The start `rid` if Codex hasn't settled it, else None. Under queue_lock."""
        return next((st for st in starts if st["rid"] == rid), None)

    def is_message(rid):
        """The start `rid` is a message's, not /compact's. Under queue_lock."""
        return rid in asked and asked[rid][0] != COMPACT

    def compacting():
        """The starts Codex hasn't settled that aren't a message's: a /compact's,
        or a probe's for a refused message. While there are any, no turn is
        known to run: the next turn Codex says started settles them. Under queue_lock."""
        return [st["rid"] for st in starts if st["rid"] is not None and not is_message(st["rid"])]

    def settle(rid, turn_id):
        """Codex settled the start `rid`: its turn is `turn_id`, or it has
        none. The turns to stop now (a Stop pressed before). Takes queue_lock."""
        with queue_lock:
            message = is_message(rid)
            compact = asked.pop(rid, ("",))[0] == COMPACT
            st = unsettled(rid)
            if st is None:
                return []
            starts.remove(st)
            if not turn_id or turn_id in finished:
                return []
            if compact:
                compacted[turn_id] = {"rid": rid, "again": st.get("again", False)}
            if turn_id not in running:
                running.append(turn_id)
                if message:
                    # Its Stop waits for its turn to start (or another's).
                    unstarted[turn_id] = {"stop": st["stop"], "late": False}
                    return []
            if st["stop"] and turn_id not in interrupted:
                interrupted.add(turn_id)
                return [turn_id]
            return []

    def unanswered(rid):
        """COMPACT_ANSWER_SECS after the /compact `rid`: if Codex still hasn't
        started it or said it won't, what the person sends waits, so say so."""
        with queue_lock:
            stuck = unsettled(rid) is not None
        if stuck:
            h.emit("error", text="Codex hasn't started or refused /compact yet. Until it does, what you send in "
                   "this session waits, a Stop too. If it stays stuck, restarting the session (at the top of the "
                   "chat) ends it, but messages still waiting then aren't sent: copy them first.")

    def next_turn():
        """The oldest queued message's turn, once nothing holds the queue.
        The queue is written first, so a refusal's put-back comes after it."""
        with queue_lock:
            if not queue or own_turn() or thread[0] is None or closing[0]:
                return
            text, images = queue.pop(0)
            rid = begin(text, images)
        queued()
        start(rid, text, images)

    def steer():
        """The person's Send now: the queued messages (not /compact) go into
        the turn that runs (turn/steer, which Codex takes at its next step,
        as a message typed in its terminal during a turn), oldest first.
        Each that Codex refuses goes back to the head of the queue
        (steered). None when no turn runs that a message can go into: the
        queue then waits for the turn's end, as before. Takes queue_lock."""
        with queue_lock:
            turn_id = running[-1] if running and not starts and not unstarted else None
            if turn_id is None:
                return None
            going = [q for q in queue if q[0] != COMPACT]
            queue[:] = [q for q in queue if q[0] == COMPACT]
        queued()
        for text, images in going:
            inputs = [{"type": "text", "text": text}] if text else []
            request("turn/steer", {"threadId": thread[0], "expectedTurnId": turn_id,
                                   "input": inputs + [{"type": "localImage", "path": i} for i in images]}, ("steer", (text, images)))
        return len(going)

    def steered(sent, m):
        """Codex's answer to a steer: taken, or refused (the turn ended, or
        can't take input), when the message goes back to wait for its turn."""
        if "error" not in m:
            return
        with queue_lock:
            queue.insert(0, sent)
        queued()
        next_turn()

    def interrupt(turn_id, what=None):
        request("turn/interrupt", {"threadId": thread[0], "turnId": turn_id}, what)

    def stop_elsewhere(error):
        """Codex refused a Stop for a turn that settled a /compact, naming
        the turn that runs: the compaction, which replaced it (see
        compacted). The Stop goes to that turn, once (not again for a second
        Stop, nor once it has ended), and the refusal isn't shown: returns
        whether it was such a refusal. The caller passes no follow-up Stop's
        (FOLLOW_UP_INTERRUPT): its first ask may have stopped the compaction
        already. Takes queue_lock."""
        words = STOP_ELSEWHERE.search(str(error.get("message")))
        with queue_lock:
            gone, runs = words.groups() if words else (None, None)
            replaced = gone in compacted
            onward = replaced and runs not in interrupted and runs not in finished
            if onward:
                interrupted.add(runs)
        if onward:
            interrupt(runs)
        return replaced

    def interrupt_unnamed():
        """A Stop for a turn Codex runs and hasn't named (a /compact's on a
        Codex without turn/steer): Codex is asked to stop the turn that runs,
        whatever its id (STEER_PROBE). Codex 0.96 to 0.120 stop it, as they
        don't read the id (turn_interrupt in codex_message_processor.rs at
        0.96, 0.110 and 0.120); 0.96 to 0.107 never name a compaction's turn,
        so only this stops it. One that reads the id (0.130 on) answers with
        an error, which isn't shown, and the Stop waits for the turn's name;
        or, if its core runs the turn and the app-server hasn't noted it yet,
        stops it (turn_interrupt_inner, turn_processor.rs:1258-1273 at 0.140)."""
        request("turn/interrupt", {"threadId": thread[0], "turnId": STEER_PROBE}, UNNAMED_INTERRUPT)

    def named(turn_id, rid):
        """Codex named the turn of the start `rid` (`turn_id`), or said it has none: what follows."""
        for stopping in settle(rid, turn_id):
            interrupt(stopping)
        with asks_lock:
            h.set(state=now())
        next_turn()

    def put_back(rid, error):
        """Codex refused the turn/start `rid` because the turn it runs can't
        be steered (a compaction's). The message goes back at the head of the
        queue until that turn ends, and a Stop pressed for it goes to that
        turn. If no turn is known to run, Codex is asked which one does: a
        start whose probe settles it. True when it went back. Takes queue_lock."""
        if NOT_STEERABLE not in json.dumps(error).lower():
            return False
        with queue_lock:
            sent = asked.pop(rid, None)
            st = unsettled(rid)
            if sent is None or st is None:
                return False
            starts.remove(st)
            queue.insert(0, sent)
            stopping = [turn_id for turn_id in running if turn_id not in interrupted] if st["stop"] else []
            interrupted.update(stopping)
            probe = None
            if not running:
                probe = new_id()
                starts.append({"rid": probe, "stop": st["stop"]})
                probes[probe] = probe
        queued()
        for turn_id in stopping:
            interrupt(turn_id)
        if probe is not None:
            ask_turn(probe)
        return True

    def not_started(rid):
        """Codex refused the start `rid`: no turn for it, nor for a Stop pressed for it. Takes queue_lock."""
        with queue_lock:
            asked.pop(rid, None)
            st = unsettled(rid)
            if st is not None:
                starts.remove(st)

    def probed(probe, m):
        """Codex's answer to a probe: the turn it runs, or none. An answer
        this helper doesn't know (a Codex without turn/steer) says nothing,
        and such a Codex may take a message into a compaction, where it's
        lost (0.96 to 0.119). So the start's turn is the next turn Codex
        names or ends (nothing runs while it's unsettled), and a Stop
        pressed before then asks Codex to stop the
        turn that runs (interrupt_unnamed). "None" for a /compact settles
        nothing (see starts), unless its turn is asked for again: then the
        turn its Stop stopped may have been the compaction, and an unknown
        answer settles it too, since that Codex can't say. A Stop kept
        for a /compact an error released (released) stops the turn found."""
        with queue_lock:
            rid = probes.pop(probe, None)
            st = unsettled(rid)
            words = str((m.get("error") or {}).get("message") or "")
            found = STEER_FOUND.search(words)
            turn_id = found.group(1) if found else None
            placeholder = stop_unnamed = False
            held = STEER_NONE in words and asked.get(rid, ("",))[0] == COMPACT and not (st or {}).get("again")
            if st is not None and not found and STEER_NONE not in words and not st.get("again"):
                asked.pop(rid, None)
                st["rid"] = None
                placeholder, stop_unnamed = True, st["stop"]
                st["unnamed"] = stop_unnamed
            kept = released.pop(rid, False) and found and turn_id not in finished and turn_id not in interrupted
            if kept:
                interrupted.add(turn_id)
        if stop_unnamed:
            interrupt_unnamed()
        if kept:
            interrupt(turn_id)
        if rid is not None and not placeholder and not held:
            named(turn_id, rid)

    def read():
        for line in p.stdout:
            try:
                m = json.loads(line)
            except ValueError:
                continue
            doing.heard_now()
            method = m.get("method")
            if "id" in m and method:  # Codex asks us
                if method in CODEX_ASKS:
                    par = dict(m.get("params") or {})
                    # A change to files: which ones, from the item that proposed it.
                    if CODEX_ASKS[method] == "Edit" and par.get("itemId") in changes:
                        par["files"] = changes[par["itemId"]]
                    # A question it goes on without an answer to isn't blocking.
                    blocking = not (method == "item/tool/requestUserInput" and par.get("isBlocking") is False)
                    with asks_lock:
                        asks[m["id"]] = (method, par.get("turnId"))
                        h.emit("ask", id=m["id"], tool=CODEX_ASKS[method], kind=method, input=par,
                               reason=par.get("reason"), blocking=blocking)
                        if blocking:
                            texts[m["id"]] = {"text": ask_text(CODEX_ASKS[method], par, par.get("reason")), "at": int(time.time() * 1000),
                                              "kind": ask_kind(CODEX_ASKS[method])}
                            asking(state="waiting")
                else:
                    write({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": "not supported by Sheepy"}})
                continue
            if "id" in m:  # an answer to us
                what = pending.pop(m["id"], None)
                if "error" in m and what in ("mcp", "mcp_reload"):
                    h.emit("mcp", error=(m["error"] or {}).get("message") or "Codex refused it")
                    continue
                if what == "probe":
                    probed(m["id"], m)
                    continue
                if isinstance(what, tuple) and what[0] == "steer":
                    steered(what[1], m)
                    continue
                if what == UNNAMED_INTERRUPT:
                    continue
                if what == FOLLOW_UP_INTERRUPT and NO_TURN_TO_INTERRUPT in str((m.get("error") or {}).get("message")):
                    continue
                if what == "turn/interrupt" and "error" in m and stop_elsewhere(m["error"] or {}):
                    continue
                if "error" in m:
                    text = (m["error"] or {}).get("message") or "Codex refused %s" % what
                    # A message refused only while a turn runs waits for it, unsaid.
                    went_back = what == "turn/start" and put_back(m["id"], m["error"] or {})
                    if not went_back:
                        h.emit("error", text=text)
                    if what in ("turn/start", "thread/compact/start"):
                        # A turn it won't start: what it's doing without it,
                        # and the next queued message's turn.
                        if not went_back:
                            not_started(m["id"])
                        with asks_lock:
                            h.set(state=now())
                        next_turn()
                    # Without these there's no conversation: this helper is done.
                    if what in ("initialize", "thread"):
                        refused[0] = text
                    continue
                res = m.get("result") or {}
                if what == "initialize":
                    write({"jsonrpc": "2.0", "method": "initialized"})
                    if resume and fork:
                        # A new thread with the conversation so far, its own id at once.
                        # From a turn in it: the conversation through that turn only.
                        params = {"threadId": resume, "cwd": cwd}
                        if fork_at:
                            params["lastTurnId"] = fork_at
                        request("thread/fork", params, "thread")
                    elif resume:
                        request("thread/resume", {"threadId": resume, "cwd": cwd}, "thread")
                    else:
                        request("thread/start", {"cwd": cwd}, "thread")
                elif what == "thread":
                    t = res.get("thread") or {}
                    thread[0] = t.get("id")
                    settings["model"] = settings["model"] or res.get("model")
                    h.set(session=t.get("id"), log=t.get("path"), model=res.get("model"),
                          effort=settings["effort"] or res.get("reasoningEffort"), title=t.get("name"), state="idle",
                          ready_ms=since_start())
                    h.emit("ready", session=t.get("id"), log=t.get("path"), model=res.get("model"),
                           effort=res.get("reasoningEffort"), mode=res.get("approvalPolicy"))
                    h.emit("session", session=t.get("id"), log=t.get("path"), model=res.get("model"))
                    # A new thread's name from the start (Codex keeps it with the thread).
                    if name and (not resume or fork) and t.get("id") and (fork or not t.get("name")):
                        h.set(title=name, named=True)
                        request("thread/name/set", {"threadId": t["id"], "name": name}, "name")
                    # Its MCP servers asked for on their own, so /mcp shows them at once.
                    request("mcpServerStatus/list", mcp_params(), "mcp")
                    next_turn()
                elif what == "mcp":
                    servers = mcp_codex(res.get("data"))
                    h.emit("mcp", servers=servers)
                    if any(sv["status"] == "starting" for sv in servers) and rechecks[0] < MCP_RECHECKS:
                        rechecks[0] += 1
                        later(MCP_RECHECK_SECS, lambda: request("mcpServerStatus/list", mcp_params(), "mcp"))
                elif what == "mcp_reload":
                    request("mcpServerStatus/list", mcp_params(), "mcp")
                elif what == "turn/start":
                    named((res.get("turn") or {}).get("id"), m["id"])
                continue
            par = m.get("params") or {}
            if method == "item/completed" and (par.get("item") or {}).get("type") == "agentMessage" \
                    and par.get("threadId") in (None, thread[0]):
                said_last[0] = (par.get("item") or {}).get("text") or said_last[0]
            if method == "item/started" and ((par.get("item") or {}).get("type") == "fileChange"):
                it = par["item"]
                changes[it.get("id")] = [c.get("path") for c in it.get("changes") or [] if c.get("path")]
            if method in ("item/started", "item/completed") and par.get("threadId") in (None, thread[0]):
                it = par.get("item") or {}
                if it.get("type") == "collabAgentToolCall":
                    for tid in it.get("receiverThreadIds") or []:
                        agent_names.setdefault(tid, clip(it.get("prompt") or "", 120) or None)
                step = codex_step(it)
                if step and method == "item/started":
                    doing.step(it.get("id"), *step)
                elif method == "item/completed":
                    doing.done(it.get("id"))
            if method == "thread/tokenUsage/updated" and par.get("threadId") in (None, thread[0]):
                # How full its context is: what its latest request held, of
                # the window it can use (Codex's own numbers). Where it
                # compacts isn't said: the window works that out (lib/doing.js).
                # After a compaction Codex counts what it kept and says so
                # here too (recompute_token_usage, codex-rs/core/src/session).
                usage = par.get("tokenUsage") or {}
                last = usage.get("last") or {}
                if isinstance(last.get("totalTokens"), int):
                    doing.set_context(used=last["totalTokens"], max=usage.get("modelContextWindow"))
            # Another thread's turn: one of its sub-agents at work, not this one.
            if method in ("turn/started", "turn/completed") and par.get("threadId") and thread[0] and par["threadId"] != thread[0]:
                if method == "turn/started":
                    others[par["threadId"]] = int(time.time() * 1000)
                    doing.task(par["threadId"], "agent", agent_names.get(par["threadId"]))
                else:
                    others.pop(par["threadId"], None)
                    status = (par.get("turn") or {}).get("status")
                    doing.task_end(par["threadId"], "failed" if status == "failed" else "stopped" if status == "interrupted" else "done")
                with asks_lock:
                    fields = {}
                    # Its questions go with its turn, as the main turn's do.
                    if method == "turn/completed" and withdraw((par.get("turn") or {}).get("id")):
                        fields["state"] = now()
                    asking(background=[{"kind": "agent", "since": at} for at in others.values()], **fields)
                continue
            if method == "turn/started":
                turn_id = (par.get("turn") or {}).get("id")
                with queue_lock:
                    if turn_id and turn_id not in finished and turn_id not in running:
                        running.append(turn_id)
                    # The turn that refused a message, named.
                    unknown = next((st for st in starts if st["rid"] is None), None)
                    if unknown is not None:
                        starts.remove(unknown)
                    stops = unknown is not None and unknown["stop"]
                    # A /compact's turn (Codex runs one at a time, and nothing
                    # else of the helper's was sent), or one Codex started on
                    # its own that the /compact replaces (see compacted): it
                    # settles that start.
                    compaction = compacting()
                    own = unstarted.pop(turn_id, None)
                    for gone in [t for t, u in unstarted.items() if u["late"]]:
                        del unstarted[gone]
                    if own is not None:
                        stops = stops or own["stop"]
                    else:
                        # Another turn: one that takes a message still
                        # unstarted, so a Stop for it goes here.
                        for u in unstarted.values():
                            stops = stops or u["stop"]
                            u["stop"] = False
                    stopping = turn_id if stops and turn_id not in interrupted else None
                    if stopping:
                        interrupted.add(stopping)
                    # The Stop asked Codex to stop it before it was named, which may have.
                    follow_up = unknown is not None and unknown.get("unnamed")
                if stopping:
                    interrupt(stopping, FOLLOW_UP_INTERRUPT if follow_up else None)
                for rid in compaction:
                    named(turn_id, rid)
                busy()
            elif method == "turn/completed":
                doing.turn_over()
                t = par.get("turn") or {}
                # A turn is over, even one Codex never named (the one that
                # refused a message), and a /compact's start, or a probe's,
                # has none now. A message's start still waits for its answer.
                # Not a /compact's that a turn ending as interrupted leaves
                # unsure (see compacted): Codex is asked again which turn runs.
                with queue_lock:
                    turn_id = t.get("id")
                    replaced = t.get("status") == "interrupted"
                    over = [] if replaced else compacting()
                    again = compacted.get(turn_id) if replaced else None
                    if not replaced:
                        compacted.pop(turn_id, None)
                    if again is not None:
                        # Not the compaction, or it was, and a Stop from here
                        # (now or for this /compact before) may have stopped it.
                        starts.append({"rid": again["rid"], "stop": False, "again": again["again"] or turn_id in interrupted})
                        asked[again["rid"]] = (COMPACT, ())
                    reprobe = []
                    for rid in compacting() if replaced else []:
                        if rid not in probes.values():
                            reprobe.append(new_id())
                            probes[reprobe[-1]] = rid
                    if turn_id in running:
                        running.remove(turn_id)
                    else:
                        starts[:] = [st for st in starts if st["rid"] is not None]
                    if turn_id:
                        finished.add(turn_id)
                    unstarted.pop(turn_id, None)
                    # A message still unstarted ran within this turn, or
                    # starts next: it no longer holds the queue, and the next
                    # turn that starts forgets it.
                    for gone, u in unstarted.items():
                        u["late"] = True
                        if gone in running:
                            running.remove(gone)
                if t.get("status") == "failed":
                    why = ((t.get("error") or {}).get("message")) or "the turn failed"
                    h.emit("error", text=why)
                    h.set(failed={"at": int(time.time() * 1000), "text": clip(why)})
                else:
                    # The latest turn's, as for Claude Code: a later turn that ends well has none.
                    h.set(failed=None)
                if t.get("status") == "interrupted":
                    h.set(stopped=True)
                with asks_lock:
                    # The questions this turn asked go with it; a sub-agent's
                    # still waits, and so does one with no turn.
                    withdraw(t.get("id"))
                    asking(state=now(), turns=h.state.get("turns", 0) + 1, reply=first_line(said_last[0]))
                for rid in over:
                    named(None, rid)
                for pid in reprobe:
                    ask_turn(pid)
                next_turn()
            elif method == "serverRequest/resolved":
                # A question settled without an answer from here (withdrawn, or the turn ended).
                rid = par.get("requestId")
                with asks_lock:
                    if rid in asks:
                        asks.pop(rid, None)
                        texts.pop(rid, None)
                        h.emit("asked", id=rid, cancelled=True)
                        settled = h.state["state"] == "waiting" and not texts
                        asking(**({"state": now()} if settled else {}))
            elif method == "thread/name/updated":
                # Codex's own name, or one typed in another client: the person's only if it's the one they gave here.
                new = par.get("threadName") or par.get("name")
                h.set(title=new, named=bool(name) and new == name)
            elif method == "error" and not par.get("willRetry"):
                # One it retries on its own isn't one yet.
                h.emit("error", text=((par.get("error") or {}).get("message")) or "Codex hit an error")
                with queue_lock:
                    # On this thread while a /compact is unsettled, so no turn's:
                    # a /compact Codex won't run (see starts). Its Stop goes with
                    # it, unless its probe is unanswered (see released).
                    rejected = compacting() if par.get("threadId") == thread[0] else []
                    for rid in rejected:
                        st = unsettled(rid)
                        if rid in probes.values() and asked.get(rid, ("",))[0] == COMPACT:
                            released[rid] = st["stop"]
                for rid in rejected:
                    named(None, rid)
        h.emit("exit", code=p.wait())

    said = [None]  # its latest line on stderr: why, when it quits as it starts

    def errors():
        for line in p.stderr:
            line = line.strip()
            if line:
                said[0] = line[:500]
                h.emit("notice", text=line[:500])

    reading = threading.Thread(target=read, daemon=True)
    reading.start()
    heard = threading.Thread(target=errors, daemon=True)
    heard.start()
    request("initialize", {"clientInfo": {"name": "sheepy", "version": "1"}})
    h.set(state="starting", session=None if fork else resume, fork=resume if fork else None,
          fork_at=fork_at if fork else None, model=model, effort=effort)
    say("Sheepy runs Codex here%s. Open it in a terminal from Sheepy to use it here." % (" (thread %s)" % resume if resume else ""))

    # Codex quitting, or refusing the thread, is noticed at once.
    for cmd in h.commands(alive=lambda: p.poll() is None and not refused[0]):
        if p.poll() is not None:
            break
        c = cmd.get("c")
        try:
            if c == "send":
                text = cmd.get("text") or ""
                # Codex's slash commands aren't words to it here: its own requests, or said.
                if text.startswith("/"):
                    name = text.split()[0]
                    # Before the thread is ready it waits, as a message does.
                    if name != COMPACT:
                        h.emit("error", text="Codex's %s isn't available in Sheepy's chat: open the session in a terminal to use it." % name)
                        continue
                    # A turn of its own, so it starts or waits as a message does.
                    text, images = COMPACT, []
                else:
                    images = save_images(h.dir, cmd.get("images"))
                    if first[0] and not h.state.get("title") and text:
                        h.set(title=short(text))
                    first[0] = False
                    doing.forget_finished()
                    h.set(input_at=int(time.time() * 1000), stopped=False, failed=None)
                with queue_lock:
                    start_now = thread[0] is not None and not queue and not own_turn()
                    if start_now:
                        rid = begin(text, images)
                    else:
                        queue.append((text, images))
                if start_now:
                    start(rid, text, images)
                else:
                    queued()
            elif c == "answer":
                rid = cmd.get("id")
                with asks_lock:
                    method, _ = asks.pop(rid, (None, None))
                    if method is not None:
                        texts.pop(rid, None)
                        h.emit("asked", id=rid, behavior=cmd.get("behavior"))
                        asking(state=now(), input_at=int(time.time() * 1000))
                if method is None:
                    h.emit("error", text="that question was already answered")
                    continue
                if cmd.get("result") is not None:
                    result = cmd["result"]
                elif method in ("execCommandApproval", "applyPatchApproval"):
                    result = {"decision": "approved" if cmd.get("behavior") == "allow" else "denied"}
                else:
                    result = {"decision": cmd.get("decision") or ("accept" if cmd.get("behavior") == "allow" else "decline")}
                write({"jsonrpc": "2.0", "id": rid, "result": result})
            elif c == "interrupt":
                # The turns that run stop now; a start Codex hasn't settled
                # keeps the Stop, for its turn once Codex names it (a
                # /compact's once it starts), and so do a turn not yet started
                # and a /compact an error released whose probe is unanswered.
                with queue_lock:
                    # Not a turn Codex hasn't said started: it may never.
                    stopping = [turn_id for turn_id in running if turn_id not in unstarted]
                    interrupted.update(stopping)
                    for st in starts:
                        st["stop"] = True
                    for u in unstarted.values():
                        u["stop"] = True
                    for rid in released:
                        released[rid] = True
                    stopped = bool(stopping or starts or unstarted or released)
                    unnamed = not running and any(st["rid"] is None for st in starts)
                    for st in starts:
                        if unnamed and st["rid"] is None:
                            st["unnamed"] = True
                if stopped:
                    h.set(stopped=True)
                for turn_id in stopping:
                    interrupt(turn_id)
                if unnamed:
                    interrupt_unnamed()
            elif c == "steer":
                if steer() is None:
                    h.emit("notice", text="Codex isn't running a turn your messages can go into: they go when it's ready", **{"from": "helper"})
            elif c == "model":
                settings["model"] = cmd.get("model")
                h.set(model=cmd.get("model"))
            elif c == "effort":
                settings["effort"] = cmd.get("effort")
                h.set(effort=cmd.get("effort"))
            elif c == "mcp":
                rechecks[0] = 0
                request("mcpServerStatus/list", mcp_params(), "mcp")
            elif c == "mcp_reconnect":
                rechecks[0] = 0
                # Codex reloads its servers all together.
                request("config/mcpServer/reload", None, "mcp_reload")
            elif c == "stop":
                break
            elif c == "begin":
                # A held start's, again (Sheepy said it twice): it has begun.
                pass
            else:
                h.emit("error", text="unknown command %r" % c)
        except (BrokenPipeError, OSError) as e:
            h.emit("error", text="Codex stopped taking input: %s" % e)
            break
    # No turn starts once it's ending: a turn's end or an answer finds the queue closed.
    with queue_lock:
        closing[0] = True
    stop(p)
    # All it said and sent, before saying why it ended.
    heard.join(2)
    reading.join(2)
    h.exited(**ended(h, p, refused[0] or said[0]))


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
    lists, so ~/.toolbox/bin and the rest of the shell's PATH were never read)."""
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
# Why a held start ends when its agent isn't signed in there, and what to do.
NOT_SIGNED_IN = {"claude": "Claude Code isn't signed in there: run `claude auth login` there",
                 "codex": "Codex isn't signed in there: run `codex login` there"}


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


def signed_in(agent, program, cwd):
    """Whether `agent`, at `program`, is signed in there: "yes", "no", or
    "unknown" when it can't be told (an answer Sheepy doesn't know, or none
    in time). Claude Code's `auth status` prints JSON and exits 0 when signed
    in, 1 when not (code.claude.com/docs/en/cli-reference); Codex's `login
    status` exits 0 when signed in, and says "Not logged in" when not."""
    if agent == "claude":
        code, out, _ = run_check([program, "auth", "status"], cwd)
        if code == 0:
            return "yes"
        try:
            said = json.loads(out)
        except ValueError:
            said = None
        return "no" if code == 1 and isinstance(said, dict) and said.get("loggedIn") is False else "unknown"
    code, out, err = run_check([program, "login", "status"], cwd)
    if code == 0:
        return "yes"
    return "no" if "not logged in" in (out + err).lower() else "unknown"


def hold(h, agent, program, cwd):
    """A held start (`--hold 1`): checks that its agent's program runs and
    is signed in, then says "held" and waits until Sheepy says begin or
    stop, or HOLD_SECS pass. Returns None when told to begin: the agent
    starts now, as it would have without --hold. Else the helper has ended
    (its state "exited", with why), its agent never started, and it returns
    the exit code: 1 when the agent can't start there (its program won't
    run, or isn't signed in), 0 when the move was called off or nothing
    came to start it (an end of its own, not a failure)."""
    why = cant_run(program, cwd)
    signin = None if why else signed_in(agent, program, cwd)
    if signin == "no":
        why = NOT_SIGNED_IN[agent]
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
    if len(argv) < 4 or argv[1] not in ("claude", "codex"):
        sys.stderr.write("usage: sheepy_agent.py <dir> claude|codex <cwd> <program> [--resume id [--fork 1 [--fork-at p]]] [--model m] [--effort e] [--name n] [--hold 1]\n")
        return 2
    folder, agent, cwd, program = argv[0], argv[1], argv[2], argv[3]
    opts = {"--resume": None, "--fork": None, "--fork-at": None, "--model": None, "--effort": None, "--name": None,
            "--hold": None}
    rest = argv[4:]
    for i in range(0, len(rest) - 1, 2):
        if rest[i] in opts:
            opts[rest[i]] = rest[i + 1] or None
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
    fork = bool(opts["--resume"] and opts["--fork"] == "1")
    try:
        if opts["--hold"] == "1":
            code = hold(h, agent, program, os.path.expanduser(cwd))
            if code is not None:
                return code
        (run_claude if agent == "claude" else run_codex)(h, os.path.expanduser(cwd), program,
                                                          opts["--resume"], opts["--model"], opts["--effort"], opts["--name"],
                                                          fork=fork, fork_at=opts["--fork-at"] if fork else None)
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


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
