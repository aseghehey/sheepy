# Kiro's sessions (part of the discovery script: agents.py): kiro-cli's, as
# its v3 engine keeps them.
#
#   ~/.kiro/sessions/<hash>/<id>/session.json    its title, folder, model
#   ~/.kiro/sessions/<hash>/<id>/messages.jsonl  its log, from its first message
#   ~/.kiro/session-leases/<id>.lease            who runs it now: { pid,
#       parentPid, clientName }, from its first message until it's left
#
# A lease's `pid` is Kiro's engine and `parentPid` what started the engine.
# The kiro-cli the person started is further up, past any wrapper.
KIRO_HOME = os.path.expanduser("~/.kiro")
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


def is_kiro_screen(words):
    """Whether a Kiro command line opens its terminal screen (`kiro-cli`, or
    its `chat`), not another command of it or one answer (--no-interactive)."""
    command = next((word for before, word in zip(words, words[1:])
                    if not word.startswith("-") and before not in KIRO_VALUED), "chat")
    return is_kiro(words) and command == "chat" and "--no-interactive" not in words


def is_kiro_engine(words):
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


def kiro_sessions_of(pid):
    """The sessions Kiro process `pid` runs, of any client name. Not those of
    a Kiro started below another Kiro's engine: that one's are its own."""
    found = []
    for sid, client, chain in kiro_leases():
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
    """The folder Kiro keeps session `sid` in, or None. A folder reached by
    two paths has two: the one with its log, then."""
    if not re.fullmatch(r"[0-9A-Za-z_-]+", sid or ""):
        return None
    folders = glob.glob(os.path.join(KIRO_HOME, "sessions", "*", sid))
    log = newest([log for log in map(kiro_log, folders) if log])
    return os.path.dirname(log) if log else newest(folders)


def kiro_log(folder):
    """The log in a session's folder, or None before its first message."""
    log = os.path.join(folder, "messages.jsonl") if folder else None
    return log if log and os.path.isfile(log) else None


def kiro_title(about):
    """A session's title, by its session.json; None until it's named."""
    title = about.get("title")
    return title if title and title != KIRO_UNTITLED else None


def kiro_cwd(about):
    """The folder a session works in, by its session.json."""
    paths = about.get("workspacePaths")
    return paths[0] if isinstance(paths, list) and paths else None


def kiro_opened_by_a_person(about):
    """Whether a session is one a person opened, in Kiro's screen or in
    Sheepy, or a fork of one. session.json doesn't name who made it: those
    have the thinking setting, or a parent; the ones other programs make for
    themselves, which can be hundreds, have neither."""
    settings = ((about.get("_meta") or {}).get("kiro") or {}).get("settings") or {}
    return "thinking" in settings or bool(about.get("parentSessionId"))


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
            folder = kiro_folder(kiro_session_of(pid))
            about = read_json(os.path.join(folder, "session.json")) if folder else {}
            sid = os.path.basename(folder) if folder else None
            found.append(session("kiro", pid, kiro_cwd(about) or cwd_of(pid), sid, kiro_log(folder), kiro_title(about)))
        return found

    def log_of(self, pid, pids):
        return kiro_log(kiro_folder(kiro_session_of(pid)))

    def latest(self, log):
        about = read_json(os.path.join(os.path.dirname(log), "session.json"))
        if not about.get("modelId"):
            return None
        return about["modelId"], about.get("effortLevel") or "", about.get("lastModifiedAt") or ""

    def saved(self, limit=200):
        kept = []
        for path in glob.glob(os.path.join(KIRO_HOME, "sessions", "*", "*", "session.json")):
            about, folder = read_json(path), os.path.dirname(path)
            log = kiro_log(folder)
            if not log or not kiro_opened_by_a_person(about):
                continue
            kept.append({"agent": "kiro", "session": os.path.basename(folder), "name": kiro_title(about),
                         "first": None if kiro_title(about) else "Untitled session", "project": kiro_cwd(about),
                         "last_ts": epoch_ms(about.get("lastModifiedAt")), "file": log,
                         "model": about.get("modelId"), "effort": about.get("effortLevel")})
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
