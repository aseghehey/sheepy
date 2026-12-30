#!/bin/sh
# The stable Sheepy: built from a committed revision (default: HEAD) in a
# clean checkout, so work in progress in this repo can't reach it, and
# installed as /Applications/Sheepy.app. The development build (npm run
# app:dev) is "Sheepy Dev", a separate app with its own settings.
#
#   npm run app:stable            # HEAD
#   npm run app:stable -- v0.2.0  # a tag, branch or commit
#
# It builds with Cargo's `local` profile (src-tauri/Cargo.toml says why):
# a rebuild takes seconds rather than minutes. SHEEPY_PROFILE=release builds
# it the way published releases are, fully optimised and slower.
# SHEEPY_APP installs it somewhere other than /Applications/Sheepy.app.
set -eu
ref=${1:-HEAD}
repo=$(cd "$(dirname "$0")/.." && pwd)
rev=$(git -C "$repo" rev-parse --short "$ref")
if [ "$ref" = HEAD ] && [ -n "$(git -C "$repo" status --porcelain)" ]; then
  echo "Note: uncommitted changes are left out; building $rev as committed."
fi

profile=${SHEEPY_PROFILE:-local}
case $profile in local|release) ;; *) echo "SHEEPY_PROFILE is local or release, not $profile" >&2; exit 1 ;; esac

# Its own build folder, so it doesn't rebuild the development one's, and
# its own checkout in one place: Cargo keys what it can reuse by the source's
# path, so a new folder each time would build everything again.
target="$repo/src-tauri/target/stable"
work="$target/checkout"
# Only a checkout of its own: in a `checkout` folder with no .git of its
# own (a delete left half done), git would find this repo above it, and
# checking out there would throw away uncommitted work.
own_checkout() { [ -d "$work" ] && [ "$(git -C "$work" rev-parse --show-toplevel 2>/dev/null)" = "$(cd "$work" && pwd -P)" ]; }
if own_checkout; then
  git -C "$work" checkout --detach -q -f "$rev"
  git -C "$work" clean -fdxq -e node_modules
else
  rm -rf "$work"
  mkdir -p "$target"
  git -C "$repo" worktree prune
  git -C "$repo" worktree add --detach -q "$work" "$rev"
fi
cd "$work"

# The same dependencies as this repo's when its lockfile matches; else a clean install.
if [ -d node_modules ] && cmp -s node_modules/.package-lock.json.sheepy package-lock.json; then
  :
elif [ -d "$repo/node_modules" ] && cmp -s "$repo/package-lock.json" package-lock.json; then
  rm -rf node_modules
  cp -R "$repo/node_modules" node_modules
else
  npm ci --no-audit --no-fund
fi

cp package-lock.json node_modules/.package-lock.json.sheepy

CARGO_TARGET_DIR="$target" npx tauri build --bundles app -- --profile "$profile"
built="$target/$profile/bundle/macos/Sheepy.app"
[ -d "$built" ] || { echo "no app was built at $built" >&2; exit 1; }

# Swapped in whole, so a failed copy leaves the old one.
dest=${SHEEPY_APP:-/Applications/Sheepy.app}
rm -rf "$dest.new"
cp -R "$built" "$dest.new"
rm -rf "$dest"
mv "$dest.new" "$dest"
echo "Installed Sheepy ($rev) at $dest. Quit and reopen it if it's running."
