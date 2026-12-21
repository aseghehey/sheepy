#!/bin/sh
# Checks Sheepy's "is it open there already?" (`open_in`) against a real
# herdr-core with a machine: installs the release ($1, else the latest)
# with herdr-core's official installer into a home of its own (A), gives a
# second home (B) the same herdr-core, adds B to A as the machine `vps`
# (reached with `--via`, no ssh), and starts on it a stand-in agent
# resuming a known conversation. Then the Rust tests `real_machine` ask A
# with Sheepy's own code: open on vps, not open, and (with B's herdr-core
# stopped) a machine that doesn't answer. Nothing of the computer's own
# herdr-core is touched: each core has only its home, its own socket and
# none of the caller's HC_ variables.
#
#   sh scripts/real-machine.sh [0.1.23]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
version=${1:-}
if [ -z "$version" ]; then
  version=$(curl -fsSL --retry 3 https://releases.herdr.dev/core/latest.json | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p')
fi
echo "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "not a herdr-core release: $version" >&2; exit 1; }

# /tmp, not $TMPDIR: a socket path has at most 103 bytes on macOS.
top=$(mktemp -d /tmp/sheepy-rm.XXXXXX)
a="$top/A" b="$top/B"
mkdir -p "$a/.tmp" "$b/.tmp" "$b/.local/bin" "$b/work"
# A test build reads a Linux machine's processes from ~/.harness/proc, not
# /proc (proc_root in lib.rs): none there, so only herdr-core's own records
# tell where the conversation is open.
mkdir -p "$b/.harness/proc"
# Only this home: no HC_ variables of a terminal this runs in, a socket of its own.
in_home() { home=$1; shift; env -i HOME="$home" PATH="$home/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  TMPDIR="$home/.tmp" HC_SOCKET="$home/core.sock" SHELL=/bin/sh LANG=C.UTF-8 "$@"; }
stop() {
  in_home "$a" "$a/.local/bin/herdr-core" server stop >/dev/null 2>&1 || true
  in_home "$b" "$b/.local/bin/herdr-core" server stop >/dev/null 2>&1 || true
}
trap 'stop; rm -rf "$top"' EXIT

curl -fsSL --retry 3 https://releases.herdr.dev/core/install.sh -o "$top/install.sh"
in_home "$a" env HC_VERSION="$version" sh "$top/install.sh"
real=$(in_home "$a" sh -c 'command -v herdr-core')
cp "$real" "$b/.local/bin/herdr-core"
ln -sf herdr-core "$b/.local/bin/hc"
# hc as Sheepy runs it, in A's home.
cat > "$top/hc" <<EOF
#!/bin/sh
exec env -i HOME="$a" PATH="$a/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="$a/.tmp" HC_SOCKET="$a/core.sock" SHELL=/bin/sh LANG=C.UTF-8 "$real" "\$@"
EOF
chmod +x "$top/hc"
# A stand-in agent: keeps its command line (--resume <id>) while it runs.
printf '#!/bin/sh\nsleep 600\n' > "$b/.local/bin/claude"
chmod +x "$b/.local/bin/claude"

in_home "$b" "$b/.local/bin/herdr-core" server start >/dev/null
"$top/hc" server start >/dev/null
via="env -i HOME=$b PATH=$b/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin TMPDIR=$b/.tmp HC_SOCKET=$b/core.sock SHELL=/bin/sh LANG=C.UTF-8 sh -c"
"$top/hc" machine add --json --name vps --via "$via" >/dev/null
id=11111111-2222-4333-8444-555555555555
at=$("$top/hc" run --on vps --bg --json --no-parent --cwd "$b/work" --label "sheepy.session=$id" -- claude --resume "$id" \
  | sed -n 's/.*"address":"\([^"]*\)".*/\1/p')
[ -n "$at" ] || { echo "the stand-in agent didn't start on vps" >&2; exit 1; }
echo "herdr-core $(in_home "$a" "$real" --version): vps connected, $id open in $at"

cd "$root/src-tauri"
export SHEEPY_REAL_HC="$top/hc" SHEEPY_REAL_ID="$id" SHEEPY_REAL_AT="$at"
cargo test --locked real_machine_open_and_not_open -- --ignored --test-threads=1
# The machine stops answering: its herdr-core can't be started there again.
in_home "$b" "$b/.local/bin/herdr-core" server stop >/dev/null
mv "$b/.local/bin" "$b/.local/bin.off"
cargo test --locked real_machine_not_answering -- --ignored --test-threads=1
