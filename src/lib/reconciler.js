// What the window shows of the session reconciler when it acts
// (src-tauri/src/sessions/act.rs, `sessions_state`): its unfinished
// actions, and a reconciler that stopped beating. Plain functions, tested
// in test/reconciler.test.js.

/** How old the reconciler's heartbeat may be before it's said not to answer. */
export const STALE_MS = 60_000;

/**
 * What an action of each kind (sessions/act.rs, `actions.kind`) does to a
 * conversation named `n`: as the window says it while it runs, and after
 * "Couldn't" (act.rs `what_it_does` says the same).
 * @type {Map<string, (n: string) => [string, string]>}
 */
const SAYS = new Map([
  ["reopen", (n) => [`Reopening ${n}`, `reopen ${n}`]],
  ["close", (n) => [`Closing ${n}`, `close ${n}`]],
  ["take_over", (n) => [`Bringing in ${n}`, `bring in ${n}`]],
  ["to_terminal", (n) => [`Moving ${n} to a terminal`, `move ${n} to a terminal`]],
  ["move_helper", (n) => [`Moving ${n}`, `move ${n}`]],
  ["retry", (n) => [`Starting ${n} again`, `start ${n} again`]],
  ["stop_copy", (n) => [`Stopping a second copy of ${n}`, `stop a second copy of ${n}`]],
  ["archive", (n) => [`Ending ${n}`, `end ${n}`]],
]);
/** @type {(n: string) => [string, string]} */
const actingOn = (n) => [`Acting on ${n}`, `act on ${n}`];

/** A time of day, as the window says one: 12:05. */
export const timeOf = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const where = (m) => (m ? m : "this computer");

/**
 * The lines to show for `state` ({ acting, beat, actions }), now: one per
 * unfinished action (a failed one with its error and when it's tried
 * again), and one when the heartbeat is stale. None when it doesn't act.
 * Each { id, text, failed }.
 */
export function reconcilerLines(state, now = Date.now()) {
  if (!state || !state.acting) return [];
  const out = [];
  if (state.beat && now - state.beat.beat > STALE_MS) {
    out.push({ id: "reconciler:beat", failed: true,
      text: `The Sheepy keeping sessions (${state.beat.app}) hasn't answered since ${timeOf(state.beat.beat)}.` });
  }
  for (const a of state.actions ?? []) {
    if (!a) continue;
    const id = `reconciler:${a.kind}:${a.session ?? ""}:${a.machine ?? ""}`;
    if (a.kind === "core_update") {
      out.push({ id, failed: Boolean(a.error && a.state === "waiting"),
        text: a.state === "waiting" && a.error
          ? `herdr-core isn't up to date everywhere yet: ${a.error}${a.retry_at ? ` (tried again at ${timeOf(a.retry_at)})` : ""}`
          : "Updating herdr-core… sessions are left alone until it's done." });
      continue;
    }
    const name = a.session ? `“${a.session}”` : "a session";
    const [doing, what] = (SAYS.get(a.kind) ?? actingOn)(name);
    if (a.state === "waiting" && a.error) {
      out.push({ id, failed: a.attempts > 0,
        text: `Couldn't ${what} on ${where(a.machine)}: ${a.error}${a.retry_at ? ` Tried again at ${timeOf(a.retry_at)}.` : ""}` });
    } else {
      out.push({ id, failed: false, text: `${doing} on ${where(a.machine)}…` });
    }
  }
  return out;
}

/**
 * A conversation's name for people, as the reconciler gives it
 * (sessions/act.rs `Conversation::name`): its title, else its folder's
 * name. Never its id.
 */
export function conversationName(c) {
  const title = String(c?.title ?? "").trim();
  return title || String(c?.cwd ?? "").split("/").filter(Boolean).pop() || "A session";
}

/**
 * Each machine's reach in `state` (sessions_state), by name ("": this
 * computer): `{ now: "live" }`, `{ now: "checking" }` (not known yet),
 * `{ now: "updating" }` (herdr-core is being updated there, decision 28),
 * or `{ now: "down", why, retry_at }` (Sheepy's look failed, or herdr-core
 * can't reach it).
 * @returns {Record<string, { now: string, why?: string, retry_at?: number | null }>}
 */
export function reachOf(state) {
  /** @type {Record<string, { now: string, why?: string, retry_at?: number | null }>} */
  const out = {};
  for (const m of state?.machines ?? []) if (m && typeof m.machine === "string" && m.reach) out[m.machine] = m.reach;
  return out;
}

/**
 * Whether herdr-core is being updated where `machine` (null: this
 * computer) is, as `reach` (reachOf) says, or here (every machine's line
 * runs through this computer's herdr-core): the window's own decider
 * (revive.js) decides nothing there meanwhile (decision 28).
 * @param {Record<string, { now: string }>} reach
 * @param {string | null} machine
 */
export function updatingNow(reach, machine) {
  return reach?.[machine ?? ""]?.now === "updating" || reach?.[""]?.now === "updating";
}

/** Whether any machine in `state` is still being checked. */
export const checking = (state) => (state?.machines ?? []).some((m) => m?.reach?.now === "checking");

/**
 * Each machine's check violations in `state` (sessions_state), by name
 * ("": this computer), as its last settled check found them (decision 22):
 * `{ kind, session }`, `session` the name of the session it's about, or
 * null. A list that isn't one, and an entry without a kind, are passed over.
 * @returns {Record<string, { kind: string, session: string | null }[]>}
 */
export function violationsOf(state) {
  /** @type {Record<string, { kind: string, session: string | null }[]>} */
  const out = {};
  for (const m of state?.machines ?? []) {
    if (!m || typeof m.machine !== "string" || !Array.isArray(m.violations)) continue;
    out[m.machine] = m.violations
      .filter((v) => typeof v?.kind === "string" && v.kind)
      .map((v) => ({ kind: v.kind, session: sessionName(v.session) }));
  }
  return out;
}

/** A violation's session name as sessions_state gives it, or null for none. */
const sessionName = (name) => (typeof name === "string" && name.trim()) || null;

/**
 * What each kind of violation (src-tauri/src/sessions/check.rs) says of
 * the session named `name`. A closed row may be the migration's, not a
 * person's (a session only the development build knew: question 4), so
 * `closed_running` says what the record holds, not who closed it.
 * @type {Map<string, (name: string) => string>}
 */
const VIOLATION_WORDS = new Map([
  ["two_copies", (name) => `${name} runs twice here.`],
  ["closed_running", (name) => `${name} is closed in Sheepy's record, but it runs here.`],
  ["lost", (name) => `${name} had a terminal here, and now has neither a terminal nor a record of its end.`],
  ["action_stuck", (name) => `Sheepy's action on ${name} hasn't finished.`],
  ["fork_mismatch", (name) => `${name}'s terminal names another parent than Sheepy's record.`],
]);
/**
 * What any other kind says: that the check found a problem, and the kind,
 * its underscores as spaces.
 * @type {(kind: string) => (name: string) => string}
 */
const otherProblem = (kind) => (name) => `Sheepy's check found a problem with ${name}: ${kind.replace(/_/g, " ")}`;

/** How many of a machine's violations are listed under it; the rest are counted. */
export const VIOLATIONS_LISTED = 5;

/**
 * What the window says of violation `v` ({ kind, session }), naming its
 * session in quotes, or "a session" when it has no name (capitalized at
 * the start of a sentence).
 * @param {{ kind: string, session: string | null }} v
 * @returns {string}
 */
export function violationText(v) {
  const name = v.session ? `“${v.session}”` : "a session";
  const words = VIOLATION_WORDS.get(v.kind) ?? otherProblem(v.kind);
  const sentence = words(name);
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/**
 * The lines under a machine for its violations (`violationsOf`'s list):
 * the first VIOLATIONS_LISTED, each in its words, then how many more.
 * @param {{ kind: string, session: string | null }[] | undefined} list
 * @returns {string[]}
 */
export function violationLines(list) {
  const all = list ?? [];
  const lines = all.slice(0, VIOLATIONS_LISTED).map(violationText);
  const more = all.length - VIOLATIONS_LISTED;
  return more > 0 ? [...lines, `and ${more} more`] : lines;
}

/**
 * Conversation `id` on `machine` ("": this computer) as the record has it
 * once it no longer runs (the archive's row: why it ended, or that it was
 * closed), in the shape the chat's ended banner takes; null while it runs
 * anywhere, or the record doesn't have it.
 */
export function endedIn(state, machine, id) {
  if (!id) return null;
  const mine = (state?.sessions ?? []).filter((s) => s && s.machine === machine && s.agent_session_id === id);
  if (!mine.length || mine.some((s) => s.now !== "archived")) return null;
  const s = mine[0];
  return { session: id, machine: machine || null, agent: s.agent, cwd: s.cwd ?? null, title: s.title ?? null, group: s.grp ?? null,
    state: s.closed ? "closed" : "ended", why: s.why ?? null };
}

/**
 * Whether conversation `c` ({ machine, agent_session_id }) runs again
 * somewhere Sheepy can see: a row of the record that runs or is being
 * recovered (not one that ended or is archived), or a live terminal labelled with it or whose helper runs it. Its "ended"
 * notice is then no longer so (tenet 1).
 */
export function runsAgain(c, state, terms) {
  const id = c?.agent_session_id;
  if (!id) return false;
  const machine = c.machine || "";
  if ((state?.sessions ?? []).some((s) => s && (s.machine || "") === machine && s.agent_session_id === id && (s.now === "running" || s.now === "recovering"))) return true;
  return (terms ?? []).some((t) => {
    if (!t?.address || t.state !== "live") return false;
    const there = t.address.includes("/") ? t.address.split("/")[0] : "";
    return there === machine && (t.labels?.["sheepy.agent_session_id"] === id || t.helper?.session === id);
  });
}

/**
 * Who runs the loops on this Sheepy's folder, as `sessions_acting` says it
 * (src-tauri/src/sessions/watch.rs `Loops`): { held, here, acts, waits }.
 * A bare boolean (an older answer) is this Sheepy holding it, acting or
 * not; anything else, not known.
 * @returns {{ held: boolean, here: boolean, acts: boolean, waits: boolean } | null}
 */
export function loopsOf(x) {
  if (typeof x === "boolean") return { held: true, here: true, acts: x, waits: false };
  if (!x || typeof x !== "object") return null;
  return { held: x.held === true, here: x.here === true, acts: x.acts === true, waits: x.waits === true };
}

/**
 * What the window does, given who runs the loops (`loopsOf`), so two
 * Sheepys on one home never both decide (decision 13):
 * - `decides`: the window reopens, settles and moves sessions on its own
 *   (src/lib/revive.js). Only while no Sheepy acts, and only in the one
 *   that holds the lock, or when none holds it and this one's loops don't
 *   wait for it. Not until it's known.
 * - `fromRecord`: what the window shows of ends and forks is the record's,
 *   whose live part only this Sheepy's loops know: while this one holds
 *   the lock and acts.
 */
export function windowRole(loops) {
  if (!loops) return { decides: false, fromRecord: false };
  return {
    decides: !loops.acts && (loops.here || (!loops.held && !loops.waits)),
    fromRecord: loops.here && loops.acts,
  };
}
