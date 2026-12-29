#!/usr/bin/env python3
# herdr-core made incompatible on purpose, in front of the real one, to
# show the gate (scripts/herdr-core-gate.sh) stops a release that carries a
# herdr-core Sheepy doesn't work with. Sheepy's real tests give every
# command through it when SHEEPY_REAL_BREAK names a break (hc/fake.rs
# `Herdr::real`); the scripts' own setup talks to the real one.
#
#   field   a JSON field renamed: created_ms is created_at, in every answer
#           and in the event stream
#   flag    a flag dropped: `run --keep` refused, as herdr-core refuses a
#           flag it doesn't have
#   error   the error shape changed: {"error": {kind, message, hint}} on
#           stderr is {"code": kind, "text": message}
#   slow    the core slow to come back after its update: every command
#           after `update` waits until 30 s after it returned
#
#   herdr-core-break.py <break> <its folder> <herdr-core> <args…>
import json
import os
import subprocess
import sys
import threading
import time

SLOW = float(os.environ.get("SHEEPY_BREAK_SLOW", "30"))


def main():
    kind, folder, hc, *args = sys.argv[1:]
    if kind not in ("field", "flag", "error", "slow"):
        sys.exit(f"herdr-core-break: no break {kind!r}")
    marked = os.path.join(folder, "updated")
    if kind == "slow" and os.path.exists(marked):
        with open(marked) as f:
            back = float(f.read()) + SLOW
        if time.time() < back:
            time.sleep(back - time.time())
    if kind == "flag" and args[:1] == ["run"] and "--keep" in args[: args.index("--") if "--" in args else len(args)]:
        sys.stderr.write("error: unexpected argument '--keep' found\n\nUsage: hc run [OPTIONS] <COMMAND>...\n")
        sys.exit(2)
    # One in a terminal of its own (a view, `attach`; `machine login`, in
    # `script`'s) has nothing between it and herdr-core: herdr-core speaks
    # words there, not JSON.
    if args[:1] == ["attach"] or sys.stdout.isatty() or kind in ("flag", "slow"):
        code = subprocess.call([hc, *args])
        if kind == "slow" and args[:1] == ["update"]:
            with open(marked, "w") as f:
                f.write(str(time.time()))
        sys.exit(code)
    p = subprocess.Popen([hc, *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    out = threading.Thread(target=copy, args=(p.stdout, sys.stdout.buffer, kind == "field"))
    out.start()
    copy(p.stderr, sys.stderr.buffer, kind == "field", kind == "error")
    out.join()
    sys.exit(p.wait())


def copy(source, to, rename, reshape=False):
    for line in iter(source.readline, b""):
        if rename:
            line = line.replace(b'"created_ms"', b'"created_at"')
        if reshape:
            line = reshaped(line)
        to.write(line)
        to.flush()


def reshaped(line):
    try:
        v = json.loads(line)
    except ValueError:
        return line
    e = v.get("error") if isinstance(v, dict) else None
    if not isinstance(e, dict):
        return line
    return (json.dumps({"code": e.get("kind"), "text": e.get("message")}) + "\n").encode()


if __name__ == "__main__":
    main()
