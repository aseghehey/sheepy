# Kiro's sessions (part of the discovery script: agents.py): kiro-cli's, as
# either of its engines keeps them. Its v3 engine:
#
#   ~/.kiro/sessions/<hash>/<id>/session.json    its title, folder, model
#   ~/.kiro/sessions/<hash>/<id>/messages.jsonl  its log, from its first message
#   ~/.kiro/session-leases/<id>.lease            who runs it now: { pid,
#       parentPid, clientName }, from its first message until it's left
#
# A lease's `pid` is Kiro's engine and `parentPid` what started the engine.
# The kiro-cli the person started is further up, past any wrapper.
#
# Its v2 engine (kiro-cli 2's own, and its default there), whose ids are a
# UUID alone where v3's have `sess_` before it:
#
#   ~/.kiro/sessions/cli/<id>.json    its title, folder, model, its turns
#   ~/.kiro/sessions/cli/<id>.jsonl   its log, empty until its first message
#   ~/.kiro/sessions/cli/<id>.lock    who runs it now: { pid, started_at },
#       from when it's opened until it's left
#
# A lock's `pid` is the engine, `kiro-cli acp`, which kiro-cli chat's screen
# starts. It outlives a crash, and names nothing else.
KIRO_HOME = os.path.expanduser("~/.kiro")
KIRO_V2 = os.path.join(KIRO_HOME, "sessions", "cli")
# The client name of Kiro's own terminal screen. Other programs run sessions
# through Kiro too (Sheepy's chats, an editor, a scheduler), each by its own
# name: those are theirs to show.
KIRO_SCREEN = "kiro-cli"
KIRO_PROGRAMS = ("kiro-cli", "kiro-cli-chat")
# The options before its command that are followed by a value (kiro-cli --help).
KIRO_VALUED = ("--agent", "--resume-id", "--repo")
# The title it gives a session until its first message names it.
KIRO_UNTITLED = "New Session"
# What --effort takes (kiro-cli chat --help). Its list of models doesn't say
# which of them each model has.
KIRO_EFFORTS = ["low", "medium", "high", "xhigh", "max"]


def read_json(path):
    """The JSON object in the file at `path`; {} when it can't be read."""
    try:
        with open(path) as f:
            d = json.load(f)
    except (OSError, ValueError):
        return {}
    return d if isinstance(d, dict) else {}


def is_kiro(words):
    return bool(words) and os.path.basename(words[0]) in KIRO_PROGRAMS


def kiro_v2(sid):
    """Whether `sid` is a session of Kiro's v2 engine."""
    return bool(re.fullmatch(r"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", sid or ""))


def kiro_command(words):
    """The command a Kiro command line runs: its first word that isn't an
    option or an option's value; `chat` with none."""
    return next((word for before, word in zip(words, words[1:])
                 if not word.startswith("-") and before not in KIRO_VALUED), "chat")


def is_kiro_screen(words):
    """Whether a Kiro command line opens its terminal screen (`kiro-cli`, or
    its `chat`), not another command of it or one answer (--no-interactive)."""
    return is_kiro(words) and kiro_command(words) == "chat" and "--no-interactive" not in words


def is_kiro_engine(words):
    """Whether a command line runs an engine of Kiro's: v3's (node's
    acp-server.js) or v2's (`kiro-cli acp`)."""
    if is_kiro(words):
        return kiro_command(words) == "acp"
    return bool(words) and os.path.basename(words[0]) == "node" and any(os.path.basename(word) == "acp-server.js" for word in words)


@once_per_run
def kiro_leases():
    """The sessions Kiro runs now, as (session id, client name, the processes
    above its engine). A lease outlives a crash, and its pids may be other
    programs' by then: it counts while its engine still runs under the parent
    it names."""
    procs = all_processes()
    held = []
    for path in glob.glob(os.path.join(KIRO_HOME, "session-leases", "*.lease")):
        lease = read_json(path)
        engine, parent = lease.get("pid"), lease.get("parentPid")
        if isinstance(engine, int) and engine in procs and procs[engine][0] == parent:
            held.append((os.path.basename(path)[:-len(".lease")], lease.get("clientName"), above(engine, procs)))
    return held


@once_per_run
def kiro_locks():
    """The sessions Kiro's v2 engine runs now, as kiro_leases has them: each
    one's engine holds its lock, from Kiro's own screen (the chain above it
    says whose). A lock outlives a crash, and its pid may be another
    program's by then: it counts while a Kiro runs as that pid that didn't
    start after the lock was written."""
    procs = all_processes()
    held = []
    for path in glob.glob(os.path.join(KIRO_V2, "*.lock")):
        sid, engine = os.path.basename(path)[:-len(".lock")], read_json(path).get("pid")
        if not kiro_v2(sid) or not isinstance(engine, int) or not is_kiro(procs.get(engine, (0, []))[1]):
            continue
        began, at = started_at(engine), written(path)
        if began is not None and at is not None and began > at + CLOCK_SLACK:
            continue
        held.append((sid, KIRO_SCREEN, above(engine, procs)))
    return held


def kiro_sessions_of(pid):
    """The sessions Kiro process `pid` runs, of any client name. Not those of
    a Kiro started below another Kiro's engine: that one's are its own."""
    found = []
    for sid, client, chain in kiro_leases() + kiro_locks():
        engine_above = next((i for i, p in enumerate(chain) if is_kiro_engine(command_line(p))), len(chain))
        if pid in chain[:engine_above]:
            found.append((sid, client))
    return found


def kiro_session_of(pid):
    """The id of the session Kiro process `pid` is on: the one it holds the
    lease of, else, before its first message there, the one its command line
    resumes. None when neither says, or it runs several."""
    held = kiro_sessions_of(pid)
    if held:
        return held[0][0] if len(held) == 1 else None
    words = command_words(pid)
    words = [part for word in words for part in (word.split("=", 1) if word.startswith("--resume-id=") else [word])]
    return next((after for word, after in zip(words, words[1:]) if word == "--resume-id"), None)


def kiro_folder(sid):
    """The folder Kiro's v3 engine keeps session `sid` in, or None. A folder
    reached by two paths has two: the one with its log, then."""
    if not re.fullmatch(r"[0-9A-Za-z_-]+", sid or ""):
        return None
    folders = glob.glob(os.path.join(KIRO_HOME, "sessions", "*", sid))
    log = newest([log for log in map(kiro_log, folders) if log])
    return os.path.dirname(log) if log else newest(folders)


def kiro_log(folder):
    """The log in a v3 session's folder, or None before its first message."""
    log = os.path.join(folder, "messages.jsonl") if folder else None
    return log if log and os.path.isfile(log) else None


def kiro_files(sid):
    """Session `sid`'s log, once it has a message, and the file Kiro keeps
    what it knows of it in, once the session is there: (log, about), each
    None until then."""
    if kiro_v2(sid):
        log, about = (os.path.join(KIRO_V2, sid + ext) for ext in (".jsonl", ".json"))
        try:
            log = log if os.path.getsize(log) else None
        except OSError:
            log = None
        return log, about if os.path.isfile(about) else None
    folder = kiro_folder(sid)
    return kiro_log(folder), os.path.join(folder, "session.json") if folder else None


def kiro_about_of(log):
    """The file Kiro keeps what it knows of the session whose log is `log` in."""
    return log[:-len("l")] if os.path.basename(os.path.dirname(log)) == "cli" else os.path.join(os.path.dirname(log), "session.json")


def kiro_about(path):
    """What a session's own file says of it, whichever engine's: its title
    (None until it's named), folder, model, effort, when it was last
    written, and whether a person opened it."""
    about = read_json(path) if path else {}
    if os.path.basename(path or "") == "session.json":
        title = about.get("title")
        paths = about.get("workspacePaths")
        return {"title": title if title and title != KIRO_UNTITLED else None,
                "cwd": paths[0] if isinstance(paths, list) and paths else None,
                "model": about.get("modelId"), "effort": about.get("effortLevel"),
                "modified": about.get("lastModifiedAt"), "person": kiro_opened_by_a_person(about)}
    # v2's: what it runs on is in its state, the effort where the model takes one.
    state = (about.get("session_state") or {}).get("rts_model_state") or {}
    overrides = ((state.get("additional_fields") or {}).get("overrides") or {}).get("output_config") or {}
    return {"title": about.get("title") or None, "cwd": about.get("cwd"),
            "model": (state.get("model_info") or {}).get("model_id"), "effort": overrides.get("effort"),
            # It doesn't say who opened it: its screen's, Sheepy's and other
            # programs' are all `subagent`.
            "modified": about.get("updated_at"), "person": True}


def kiro_opened_by_a_person(about):
    """Whether a v3 session is one a person opened, in Kiro's screen or in
    Sheepy, or a fork of one. session.json doesn't name who made it: those
    have the thinking setting, or a parent; the ones other programs make for
    themselves, which can be hundreds, have neither."""
    settings = ((about.get("_meta") or {}).get("kiro") or {}).get("settings") or {}
    return "thinking" in settings or bool(about.get("parentSessionId"))


def kiro_kept():
    """Every session Kiro keeps, whichever engine's: (id, log, its own file)."""
    for path in glob.glob(os.path.join(KIRO_HOME, "sessions", "*", "*", "session.json")):
        folder = os.path.dirname(path)
        yield os.path.basename(folder), kiro_log(folder), path
    for path in glob.glob(os.path.join(KIRO_V2, "*.json")):
        sid = os.path.basename(path)[:-len(".json")]
        if kiro_v2(sid):
            yield (sid,) + kiro_files(sid)


class KiroFinder(Finder):
    def runs(self, words):
        return is_kiro(words)

    def running(self):
        found = []
        for pid, (_, tty, _) in processes().items():
            if tty in ("?", "??", "-", "") or not is_kiro_screen(command_line(pid)):
                continue
            if any(is_agent(command_line(p)) for p in above(pid, all_processes())):
                continue
            if any(client != KIRO_SCREEN for _, client in kiro_sessions_of(pid)):
                continue
            sid = kiro_session_of(pid)
            log, path = kiro_files(sid)
            about = kiro_about(path)
            found.append(session("kiro", pid, about["cwd"] or cwd_of(pid), sid if path else None, log, about["title"]))
        return found

    def log_of(self, pid, pids):
        return kiro_files(kiro_session_of(pid))[0]

    def latest(self, log):
        about = kiro_about(kiro_about_of(log))
        if not about["model"]:
            return None
        return about["model"], about["effort"] or "", about["modified"] or ""

    def saved(self, limit=200):
        kept = []
        for sid, log, path in kiro_kept():
            about = kiro_about(path)
            if not log or not about["person"]:
                continue
            kept.append({"agent": "kiro", "session": sid, "name": about["title"],
                         "first": None if about["title"] else "Untitled session", "project": about["cwd"],
                         "last_ts": epoch_ms(about["modified"]), "file": log,
                         "model": about["model"], "effort": about["effort"]})
        kept.sort(key=lambda t: -t["last_ts"])
        return kept[:limit]

    def models(self, program):
        """Kiro's own list. Its names are its ids."""
        try:
            offered = json.loads(run(program, "chat", "--list-models", "--format", "json", limit=30) or "{}")
        except ValueError:
            offered = {}
        models = [{"slug": m["model_id"], "name": m.get("model_name") or m["model_id"], "efforts": KIRO_EFFORTS, "effort": None}
                  for m in offered.get("models") or [] if m.get("model_id")]
        return {"models": models, "default": offered.get("default_model")}
