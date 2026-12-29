// A session's terminal view (src/components/TerminalView.tsx) attaches to
// its herdr-core terminal with `hc attach` (src-tauri/src/pty.rs). When that
// attach ends by itself, herdr-core is asked how the terminal is (`get`):
// one that still runs is attached to again; the view says it ended only
// when herdr-core says it finished, or no longer has it. Plain functions,
// tested in test/attach.test.js.

/**
 * How many times a view attaches again on its own within
 * `REATTACH_WINDOW_MS`. Each end measured so far is mended by one: herdr-core
 * restarting (`hc server restart`, as an update does) ends an attach at once
 * with "[lost the core; …]", its `get` answers within 0.5 s, and the next
 * attach works (herdr-core 0.1.23, measured). Three in a minute is more than
 * any one restart or update makes; past that, attaching keeps failing, and
 * the view stops and says so, with Attach again.
 */
export const REATTACHES = 3;
export const REATTACH_WINDOW_MS = 60_000;

/** herdr-core's reasons for a finished terminal, in words. */
const REASONS = {
  exited: "its program exited",
  killed: "it was stopped",
  signaled: "its program was stopped by a signal",
  holder_lost: "herdr-core lost it",
  host_shutdown: "the computer shut down",
  server_stop: "herdr-core was stopped",
  stopped_by_restart: "herdr-core restarted",
  spawn_pending: "it didn't start",
};

/** Why a finished terminal ended, as herdr-core's `get` says (`reason`, `exit_code`). */
export function endedWhy(t) {
  const why = REASONS[t?.reason] ?? (t?.reason ? String(t.reason).replace(/_/g, " ") : "");
  const code = Number.isInteger(t?.exit_code) && t?.reason === "exited" ? ` with code ${t.exit_code}` : "";
  return why ? `${why}${code}` : "";
}

/**
 * What a view does once its attach ended by itself. `look`: herdr-core's
 * answer about the terminal now: `{ terminal }` (its `get`), or `{ error }`
 * when it couldn't be asked (its words; a "not_found" error is a terminal
 * herdr-core no longer has). `exit`: pty.rs's end event (`said`:
 * herdr-core's last note, never the agent's screen). `tries`: when the view attached again before (ms). `now`: ms.
 * `{ again: true }` to attach again; else `{ again: false, text, retry }`:
 * what the view says, and whether to offer to attach again.
 * @param {{ terminal?: any, error?: string }} look
 * @param {{ said?: string, code?: number | null, signal?: string | null } | null | undefined} exit
 * @param {number[]} tries
 * @param {number} now
 * @returns {{ again: true } | { again: false, text: string, retry: boolean }}
 */
export function afterEnd(look, exit, tries, now) {
  const said = typeof exit?.said === "string" && exit.said.trim() ? exit.said.trim() : "";
  if (look?.error != null) {
    if (/"kind"\s*:\s*"not_found"/.test(look.error) || /no terminal/.test(look.error)) {
      return { again: false, text: "The terminal is gone: herdr-core no longer has it.", retry: false };
    }
    return { again: false, text: `Sheepy couldn't ask herdr-core about this terminal (${look.error.trim() || "no answer"}).`, retry: true };
  }
  const t = look?.terminal;
  if (t?.state === "finished") {
    const why = endedWhy(t);
    return { again: false, text: why ? `The terminal ended (${why}).` : "The terminal ended.", retry: false };
  }
  if (t?.state === "live") {
    const recent = (tries ?? []).filter((at) => now - at < REATTACH_WINDOW_MS);
    if (recent.length < REATTACHES) return { again: true };
    return { again: false, text: `The terminal still runs, but its view keeps being cut off${said ? ` (${said})` : ""}.`, retry: true };
  }
  return { again: false, text: `herdr-core says the terminal is ${t?.state ?? "unknown"}.`, retry: true };
}
