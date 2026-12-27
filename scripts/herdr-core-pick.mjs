// The herdr-core release a Sheepy release carries, and the releases its
// update is checked from. It carries herdr-core's latest published release
// (releases.herdr.dev/core/latest.json, never its main branch) when that
// speaks the protocol generation Sheepy does and is newer than the one in
// src-tauri/herdr-core.json; else that one. Its update is checked from the
// previous supported release (the newest older one of: what the previous
// Sheepy release carried, its herdr-core.json file; the pinned release; the
// pinned file's `previous`) and from the oldest supported one (the pinned
// file's `oldest`), when that differs. Whether it differs from what the
// previous release carried: a newer herdr-core is reason enough to release.
//
//   node scripts/herdr-core-pick.mjs src-tauri/herdr-core.json latest.json [previous.json]
//
// prints `herdr_core=<version>`, `herdr_core_from=<versions, spaces
// between>` and `herdr_core_changed=<true|false>` for $GITHUB_OUTPUT, and
// why on stderr. A latest or previous file that's missing or unreadable
// counts as nothing known. The release workflow runs it, and the scheduled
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
  let version = pinned.version;
  let why;
  if (!RELEASE.test(latest?.version ?? "")) why = `herdr-core's latest release unknown: ${version}, as pinned`;
  else if (latest.generation !== pinned.generation) {
    why = `herdr-core ${latest.version} speaks protocol generation ${latest.generation}, Sheepy ${pinned.generation}: ${version}, as pinned, until Sheepy is changed for it`;
  } else if (newer(latest.version, pinned.version)) {
    version = latest.version;
    why = `herdr-core's latest release: ${version}`;
  } else why = `herdr-core ${version}, as pinned (its latest is ${latest.version})`;
  const before = RELEASE.test(previous?.version ?? "") ? previous.version : null;
  const older = [before, pinned.version, pinned.previous].filter((v) => v && newer(version, v));
  const last = older.reduce((a, b) => (newer(b, a) ? b : a));
  const from = last === pinned.oldest ? [last] : [last, pinned.oldest];
  return {
    version, from, changed: before !== version,
    why: `${why}; its update checked from ${from.join(" and ")}; the previous release carried ${before ?? "none known"}`,
  };
}

function read(file) {
  try { return file ? JSON.parse(readFileSync(file, "utf8")) : null; } catch { return null; }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [pinned, latest, previous] = process.argv.slice(2);
  const p = read(pinned);
  if (!p) { console.error(`can't read ${pinned}`); process.exit(1); }
  try {
    const r = pick(p, read(latest), read(previous));
    console.error(r.why);
    console.log(`herdr_core=${r.version}`);
    console.log(`herdr_core_from=${r.from.join(" ")}`);
    console.log(`herdr_core_changed=${r.changed}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
