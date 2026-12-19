// How long a window test waits for something it expects to happen, when it
// waits longer than setup.ts's 5 s default: for example across several of the
// window's 2.5 s polls. A guard against a test that would hang, not a measure:
// a wait ends as soon as what it waits for is there. It stays under
// vitest.config.ts's 20 s testTimeout, so a failed wait reports what it
// waited for instead of the test timing out.
export const PATIENT = 15_000;

/** `{ timeout }` for waitFor and findBy*, for a test that names one. */
export const WAIT = { timeout: PATIENT };
