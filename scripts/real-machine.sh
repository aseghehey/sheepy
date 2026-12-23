#!/bin/sh
# Checks Sheepy against a real herdr-core with a machine: downloads a
# pinned herdr-core release ($1, else 0.1.23) and checks it against the
# sha256 kept below, puts it in a home of its own (A) and in a second home
# (B), adds B to A as the machine `vps` (reached with `--via`, no ssh), and
# starts on it a stand-in agent resuming a known conversation. Then the
# Rust tests `real_machine` ask A with Sheepy's own code: open on vps, not
# open, and (with B's herdr-core stopped) a machine that doesn't answer;
# the sessions' view (src/sessions/view.rs) finds the agent there; and a
# chat Sheepy starts on vps (its helper, on a stand-in Claude Code that
# speaks its protocol) comes back on its conversation when vps's holder is
# killed, herdr-core starting it again as the helper said (OSC 7577), with
# nothing for Sheepy to do meanwhile. A Claude Code started on vps outside
# herdr-core (as over plain ssh, in a test folder) is found there and moved
# to Sheepy's chat on its conversation (Move to chat), left running at each
# failure before its end. It measures a start too: the window's first
# look, then each machine live. Nothing of the computer's own
# herdr-core is touched: each core has only its home, its own socket and
# none of the caller's HC_ variables.
#
#   sh scripts/real-machine.sh [0.1.23]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
version=${1:-0.1.23}

# The build for this computer, named as herdr-core's releases name them.
case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=macos ;;
  *) echo "herdr-core has no build for $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x86_64 ;;
  arm64 | aarch64) arch=aarch64 ;;
  *) echo "herdr-core has no build for $(uname -m)" >&2; exit 1 ;;
esac
target="$os-$arch"
# Each tarball's sha256, from its release's manifest
# (https://releases.herdr.dev/core/<version>/manifest.json). Only a version
# whose hashes are here runs, so neither a new release nor a file changed
# on the server can change what this check runs. To check another release,
# add its four hashes.
case "$version/$target" in
  0.1.23/linux-x86_64) want=c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d ;;
  0.1.23/linux-aarch64) want=7ea2d4a3ed1d5b8b93331f72666aabf6e219dc73c1791a84ab4ff4a6ef93483d ;;
  0.1.23/macos-aarch64) want=42627cb9328d181b80aaa82f64e4f404fd7df12f9f8c723269d7208d5ea76d09 ;;
  0.1.23/macos-x86_64) want=e0fb56a1ed6209bfff082ad78344e2b5847fbe3122db55df355d5bbb4c2a8e33 ;;
  *) echo "no pinned sha256 for herdr-core $version on $target: add it from that release's manifest" >&2; exit 1 ;;
esac
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# /tmp, not $TMPDIR: a socket path has at most 103 bytes on macOS.
top=$(mktemp -d /tmp/sheepy-rm.XXXXXX)
a="$top/A" b="$top/B"
mkdir -p "$top/release" "$a/.tmp" "$a/.local/bin" "$b/.tmp" "$b/.local/bin" "$b/work"
# Only this home: no HC_ variables of a terminal this runs in, a socket of its own.
in_home() { home=$1; shift; env -i HOME="$home" PATH="$home/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  TMPDIR="$home/.tmp" HC_SOCKET="$home/core.sock" SHELL=/bin/sh LANG=C.UTF-8 "$@"; }
stop() {
  in_home "$a" "$a/.local/bin/herdr-core" server stop >/dev/null 2>&1 || true
  in_home "$b" "$b/.local/bin/herdr-core" server stop >/dev/null 2>&1 || true
}
# The session started outside herdr-core, if it still runs: by its noted
# pid, and only while that's still the stand-in.
outside_stop() {
  [ -s "$b/outside.pid" ] || return 0
  p=$(cat "$b/outside.pid")
  ps -o args= -p "$p" 2>/dev/null | grep -q '^claude -c sleep 600' && kill "$p" 2>/dev/null
  return 0
}
trap 'stop; outside_stop; rm -rf "$top"' EXIT

# The release's tarball, as herdr-core's installer fetches and unpacks it
# (its binary, herdr-core, at the top), but checked against the hash above.
tarball="herdr-core-$target.tar.gz"
curl -fsSL --retry 3 "https://releases.herdr.dev/core/$version/$tarball" -o "$top/$tarball"
got=$(sha256 "$top/$tarball")
[ "$got" = "$want" ] || { echo "$tarball of herdr-core $version: sha256 $got, not the pinned $want" >&2; exit 1; }
echo "herdr-core $version: $tarball has the pinned sha256 $want"
tar -xzf "$top/$tarball" -C "$top/release"
# Each home has it as `herdr-core` only: no `hc` beside it, as herdr-core's
# installer leaves it where another `hc` is on the PATH. herdr-core on a
# machine, and Sheepy there (OWN_LIST in lib.rs), find it by that name.
for home in "$a" "$b"; do
  cp "$top/release/herdr-core" "$home/.local/bin/herdr-core"
  chmod 755 "$home/.local/bin/herdr-core"
done
real="$a/.local/bin/herdr-core"
# hc as Sheepy runs it, in A's home.
cat > "$top/hc" <<EOF
#!/bin/sh
exec env -i HOME="$a" PATH="$a/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="$a/.tmp" HC_SOCKET="$a/core.sock" SHELL=/bin/sh LANG=C.UTF-8 "$real" "\$@"
EOF
chmod +x "$top/hc"
# A stand-in agent that looks like Claude Code to the look for other
# copies: its argv[0] is `claude` (bash's exec -a) and its arguments
# (--resume <id>) stay in its command line while the shell under it waits,
# on Linux and macOS.
cat > "$b/.local/bin/claude" <<'EOF'
#!/bin/bash
exec -a claude /bin/sh -c 'sleep 600; exit' claude "$@"
EOF
chmod +x "$b/.local/bin/claude"
# A test build reads a Linux machine's processes from ~/.harness/proc, not
# /proc (proc_root in lib.rs). B's is the real one, so the look for other
# copies on vps reads what runs on this computer, as on macOS (ps).
if [ "$os" = linux ]; then
  mkdir -p "$b/.harness"
  ln -s /proc "$b/.harness/proc"
fi

# What B's herdr-core runs (exec: its own environment, platform/mod.rs
# program_env) knows this script as the test's process: a test build's STOP
# signals only processes under it (stop_root in lib.rs), so it can end the
# session this script starts outside herdr-core, and nothing else.
in_home "$b" env SHEEPY_TEST_PROCESS=$$ "$b/.local/bin/herdr-core" server start >/dev/null
"$top/hc" server start >/dev/null
via="env -i HOME=$b PATH=$b/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin TMPDIR=$b/.tmp HC_SOCKET=$b/core.sock SHELL=/bin/sh LANG=C.UTF-8 sh -c"
"$top/hc" machine add --json --name vps --via "$via" >/dev/null
id=11111111-2222-4333-8444-555555555555
at=$("$top/hc" run --on vps --bg --json --no-parent --cwd "$b/work" --label "sheepy.agent_session_id=$id" -- claude --resume "$id" \
  | sed -n 's/.*"address":"\([^"]*\)".*/\1/p')
[ -n "$at" ] || { echo "the stand-in agent didn't start on vps" >&2; exit 1; }
# herdr-core reads what's in front of a terminal about twice a second
# (foreground.rs): wait, at most 30 s, until it shows the stand-in there with
# the conversation in its arguments, so the tests don't depend on how long
# the build before them takes.
in_front() {
  "$top/hc" get "$at" --json | tr -d '\n ' | sed -n 's/.*"foreground":{\([^}]*\)}.*/\1/p' \
    | grep -qF "\"--resume\",\"$id\""
}
waited=0
until in_front; do
  [ "$waited" -lt 30 ] || { echo "herdr-core didn't show the stand-in agent in front of $at within 30 s" >&2; exit 1; }
  sleep 1
  waited=$((waited + 1))
done
echo "herdr-core $(in_home "$a" "$real" --version): vps connected, $id open in $at, in front after ${waited}s"

cd "$root/src-tauri"
export SHEEPY_REAL_HC="$top/hc" SHEEPY_REAL_ID="$id" SHEEPY_REAL_AT="$at"
cargo test --locked real_machine_open_and_not_open -- --ignored --test-threads=1 --nocapture
# The sessions' view finds it, from the same real answers.
cargo test --locked real_machine_observed -- --ignored --test-threads=1 --nocapture
# A close of a kept chat there ends it for good: kill alone, no keep --off.
cargo test --locked real_close_ends_a_kept_chat_for_good -- --ignored --test-threads=1 --nocapture
# A chat on vps whose holder dies comes back on its conversation. Its
# Claude Code: a stand-in that speaks the helper's protocol (stream-json),
# noting each start's arguments, giving each message the conversation it
# resumes. vps's own herdr-core is asked for its holder.
cat > "$b/.local/bin/claude" <<'EOF'
#!/usr/bin/env python3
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
        out({"type": "system", "subtype": "init", "session_id": session, "model": "stand-in"})
        out({"type": "result", "subtype": "success", "is_error": False, "result": "Done.", "session_id": session})
EOF
chmod +x "$b/.local/bin/claude"
cat > "$top/hc-vps" <<EOF
#!/bin/sh
exec env -i HOME="$b" PATH="$b/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="$b/.tmp" HC_SOCKET="$b/core.sock" SHELL=/bin/sh LANG=C.UTF-8 "$b/.local/bin/herdr-core" "\$@"
EOF
chmod +x "$top/hc-vps"
SHEEPY_REAL_MACHINE_HC="$top/hc-vps" SHEEPY_REAL_MACHINE_HOME="$b" SHEEPY_REAL_WORK="$b/work" \
  cargo test --locked real_helper_lost_with_its_holder -- --ignored --test-threads=1 --nocapture
# Move to chat (decision 7): a Claude Code started on vps outside
# herdr-core, as over plain ssh, in a test folder, with its own record of
# what it runs (~/.claude/sessions/<pid>.json, idle) and its conversation's
# log. It's left to init, which reaps it once it ends; its pid is noted.
outside_id=66666666-7777-4888-9999-000000000000
mkdir -p "$b/outside" "$b/.claude/sessions" "$b/.claude/projects/-outside"
printf '%s\n' '{"type":"user","message":{"role":"user","content":"Add rate limits"}}' \
  > "$b/.claude/projects/-outside/$outside_id.jsonl"
cat > "$top/outside-claude" <<'EOF'
#!/bin/bash
# $1: its conversation, $2: its folder. Its record, then the stand-in as
# `claude --resume $1`, the same process.
cd "$2" || exit 1
printf '{"pid":%s,"sessionId":"%s","cwd":"%s","kind":"interactive","status":"idle"}' $$ "$1" "$2" \
  > "$HOME/.claude/sessions/$$.json"
echo $$ > "$HOME/outside.pid"
exec -a claude /bin/sh -c 'sleep 600; exit' claude --resume "$1"
EOF
chmod +x "$top/outside-claude"
# This script's own child, so it stays under SHEEPY_TEST_PROCESS.
in_home "$b" "$top/outside-claude" "$outside_id" "$b/outside" </dev/null >/dev/null 2>&1 &
waited=0
until [ -s "$b/outside.pid" ]; do
  [ "$waited" -lt 10 ] || { echo "the session outside herdr-core didn't start on vps" >&2; exit 1; }
  sleep 1
  waited=$((waited + 1))
done
SHEEPY_REAL_MACHINE_HOME="$b" SHEEPY_REAL_OUTSIDE_PID="$(cat "$b/outside.pid")" \
  SHEEPY_REAL_OUTSIDE_ID="$outside_id" SHEEPY_REAL_OUTSIDE_CWD="$b/outside" \
  cargo test --locked real_outside_session_moves_to_chat -- --ignored --test-threads=1 --nocapture
# How long a start takes: the window's first look, then each machine live.
cargo test --locked real_start_times -- --ignored --test-threads=1 --nocapture
# The machine stops answering: its herdr-core can't be started there again.
in_home "$b" "$b/.local/bin/herdr-core" server stop >/dev/null
mv "$b/.local/bin" "$b/.local/bin.off"
cargo test --locked real_machine_not_answering -- --ignored --test-threads=1 --nocapture
