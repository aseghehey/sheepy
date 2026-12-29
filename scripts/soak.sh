#!/bin/sh
# The soak (docs/design/sessions-plan.md: step 8, decision 27). Sheepy's
# reconciler runs, acting, for MINUTES (60 by default) while things break
# on purpose, in turn: a chat's helper killed here, the machine's line cut
# for a while, a chat's helper killed on the machine, this computer's
# herdr-core restarted, the machine's restarted. After each, once every
# machine is connected, every chat runs and nothing is under way (or after
# SOAK_WAIT seconds, 300 by default), `sheepy-sessions check` must find
# nothing, and the reconciler must have written no violation of its own.
# A killed helper comes back on its own (the reconciler starts it again,
# decision 11) until its retries are spent (2 in 30 minutes); then it's
# archived and told, and the soak resumes it, as the person would.
# Everything goes to LOG; its last line says whether every check was empty.
#
# It refuses to run against anything but a test setup: it takes none, and
# makes its own, as scripts/real-machine.sh does. The herdr-core release
# Sheepy wants (src-tauri/herdr-core.json, checked against its pinned
# sha256 in scripts/herdr-release.sh) is copied into two homes of their own
# under /tmp: A, this computer, and B, the machine `vps`, reached with
# `--via` (no ssh). Each core has its own socket and none of the caller's
# HC_ variables. Sheepy's folder there is .sheepy-soak (SHEEPY_DIR), and
# sheepy-sessions won't resume or run outside such a folder
# (src-tauri/src/sessions/cli.rs). Claude Code is a stand-in that speaks
# its protocol (scripts/claude-stand-in.py). A process is signalled only
# by the pid herdr-core or the line gave for it, and only while its
# command line names this setup's folder.
#
#   sh scripts/soak.sh [MINUTES] [LOG]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
minutes=${1:-60}
case $minutes in '' | *[!0-9]*) echo "usage: sh scripts/soak.sh [MINUTES] [LOG]" >&2; exit 2 ;; esac
log=${2:-/tmp/sheepy-soak-$(date -u +%Y%m%dT%H%M%SZ).log}
wait_max=${SOAK_WAIT:-300}
. "$root/scripts/herdr-release.sh"
version=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$root/src-tauri/herdr-core.json")
pinned_or_exit "$version"
command -v python3 >/dev/null || { echo "the soak needs python3 (the helper and its stand-in do)" >&2; exit 1; }

# /tmp, not $TMPDIR: a socket path has at most 103 bytes on macOS.
top=$(mktemp -d /tmp/sheepy-soak.XXXXXX)
a="$top/A" b="$top/B"
mkdir -p "$top/release" "$top/bin" "$top/lines" "$a/.tmp" "$a/.local/bin" "$a/work" \
  "$b/.tmp" "$b/.local/bin" "$b/work"
: > "$log"

say() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" >> "$log"; }
fail() { say "soak: $*"; echo "soak: $* (log: $log)" >&2; exit 1; }
# Only this home: no HC_ variables of a terminal this runs in, a socket of its own.
in_home() { home=$1; shift; env -i HOME="$home" PATH="$home/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  TMPDIR="$home/.tmp" HC_SOCKET="$home/core.sock" SHELL=/bin/sh LANG=C.UTF-8 "$@"; }
hc() { in_home "$a" "$a/.local/bin/herdr-core" "$@"; }
hc_vps() { in_home "$b" "$b/.local/bin/herdr-core" "$@"; }
# Sheepy as the test setup runs it: its folder, its herdr-core, acting,
# herdr-core updated only when asked.
SHEEPY="SHEEPY_DIR=.sheepy-soak SHEEPY_HC=$a/.local/bin/herdr-core SHEEPY_RECONCILE=1 SHEEPY_CORE_UPDATE=ask"
sheepy() { in_home "$a" $SHEEPY "$top/bin/sheepy-sessions" "$@"; }
# A field of the JSON on stdin ($1: a Python expression on it, `v`).
field() { python3 -c "import json, sys; v = json.load(sys.stdin); print($1)"; }

runner=
stop_all() {
  if [ -n "$runner" ]; then kill "$runner" 2>/dev/null || true; wait "$runner" 2>/dev/null || true; fi
  hc server stop >/dev/null 2>&1 || true
  hc_vps server stop >/dev/null 2>&1 || true
}
trap 'stop_all; rm -rf "$top"' EXIT
trap 'exit 130' INT TERM

checkout=$(git -C "$root" rev-parse --short HEAD 2>/dev/null || echo "?")
changed=$(git -C "$root" diff --name-only HEAD 2>/dev/null | tr '\n' ' ')
[ -z "$changed" ] || checkout="$checkout, with changes to $changed"
say "soak: $minutes minutes, herdr-core $version, Sheepy at $checkout, in $top"
release_into "$version" "$top/release" >> "$log"
for home in "$a" "$b"; do
  cp "$top/release/herdr-core" "$home/.local/bin/herdr-core"
  cp "$root/scripts/claude-stand-in.py" "$home/.local/bin/claude"
  chmod 755 "$home/.local/bin/herdr-core" "$home/.local/bin/claude"
done
# vps's line, as A's herdr-core runs it (--via): B's home, as
# real-machine.sh reaches it, refused while the soak has cut it. Each
# line's process is noted in lines/ while it runs, for the soak to end.
# (In the background with its stdin: a background command's own stdin is
# /dev/null, so the line's is kept as fd 3 first.)
cat > "$top/via" <<EOF
#!/bin/sh
[ -e "$top/cut" ] && { echo "the soak cut vps's line" >&2; exit 1; }
exec 3<&0
env -i HOME="$b" PATH="$b/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="$b/.tmp" \\
  HC_SOCKET="$b/core.sock" SHELL=/bin/sh LANG=C.UTF-8 sh -c "\$*" <&3 3<&- &
line=\$!
: > "$top/lines/\$line"
wait "\$line"
code=\$?
rm -f "$top/lines/\$line"
exit "\$code"
EOF

# sheepy-sessions, built from this checkout as it is.
say "building sheepy-sessions"
(cd "$root/src-tauri" && cargo build --locked --bin sheepy-sessions --message-format=json-render-diagnostics) \
  > "$top/build.json" 2>> "$log" || fail "sheepy-sessions didn't build"
built=$(sed -n 's/.*"executable":"\([^"]*sheepy-sessions\)".*/\1/p' "$top/build.json" | tail -1)
[ -x "$built" ] || fail "no sheepy-sessions in cargo's answer"
cp "$built" "$top/bin/sheepy-sessions"

hc_vps server start >/dev/null
hc server start >/dev/null
hc machine add --json --name vps --via "sh $top/via" >/dev/null
# The reconciler, without a window: its own process, by its pid.
in_home "$a" $SHEEPY "$top/bin/sheepy-sessions" run > "$top/notices" 2> "$top/run.err" &
runner=$!
waited=0
until grep -q '^the reconciler acts' "$top/run.err"; do
  [ "$waited" -lt 60 ] || fail "the reconciler didn't start acting: $(cat "$top/run.err")"
  kill -0 "$runner" 2>/dev/null || fail "the reconciler ended: $(cat "$top/run.err")"
  sleep 1
  waited=$((waited + 1))
done
say "$(cat "$top/run.err") (pid $runner)"

# Two chats here and two on vps, each resumed as the window's Resume does,
# on a conversation of its own.
chats="here:aaaaaaaa-1111-4111-8111-111111111111 here:bbbbbbbb-2222-4222-8222-222222222222
vps:cccccccc-3333-4333-8333-333333333333 vps:dddddddd-4444-4444-8444-444444444444"
resume() { # $1: here or vps, $2: its conversation
  if [ "$1" = vps ]; then sheepy resume --on vps "$b/work" "$2"; else sheepy resume "$a/work" "$2"; fi
}
for c in $chats; do
  at=$(resume "${c%%:*}" "${c#*:}" 2>> "$log") || fail "resuming ${c#*:} on ${c%%:*} failed"
  say "resumed ${c#*:} on ${c%%:*} in $at"
done

# Whether everything has come back: every machine connected, every chat
# running, nothing recovering, no action under way. A chat archived (its
# end final, or its retries spent) is resumed again, as the person would.
settled() {
  sheepy show > "$top/show" 2>> "$log" || return 1
  grep '^machine ' "$top/show" | grep -qv ': connected$' && return 1
  grep -q ' recovering \|^action ' "$top/show" && return 1
  for c in $chats; do
    id=${c#*:}
    if grep "$id" "$top/show" | grep -q ' running '; then continue; fi
    if grep "$id" "$top/show" | grep -q ' archived \| closed '; then
      say "$id is archived: $(grep "$id" "$top/show" | sed 's/^ *//')"
      at=$(resume "${c%%:*}" "$id" 2>> "$log") && say "resumed $id again, in $at"
      resumed=$((resumed + 1))
    fi
    return 1
  done
  return 0
}
# Waits, at most $wait_max s, until it has settled, then as long as the
# reconciler takes to settle on it and pass once more (decide.rs SETTLE_MS,
# 10 s; watch.rs EVERY, 15 s), so it has acted on, and checked, what it
# found.
until_settled() {
  started=$(date +%s)
  until settled; do
    if [ $(($(date +%s) - started)) -ge "$wait_max" ]; then
      say "not settled after ${wait_max}s:"
      sed 's/^/  /' "$top/show" >> "$log"
      return 1
    fi
    sleep 2
  done
  sleep 30
  say "settled in $(($(date +%s) - started))s"
}

# Process $1's command line, whole: from /proc where there's one, as ps
# cuts it at 131071 bytes on Linux, and a helper's runs to more (its source
# comes before its folder); else from ps (macOS, which has no /proc).
proc=/proc
args_of() {
  if [ -r "$proc/$1/cmdline" ]; then
    tr '\0' ' ' < "$proc/$1/cmdline" 2>/dev/null
  else
    ps -o args= -p "$1" 2>/dev/null
  fi
}
# Whether process $1 is this setup's: its command line names its folder.
ours() {
  case $(args_of "$1") in *"$top/"*) return 0 ;; esac
  return 1
}
kill_helper() { # $1: here or vps; its chats in turn
  mine=$(for c in $chats; do [ "${c%%:*}" = "$1" ] && echo "${c#*:}"; done)
  pick=$(printf '%s\n' "$mine" | sed -n "$((rounds / 5 % $(printf '%s\n' "$mine" | wc -l) + 1))p")
  at=$(sheepy show | grep "$pick" | grep ' running ' | awk '{print $1}' | head -1)
  [ -n "$at" ] || { say "no terminal for $pick"; return 1; }
  pid=$(hc get "$at" --json | field 'v["pid"]')
  ours "$pid" || { say "not killing $pid ($at): it isn't this setup's"; return 1; }
  kill -KILL "$pid" || { say "couldn't kill $pid ($at)"; return 1; }
  say "killed $pid, the helper of $pick in $at"
}
cut_line() {
  : > "$top/cut"
  for f in "$top/lines"/*; do
    [ -e "$f" ] || continue
    p=${f##*/}
    parent=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
    case $(args_of "${parent:-0}") in
      *"$top/via"*) kill -KILL "$p" 2>/dev/null && say "cut vps's line (pid $p)" ;;
    esac
  done
  sleep 20
  rm -f "$top/cut"
  say "vps's line can come back"
}
restart() { # $1: here or vps
  if [ "$1" = vps ]; then core=hc_vps; else core=hc; fi
  $core server stop >/dev/null 2>&1 || say "herdr-core on $1 didn't say it stopped"
  # A line to vps may have started it again already.
  $core server start >/dev/null 2>&1 || true
  $core server status --json >/dev/null 2>&1 || fail "herdr-core on $1 didn't start again"
  say "restarted herdr-core on $1"
}
# What the reconciler wrote as violations (the check on each of its
# passes) after event $1: one line each.
violations_after() {
  python3 - "$a/.sheepy-soak/sessions.db" "$1" <<'EOF'
import sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
for row in db.execute("SELECT id, machine, session, detail FROM events WHERE what = 'violation' AND id > ? ORDER BY id", (int(sys.argv[2]),)):
    print(*row)
EOF
}
last_event() {
  python3 - "$a/.sheepy-soak/sessions.db" <<'EOF'
import sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
print(db.execute("SELECT coalesce(max(id), 0) FROM events").fetchone()[0])
EOF
}

until_settled || fail "the chats didn't all start"
since=$(last_event)
notices=0 resumed=0
rounds=0 bad=0
end=$(($(date +%s) + minutes * 60))
while [ "$(date +%s)" -lt "$end" ]; do
  rounds=$((rounds + 1))
  # A round that killed no helper tested nothing: it counts as bad.
  missed=
  case $((rounds % 5)) in
    1) what="a helper killed here"; kill_helper here || missed=1 ;;
    2) what="vps's line cut"; cut_line ;;
    3) what="a helper killed on vps"; kill_helper vps || missed=1 ;;
    4) what="herdr-core restarted here"; restart here ;;
    0) what="herdr-core restarted on vps"; restart vps ;;
  esac
  until_settled || bad=$((bad + 1))
  checked=$(sheepy check 2>&1) || true
  found=$(violations_after "$since")
  since=$(last_event)
  total=$(wc -l < "$top/notices" | tr -d ' ')
  if [ "$total" -gt "$notices" ]; then
    sed -n "$((notices + 1)),${total}p" "$top/notices" | sed 's/^/  notice: /' >> "$log"
    notices=$total
  fi
  if [ -z "$missed" ] && [ "$(printf '%s' "$checked" | tr -d ' \n')" = "[]" ] && [ -z "$found" ]; then
    say "round $rounds ($what): check empty, no violation"
  else
    bad=$((bad + 1))
    [ -z "$missed" ] || say "round $rounds ($what): no helper was killed, so it tested nothing"
    say "round $rounds ($what): check $checked"
    [ -z "$found" ] || printf '%s\n' "$found" | sed 's/^/  violation: /' >> "$log"
    sed 's/^/  /' "$top/show" >> "$log"
  fi
  kill -0 "$runner" 2>/dev/null || fail "the reconciler ended: $(cat "$top/run.err")"
done
# The last round's passes, written after its look.
sleep 30
found=$(violations_after "$since")
if [ -n "$found" ]; then
  bad=$((bad + 1))
  printf '%s\n' "$found" | sed 's/^/  violation: /' >> "$log"
fi
sed 's/^/  reconciler: /' "$top/run.err" >> "$log"
if [ "$bad" -eq 0 ]; then
  say "soak: $rounds rounds in $minutes minutes, every check empty, no violation, every chat back ($resumed of them archived after their retries and resumed by the soak)"
  echo "soak: $rounds rounds, every check empty (log: $log)"
else
  say "soak: $rounds rounds in $minutes minutes, $bad not as they should be"
  echo "soak: $bad of $rounds rounds not as they should be (log: $log)" >&2
  exit 1
fi
