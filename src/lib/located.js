// Whether the files an agent's message links to are there, so a path that
// isn't is drawn as text rather than a link that can't open. The links a
// conversation draws at once are looked up together (one call to the
// machine), and what's learned is kept a while. Plain functions, tested in
// test/located.test.js.

/** How long to gather links before looking them up together. */
export const GATHER_MS = 40;
/** How long a file found is taken as there. */
export const FOUND_MS = 5 * 60_000;
/** How long one not found is taken as missing (an agent may write it soon). */
export const MISSING_MS = 15_000;
/** How long a lookup that failed (the machine not answering) is left before trying again. */
export const FAILED_MS = 10_000;

/**
 * What a lookup said of a path: { at } (the one file it is), { choices }
 * (several, for a relative path found in more than one folder),
 * { missing: true }, or { unknown: true } when the machine couldn't be asked.
 */
export function placeOf(files) {
  if (!Array.isArray(files) || !files.length) return { missing: true };
  return files.length === 1 ? { at: files[0] } : { choices: [...files] };
}

/**
 * A locator: `locate(machine, base, places, path)` promises where `path`
 * is (placeOf's answers), `known(...)` says it now when it's known.
 * `lookUp(machine, base, places, paths)` promises { [path]: files } for the
 * paths found. Lookups from the same machine, folder and places within
 * GATHER_MS go together: first with no places (each where it's said to
 * be, quick), then the relative ones not found there with the places.
 */
export function locator(lookUp, { now = () => Date.now(), later = (f, ms) => setTimeout(f, ms) } = {}) {
  const kept = new Map();
  const waiting = new Map();
  const groupOf = (machine, base, places) => `${machine ?? ""}\u0000${base ?? ""}\u0000${(places ?? []).join("\n")}`;
  const known = (machine, base, places, path) => {
    const k = kept.get(`${groupOf(machine, base, places)}\u0001${path}`);
    if (!k) return null;
    if (k.until <= now()) return null;
    return k.place;
  };
  const keep = (group, path, place) => {
    const ms = place.unknown ? FAILED_MS : place.missing ? MISSING_MS : FOUND_MS;
    kept.set(`${group}\u0001${path}`, { place, until: now() + ms });
    if (kept.size > 4000) kept.delete(kept.keys().next().value);
  };
  const locate = (machine, base, places, path) => {
    const had = known(machine, base, places, path);
    if (had) return Promise.resolve(had);
    const group = groupOf(machine, base, places);
    let batch = waiting.get(group);
    if (!batch) {
      batch = { paths: new Map() };
      waiting.set(group, batch);
      later(async () => {
        waiting.delete(group);
        const paths = [...batch.paths.keys()];
        const answer = (p, place) => {
          keep(group, p, place);
          for (const done of batch.paths.get(p)) done(place);
        };
        const ask = async (where, these) => {
          try {
            const found = await lookUp(machine ?? null, base ?? "", where, these);
            return found && typeof found === "object" ? found : null;
          } catch { return null; }
        };
        // First where they're said to be (quick), then, for relative ones
        // not there, the folders the agent worked in (a longer look).
        const here = await ask([], paths);
        const rest = [];
        for (const p of paths) {
          if (!here) answer(p, { unknown: true });
          else if (here[p]?.length || /^[/~]/.test(p) || !places?.length) answer(p, placeOf(here[p]));
          else rest.push(p);
        }
        if (!rest.length) return;
        const there = await ask(places, rest);
        for (const p of rest) answer(p, there ? placeOf(there[p]) : { unknown: true });
      }, GATHER_MS);
    }
    return new Promise((done) => {
      const list = batch.paths.get(path) ?? [];
      list.push(done);
      batch.paths.set(path, list);
    });
  };
  /** Forgets what's known (a file the person deleted, a machine reconnected). */
  const forget = () => kept.clear();
  return { locate, known, forget };
}
