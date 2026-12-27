// The herdr-core release a Sheepy release carries, and the releases its
// update is checked from. It carries herdr-core's latest published release
// (releases.herdr.dev/core/latest.json, never its main branch) when that
// speaks the protocol generation Sheepy does and is newer than the one in
// src-tauri/herdr-core.json; else that one; never one older than the
// previous Sheepy release carried. Its update is checked from what the
// previous Sheepy release carried (its herdr-core.json file: what people
// run now), from the pinned file's newest release older than it (the
// pinned release or its `previous`), and from the oldest supported one
// (`oldest`), each once. Whether it differs from what the previous release
// carried: a newer herdr-core is reason enough to release.
//
//   node scripts/herdr-core-pick.mjs src-tauri/herdr-core.json latest.json [previous.json]
//
// prints `herdr_core=<version>`, `herdr_core_from=<versions, spaces
// between>` and `herdr_core_changed=<true|false>` for $GITHUB_OUTPUT, and
// why on stderr (and a warning annotation for a latest release of another
// generation). A latest file that's missing or unreadable, or a previous
// file named that is, is a failure: nothing is guessed. Without a previous
// file, there's no previous release. The pick never carries an older
// release than the previous one did, and always checks the update from
// it. The release workflow runs it, and the scheduled
// check of herdr-core's latest release (herdr-core-latest.yml); tested in
// test/herdr-core-pick.test.js.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const RELEASE = /^\d+\.\d+\.\d+$/;
const nums = (v) => v.split(".").map(Number);

/** Whether release `a` is newer than `b` (both like 0.1.23). */
export function newer(a, b) {
  const [x, y] = [nums(a), nums(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/**
 * The release to carry and the ones to check its update from: `{ version,
 * from, changed, why }`, from the pinned `{ version, generation, previous,
 * oldest }`, herdr-core's latest manifest (`{ version, generation }`, or
 * null) and the previous release's file (`{ version }`, or null).
 */
export function pick(pinned, latest, previous) {
  if (!RELEASE.test(pinned?.version ?? "") || !Number.isInteger(pinned?.generation)) {
    throw new Error(`src-tauri/herdr-core.json needs a release and its generation: ${JSON.stringify(pinned)}`);
  }
  for (const k of ["previous", "oldest"]) {
    if (!RELEASE.test(pinned[k] ?? "") || !newer(pinned.version, pinned[k])) {
      throw new Error(`src-tauri/herdr-core.json needs \`${k}\`, a release older than ${pinned.version}: ${JSON.stringify(pinned)}`);
    }
  }
  if (newer(pinned.oldest, pinned.previous)) throw new Error(`src-tauri/herdr-core.json: \`oldest\` ${pinned.oldest} is newer than \`previous\` ${pinned.previous}`);
  // What herdr-core published last, and what the last Sheepy release
  // carried, must be known: a guess could carry an older herdr-core than
  // people already run, or check an update nobody makes.
  if (!RELEASE.test(latest?.version ?? "") || !Number.isInteger(latest?.generation)) {
    throw new Error(`herdr-core's latest release isn't known (latest.json: a release and its generation, a number): ${JSON.stringify(latest)}`);
  }
  if (previous !== null && !RELEASE.test(previous?.version ?? "")) {
    throw new Error(`what the previous Sheepy release carried isn't known (its herdr-core.json: a release): ${JSON.stringify(previous)}`);
  }
  let version = pinned.version;
  let why;
  if (latest.generation !== pinned.generation) {
    why = `herdr-core ${latest.version} speaks protocol generation ${latest.generation}, Sheepy ${pinned.generation}: ${version}, as pinned, until Sheepy is changed for it`;
  } else if (newer(latest.version, pinned.version)) {
    version = latest.version;
    why = `herdr-core's latest release: ${version}`;
  } else why = `herdr-core ${version}, as pinned (its latest is ${latest.version})`;
  const before = previous?.version ?? null;
  // Never back: people on the previous release run its herdr-core, and
  // herdr-core never goes back to an older one.
  if (before && newer(before, version)) {
    version = before;
    why = `${before}, what the previous release carried: never back to an older one (${why})`;
  }
  // From what people run now (the previous release's), and from the
  // pinned file's newest older release and its oldest supported one.
  const pinnedBefore = [pinned.version, pinned.previous].filter((v) => newer(version, v)).reduce((a, b) => (newer(b, a) ? b : a));
  const from = [before, pinnedBefore, pinned.oldest]
    .filter((v, i, all) => v && newer(version, v) && all.indexOf(v) === i)
    .sort((a, b) => (newer(a, b) ? -1 : 1));
  return {
    version, from, changed: before !== version, generation: latest.generation !== pinned.generation ? latest.generation : null,
    why: `${why}; its update checked from ${from.join(" and ")}; the previous release carried ${before ?? "nothing: there's none"}`,
  };
}

/** `text` as a GitHub workflow command's message: its `%`, CR and LF escaped, so it can't end the command or start another. */
export function annotation(text) {
  return String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function read(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [pinned, latest, previous] = process.argv.slice(2);
  const p = read(pinned);
  if (!p) { console.error(`can't read ${pinned}`); process.exit(1); }
  try {
    // No third file: there's no previous release. One named must be read.
    const r = pick(p, read(latest) ?? null, previous === undefined ? null : (read(previous) ?? {}));
    console.error(r.why);
    if (r.generation !== null) console.error(`::warning title=herdr-core of another generation::${annotation(r.why)}`);
    console.log(`herdr_core=${r.version}`);
    console.log(`herdr_core_from=${r.from.join(" ")}`);
    console.log(`herdr_core_changed=${r.changed}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
