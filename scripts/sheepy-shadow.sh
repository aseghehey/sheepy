#!/bin/sh
# Sheepy Shadow: this checkout's Sheepy on the person's real sessions, read
# only, beside their own Sheepy. It shows what their real herdr-core and
# helpers say, here and on every machine, and what the new session record
# makes of it (machines' reach, the check's violations), and changes
# nothing:
#
#   - built with SHEEPY_SHADOW_BUILD=1 (lib.rs `run`, hc.rs `shadow`): every
#     program it runs, here or on a machine, goes through `shadow_check`,
#     which lets through only what reads (herdr-core's ls, get, read,
#     events, server status, machine ls; ps, lsof, id, ssh -G; scripts
#     marked as reading). Starting, closing, sending, labelling, moving,
#     updating, installing, writing a file there: refused;
#   - it never acts (act.rs `acting`), its window decides nothing
#     (reconciler.js `windowRole`), and it tells nothing on the Mac;
#   - its own files go in ~/.sheepy-shadow (hc.rs `local_dir_name`): at each
#     `open`, a fresh copy of the person's Sheepy's records
#     (~/.sheepy/sheepy.db, sheepy-dev.db, copied with SQLite's backup,
#     read only), and the new record made from them.
#
#   sh scripts/sheepy-shadow.sh build     build it (once, and after a change)
#   sh scripts/sheepy-shadow.sh open      a fresh copy of the records, then open it
#   sh scripts/sheepy-shadow.sh status    what it has
#   sh scripts/sheepy-shadow.sh teardown  quit it and remove ~/.sheepy-shadow
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
S=$HOME/.sheepy-shadow
APP="$S/Sheepy Shadow.app"
ID=dev.sheepy.chat.shadow
NODE=${SHEEPY_TEST_NODE:-/opt/homebrew/opt/node@22/bin}

say() { printf '%s\n' "$*"; }
fail() { say "sheepy-shadow: $*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] || fail "Sheepy Shadow is a macOS app"

quit_app() {
  osascript -e "tell application id \"$ID\" to quit" >/dev/null 2>&1 || true
  sleep 1
}

build() {
  cd "$root"
  SHEEPY_SHADOW_BUILD=1 PATH="$NODE:$PATH" npx tauri build --config src-tauri/tauri.shadow.conf.json --bundles app
  built="src-tauri/target/release/bundle/macos/Sheepy Shadow.app"
  [ -d "$built" ] || fail "no $built"
  quit_app
  mkdir -p "$S"
  rm -rf "$APP"
  cp -R "$built" "$APP"
  say "built $APP"
}

# A fresh copy of the person's Sheepy's records, each whole (SQLite's own
# backup, of the file opened read only), and no record made from older ones.
snapshot() {
  mkdir -p "$S"
  rm -rf "$S/backups"
  for f in sessions.db sheepy.db sheepy-dev.db; do
    rm -f "$S/$f" "$S/$f-wal" "$S/$f-shm" "$S/$f-journal"
  done
  for f in sheepy.db sheepy-dev.db; do
    [ -f "$HOME/.sheepy/$f" ] || continue
    sqlite3 -readonly "$HOME/.sheepy/$f" ".backup '$S/$f'"
    say "copied $f: $(sqlite3 "$S/$f" 'SELECT count(*) FROM sessions') sessions"
  done
}

case "${1:-}" in
  build) build ;;
  open)
    [ -d "$APP" ] || fail "no $APP: run build"
    quit_app
    snapshot
    open "$APP"
    say "opened Sheepy Shadow: read only, beside your Sheepy"
    ;;
  status)
    say "app: $([ -d "$APP" ] && echo "$APP" || echo none)"
    ls -l "$S" 2>/dev/null | sed 's/^/  /' || true
    ;;
  teardown)
    quit_app
    rm -rf "$S"
    say "removed ~/.sheepy-shadow; your Sheepy and its records weren't touched"
    ;;
  *) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
