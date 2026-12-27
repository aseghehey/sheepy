#!/usr/bin/env python3
# A stand-in for Claude Code that speaks the helper's protocol
# (stream-json), for the scripts that run a real herdr-core
# (real-machine.sh, soak.sh), installed as `claude` in a test home. It
# notes each start's arguments in ~/claude-starts, and each message it's
# given in ~/claude-messages, and gives each message the conversation it
# resumes. Its version fails while ~/claude-broken is
# there.
import json, os, sys
args = sys.argv[1:]
# A held chat's checks before it begins: its version (failing while
# ~/claude-broken is there), and its sign-in.
if args == ["--version"]:
    if os.path.exists(os.path.expanduser("~/claude-broken")):
        sys.stderr.write("claude: Cannot find module '../lib/cli.js'\n")
        sys.exit(1)
    print("2.1.351 (Claude Code)")
    sys.exit(0)
if args == ["auth", "status"]:
    print(json.dumps({"loggedIn": True, "authMethod": "claude.ai"}))
    sys.exit(0)
with open(os.path.expanduser("~/claude-starts"), "a") as f:
    f.write(json.dumps(args) + "\n")
session = args[args.index("--resume") + 1] if "--resume" in args else "44444444-5555-4666-8777-888888888888"
def out(o):
    print(json.dumps(o), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    if m.get("type") == "control_request":
        out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": {}}})
    elif m.get("type") == "user":
        with open(os.path.expanduser("~/claude-messages"), "a") as f:
            f.write(json.dumps({"session": session, "message": m.get("message")}) + "\n")
        out({"type": "system", "subtype": "init", "session_id": session, "model": "stand-in"})
        out({"type": "result", "subtype": "success", "is_error": False, "result": "Done.", "session_id": session})
