# A pinned herdr-core release, for the scripts that run a real one
# (real-machine.sh, real-update.sh, soak.sh), which source this file.
# `release_into VERSION DIR` downloads this computer's build of herdr-core
# VERSION, checks it against the sha256 kept below and unpacks it into DIR
# (its binary, herdr-core, at the top). Only a version whose hashes are
# here runs, so neither a new release nor a file changed on the server can
# change what these scripts run. To use another release, add its four
# hashes from its manifest
# (https://releases.herdr.dev/core/<version>/manifest.json).
#
# One exception, for a release's checks (scripts/herdr-core-gate.sh): a
# Sheepy release carries herdr-core's latest release when it's newer than
# any pinned here (scripts/herdr-core-pick.mjs), and the checks run against
# exactly that one. Its sha256 then comes from its manifest, a file in
# HERDR_CORE_MANIFESTS (<version>.json), the same manifest herdr-core's own
# update checks its download against.

# The build for this computer, named as herdr-core's releases name them.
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

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# The pinned sha256 of herdr-core $1's tarball for this computer.
pinned() {
  case "$1/$target" in
    0.1.22/linux-x86_64) echo 3054ec3992ce80c5715d721caa9dcefa6056721d15dc113f4750afce763ba5df ;;
    0.1.22/linux-aarch64) echo 98757985245d45f8d73dd85e68b139b7f167c28488bb89edd9834c3f5a5cf4cf ;;
    0.1.22/macos-aarch64) echo 90798daadefa8d126b90ef0bcdbe9c7dda9c6cfbf011a247065ab5da348f350e ;;
    0.1.22/macos-x86_64) echo 35144041969e870ddb4edcd2fd08fd26dfe5cee7d18e6b48adb276f90a48aa19 ;;
    0.1.23/linux-x86_64) echo c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d ;;
    0.1.23/linux-aarch64) echo 7ea2d4a3ed1d5b8b93331f72666aabf6e219dc73c1791a84ab4ff4a6ef93483d ;;
    0.1.23/macos-aarch64) echo 42627cb9328d181b80aaa82f64e4f404fd7df12f9f8c723269d7208d5ea76d09 ;;
    0.1.23/macos-x86_64) echo e0fb56a1ed6209bfff082ad78344e2b5847fbe3122db55df355d5bbb4c2a8e33 ;;
    *) manifest_sha256 "$1" ;;
  esac
}

# herdr-core $1's sha256 for this computer from its manifest in
# HERDR_CORE_MANIFESTS, when there is one: the manifest's own version must
# be $1, and its sha256 a sha256.
manifest_sha256() {
  [ -n "${HERDR_CORE_MANIFESTS:-}" ] && [ -f "$HERDR_CORE_MANIFESTS/$1.json" ] || return 1
  python3 -I -c '
import json, re, sys
m = json.load(open(sys.argv[1]))
want = m["targets"][sys.argv[3]]["sha256"] if m.get("version") == sys.argv[2] else ""
sys.exit(0 if re.fullmatch("[0-9a-f]{64}", want) and print(want) is None else 1)
' "$HERDR_CORE_MANIFESTS/$1.json" "$1" "$target" 2>/dev/null
}

# Whether herdr-core $1 has a pinned sha256 for this computer: said, and
# the script ends, if not. Before anything is made.
pinned_or_exit() {
  pinned "$1" >/dev/null || {
    echo "no pinned sha256 for herdr-core $1 on $target: add it from that release's manifest" >&2
    exit 1
  }
}

release_into() {
  pinned_or_exit "$1"
  want=$(pinned "$1")
  tarball="herdr-core-$target.tar.gz"
  curl -fsSL --retry 3 "https://releases.herdr.dev/core/$1/$tarball" -o "$2/$tarball"
  got=$(sha256 "$2/$tarball")
  [ "$got" = "$want" ] || { echo "$tarball of herdr-core $1: sha256 $got, not the pinned $want" >&2; exit 1; }
  tar -xzf "$2/$tarball" -C "$2"
  echo "herdr-core $1: $tarball has the pinned sha256 $want"
}
