#!/bin/sh
# Installs Sheepy on an Apple silicon Mac:
#
#   curl -fsSL https://raw.githubusercontent.com/aseghehey/sheepy/main/install.sh | sh
#
# Downloads the latest release, checks it against its published checksum,
# puts Sheepy.app in /Applications (or ~/Applications when /Applications
# isn't writable) and opens it. Sheepy then installs what it needs itself
# (herdr-core, encontra), with no password: everything goes in your home
# folder. Read this script first if you like; it's short.
set -eu

say() { printf '%s\n' "$*"; }
fail() { say "Sheepy wasn't installed: $*" >&2; exit 1; }

# Puts the Sheepy.app at $1 into the folder $2, in place of the one there.
# It's copied in beside the old one first, so a failed copy changes
# nothing. Then, one install at a time (the lock folder), the old one is
# moved aside, the new one moved in, and the old one removed. An install
# ended between those two moves puts the old one back as it exits; one
# killed there leaves it aside, and the next install puts it back first.
# So no install, cut short or two at once, leaves no Sheepy.app.
swap_in() {
  apps=$2
  lock="$apps/.Sheepy.app.swapping"
  old="$apps/.Sheepy.app.old"
  new="$apps/.Sheepy.app.new.$$"
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM
  rm -rf "$new"
  mkdir "$new" || fail "couldn't copy it to $apps."
  cp -R "$1" "$new/Sheepy.app" || fail "couldn't copy it to $apps."
  take_lock
  put_back
  rm -rf "$old"
  [ ! -e "$apps/Sheepy.app" ] || mv "$apps/Sheepy.app" "$old"
  mv "$new/Sheepy.app" "$apps/Sheepy.app"
  rm -rf "$new" "$old"
  rm -f "$lock"
}

# Takes the lock: a link to this install's pid, made in one step. Waits
# while another install holds it; one held by an install that's gone is
# taken over. Then removes the copies installs that are gone left.
take_lock() {
  waited=0
  until ln -s "$$" "$lock" 2>/dev/null; do
    owner=$(readlink "$lock" 2>/dev/null || true)
    if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
      [ "$(readlink "$lock" 2>/dev/null || true)" != "$owner" ] || rm -f "$lock"
      continue
    fi
    [ "$waited" -lt 600 ] || fail "another install into $apps is still running."
    sleep 0.1
    waited=$((waited + 1))
  done
  for stray in "$apps"/.Sheepy.app.new.*; do
    [ -e "$stray" ] && [ "$stray" != "$new" ] || continue
    kill -0 "${stray##*.}" 2>/dev/null || rm -rf "$stray"
  done
}

# The old app back in place, if an install moved it aside and nothing
# replaced it.
put_back() {
  [ -e "$apps/Sheepy.app" ] || [ ! -e "$old" ] || mv "$old" "$apps/Sheepy.app"
}

# On the way out, however it ends: this install's download and copy gone,
# and, if it holds the lock, the old app back if it moved it aside and
# stopped there.
cleanup() {
  [ -z "${tmp:-}" ] || rm -rf "$tmp"
  [ -z "${new:-}" ] || rm -rf "$new"
  if [ -n "${lock:-}" ] && [ "$(readlink "$lock" 2>/dev/null || true)" = "$$" ]; then
    put_back
    [ ! -e "$apps/Sheepy.app" ] || rm -rf "$old"
    rm -f "$lock"
  fi
}

# Everything above only defines; the install starts here.
[ "$(uname -s)" = Darwin ] || fail "Sheepy is a Mac app."
[ "$(uname -m)" = arm64 ] || fail "this build is for Apple silicon Macs (this one is $(uname -m))."
command -v curl >/dev/null 2>&1 || fail "curl is needed."

# SHEEPY_RELEASE / SHEEPY_APPS / SHEEPY_NO_OPEN: another release, folder, or
# no opening (for testing this script).
base=${SHEEPY_RELEASE:-https://github.com/aseghehey/sheepy/releases/latest/download}
tmp=$(mktemp -d)
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

say "Downloading Sheepy…"
curl -fsSL "$base/Sheepy-aarch64.zip" -o "$tmp/Sheepy.zip" || fail "couldn't download $base/Sheepy-aarch64.zip"
curl -fsSL "$base/Sheepy-aarch64.zip.sha256" -o "$tmp/Sheepy.sha256" || fail "couldn't download its checksum"
want=$(awk '{print $1}' "$tmp/Sheepy.sha256")
have=$(shasum -a 256 "$tmp/Sheepy.zip" | awk '{print $1}')
[ -n "$want" ] && [ "$want" = "$have" ] || fail "the download is damaged (checksum mismatch); try again."

ditto -x -k "$tmp/Sheepy.zip" "$tmp/app" || fail "couldn't unpack it."
[ -d "$tmp/app/Sheepy.app" ] || fail "the download has no Sheepy.app."

dir=${SHEEPY_APPS:-/Applications}
[ -w "$dir" ] || { dir="$HOME/Applications"; mkdir -p "$dir"; }
swap_in "$tmp/app/Sheepy.app" "$dir"
# Downloaded with curl, it isn't quarantined; this covers a browser download too.
xattr -dr com.apple.quarantine "$dir/Sheepy.app" 2>/dev/null || true

say "Sheepy is in $dir. Opening it…"
[ -n "${SHEEPY_NO_OPEN:-}" ] || open "$dir/Sheepy.app"
