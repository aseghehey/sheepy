# Coding-agent sessions on this machine, for Sheepy.
#
# Codex: which log a running Codex writes, and the model and effort of its
# latest turn. Codex records no process id, so a log is found the way a
# person would: a resumed session's id is on its command line (`codex resume
# <id>`); a new one is the log in the process's folder that began when the
# process did.
#
# Discovery: every Claude Code and Codex session running here, wherever it
# was started (a terminal app, an editor, tmux), so Sheepy can show the ones
# it didn't start. Claude Code writes ~/.claude/sessions/<pid>.json for each.
#
#   python3 agents.py locate <pid>      -> a Codex log's path (exit 1: none yet)
#   python3 agents.py models <pid>...   -> pid<TAB>model<TAB>effort<TAB>time per line
#   python3 agents.py discover          -> {"sessions": [...]} as JSON
#   python3 agents.py codex-models <codex path>
#                                       -> {"models": [{slug, name, efforts, effort}], "default": slug}
import glob, json, os, re, subprocess, sys, time
from datetime import datetime

HOME = os.path.expanduser("~/.codex/sessions")


# ps: each column its own -o (Linux's ps reads "-o pid=,ppid=" as one
# column with the rest as its heading).
def run(*a):
    try:
        return subprocess.run(a, capture_output=True, text=True, timeout=10).stdout
    except Exception:
        return ""


def tree(root):
    kids = {}
    for line in run("ps", "-e", "-o", "pid=", "-o", "ppid=").splitlines():
        p = line.split()
        if len(p) == 2 and p[0].isdigit() and p[1].isdigit():
            kids.setdefault(int(p[1]), []).append(int(p[0]))
    out, q = [root], [root]
    for _ in range(5):
        q = [k for p in q for k in kids.get(p, [])]
        out += q
    return out


def seconds(etime):
    # ps's elapsed time: [[dd-]hh:]mm:ss
    e = etime.strip()
    days = 0
    if "-" in e:
        d, e = e.split("-", 1)
        days = int(d)
    parts = [int(x) for x in e.split(":")]
    while len(parts) < 3:
        parts.insert(0, 0)
    h, m, s = parts
    return days * 86400 + h * 3600 + m * 60 + s


def cwd_of(pid):
    try:
        return os.path.realpath(os.readlink("/proc/%d/cwd" % pid))
    except Exception:
        pass
    for line in run("lsof", "-a", "-d", "cwd", "-p", str(pid), "-Fn").splitlines():
        if line.startswith("n"):
            return os.path.realpath(line[1:])
    return None


def when(ts):
    try:
        return datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def meta_of(path):
    try:
        with open(path) as f:
            first = json.loads(f.readline())
        return first.get("payload") if first.get("type") == "session_meta" else None
    except Exception:
        return None


def locate(root):
    for pid in tree(root):
        args = run("ps", "-o", "args=", "-p", str(pid)).strip()
        if not args or not os.path.basename(args.split()[0]).startswith("codex"):
            continue
        m = re.search(r"\bresume\s+([0-9A-Za-z-]{16,})", args)
        if m:
            hits = glob.glob(os.path.join(HOME, "*", "*", "*", "rollout-*%s*.jsonl" % m.group(1)))
            if hits:
                return max(hits, key=os.path.getmtime)
        elapsed = run("ps", "-o", "etime=", "-p", str(pid))
        if not elapsed.strip():
            continue
        start = time.time() - seconds(elapsed)
        cwd = cwd_of(pid)
        best = None
        for path in glob.glob(os.path.join(HOME, "*", "*", "*", "rollout-*.jsonl")):
            try:
                if os.path.getmtime(path) < start - 120:
                    continue
            except OSError:
                continue
            meta = meta_of(path)
            if not meta:
                continue
            if cwd and meta.get("cwd") and os.path.realpath(meta["cwd"]) != cwd:
                continue
            t = when(meta.get("timestamp"))
            if t is None or t < start - 60 or t > start + 600:
                continue
            gap = abs(t - start)
            if best is None or gap < best[0]:
                best = (gap, path)
        if best:
            return best[1]
    return None


def latest_turn(path):
    """The model and effort of the log's latest turn, and when it was."""
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 3_000_000))
            tail = f.read().decode("utf-8", "replace").splitlines()
    except Exception:
        return None
    for line in reversed(tail):
        if '"turn_context"' not in line:
            continue
        try:
            d = json.loads(line)
        except Exception:
            continue
        p = d.get("payload") or {}
        effort = p.get("effort") or ((p.get("collaboration_mode") or {}).get("settings") or {}).get("reasoning_effort")
        return p.get("model") or "", effort or "", d.get("timestamp") or ""
    return None


# What a session runs in, from the names of the processes above it.
APPS = [("iterm", "iTerm"), ("terminal", "Terminal"), ("code helper", "VS Code"), ("code", "VS Code"),
        ("cursor", "Cursor"), ("ghostty", "Ghostty"), ("wezterm", "WezTerm"), ("kitty", "kitty"),
        ("alacritty", "Alacritty"), ("warp", "Warp"), ("tmux", "tmux"), ("screen", "screen"),
        ("herdr", "herdr"), ("sshd", "ssh")]


def processes():
    """{pid: (ppid, tty, name)} for every process."""
    out = {}
    for line in run("ps", "-e", "-o", "pid=", "-o", "ppid=", "-o", "tty=", "-o", "comm=").splitlines():
        p = line.split(None, 3)
        if len(p) == 4 and p[0].isdigit() and p[1].isdigit():
            out[int(p[0])] = (int(p[1]), p[2], os.path.basename(p[3].strip()))
    return out


def above(pid, procs):
    chain = []
    seen = set()
    p = procs.get(pid, (0,))[0]
    while p and p not in seen and len(chain) < 40:
        seen.add(p)
        chain.append(p)
        p = procs.get(p, (0,))[0]
    return chain


def app_of(chain, procs):
    for p in chain:
        name = procs.get(p, (0, "", ""))[2].lower()
        for key, label in APPS:
            if name.startswith(key):
                return label
    return None


def discover():
    procs = processes()
    found = []
    # Claude Code: its own record of each running session.
    for f in glob.glob(os.path.expanduser("~/.claude/sessions/*.json")):
        try:
            with open(f) as fh:
                d = json.load(fh)
            pid = int(d.get("pid") or 0)
        except Exception:
            continue
        if pid not in procs or d.get("kind", "interactive") != "interactive":
            continue
        sid = d.get("sessionId") or ""
        logs = glob.glob(os.path.expanduser("~/.claude/projects/*/%s.jsonl" % sid)) if sid else []
        chain = above(pid, procs)
        app = "VS Code" if str(d.get("entrypoint", "")).endswith("vscode") else app_of(chain, procs)
        found.append({"agent": "claude", "pid": pid, "ancestors": chain, "cwd": d.get("cwd"),
                      "session": sid, "log": max(logs, key=os.path.getmtime) if logs else None,
                      "title": d.get("name"), "status": d.get("status"), "app": app})
    # Codex: interactive codex processes (on a terminal), the outermost one.
    for pid, (ppid, tty, name) in procs.items():
        if not name.startswith("codex") or tty in ("?", "??", "-", ""):
            continue
        chain = above(pid, procs)
        if any(procs.get(p, (0, "", ""))[2].startswith("codex") for p in chain):
            continue
        log = locate(pid)
        meta = meta_of(log) if log else None
        found.append({"agent": "codex", "pid": pid, "ancestors": chain, "cwd": (meta or {}).get("cwd") or cwd_of(pid),
                      "session": (meta or {}).get("id"), "log": log, "title": None, "status": None,
                      "app": app_of(chain, procs)})
    return found


def codex_default():
    """The model Codex's config chooses (~/.codex/config.toml's top-level
    `model`), if it says: what a new session gets without -m."""
    try:
        with open(os.path.expanduser("~/.codex/config.toml")) as f:
            for line in f:
                s = line.strip()
                if s.startswith("["):
                    break
                m = re.match(r'model\s*=\s*"([^"]+)"', s)
                if m:
                    return m.group(1)
    except Exception:
        pass
    return None


def codex_models(codex):
    """Codex's own list of models (`codex debug models`), just what a picker
    needs: the ones it lists, with their names and reasoning efforts."""
    try:
        d = json.loads(run(codex, "debug", "models") or "{}")
    except Exception:
        d = {}
    out = []
    for m in d.get("models") or []:
        if m.get("visibility") not in (None, "list") or not m.get("slug"):
            continue
        out.append({"slug": m["slug"], "name": m.get("display_name") or m["slug"],
                    "efforts": [e.get("effort") for e in m.get("supported_reasoning_levels") or [] if e.get("effort")],
                    "effort": m.get("default_reasoning_level")})
    return out


if __name__ == "__main__":
    mode, rest = sys.argv[1], [int(a) for a in sys.argv[2:] if a.isdigit()]  # pids, for the modes that take them
    if mode == "locate":
        found = locate(rest[0]) if rest else None
        if not found:
            sys.exit(1)
        print(found)
    elif mode == "codex-models":
        print(json.dumps({"models": codex_models(sys.argv[2]) if len(sys.argv) > 2 else [], "default": codex_default()}))
    elif mode == "discover":
        print(json.dumps({"sessions": discover()}))
    elif mode == "models":
        for pid in rest:
            path = locate(pid)
            got = latest_turn(path) if path else None
            if got:
                print("%d\t%s\t%s\t%s" % (pid, *got))
