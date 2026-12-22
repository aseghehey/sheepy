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

const at = (ms) => {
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
      text: `The Sheepy keeping sessions (${state.beat.app}, process ${state.beat.pid}) hasn't answered since ${at(state.beat.beat)}.` });
  }
  for (const a of state.actions ?? []) {
    if (!a) continue;
    const id = `reconciler:${a.kind}:${a.session ?? ""}:${a.machine ?? ""}`;
    if (a.kind === "core_update") {
      out.push({ id, failed: Boolean(a.error && a.state === "waiting"),
        text: a.state === "waiting" && a.error
          ? `herdr-core isn't up to date everywhere yet: ${a.error}${a.retry_at ? ` (tried again at ${at(a.retry_at)})` : ""}`
          : "Updating herdr-core… sessions are left alone until it's done." });
      continue;
    }
    const name = a.session ? `“${a.session}”` : "a session";
    if (a.state === "waiting" && a.error) {
      out.push({ id, failed: a.attempts > 0,
        text: `Couldn't ${DO[a.kind] ?? a.kind} ${name} on ${where(a.machine)}: ${a.error}${a.retry_at ? ` Tried again at ${at(a.retry_at)}.` : ""}` });
    } else {
      out.push({ id, failed: false, text: `${DOING[a.kind] ?? a.kind} ${name} on ${where(a.machine)}…` });
    }
  }
  return out;
}
