import { test } from "node:test";
import assert from "node:assert/strict";
import { duration, stepsText, timingRows } from "../src/lib/timings.js";

test("durations read as people say them", () => {
  assert.equal(duration(0), "0 ms");
  assert.equal(duration(640.4), "640 ms");
  assert.equal(duration(999), "999 ms");
  assert.equal(duration(1000), "1.0 s");
  assert.equal(duration(2949), "2.9 s");
  assert.equal(duration(14279), "14 s");
  assert.equal(duration(-1), "—");
  assert.equal(duration(undefined), "—");
  assert.equal(duration("x"), "—");
});

test("steps in order, the agent's start shown as part of ready", () => {
  assert.equal(stepsText([["look", 12], ["start", 140], ["ready", 2300], ["agent", 2100]]), "look 12 ms · start 140 ms · ready 2.3 s (agent 2.1 s)");
  assert.equal(stepsText([["read", 800]]), "read 800 ms");
  assert.equal(stepsText([["agent", 5]]), "", "the agent's alone isn't a step");
  assert.equal(stepsText(null), "");
  assert.equal(stepsText([["bad"], "x", ["ready", 10]]), "ready 10 ms");
});

test("summaries as rows: named, placed, and no times when all failed", () => {
  const rows = timingRows([
    { kind: "new", machine: null, count: 4, failed: 1, p50: 3000, p90: 14279, max: 14279, last: 1, steps: [["look", 30], ["ready", 2790]] },
    { kind: "fork", machine: "devhost", count: 1, failed: 1, p50: 0, p90: 0, max: 0, last: 1, steps: [] },
    { kind: "later", machine: null, count: 1, failed: 0, p50: 5, p90: 5, max: 5, last: 1, steps: [] },
  ]);
  assert.deepEqual(rows[0], { key: "new:", what: "New session", where: "this computer", count: 4, failed: 1, typical: "3.0 s", slow: "14 s", worst: "14 s", steps: "look 30 ms · ready 2.8 s" });
  assert.deepEqual([rows[1].what, rows[1].where, rows[1].typical, rows[1].worst], ["Fork", "devhost", "—", "—"]);
  assert.equal(rows[2].what, "later", "a kind it doesn't know keeps its name");
  assert.deepEqual(timingRows(undefined), []);
});
