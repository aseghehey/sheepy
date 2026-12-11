# Sheepy's agent helper: runs Claude Code or Codex through their own
# structured protocols (Claude Code's stream-json control protocol, the one
# its Agent SDK speaks; Codex's app-server), in a herdr-core terminal, so the
# agent outlives Sheepy's window. Sheepy talks to it through files in its
# folder, written and read over herdr-core like any other:
#
#   <dir>/inbox/<n>.json   Sheepy's commands, taken in name order, then removed:
#                          send, answer, interrupt, model, effort, mode, stop
#   <dir>/events.jsonl     what happens, one JSON object a line: ready (it takes
#                          messages), session (its id and log, once known),
#                          status, ask, asked, commands, queue, notice, error, exit
#   <dir>/state            the latest of it, for the sidebar: agent, state,
#                          session, log, model, effort, title, turns (finished,
#                          for unread), pid, updated
#
# The conversation itself is the agent's own log (Claude Code's
# ~/.claude/projects/…/<id>.jsonl, Codex's rollout): Sheepy reads it as
# before, and `claude --resume <id>` / `codex resume <id>` open it in a
# terminal once this has stopped.
#
#   python3 sheepy_agent.py <dir> claude|codex <cwd> <program> [--resume <id>]
#                           [--model <m>] [--effort <e>]
#
# Python 3.7 and the standard library only, like agents.py.
import glob, json, os, subprocess, sys, threading, time

POLL = 0.15
# This helper's version, in its state: Sheepy restarts an idle session's
# helper on its own when it's older (src/lib/helper.js HELPER_VERSION).
VERSION = 3


class Helper:
    def __init__(self, folder, agent):
        self.dir = folder
        self.agent = agent
        self.lock = threading.Lock()
        self.state = {"agent": agent, "state": "starting", "session": None, "log": None, "model": None,
                      "effort": None, "title": None, "turns": 0, "pid": os.getpid(), "updated": 0, "version": VERSION}
        os.makedirs(os.path.join(folder, "inbox"), exist_ok=True)
        open(os.path.join(folder, "events.jsonl"), "a").close()

    def emit(self, event_type, **fields):
        # Not "kind": an event's fields may have one (Codex's asks do).
        event = dict(fields, t=event_type, at=int(time.time() * 1000))
        with self.lock:
            with open(os.path.join(self.dir, "events.jsonl"), "a") as f:
                f.write(json.dumps(event) + "\n")

    def set(self, **fields):
        changed = "state" in fields and fields["state"] != self.state.get("state")
        with self.lock:
            self.state.update(fields)
            self.state["updated"] = int(time.time() * 1000)
            tmp = os.path.join(self.dir, "state.tmp")
            with open(tmp, "w") as f:
                json.dump(self.state, f)
            os.replace(tmp, os.path.join(self.dir, "state"))
        if changed:
            self.emit("status", state=fields["state"])

    def commands(self):
        """Sheepy's commands, oldest first, each read once."""
        inbox = os.path.join(self.dir, "inbox")
        while True:
            for name in sorted(os.listdir(inbox)):
                if not name.endswith(".json"):
                    continue
                path = os.path.join(inbox, name)
                try:
                    with open(path) as f:
                        cmd = json.load(f)
                except Exception as e:
                    self.emit("error", text="unreadable command %s: %s" % (name, e))
                    cmd = None
                try:
                    os.remove(path)
                except OSError:
                    pass
                if cmd:
                    yield cmd
            time.sleep(POLL)


def say(text):
    """What a person attached to this terminal sees."""
    sys.stdout.write(text + "\n")
    sys.stdout.flush()


# ---------------------------------------------------------------- Claude Code

def claude_log(session):
    hits = glob.glob(os.path.expanduser("~/.claude/projects/*/%s.jsonl" % session))
    return hits[0] if hits else None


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


def make_title(program, cwd, first):
    """A short title for a session from its first message, by a small, fast
    model, saved nowhere (Claude Code titles its own sessions this way)."""
    try:
        out = subprocess.run([program, "-p", "--no-session-persistence", "--model", "haiku", "--output-format", "text",
                              TITLE_ASK + first[:2000]], cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, universal_newlines=True, timeout=60)
    except Exception:
        return None
    line = (out.stdout or "").strip().splitlines()[0].strip().strip('"\'`*#. ') if (out.stdout or "").strip() else ""
    return line[:60] or None


def short(text, n=48):
    """A first message cut to a title's length, at a word."""
    text = " ".join(str(text).split())
    if len(text) <= n:
        return text
    cut = text[:n].rsplit(" ", 1)[0]
    return (cut or text[:n]) + "…"


def run_claude(h, cwd, program, resume, model, effort, name=None):
    argv = [program, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
            "--permission-prompt-tool", "stdio", "--dangerously-skip-permissions"]
    if resume:
        argv += ["--resume", resume]
    elif name:
        # Its name from the start, kept in its log as the person's own
        # (as /rename does): it's never renamed from the conversation.
        argv += ["--name", name]
    if model:
        argv += ["--model", model]
    if effort:
        argv += ["--effort", effort]
    p = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         universal_newlines=True, bufsize=1)
    out_lock = threading.Lock()
    asks = {}
    seq = [0]

    def send(obj):
        with out_lock:
            p.stdin.write(json.dumps(obj) + "\n")
            p.stdin.flush()

    def control(subtype, **fields):
        seq[0] += 1
        rid = "sheepy-%d" % seq[0]
        send({"type": "control_request", "request_id": rid, "request": dict(fields, subtype=subtype)})
        return rid

    init = control("initialize", hooks=None)
    h.set(state="starting", session=resume, model=model, effort=effort)
    naming = {"named": False, "asked": False, "done": False}
    if name and not resume:
        naming["named"] = naming["done"] = True
        h.set(title=name)

    def name_it():
        """The session's title: the person's name for it, else Claude Code's,
        else one made from its first message (once), shown meanwhile cut short."""
        log = h.state.get("log")
        if naming["named"] or naming["done"] or not log:
            return
        named, title, first = log_names(log)
        if named:
            naming["named"] = naming["done"] = True
            h.set(title=named)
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
                t = make_title(program, cwd, first)
                if t and not naming["named"]:
                    naming["done"] = True
                    h.set(title=t)
            threading.Thread(target=ask, daemon=True).start()

    def read():
        for line in p.stdout:
            try:
                m = json.loads(line)
            except ValueError:
                continue
            t = m.get("type")
            if t == "system" and m.get("subtype") == "init":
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
                if r.get("request_id") == init and r.get("subtype") == "success":
                    h.set(state="idle")
                    if resume:
                        h.set(log=claude_log(resume))
                        name_it()
                    h.emit("ready", session=resume, log=h.state.get("log"), model=model)
                    cmds = (r.get("response") or {}).get("commands") or []
                    h.emit("commands", commands=[{"name": c.get("name"), "help": c.get("description"), "args": c.get("argumentHint")} for c in cmds])
                elif r.get("subtype") == "error":
                    h.emit("error", text=r.get("error") or "the agent refused a command")
            elif t == "control_request":
                r = m.get("request") or {}
                if r.get("subtype") == "can_use_tool":
                    asks[m["request_id"]] = r
                    h.emit("ask", id=m["request_id"], tool=r.get("tool_name"), input=r.get("input"),
                           suggestions=r.get("permission_suggestions") or [], reason=r.get("decision_reason"))
                    h.set(state="waiting")
                else:
                    # Nothing else is asked of a host like this one: say it isn't done.
                    send({"type": "control_response", "response": {"subtype": "error", "request_id": m["request_id"], "error": "not supported by Sheepy"}})
            elif t == "control_cancel_request":
                rid = m.get("request_id")
                if asks.pop(rid, None) is not None:
                    h.emit("asked", id=rid, cancelled=True)
                    h.set(state="working")
            elif t in ("assistant", "user", "stream_event"):
                if h.state["state"] not in ("working", "waiting"):
                    h.set(state="working")
            elif t == "result":
                if m.get("is_error"):
                    h.emit("error", text=m.get("result") or m.get("subtype") or "the turn failed")
                h.set(state="idle", turns=h.state.get("turns", 0) + 1)
                name_it()
        h.emit("exit", code=p.wait())

    def errors():
        for line in p.stderr:
            line = line.strip()
            if line:
                h.emit("notice", text=line[:500])

    threading.Thread(target=read, daemon=True).start()
    threading.Thread(target=errors, daemon=True).start()
    say("Sheepy runs Claude Code here%s. Open it in a terminal from Sheepy to use it here." % (" (session %s)" % resume if resume else ""))

    for cmd in h.commands():
        if p.poll() is not None:
            break
        c = cmd.get("c")
        try:
            if c == "send":
                content = cmd.get("text") or ""
                if content.startswith("/rename ") and content[8:].strip():
                    naming["named"] = True
                    h.set(title=content[8:].strip())
                if cmd.get("images"):
                    content = [{"type": "text", "text": content}] + [
                        {"type": "image", "source": {"type": "base64", "media_type": "image/%s" % i.get("ext", "png"), "data": i["data"]}}
                        for i in cmd["images"]]
                send({"type": "user", "message": {"role": "user", "content": content}})
                h.set(state="working")
            elif c == "answer":
                rid = cmd.get("id")
                r = asks.pop(rid, None)
                if r is None:
                    h.emit("error", text="that question was already answered")
                    continue
                if cmd.get("behavior") == "allow":
                    resp = {"behavior": "allow", "updatedInput": cmd.get("updatedInput") or r.get("input") or {}}
                    if cmd.get("updatedPermissions"):
                        resp["updatedPermissions"] = cmd["updatedPermissions"]
                else:
                    resp = {"behavior": "deny", "message": cmd.get("message") or "The person said no."}
                    if cmd.get("interrupt"):
                        resp["interrupt"] = True
                send({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": resp}})
                h.emit("asked", id=rid, behavior=resp["behavior"])
                h.set(state="working" if not asks else "waiting")
            elif c == "interrupt":
                control("interrupt")
            elif c == "model":
                control("set_model", model=cmd.get("model"))
                h.set(model=cmd.get("model"))
            elif c == "mode":
                control("set_permission_mode", mode=cmd.get("mode"))
                h.set(mode=cmd.get("mode"))
            elif c == "stop":
                break
            else:
                h.emit("error", text="unknown command %r" % c)
        except (BrokenPipeError, OSError) as e:
            h.emit("error", text="the agent stopped taking input: %s" % e)
            break
    stop(p)
    h.set(state="exited")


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


def run_codex(h, cwd, program, resume, model, effort, name=None):
    p = subprocess.Popen([program, "app-server"], cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, universal_newlines=True, bufsize=1)
    out_lock = threading.Lock()
    seq = [0]
    pending = {}  # our request id -> what it was
    asks = {}     # Codex's request id -> method
    thread = [None]
    turn = [None]  # the turn in progress
    queue = []     # messages sent while a turn runs: the next turn's
    settings = {"model": model, "effort": effort}
    changes = {}   # a proposed change's item id -> the files it touches
    first = [True]

    def write(obj):
        with out_lock:
            p.stdin.write(json.dumps(obj) + "\n")
            p.stdin.flush()

    def request(method, params, what=None):
        seq[0] += 1
        pending[seq[0]] = what or method
        write({"jsonrpc": "2.0", "id": seq[0], "method": method, "params": params})

    def start_turn(text):
        params = {"threadId": thread[0], "input": [{"type": "text", "text": text}]}
        if settings["model"]:
            params["model"] = settings["model"]
        if settings["effort"]:
            params["effort"] = settings["effort"]
        request("turn/start", params)
        h.set(state="working")

    def next_turn():
        if queue and turn[0] is None and thread[0]:
            start_turn(queue.pop(0))
            h.emit("queue", texts=list(queue))

    def read():
        for line in p.stdout:
            try:
                m = json.loads(line)
            except ValueError:
                continue
            method = m.get("method")
            if "id" in m and method:  # Codex asks us
                if method in CODEX_ASKS:
                    asks[m["id"]] = method
                    par = dict(m.get("params") or {})
                    # A change to files: which ones, from the item that proposed it.
                    if CODEX_ASKS[method] == "Edit" and par.get("itemId") in changes:
                        par["files"] = changes[par["itemId"]]
                    h.emit("ask", id=m["id"], tool=CODEX_ASKS[method], kind=method, input=par,
                           reason=par.get("reason"))
                    h.set(state="waiting")
                else:
                    write({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": "not supported by Sheepy"}})
                continue
            if "id" in m:  # an answer to us
                what = pending.pop(m["id"], None)
                if "error" in m:
                    h.emit("error", text=(m["error"] or {}).get("message") or "Codex refused %s" % what)
                    if what == "turn/start":
                        h.set(state="idle")
                    continue
                res = m.get("result") or {}
                if what == "initialize":
                    write({"jsonrpc": "2.0", "method": "initialized"})
                    if resume:
                        request("thread/resume", {"threadId": resume, "cwd": cwd}, "thread")
                    else:
                        request("thread/start", {"cwd": cwd}, "thread")
                elif what == "thread":
                    t = res.get("thread") or {}
                    thread[0] = t.get("id")
                    settings["model"] = settings["model"] or res.get("model")
                    h.set(session=t.get("id"), log=t.get("path"), model=res.get("model"),
                          effort=settings["effort"] or res.get("reasoningEffort"), title=t.get("name"), state="idle")
                    h.emit("ready", session=t.get("id"), log=t.get("path"), model=res.get("model"),
                           effort=res.get("reasoningEffort"), mode=res.get("approvalPolicy"))
                    h.emit("session", session=t.get("id"), log=t.get("path"), model=res.get("model"))
                    # A new thread's name from the start (Codex keeps it with the thread).
                    if name and not resume and not t.get("name") and t.get("id"):
                        h.set(title=name)
                        request("thread/name/set", {"threadId": t["id"], "name": name}, "name")
                    next_turn()
                elif what == "turn/start":
                    turn[0] = ((res.get("turn") or {}).get("id")) or turn[0]
                continue
            par = m.get("params") or {}
            if method == "item/started" and ((par.get("item") or {}).get("type") == "fileChange"):
                it = par["item"]
                changes[it.get("id")] = [c.get("path") for c in it.get("changes") or [] if c.get("path")]
            if method == "turn/started":
                turn[0] = (par.get("turn") or {}).get("id") or turn[0]
                h.set(state="working")
            elif method == "turn/completed":
                t = par.get("turn") or {}
                turn[0] = None
                if t.get("status") == "failed":
                    h.emit("error", text=((t.get("error") or {}).get("message")) or "the turn failed")
                h.set(state="idle", turns=h.state.get("turns", 0) + 1)
                next_turn()
            elif method == "thread/name/updated":
                h.set(title=par.get("threadName") or par.get("name"))
            elif method == "error":
                h.emit("error", text=((par.get("error") or {}).get("message")) or "Codex hit an error")
        h.emit("exit", code=p.wait())

    def errors():
        for line in p.stderr:
            line = line.strip()
            if line:
                h.emit("notice", text=line[:500])

    threading.Thread(target=read, daemon=True).start()
    threading.Thread(target=errors, daemon=True).start()
    request("initialize", {"clientInfo": {"name": "sheepy", "version": "1"}})
    h.set(state="starting", session=resume, model=model, effort=effort)
    say("Sheepy runs Codex here%s. Open it in a terminal from Sheepy to use it here." % (" (thread %s)" % resume if resume else ""))

    for cmd in h.commands():
        if p.poll() is not None:
            break
        c = cmd.get("c")
        try:
            if c == "send":
                text = cmd.get("text") or ""
                # Codex's slash commands aren't words to it here: its own requests, or said.
                if text.startswith("/"):
                    name = text.split()[0]
                    if name == "/compact" and thread[0]:
                        request("thread/compact/start", {"threadId": thread[0]})
                        h.set(state="working")
                    else:
                        h.emit("error", text="Codex's %s isn't available in Sheepy's chat: open the session in a terminal to use it." % name)
                    continue
                if first[0] and not h.state.get("title"):
                    h.set(title=short(text))
                first[0] = False
                if turn[0] is None and thread[0] and not queue:
                    start_turn(text)
                else:
                    queue.append(text)
                    h.emit("queue", texts=list(queue))
            elif c == "answer":
                rid = cmd.get("id")
                method = asks.pop(rid, None)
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
                h.emit("asked", id=rid, behavior=cmd.get("behavior"))
                h.set(state="working" if not asks else "waiting")
            elif c == "interrupt":
                if thread[0] and turn[0]:
                    request("turn/interrupt", {"threadId": thread[0], "turnId": turn[0]})
            elif c == "model":
                settings["model"] = cmd.get("model")
                h.set(model=cmd.get("model"))
            elif c == "effort":
                settings["effort"] = cmd.get("effort")
                h.set(effort=cmd.get("effort"))
            elif c == "stop":
                break
            else:
                h.emit("error", text="unknown command %r" % c)
        except (BrokenPipeError, OSError) as e:
            h.emit("error", text="Codex stopped taking input: %s" % e)
            break
    stop(p)
    h.set(state="exited")


def main(argv):
    if len(argv) < 4 or argv[1] not in ("claude", "codex"):
        sys.stderr.write("usage: sheepy_agent.py <dir> claude|codex <cwd> <program> [--resume id] [--model m] [--effort e] [--name n]\n")
        return 2
    folder, agent, cwd, program = argv[0], argv[1], argv[2], argv[3]
    opts = {"--resume": None, "--model": None, "--effort": None, "--name": None}
    rest = argv[4:]
    for i in range(0, len(rest) - 1, 2):
        if rest[i] in opts:
            opts[rest[i]] = rest[i + 1] or None
    h = Helper(os.path.expanduser(folder), agent)
    try:
        (run_claude if agent == "claude" else run_codex)(h, os.path.expanduser(cwd), program,
                                                          opts["--resume"], opts["--model"], opts["--effort"], opts["--name"])
    except FileNotFoundError:
        h.emit("error", text="%s isn't installed there (%s)" % (agent, program))
        h.set(state="exited")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
