import { test } from "node:test";
import assert from "node:assert/strict";
import {
  locator, placeOf, questionOf, fileOf, GATHER_MS, FOUND_MS, MISSING_MS, FAILED_MS, SEARCH_FAILED_MS, MOST_PATHS,
  ASK_LIMIT_MS, CLICK_WAIT_MS,
} from "../src/lib/located.js";

test("what an answer says of a path: only one checked can be missing", () => {
  assert.deepEqual(placeOf(["/srv/a.md"]), { at: "/srv/a.md" });
  assert.deepEqual(placeOf(["/srv/a/x.rs", "/srv/b/x.rs"]), { choices: ["/srv/a/x.rs", "/srv/b/x.rs"] });
  assert.deepEqual(placeOf([]), { missing: true });
  // Left out of the answer (not checked), or not a list: not known.
  assert.deepEqual(placeOf(undefined), { unknown: true });
  assert.deepEqual(placeOf("nope"), { unknown: true });
});

test("a link asks about the file a click opens", () => {
  const places = ["/srv/review/a", "/srv/review/b"];
  // Relative: resolved from the session's folder, as a click opens it, and
  // looked for as written in the agent's folders, the latest first.
  assert.deepEqual(questionOf({ machine: "devdesk", folder: "/srv/shop/app", places, path: "../README.md" }),
    { machine: "devdesk", full: "/srv/shop/README.md", written: "../README.md", places: ["/srv/review/b", "/srv/review/a", "/srv/shop/app"] });
  assert.deepEqual(questionOf({ machine: null, folder: "/srv/shop", places, path: "./docs/plan.md" }),
    { machine: null, full: "/srv/shop/docs/plan.md", written: "./docs/plan.md", places: ["/srv/review/b", "/srv/review/a", "/srv/shop"] });
  // Full: where it says, nowhere else.
  assert.deepEqual(questionOf({ machine: null, folder: "/srv/shop", places, path: "~/notes/todo.md" }),
    { machine: null, full: "~/notes/todo.md", written: null, places: [] });
  // A Markdown link: its target, already resolved.
  assert.deepEqual(questionOf({ machine: null, folder: "/srv/shop", places, path: undefined, target: "/srv/shop/NOTES.md" }),
    { machine: null, full: "/srv/shop/NOTES.md", written: null, places: [] });
  // No folder to resolve it from: nothing to ask.
  assert.equal(questionOf({ machine: null, folder: "", places, path: "docs/plan.md" }), null);
  // The file, whatever folders it's looked for in.
  const q = questionOf({ machine: "devdesk", folder: "/srv/shop", places, path: "docs/plan.md" });
  assert.equal(fileOf(q), fileOf({ ...q, places: ["/elsewhere"] }));
  assert.notEqual(fileOf(q), fileOf(questionOf({ machine: "devdesk", folder: "/srv/other", places, path: "docs/plan.md" })));
  assert.notEqual(fileOf(q), fileOf({ ...q, machine: null }));
});

const settle = () => new Promise((r) => setImmediate(r));

// A locator on a clock and timers the test runs.
function rig(answer) {
  let t = 1000;
  const timers = [];
  const calls = [];
  const lookUp = (...args) => { calls.push(args); return answer(...args); };
  const l = locator(lookUp, { now: () => t, later: (f, ms) => { timers.push({ f, ms }); } });
  // Runs the timers set for `ms`, and those for `ms` that follow from them.
  const fire = async (ms) => {
    for (;;) {
      await settle();
      const due = timers.filter((x) => x.ms === ms);
      if (!due.length) return;
      for (const x of due) { timers.splice(timers.indexOf(x), 1); x.f(); }
    }
  };
  return { l, calls, timers, gather: () => fire(GATHER_MS), fire, tick: (ms) => { t += ms; } };
}
const here = (full) => ({ machine: null, full, written: null, places: [] });
const rel = (full, written, places, machine = null) => ({ machine, full, written, places });

test("the links drawn together are asked about together, each answered", async () => {
  const places = ["/srv/review", "/srv/shop"];
  const r = rig((m, where, paths) => (where.length
    ? { "util.rs": ["/srv/review/a/util.rs", "/srv/review/b/util.rs"], "gone.md": [] }
    : Object.fromEntries(paths.filter((p) => p !== "/srv/shop/odd.md").map((p) => [p, p === "/srv/shop/NOTES.md" ? [p] : []]))));
  const a = r.l.locate(rel("/srv/shop/NOTES.md", "NOTES.md", places, "devdesk"));
  const b = r.l.locate(rel("/srv/shop/util.rs", "util.rs", places, "devdesk"));
  const c = r.l.locate(rel("/srv/shop/gone.md", "gone.md", places, "devdesk"));
  const d = r.l.locate({ ...here("/srv/shop/PLAN.md"), machine: "devdesk" });
  const e = r.l.locate({ ...here("/srv/shop/odd.md"), machine: "devdesk" });
  await r.gather();
  // Where each says first, then the relative ones that aren't there.
  assert.deepEqual(r.calls, [
    ["devdesk", [], ["/srv/shop/NOTES.md", "/srv/shop/util.rs", "/srv/shop/gone.md", "/srv/shop/PLAN.md", "/srv/shop/odd.md"]],
    ["devdesk", places, ["util.rs", "gone.md"]],
  ]);
  assert.deepEqual(await a, { at: "/srv/shop/NOTES.md" });
  assert.deepEqual(await b, { choices: ["/srv/review/a/util.rs", "/srv/review/b/util.rs"] });
  assert.deepEqual(await c, { missing: true });
  assert.deepEqual(await d, { missing: true });
  // Left out of the answer: not checked, so not missing.
  assert.deepEqual(await e, { unknown: true });
});

test("a question already being asked is answered by that one", async () => {
  let reply;
  const r = rig(() => new Promise((done) => { reply = done; }));
  const first = r.l.locate(here("/srv/X.md"));
  await r.gather();
  assert.equal(r.calls.length, 1);
  // Asked again while the machine looks (drawn again, clicked, looked at
  // afresh): no second call.
  const again = r.l.locate(here("/srv/X.md"));
  const fresh = r.l.locate(here("/srv/X.md"), { fresh: true });
  await r.gather();
  assert.equal(r.calls.length, 1);
  reply({ "/srv/X.md": ["/srv/X.md"] });
  for (const p of [first, again, fresh]) assert.deepEqual(await p, { at: "/srv/X.md" });
});

test("a machine is asked one call at a time; what comes meanwhile goes in the next, together", async () => {
  const replies = [];
  const r = rig((m, where, paths) => new Promise((done) => { replies.push(() => done(Object.fromEntries(paths.map((p) => [p, []])))); }));
  r.l.locate(here("/srv/a.md"));
  await r.gather();
  // Five more drawn while the first call runs, apart.
  const later = [];
  for (const p of ["b", "c", "d", "e", "f"]) {
    later.push(r.l.locate(here(`/srv/${p}.md`)));
    await r.gather();
  }
  assert.equal(r.calls.length, 1);
  replies.shift()();
  await r.gather();
  assert.deepEqual(r.calls.map((c) => c[2]), [["/srv/a.md"], ["/srv/b.md", "/srv/c.md", "/srv/d.md", "/srv/e.md", "/srv/f.md"]]);
  // Another machine has its own.
  r.l.locate({ ...here("/srv/a.md"), machine: "devdesk" });
  await r.gather();
  assert.equal(r.calls.length, 3);
  replies.shift()();
  for (const p of later) assert.deepEqual(await p, { missing: true });
});

test("no call asks about more paths than the machine checks", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, [p]])));
  const all = Array.from({ length: MOST_PATHS + 50 }, (_, i) => r.l.locate(here(`/srv/f${i}.md`)));
  await r.gather();
  assert.deepEqual(r.calls.map((c) => c[2].length), [MOST_PATHS, 50]);
  const answers = await Promise.all(all);
  assert.ok(answers.every((a, i) => a.at === `/srv/f${i}.md`));
});

test("what's known holds for the file, whatever order the agent's folders come in", async () => {
  const r = rig((m, where, paths) => (where.length ? { "x.rs": ["/srv/b/x.rs"] } : { [paths[0]]: [] }));
  const ab = rel("/srv/shop/x.rs", "x.rs", ["/srv/a", "/srv/b"]);
  r.l.locate(ab);
  await r.gather();
  assert.equal(r.calls.length, 2);
  // The same folders in another order: known.
  assert.deepEqual(r.l.known({ ...ab, places: ["/srv/b", "/srv/a"] }), { at: "/srv/b/x.rs" });
  assert.deepEqual(await r.l.locate({ ...ab, places: ["/srv/b", "/srv/a"] }), { at: "/srv/b/x.rs" });
  // Another folder: only the search is asked again, not where it says.
  r.l.locate({ ...ab, places: ["/srv/a", "/srv/b", "/srv/c"] });
  await r.gather();
  assert.deepEqual(r.calls.slice(2).map((c) => c[1]), [["/srv/a", "/srv/b", "/srv/c"]]);
});

test("an old answer is still known (so a link drawn again starts as it was), and checked again when asked", async () => {
  let there = false;
  const r = rig((m, w, paths) => ({ [paths[0]]: there ? [paths[0]] : [] }));
  r.l.locate(here("/srv/PLAN.md"));
  await r.gather();
  assert.deepEqual(r.l.known(here("/srv/PLAN.md")), { missing: true });
  assert.equal(r.l.known(here("/srv/never.md")), null);
  // Current: answered without asking.
  r.tick(MISSING_MS - 1);
  assert.deepEqual(await r.l.locate(here("/srv/PLAN.md")), { missing: true });
  assert.equal(r.calls.length, 1);
  // Old: still known, and asked again.
  r.tick(1);
  there = true;
  assert.deepEqual(r.l.known(here("/srv/PLAN.md")), { missing: true });
  const now = r.l.locate(here("/srv/PLAN.md"));
  await r.gather();
  assert.deepEqual(await now, { at: "/srv/PLAN.md" });
  assert.equal(r.calls.length, 2);
  // A file found holds for longer.
  r.tick(FOUND_MS - 1);
  await r.l.locate(here("/srv/PLAN.md"));
  assert.equal(r.calls.length, 2);
  r.tick(1);
  r.l.locate(here("/srv/PLAN.md"));
  await r.gather();
  assert.equal(r.calls.length, 3);
});

test("asked afresh, a current answer is checked again", async () => {
  let there = false;
  const r = rig((m, w, paths) => ({ [paths[0]]: there ? [paths[0]] : [] }));
  const q = rel("/srv/shop/plan.md", "plan.md", ["/srv/shop"]);
  r.l.locate(q);
  await r.gather();
  assert.equal(r.calls.length, 2);
  there = true;
  const now = r.l.locate(q, { fresh: true });
  await r.gather();
  assert.deepEqual(await now, { at: "/srv/shop/plan.md" });
  assert.equal(r.calls.length, 3);
});

test("a machine that doesn't answer leaves the links as they are; asked again soon, a failed search later", async () => {
  let fail = true;
  const r = rig((m, where, paths) => {
    if (fail) throw new Error("devdesk isn't connected");
    return where.length ? null : { [paths[0]]: [] };
  });
  const q = rel("/srv/shop/a.md", "a.md", ["/srv/shop"], "devdesk");
  assert.deepEqual(await (async () => { const p = r.l.locate(q); await r.gather(); return p; })(), { unknown: true });
  fail = false;
  r.tick(FAILED_MS);
  // Where it says, again; the search answers nothing (an odd answer).
  const again = r.l.locate(q);
  await r.gather();
  assert.deepEqual(await again, { unknown: true });
  assert.equal(r.calls.length, 3);
  // A failed search isn't run again for a while.
  r.tick(MISSING_MS);
  r.l.locate(q);
  await r.gather();
  assert.deepEqual(r.calls.slice(3).map((c) => c[1]), [[]]);
  r.tick(SEARCH_FAILED_MS);
  r.l.locate(q);
  await r.gather();
  assert.deepEqual(r.calls.slice(4).map((c) => c[1]), [[], ["/srv/shop"]]);
});

test("a call that never answers is given up on, and the next goes on", async () => {
  let hang = true;
  const r = rig((m, w, paths) => (hang ? new Promise(() => {}) : { [paths[0]]: [paths[0]] }));
  const stuck = r.l.locate(here("/srv/a.md"));
  await r.gather();
  hang = false;
  const next = r.l.locate(here("/srv/b.md"));
  await r.gather();
  assert.equal(r.calls.length, 1);
  await r.fire(ASK_LIMIT_MS);
  assert.deepEqual(await stuck, { unknown: true });
  await r.gather();
  assert.deepEqual(await next, { at: "/srv/b.md" });
  assert.equal(r.calls.length, 2);
});

test("a click waits for the answer only a moment", async () => {
  let reply;
  const r = rig(() => new Promise((done) => { reply = done; }));
  const answer = r.l.locate(here("/srv/a.md"));
  await r.gather();
  const quick = r.l.soon(Promise.resolve({ at: "/srv/x.md" }));
  assert.deepEqual(await quick, { at: "/srv/x.md" });
  const slow = r.l.soon(answer);
  await r.fire(CLICK_WAIT_MS);
  assert.deepEqual(await slow, { unknown: true });
  reply({ "/srv/a.md": ["/srv/a.md"] });
  assert.deepEqual(await answer, { at: "/srv/a.md" });
});

test("those watching are told when the conversation changes, until they stop", () => {
  const r = rig(() => ({}));
  const told = [];
  const stop = r.l.watch(() => told.push("a"));
  r.l.watch(() => told.push("b"));
  r.l.changed();
  stop();
  r.l.changed();
  assert.deepEqual(told, ["a", "b", "b"]);
});

test("forgetting drops what's known, and answers to questions asked before", async () => {
  let reply;
  const r = rig((m, w, paths) => (paths.includes("/srv/late.md") ? new Promise((done) => { reply = done; }) : { [paths[0]]: [paths[0]] }));
  r.l.locate(here("/srv/a.md"));
  await r.gather();
  const late = r.l.locate(here("/srv/late.md"));
  await r.gather();
  r.l.forget();
  assert.equal(r.l.known(here("/srv/a.md")), null);
  reply({ "/srv/late.md": [] });
  assert.deepEqual(await late, { missing: true });
  assert.equal(r.l.known(here("/srv/late.md")), null);
  // Asked again: a new call, not the one before.
  r.l.locate(here("/srv/late.md"));
  await r.gather();
  assert.equal(r.calls.length, 3);
});
