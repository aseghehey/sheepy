import { test } from "node:test";
import assert from "node:assert/strict";
import { replay, wrong, holderOf } from "../scripts/legacy-decider-replay.mjs";

// A chat on vps (its helper's key and state), and an agent here that's no
// session to the window (no helper, no log): what real-update.sh's trace
// looks like.
const chat = { address: "vps/t3", state: "live", labels: { "sheepy.helper": "abcdef0123456789" }, foreground: { cwd: "/srv/shop" } };
const states = { vps: [{ key: "abcdef0123456789", state: "idle", session: "s-1", version: 9 }] };
const t0 = 1_790_000_000_000;

/** `n` looks a second apart; `at(i)` changes look i. */
function traced(n, at = () => ({})) {
  const looks = [];
  for (let i = 0; i < n; i++) {
    looks.push({
      at: t0 + i * 1000,
      terminals: [{ address: "t1", state: "live" }, chat],
      helpers: { "": [], ...states },
      holders: { "": { id: "h1", live: ["h1"] }, vps: { id: "h2", live: ["h2"] } },
      reach: { "": { now: "live" }, vps: { now: "live" } },
      ...at(i),
    });
  }
  return { chats: ["s-1"], machines: ["", "vps"], looks };
}

test("the replay: a chat that ran on through every look stays open, nothing reopened", () => {
  const trace = traced(30);
  assert.deepEqual(wrong(trace), []);
  const r = replay(trace);
  assert.equal(r.records["s-1"].state, "open");
  assert.equal(r.records["s-1"].holder, "h2", "under vps's holder");
  assert.deepEqual(r.reopened, []);
});

test("the replay catches a loss: a chat gone under a new holder is lost and reopened", () => {
  const trace = traced(30, (i) => (i >= 5 ? { terminals: [{ address: "t1", state: "live" }], holders: { vps: { id: "h3", live: ["h3"] } } } : {}));
  const bad = wrong(trace);
  assert.ok(bad.some((w) => w.includes("open -> lost")), bad.join("\n"));
  assert.ok(bad.some((w) => w.includes("s-1 reopened on vps")), bad.join("\n"));
  assert.ok(bad.some((w) => w.includes("s-1 isn't open")), bad.join("\n"));
});

test("the replay catches an end: a chat gone under the same holder quit", () => {
  const trace = traced(30, (i) => (i >= 5 ? { terminals: [{ address: "t1", state: "live" }] } : {}));
  const bad = wrong(trace);
  assert.ok(bad.some((w) => w.includes("open -> quit")), bad.join("\n"));
});

test("the replay: a chat missing while herdr-core is updated there is waited out, not ended", () => {
  // Gone from the feed's picture for 12 s (past GRACE_MS) while vps is
  // updated; its holder the one from before (herdr_holder's, when there's
  // no current one yet: lib.rs `holder_of`).
  const gap = (i) => i >= 5 && i < 17;
  const trace = traced(30, (i) => (gap(i)
    ? { terminals: [{ address: "t1", state: "live" }], reach: { "": { now: "live" }, vps: { now: "updating" } } }
    : {}));
  assert.deepEqual(wrong(trace), []);
  // Without holding off, the window would have ended it.
  const without = replay(trace, { holdOff: false });
  assert.ok(without.changes.some((c) => c.to === "quit"), JSON.stringify(without.changes));
});

test("the replay: this computer being updated holds off every machine", () => {
  const gap = (i) => i >= 5 && i < 17;
  const trace = traced(30, (i) => (gap(i)
    ? { terminals: [{ address: "t1", state: "live" }], reach: { "": { now: "updating" }, vps: { now: "live" } } }
    : {}));
  assert.deepEqual(wrong(trace), []);
});

test("the replay: nothing traced, or a chat never seen, is wrong", () => {
  assert.deepEqual(wrong({ chats: [], looks: [] }), ["nothing was traced"]);
  const trace = traced(3, () => ({ terminals: [] }));
  assert.deepEqual(wrong(trace), ["s-1 isn't open: null"]);
});

test("the replay takes herdr_holder's answer as the window does", () => {
  assert.deepEqual(holderOf("h1"), { id: "h1", live: ["h1"] });
  assert.deepEqual(holderOf({ id: "h2", live: ["h1", "h2"] }), { id: "h2", live: ["h1", "h2"] });
  assert.deepEqual(holderOf({ id: "h2" }), { id: "h2", live: ["h2"] });
  assert.equal(holderOf(null), null);
  assert.equal(holderOf({ id: null, live: ["h1"] }), null);
});
