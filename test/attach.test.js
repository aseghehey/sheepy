// What a terminal view does when its attach ends by itself (src/lib/attach.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { afterEnd, endedWhy, REATTACHES, REATTACH_WINDOW_MS } from "../src/lib/attach.js";

const live = { terminal: { address: "t7", state: "live" } };
const lost = { code: 0, signal: null, said: "[lost the core; it keeps t7 running: hc attach t7]" };

test("an attach that ends while herdr-core says the terminal runs is attached again, a few times a minute", () => {
  assert.deepEqual(afterEnd(live, lost, [], 1000), { again: true });
  const now = 10 * REATTACH_WINDOW_MS;
  const within = Array.from({ length: REATTACHES - 1 }, (_, i) => now - 1000 * (i + 1));
  assert.deepEqual(afterEnd(live, lost, within, now), { again: true }, "the last one allowed");
  const full = [...within, now - 500];
  assert.deepEqual(afterEnd(live, lost, full, now), {
    again: false, retry: true,
    text: "The terminal still runs, but its view keeps being cut off ([lost the core; it keeps t7 running: hc attach t7]).",
  });
  // Those over a minute ago don't count.
  assert.deepEqual(afterEnd(live, lost, full.map((at) => at - REATTACH_WINDOW_MS), now), { again: true });
  // An end with nothing said, or no end event at all (it couldn't start).
  assert.deepEqual(afterEnd(live, { said: "  " }, full, now).text, "The terminal still runs, but its view keeps being cut off.");
  assert.deepEqual(afterEnd(live, undefined, [], now), { again: true });
});

test("a view says the terminal ended only when herdr-core says it finished or is gone", () => {
  const finished = (t) => afterEnd({ terminal: { state: "finished", ...t } }, lost, [], 0);
  assert.deepEqual(finished({ reason: "exited", exit_code: 0 }), { again: false, retry: false, text: "The terminal ended (its program exited with code 0)." });
  assert.equal(finished({ reason: "killed", exit_code: null }).text, "The terminal ended (it was stopped).");
  assert.equal(finished({ reason: "new_reason" }).text, "The terminal ended (new reason).");
  assert.equal(finished({}).text, "The terminal ended.");
  // `get` of a terminal herdr-core doesn't have: its not_found error.
  const notFound = JSON.stringify({ error: { hint: "see `hc ls --all`", kind: "not_found", message: 'no terminal "t7"' } });
  assert.deepEqual(afterEnd({ error: `Error: ${notFound}` }, lost, [], 0), { again: false, retry: false, text: "The terminal is gone: herdr-core no longer has it." });
  // herdr-core not answering: not known, so nothing is said to have ended.
  assert.deepEqual(afterEnd({ error: "can't run herdr-core: No such file" }, lost, [], 0),
    { again: false, retry: true, text: "Sheepy couldn't ask herdr-core about this terminal (can't run herdr-core: No such file)." });
  assert.equal(afterEnd({ error: " " }, lost, [], 0).text, "Sheepy couldn't ask herdr-core about this terminal (no answer).");
  assert.deepEqual(afterEnd({ terminal: { state: "parked" } }, lost, [], 0), { again: false, retry: true, text: "herdr-core says the terminal is parked." });
  assert.equal(afterEnd({ terminal: null }, lost, [], 0).text, "herdr-core says the terminal is unknown.");
});

test("why a terminal finished, in words", () => {
  assert.equal(endedWhy({ reason: "exited", exit_code: 2 }), "its program exited with code 2");
  assert.equal(endedWhy({ reason: "signaled", exit_code: 1 }), "its program was stopped by a signal", "a code only for an exit");
  assert.equal(endedWhy({ reason: "holder_lost" }), "herdr-core lost it");
  assert.equal(endedWhy(null), "");
});
