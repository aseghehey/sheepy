# Claude Code, in Sheepy's chat (part of the helper: sheepy_agent.py). It
# runs `claude -p` with its stream-json control protocol, the one its Agent
# SDK speaks.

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


def claude_log(session):
    hits = glob.glob(os.path.expanduser("~/.claude/projects/*/%s.jsonl" % session))
    return hits[0] if hits else None


def log_agent(log):
    """The agent a Claude Code log's conversation runs as: its latest
    agent-setting record (Claude Code writes one as a session with --agent
    starts, and again as it ends); None for none."""
    agent = None
    try:
        with open(log) as f:
            for line in f:
                if '"agent-setting"' not in line:
                    continue
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                if d.get("type") == "agent-setting" and isinstance(d.get("agentSetting"), str):
                    agent = d["agentSetting"].strip() or None
    except (OSError, TypeError):
        pass
    return agent


# Why a session doesn't start when Claude Code has no agent of the name it
# runs as (it would start without one, saying nothing, in stream-json mode).
AGENT_GONE = "Claude Code has no agent \u2018%s\u2019 here (it was removed or renamed)"


def agent_listed(name, listed):
    """Whether Claude Code's agents (its initialize answer's `agents`) have
    `name`: as listed, or a plugin's agent by its own name, as `claude
    --agent` takes it too. True when it doesn't say (an older one)."""
    if not isinstance(listed, list):
        return True
    names = [a.get("name") for a in listed if isinstance(a, dict) and isinstance(a.get("name"), str)]
    return name in names or any(n.endswith(":" + name) for n in names)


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


class ClaudeRunner(Runner):
    """Claude Code, through its stream-json control protocol."""

    NAME = "Claude Code"
    SIGN_IN = "claude auth login"
    TAKES_AGENTS = True

    def __init__(self, h, plan):
        # The agent it runs as: the one asked for, else the one its
        # conversation (a fork's, the one it's forked from) ran as, so a
        # session started again any way keeps it.
        agent_name = plan.agent_name
        if not agent_name and plan.resume:
            agent_name = log_agent(claude_log(plan.resume))
        super().__init__(h, plan._replace(agent_name=agent_name if plausible_agent(agent_name) else None))
        # Its agent missing: why it stopped (it never took a message).
        self.agent_gone = None
        self.init = None  # our first request's id
        self.frozen = None  # a fork's conversation as it was when this started
        # Our requests whose answer matters, waiting for it: request id -> (what,
        # its MCP server or model).
        self.pending = {}
        self.says_state = False  # it sends session_state_changed (older ones don't)
        # The person stopped this turn: Claude Code ends it as an error
        # (error_during_execution), which isn't one to show them. Once only: the
        # turn's end, or the person's next message, clears it.
        self.interrupting = False
        # A turn runs: from the person's message, or the `init` Claude Code says as
        # each turn starts, to its result. Its own turns too: once its sub-agents
        # are done it starts one with `init` alone (no `running`: it never said
        # idle). A Stop between turns stops no turn, so it hides no error.
        self.in_turn = False
        # The session's title: whether it's the person's, one has been asked
        # for, and none is looked for any more.
        self.named = self.title_asked = self.titled = False
        # What it's doing, for the chat (Doing). How full its context is comes
        # from Claude Code itself (get_context_usage, the numbers its /context
        # shows: tokens used, its window, where it compacts), asked when it's
        # ready, as each turn ends and after a compaction: it takes a few seconds
        # (about 4 s, measured with Claude Code 2.1.358), so not at every step.
        # Between those, each reply's usage says how much it has used.
        self.doing = Doing(h)
        self.context_asked = False  # one ask at a time: a turn's end and a compaction come together
        self.context_seq = 0  # its own numbers, so the person's requests' ids don't depend on when it asked

    @classmethod
    def signed_in(cls, program, cwd):
        """`claude auth status` prints JSON and exits 0 when signed in, 1 when
        not (code.claude.com/docs/en/cli-reference)."""
        code, out, _ = run_check([program, "auth", "status"], cwd)
        if code == 0:
            return "yes"
        try:
            said = json.loads(out)
        except ValueError:
            said = None
        return "no" if code == 1 and isinstance(said, dict) and said.get("loggedIn") is False else "unknown"

    def argv(self):
        plan = self.plan
        argv = [plan.program, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                "--permission-prompt-tool", "stdio", "--dangerously-skip-permissions"]
        if plan.resume:
            argv += ["--resume", plan.resume]
            # A fork: the same conversation so far, as a new session (Claude Code
            # gives it its own id with the first message; until then it's
            # `fork`, and its log the one it came from).
            if plan.fork:
                argv += ["--fork-session"]
                # Its own name, kept in its own log (else it has its parent's).
                if plan.name:
                    argv += ["--name", plan.name]
                # From a point in it: the conversation through that reply only.
                if plan.fork_at:
                    argv += ["--resume-session-at", plan.fork_at]
                # The conversation as it is now, before Claude Code starts on it.
                self.frozen = fork_point(claude_log(plan.resume), self.h.dir, plan.fork_at, plan.name)
        elif plan.name:
            # Its name from the start, kept in its log as the person's own
            # (as /rename does): it's never renamed from the conversation.
            argv += ["--name", plan.name]
        if plan.model:
            argv += ["--model", plan.model]
        if plan.effort:
            argv += ["--effort", plan.effort]
        if plan.agent_name:
            argv += ["--agent", plan.agent_name]
        return argv

    def env(self):
        """Claude Code says when it's running, waiting on the person, or idle with
        nothing left to do (session_state_changed), as it does for its Agent
        SDK: a turn's end alone isn't that, when sub-agents still run."""
        env = dict(os.environ)
        env.setdefault("CLAUDE_CODE_SDK_READS_SESSION_STATE", "1")
        return env

    def connect(self):
        self.init = self.control("initialize", hooks=None)
        # A fork's name is the one Sheepy gave it, not the log's it came from.
        if self.plan.name and (not self.plan.resume or self.plan.fork):
            self.named = self.titled = True
            self.h.set(title=self.plan.name, named=True)

    def control(self, subtype, track=None, **fields):
        rid = "sheepy-%d" % next(self.ids)
        # Noted before it's sent, so an answer that comes at once is known.
        if track:
            self.pending[rid] = track
        self.write({"type": "control_request", "request_id": rid, "request": dict(fields, subtype=subtype)})
        return rid

    def ask_context(self):
        if not self.context_asked:
            self.context_asked = True
            self.context_seq += 1
            rid = "sheepy-context-%d" % self.context_seq
            self.pending[rid] = ("context", None)
            self.write({"type": "control_request", "request_id": rid, "request": {"subtype": "get_context_usage"}})

    def after_ask(self):
        """Waiting while there are any questions, working again once the last one goes."""
        if self.waiting():
            return {"state": "waiting"}
        return {"state": "working"} if self.h.state["state"] == "waiting" else {}

    # ---- its title

    def name_it(self):
        """The session's title: the person's name for it, else Claude Code's,
        else one made from its first message (once), shown meanwhile cut short."""
        log = self.h.state.get("log")
        if self.named or self.titled or not log:
            return
        named, title, first = log_names(log)
        if named:
            self.named = self.titled = True
            self.h.set(title=named, named=True)
            return
        if title:
            self.titled = True
            self.h.set(title=title)
            return
        if first and not self.h.state.get("title"):
            self.h.set(title=short(first))
        if first and not self.title_asked:
            self.title_asked = True
            threading.Thread(target=self.ask_title, args=(first,), daemon=True).start()

    def ask_title(self, first):
        title = make_title(self.plan.program, self.plan.cwd, first, self.beside)

        def save():
            if title and not self.named:
                self.titled = True
                self.h.set(title=title)
        self.beside.keep(save)

    # ---- what Claude Code says

    def heard(self, message):
        kind = message.get("type")
        if kind == "system":
            self.system(message)
        elif kind == "control_response":
            self.answered(message.get("response") or {})
        elif kind == "control_request":
            self.asked_to(message["request_id"], message.get("request") or {})
        elif kind == "control_cancel_request":
            self.withdraw(message.get("request_id"))
        elif kind in ("assistant", "user", "stream_event"):
            content = (message.get("message") or {}).get("content")
            blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
            if kind == "assistant" and not message.get("parent_tool_use_id"):
                words = [b.get("text") for b in blocks if b.get("type") == "text" and b.get("text")]
                if words:
                    self.said_last = words[-1]
                for b in blocks:
                    if b.get("type") == "tool_use":
                        self.doing.step(b.get("id"), b.get("name"), what_of(b.get("name"), b.get("input")))
                # How much of its context it has used: what this reply was sent.
                u = (message.get("message") or {}).get("usage")
                if isinstance(u, dict):
                    self.doing.set_context(used=sum(u.get(k) or 0 for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")))
            elif kind == "user" and not message.get("parent_tool_use_id"):
                for b in blocks:
                    if b.get("type") == "tool_result":
                        self.doing.done(b.get("tool_use_id"))
            if self.h.state["state"] not in ("working", "waiting"):
                self.h.set(state="working")
        elif kind == "result":
            self.turn_ended(message)

    def system(self, message):
        h, subtype = self.h, message.get("subtype")
        if subtype == "init":
            self.turn_began(message)
        elif subtype == "session_state_changed":
            self.says_state = True
            state = message.get("state")
            if state == "idle":
                self.idle()
            elif state == "running":
                with self.asks_lock:
                    if not self.asks:
                        h.set(state="working")
            # requires_action comes just before the question (can_use_tool),
            # which makes it waiting, and for requests refused below: none
            # is the person's to answer here.
        elif subtype == "background_tasks_changed":
            h.set(background=background_of(message.get("tasks")))
            self.doing.running({x.get("task_id"): (task_kind(x), x.get("description"), x.get("start_time"))
                                for x in message.get("tasks") or [] if isinstance(x, dict) and x.get("task_id")})
        elif subtype == "task_started":
            # A task of the session's own sent to the background (a
            # sub-agent's own tasks and the turn's foreground ones are its steps').
            if message.get("is_backgrounded") and not message.get("owned_by_subagent") and message.get("task_id"):
                self.doing.task(message["task_id"], task_kind(message), message.get("description"))
        elif subtype == "task_progress":
            # What a sub-agent is doing now: its task's, or the step that runs it.
            self.doing.task_now(message.get("task_id"), message.get("description"))
            self.doing.step_now(message.get("tool_use_id"), message.get("description"))
        elif subtype in ("task_updated", "task_notification"):
            status = message.get("status") or (message.get("patch") or {}).get("status")
            if status in TASK_ENDS:
                self.doing.task_end(message.get("task_id"), TASK_ENDS[status], (message.get("patch") or {}).get("end_time"))
        elif subtype == "status":
            # Compacting (/compact, or on its own as its context fills): a
            # step of its own while it lasts.
            if message.get("status") == "compacting":
                self.doing.step("compacting", "Compact", None)
            else:
                self.doing.done("compacting")
        elif subtype == "compact_boundary":
            # Compacted: as full as what it kept (post_tokens, as
            # recorded), at once; then Claude Code's own count.
            self.doing.done("compacting")
            kept = (message.get("compact_metadata") or {}).get("post_tokens")
            if isinstance(kept, int):
                self.doing.set_context(used=kept)
            self.ask_context()

    def turn_began(self, message):
        h = self.h
        # Each turn's answer is its own: none until it says one.
        self.said_last = None
        if not self.in_turn:
            # A turn it starts on its own: new work, not what the person stopped.
            self.in_turn = True
            h.set(stopped=False)
        session = message.get("session_id")
        h.set(session=session, model=message.get("model"), mode=message.get("permissionMode"))
        log = None
        for _ in range(40):
            log = claude_log(session)
            if log:
                break
            time.sleep(0.25)
        h.set(log=log)
        # Claude Code names a new session with its first message.
        h.emit("session", session=session, log=log, model=message.get("model"), mode=message.get("permissionMode"))

    def turn_ended(self, message):
        h = self.h
        self.doing.turn_over()
        self.ask_context()
        stop_asked = self.interrupting and message.get("subtype") == "error_during_execution"
        self.interrupting = False
        self.in_turn = False
        if message.get("is_error") and not stop_asked:
            h.emit("error", text=message.get("result") or message.get("subtype") or "the turn failed")
            h.set(failed={"at": now_ms(), "text": clip(message.get("result") or "Its turn failed")})
        else:
            # `failed` is the latest turn's: one queued behind a failed turn that then
            # ends well, or one the person stopped, has none.
            h.set(failed=None)
        h.set(queued=message.get("queued_turn_count") or 0)
        # A turn's end; idle is when Claude Code says so (more turns
        # follow while its sub-agents run), else, on one that doesn't, now.
        if not self.says_state:
            self.idle()

    def idle(self):
        self.h.set(state="idle", turns=self.h.state.get("turns", 0) + 1, reply=first_line(self.said_last))
        self.name_it()

    def answered(self, r):
        """Claude Code's answer to one of our requests."""
        h, ok = self.h, r.get("subtype") == "success"
        what, about = self.pending.pop(r.get("request_id"), (None, None))
        if what == "context":
            self.context_asked = False
            # Older Claude Code has no get_context_usage: then only the
            # replies' usage says how full it is.
            c = r.get("response") or {}
            if ok and isinstance(c.get("totalTokens"), int):
                self.doing.set_context(used=c["totalTokens"], max=c.get("maxTokens") or c.get("rawMaxTokens"),
                                       threshold=c.get("autoCompactThreshold") if c.get("isAutoCompactEnabled") else None)
        elif what == "model":
            # The session's model once Claude Code has taken it; a refused one isn't.
            if ok:
                h.set(model=about)
            else:
                h.emit("error", text=r.get("error") or "Claude Code refused the model")
        elif what and not ok:
            h.emit("mcp", error=r.get("error") or "Claude Code refused it", server=about)
        elif what == "status":
            self.show_mcp(mcp_claude((r.get("response") or {}).get("mcpServers")))
        elif what:
            # Reconnected: the list again, with its new state.
            self.do_mcp(None)
        elif r.get("request_id") == self.init and ok and self.plan.agent_name and \
                not agent_listed(self.plan.agent_name, (r.get("response") or {}).get("agents")):
            # Not a default session in its place: it ends, saying why.
            self.refused = self.agent_gone = AGENT_GONE % self.plan.agent_name
            h.emit("error", text=self.refused)
            try:
                self.process.stdin.close()
            except Exception:
                pass
        elif r.get("request_id") == self.init and ok:
            self.ready(r.get("response") or {})
        elif r.get("subtype") == "error":
            h.emit("error", text=r.get("error") or "the agent refused a command")

    def ready(self, response):
        h, plan = self.h, self.plan
        h.set(state="idle", ready_ms=since_start())
        if plan.resume:
            h.set(log=self.frozen or claude_log(plan.resume))
            self.name_it()
        h.emit("ready", session=h.state.get("session"), log=h.state.get("log"), model=plan.model)
        h.emit("commands", commands=[{"name": c.get("name"), "help": c.get("description"), "args": c.get("argumentHint")}
                                     for c in response.get("commands") or []])
        self.do_mcp(None)
        self.ask_context()

    def asked_to(self, rid, r):
        """Claude Code's requests: leave to use a tool, or a question for the person."""
        if r.get("subtype") == "can_use_tool":
            self.ask(rid, r.get("tool_name"), r.get("input"), r.get("decision_reason"), about=r.get("input"),
                     suggestions=r.get("permission_suggestions") or [])
        else:
            # Nothing else is asked of a host like this one: say it isn't done.
            self.write({"type": "control_response", "response": {"subtype": "error", "request_id": rid, "error": "not supported by Sheepy"}})

    def ending(self):
        """Its agent missing says so, by name: a Claude Code that refuses one
        it doesn't have, as it does outside stream-json mode ("--agent 'x'
        not found"), too."""
        name, said = self.plan.agent_name, self.stderr_last or ""
        if not self.agent_gone and name and self.h.state.get("state") == "starting" and "--agent" in said and "not found" in said:
            self.agent_gone = AGENT_GONE % name
        if self.agent_gone:
            return {"error": self.agent_gone, "agent_missing": name}
        return super().ending()

    # ---- Sheepy's commands

    def do_send(self, cmd):
        content = cmd.get("text") or ""
        if content.startswith("/rename ") and content[8:].strip():
            self.named = True
            self.h.set(title=content[8:].strip(), named=True)
        if cmd.get("images"):
            content = ([{"type": "text", "text": content}] if content else []) + [
                {"type": "image", "source": {"type": "base64", "media_type": "image/%s" % i.get("ext", "png"), "data": i["data"]}}
                for i in cmd["images"]]
        # Working before it's sent: a turn that ends at once then ends
        # here too. Still waiting while a question is open; and a Stop
        # is over once the person goes on.
        self.interrupting = False
        self.in_turn = True
        self.doing.forget_finished()
        with self.asks_lock:
            self.h.set(state="waiting" if self.asks else "working", input_at=now_ms(), stopped=False, failed=None)
        self.write({"type": "user", "message": {"role": "user", "content": content}})

    def reply(self, rid, ask, cmd):
        if cmd.get("behavior") == "allow":
            answer = {"behavior": "allow", "updatedInput": cmd.get("updatedInput") or ask.about or {}}
            if cmd.get("updatedPermissions"):
                answer["updatedPermissions"] = cmd["updatedPermissions"]
        else:
            answer = {"behavior": "deny", "message": cmd.get("message") or "The person said no."}
            if cmd.get("interrupt"):
                answer["interrupt"] = True
        self.write({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": answer}})

    def do_interrupt(self, _cmd):
        self.interrupting = self.in_turn
        self.h.set(stopped=True)
        self.control("interrupt")

    def do_model(self, cmd):
        self.control("set_model", ("model", cmd.get("model")), model=cmd.get("model"))

    def do_mode(self, cmd):
        self.control("set_permission_mode", mode=cmd.get("mode"))
        self.h.set(mode=cmd.get("mode"))

    def ask_mcp(self):
        self.control("mcp_status", track=("status", None))

    def do_mcp_reconnect(self, cmd):
        self.mcp_rechecks = 0
        self.control("mcp_reconnect", track=("reconnect", cmd.get("name")), serverName=cmd.get("name"))
