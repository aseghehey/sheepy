# Codex sessions on this machine, for Sheepy: which log a running Codex
# writes, and the model and effort of its latest turn. Codex records no
# process id, so a log is found the way a person would: a resumed session's
# id is on its command line (`codex resume <id>`); a new one is the log in
# the process's folder that began when the process did.
#   python3 codex.py locate <pid>      -> the log's path (exit 1: none yet)
#   python3 codex.py models <pid>...   -> pid<TAB>model<TAB>effort<TAB>time per line
import glob, json, os, re, subprocess, sys, time
from datetime import datetime

HOME = os.path.expanduser("~/.codex/sessions")


def run(*a):
    try:
        return subprocess.run(a, capture_output=True, text=True, timeout=10).stdout
    except Exception:
        return ""


def tree(root):
    kids = {}
    for line in run("ps", "-e", "-o", "pid=,ppid=").splitlines():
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


if __name__ == "__main__":
    mode, rest = sys.argv[1], [int(a) for a in sys.argv[2:] if a.isdigit()]
    if mode == "locate":
        found = locate(rest[0]) if rest else None
        if not found:
            sys.exit(1)
        print(found)
    elif mode == "models":
        for pid in rest:
            path = locate(pid)
            got = latest_turn(path) if path else None
            if got:
                print("%d\t%s\t%s\t%s" % (pid, *got))
