// How long a window test waits for something it expects to happen: what
// Testing Library's waitFor and findBy* wait by default (ui-test/setup.ts),
// and what a test that waits longer than that gives itself. A guard against
// a test that would hang, not a measure: a wait ends as soon as what it
// waits for is there. On a busy computer (the suites run in parallel, and
// Sheepy's own Rust and Python tests may be running beside them) a render or
// a 2.5 s poll can take several times longer than it does on an idle one,
// and a short limit would then decide the test instead of what it tests.
export const PATIENT = 30_000;

/** `{ timeout }` for waitFor and findBy*, for a test that names one. */
export const WAIT = { timeout: PATIENT };
