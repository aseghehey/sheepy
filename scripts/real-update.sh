#!/bin/sh
# Updates a real herdr-core from one release ($1, else 0.1.22) to the one
# Sheepy wants (src-tauri/herdr-core.json), here and on a machine, as
# Sheepy's loops do it watching only, as a release runs them
# (src-tauri/src/core_update.rs, decision 28), while Sheepy is used there:
# an agent and a chat running on each, terminals sent to, typed in, viewed
# and interrupted; and checks nothing of it was noticed
# (src-tauri/src/sessions/real_update.rs): every agent the same process,
# every terminal the same, every call done once and none failed, no
# session ever shown as anything but live, nothing the reconciler would
# do, and herdr-core silent a few seconds at most each time, measured.
# What the window was given meanwhile then goes to the window's own
# decider (scripts/legacy-decider-replay.mjs), which must find nothing
# ended or lost and reopen nothing. Then, on the updated cores,
# moves a conversation running outside herdr-core there to Sheepy's chat
# and finishes, as the reconciler does, a reopen a Sheepy left part way;
# then adds a machine that has no herdr-core at all (decision 24), as the
# window adds one, and checks it got this computer's, the same bytes; and
# starts a core, as Sheepy's setup does after it installs herdr-core. The
# machine is reached as Sheepy Test reaches its machine
# (scripts/sheepy-test.sh): its herdr-core is the test setup's, in
# ~/.sheepy-test/bin, through the same wrapper, and the one in ~/.local/bin
# (the machine's own) must be left as it was. The new machine is reached
# as over ssh, with herdr-core's own stand-in for ssh (HC_SSH, machines.rs).
#
# All four homes are folders of their own under /tmp, each with its own
# runtime folder for sockets (XDG_RUNTIME_DIR), its core named
# (HC_SESSION=sheepy-test) or its own, and none of the caller's HC_
# variables: nothing of the computer's own herdr-core is used or touched.
#
# With SHEEPY_REAL_ARGV_LOG set, each command Sheepy's tests give the real
# herdr-core is added to that file (hc/fake.rs `Herdr::real`), for
# scripts/herdr-core-interface.mjs to check that each part of herdr-core
# Sheepy relies on was given the real one (real-machine.sh's too).
#
#   sh scripts/real-update.sh [0.1.22]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
from=${1:-0.1.22}
to=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$root/src-tauri/herdr-core.json")

# Only a release with a pinned sha256 (scripts/herdr-release.sh), checked
# before anything is made.
. "$root/scripts/herdr-release.sh"
pinned_or_exit "$from"

# /tmp, not $TMPDIR: a socket path has at most 103 bytes on macOS.
top=$(mktemp -d /tmp/sheepy-ru.XXXXXX)
a="$top/A" b="$top/B" c="$top/C"
mkdir -p "$top/release" "$top/bin" "$a/.tmp" "$a/.local/bin" "$a/work" \
  "$b/.tmp" "$b/.local/bin" "$b/.sheepy-test/bin" "$b/work" "$c/.tmp"
# A home's own runtime folder: without it, a Linux login's /run/user/<uid>
# would hold its socket, beside a real core's of the same name.
in_home() { home=$1; shift; env -i HOME="$home" PATH="$home/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  TMPDIR="$home/.tmp" XDG_RUNTIME_DIR="$home/.run" HC_SESSION=sheepy-test SHELL=/bin/sh LANG=C.UTF-8 "$@"; }
stop() {
  in_home "$a" "$top/bin/herdr-core" server stop >/dev/null 2>&1 || true
  in_home "$b" "$b/.sheepy-test/bin/herdr-core" server stop >/dev/null 2>&1 || true
  [ -x "$c/.local/bin/herdr-core" ] && env -i HOME="$c" PATH=/usr/bin:/bin TMPDIR="$c/.tmp" XDG_RUNTIME_DIR="$c/.run" \
    "$c/.local/bin/herdr-core" server stop >/dev/null 2>&1
  [ -x "$top/hc-d" ] && "$top/hc-d" server stop >/dev/null 2>&1
  return 0
}
# The session started outside herdr-core on B, if it still runs: by its
# noted pid, and only while that's still the stand-in.
outside_stop() {
  [ -s "$b/outside.pid" ] || return 0
  p=$(cat "$b/outside.pid")
  ps -o args= -p "$p" 2>/dev/null | grep -q '^claude -c sleep 600' && kill "$p" 2>/dev/null
  return 0
}
trap 'stop; outside_stop; rm -rf "$top"' EXIT

release_into "$from" "$top/release"
# Here: a bare binary outside its home's ~/.local, as Sheepy Test's. The
# machine: the test setup's in ~/.sheepy-test/bin, and its own in
# ~/.local/bin, which must not change.
for p in "$top/bin/herdr-core" "$b/.sheepy-test/bin/herdr-core" "$b/.local/bin/herdr-core"; do
  cp "$top/release/herdr-core" "$p"
  chmod 755 "$p"
done
# `hc` beside each, as herdr-core's installer links it: Sheepy reads a
# machine's holder with it (lib.rs `herdr_holder`).
ln -s herdr-core "$b/.sheepy-test/bin/hc"
ln -s herdr-core "$b/.local/bin/hc"
own_before=$(sha256 "$b/.local/bin/herdr-core")
# The wrapper Sheepy Test puts on its machine, from scripts/sheepy-test.sh.
via_text=$(sed -n "/^VIA='/,/^exec \"\$@\"'\$/p" "$root/scripts/sheepy-test.sh")
[ -n "$via_text" ] || { echo "no VIA in scripts/sheepy-test.sh" >&2; exit 1; }
printf '%s\nprintf "%%s\\n" "$VIA"\n' "$via_text" | sh > "$b/.sheepy-test/bin/sheepy-test-via"
chmod 755 "$b/.sheepy-test/bin/sheepy-test-via"
# The line to B as ssh makes it: the words joined, run by B's shell in B's
# home. What B's herdr-core runs knows this script as the test's process
# (SHEEPY_TEST_PROCESS): a test build's STOP signals only processes under
# it (stop_root in lib.rs), so it can end the session this script starts
# outside herdr-core there, and nothing else.
cat > "$top/ssh-b" <<EOF
#!/bin/sh
cd "$b" && exec env -i HOME="$b" PATH=/usr/bin:/bin:/usr/sbin:/sbin TMPDIR="$b/.tmp" XDG_RUNTIME_DIR="$b/.run" \
  SHEEPY_TEST_PROCESS=$$ SHELL=/bin/sh LANG=C.UTF-8 sh -c "\$*"
EOF
chmod +x "$top/ssh-b"
# herdr-core's stand-in for ssh (HC_SSH, machines.rs): it's given the
# target and the line to run there; C answers every target, as a new
# machine with nothing installed, its own core the default one there.
cat > "$top/ssh-c" <<EOF
#!/bin/sh
shift
cd "$c" && exec env -i HOME="$c" PATH=/usr/bin:/bin:/usr/sbin:/sbin TMPDIR="$c/.tmp" XDG_RUNTIME_DIR="$c/.run" \
  SHELL=/bin/sh LANG=C.UTF-8 sh -c "\$1"
EOF
chmod +x "$top/ssh-c"
cat > "$top/hc" <<EOF
#!/bin/sh
exec env -i HOME="$a" PATH="$a/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="$a/.tmp" XDG_RUNTIME_DIR="$a/.run" \
  HC_SESSION=sheepy-test HC_SSH="$top/ssh-c" SHELL=/bin/sh LANG=C.UTF-8 "$top/bin/herdr-core" "\$@"
EOF
chmod +x "$top/hc"
# A stand-in agent that looks like Claude Code (real-machine.sh's).
for d in "$a/.local/bin" "$b/.sheepy-test/bin"; do
  cat > "$d/claude" <<'EOF'
#!/bin/bash
exec -a claude /bin/sh -c 'sleep 900; exit' claude "$@"
EOF
  chmod +x "$d/claude"
done
if [ "$os" = linux ]; then
  for h in "$a" "$b"; do mkdir -p "$h/.harness"; ln -s /proc "$h/.harness/proc"; done
fi

"$top/hc" server start >/dev/null
"$top/hc" machine add --json --name vps --session sheepy-test --via "$top/ssh-b sh .sheepy-test/bin/sheepy-test-via" >/dev/null
here_id=11111111-2222-4333-8444-555555555551
there_id=11111111-2222-4333-8444-555555555552
start() {
  "$top/hc" run "$@" --bg --json --no-parent --keep -- claude --resume "$id" | sed -n 's/.*"address":"\([^"]*\)".*/\1/p'
}
id=$here_id; here_at=$(start --cwd "$a/work" --label "sheepy.agent_session_id=$id")
id=$there_id; there_at=$(start --on vps --cwd "$b/work" --label "sheepy.agent_session_id=$id")
[ -n "$here_at" ] && [ -n "$there_at" ] || { echo "the stand-in agents didn't start" >&2; exit 1; }
in_front() {
  "$top/hc" get "$1" --json | tr -d '\n ' | sed -n 's/.*"foreground":{\([^}]*\)}.*/\1/p' | grep -qF "\"--resume\",\"$2\""
}
waited=0
until in_front "$here_at" "$here_id" && in_front "$there_at" "$there_id"; do
  [ "$waited" -lt 30 ] || { echo "herdr-core didn't show the stand-ins in front within 30 s" >&2; exit 1; }
  sleep 1
  waited=$((waited + 1))
done
echo "herdr-core $("$top/hc" --version) here and on vps; agents in $here_at and $there_at"
# On each, terminals for Sheepy to use while it's updated: two that note
# each line typed in them (one sent to, one viewed), and one that notes
# each interrupt.
lines='while :; do IFS= read -r l && printf "%s\n" "$l" >> "$HOME/$1"; done'
ints='trap '\''echo INT >> "$HOME/int-log"'\'' INT; while :; do sleep 1; done'
used() {
  "$top/hc" run "$@" | sed -n 's/.*"address":"\([^"]*\)".*/\1/p'
}
echo_here=$(used --bg --json --no-parent --cwd "$a/work" -- sh -c "$lines" sh echo-log)
view_here=$(used --bg --json --no-parent --cwd "$a/work" -- sh -c "$lines" sh view-log)
int_here=$(used --bg --json --no-parent --cwd "$a/work" -- sh -c "$ints")
echo_there=$(used --bg --json --no-parent --on vps --cwd "$b/work" -- sh -c "$lines" sh echo-log)
view_there=$(used --bg --json --no-parent --on vps --cwd "$b/work" -- sh -c "$lines" sh view-log)
int_there=$(used --bg --json --no-parent --on vps --cwd "$b/work" -- sh -c "$ints")
for t in "$echo_here" "$view_here" "$int_here" "$echo_there" "$view_there" "$int_there"; do
  [ -n "$t" ] || { echo "a terminal to use didn't start" >&2; exit 1; }
done
# The chats' Claude Code, from now on (the agents above run on): a
# stand-in that speaks the helper's protocol (scripts/claude-stand-in.py),
# noting each start and each message.
for d in "$a/.local/bin" "$b/.sheepy-test/bin"; do
  cp "$root/scripts/claude-stand-in.py" "$d/claude"
  chmod 755 "$d/claude"
done

cd "$root/src-tauri"
SHEEPY_REAL_HC="$top/hc" SHEEPY_REAL_FROM="$from" SHEEPY_REAL_TO="$to" \
SHEEPY_REAL_HERE="$here_at" SHEEPY_REAL_THERE="$there_at" \
SHEEPY_REAL_HERE_ID="$here_id" SHEEPY_REAL_THERE_ID="$there_id" \
SHEEPY_REAL_HERE_HOME="$a" SHEEPY_REAL_MACHINE_HOME="$b" \
SHEEPY_REAL_ECHO_HERE="$echo_here" SHEEPY_REAL_ECHO_THERE="$echo_there" \
SHEEPY_REAL_VIEW_HERE="$view_here" SHEEPY_REAL_VIEW_THERE="$view_there" \
SHEEPY_REAL_INT_HERE="$int_here" SHEEPY_REAL_INT_THERE="$int_there" \
SHEEPY_REAL_ROLLOUT=1 SHEEPY_CORE_UPDATE=ask SHEEPY_REAL_TRACE="$top/trace.json" \
  cargo test --locked real_update_here_then_the_machine_nothing_noticed -- --ignored --test-threads=1 --nocapture
node "$root/scripts/legacy-decider-replay.mjs" "$top/trace.json"

# Then the reconciler's actions there, on the updated cores: a move to
# Sheepy's chat of a conversation running outside herdr-core on vps, and a
# reopen a Sheepy left part way, finished (lib.rs, real_acting). Their
# chats' Claude Code: the stand-in above, which answers a held start's
# checks too.
# The one outside herdr-core: `claude --resume <id>` to Sheepy's look (bash's
# exec -a), idle in its own record, this script's own child.
# Its conversation is this run's own: the look for other copies reads every
# process on this computer (macOS), so another run's would be one.
outside_id=11111111-2222-4333-8444-$(printf '%012d' $$)
lost_id=11111111-2222-4333-8444-555555555554
mkdir -p "$b/.claude/sessions"
cat > "$top/outside-claude" <<'EOF'
#!/bin/bash
cd "$2" || exit 1
printf '{"pid":%s,"sessionId":"%s","cwd":"%s","kind":"interactive","status":"idle"}' $$ "$1" "$2" \
  > "$HOME/.claude/sessions/$$.json"
echo $$ > "$HOME/outside.pid"
exec -a claude /bin/sh -c 'sleep 600; exit' claude --resume "$1"
EOF
chmod +x "$top/outside-claude"
in_home "$b" "$top/outside-claude" "$outside_id" "$b/work" </dev/null >/dev/null 2>&1 &
waited=0
until [ -s "$b/outside.pid" ]; do
  [ "$waited" -lt 10 ] || { echo "the session outside herdr-core didn't start on vps" >&2; exit 1; }
  sleep 1
  waited=$((waited + 1))
done
SHEEPY_REAL_HC="$top/hc" SHEEPY_REAL_OUTSIDE_PID="$(cat "$b/outside.pid")" SHEEPY_REAL_OUTSIDE_ID="$outside_id" \
SHEEPY_REAL_LOST_ID="$lost_id" SHEEPY_REAL_MACHINE_HOME="$b" \
  cargo test --locked real_take_over_then_the_reconciler -- --ignored --test-threads=1 --nocapture

# A machine with nothing installed, added as the window adds one: it gets
# this computer's herdr-core (updated above, so the latest release, whose
# download herdr-core checked against its sha256), and connects.
[ ! -e "$c/.local/bin/herdr-core" ] || { echo "C has a herdr-core before it's added" >&2; exit 1; }
SHEEPY_REAL_HC="$top/hc" SHEEPY_REAL_TO="$to" SHEEPY_REAL_NEW_HOME="$c" SHEEPY_REAL_HERE_BIN="$top/bin/herdr-core" \
  cargo test --locked real_a_machine_added_from_scratch -- --ignored --test-threads=1 --nocapture
echo "the new machine's herdr-core: $(sha256 "$c/.local/bin/herdr-core") ($("$c/.local/bin/herdr-core" --version))"

# Sheepy's setup once it installed herdr-core: in a home of its own (D),
# with herdr-core where the installer puts it and no core running, it
# starts one (setup.rs start_core).
d="$top/D"
mkdir -p "$d/.tmp" "$d/.local/bin"
cp "$top/bin/herdr-core" "$d/.local/bin/herdr-core"
ln -s herdr-core "$d/.local/bin/hc"
cat > "$top/hc-d" <<EOF
#!/bin/sh
exec env -i HOME="$d" PATH="$d/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="$d/.tmp" XDG_RUNTIME_DIR="$d/.run" \
  SHELL=/bin/sh LANG=C.UTF-8 "$d/.local/bin/herdr-core" "\$@"
EOF
chmod +x "$top/hc-d"
SHEEPY_REAL_FRESH_HC="$top/hc-d" \
  cargo test --locked real_setup_starts_the_core_it_installed -- --ignored --test-threads=1 --nocapture

own_after=$(sha256 "$b/.local/bin/herdr-core")
[ "$own_before" = "$own_after" ] || { echo "the machine's own herdr-core in ~/.local/bin changed: $own_before -> $own_after" >&2; exit 1; }
echo "the machine's own herdr-core (~/.local/bin) unchanged: $own_after"
echo "the test setup's there: $(sha256 "$b/.sheepy-test/bin/herdr-core") ($("$b/.sheepy-test/bin/herdr-core" --version))"
echo "here: $(sha256 "$top/bin/herdr-core") ($("$top/bin/herdr-core" --version))"
