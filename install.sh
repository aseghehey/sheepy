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

[ "$(uname -s)" = Darwin ] || fail "Sheepy is a Mac app."
[ "$(uname -m)" = arm64 ] || fail "this build is for Apple silicon Macs (this one is $(uname -m))."
command -v curl >/dev/null 2>&1 || fail "curl is needed."

# SHEEPY_RELEASE / SHEEPY_APPS / SHEEPY_NO_OPEN: another release, folder, or
# no opening (for testing this script).
base=${SHEEPY_RELEASE:-https://github.com/aseghehey/sheepy/releases/latest/download}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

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
# Swapped in whole, so a failed copy leaves an older Sheepy as it was.
rm -rf "$dir/Sheepy.app.new"
cp -R "$tmp/app/Sheepy.app" "$dir/Sheepy.app.new" || fail "couldn't copy it to $dir."
rm -rf "$dir/Sheepy.app"
mv "$dir/Sheepy.app.new" "$dir/Sheepy.app"
# Downloaded with curl, it isn't quarantined; this covers a browser download too.
xattr -dr com.apple.quarantine "$dir/Sheepy.app" 2>/dev/null || true

say "Sheepy is in $dir. Opening it…"
[ -n "${SHEEPY_NO_OPEN:-}" ] || open "$dir/Sheepy.app"
