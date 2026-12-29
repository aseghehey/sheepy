#!/bin/sh
# Checks Sheepy against a real herdr-core with a machine: downloads a
# pinned herdr-core release ($1, else 0.1.23) and checks it against the
# sha256 kept in scripts/herdr-release.sh, puts it in a home of its own
# (A) and in a second home (B), adds B to A as the machine `vps` (reached
# with `--via`, no ssh), and starts on it a stand-in agent resuming a
# known conversation. Then the Rust tests `real_machine` ask A with
# Sheepy's own code: open on vps, not open, and (with B's herdr-core
# stopped) a machine that doesn't answer; the sessions' view
# (src/sessions/view.rs) finds the agent there; and a chat Sheepy starts
# on vps (its helper, on a stand-in Claude Code that speaks its protocol)
# comes back on its conversation when vps's holder is killed, herdr-core
# starting it again as the helper said (OSC 7577), with nothing for Sheepy
# to do meanwhile. A Claude Code started on vps outside herdr-core (as
# over plain ssh, in a test folder) is found there and moved to Sheepy's
# chat on its conversation (Move to chat), left running at each failure
# before its end; and one that, asked to quit, waits for a tool of its own
# that ignores SIGTERM. It measures a start too: the window's first look, then
# each machine live. Nothing of the computer's own herdr-core is touched:
# each core has only its home, its own socket and none of the caller's HC_
# variables.
#
#   sh scripts/real-machine.sh [release, else src-tauri/herdr-core.json's]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
version=${1:-$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$root/src-tauri/herdr-core.json")}

# Only a release with a pinned sha256 (scripts/herdr-release.sh), checked
# before anything is made.
. "$root/scripts/herdr-release.sh"
pinned_or_exit "$version"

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
# The sessions started outside herdr-core, if they still run: by their
# noted pids, and only while each is still the stand-in; and the tool of
# the second, which ignores SIGTERM, while it's still that.
outside_stop() {
  for f in "$b/outside.pid" "$b/outside-waits.pid"; do
    [ -s "$f" ] || continue
    p=$(cat "$f")
    ps -o args= -p "$p" 2>/dev/null | grep -q '^claude -c ' && kill "$p" 2>/dev/null
  done
  if [ -s "$b/outside-tool.pid" ]; then
    p=$(cat "$b/outside-tool.pid")
    ps -o args= -p "$p" 2>/dev/null | grep -q '^sleep 600' && kill -KILL "$p" 2>/dev/null
  fi
  return 0
}
trap 'stop; outside_stop; rm -rf "$top"' EXIT

# The release's tarball, as herdr-core's installer fetches and unpacks it
# (its binary, herdr-core, at the top), but checked against its pinned hash.
release_into "$version" "$top/release"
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
# Claude Code: a stand-in that speaks the helper's protocol
# (scripts/claude-stand-in.py), noting each start's arguments, giving each
# message the conversation it resumes. vps's own herdr-core is asked for
# its holder.
cp "$root/scripts/claude-stand-in.py" "$b/.local/bin/claude"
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
# Its conversation is this run's own: the look for other copies reads every
# process on this computer (macOS), so another run's would be one.
outside_id=66666666-7777-4888-9999-$(printf '%012d' $$)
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
# Another, which on SIGTERM waits for a tool of its own that ignores it (as
# Claude Code waits on what it ends as it quits): it's moved all the same.
waits_id=66666666-7777-4888-9999-000000000001
printf '%s\n' '{"type":"user","message":{"role":"user","content":"Add rate limits"}}' \
  > "$b/.claude/projects/-outside/$waits_id.jsonl"
cat > "$top/outside-waits" <<'EOF'
#!/bin/bash
# As outside-claude, its tool's pid noted too.
cd "$2" || exit 1
printf '{"pid":%s,"sessionId":"%s","cwd":"%s","kind":"interactive","status":"idle"}' $$ "$1" "$2" \
  > "$HOME/.claude/sessions/$$.json"
echo $$ > "$HOME/outside-waits.pid"
exec -a claude /bin/sh -c '(trap "" TERM; exec sleep 600) & k=$!; echo $k > "$HOME/outside-tool.pid"
trap "wait $k; exit 0" TERM; while :; do sleep 1 & wait $!; done' claude --resume "$1"
EOF
chmod +x "$top/outside-waits"
in_home "$b" "$top/outside-waits" "$waits_id" "$b/outside" </dev/null >/dev/null 2>&1 &
waited=0
until [ -s "$b/outside-waits.pid" ] && [ -s "$b/outside-tool.pid" ]; do
  [ "$waited" -lt 10 ] || { echo "the second session outside herdr-core didn't start on vps" >&2; exit 1; }
  sleep 1
  waited=$((waited + 1))
done
SHEEPY_REAL_MACHINE_HOME="$b" SHEEPY_REAL_OUTSIDE_PID="$(cat "$b/outside-waits.pid")" \
  SHEEPY_REAL_OUTSIDE_TOOL="$(cat "$b/outside-tool.pid")" \
  SHEEPY_REAL_OUTSIDE_ID="$waits_id" SHEEPY_REAL_OUTSIDE_CWD="$b/outside" \
  cargo test --locked real_outside_session_waiting_on_its_tool_moves_to_chat -- --ignored --test-threads=1 --nocapture
# Someone who uses Sheepy today upgrades: the loops, watching only as a
# release runs them, see an idle chat on an older helper and a failed one,
# and leave both, every terminal and today's session file as they were.
SHEEPY_REAL_WORK="$b/work" \
  cargo test --locked real_an_existing_users_sessions_are_left_alone -- --ignored --test-threads=1 --nocapture
# How long a start takes: the window's first look, then each machine live.
cargo test --locked real_start_times -- --ignored --test-threads=1 --nocapture
# A send to a terminal blocked by a sign-in: refused from the window, and
# with --force when acting; then herdr-core's words for one finished, gone.
cargo test --locked real_send_to_a_terminal_blocked_by_auth -- --ignored --test-threads=1 --nocapture
# The window's "Log in" on vps: herdr-core's machine login, in a terminal
# of its own; it connects again.
cargo test --locked real_machine_login_connects_it_again -- --ignored --test-threads=1 --nocapture
# The machine stops answering: its herdr-core can't be started there again.
in_home "$b" "$b/.local/bin/herdr-core" server stop >/dev/null
mv "$b/.local/bin" "$b/.local/bin.off"
cargo test --locked real_machine_not_answering -- --ignored --test-threads=1 --nocapture
