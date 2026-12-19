// Whether the files an agent's message links to are there, so a path that
// isn't is drawn as missing rather than as a link that can't open. A link
// asks up to two questions of its session's machine:
//   - Is the file where the path says? A relative path is resolved from the
//     session's folder first, as a click opens it.
//   - If not, for a relative path: where is it in the folders the agent
//     worked in? That is the search a click's viewer runs (find_written).
// Only an answer the machine says it checked can make a link missing.
// Anything else (not asked yet, not checked, no answer) leaves it a link,
// which opens as it always did. Plain functions, tested in
// test/located.test.js.

import { resolvePath } from "./artifacts.js";
import { searchOrder } from "./workplaces.js";

/** How long to gather questions before asking them together. */
export const GATHER_MS = 40;
/** How long a file found is taken as there before it's checked again. */
export const FOUND_MS = 5 * 60_000;
/**
 * How long a file not found where the path says is taken as missing at
 * first. That check is cheap (a test of one path), and the agent may be
 * about to write the file: a link drawn missing checks again when a new
 * line names it (`changed`) after this, or when clicked.
 */
export const HERE_MISSING_MS = 1000;
/**
 * How long a relative path not found in the agent's folders is taken as
 * missing at first. That search goes through whole folders, so it's asked
 * again less often.
 */
export const MISSING_MS = 15_000;
/**
 * Each time a path is found missing again, it's kept twice as long, up to
 * this: a name the agent keeps mentioning costs a few checks, not one per
 * line.
 */
export const MOST_MISSING_MS = 5 * 60_000;
/**
 * How long before a machine that didn't answer is asked again the first
 * time. Each time it fails again in a row, twice as long, up to
 * MOST_MISSING_MS: a machine whose look runs out of time (files.rs
 * LOCATE_SECS) isn't kept busy.
 */
export const FAILED_MS = 10_000;
/**
 * How long before a search of the agent's folders that failed is tried
 * again. It fails when it takes too long (files.rs LOCATE_SECS), and a
 * folder that big will be as big next time. A click still searches.
 */
export const SEARCH_FAILED_MS = 5 * 60_000;
/** The most paths in one question to the machine (files.rs MOST_PATHS). */
export const MOST_PATHS = 200;
/**
 * The most answers kept, the oldest dropped first: enough for several
 * conversations' links. Each is kept under its path and a number for the
 * folders searched, so they hold about 4000 paths' text.
 */
export const MOST_KEPT = 4000;
/**
 * The most sets of folders remembered, the least recently used dropped
 * first. A conversation makes a new one each time the agent works in a new
 * folder; one dropped only costs its paths a new search.
 */
export const MOST_FOLDER_SETS = 100;
/**
 * The most files remembered after their links are no longer drawn (the
 * most recently drawn kept), so a line naming one while it's off screen
 * has it checked when it's drawn again. Each batch of new lines is
 * matched against the names of the links drawn and these.
 */
export const MOST_OFF_SCREEN = 400;
/**
 * The most paths waiting for a search of one machine's folders. Past it, a
 * path isn't searched for (it stays a link, unchecked): however many paths
 * messages name, a machine has at most this many searches' worth queued.
 */
export const MOST_SEARCHES_WAITING = 400;
/**
 * The most links in one message whose files are checked; the rest stay
 * links, unchecked. A message naming thousands of paths costs a few calls
 * to its machine, not one per 200 paths.
 */
export const MOST_CHECKED_PER_MESSAGE = 400;
/**
 * How long a question may go unanswered before it's taken as failed, so
 * those after it go on. The machine ends its look after 10 s (files.rs
 * LOCATE_SECS); twice that leaves time to reach it over ssh.
 */
export const ASK_LIMIT_MS = 20_000;
/**
 * How long a click waits for the answer before opening the file as it
 * always did (the viewer then looks for it itself). About a second, the
 * longest wait that still feels like a direct response.
 */
export const CLICK_WAIT_MS = 1000;

const HERE = "here";
const SEARCH = "search";

/**
 * What a machine's answer says of one path: { at } (the one file it is),
 * { choices } (several, for a relative path found in more than one
 * place), { missing: true } (checked, and not there) or { unknown: true }
 * (not checked: left out of the answer, or no answer).
 */
export function placeOf(files) {
  if (!Array.isArray(files)) return { unknown: true };
  if (!files.length) return { missing: true };
  return files.length === 1 ? { at: files[0] } : { choices: [...files] };
}

/**
 * What a link asks: the file `path` (as written in the text) or `target`
 * (a Markdown link's full path) names, on `machine`. `full`: where it
 * says, a relative path resolved from `folder`. `written`: a relative
 * path as written, `places` where to look for it (searchOrder: the agent's
 * folders, then the session's, none that `climbs`). Null when there's
 * nothing to ask, when it's not to be `checked` (past
 * MOST_CHECKED_PER_MESSAGE), or when the file's path climbs.
 */
export function questionOf({ machine, folder, places, path, target, checked = true }) {
  if (!checked) return null;
  const written = path && !/^[/~]/.test(path) ? path : null;
  const full = path ? resolvePath(path, folder) : target;
  if (!full || climbs(full)) return null;
  return { machine: machine ?? null, full, written, places: written ? searchOrder(places ?? [], folder).filter((p) => !climbs(p)) : [] };
}

/**
 * Whether a path has a `..` part (resolvePath leaves one only right after
 * `~`): it may climb anywhere, to the folders the automounter serves too
 * (`~/../../net/host`), so it isn't looked at unasked.
 */
function climbs(path) {
  return path.split("/").includes("..");
}

/**
 * Marks the links in a message's Markdown tree (mdast) past the first
 * MOST_CHECKED_PER_MESSAGE as not to be checked (`data-unchecked`).
 */
export function markUnchecked(tree) {
  let links = 0;
  const walk = (node) => {
    if (node.type === "link" && ++links > MOST_CHECKED_PER_MESSAGE) {
      node.data = { ...node.data, hProperties: { ...node.data?.hProperties, dataUnchecked: true } };
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
}

/** The file's name (its path's last part), as new lines would name it. */
function nameOf(question) {
  const path = question.written ?? question.full;
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Which file a question is about, whatever folders it's looked for in. */
export function fileOf(question) {
  return `${question.machine ?? ""}\u0000${question.full}\u0000${question.written ?? ""}`;
}

/**
 * A locator, asking `lookUp(machine, places, paths)`: a promise of the
 * machine's answer, { [path]: files } for each path it checked.
 * - `locate(question, { fresh })` promises where the file is (placeOf's
 *   answers). What's known and still current is answered at once, unless
 *   `fresh`. A question already being asked waits for that answer.
 * - `known(question)` is the last answer, however old (null: none yet), so
 *   a link drawn again starts as it was.
 * - `soon(answer)` is `answer` if it comes within CLICK_WAIT_MS, else
 *   { unknown: true }.
 * - `watch(question, f)` calls `f` when `changed(text)` names the file of
 *   `question()` (new lines: the agent may have written it) and it isn't
 *   found, until the function it returns is called. An answer asked before
 *   those lines and still current is asked again when it ends, one such
 *   wait per file, so its backoff spaces the checks without losing one.
 * Questions to one machine within GATHER_MS go in one call, at most
 * MOST_PATHS paths. Each kind of question (here, search) is asked of a
 * machine one call at a time; those that come meanwhile wait and go
 * together in the next call.
 */
export function locator(lookUp, { now = () => Date.now(), later = (f, ms) => setTimeout(f, ms) } = {}) {
  let kept = new Map();
  let asking = new Map();
  let gathering = new Map();
  let lanes = new Map();
  // Which forget() it is: answers to questions asked before it aren't kept.
  let generation = 0;
  // Per machine, how many paths wait for a search (gathered or queued).
  let searchesWaiting = new Map();
  // The files links watch, and the last MOST_OFF_SCREEN no link watches
  // now, by fileOf: `name` as new lines would name it, the links
  // `watching` it, when lines last named it (`since`, null: not since it
  // was first watched), and the one check waiting (`at`: when it's due, or
  // the answer being asked).
  let files = new Map();
  // Those no link watches now, the least recently watched first.
  let offScreen = new Map();

  // Each set of folders searched (in any order), by a number: a key holds
  // that, not the folders, however long their names. A number is never
  // used for another set, so a set dropped and seen again gets a new one.
  let folderSets = new Map();
  let nextFolderSet = 0;
  const folderSetOf = (places) => {
    const set = [...places].sort().join("\n");
    const number = folderSets.get(set) ?? nextFolderSet++;
    folderSets.delete(set);
    folderSets.set(set, number);
    if (folderSets.size > MOST_FOLDER_SETS) folderSets.delete(folderSets.keys().next().value);
    return number;
  };
  // The questions of one kind to one machine about the same folders go
  // together; each path is one question among them.
  const groupOf = (kind, machine, places) => `${kind}\u0000${machine ?? ""}\u0000${folderSetOf(places)}`;
  const keyOf = (kind, machine, places, path) => `${groupOf(kind, machine, places)}\u0000${path}`;
  // `times`: how many answers in a row were like this one, missing or
  // unknown.
  const lifetime = (kind, place, times) => {
    if (!place.unknown && !place.missing) return FOUND_MS;
    if (place.unknown && kind === SEARCH) return SEARCH_FAILED_MS;
    const first = place.unknown ? FAILED_MS : kind === SEARCH ? MISSING_MS : HERE_MISSING_MS;
    return Math.min(first * 2 ** (times - 1), MOST_MISSING_MS);
  };
  // `asked`: when the machine was asked.
  const keep = (key, kind, place, asked) => {
    const before = kept.get(key);
    const misses = place.missing ? (before?.misses ?? 0) + 1 : 0;
    const fails = place.unknown ? (before?.fails ?? 0) + 1 : 0;
    kept.delete(key);
    kept.set(key, { place, misses, fails, asked, until: now() + lifetime(kind, place, place.unknown ? fails : misses) });
    if (kept.size > MOST_KEPT) kept.delete(kept.keys().next().value);
  };

  // One call to the machine with a batch's paths, after the call before it
  // of the same kind; every path answered, unknown when there's no answer.
  const run = (batch) => {
    const lane = `${batch.kind}\u0000${batch.machine ?? ""}`;
    const mine = (lanes.get(lane) ?? Promise.resolve()).then(async () => {
      if (gathering.get(batch.group) === batch) gathering.delete(batch.group);
      // Asked before a forget(): not asked of the machine any more.
      if (batch.generation !== generation) {
        for (const { done } of batch.paths.values()) done({ unknown: true });
        return;
      }
      if (batch.kind === SEARCH) searchesWaiting.set(batch.machine, searchesWaiting.get(batch.machine) - batch.paths.size);
      const asked = now();
      const found = await within(ASK_LIMIT_MS, Promise.resolve().then(() => lookUp(batch.machine, batch.places, [...batch.paths.keys()])));
      const answer = found && typeof found === "object" ? found : {};
      const current = batch.generation === generation;
      for (const [path, { key, done }] of batch.paths) {
        const place = placeOf(answer[path]);
        if (current) {
          keep(key, batch.kind, place, asked);
          asking.delete(key);
        }
        done(place);
      }
    });
    lanes.set(lane, mine);
    mine.finally(() => { if (lanes.get(lane) === mine) lanes.delete(lane); });
  };
  // `promise`'s value, or null if it fails or takes longer than `ms`.
  const within = (ms, promise) => new Promise((done) => {
    later(() => done(null), ms);
    Promise.resolve(promise).then(done, () => done(null));
  });

  const ask = (kind, machine, places, path, fresh) => {
    const key = keyOf(kind, machine, places, path);
    const pending = asking.get(key);
    if (pending) return pending;
    const had = kept.get(key);
    if (had && !fresh && had.until > now()) return Promise.resolve(had.place);
    if (kind === SEARCH) {
      const waiting = searchesWaiting.get(machine) ?? 0;
      if (waiting >= MOST_SEARCHES_WAITING) return Promise.resolve({ unknown: true });
      searchesWaiting.set(machine, waiting + 1);
    }
    const group = groupOf(kind, machine, places);
    const answer = new Promise((done) => {
      let batch = gathering.get(group);
      if (!batch) {
        batch = { group, generation, kind, machine, places, paths: new Map() };
        gathering.set(group, batch);
        later(() => run(batch), GATHER_MS);
      }
      batch.paths.set(path, { key, done });
      // Full: the next question starts another.
      if (batch.paths.size >= MOST_PATHS) gathering.delete(group);
    });
    asking.set(key, answer);
    return answer;
  };
  const last = (kind, machine, places, path) => kept.get(keyOf(kind, machine, places, path))?.place ?? null;
  // A relative path not where it says is looked for in the agent's folders.
  const needsSearch = (q, here) => Boolean(here?.missing && q.written && q.places.length);
  // The keys of the answers `q`'s answer is made of, as known now.
  const keysOf = (q) => {
    const here = keyOf(HERE, q.machine, [], q.full);
    return needsSearch(q, kept.get(here)?.place) ? [here, keyOf(SEARCH, q.machine, q.places, q.written)] : [here];
  };

  const locate = async (q, { fresh = false, freshHere = fresh } = {}) => {
    const here = await ask(HERE, q.machine, [], q.full, freshHere);
    return needsSearch(q, here) ? ask(SEARCH, q.machine, q.places, q.written, fresh) : here;
  };
  const known = (q) => {
    const here = last(HERE, q.machine, [], q.full);
    return needsSearch(q, here) ? last(SEARCH, q.machine, q.places, q.written) : here;
  };
  const soon = async (answer) => (await within(CLICK_WAIT_MS, answer)) ?? { unknown: true };
  const watch = (question, f) => {
    const q = question();
    if (!q) return () => {};
    const file = fileOf(q);
    const entry = files.get(file) ?? { name: nameOf(q), watching: new Set(), since: null, at: null };
    files.set(file, entry);
    offScreen.delete(file);
    const watcher = { question, f };
    entry.watching.add(watcher);
    // Named while no link was watching (drawn off screen): as if one were.
    if (entry.since !== null) settle(file);
    return () => {
      entry.watching.delete(watcher);
      if (entry.watching.size || files.get(file) !== entry) return;
      // Off screen: remembered, the least recently drawn forgotten first.
      offScreen.set(file, entry);
      if (offScreen.size > MOST_OFF_SCREEN) {
        const [old] = offScreen.keys();
        offScreen.delete(old);
        files.delete(old);
      }
    };
  };
  // The links watching for `file` that haven't found it, with their questions.
  const lookingFor = (entry) => [...entry.watching].flatMap(({ question, f }) => {
    const q = question();
    const was = q && known(q);
    return q && !was?.at && !was?.choices ? [{ q, f }] : [];
  });
  // The links looking for a file named at `since` look again: what has
  // ended is asked anew. An answer asked by then and still current, or one
  // being asked, is waited for (one at a time), and then they look again.
  const settle = (file) => {
    const wait = files.get(file);
    const looking = lookingFor(wait);
    for (const { f } of looking) f();
    let ends = Infinity;
    let landing = null;
    for (const { q } of looking) {
      for (const key of keysOf(q)) {
        const had = kept.get(key);
        if (asking.has(key)) landing = asking.get(key);
        else if (had && had.asked <= wait.since && had.until > now()) ends = Math.min(ends, had.until);
      }
    }
    const due = landing ?? (ends < Infinity ? ends : null);
    if (due === null) {
      wait.at = null;
      return;
    }
    // The check already waiting covers it: the same answer, or a time no later.
    const covered = landing ? wait.at === landing : typeof wait.at === "number" && wait.at <= ends;
    if (covered) return;
    wait.at = due;
    const again = () => { if (files.get(file) === wait && wait.at === due) { wait.at = null; settle(file); } };
    if (landing) landing.then(again);
    else later(again, ends - now());
  };
  // New lines could have made a file not found if they name it: each name
  // looked for once, and each file's own links asked.
  const changed = (text) => {
    const named = new Map();
    for (const [file, entry] of files) {
      if (!named.has(entry.name)) named.set(entry.name, text.includes(entry.name));
      if (!named.get(entry.name)) continue;
      entry.since = now();
      if (entry.watching.size) settle(file);
    }
  };
  /** Forgets everything, questions being asked included (tests start afresh). */
  const forget = () => {
    kept = new Map(); asking = new Map(); gathering = new Map(); lanes = new Map(); folderSets = new Map();
    searchesWaiting = new Map(); files = new Map(); offScreen = new Map();
    generation += 1;
  };
  return { locate, known, soon, watch, changed, forget };
}
