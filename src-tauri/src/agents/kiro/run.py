# Kiro, in Sheepy's chat (part of the helper: sheepy_agent.py): `kiro-cli
# acp`, which speaks ACP (agents/acp/run.py) with additions of its own, its
# `_kiro/…` methods and `_meta.kiro`.

# Its v3 engine: the one whose sessions Sheepy reads (agents/kiro/find.py).
KIRO_ENGINE = "v3"
KIRO_SESSIONS = "~/.kiro/sessions/*/"
KIRO_LOG = "messages.jsonl"
KIRO_ABOUT = "session.json"
# The title it gives a session until its first message names it.
KIRO_UNTITLED = "New Session"
# Kiro's own terminal turns thinking on in each session it starts, and keeps
# that with it: Kiro's saved sessions are told from other programs' by it.
KIRO_SETTINGS = {"thinking": {"enabled": True}}
KIRO_QUESTION = "_kiro/userInput"


class KiroRunner(AcpRunner):
    NAME = "Kiro"
    SIGN_IN = "kiro-cli login"

    def __init__(self, h, plan):
        super().__init__(h, plan)
        self.servers = []  # its MCP servers, as it last said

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
        return [self.plan.program, "acp", "--agent-engine", KIRO_ENGINE]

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

    def log_of(self, session):
        return self.kept(session, KIRO_LOG)

    def title_of(self, result):
        return (result.get("_meta") or {}).get("title")

    def titled(self, title):
        super().titled(None if title == KIRO_UNTITLED else title)

    def rename(self, name):
        self.request("_kiro/session/rename", {"sessionId": self.session, "title": name}, "rename")

    def do_rename(self, cmd):
        name = (cmd.get("name") or "").strip()
        if name:
            self.h.set(title=name, named=True)
            self.rename(name)

    # ---- its MCP servers, which it says by itself

    def told(self, method, params):
        if method == "_kiro/mcp/status":
            servers = [{"name": s["name"], "status": MCP_STATES.get(s.get("status"), s.get("status") or "unknown"),
                        "scope": None, "tools": len(s.get("tools") or []), "error": s.get("error") or None}
                       for s in params.get("servers") or [] if s.get("name")]
            # It says them all again with each step of any one's start.
            if servers != self.servers:
                self.servers = servers
                self.h.emit("mcp", servers=servers)
        else:
            super().told(method, params)

    def ask_mcp(self):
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
