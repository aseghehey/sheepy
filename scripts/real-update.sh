#!/bin/sh
# Updates a real herdr-core from one release ($1, else 0.1.22) to the one
# Sheepy wants (src-tauri/herdr-core.json), here and on a machine, as the
# session reconciler does it (src-tauri/src/core_update.rs), with an agent
# running on each, and checks that both kept running, the terminal list is
# the same, and the reconciler would do nothing; then, on the updated cores,
# takes over a conversation running outside herdr-core there and finishes,
# as the reconciler does, a reopen a Sheepy left part way. The machine is
# reached as Sheepy Test reaches its machine (scripts/sheepy-test.sh): its
# herdr-core is the test setup's, in ~/.sheepy-test/bin, through the same
# wrapper, and the one in ~/.local/bin (the machine's own) must be left as
# it was.
#
# Both homes are folders of their own under /tmp, each core is named
# (HC_SESSION=sheepy-test) and has none of the caller's HC_ variables:
# nothing of the computer's own herdr-core is used or touched.
#
#   sh scripts/real-update.sh [0.1.22]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
from=${1:-0.1.22}
to=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$root/src-tauri/herdr-core.json")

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
# (https://releases.herdr.dev/core/<version>/manifest.json).
case "$from/$target" in
  0.1.22/linux-x86_64) want=3054ec3992ce80c5715d721caa9dcefa6056721d15dc113f4750afce763ba5df ;;
  0.1.22/linux-aarch64) want=98757985245d45f8d73dd85e68b139b7f167c28488bb89edd9834c3f5a5cf4cf ;;
  0.1.22/macos-aarch64) want=90798daadefa8d126b90ef0bcdbe9c7dda9c6cfbf011a247065ab5da348f350e ;;
  0.1.22/macos-x86_64) want=35144041969e870ddb4edcd2fd08fd26dfe5cee7d18e6b48adb276f90a48aa19 ;;
  *) echo "no pinned sha256 for herdr-core $from on $target: add it from that release's manifest" >&2; exit 1 ;;
esac
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# /tmp, not $TMPDIR: a socket path has at most 103 bytes on macOS.
top=$(mktemp -d /tmp/sheepy-ru.XXXXXX)
a="$top/A" b="$top/B"
mkdir -p "$top/release" "$top/bin" "$a/.tmp" "$a/.local/bin" "$a/work" \
  "$b/.tmp" "$b/.local/bin" "$b/.sheepy-test/bin" "$b/work"
in_home() { home=$1; shift; env -i HOME="$home" PATH="$home/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  TMPDIR="$home/.tmp" HC_SESSION=sheepy-test SHELL=/bin/sh LANG=C.UTF-8 "$@"; }
stop() {
  in_home "$a" "$top/bin/herdr-core" server stop >/dev/null 2>&1 || true
  in_home "$b" "$b/.sheepy-test/bin/herdr-core" server stop >/dev/null 2>&1 || true
}
trap 'stop; rm -rf "$top"' EXIT

tarball="herdr-core-$target.tar.gz"
curl -fsSL --retry 3 "https://releases.herdr.dev/core/$from/$tarball" -o "$top/$tarball"
got=$(sha256 "$top/$tarball")
[ "$got" = "$want" ] || { echo "$tarball of herdr-core $from: sha256 $got, not the pinned $want" >&2; exit 1; }
tar -xzf "$top/$tarball" -C "$top/release"
# Here: a bare binary outside its home's ~/.local, as Sheepy Test's. The
# machine: the test setup's in ~/.sheepy-test/bin, and its own in
# ~/.local/bin, which must not change.
for p in "$top/bin/herdr-core" "$b/.sheepy-test/bin/herdr-core" "$b/.local/bin/herdr-core"; do
  cp "$top/release/herdr-core" "$p"
  chmod 755 "$p"
done
own_before=$(sha256 "$b/.local/bin/herdr-core")
# The wrapper Sheepy Test puts on its machine, from scripts/sheepy-test.sh.
via_text=$(sed -n "/^VIA='/,/^exec \"\$@\"'\$/p" "$root/scripts/sheepy-test.sh")
[ -n "$via_text" ] || { echo "no VIA in scripts/sheepy-test.sh" >&2; exit 1; }
printf '%s\nprintf "%%s\\n" "$VIA"\n' "$via_text" | sh > "$b/.sheepy-test/bin/sheepy-test-via"
chmod 755 "$b/.sheepy-test/bin/sheepy-test-via"
# The line to B as ssh makes it: the words joined, run by B's shell in B's home.
cat > "$top/ssh-b" <<EOF
#!/bin/sh
cd "$b" && exec env -i HOME="$b" PATH=/usr/bin:/bin:/usr/sbin:/sbin TMPDIR="$b/.tmp" SHELL=/bin/sh LANG=C.UTF-8 sh -c "\$*"
EOF
chmod +x "$top/ssh-b"
cat > "$top/hc" <<EOF
#!/bin/sh
exec env -i HOME="$a" PATH="$a/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="$a/.tmp" HC_SESSION=sheepy-test SHELL=/bin/sh LANG=C.UTF-8 "$top/bin/herdr-core" "\$@"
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

cd "$root/src-tauri"
SHEEPY_REAL_HC="$top/hc" SHEEPY_REAL_FROM="$from" SHEEPY_REAL_TO="$to" \
SHEEPY_REAL_HERE="$here_at" SHEEPY_REAL_THERE="$there_at" \
SHEEPY_REAL_HERE_ID="$here_id" SHEEPY_REAL_THERE_ID="$there_id" SHEEPY_REAL_MACHINE_HOME="$b" \
  cargo test --locked real_update -- --ignored --test-threads=1 --nocapture

# Then the reconciler's actions there, on the updated cores: a take-over
# of a conversation running outside herdr-core on vps, and a reopen a
# Sheepy left part way, finished (lib.rs, real_acting).
outside_id=11111111-2222-4333-8444-555555555553
lost_id=11111111-2222-4333-8444-555555555554
(cd "$b/work" && exec env -i HOME="$b" PATH="$b/.sheepy-test/bin:/usr/bin:/bin" SHELL=/bin/sh \
  "$b/.sheepy-test/bin/claude" --resume "$outside_id" >/dev/null 2>&1) &
outside_pid=$!
sleep 1
SHEEPY_REAL_HC="$top/hc" SHEEPY_REAL_OUTSIDE_PID="$outside_pid" SHEEPY_REAL_OUTSIDE_ID="$outside_id" \
SHEEPY_REAL_LOST_ID="$lost_id" SHEEPY_REAL_MACHINE_HOME="$b" \
  cargo test --locked real_take_over_then_the_reconciler -- --ignored --test-threads=1 --nocapture
kill "$outside_pid" 2>/dev/null || true

own_after=$(sha256 "$b/.local/bin/herdr-core")
[ "$own_before" = "$own_after" ] || { echo "the machine's own herdr-core in ~/.local/bin changed: $own_before -> $own_after" >&2; exit 1; }
echo "the machine's own herdr-core (~/.local/bin) unchanged: $own_after"
echo "the test setup's there: $(sha256 "$b/.sheepy-test/bin/herdr-core") ($("$b/.sheepy-test/bin/herdr-core" --version))"
echo "here: $(sha256 "$top/bin/herdr-core") ($("$top/bin/herdr-core" --version))"
