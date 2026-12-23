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
 * computer): `{ now: "live" }`, `{ now: "checking" }` (not known yet), or
 * `{ now: "down", why, retry_at }` (Sheepy's look failed, or herdr-core
 * can't reach it).
 * @returns {Record<string, { now: string, why?: string, retry_at?: number | null }>}
 */
export function reachOf(state) {
  /** @type {Record<string, { now: string, why?: string, retry_at?: number | null }>} */
  const out = {};
  for (const m of state?.machines ?? []) if (m && typeof m.machine === "string" && m.reach) out[m.machine] = m.reach;
  return out;
}

/** Whether any machine in `state` is still being checked. */
export const checking = (state) => (state?.machines ?? []).some((m) => m?.reach?.now === "checking");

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
