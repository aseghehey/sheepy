// How long the logic tests wait for what a helper or the programs they stand
// in do. Every wait is for something to happen, never a fixed time: on a busy
// computer (a CI runner, or a Mac whose security agents look at every program
// it starts) a start can take many seconds, and a limit that runs out decides
// the test, not what it tests. A wait that does run out is a test that
// failed, said with what it waited for.

/** Long enough that only something that won't happen runs it out. */
export const PATIENT = 60_000;

/**
 * For the helper and agents.py: their own limits at least this long, as
 * src-tauri/src/hc/fake.rs asks. They honour it only beside
 * SHEEPY_TEST_PROCESS, which says a test runs them.
 */
export const PATIENCE_ENV = { SHEEPY_PATIENCE: "120", SHEEPY_TEST_PROCESS: String(process.pid) };

/** `check()`'s value once it has one, looking every 20 ms, for up to `ms`. */
export async function until(what, check, ms = PATIENT) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`waited ${ms / 1000} s for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A file of JSON lines, without a last one still being written. */
export function jsonLines(text) {
  const lines = text.split("\n");
  lines.pop();
  return lines.filter(Boolean).map((l) => JSON.parse(l));
}
