#!/bin/sh
# The checks that keep a release from carrying a herdr-core Sheepy doesn't
# work with: Sheepy's tests against a real herdr-core, run against exactly
# release $1 (the one the release carries: scripts/herdr-core-pick.mjs),
# built with it as the release Sheepy wants (src-tauri/herdr-core.json,
# stamped for the run, put back after); then its update from each of the
# rest ($2…: the previous supported release, and the oldest), and from the
# first of them with the Sheepy that began it killed part way. With no
# arguments, src-tauri/herdr-core.json's release, from its `previous` and
# `oldest`.
#
#   sh scripts/real-machine.sh <release>
#   sh scripts/real-update.sh <from>      for each from
#   sh scripts/real-crash.sh <from>       the first from
#
# A release no pinned sha256 is kept for (scripts/herdr-release.sh) is
# checked against its manifest, fetched from releases.herdr.dev, the one
# herdr-core's own update checks against. Any failure ends it, failing,
# with a line naming the herdr-core release, the script and the tests that
# failed (a GitHub error annotation in CI): nothing is skipped or let
# through. Then every command and flag of herdr-core's Sheepy gives
# (scripts/herdr-core-interface.mjs) must have been given the real one by
# those tests: each command they gave it is noted (SHEEPY_REAL_ARGV_LOG).
#
#   sh scripts/herdr-core-gate.sh [release [from…]]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
json="$root/src-tauri/herdr-core.json"
field() { sed -n "s/.*\"$1\": *\"\\([^\"]*\\)\".*/\\1/p" "$json"; }
to=${1:-$(field version)}
[ $# -gt 0 ] && shift
if [ $# -eq 0 ]; then
  set -- "$(field previous)"
  [ "$(field oldest)" = "$1" ] || set -- "$@" "$(field oldest)"
fi
for v in "$to" "$@"; do
  echo "$v" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "herdr-core-gate: not a herdr-core release: $v" >&2; exit 2; }
done

work=$(mktemp -d /tmp/sheepy-gate.XXXXXX)
cp "$json" "$work/herdr-core.json"
trap 'cp "$work/herdr-core.json" "$json"; rm -rf "$work"' EXIT
# The release Sheepy wants, for the run: what the release builds with.
python3 -I -c '
import json, sys
p = json.load(open(sys.argv[1])); p["version"] = sys.argv[2]
open(sys.argv[1], "w").write(json.dumps(p, indent=2) + "\n")
' "$json" "$to"

# A release without a pinned sha256 here: its manifest's.
. "$root/scripts/herdr-release.sh"
export HERDR_CORE_MANIFESTS="$work/manifests"
mkdir -p "$HERDR_CORE_MANIFESTS"
for v in "$to" "$@"; do
  pinned "$v" >/dev/null && continue
  curl -fsSL --retry 3 "https://releases.herdr.dev/core/$v/manifest.json" -o "$HERDR_CORE_MANIFESTS/$v.json" || {
    echo "::error title=herdr-core $v::herdr-core-gate: no manifest for herdr-core $v (releases.herdr.dev/core/$v/manifest.json)"
    exit 1
  }
done

# Each command Sheepy's tests give the real herdr-core (hc/fake.rs
# `Herdr::real`), for the check at the end.
export SHEEPY_REAL_ARGV_LOG="$work/argv.log"
: > "$SHEEPY_REAL_ARGV_LOG"

# Runs scripts/$1 with the rest, its output shown and kept; on a failure,
# says so, naming herdr-core's release and the tests that failed, and ends.
check() {
  script=$1; shift
  log="$work/$script.log"
  echo "== herdr-core $to: $script $*"
  status=0
  { sh "$root/scripts/$script" "$@" 2>&1 || echo "herdr-core-gate: exit $?"; } | tee "$log"
  grep -q '^herdr-core-gate: exit ' "$log" && status=1
  [ "$status" -eq 0 ] && return 0
  # cargo's `test <name> ... FAILED`, and its list after `failures:` (with
  # --nocapture, a test's output can come between its name and FAILED).
  failed=$({ sed -n 's/^test \([^ ]*\) \.\.\. FAILED$/\1/p' "$log"
    sed -n '/^failures:$/,/^test result/s/^    \([A-Za-z0-9_:]*\)$/\1/p' "$log"; } | sort -u | tr '\n' ' ')
  [ -n "$failed" ] || failed="(no test failed; its last words: $(grep -v '^herdr-core-gate: exit ' "$log" | tail -n 1))"
  echo "::error title=herdr-core $to is not compatible::$script $* failed against herdr-core $to: $failed"
  exit 1
}

check real-machine.sh "$to"
for from in "$@"; do
  check real-update.sh "$from"
done
check real-crash.sh "$1"
node "$root/scripts/herdr-core-interface.mjs" argv "$SHEEPY_REAL_ARGV_LOG" || {
  echo "::error title=herdr-core $to: untested::a part of herdr-core $to Sheepy relies on wasn't given the real one by any real test (above)"
  exit 1
}
echo "herdr-core $to: real-machine.sh, real-update.sh from $*, and real-crash.sh from $1, passed"
