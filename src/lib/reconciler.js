// What the window shows of the session reconciler when it acts
// (src-tauri/src/sessions/act.rs, `sessions_state`): its unfinished
// actions, and a reconciler that stopped beating. Plain functions, tested
// in test/reconciler.test.js.

/** How old the reconciler's heartbeat may be before it's said not to answer. */
export const STALE_MS = 60_000;

const DOING = {
  resume: "Reopening", reopen: "Reopening", stop: "Stopping a copy of", close: "Closing",
  move_helper: "Moving", take_over: "Bringing in",
};
const DO = {
  resume: "reopen", reopen: "reopen", stop: "stop a copy of", close: "close",
  move_helper: "move", take_over: "bring in",
};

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
    if (a.state === "waiting" && a.error) {
      out.push({ id, failed: a.attempts > 0,
        text: `Couldn't ${DO[a.kind] ?? a.kind} ${name} on ${where(a.machine)}: ${a.error}${a.retry_at ? ` Tried again at ${timeOf(a.retry_at)}.` : ""}` });
    } else {
      out.push({ id, failed: false, text: `${DOING[a.kind] ?? a.kind} ${name} on ${where(a.machine)}…` });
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
