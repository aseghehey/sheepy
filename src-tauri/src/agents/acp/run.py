# An agent that speaks the Agent Client Protocol (agentclientprotocol.com),
# in Sheepy's chat (part of the helper: sheepy_agent.py): JSON-RPC, where
# Sheepy is the "client" and the agent answers a prompt with updates. What's
# in the protocol is here, for any agent that speaks it; one that adds to it
# subclasses this (agents/kiro/run.py).

ACP_VERSION = 1
# The tool each kind of ACP tool call is shown as: the names the window's
# cards know. Any other is shown plain: its title (else its kind) and its
# whole input. A title is the agent's (an MCP server's) own words, so it's
# never taken for a card's name.
ACP_TOOLS = {"execute": "Bash", "edit": "Edit", "read": "Read", "fetch": "WebFetch"}
# What a card of each of those shows: without it, the call is shown plain.
ACP_SHOWN = {"Bash": "command", "Edit": "file_path", "Read": "file_path", "WebFetch": "url"}
# A choice of a permission request, by what the person pressed: the kinds
# that fit, the best first. An answer for this once never picks one for good.
# "trusted": told beforehand to run anything (--trust).
ACP_CHOICES = {"allow": ("allow_once",), "deny": ("reject_once",), "trusted": ("allow_once", "allow_always")}
# Why a turn ended (its stopReason), where it isn't done and the person didn't stop it.
ACP_CUT_SHORT = {"refusal": "%s wouldn't answer that",
                 "max_tokens": "%s stopped: its answer reached the longest it can be",
                 "max_turn_requests": "%s stopped: it reached the most steps one turn may take"}
IMAGE_TYPES = {"jpg": "jpeg"}
# How often the log is looked for until its file is there.
LOG_LOOK_SECS = 0.5

# A question's asker: `options`, a permission request's choices; `tool`, the
# tool call it's about.
AcpAsk = collections.namedtuple("AcpAsk", "options tool")


def acp_error(error):
    """What a JSON-RPC error says: its message, with what the agent adds to it; None when it says nothing."""
    if not isinstance(error, dict):
        return str(error) if error else None
    more = error.get("data")
    if isinstance(more, dict):
        more = more.get("details") or more.get("message")
    return ": ".join(part for part in (error.get("message"), more) if part and isinstance(part, str)) or None


def acp_values(option):
    """The values a select config option offers, in order, its groups' too."""
    out = []
    for o in option.get("options") or []:
        if isinstance(o, dict) and isinstance(o.get("options"), list):
            out += acp_values(o)
        elif isinstance(o, dict) and isinstance(o.get("value"), str):
            out.append(o["value"])
    return out


class AcpRunner(RpcRunner):
    """An ACP agent. It takes one prompt at a time: what's sent while one
    runs waits here, and goes when it ends. What the person does before its
    session is open waits too (`early`), and is done in order once it is."""

    def __init__(self, h, plan):
        super().__init__(h, plan)
        self.session = None  # its id, once it says: updates before that are its history, replayed
        self.is_open = False  # it has its settings and name, and takes commands
        self.early = []     # the commands that came before that
        self.opening = None  # the id of the session it's opening, when that's known
        self.turn = None    # the running prompt's request id
        self.cancelling = False  # a Stop is being sent: no prompt goes before it has, or it would stop that one
        self.stopped = None  # the turn the person stopped: until it ends, nothing it asks is allowed
        self.queue = []     # (text, prompt) sent meanwhile
        self.said_waiting = []  # the texts in the queue, as last said
        self.unheard = None  # the message just handed to it, until it says anything: it may be quitting
        self.over = False   # the session is ending: no more prompts
        # is_open, early, turn, cancelling, stopped, queue and over are changed by the
        # reader and by the person's messages, on two threads: under this. Never held while
        # writing to the agent, nor with asks_lock.
        self.queue_lock = threading.Lock()
        self.settings = {}  # what it runs with: config option's id by category, once it says
        # The efforts its model takes now, once it says: [] for a model with
        # no effort setting (not every model has one); None until it says.
        self.efforts = None
        self.wanted = {"model": plan.model, "effort": plan.effort}
        self.tools = {}     # this turn's tool calls, by id: what they are, for a question about one
        self.speaking = False  # its latest words go on (no tool call since)
        self.commands = None  # as last said: it says them again whenever anything about them may have changed

    # ---- the steps an agent adds to

    def client_capabilities(self):
        return {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}

    def new_session(self):
        """session/new's parameters."""
        return {"cwd": os.path.abspath(self.plan.cwd), "mcpServers": []}

    def old_session(self):
        """session/load's parameters, for the session it's opening."""
        return dict(self.new_session(), sessionId=self.opening)

    def fork_session(self):
        """session/fork's parameters."""
        return dict(self.new_session(), sessionId=self.plan.resume)

    def forked(self, result):
        """session/fork's answer: the new session's id, and its options."""
        self.opened(result)

    def log_of(self, session):
        """The path of a session's log, once the file is there; else None."""
        return None

    def title_of(self, result):
        """The title a session was kept with, by the answer that opens it, when it says."""
        return None

    def tool_of(self, call):
        """A tool call as the window shows it: (tool, input, plain). By its
        kind's card where its input has what that card shows (the command,
        the file); else plain, by its title (else its kind) with its whole
        input, so a question about it never shows a card with nothing on it,
        nor one a title names (a tool titled ExitPlanMode isn't a plan)."""
        inp = call.get("rawInput")
        inp = dict(inp) if isinstance(inp, dict) else {}
        if inp.get("path") and "file_path" not in inp:
            inp["file_path"] = inp.pop("path")
        tool = ACP_TOOLS.get(call.get("kind"))
        if tool and inp.get(ACP_SHOWN[tool]):
            return tool, inp, False
        return call.get("title") or call.get("kind") or "a tool", inp, True

    def rename(self, name):
        """Gives the session `name`, where the agent keeps one."""

    def ask_mcp(self):
        """Its MCP servers, where it says them: ACP has no way to ask, so by
        default it's said that it doesn't (the window shows that for /mcp)."""
        self.h.emit("mcp", error="%s doesn't say which MCP servers it runs" % self.NAME)

    @classmethod
    def signed_in(cls, program, cwd):
        """ACP has no way to ask before a session starts: "unknown" by default,
        and a held start goes on (it's told at the first message)."""
        return "unknown"

    # ---- the session

    def connect(self):
        self.request("initialize", {"protocolVersion": ACP_VERSION, "clientInfo": {"name": "sheepy", "version": "1"},
                                    "clientCapabilities": self.client_capabilities()})

    def closing(self):
        with self.queue_lock:
            self.over = True
            unsent = [self.unheard] if self.unheard is not None else []
            unsent += [text for text, _ in self.queue] + [c.get("text") for c in self.early if c.get("c") == "send"]
        unsent = [text or "a picture" for text in unsent]
        if unsent:
            self.h.emit("error", text="%s ended before %s sent: %s" % (
                self.NAME, "this was" if len(unsent) == 1 else "these were", "; ".join(unsent)))

    def obey(self, cmd):
        with self.queue_lock:
            if not self.is_open and cmd.get("c") != "answer":  # it may be waiting for that to open
                self.early.append(cmd)
                return
        super().obey(cmd)

    def obey_early(self):
        """Does what the person asked for as it opened; from then on, commands are done as they come."""
        while True:
            with self.queue_lock:
                if not self.early:
                    self.is_open = True
                    return
                cmd = self.early.pop(0)
            try:
                super().obey(cmd)
            except Exception as e:  # the ones after it are still done
                self.h.emit("error", text="couldn't do that: %s" % e)

    def open(self):
        if self.plan.fork:
            self.request("session/fork", self.fork_session(), "fork")
        elif self.plan.resume:
            self.load(self.plan.resume)
        else:
            self.request("session/new", self.new_session(), "session")

    def load(self, session):
        self.opening = session
        self.request("session/load", self.old_session(), "session")

    def opened(self, result):
        session = result.get("sessionId") or self.opening
        self.tools.clear()
        self.said_last = None
        self.session = session
        self.set_options(result.get("configOptions"))
        self.titled(self.title_of(result))
        fresh = self.plan.fork or not self.plan.resume
        if self.plan.name and fresh:
            self.h.set(title=self.plan.name, named=True)
            self.rename(self.plan.name)
        self.settle()

    def settle(self):
        """Asks for the model and effort wanted, before anything the person
        sent: the effort once the model's answer says which it has, and none
        for a model without one (it's dropped, quietly: the effort chosen
        for a new session can be one its model doesn't have). Then it's
        ready."""
        for setting in ("model", "effort"):
            value = self.wanted.pop(setting, None)
            if value and setting == "effort" and not self.has_effort():
                self.no_effort(value)
                continue
            # One a fork takes from its parent may not be there to set.
            asked = getattr(self.plan, setting) or setting in self.settings
            if value and asked and self.choose(setting, value, "wanted"):
                return  # its answer goes on from here
        self.ready()

    def ready(self):
        """The session is open, with its settings: Sheepy hears of it, and what came meanwhile is done."""
        session, log = self.session, self.log_of(self.session)
        with self.asks_lock:
            self.asking(session=session, log=log, ready_ms=since_start())
        self.h.emit("ready", session=session, log=log)
        self.h.emit("session", session=session, log=log)
        if not log:
            later(LOG_LOOK_SECS, self.look_for_log)
        self.obey_early()

    def look_for_log(self):
        """Its log is written with its first message: it's said once it's there."""
        with self.queue_lock:
            if self.over:
                return
        log = self.log_of(self.session)
        if log:
            self.h.set(log=log)
            self.h.emit("session", session=self.session, log=log)
        else:
            later(LOG_LOOK_SECS, self.look_for_log)

    # ---- its settings: ACP's config options, told by their category

    def set_options(self, options):
        """The session's options, all of them, as it says them: the model and
        effort it runs with, and the efforts that model takes. Not every
        model has an effort: one without has no effort option."""
        if options is None:
            return
        said = {{"model": "model", "thought_level": "effort"}.get(o.get("category") or o.get("id")): o
                for o in options if isinstance(o, dict)}
        self.settings = {setting: said[setting].get("id") for setting in ("model", "effort") if setting in said}
        # A model with an effort option that doesn't list its values may take any.
        self.efforts = (acp_values(said["effort"]) or None) if "effort" in said else []
        self.h.set(efforts=self.efforts, **{setting: said.get(setting, {}).get("currentValue") for setting in ("model", "effort")})

    def has_effort(self):
        """Whether its model has an effort setting now (when it hasn't said, it may)."""
        return "effort" in self.settings and self.efforts != []

    def no_effort(self, value):
        """An effort asked for of a model without one: nothing to set, and
        nothing wrong. The window doesn't offer one then; one sent anyway
        (typed, or chosen for a new session) is dropped, said only in the
        helper's events."""
        self.h.set(effort=None)
        self.h.emit("notice", text="%s's model has no effort setting: effort %s isn't used" % (self.NAME, value))

    def choose(self, setting, value, what="option"):
        """Asks for `value`: whether it could."""
        if setting == "effort" and not self.has_effort():
            self.no_effort(value)
            return False
        option = self.settings.get(setting)
        if option is None:
            self.h.emit("error", text="%s doesn't let its %s be changed here" % (self.NAME, setting))
            return False
        self.request("session/set_config_option", {"sessionId": self.session, "configId": option, "value": value}, what)
        return True

    def do_model(self, cmd):
        self.choose("model", cmd.get("model"))

    def do_effort(self, cmd):
        self.choose("effort", cmd.get("effort"))

    # ---- turns

    def own_turn(self):
        return self.turn is not None

    def do_send(self, cmd):
        text = cmd.get("text") or ""
        prompt = self.prompt(text, cmd.get("images") or [])
        self.sent(text)
        with self.queue_lock:
            self.queue.append((text, prompt))
        self.next_turn()

    def next_turn(self):
        """The oldest message waiting, once nothing runs; the ones left are said to wait."""
        with self.queue_lock:
            if self.turn is not None or self.over or self.cancelling:
                send = None
            else:
                self.unheard, send = self.queue.pop(0) if self.queue else (None, None)
                self.turn = self.new_id() if send is not None else None
            rid, waiting = self.turn, [text for text, _ in self.queue]
            if waiting != self.said_waiting:
                self.said_waiting = waiting
                self.h.emit("queue", texts=waiting)
                self.h.set(queued=len(waiting))
        if send is not None:
            self.said_last, self.speaking = None, False
            self.tools.clear()
            self.busy(stopped=False)
            self.request("session/prompt", {"sessionId": self.session, "prompt": send}, "prompt", rid=rid)
            if self.stopping():  # as it was being sent: it had nothing to stop yet
                self.notify("session/cancel", {"sessionId": self.session})

    def prompt(self, text, images):
        parts = [{"type": "text", "text": text}] if text else []
        return parts + [{"type": "image", "mimeType": "image/%s" % IMAGE_TYPES.get(i.get("ext"), i.get("ext") or "png"),
                         "data": i.get("data") or ""} for i in images]

    def turn_over(self, result, error):
        """A prompt's answer: its turn has ended, well, stopped by the person, or not."""
        stop, reply = result.get("stopReason"), first_line(self.said_last)
        why = error or (ACP_CUT_SHORT[stop] % self.NAME if stop in ACP_CUT_SHORT else None)
        # Before the turn is over: a message sent from then on starts the next.
        self.h.set(failed={"at": now_ms(), "text": clip(why)} if why else None)
        if stop == "cancelled":
            self.h.set(stopped=True)
            self.call_off_all()  # those the Stop didn't get to
        with self.queue_lock:
            self.turn = self.unheard = None
        with self.asks_lock:
            # Its questions went with it.
            for rid in [rid for rid, ask in self.asks.items() if ask.shown]:
                del self.asks[rid]
                self.h.emit("asked", id=rid, cancelled=True)
            self.asking(turns=self.h.state.get("turns", 0) + 1, reply=reply)
        self.next_turn()
        if why:
            # The window shows it until a turn starts: after the next one has.
            self.h.emit("error", text=why)

    def do_interrupt(self, _cmd):
        """Stops the turn. The protocol has each question open then answered as cancelled."""
        with self.queue_lock:
            if self.turn is None:
                return
            self.stopped, self.cancelling = self.turn, True
        self.h.set(stopped=True)
        try:
            self.notify("session/cancel", {"sessionId": self.session})
            # Before the next turn may start: those are this one's.
            self.call_off_all()
        finally:
            with self.queue_lock:
                self.cancelling = False
        self.next_turn()  # when the turn ended meanwhile

    def stopping(self):
        """Whether the person stopped the turn that runs."""
        with self.queue_lock:
            return self.turn is not None and self.stopped == self.turn

    # ---- what it says

    def answered(self, what, message):
        error = None
        if "error" in message:
            error = acp_error(message["error"]) or "%s refused %s" % (self.NAME, what)
        result = message.get("result") or {}
        if what == "prompt":
            self.turn_over(result, error)
        elif error is not None:
            self.h.emit("error", text=error)
            # Without these there's no conversation: this helper is done.
            if what in ("initialize", "fork", "session"):
                self.refused = error
            elif what == "wanted":
                self.settle()
        elif what == "initialize":
            self.open()
        elif what == "fork":
            self.forked(result)
        elif what == "session":
            self.opened(result)
        elif what in ("option", "wanted"):
            self.set_options(result.get("configOptions"))
            if what == "wanted":
                self.settle()

    def told(self, method, params):
        # Before it says its session's id, there's only that one.
        ours = (None, self.session, self.opening)
        if method == "session/update" and (params.get("sessionId") in ours or not any(ours)):
            self.unheard = None
            update = params.get("update") or {}
            do = getattr(self, "on_%s" % update.get("sessionUpdate"), None)
            if do:
                do(update)

    def on_agent_message_chunk(self, update):
        text = (update.get("content") or {}).get("text") or ""
        self.said_last = (self.said_last or "") + text if self.speaking else text
        self.speaking = True

    def on_tool_call(self, update):
        self.speaking = False
        self.tools.setdefault(update.get("toolCallId"), {}).update({k: v for k, v in update.items() if v is not None})

    def on_tool_call_update(self, update):
        self.on_tool_call(update)

    def on_config_option_update(self, update):
        self.set_options(update.get("configOptions"))

    def on_available_commands_update(self, update):
        commands = [{"name": c["name"].lstrip("/"), "help": c.get("description") or "", "args": (c.get("input") or {}).get("hint")}
                    for c in update.get("availableCommands") or [] if c.get("name")]
        if commands != self.commands:
            self.commands = commands
            self.h.emit("commands", commands=commands)

    def on_session_info_update(self, update):
        # Its own title, unless the person gave it a name.
        if not self.h.state.get("named"):
            self.titled(update.get("title"))

    def titled(self, title):
        """The session's own title, when it has one."""
        if title:
            self.h.set(title=title)

    # ---- its questions

    def asked_to(self, method, rid, params):
        if method != "session/request_permission":
            return False
        call = dict(self.tools.get((params.get("toolCall") or {}).get("toolCallId"), {}))
        call.update({k: v for k, v in (params.get("toolCall") or {}).items() if v is not None})
        tool, inp, plain = self.tool_of(call)
        options = params.get("options") or []
        trusted = self.option_for("trusted", options) if self.plan.trust else None
        if trusted and not self.stopping():
            self.respond(rid, self.picked(trusted))
            return True
        # The choice that stops it asking again, as the window's "always": only
        # where there's one. Of several ("Always allow ls", "Trust every
        # command"), the card can't say which it would be, so it offers none.
        always = [{"option": o.get("optionId"), "name": o.get("name")} for o in options if o.get("kind") == "allow_always"]
        self.ask(rid, tool, inp, about=AcpAsk(options, tool), plain=plain, suggestions=always if len(always) == 1 else [])
        return True

    def ask(self, rid, tool, inp, about, **more):
        """Asks the person, unless they've stopped the turn it's for."""
        if self.stopping():
            self.respond(rid, self.cancelled(about))
            return
        super().ask(rid, tool, inp, about=about, **more)
        if self.stopping():  # since: do_interrupt may not have seen it
            self.call_off(rid, about)

    def call_off_all(self):
        with self.asks_lock:
            open_asks = [(rid, ask) for rid, ask in self.asks.items() if ask.shown]
        for rid, ask in open_asks:
            self.call_off(rid, ask.about)

    def call_off(self, rid, about):
        """Settles an open question as cancelled, unless it was answered meanwhile."""
        if self.withdraw(rid):
            self.respond(rid, self.cancelled(about))

    def reply(self, rid, ask, cmd):
        if cmd.get("behavior") == "allow" and cmd.get("updatedPermissions"):
            # The one it was offered, by its id: never another of that kind.
            named = {p.get("option") for p in cmd["updatedPermissions"] if isinstance(p, dict)}
            always = [o for o in ask.about.options if o.get("kind") == "allow_always"]
            if len(always) == 1 and always[0].get("optionId") in named:
                self.respond(rid, self.picked(always[0]))
                return
        choice = "allow" if cmd.get("behavior") == "allow" else "deny"
        self.respond(rid, self.chosen(choice, ask.about))

    def chosen(self, choice, about):
        """The answer that picks the option for `choice` ("allow" or "deny")."""
        option = self.option_for(choice, about.options)
        return self.picked(option) if option else self.cancelled(about)

    def option_for(self, choice, options):
        return next((o for kind in ACP_CHOICES[choice] for o in options if o.get("kind") == kind), None)

    def picked(self, option):
        return {"outcome": {"outcome": "selected", "optionId": option.get("optionId")}}

    def cancelled(self, about):
        """The answer to a question that isn't."""
        return {"outcome": {"outcome": "cancelled"}}
