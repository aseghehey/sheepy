#!/bin/sh
# What a Sheepy release would carry of herdr-core, and the releases its
# update is checked from (scripts/herdr-core-pick.mjs), from what's known
# for sure: herdr-core's latest published release
# (releases.herdr.dev/core/latest.json) and what Sheepy release $1 (its
# tag; none: there's no release yet) carried. That one's herdr-core.json
# is the file the release published, or, for a release from before they
# were published, the src-tauri/herdr-core.json it was built with (its
# tag's). Either one that can't be had stops it: nothing is guessed.
# Prints the pick's lines (herdr_core=, herdr_core_from=,
# herdr_core_changed=) for $GITHUB_OUTPUT; why on stderr. Run by the
# release workflow and the scheduled check (herdr-core-latest.yml), with
# GH_TOKEN and GITHUB_REPOSITORY set, in a checkout with its tags.
#
#   sh scripts/herdr-core-inputs.sh [<previous release's tag>]
set -eu
previous=${1:-}
rm -f herdr-latest.json herdr-previous.json
curl -fsSL --retry 3 https://releases.herdr.dev/core/latest.json -o herdr-latest.json || {
  echo "::error title=herdr-core's latest release unknown::releases.herdr.dev/core/latest.json can't be had" >&2
  exit 1
}
if [ -z "$previous" ]; then
  exec node scripts/herdr-core-pick.mjs src-tauri/herdr-core.json herdr-latest.json
fi
# A tag like v0.2.8 only: it goes into what's said below.
if [ "$(printf '%s\n' "$previous" | grep -Ecx 'v[0-9]+\.[0-9]+\.[0-9]+')" != 1 ] || [ "$(printf '%s\n' "$previous" | wc -l)" -ne 1 ]; then
  echo "::error title=No previous release::not a release tag" >&2
  exit 1
fi
assets=$(gh release view "$previous" --repo "$GITHUB_REPOSITORY" --json assets -q '.assets[].name') || {
  echo "::error title=What $previous carried is unknown::its release can't be read" >&2
  exit 1
}
if printf '%s\n' "$assets" | grep -qx 'herdr-core.json'; then
  gh release download "$previous" --repo "$GITHUB_REPOSITORY" -p herdr-core.json -O herdr-previous.json || {
    echo "::error title=What $previous carried is unknown::its herdr-core.json can't be downloaded" >&2
    exit 1
  }
else
  git show "refs/tags/$previous:src-tauri/herdr-core.json" > herdr-previous.json || {
    echo "::error title=What $previous carried is unknown::it published no herdr-core.json, and its tag has no src-tauri/herdr-core.json" >&2
    exit 1
  }
fi
exec node scripts/herdr-core-pick.mjs src-tauri/herdr-core.json herdr-latest.json herdr-previous.json
