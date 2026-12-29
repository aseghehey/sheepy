# Kiro, in Sheepy's chat (part of the helper: sheepy_agent.py): `kiro-cli
# acp`, which speaks ACP (agents/acp/run.py) with additions of its own, its
# `_kiro/…` methods and `_meta.kiro`.
#
# It runs either of Kiro's engines. A new session, and a fork, are its v3
# engine's; a session goes on with the engine that keeps it (kiro_v2). The
# v2 engine (kiro-cli 2's own) speaks ACP too, as kiro-cli 2.36 does: its
# model and effort aren't config options but `session/set_model` and its
# `/effort` command (`_kiro.dev/commands/execute`); it says its effort and
# its MCP servers in `_kiro.dev/…` notifications; and it can't fork or
# rename a session.

# The engine of a new session: v3.
KIRO_ENGINE = "v3"
KIRO_SESSIONS = "~/.kiro/sessions/*/"
KIRO_LOG = "messages.jsonl"
KIRO_ABOUT = "session.json"
# Where the v2 engine keeps a session: <id>.json, and <id>.jsonl, its log,
# empty until its first message.
KIRO_V2_SESSIONS = "~/.kiro/sessions/cli"
KIRO_V2_FORKS = "Kiro's v2 engine can't fork a session: only a session of its v3 engine (kiro-cli chat --v3) can be forked."
KIRO_V2_RENAMES = "Kiro's v2 engine can't rename a session: it names one itself."
# Its states of an MCP server that aren't the ones Sheepy says (MCP_STATES).
KIRO_V2_MCP_STATES = {"loading": "starting", "running": "connected"}
# The title it gives a session until its first message names it.
KIRO_UNTITLED = "New Session"
# Kiro's own terminal turns thinking on in each session it starts, and keeps
# that with it: Kiro's saved sessions are told from other programs' by it.
KIRO_SETTINGS = {"thinking": {"enabled": True}}
KIRO_QUESTION = "_kiro/userInput"


def kiro_v2(sid):
    """Whether `sid` is a session of Kiro's v2 engine: a UUID, where a v3 one's
    has `sess_` before it."""
    return bool(re.fullmatch(r"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", sid or ""))


class KiroRunner(AcpRunner):
    NAME = "Kiro"
    SIGN_IN = "kiro-cli login"

    def __init__(self, h, plan):
        super().__init__(h, plan)
        self.servers = []  # its MCP servers, as it last said
        self.v2 = kiro_v2(plan.resume)  # its engine is the v2 one

    @classmethod
    def signed_in(cls, program, cwd):
        """`kiro-cli whoami` exits 0 when signed in; when not, its account is null."""
        code, out, _ = run_check([program, "whoami", "--format", "json"], cwd)
        if code == 0:
            return "yes"
        try:
            return "no" if json.loads(out).get("account", "") is None else "unknown"
        except (ValueError, AttributeError):
            return "unknown"

    def argv(self):
        return [self.plan.program, "acp", "--agent-engine", "v2" if self.v2 else KIRO_ENGINE]

    def open(self):
        if self.v2 and self.plan.fork:
            self.h.emit("error", text=KIRO_V2_FORKS)
            self.refused = KIRO_V2_FORKS
            return
        super().open()

    def client_capabilities(self):
        return dict(super().client_capabilities(), _meta={"kiro": {"userInput": True}})

    def new_session(self):
        return dict(super().new_session(), _meta={"kiro": {"settings": KIRO_SETTINGS}})

    def old_session(self):
        # What it's kept with stays: only a new session is told settings.
        return {k: v for k, v in super().old_session().items() if k != "_meta"}

    def fork_session(self):
        params = {k: v for k, v in super().fork_session().items() if k != "_meta"}
        if self.plan.fork_at:
            params["_meta"] = {"kiro": {"messageId": self.plan.fork_at}}
        return params

    def forked(self, result):
        """Kiro answers a fork with its id alone: the rest comes as it's loaded.
        A fork starts on Kiro's own model and effort; it's to go on with those
        of the session it's from."""
        try:
            with open(self.kept(self.plan.resume, KIRO_ABOUT) or "") as f:
                parent = json.load(f)
        except (OSError, ValueError):
            parent = {}
        for setting, field in (("model", "modelId"), ("effort", "effortLevel")):
            self.wanted[setting] = self.wanted[setting] or parent.get(field)
        self.load(result.get("sessionId"))

    def kept(self, session, name):
        """The path of file `name` in the folder Kiro keeps `session` in, once it's there; else None."""
        found = glob.glob(os.path.join(os.path.expanduser(KIRO_SESSIONS), glob.escape(session or ""), name))
        return found[0] if found else None

    def kept2(self, session, ext):
        """The path of a v2 session's file `<id><ext>`, once it's there with
        something in it; else None."""
        path = os.path.join(os.path.expanduser(KIRO_V2_SESSIONS), (session or "") + ext)
        try:
            return path if kiro_v2(session) and os.path.getsize(path) else None
        except OSError:
            return None

    def about2(self):
        """What the v2 engine keeps of this session, by its own file; {} until that's there."""
        try:
            with open(self.kept2(self.session or self.opening, ".json") or "") as f:
                about = json.load(f)
        except (OSError, ValueError):
            return {}
        return about if isinstance(about, dict) else {}

    def log_of(self, session):
        return self.kept2(session, ".jsonl") if self.v2 else self.kept(session, KIRO_LOG)

    def title_of(self, result):
        if self.v2:
            return self.about2().get("title")
        return (result.get("_meta") or {}).get("title")

    def titled(self, title):
        super().titled(None if title == KIRO_UNTITLED else title)

    def rename(self, name):
        self.request("_kiro/session/rename", {"sessionId": self.session, "title": name}, "rename")

    def do_rename(self, cmd):
        name = (cmd.get("name") or "").strip()
        if name and self.v2:
            self.h.emit("error", text=KIRO_V2_RENAMES)
        elif name:
            self.h.set(title=name, named=True)
            self.rename(name)

    # ---- its v2 engine's settings: its model by session/set_model, its
    # effort by its /effort command, each said as it changes

    def opened(self, result):
        if self.v2:
            models = result.get("models") or {}
            self.settings = {"model": "model", "effort": "effort"}
            self.h.set(model=models.get("currentModelId") or self.h.state.get("model"))
        super().opened(result)

    def set_options(self, options):
        # The v2 engine has no config options: its model and effort are its own (below).
        if not self.v2:
            super().set_options(options)

    def choose(self, setting, value, what="option"):
        if not self.v2:
            return super().choose(setting, value, what)
        if setting == "effort" and not self.has_effort():
            self.no_effort(value)
            return False
        if setting == "model":
            self.request("session/set_model", {"sessionId": self.session, "modelId": value}, ("v2", setting, value, what))
        else:
            command = {"command": "effort", "args": {"level": value}}
            self.request("_kiro.dev/commands/execute", {"sessionId": self.session, "command": command}, ("v2", setting, value, what))
        return True

    def refusal(self, message):
        """Whether the v2 engine's answer refuses: an error, or {"success":
        false}; then what it says, else ""."""
        result = message.get("result")
        if "error" not in message and not (isinstance(result, dict) and result.get("success") is False):
            return None
        said = acp_error(message.get("error")) or (result.get("message") if isinstance(result, dict) else None)
        return said if isinstance(said, str) else ""

    def answered(self, what, message):
        if what == "mcp":
            return self.answered_mcp(message)
        if not (isinstance(what, tuple) and what[0] == "v2"):
            return super().answered(what, message)
        _, setting, value, why = what
        try:
            refused = self.refusal(message)
            if refused is not None:
                self.h.emit("error", text=refused or "%s refused that %s: %s" % (self.NAME, setting, value))
            elif setting == "model":
                # Which efforts it takes comes with its next metadata.
                self.efforts = None
                self.h.set(model=value, efforts=None)
            else:
                self.h.set(**{setting: value})
        finally:
            # Opening goes on, whatever the answer was.
            if why == "wanted":
                self.settle()

    def turn_over(self, result, error):
        super().turn_over(result, error)
        # It names a session itself, in its own file, as its first turn ends.
        if self.v2 and not self.h.state.get("named"):
            self.titled(self.about2().get("title"))

    # ---- its MCP servers, which it says by itself

    def told(self, method, params):
        if method == "_kiro.dev/metadata":
            if params.get("sessionId") in (None, self.session, self.opening):
                self.reasoning(params.get("reasoning") or {})
        elif method in ("_kiro.dev/mcp/server_initialized", "_kiro.dev/mcp/server_init_failure"):
            # Each server as it starts, or doesn't: the whole list is asked for.
            self.ask_mcp()
        elif method == "_kiro/mcp/status":
            servers = [{"name": s["name"], "status": MCP_STATES.get(s.get("status"), s.get("status") or "unknown"),
                        "scope": None, "tools": len(s.get("tools") or []), "error": s.get("error") or None}
                       for s in params.get("servers") or [] if s.get("name")]
            # It says them all again with each step of any one's start.
            if servers != self.servers:
                self.servers = servers
                self.h.emit("mcp", servers=servers)
        else:
            super().told(method, params)

    def reasoning(self, said):
        """The v2 engine's word on its model's effort (`reasoning` in its
        metadata): whether it has one ("unavailable" when not), the efforts
        it takes, and the one it runs with."""
        if said.get("support") == "unavailable":
            self.efforts = []
            self.h.set(effort=None, efforts=[])
            return
        levels = said.get("effortLevels")
        if isinstance(levels, list) and levels:
            self.efforts = [x for x in levels if isinstance(x, str)]
            self.h.set(efforts=self.efforts)
        if said.get("effort"):
            self.h.set(effort=said["effort"])

    def ask_mcp(self):
        if self.v2 and self.session:
            command = {"command": "mcp", "args": {}}
            self.request("_kiro.dev/commands/execute", {"sessionId": self.session, "command": command}, "mcp")
        else:
            self.h.emit("mcp", servers=self.servers)

    def answered_mcp(self, message):
        """The v2 engine's /mcp: its servers, each with its state and how many
        tools it has. Refused, or an answer it can't read, is said, and the
        servers it said last stay listed."""
        refused = self.refusal(message)
        result = message.get("result")
        data = result.get("data") if isinstance(result, dict) else None
        listed = (data.get("servers") if isinstance(data, dict) else data) or []
        if refused is not None or not isinstance(listed, list):
            self.h.emit("error", text="%s couldn't list its MCP servers%s" % (self.NAME, ": " + refused if refused else ""))
            self.h.emit("mcp", servers=self.servers)
            return
        self.servers = [{"name": s["name"], "status": KIRO_V2_MCP_STATES.get(s.get("status")) or MCP_STATES.get(s.get("status"), s.get("status") or "unknown"),
                         "scope": None, "tools": s.get("toolCount") or 0, "error": s.get("error") or None}
                        for s in listed if isinstance(s, dict) and s.get("name")]
        self.h.emit("mcp", servers=self.servers)

    # ---- its own questions

    def asked_to(self, method, rid, params):
        if method != KIRO_QUESTION:
            return super().asked_to(method, rid, params)
        options = [{"label": o["title"], "description": o.get("description") or ""}
                   for o in params.get("options") or [] if o.get("title")]
        question = params.get("question") or "Kiro is asking"
        self.ask(rid, "AskUserQuestion", {"questions": [{"question": question, "options": options}]}, about=AcpAsk([], KIRO_QUESTION))
        return True

    def reply(self, rid, ask, cmd):
        if ask.about.tool != KIRO_QUESTION:
            super().reply(rid, ask, cmd)
            return
        answers = (cmd.get("updatedInput") or {}).get("answers") or {}
        answer = next(iter(answers.values()), None)
        allowed = cmd.get("behavior") == "allow" and answer
        self.respond(rid, {"action": "answered", "answer": answer} if allowed else self.cancelled(ask.about))

    def cancelled(self, about):
        return {"action": "dismissed"} if about.tool == KIRO_QUESTION else super().cancelled(about)
