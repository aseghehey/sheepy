# Codex's requests for a decision, and what each is about. Any other request
# still reaches the person, as a card with its raw words (asked_to).
CODEX_ASKS = {
    "item/commandExecution/requestApproval": "Bash",
    "execCommandApproval": "Bash",
    "item/fileChange/requestApproval": "Edit",
    "applyPatchApproval": "Edit",
    "item/permissions/requestApproval": "Permissions",
    "item/tool/requestUserInput": "AskUserQuestion",
    "mcpServer/elicitation/request": "Question",
}

# Codex's own questions (its request_user_input_async tool): not a request
# but a message of its turn, an agentMessage item with `questions` (each a
# title and maybe options), which it goes on working past (codex-rs/core/src/
# tools/handlers/request_user_input_async.rs at 0.180). Its terminal folds
# them away until Shift+Left. The answer is a message of the person's,
# REPLY_START, a JSON list of {answer, question, questionItemId}, REPLY_END
# (context-fragments/src/answered_question.rs), sent into the turn that runs.
# A question's id is JSON's [ASYNC_ASK, its item's id, its place]
# (tui/src/bottom_pane/async_questions/state.rs).
ASYNC_ASK = "request_user_input_async"
REPLY_START = "<send_user_message_question_reply>"
REPLY_END = "</send_user_message_question_reply>"
# How much of a question an answer repeats, in UTF-8 bytes, as Codex's.
REPLY_QUESTION_BYTES = 512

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

# What a question of Codex's is about: the request it came as (ASYNC_ASK for
# its own questions), the turn that asks (None when Codex doesn't say, or
# for its own questions, which outlive their turn: see own_questions_open),
# and what it asked (the request's params; its own questions' input).
CodexAsk = collections.namedtuple("CodexAsk", "method turn params")


def codex_questions(item):
    """Codex's own questions in an agentMessage item, as its
    item/tool/requestUserInput asks them (so they're answered the same
    way); [] for a message that asks none."""
    asked = item.get("questions") if item.get("type") == "agentMessage" else None
    if not isinstance(asked, list):
        return []
    out = []
    for place, q in enumerate(asked):
        if not isinstance(q, dict) or not str(q.get("title") or "").strip():
            continue
        options = [{"label": str(o), "description": ""} for o in q.get("options") or [] if str(o).strip()]
        out.append({"id": json.dumps([ASYNC_ASK, item.get("id"), place], separators=(",", ":")),
                    "header": "", "question": q["title"], "options": options or None})
    return out


def reply_question(question):
    """A question as an answer repeats it: its first REPLY_QUESTION_BYTES, on one line."""
    cut = str(question).encode("utf-8")[:REPLY_QUESTION_BYTES].decode("utf-8", "ignore")
    return cut.replace("\n", " ").replace("\r", " ")


def codex_reply(answers):
    """The person's message answering Codex's own questions: `answers` is
    [(question, answer)], each question as codex_questions gives it. The
    question and its id have $ and @ escaped, as Codex's own clients do, so
    Codex doesn't take them as a skill or a mention."""
    def inert(value):
        return json.dumps(value, ensure_ascii=False).replace("$", "\\u0024").replace("@", "\\u0040")
    entries = ['{"answer":%s,"question":%s,"questionItemId":%s}' % (json.dumps(answer, ensure_ascii=False),
               inert(reply_question(q["question"])), inert(q["id"])) for q, answer in answers]
    return "%s\n[%s]\n%s" % (REPLY_START, ",".join(entries), REPLY_END)


def codex_replies(text):
    """What a message of the person's answers, as [{answer, question,
    questionItemId}]; None for one that isn't such an answer."""
    text = str(text or "").strip()
    if not (text.startswith(REPLY_START) and text.endswith(REPLY_END)):
        return None
    try:
        entries = json.loads(text[len(REPLY_START):-len(REPLY_END)])
    except ValueError:
        return None
    entries = entries if isinstance(entries, list) else [entries]
    return [e for e in entries if isinstance(e, dict)] or None


def message_text(item):
    """The words of a userMessage item."""
    return "\n".join(c.get("text") or "" for c in item.get("content") or [] if isinstance(c, dict) and c.get("type") == "text")


def own_questions_open(turns):
    """Codex's own questions in a thread's turns (thread/resume's) that are
    still open, as {item id: questions}: asked since the person last wrote
    in their own words, and not answered since. Codex's terminal drops them
    at their turn's end, but a move between Sheepy's chat and a terminal
    ends the turn, so they're kept until the person goes on. A thread
    kept in Codex's older log format gets new ids for its messages when
    resumed (item-1, …: app-server-protocol/src/protocol/thread_history.rs),
    so an answer counts for a question it names by id or by its words."""
    open_ = collections.OrderedDict()
    for turn in turns or []:
        for item in (turn or {}).get("items") or []:
            if not isinstance(item, dict):
                continue
            questions = codex_questions(item)
            if questions:
                open_[item.get("id")] = questions
            elif item.get("type") == "userMessage":
                replies = codex_replies(message_text(item))
                if replies is None:
                    open_.clear()
                    continue
                ids = {r.get("questionItemId") for r in replies}
                words = {reply_question(r.get("question") or "") for r in replies}
                for key in list(open_):
                    open_[key] = [q for q in open_[key] if q["id"] not in ids and reply_question(q["question"]) not in words]
                    if not open_[key]:
                        del open_[key]
    return open_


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


class CodexRunner(RpcRunner):
    """Codex, through its app-server (`codex app-server`, JSON-RPC on stdin and stdout)."""

    NAME = "Codex"
    SIGN_IN = "codex login"

    def __init__(self, h, plan):
        super().__init__(h, plan)
        self.thread = None
        # Codex's turns on this thread, by the id its answers and events give:
        # those that run (it runs one at a time, but its answer and its
        # turn/started come on separate paths), and those that have ended, so a
        # late answer for one doesn't bring it back.
        self.running = []
        self.finished = set()
        # The turns a Stop has asked Codex to stop: a start settled later names
        # one, and Codex isn't asked again.
        self.interrupted = set()
        # A message's turn Codex answered for but hasn't said started ->
        # {"stop": a Stop meant for it, not yet sent (Codex 0.130 on refuse one
        # for a turn that hasn't started), "late": a turn has ended since}. It
        # starts, or went into a turn that runs (0.120 to 0.147 answer a message
        # steered into one with its own id), so a turn's end frees the queue from
        # it, and the next turn that starts forgets it.
        self.unstarted = {}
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
        self.starts = []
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
        self.compacted = {}
        # A /compact an error ended the wait for while its probe was unanswered
        # -> a Stop is meant for it: on Codex 0.148 and later the probe's answer,
        # after the compaction is set up, says whether one runs, which the Stop
        # then stops.
        self.released = {}
        # A probe's request id -> the start its answer settles: a /compact's, or
        # its own, asked for when Codex refused a message (which turn refused it).
        self.probes = {}
        self.queue = []     # messages (and /compact) sent while a turn starts or runs: the next turns'
        self.asked = {}     # a start's request id -> (text, images): a refused message goes back
        self.over = False  # the session is ending: no more turns
        # running, finished, interrupted, unstarted, starts, compacted, released, probes, queue, asked and over
        # are changed by the reader (Codex's answers and events), by the person's
        # messages and Stops, on two threads (a timer only reads starts): each
        # change is under queue_lock, so a message sent as a turn ends is either
        # started at once or queued before the reader looks for the next one.
        # Never held while writing to Codex, nor with asks_lock.
        self.queue_lock = threading.Lock()
        self.settings = {"model": plan.model, "effort": plan.effort}
        self.changes = {}   # a proposed change's item id -> the files it touches
        self.others = {}    # other threads' turns in progress (its sub-agents) -> since
        self.doing = Doing(h)  # what it's doing, for the chat
        self.agent_names = {}  # a sub-agent's thread -> what it was asked (collabAgentToolCall's prompt)

    @classmethod
    def signed_in(cls, program, cwd):
        """`codex login status` exits 0 when signed in, and says "Not logged in" when not."""
        code, out, err = run_check([program, "login", "status"], cwd)
        if code == 0:
            return "yes"
        return "no" if "not logged in" in (out + err).lower() else "unknown"

    def argv(self):
        return [self.plan.program, "app-server"]

    def connect(self):
        self.request("initialize", {"clientInfo": {"name": "sheepy", "version": "1"}})

    def closing(self):
        """No turn starts once it's ending: a turn's end or an answer finds the queue closed."""
        with self.queue_lock:
            self.over = True

    # ---- turns

    def own_turn(self):
        """A turn holds the queue: one runs, or one asked for isn't settled. Under queue_lock."""
        return bool(self.running or self.starts)

    def withdraw_turn(self, ended):
        """A turn's end withdraws the questions that turn asked, whichever
        thread's turn it is: Codex may never say so (serverRequest/resolved).
        One it didn't tie to a turn stays answerable (an MCP server's
        question may outlive the turn), and so does one it goes on without
        an answer to. True when any went. Under asks_lock."""
        gone = [rid for rid, ask in self.asks.items() if ask.shown and ask.about.turn == ended]
        for rid in gone:
            del self.asks[rid]
            self.h.emit("asked", id=rid, cancelled=True)
        return bool(gone)

    def queued(self):
        """The messages waiting for a turn, into the state. Takes queue_lock."""
        with self.queue_lock:
            self.h.emit("queue", texts=[t for t, _ in self.queue])
            self.h.set(queued=len(self.queue))

    def mcp_params(self):
        params = {"detail": "toolsAndAuthOnly"}
        if self.thread:
            params["threadId"] = self.thread
        return params

    def start_turn(self, rid, text, images=()):
        inputs = [{"type": "text", "text": text}] if text else []
        params = {"threadId": self.thread, "input": inputs + [{"type": "localImage", "path": i} for i in images]}
        if self.settings["model"]:
            params["model"] = self.settings["model"]
        if self.settings["effort"]:
            params["effort"] = self.settings["effort"]
        # Working before it's asked for: a turn that ends at once then ends here
        # too. New work, even a message queued before the person stopped the last.
        self.busy(stopped=False)
        self.request("turn/start", params, rid=rid)

    def start(self, rid, text, images=()):
        """A turn of its own for what the person sent, as request `rid`: /compact's, or the message's."""
        # Its answer is its own: none until it says one.
        self.said_last = None
        if text == COMPACT:
            self.busy()
            self.request("thread/compact/start", {"threadId": self.thread}, rid=rid)
            with self.queue_lock:
                probe = next(pid for pid, settles in self.probes.items() if settles == rid)
            self.ask_turn(probe)
            later(COMPACT_ANSWER_SECS, lambda: self.unanswered(rid))
        else:
            self.start_turn(rid, text, images)

    def begin(self, text, images):
        """A start of its own for `text`, asked for now: its request id (and
        its probe's, for /compact). Under queue_lock, with nothing holding the queue."""
        rid = self.new_id()
        self.starts.append({"rid": rid, "stop": False})
        self.asked[rid] = (text, images)
        if text == COMPACT:
            self.probes[self.new_id()] = rid
        return rid

    def ask_turn(self, probe):
        """The probe `probe`: which turn Codex runs, if any (STEER_PROBE)."""
        self.request("turn/steer", {"threadId": self.thread, "expectedTurnId": STEER_PROBE, "input": []}, "probe", rid=probe)

    def unsettled(self, rid):
        """The start `rid` if Codex hasn't settled it, else None. Under queue_lock."""
        return next((st for st in self.starts if st["rid"] == rid), None)

    def is_message(self, rid):
        """The start `rid` is a message's, not /compact's. Under queue_lock."""
        return rid in self.asked and self.asked[rid][0] != COMPACT

    def compacting(self):
        """The starts Codex hasn't settled that aren't a message's: a /compact's,
        or a probe's for a refused message. While there are any, no turn is
        known to run: the next turn Codex says started settles them. Under queue_lock."""
        return [st["rid"] for st in self.starts if st["rid"] is not None and not self.is_message(st["rid"])]

    def settle(self, rid, turn_id):
        """Codex settled the start `rid`: its turn is `turn_id`, or it has
        none. The turns to stop now (a Stop pressed before). Takes queue_lock."""
        with self.queue_lock:
            message = self.is_message(rid)
            compact = self.asked.pop(rid, ("",))[0] == COMPACT
            st = self.unsettled(rid)
            if st is None:
                return []
            self.starts.remove(st)
            if not turn_id or turn_id in self.finished:
                return []
            if compact:
                self.compacted[turn_id] = {"rid": rid, "again": st.get("again", False)}
            if turn_id not in self.running:
                self.running.append(turn_id)
                if message:
                    # Its Stop waits for its turn to start (or another's).
                    self.unstarted[turn_id] = {"stop": st["stop"], "late": False}
                    return []
            if st["stop"] and turn_id not in self.interrupted:
                self.interrupted.add(turn_id)
                return [turn_id]
            return []

    def unanswered(self, rid):
        """COMPACT_ANSWER_SECS after the /compact `rid`: if Codex still hasn't
        started it or said it won't, what the person sends waits, so say so."""
        with self.queue_lock:
            stuck = self.unsettled(rid) is not None
        if stuck:
            self.h.emit("error", text="Codex hasn't started or refused /compact yet. Until it does, what you send in "
                        "this session waits, a Stop too. If it stays stuck, restarting the session (at the top of the "
                        "chat) ends it, but messages still waiting then aren't sent: copy them first.")

    def next_turn(self):
        """The oldest queued message's turn, once nothing holds the queue.
        The queue is written first, so a refusal's put-back comes after it."""
        with self.queue_lock:
            if not self.queue or self.own_turn() or self.thread is None or self.over:
                return
            text, images = self.queue.pop(0)
            rid = self.begin(text, images)
        self.queued()
        self.start(rid, text, images)

    def steer(self):
        """The person's Send now: the queued messages (not /compact) go into
        the turn that runs (turn/steer, which Codex takes at its next step,
        as a message typed in its terminal during a turn), oldest first.
        Each that Codex refuses goes back to the head of the queue
        (steered). None when no turn runs that a message can go into: the
        queue then waits for the turn's end, as before. Takes queue_lock."""
        with self.queue_lock:
            turn_id = self.steerable()
            if turn_id is None:
                return None
            going = [q for q in self.queue if q[0] != COMPACT]
            self.queue[:] = [q for q in self.queue if q[0] == COMPACT]
        self.queued()
        for text, images in going:
            self.steer_into(turn_id, text, images)
        return len(going)

    def steerable(self):
        """The turn that runs that a message can go into, else None. Under queue_lock."""
        return self.running[-1] if self.running and not self.starts and not self.unstarted else None

    def steer_into(self, turn_id, text, images=()):
        """`text` (and `images`) into the turn `turn_id` (turn/steer); one
        Codex refuses waits for its turn (steered)."""
        inputs = [{"type": "text", "text": text}] if text else []
        self.request("turn/steer", {"threadId": self.thread, "expectedTurnId": turn_id,
                                    "input": inputs + [{"type": "localImage", "path": i} for i in images]}, ("steer", (text, list(images))))

    def into_turn(self, text):
        """`text` into the turn that runs, else as the next turn's message. Takes queue_lock."""
        with self.queue_lock:
            turn_id = self.steerable()
        if turn_id is None:
            self.submit(text, [])
        else:
            self.steer_into(turn_id, text)

    def steered(self, sent, message):
        """Codex's answer to a steer: taken, or refused (the turn ended, or
        can't take input), when the message goes back to wait for its turn."""
        if "error" not in message:
            return
        with self.queue_lock:
            self.queue.insert(0, sent)
        self.queued()
        self.next_turn()

    def interrupt(self, turn_id, what=None):
        self.request("turn/interrupt", {"threadId": self.thread, "turnId": turn_id}, what)

    def stop_elsewhere(self, error):
        """Codex refused a Stop for a turn that settled a /compact, naming
        the turn that runs: the compaction, which replaced it (see
        compacted). The Stop goes to that turn, once (not again for a second
        Stop, nor once it has ended), and the refusal isn't shown: returns
        whether it was such a refusal. The caller passes no follow-up Stop's
        (FOLLOW_UP_INTERRUPT): its first ask may have stopped the compaction
        already. Takes queue_lock."""
        words = STOP_ELSEWHERE.search(str(error.get("message")))
        with self.queue_lock:
            gone, runs = words.groups() if words else (None, None)
            replaced = gone in self.compacted
            onward = replaced and runs not in self.interrupted and runs not in self.finished
            if onward:
                self.interrupted.add(runs)
        if onward:
            self.interrupt(runs)
        return replaced

    def interrupt_unnamed(self):
        """A Stop for a turn Codex runs and hasn't named (a /compact's on a
        Codex without turn/steer): Codex is asked to stop the turn that runs,
        whatever its id (STEER_PROBE). Codex 0.96 to 0.120 stop it, as they
        don't read the id (turn_interrupt in codex_message_processor.rs at
        0.96, 0.110 and 0.120); 0.96 to 0.107 never name a compaction's turn,
        so only this stops it. One that reads the id (0.130 on) answers with
        an error, which isn't shown, and the Stop waits for the turn's name;
        or, if its core runs the turn and the app-server hasn't noted it yet,
        stops it (turn_interrupt_inner, turn_processor.rs:1258-1273 at 0.140)."""
        self.request("turn/interrupt", {"threadId": self.thread, "turnId": STEER_PROBE}, UNNAMED_INTERRUPT)

    def named(self, turn_id, rid):
        """Codex named the turn of the start `rid` (`turn_id`), or said it has none: what follows."""
        for stopping in self.settle(rid, turn_id):
            self.interrupt(stopping)
        with self.asks_lock:
            self.h.set(state=self.now())
        self.next_turn()

    def put_back(self, rid, error):
        """Codex refused the turn/start `rid` because the turn it runs can't
        be steered (a compaction's). The message goes back at the head of the
        queue until that turn ends, and a Stop pressed for it goes to that
        turn. If no turn is known to run, Codex is asked which one does: a
        start whose probe settles it. True when it went back. Takes queue_lock."""
        if NOT_STEERABLE not in json.dumps(error).lower():
            return False
        with self.queue_lock:
            sent = self.asked.pop(rid, None)
            st = self.unsettled(rid)
            if sent is None or st is None:
                return False
            self.starts.remove(st)
            self.queue.insert(0, sent)
            stopping = [turn_id for turn_id in self.running if turn_id not in self.interrupted] if st["stop"] else []
            self.interrupted.update(stopping)
            probe = None
            if not self.running:
                probe = self.new_id()
                self.starts.append({"rid": probe, "stop": st["stop"]})
                self.probes[probe] = probe
        self.queued()
        for turn_id in stopping:
            self.interrupt(turn_id)
        if probe is not None:
            self.ask_turn(probe)
        return True

    def not_started(self, rid):
        """Codex refused the start `rid`: no turn for it, nor for a Stop pressed for it. Takes queue_lock."""
        with self.queue_lock:
            self.asked.pop(rid, None)
            st = self.unsettled(rid)
            if st is not None:
                self.starts.remove(st)

    def probed(self, probe, m):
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
        with self.queue_lock:
            rid = self.probes.pop(probe, None)
            st = self.unsettled(rid)
            words = str((m.get("error") or {}).get("message") or "")
            found = STEER_FOUND.search(words)
            turn_id = found.group(1) if found else None
            placeholder = stop_unnamed = False
            held = STEER_NONE in words and self.asked.get(rid, ("",))[0] == COMPACT and not (st or {}).get("again")
            if st is not None and not found and STEER_NONE not in words and not st.get("again"):
                self.asked.pop(rid, None)
                st["rid"] = None
                placeholder, stop_unnamed = True, st["stop"]
                st["unnamed"] = stop_unnamed
            kept = self.released.pop(rid, False) and found and turn_id not in self.finished and turn_id not in self.interrupted
            if kept:
                self.interrupted.add(turn_id)
        if stop_unnamed:
            self.interrupt_unnamed()
        if kept:
            self.interrupt(turn_id)
        if rid is not None and not placeholder and not held:
            self.named(turn_id, rid)

    # ---- what Codex says

    def asked_to(self, method, rid, params):
        params = dict(params)
        about = CodexAsk(method, params.get("turnId"), params)
        if method not in CODEX_ASKS:
            # One this helper doesn't know yet still reaches the person, in
            # its raw words, to decline or to take to a terminal.
            self.ask(rid, method, params, params.get("reason") or params.get("message"), True, about, plain=True,
                     kind=method, unknown=True)
            return True
        # A change to files: which ones, from the item that proposed it.
        if CODEX_ASKS[method] == "Edit" and params.get("itemId") in self.changes:
            params["files"] = self.changes[params["itemId"]]
        # A question it goes on without an answer to isn't blocking.
        blocking = not (method == "item/tool/requestUserInput" and params.get("isBlocking") is False)
        self.ask(rid, CODEX_ASKS[method], params, params.get("reason"), blocking, about, kind=method)
        return True

    def ask_own(self, item_id, questions):
        """Codex asked questions of its own (ASYNC_ASK) in message `item_id`:
        a question card, until the person answers or goes on (drop_own)."""
        rid = "%s:%s" % (ASYNC_ASK, item_id)
        with self.asks_lock:
            if rid in self.asks:
                return
        inp = {"questions": questions}
        self.ask(rid, "AskUserQuestion", inp, None, True, CodexAsk(ASYNC_ASK, None, inp), kind=ASYNC_ASK)

    def drop_own(self):
        """The person wrote in their own words: Codex's own questions they
        left unanswered go (as own_questions_open reads a thread). Takes asks_lock."""
        with self.asks_lock:
            gone = [rid for rid, ask in self.asks.items() if ask.about.method == ASYNC_ASK]
            for rid in gone:
                del self.asks[rid]
                self.h.emit("asked", id=rid, cancelled=True)
            if gone:
                self.asking()

    def answer_own(self, ask, cmd):
        """The person's answers to Codex's own questions: one message, into
        the turn that runs as Codex's terminal sends it, else the next turn.
        Skipped, nothing is sent, as in Codex's terminal."""
        given = ((cmd.get("result") or {}).get("answers") or {}) if cmd.get("behavior") == "allow" else {}
        answers = [(q, ", ".join(str(a) for a in (given.get(q["id"]) or {}).get("answers") or []))
                   for q in ask.about.params["questions"]]
        answers = [(q, a) for q, a in answers if a.strip()]
        if answers:
            self.into_turn(codex_reply(answers))

    def answered(self, what, message):
        if isinstance(what, tuple) and what[0] == "steer":
            self.steered(what[1], message)
            return
        if "error" in message and what in ("mcp", "mcp_reload"):
            self.h.emit("mcp", error=(message["error"] or {}).get("message") or "Codex refused it")
            return
        if what == "probe":
            self.probed(message["id"], message)
            return
        if what == UNNAMED_INTERRUPT:
            return
        if what == FOLLOW_UP_INTERRUPT and NO_TURN_TO_INTERRUPT in str((message.get("error") or {}).get("message")):
            return
        if what == "turn/interrupt" and "error" in message and self.stop_elsewhere(message["error"] or {}):
            return
        if "error" in message:
            text = (message["error"] or {}).get("message") or "Codex refused %s" % what
            # A message refused only while a turn runs waits for it, unsaid.
            went_back = what == "turn/start" and self.put_back(message["id"], message["error"] or {})
            if not went_back:
                self.h.emit("error", text=text)
            if what in ("turn/start", "thread/compact/start"):
                # A turn it won't start: what it's doing without it,
                # and the next queued message's turn.
                if not went_back:
                    self.not_started(message["id"])
                with self.asks_lock:
                    self.h.set(state=self.now())
                self.next_turn()
            # Without these there's no conversation: this helper is done.
            if what in ("initialize", "thread"):
                self.refused = text
            return
        plan = self.plan
        res = message.get("result") or {}
        if what == "initialize":
            self.notify("initialized")
            # The model chosen, if one was, for the thread from the start:
            # without it Codex sets a new thread up on its config's model and
            # a resumed one on the model of its last turn, and answers with
            # that, whatever the turns will run on (each turn/start names
            # settings' model).
            chosen = {"model": self.settings["model"]} if self.settings["model"] else {}
            if plan.resume and plan.fork:
                # A new thread with the conversation so far, its own id at once.
                # From a turn in it: the conversation through that turn only.
                params = dict(chosen, threadId=plan.resume, cwd=plan.cwd)
                if plan.fork_at:
                    params["lastTurnId"] = plan.fork_at
                self.request("thread/fork", params, "thread")
            elif plan.resume:
                self.request("thread/resume", dict(chosen, threadId=plan.resume, cwd=plan.cwd), "thread")
            else:
                self.request("thread/start", dict(chosen, cwd=plan.cwd), "thread")
        elif what == "thread":
            t = res.get("thread") or {}
            self.thread = t.get("id")
            # Its state says the model and effort its turns run on (turn/start
            # sends them): the ones chosen, else Codex's. So a restart, and
            # herdr-core's start again (OSC 7577), go on with them.
            self.settings["model"] = self.settings["model"] or res.get("model")
            effort = self.settings["effort"] or res.get("reasoningEffort")
            self.h.set(session=t.get("id"), log=t.get("path"), model=self.settings["model"],
                       effort=effort, title=t.get("name"), state="idle",
                       ready_ms=since_start())
            # A resumed thread's name is the one it was given (by Sheepy as it
            # began, or the person since), as a Claude Code log's own title
            # is: the person's.
            if plan.resume and not plan.fork and t.get("name"):
                self.h.set(named=True)
            self.h.emit("ready", session=t.get("id"), log=t.get("path"), model=self.settings["model"],
                        effort=effort, mode=res.get("approvalPolicy"))
            self.h.emit("session", session=t.get("id"), log=t.get("path"), model=self.settings["model"])
            # A new thread's name from the start (Codex keeps it with the thread).
            if plan.name and (not plan.resume or plan.fork) and t.get("id") and (plan.fork or not t.get("name")):
                self.h.set(title=plan.name, named=True)
                self.request("thread/name/set", {"threadId": t["id"], "name": plan.name}, "name")
            # Questions of its own still open from before (asked in a terminal, say).
            if plan.resume and not plan.fork:
                for item_id, questions in own_questions_open(t.get("turns")).items():
                    self.ask_own(item_id, questions)
            # Its MCP servers asked for on their own, so /mcp shows them at once.
            self.ask_mcp()
            self.next_turn()
        elif what == "mcp":
            self.show_mcp(mcp_codex(res.get("data")))
        elif what == "mcp_reload":
            self.ask_mcp()
        elif what == "turn/start":
            self.named((res.get("turn") or {}).get("id"), message["id"])

    def told(self, method, params):
        if method == "item/completed" and (params.get("item") or {}).get("type") == "agentMessage" \
                and params.get("threadId") in (None, self.thread):
            self.said_last = (params.get("item") or {}).get("text") or self.said_last
            # Only this thread's: Codex gives its sub-agents no such tool (root capabilities only).
            questions = codex_questions(params["item"])
            if questions:
                self.ask_own(params["item"].get("id"), questions)
        if method == "item/started" and ((params.get("item") or {}).get("type") == "fileChange"):
            it = params["item"]
            self.changes[it.get("id")] = [c.get("path") for c in it.get("changes") or [] if c.get("path")]
        if method in ("item/started", "item/completed") and params.get("threadId") in (None, self.thread):
            it = params.get("item") or {}
            if it.get("type") == "collabAgentToolCall":
                for tid in it.get("receiverThreadIds") or []:
                    self.agent_names.setdefault(tid, clip(it.get("prompt") or "", 120) or None)
            step = codex_step(it)
            if step and method == "item/started":
                self.doing.step(it.get("id"), *step)
            elif method == "item/completed":
                self.doing.done(it.get("id"))
        if method == "thread/tokenUsage/updated" and params.get("threadId") in (None, self.thread):
            # How full its context is: what its latest request held, of
            # the window it can use (Codex's own numbers). Where it
            # compacts isn't said: the window works that out (lib/doing.js).
            # After a compaction Codex counts what it kept and says so
            # here too (recompute_token_usage, codex-rs/core/src/session).
            usage = params.get("tokenUsage") or {}
            last = usage.get("last") or {}
            if isinstance(last.get("totalTokens"), int):
                self.doing.set_context(used=last["totalTokens"], max=usage.get("modelContextWindow"))
        # Another thread's turn: one of its sub-agents at work, not this one.
        if method in ("turn/started", "turn/completed") and params.get("threadId") and self.thread and params["threadId"] != self.thread:
            self.other_turn(method, params)
        elif method == "turn/started":
            self.turn_started(params)
        elif method == "turn/completed":
            self.turn_completed(params)
        elif method == "serverRequest/resolved":
            # A question settled without an answer from here (withdrawn, or the turn ended).
            self.withdraw(params.get("requestId"))
        elif method == "thread/name/updated":
            # Codex's own name, or one typed in another client: the person's only if it's the one they gave here.
            new = params.get("threadName") or params.get("name")
            self.h.set(title=new, named=bool(self.plan.name) and new == self.plan.name)
        elif method == "error" and not params.get("willRetry"):
            # One it retries on its own isn't one yet.
            self.h.emit("error", text=((params.get("error") or {}).get("message")) or "Codex hit an error")
            with self.queue_lock:
                # On this thread while a /compact is unsettled, so no turn's:
                # a /compact Codex won't run (see starts). Its Stop goes with
                # it, unless its probe is unanswered (see released).
                rejected = self.compacting() if params.get("threadId") == self.thread else []
                for rid in rejected:
                    st = self.unsettled(rid)
                    if rid in self.probes.values() and self.asked.get(rid, ("",))[0] == COMPACT:
                        self.released[rid] = st["stop"]
            for rid in rejected:
                self.named(None, rid)

    def other_turn(self, method, params):
        """A sub-agent's turn started or ended: background work, whose
        questions go with it, as the main turn's do."""
        if method == "turn/started":
            self.others[params["threadId"]] = now_ms()
            self.doing.task(params["threadId"], "agent", self.agent_names.get(params["threadId"]))
        else:
            self.others.pop(params["threadId"], None)
            status = (params.get("turn") or {}).get("status")
            self.doing.task_end(params["threadId"], "failed" if status == "failed" else "stopped" if status == "interrupted" else "done")
        with self.asks_lock:
            if method == "turn/completed":
                self.withdraw_turn((params.get("turn") or {}).get("id"))
            self.asking(background=[{"kind": "agent", "since": at} for at in self.others.values()])

    def turn_started(self, params):
        turn_id = (params.get("turn") or {}).get("id")
        with self.queue_lock:
            if turn_id and turn_id not in self.finished and turn_id not in self.running:
                self.running.append(turn_id)
            # The turn that refused a message, named.
            unknown = next((st for st in self.starts if st["rid"] is None), None)
            if unknown is not None:
                self.starts.remove(unknown)
            stops = unknown is not None and unknown["stop"]
            # A /compact's turn (Codex runs one at a time, and nothing
            # else of the helper's was sent), or one Codex started on
            # its own that the /compact replaces (see compacted): it
            # settles that start.
            compaction = self.compacting()
            own = self.unstarted.pop(turn_id, None)
            for gone in [t for t, u in self.unstarted.items() if u["late"]]:
                del self.unstarted[gone]
            if own is not None:
                stops = stops or own["stop"]
            else:
                # Another turn: one that takes a message still
                # unstarted, so a Stop for it goes here.
                for u in self.unstarted.values():
                    stops = stops or u["stop"]
                    u["stop"] = False
            stopping = turn_id if stops and turn_id not in self.interrupted else None
            if stopping:
                self.interrupted.add(stopping)
            # The Stop asked Codex to stop it before it was named, which may have.
            follow_up = unknown is not None and unknown.get("unnamed")
        if stopping:
            self.interrupt(stopping, FOLLOW_UP_INTERRUPT if follow_up else None)
        for rid in compaction:
            self.named(turn_id, rid)
        self.busy()

    def turn_completed(self, params):
        self.doing.turn_over()
        t = params.get("turn") or {}
        # A turn is over, even one Codex never named (the one that
        # refused a message), and a /compact's start, or a probe's,
        # has none now. A message's start still waits for its answer.
        # Not a /compact's that a turn ending as interrupted leaves
        # unsure (see compacted): Codex is asked again which turn runs.
        with self.queue_lock:
            turn_id = t.get("id")
            replaced = t.get("status") == "interrupted"
            over = [] if replaced else self.compacting()
            again = self.compacted.get(turn_id) if replaced else None
            if not replaced:
                self.compacted.pop(turn_id, None)
            if again is not None:
                # Not the compaction, or it was, and a Stop from here
                # (now or for this /compact before) may have stopped it.
                self.starts.append({"rid": again["rid"], "stop": False, "again": again["again"] or turn_id in self.interrupted})
                self.asked[again["rid"]] = (COMPACT, ())
            reprobe = []
            for rid in self.compacting() if replaced else []:
                if rid not in self.probes.values():
                    reprobe.append(self.new_id())
                    self.probes[reprobe[-1]] = rid
            if turn_id in self.running:
                self.running.remove(turn_id)
            else:
                self.starts[:] = [st for st in self.starts if st["rid"] is not None]
            if turn_id:
                self.finished.add(turn_id)
            self.unstarted.pop(turn_id, None)
            # A message still unstarted ran within this turn, or
            # starts next: it no longer holds the queue, and the next
            # turn that starts forgets it.
            for gone, u in self.unstarted.items():
                u["late"] = True
                if gone in self.running:
                    self.running.remove(gone)
        if t.get("status") == "failed":
            why = ((t.get("error") or {}).get("message")) or "the turn failed"
            self.h.emit("error", text=why)
            self.h.set(failed={"at": now_ms(), "text": clip(why)})
        else:
            # The latest turn's, as for Claude Code: a later turn that ends well has none.
            self.h.set(failed=None)
        if t.get("status") == "interrupted":
            self.h.set(stopped=True)
        with self.asks_lock:
            # The questions this turn asked go with it; a sub-agent's
            # still waits, and so does one with no turn.
            self.withdraw_turn(t.get("id"))
            self.asking(turns=self.h.state.get("turns", 0) + 1, reply=first_line(self.said_last))
        for rid in over:
            self.named(None, rid)
        for pid in reprobe:
            self.ask_turn(pid)
        self.next_turn()

    # ---- Sheepy's commands

    def do_send(self, cmd):
        text = cmd.get("text") or ""
        # Codex's slash commands aren't words to it here: its own requests, or said.
        if text.startswith("/"):
            name = text.split()[0]
            # Before the thread is ready it waits, as a message does.
            if name != COMPACT:
                self.h.emit("error", text="Codex's %s isn't available in Sheepy's chat: open the session in a terminal to use it." % name)
                return
            # A turn of its own, so it starts or waits as a message does.
            text, images = COMPACT, []
        else:
            images = save_images(self.h.dir, cmd.get("images"))
            self.doing.forget_finished()
            self.sent(text)
            self.drop_own()
        self.submit(text, images)

    def submit(self, text, images):
        """A turn for `text` now, if nothing holds the queue, else queued. Takes queue_lock."""
        with self.queue_lock:
            start_now = self.thread is not None and not self.queue and not self.own_turn()
            if start_now:
                rid = self.begin(text, images)
            else:
                self.queue.append((text, images))
        if start_now:
            self.start(rid, text, images)
        else:
            self.queued()

    def do_interrupt(self, _cmd):
        # The turns that run stop now; a start Codex hasn't settled
        # keeps the Stop, for its turn once Codex names it (a
        # /compact's once it starts), and so do a turn not yet started
        # and a /compact an error released whose probe is unanswered.
        with self.queue_lock:
            # Not a turn Codex hasn't said started: it may never.
            stopping = [turn_id for turn_id in self.running if turn_id not in self.unstarted]
            self.interrupted.update(stopping)
            for st in self.starts:
                st["stop"] = True
            for u in self.unstarted.values():
                u["stop"] = True
            for rid in self.released:
                self.released[rid] = True
            stopped = bool(stopping or self.starts or self.unstarted or self.released)
            unnamed = not self.running and any(st["rid"] is None for st in self.starts)
            for st in self.starts:
                if unnamed and st["rid"] is None:
                    st["unnamed"] = True
        if stopped:
            self.h.set(stopped=True)
        for turn_id in stopping:
            self.interrupt(turn_id)
        if unnamed:
            self.interrupt_unnamed()

    def do_steer(self, _cmd):
        if self.steer() is None:
            self.h.emit("notice", text="Codex isn't running a turn your messages can go into: they go when it's ready", **{"from": "helper"})

    def do_model(self, cmd):
        self.settings["model"] = cmd.get("model")
        self.h.set(model=cmd.get("model"))

    def do_effort(self, cmd):
        self.settings["effort"] = cmd.get("effort")
        self.h.set(effort=cmd.get("effort"))

    def do_mcp_reconnect(self, _cmd):
        """Codex reloads its servers all together."""
        self.mcp_rechecks = 0
        self.request("config/mcpServer/reload", None, "mcp_reload")

    def ask_mcp(self):
        self.request("mcpServerStatus/list", self.mcp_params(), "mcp")

    def reply(self, rid, ask, cmd):
        method = ask.about.method
        allow = cmd.get("behavior") == "allow"
        if method == ASYNC_ASK:
            self.answer_own(ask, cmd)
            return
        if method not in CODEX_ASKS:
            self.refuse(rid, "The person declined it in Sheepy's chat")
            return
        if method == "item/permissions/requestApproval":
            # What it asked for, granted for the turn or the session; nothing when denied.
            result = {"permissions": (ask.about.params.get("permissions") or {}) if allow else {},
                      "scope": "session" if allow and cmd.get("decision") == "acceptForSession" else "turn"}
        elif cmd.get("result") is not None:
            result = cmd["result"]
        elif method in ("execCommandApproval", "applyPatchApproval"):
            result = {"decision": "approved" if allow else "denied"}
        else:
            result = {"decision": cmd.get("decision") or ("accept" if allow else "decline")}
        self.respond(rid, result)
