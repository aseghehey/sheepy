#!/bin/sh
# Sheepy Test: a copy of Sheepy beside the installed one, to try the
# session reconciler (src-tauri/src/sessions/act.rs) by hand without
# touching real sessions. It has
#
#   - its own folder, ~/.sheepy-test (SHEEPY_DIR), here and on the machine;
#   - its own herdr-core, ~/.sheepy-test/bin/herdr-core (herdr-core's own
#     installer, a release older than Sheepy wants so updating can be
#     tried), here and on the machine;
#   - its own core (HC_SESSION=sheepy-test), which lists only its own
#     terminals; Sheepy's look for other copies of a conversation still
#     looks at every process on the machine;
#   - the reconciler acting (SHEEPY_RECONCILE=1), herdr-core updated only
#     when asked (`update-herdr`).
#
# The installed Sheepy, ~/.sheepy, the default herdr-core core and its
# binary are never used: Sheepy Test is built with these settings in it
# (SHEEPY_TEST_BUILD=1, lib.rs `test_build_settings`), however it's opened.
#
#   sh scripts/sheepy-test.sh setup      install, start, seed, build
#   sh scripts/sheepy-test.sh open       open Sheepy Test (its core first)
#   sh scripts/sheepy-test.sh status     its cores, machine, binaries, record
#   sh scripts/sheepy-test.sh check      the record's check (sheepy-sessions)
#   sh scripts/sheepy-test.sh sessions   the record's sessions and actions
#   sh scripts/sheepy-test.sh close ADDRESS  close a session as Sheepy does (ended, archived, removed)
#   sh scripts/sheepy-test.sh update-herdr  ask Sheepy Test to update herdr-core
#   sh scripts/sheepy-test.sh hc ARGS...  the test core's hc (hc ls, hc run …)
#   sh scripts/sheepy-test.sh teardown   quit it, stop its cores, remove it
#
# The machine is $SHEEPY_TEST_MACHINE (ssh's name for it), which must be
# set: SHEEPY_TEST_MACHINE= for none, this computer alone.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
T=$HOME/.sheepy-test
SESSION=sheepy-test
VERSION=${SHEEPY_TEST_HC_VERSION:-0.1.22}
HC=$T/bin/herdr-core
APP="$T/Sheepy Test.app"
INSTALLER=https://releases.herdr.dev/core/install.sh
NODE=${SHEEPY_TEST_NODE:-/opt/homebrew/opt/node@22/bin}

say() { printf '%s\n' "$*"; }
fail() { say "sheepy-test: $*" >&2; exit 1; }
# The machine, named on purpose: there's no default, so it never reaches a
# machine no one asked for.
if [ $# -gt 0 ] && [ -z "${SHEEPY_TEST_MACHINE+set}" ]; then
  fail "SHEEPY_TEST_MACHINE isn't set: set it to the machine to try it on (ssh's name for it), e.g. SHEEPY_TEST_MACHINE=devhost, or to nothing for this computer alone (SHEEPY_TEST_MACHINE=)"
fi
MACHINE=${SHEEPY_TEST_MACHINE-}
# None of the HC_ variables of the terminal this runs in (its core's
# socket, scope and terminal): the test core, never another.
clean() {
  set -- $(env | sed -n 's/^\(HC_[A-Za-z0-9_]*\)=.*/-u \1/p')
  printf '%s ' "$@"
}
hc() { env $(clean) HC_SESSION=$SESSION "$HC" "$@"; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
on_machine() { ssh -o BatchMode=yes "$MACHINE" "$@"; }
sessions() {
  env $(clean) HC_SESSION=$SESSION SHEEPY_HC="$HC" SHEEPY_DIR=.sheepy-test \
    "$T/bin/sheepy-sessions" --db "$T/sessions.db" --old "$T" "$@"
}

# What runs on the machine for the test core's line to it: herdr-core
# there is the test setup's, in ~/.sheepy-test/bin, found first on the
# PATH. herdr-core's lines name ~/.local/bin (where its installer puts it;
# `machine update` copies a new release there): each is turned to
# ~/.sheepy-test/bin, and one that still names .local/bin is refused, so
# the machine's own herdr-core is never run, replaced or restarted.
VIA='#!/bin/sh
# Sheepy Test: the test core'"'"'s line to this machine (scripts/sheepy-test.sh).
PATH=$HOME/.sheepy-test/bin:$PATH
export PATH
refuse() { echo "sheepy-test-via: refused, it names .local/bin" >&2; exit 126; }
if [ "${1:-}" = sh ] && [ "${2:-}" = -c ] && [ $# -eq 3 ]; then
  line=$(printf "%s" "$3" | sed "s|\$HOME/\.local/bin|\$HOME/.sheepy-test/bin|g")
  case $line in *.local/bin*) refuse ;; esac
  exec sh -c "$line"
fi
for a in "$@"; do case $a in *.local/bin*) refuse ;; esac; done
exec "$@"'

install_here() {
  if [ -x "$HC" ]; then say "herdr-core here: $("$HC" --version)"; return; fi
  mkdir -p "$T/bin" "$T/home"
  curl -fsSL "$INSTALLER" -o "$T/install.sh"
  # Its HOME is ~/.sheepy-test/home and it installs into ~/.sheepy-test/bin,
  # outside that HOME: a bare binary, which `hc update` replaces where it
  # is (a bundled one updates only in the HOME it was installed for).
  env HOME="$T/home" HC_INSTALL_DIR="$T/bin" HC_VERSION="$VERSION" sh "$T/install.sh"
  [ -x "$HC" ] || fail "herdr-core didn't install into $T/bin"
}

start_here() {
  if hc server status --json >/dev/null 2>&1; then return; fi
  hc server start >/dev/null
  say "the test core runs here (HC_SESSION=$SESSION)"
}

install_machine() {
  [ -n "$MACHINE" ] || return 0
  on_machine "mkdir -p ~/.sheepy-test/bin"
  printf '%s\n' "$VIA" | on_machine "cat > ~/.sheepy-test/bin/sheepy-test-via && chmod 755 ~/.sheepy-test/bin/sheepy-test-via"
  if ! on_machine "test -x ~/.sheepy-test/bin/herdr-core"; then
    on_machine "curl -fsSL $INSTALLER -o ~/.sheepy-test/install.sh && HC_INSTALL_DIR=\$HOME/.sheepy-test/bin HC_VERSION=$VERSION sh ~/.sheepy-test/install.sh"
  fi
  say "herdr-core on $MACHINE: $(on_machine '~/.sheepy-test/bin/herdr-core --version')"
  if ! hc machine ls --json | grep -q "\"name\":\"$MACHINE\""; then
    hc machine add --json --name "$MACHINE" --session "$SESSION" \
      --via "ssh -o BatchMode=yes $MACHINE sh .sheepy-test/bin/sheepy-test-via" >/dev/null
  fi
  hc machine ls --json
}

# Copies of the installed Sheepy's records (only read, never opened by
# SQLite there), every session in them closed: reopenable from Archived,
# never started on their own. Then the record, made from the copies.
seed() {
  if [ -f "$T/sessions.db" ]; then say "the record is there already: $T/sessions.db"; return; fi
  for f in sheepy.db sheepy-dev.db; do
    [ -f "$HOME/.sheepy/$f" ] || continue
    for x in "" -wal -shm; do
      [ -f "$HOME/.sheepy/$f$x" ] && cp "$HOME/.sheepy/$f$x" "$T/$f$x"
    done
    sqlite3 "$T/$f" "PRAGMA wal_checkpoint(TRUNCATE);
      UPDATE sessions SET state = 'closed', why = 'copied for Sheepy Test: closed',
        changed = CAST(strftime('%s','now') AS INTEGER) * 1000
      WHERE state IN ('open', 'closing', 'lost');" >/dev/null
    say "copied $f: $(sqlite3 "$T/$f" "SELECT count(*) FROM sessions") sessions, all closed or ended"
  done
  sessions migrate
}

build() {
  cd "$root"
  [ -d node_modules ] || PATH="$NODE:$PATH" npm ci --registry=https://registry.npmjs.org/
  # The release build, never the development server (its port is other
  # worktrees', and its reloads move sessions).
  (cd src-tauri && SHEEPY_TEST_BUILD=1 cargo build --release --locked --bin sheepy-sessions)
  cp src-tauri/target/release/sheepy-sessions "$T/bin/sheepy-sessions"
  SHEEPY_TEST_BUILD=1 PATH="$NODE:$PATH" npx tauri build --config src-tauri/tauri.test.conf.json --bundles app
  built="src-tauri/target/release/bundle/macos/Sheepy Test.app"
  [ -d "$built" ] || fail "no $built"
  quit_app
  rm -rf "$APP"
  cp -R "$built" "$APP"
  say "built $APP"
}

quit_app() {
  osascript -e 'tell application id "dev.sheepy.chat.test" to quit' >/dev/null 2>&1 || true
  sleep 1
}

open_app() {
  [ -d "$APP" ] || fail "no $APP: run setup"
  start_here
  open "$APP"
}

status() {
  say "here: $(hc --version) at $HC (sha256 $(sha "$HC"))"
  hc server status --json
  echo
  hc machine ls --json
  echo
  if [ -n "$MACHINE" ]; then
    say "$MACHINE: $(on_machine 'b=~/.sheepy-test/bin/herdr-core; $b --version; sha256sum $b | cut -c1-64')"
  fi
  [ -f "$T/sessions.db" ] && sqlite3 "$T/sessions.db" \
    "SELECT 'reconciler: ' || app || ', pid ' || pid || ', last pass ' || ((strftime('%s','now') * 1000 - beat) / 1000) || ' s ago' FROM reconciler;
     SELECT 'actions: ' || count(*) FROM actions;"
}

teardown() {
  quit_app
  if [ -x "$HC" ]; then hc server stop >/dev/null 2>&1 || true; fi
  if [ -n "$MACHINE" ]; then
    on_machine 'b=$HOME/.sheepy-test/bin/herdr-core; if [ -x "$b" ]; then HC_SESSION=sheepy-test "$b" server stop >/dev/null 2>&1 || true; fi; rm -rf "$HOME/.sheepy-test" "$HOME/.local/state/herdr-core/sheepy-test"' || true
  fi
  rm -rf "$T" "$HOME/.local/state/herdr-core/$SESSION"
  say "removed Sheepy Test (its folder, its cores and their state); the installed Sheepy wasn't touched"
}

case "${1:-}" in
  setup)
    mkdir -p "$T/bin"
    install_here
    start_here
    install_machine
    build
    seed
    say "ready: sh scripts/sheepy-test.sh open"
    ;;
  here) mkdir -p "$T/bin"; install_here; start_here ;;
  machine) install_machine ;;
  seed) seed ;;
  build) build ;;
  open) open_app ;;
  status) status ;;
  check) sessions check ;;
  sessions) sessions show ;;
  events) shift; sessions events "$@" ;;
  close) shift; sessions close "$@" ;;
  hc) shift; hc "$@" ;;
  update-herdr) touch "$T/update-herdr-core"; say "asked: Sheepy Test updates herdr-core at its next pass" ;;
  teardown) teardown ;;
  *) sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
