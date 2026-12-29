#!/bin/sh
# A Sheepy killed mid-update, against real herdr-cores: from one release
# ($1, else 0.1.22) to the one Sheepy wants (src-tauri/herdr-core.json),
# here and on a machine. A Sheepy (A, watching only, as a release runs its
# loops) begins each update and is killed (SIGKILL) as soon as
# herdr-core's own update process runs, which outlives it. The next Sheepy
# (B) starts, holds its calls while that process runs (decision 28,
# core_update.rs `wait_out`), and is used meanwhile: terminals sent to,
# typed in and read, here and on the machine. Checks every message and key
# landed once, none failed, the terminals kept their address and start,
# herdr-core ended at the release wanted, and measures herdr-core's own
# silence (src-tauri/src/sessions/real_crash.rs).
#
# Both homes are folders of their own under /tmp, each with its own
# runtime folder for sockets (XDG_RUNTIME_DIR), its core named
# (HC_SESSION=sheepy-test), and none of the caller's HC_ variables: nothing
# of the computer's own herdr-core is used or touched. The machine is
# reached as Sheepy Test reaches its machine (scripts/sheepy-test.sh), as
# real-update.sh reaches it.
#
# herdr-core's update takes a second or two on a quiet computer. So that A
# is always killed mid-update, and B always starts and is used before
# herdr-core restarts, the update waits while the test's file
# ($top/update-waits) is there: here at its download (a stand-in for curl,
# first on the update's PATH, that then runs the real one), on the machine
# at its restart there (the stand-in for ssh, before it runs a command
# that restarts herdr-core). Each waits 60 s at most, so a failed test
# never leaves an update waiting: the test lets it go within a few
# seconds of B starting.
#
#   sh scripts/real-crash.sh [0.1.22]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
from=${1:-0.1.22}
to=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$root/src-tauri/herdr-core.json")

. "$root/scripts/herdr-release.sh"
pinned_or_exit "$from"

# /tmp, not $TMPDIR: a socket path has at most 103 bytes on macOS.
top=$(mktemp -d /tmp/sheepy-rc.XXXXXX)
a="$top/A" b="$top/B"
mkdir -p "$top/release" "$top/bin" "$a/.tmp" "$a/.local/bin" "$a/work" \
  "$b/.tmp" "$b/.local/bin" "$b/.sheepy-test/bin" "$b/work"
in_home() { home=$1; shift; env -i HOME="$home" PATH="$home/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  TMPDIR="$home/.tmp" XDG_RUNTIME_DIR="$home/.run" HC_SESSION=sheepy-test SHELL=/bin/sh LANG=C.UTF-8 "$@"; }
stop() {
  in_home "$a" "$top/bin/herdr-core" server stop >/dev/null 2>&1 || true
  in_home "$b" "$b/.sheepy-test/bin/herdr-core" server stop >/dev/null 2>&1 || true
  return 0
}
trap 'stop; rm -rf "$top"' EXIT

release_into "$from" "$top/release"
for p in "$top/bin/herdr-core" "$b/.sheepy-test/bin/herdr-core"; do
  cp "$top/release/herdr-core" "$p"
  chmod 755 "$p"
done
ln -s herdr-core "$b/.sheepy-test/bin/hc"
via_text=$(sed -n "/^VIA='/,/^exec \"\$@\"'\$/p" "$root/scripts/sheepy-test.sh")
[ -n "$via_text" ] || { echo "no VIA in scripts/sheepy-test.sh" >&2; exit 1; }
printf '%s\nprintf "%%s\\n" "$VIA"\n' "$via_text" | sh > "$b/.sheepy-test/bin/sheepy-test-via"
chmod 755 "$b/.sheepy-test/bin/sheepy-test-via"
waits="$top/update-waits"
# Waits while $waits is there, 60 s at most (in tenths of a second).
wait_text="n=0; while [ -e '$waits' ] && [ \$n -lt 600 ]; do sleep 0.1; n=\$((n + 1)); done"
real_curl=$(command -v curl)
cat > "$a/.local/bin/curl" <<EOF
#!/bin/sh
$wait_text
exec "$real_curl" "\$@"
EOF
chmod 755 "$a/.local/bin/curl"
cat > "$top/ssh-b" <<EOF
#!/bin/sh
case "\$*" in *"server restart"*) $wait_text ;; esac
cd "$b" && exec env -i HOME="$b" PATH=/usr/bin:/bin:/usr/sbin:/sbin TMPDIR="$b/.tmp" XDG_RUNTIME_DIR="$b/.run" \
  SHEEPY_TEST_PROCESS=$$ SHELL=/bin/sh LANG=C.UTF-8 sh -c "\$*"
EOF
chmod +x "$top/ssh-b"
cat > "$top/hc" <<EOF
#!/bin/sh
exec env -i HOME="$a" PATH="$a/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="$a/.tmp" XDG_RUNTIME_DIR="$a/.run" \
  HC_SESSION=sheepy-test SHELL=/bin/sh LANG=C.UTF-8 "$top/bin/herdr-core" "\$@"
EOF
chmod +x "$top/hc"
if [ "$os" = linux ]; then
  for h in "$a" "$b"; do mkdir -p "$h/.harness"; ln -s /proc "$h/.harness/proc"; done
fi

"$top/hc" server start >/dev/null
"$top/hc" machine add --json --name vps --session sheepy-test --via "$top/ssh-b sh .sheepy-test/bin/sheepy-test-via" >/dev/null
# On each, a terminal that notes each line typed in it.
lines='while :; do IFS= read -r l && printf "%s\n" "$l" >> "$HOME/$1"; done'
used() {
  "$top/hc" run "$@" | sed -n 's/.*"address":"\([^"]*\)".*/\1/p'
}
echo_here=$(used --bg --json --no-parent --cwd "$a/work" -- sh -c "$lines" sh echo-log)
echo_there=$(used --bg --json --no-parent --on vps --cwd "$b/work" -- sh -c "$lines" sh echo-log)
[ -n "$echo_here" ] && [ -n "$echo_there" ] || { echo "a terminal to use didn't start" >&2; exit 1; }
echo "herdr-core $("$top/hc" --version) here and on vps; terminals $echo_here and $echo_there"

cd "$root/src-tauri"
SHEEPY_REAL_HC="$top/hc" SHEEPY_REAL_TO="$to" SHEEPY_REAL_HERE_BIN="$top/bin/herdr-core" \
SHEEPY_REAL_HERE_HOME="$a" SHEEPY_REAL_MACHINE_HOME="$b" \
SHEEPY_REAL_ECHO_HERE="$echo_here" SHEEPY_REAL_ECHO_THERE="$echo_there" \
SHEEPY_REAL_UPDATE_WAITS="$waits" SHEEPY_REAL_ROLLOUT=1 SHEEPY_CORE_UPDATE=ask \
  cargo test --locked real_a_sheepy_killed_mid_update_is_bridged_by_the_next -- --ignored --test-threads=1 --nocapture
echo "here: $("$top/bin/herdr-core" --version); vps: $("$b/.sheepy-test/bin/herdr-core" --version)"
