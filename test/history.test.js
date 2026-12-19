import { test } from "node:test";
import assert from "node:assert/strict";
import { navigate, goBack, goForward, forget, moved, placeOf, EMPTY_HISTORY, HISTORY_MAX } from "../src/lib/history.js";

const s = (address) => ({ kind: "session", address, title: address });

test("going somewhere puts where you were behind, and drops what was ahead", () => {
  let h = navigate(EMPTY_HISTORY, null, s("t1"));
  assert.deepEqual(h, EMPTY_HISTORY, "the first one opened has nothing behind it");
  h = navigate(h, s("t1"), s("t2"));
  h = navigate(h, s("t2"), s("t3"));
  assert.deepEqual(h.back.map(placeOf), ["session:t1", "session:t2"]);
  const b = goBack(h, s("t3"));
  assert.equal(b.target.address, "t2");
  assert.deepEqual(b.history.forward.map((t) => t.address), ["t3"]);
  h = navigate(b.history, s("t2"), s("t9"));
  assert.deepEqual(h.forward, [], "a new place drops what was ahead");
  assert.deepEqual(h.back.map((t) => t.address), ["t1", "t2"]);
});

test("back then forward comes back to the same place; the ends stop", () => {
  let h = navigate(navigate(EMPTY_HISTORY, null, s("t1")), s("t1"), s("t2"));
  const b = goBack(h, s("t2"));
  assert.equal(b.target.address, "t1");
  assert.equal(goBack(b.history, b.target), null, "nothing further back");
  const f = goForward(b.history, b.target);
  assert.equal(f.target.address, "t2");
  assert.deepEqual(f.history.back.map((t) => t.address), ["t1"]);
  assert.equal(goForward(f.history, f.target), null, "nothing further ahead");
});

test("the same place again isn't a step; a resumed session replaces its ended one", () => {
  const h = navigate(EMPTY_HISTORY, s("t1"), s("t2"));
  assert.equal(navigate(h, s("t2"), { ...s("t2"), title: "renamed" }), h);
  assert.deepEqual(navigate(h, s("t2"), s("t5"), { replace: true }).back.map((t) => t.address), ["t1"]);
});

test("a session's sub-agents are places of their own", () => {
  const sub = { kind: "subagent", address: "t1", id: "a1", file: "f", title: "x", parentTitle: "p" };
  assert.notEqual(placeOf(sub), placeOf(s("t1")));
  assert.equal(navigate(EMPTY_HISTORY, s("t1"), sub).back.length, 1);
});

test("a place is behind once, and only so many are kept", () => {
  let h = EMPTY_HISTORY;
  h = navigate(h, s("t1"), s("t2"));
  h = navigate(h, s("t2"), s("t1"));
  h = navigate(h, s("t1"), s("t3"));
  assert.deepEqual(h.back.map((t) => t.address), ["t2", "t1"]);
  let cur = s("x0");
  for (let i = 1; i <= HISTORY_MAX + 10; i++) { h = navigate(h, cur, s(`x${i}`)); cur = s(`x${i}`); }
  assert.equal(h.back.length, HISTORY_MAX);
});

test("closed sessions leave the history; a replaced terminal keeps its place", () => {
  const h = { back: [s("t1"), s("t2"), { kind: "subagent", address: "t2", id: "a", file: "", title: "", parentTitle: "" }], forward: [s("t3")] };
  assert.deepEqual(forget(h, ["t2", "t3"]), { back: [s("t1")], forward: [] });
  assert.deepEqual(moved(h, "t1", "t8").back[0], { ...s("t1"), address: "t8" });
});

