import { test } from "node:test";
import assert from "node:assert/strict";
import {
  locator, placeOf, questionOf, fileOf, GATHER_MS, FOUND_MS, MISSING_MS, HERE_MISSING_MS, MOST_MISSING_MS, FAILED_MS,
  SEARCH_FAILED_MS, MOST_PATHS, MOST_KEPT, MOST_FOLDER_SETS, MOST_OFF_SCREEN, MOST_SEARCHES_WAITING, ASK_LIMIT_MS, CLICK_WAIT_MS,
  MOST_CHECKED_PER_MESSAGE, markUnchecked,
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
  // Climbing above the home folder could reach anywhere (/net): not asked,
  // nor looked for in a folder that does.
  assert.equal(questionOf({ machine: null, folder: "/srv/shop", places, path: "~/../../../net/host/x.md" }), null);
  assert.equal(questionOf({ machine: null, folder: "/srv/shop", places, path: undefined, target: "~/../../net/host/x.md" }), null);
  assert.deepEqual(questionOf({ machine: null, folder: "/srv/shop", places: ["~/../../../NET/host", "/srv/review/a"], path: "docs/plan.md" }).places,
    ["/srv/review/a", "/srv/shop"]);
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
  // When each call was made, in ms from the start.
  const asked = [];
  const lookUp = (...args) => { calls.push(args); asked.push(t - 1000); return answer(...args); };
  // A timer is for later: one due now or before is a mistake.
  const l = locator(lookUp, { now: () => t, later: (f, ms) => { assert.ok(ms > 0, `a timer for ${ms} ms`); timers.push({ f, ms, at: t + ms }); } });
  // Runs the timers set for `ms`, and those for `ms` that follow from them.
  const fire = async (ms) => {
    for (;;) {
      await settle();
      const due = timers.filter((x) => x.ms === ms);
      if (!due.length) return;
      for (const x of due) { timers.splice(timers.indexOf(x), 1); x.f(); }
    }
  };
  // Moves the clock on by `ms`, a millisecond at a time where timers are
  // due, running each when it's due.
  const pass = async (ms) => {
    const end = t + ms;
    for (;;) {
      await settle();
      const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      t = Math.max(t, next.at);
      timers.splice(timers.indexOf(next), 1);
      next.f();
    }
    t = end;
    await settle();
  };
  return { l, calls, asked, timers, gather: () => fire(GATHER_MS), fire, pass, tick: (ms) => { t += ms; }, seconds: () => (t - 1000) / 1000 };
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
  r.tick(HERE_MISSING_MS - 1);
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

test("a machine that keeps failing is asked less and less often, up to 5 minutes, and soon again once it has answered", async () => {
  let fail = true;
  const r = rig((m, w, paths) => {
    if (fail) throw new Error("devdesk isn't connected");
    return { [paths[0]]: [paths[0]] };
  });
  const q = { ...here("/srv/a.md"), machine: "devdesk" };
  // The link is drawn again every second; the waits between the calls made.
  const waits = [];
  const drawnFor = async (seconds) => {
    for (let i = 0; i < seconds; i++) {
      const before = r.calls.length;
      r.l.locate(q);
      await r.gather();
      if (r.calls.length > before && r.asked.length > 1) waits.push(r.asked.at(-1) - r.asked.at(-2));
      r.tick(1000);
    }
  };
  await drawnFor(20 * 60);
  assert.deepEqual(waits.slice(0, 7), [1, 2, 4, 8, 16, 30, 30].map((n) => n * FAILED_MS));
  assert.ok(waits.every((w) => w <= MOST_MISSING_MS), `${waits}`);
  // It answers once, then fails again: back to the first wait.
  const answered = r.calls.length;
  fail = false;
  await drawnFor(MOST_MISSING_MS / 1000 + 1);
  assert.equal(r.calls.length, answered + 1);
  fail = true;
  waits.length = 0;
  await drawnFor((FOUND_MS + FAILED_MS) / 1000 + 1);
  assert.deepEqual(waits.slice(0, 2), [FOUND_MS, FAILED_MS]);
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

test("a link watching is told of new lines that name its file, until it stops; one found isn't", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, p === "/srv/shop/found.md" ? [p] : []])));
  const plan = here("/srv/shop/docs/plan.md");
  const found = here("/srv/shop/found.md");
  const unasked = here("/srv/shop/NOTES.md");
  r.l.locate(plan);
  r.l.locate(found);
  await r.gather();
  const told = [];
  const stop = r.l.watch(() => plan, () => told.push("plan"));
  r.l.watch(() => found, () => told.push("found"));
  r.l.watch(() => unasked, () => told.push("notes"));
  r.l.watch(() => null, () => told.push("none"));
  r.l.changed("ran the tests: 12 passed");
  assert.deepEqual(told, []);
  // Its name, anywhere in the new lines (a Write's path, a command, output).
  r.l.changed('{"file_path":"/srv/shop/docs/plan.md"} {"command":"cat > found.md"} NOTES.md');
  assert.deepEqual(told, ["plan", "notes"]);
  stop();
  r.l.changed("plan.md");
  assert.deepEqual(told, ["plan", "notes"]);
});

test("over a busy stretch, missing files are looked for only when named, less often each time", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, []])));
  const places = ["/srv/review", "/srv/shop"];
  const links = Array.from({ length: 50 }, (_, i) => rel(`/srv/shop/f${i}.rs`, `f${i}.rs`, places));
  for (const q of links) { r.l.locate(q); r.l.watch(() => q, () => r.l.locate(q)); }
  await r.gather();
  assert.deepEqual(r.calls.map((c) => [c[1].length, c[2].length]), [[0, 50], [2, 50]]);
  const at = [];
  const busy = async (seconds, text) => {
    for (let s = 0; s < seconds; s++) {
      r.tick(1000);
      const before = r.calls.length;
      r.l.changed(text);
      await r.gather();
      for (const c of r.calls.slice(before)) at.push([r.seconds(), c[1].length ? "search" : "here", c[2]]);
    }
  };
  // Five minutes of a line a second that names none of them: no calls.
  await busy(300, "compiling…");
  assert.deepEqual(at, []);
  // Five minutes of a line a second naming one: it backs off, the others
  // aren't asked about.
  await busy(300, "edited f7.rs");
  // From t = 301 s, each wait twice the last: the direct check at 301, 303,
  // 307, 315, 331, 363, 427 and 555 s; the search at 301, 331, 391 and 511 s.
  assert.deepEqual(at.map(([s, kind]) => [s, kind]), [
    [301, "here"], [301, "search"], [303, "here"], [307, "here"], [315, "here"], [331, "here"], [331, "search"],
    [363, "here"], [391, "search"], [427, "here"], [511, "search"], [555, "here"],
  ]);
  assert.ok(at.every(([, , paths]) => paths.length === 1 && paths[0].includes("f7.rs")));
});

test("a file named while it's taken as missing is checked again when that ends, once", async () => {
  const there = new Set();
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, there.has(p) ? [p] : []])));
  const plan = here("/srv/shop/docs/plan.md");
  const seen = [];
  const look = () => r.l.locate(plan).then((w) => seen.push(w));
  look();
  r.l.watch(() => plan, look);
  await r.pass(GATHER_MS);
  assert.deepEqual(seen, [{ missing: true }]);
  // Written half-way through the second it's taken as missing, and named
  // by lines then and after: nothing is asked until that second ends.
  await r.pass(HERE_MISSING_MS / 2);
  there.add(plan.full);
  for (let i = 0; i < 5; i++) r.l.changed("File created successfully at: /srv/shop/docs/plan.md");
  await r.pass(HERE_MISSING_MS / 4);
  assert.equal(r.calls.length, 1);
  // One check waits, however many lines named it.
  assert.equal(r.timers.filter((x) => x.ms !== ASK_LIMIT_MS).length, 1);
  // Then once, with no line since, and it's found.
  await r.pass(HERE_MISSING_MS);
  assert.equal(r.calls.length, 2);
  assert.deepEqual(seen.at(-1), { at: plan.full });
  await r.pass(MOST_MISSING_MS);
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.timers.filter((x) => x.ms !== ASK_LIMIT_MS), []);
});

test("a file named while it's being asked about is checked again after that answer", async () => {
  const there = new Set();
  const held = [];
  const r = rig((m, where, paths) => new Promise((go) => held.push(() => go(Object.fromEntries(paths.map((p) => [p, there.has(p) ? [p] : []]))))));
  const plan = here("/srv/shop/docs/plan.md");
  const look = () => r.l.locate(plan);
  look();
  r.l.watch(() => plan, look);
  await r.pass(GATHER_MS);
  // Asked, and written before the line naming it comes, after the machine
  // looked: the answer says missing.
  r.l.changed("Wrote /srv/shop/docs/plan.md");
  held.shift()();
  there.add(plan.full);
  await r.pass(0);
  assert.deepEqual(r.l.known(plan), { missing: true });
  await r.pass(HERE_MISSING_MS + GATHER_MS);
  held.shift()();
  await r.pass(0);
  assert.deepEqual(r.l.known(plan), { at: plan.full });
  assert.equal(r.calls.length, 2);
});

test("a file named again while the check for its first naming is asked is checked again after", async () => {
  const there = new Set();
  const held = [];
  const r = rig((m, where, paths) => new Promise((go) => held.push(() => go(Object.fromEntries(paths.map((p) => [p, there.has(p) ? [p] : []]))))));
  const plan = here("/srv/shop/docs/plan.md");
  const look = () => r.l.locate(plan);
  look();
  r.l.watch(() => plan, look);
  await r.pass(GATHER_MS);
  held.shift()();
  await r.pass(HERE_MISSING_MS / 2);
  r.l.changed("I'll write plan.md");
  // Its answer ends: asked again (the second call), and while that's
  // asked, the agent writes it and says so; the machine had looked.
  await r.pass(HERE_MISSING_MS / 2 + GATHER_MS);
  assert.equal(r.calls.length, 2);
  r.l.changed("Wrote plan.md");
  held.shift()();
  there.add(plan.full);
  await r.pass(0);
  assert.deepEqual(r.l.known(plan), { missing: true });
  // So it's checked again when that answer ends (kept 2 s, the second miss).
  await r.pass(2 * HERE_MISSING_MS + GATHER_MS);
  assert.equal(r.calls.length, 3);
  held.shift()();
  await r.pass(0);
  assert.deepEqual(r.l.known(plan), { at: plan.full });
});

test("a file named while no link watched it is checked again when one does", async () => {
  const there = new Set();
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, there.has(p) ? [p] : []])));
  const plan = here("/srv/shop/db/migration.sql");
  const look = () => r.l.locate(plan);
  look();
  const stop = r.l.watch(() => plan, look);
  await r.pass(GATHER_MS);
  // Off screen: the agent writes it and says so.
  stop();
  there.add(plan.full);
  r.l.changed("File created successfully at: /srv/shop/db/migration.sql");
  await r.pass(HERE_MISSING_MS / 4);
  assert.equal(r.calls.length, 1);
  // Drawn again while it's still taken as missing: checked when that ends.
  look();
  r.l.watch(() => plan, look);
  await r.pass(0);
  assert.equal(r.calls.length, 1);
  await r.pass(HERE_MISSING_MS + GATHER_MS);
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.l.known(plan), { at: plan.full });
});

test("new lines cost a look per link watching a file they name, not one per link for each file", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, []])));
  let asked = 0;
  const links = Array.from({ length: 400 }, (_, i) => here(`/srv/shop/f${i}.rs`));
  for (const q of links) {
    const question = () => { asked += 1; return q; };
    const look = () => r.l.locate(question());
    look();
    r.l.watch(question, look);
  }
  await r.pass(GATHER_MS);
  asked = 0;
  // One batch naming every one of them, and the checks it leads to.
  r.l.changed(links.map((q) => q.full).join("\n"));
  await r.pass(HERE_MISSING_MS + GATHER_MS);
  // Each asked again when its answer ended, 200 a call.
  assert.equal(r.calls.length, 4);
  assert.ok(asked <= 6 * links.length, `${asked} looks`);
  // A batch naming none of them asks none.
  asked = 0;
  r.l.changed("compiling…");
  assert.equal(asked, 0);
});

test("files off screen are remembered up to a bound, the least recently drawn dropped first; every link drawn is", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, []])));
  const f = (name) => here(`/srv/shop/${name}`);
  const watched = (q) => { r.l.locate(q); return r.l.watch(() => q, () => r.l.locate(q)); };
  watched(f("DRAWN.md"));
  watched(f("FIRST.md"))();
  for (let i = 0; i < MOST_OFF_SCREEN - 1; i++) watched(f(`off${i}.rs`))();
  // off0 drawn again and gone again: now the most recently drawn.
  watched(f("off0.rs"))();
  // Two more off screen: FIRST and off1 are forgotten.
  watched(f("LAST.md"))();
  watched(f("LAST2.md"))();
  // More links drawn at once than answers are kept: each is still told.
  for (let i = 0; i <= MOST_KEPT; i++) watched(f(`drawn${i}.rs`));
  await r.pass(GATHER_MS);
  const before = r.calls.length;
  r.l.changed(`FIRST.md off0.rs off1.rs DRAWN.md drawn${MOST_KEPT}.rs`);
  await r.pass(HERE_MISSING_MS / 4);
  for (const name of ["FIRST.md", "off0.rs", "off1.rs"]) r.l.watch(() => f(name), () => r.l.locate(f(name)));
  await r.pass(HERE_MISSING_MS + GATHER_MS);
  const paths = r.calls.slice(before).flatMap((c) => c[2]).sort();
  assert.deepEqual(paths, ["/srv/shop/DRAWN.md", `/srv/shop/drawn${MOST_KEPT}.rs`, "/srv/shop/off0.rs"]);
});

test("a link with several files to choose from isn't asked again when its name comes", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, where.length ? ["/srv/a/x.rs", "/srv/b/x.rs"] : []])));
  const q = rel("/srv/shop/x.rs", "x.rs", ["/srv/a", "/srv/b"]);
  let told = 0;
  r.l.locate(q);
  r.l.watch(() => q, () => { told += 1; r.l.locate(q); });
  await r.pass(2 * GATHER_MS);
  assert.deepEqual(r.l.known(q), { choices: ["/srv/a/x.rs", "/srv/b/x.rs"] });
  r.l.changed("edited x.rs");
  await r.pass(MISSING_MS);
  assert.equal(told, 0);
});

test("a file named when its search has ended is searched for at once, and checked where it says when that ends", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, []])));
  const q = rel("/srv/shop/docs/plan.md", "docs/plan.md", ["/srv/shop"]);
  r.l.locate(q);
  r.l.watch(() => q, () => r.l.locate(q));
  await r.pass(2 * GATHER_MS);
  // Clicked again and again: where it says is kept missing 32 s now, the
  // search still 15 s from the first.
  for (let i = 0; i < 5; i++) { r.l.locate(q, { freshHere: true }); await r.pass(GATHER_MS); }
  await r.pass(MISSING_MS);
  const before = r.calls.length;
  const start = r.asked.at(-1);
  r.l.changed("plan.md");
  await r.pass(GATHER_MS);
  assert.deepEqual(r.calls.slice(before).map((c) => c[1].length ? "search" : "here"), ["search"]);
  await r.pass(32 * HERE_MISSING_MS);
  assert.deepEqual(r.calls.slice(before).map((c) => c[1].length ? "search" : "here"), ["search", "here"]);
  assert.ok(r.asked.at(-1) > start);
});

test("a check waiting when everything is forgotten doesn't happen", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, []])));
  const plan = here("/srv/shop/docs/plan.md");
  r.l.locate(plan);
  r.l.watch(() => plan, () => r.l.locate(plan));
  await r.pass(GATHER_MS);
  r.l.changed("plan.md");
  r.l.forget();
  await r.pass(MOST_MISSING_MS);
  assert.equal(r.calls.length, 1);
});

test("one found by the search only is checked again when the search's answer ends", async () => {
  const there = new Set();
  const places = ["/srv/review", "/srv/shop"];
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, where.length ? [...there].filter((f) => f.endsWith(`/${p}`)) : []])));
  const q = rel("/srv/shop/docs/plan.md", "docs/plan.md", places);
  const seen = [];
  const look = () => r.l.locate(q).then((w) => seen.push(w));
  look();
  r.l.watch(() => q, look);
  await r.pass(GATHER_MS * 2);
  assert.deepEqual(seen, [{ missing: true }]);
  // The agent writes it in another of its folders, and says so once.
  there.add("/srv/review/docs/plan.md");
  r.l.changed("Wrote /srv/review/docs/plan.md");
  await r.pass(MISSING_MS + GATHER_MS * 2);
  assert.deepEqual(seen.at(-1), { at: "/srv/review/docs/plan.md" });
  // Where it says when that answer ends (asked 40 ms in, kept 1 s); the
  // search when its own does (asked 80 ms in, kept 15 s), after where it
  // says again.
  const kinds = r.calls.map((c) => (c[1].length ? "search" : "here"));
  assert.deepEqual(kinds.map((k, i) => [r.asked[i], k]), [
    [GATHER_MS, "here"], [2 * GATHER_MS, "search"],
    [GATHER_MS + HERE_MISSING_MS + GATHER_MS, "here"],
    [2 * GATHER_MS + MISSING_MS + GATHER_MS, "here"], [2 * GATHER_MS + MISSING_MS + 2 * GATHER_MS, "search"],
  ]);
});

test("a machine has at most so many paths waiting for a search; the rest aren't searched for", async () => {
  // Where each says answers at once; the searches only when let go.
  const held = [];
  const r = rig((m, where, paths) => (where.length
    ? new Promise((go) => held.push(() => go(Object.fromEntries(paths.map((p) => [p, []])))))
    : Object.fromEntries(paths.map((p) => [p, []]))));
  const places = ["/srv/shop"];
  const answers = Array.from({ length: 2000 }, (_, i) => r.l.locate(rel(`/srv/shop/f${i}.rs`, `f${i}.rs`, places)));
  const other = r.l.locate(rel("/srv/shop/g.rs", "g.rs", places, "devdesk"));
  await r.pass(ASK_LIMIT_MS / 2);
  // Where each says is answered before the first search starts: 400 wait
  // for it (200 being asked, then 200), the rest are unchecked. Another
  // machine has its own.
  const searches = () => r.calls.filter((c) => c[1].length);
  assert.deepEqual(searches().map((c) => [c[0], c[2].length]), [[null, MOST_PATHS], ["devdesk", 1]]);
  assert.equal(MOST_SEARCHES_WAITING, 2 * MOST_PATHS);
  for (;;) {
    const go = held.shift();
    if (!go) break;
    go();
    await r.pass(GATHER_MS);
  }
  assert.deepEqual(searches().map((c) => [c[0], c[2].length]), [[null, MOST_PATHS], ["devdesk", 1], [null, MOST_PATHS]]);
  const said = await Promise.all(answers);
  assert.equal(said.filter((w) => w.missing).length, MOST_SEARCHES_WAITING);
  assert.equal(said.filter((w) => w.unknown).length, 2000 - MOST_SEARCHES_WAITING);
  assert.deepEqual(await other, { missing: true });
  // Not kept: asked again later, they're searched for.
  const again = r.l.locate(rel("/srv/shop/f1999.rs", "f1999.rs", places));
  await r.pass(3 * GATHER_MS);
  held.shift()();
  assert.deepEqual(await again, { missing: true });
});

test("only a message's first links are checked", () => {
  const link = (i) => ({ type: "link", url: `f${i}.md`, children: [{ type: "text", value: `f${i}.md` }] });
  const tree = { type: "root", children: [{ type: "paragraph", children: Array.from({ length: MOST_CHECKED_PER_MESSAGE + 2 }, (_, i) => link(i)) }] };
  tree.children[0].children[3].data = { hProperties: { dataPath: "f3.md" } };
  markUnchecked(tree);
  const marks = tree.children[0].children.map((n) => Boolean(n.data?.hProperties?.dataUnchecked));
  assert.deepEqual(marks, [...Array(MOST_CHECKED_PER_MESSAGE).fill(false), true, true]);
  // What a link already had is kept.
  assert.deepEqual(tree.children[0].children[3].data, { hProperties: { dataPath: "f3.md" } });
  assert.equal(questionOf({ machine: null, folder: "/srv/shop", places: [], path: "f.md", checked: false }), null);
});

test("a missing answer is kept longer each time it's asked again, up to a limit", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, []])));
  const q = here("/srv/a.md");
  const ask = async () => { r.l.locate(q); await r.gather(); };
  await ask();
  let lifetime = HERE_MISSING_MS;
  for (let i = 0; i < 12; i++) {
    const calls = r.calls.length;
    r.tick(lifetime - 1);
    await ask();
    assert.equal(r.calls.length, calls, `still current after ${lifetime - 1} ms`);
    r.tick(1);
    await ask();
    assert.equal(r.calls.length, calls + 1, `asked again after ${lifetime} ms`);
    lifetime = Math.min(lifetime * 2, MOST_MISSING_MS);
  }
  assert.equal(lifetime, MOST_MISSING_MS);
  // Found, then missing again: back to the start.
  const r2 = rig((m, w, paths) => ({ [paths[0]]: r2.there ? [paths[0]] : [] }));
  r2.there = false;
  for (const there of [false, false, true, false]) {
    r2.there = there;
    r2.tick(FOUND_MS);
    r2.l.locate(q);
    await r2.gather();
  }
  const calls = r2.calls.length;
  r2.tick(HERE_MISSING_MS);
  r2.l.locate(q);
  await r2.gather();
  assert.equal(r2.calls.length, calls + 1);
});

test("a search is kept missing longer than the direct check, and backs off too", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, []])));
  const q = rel("/srv/shop/x.rs", "x.rs", ["/srv/shop"]);
  r.l.locate(q);
  await r.gather();
  const searches = () => r.calls.filter((c) => c[1].length).length;
  r.tick(MISSING_MS - 1);
  r.l.locate(q);
  await r.gather();
  assert.equal(searches(), 1);
  r.tick(1);
  r.l.locate(q);
  await r.gather();
  assert.equal(searches(), 2);
  r.tick(MISSING_MS);
  r.l.locate(q);
  await r.gather();
  assert.equal(searches(), 2);
  r.tick(MISSING_MS);
  r.l.locate(q);
  await r.gather();
  assert.equal(searches(), 3);
});

test("only the direct check is asked again when asked to", async () => {
  let there = [];
  const r = rig((m, where, paths) => (where.length ? { "plan.md": ["/srv/r7/plan.md"] } : { [paths[0]]: there }));
  const q = rel("/srv/shop/plan.md", "plan.md", ["/srv/r7", "/srv/shop"]);
  r.l.locate(q);
  await r.gather();
  assert.deepEqual(r.l.known(q), { at: "/srv/r7/plan.md" });
  there = ["/srv/shop/plan.md"];
  const now = r.l.locate(q, { freshHere: true });
  await r.gather();
  assert.deepEqual(await now, { at: "/srv/shop/plan.md" });
  assert.deepEqual(r.calls.map((c) => c[1].length), [0, 2, 0]);
  // Still not there: the search's current answer.
  there = [];
  const again = r.l.locate(q, { freshHere: true });
  await r.gather();
  assert.deepEqual(await again, { at: "/srv/r7/plan.md" });
  assert.deepEqual(r.calls.map((c) => c[1].length), [0, 2, 0, 0]);
});

test("a machine has one search at a time, whatever the folders", async () => {
  const replies = [];
  const r = rig((m, where, paths) => (where.length
    ? new Promise((done) => { replies.push(() => done(Object.fromEntries(paths.map((p) => [p, []])))); })
    : Object.fromEntries(paths.map((p) => [p, []]))));
  r.l.locate(rel("/srv/a/x.rs", "x.rs", ["/srv/a"]));
  r.l.locate(rel("/srv/b/y.rs", "y.rs", ["/srv/b"]));
  await r.gather();
  assert.equal(r.calls.filter((c) => c[1].length).length, 1);
  replies.shift()();
  await r.gather();
  assert.deepEqual(r.calls.filter((c) => c[1].length).map((c) => c[1]), [["/srv/a"], ["/srv/b"]]);
  replies.shift()();
});

test("a relative path with nowhere to look isn't searched for", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, []])));
  const got = r.l.locate(rel("/srv/shop/x.rs", "x.rs", []));
  await r.gather();
  assert.deepEqual(await got, { missing: true });
  assert.equal(r.calls.length, 1);
});

test("a question that comes while a full call waits joins the next one", async () => {
  const replies = {};
  const r = rig((m, where, paths) => (paths.includes("/srv/block.md") || paths.includes("/srv/f0.md")
    ? new Promise((done) => { replies[paths[0]] = () => done({}); })
    : Object.fromEntries(paths.map((p) => [p, [p]]))));
  r.l.locate(here("/srv/block.md"));
  await r.gather();
  // A full call and the one after it, both waiting behind the first.
  for (let i = 0; i <= MOST_PATHS; i++) r.l.locate(here(`/srv/f${i}.md`));
  await r.gather();
  // The full one starts; the one after it still waits, and takes more.
  replies["/srv/block.md"]();
  await r.gather();
  r.l.locate(here("/srv/late.md"));
  await r.gather();
  replies["/srv/f0.md"]();
  await r.gather();
  assert.deepEqual(r.calls.map((c) => c[2].length), [1, MOST_PATHS, 2]);
});

test("what's kept is bounded, the least recently answered dropped first", async () => {
  const r = rig((m, where, paths) => Object.fromEntries(paths.map((p) => [p, [p]])));
  const ask = async (n) => { for (let i = 0; i < n.length; i++) r.l.locate(here(n[i])); await r.gather(); };
  const names = Array.from({ length: MOST_KEPT }, (_, i) => `/srv/f${i}.md`);
  await ask(names);
  // The first answered again (it had gone old): now the newest.
  r.tick(FOUND_MS);
  await ask([names[0]]);
  await ask(["/srv/one-more.md"]);
  assert.deepEqual(r.l.known(here(names[0])), { at: names[0] });
  assert.equal(r.l.known(here(names[1])), null);
  assert.deepEqual(r.l.known(here("/srv/one-more.md")), { at: "/srv/one-more.md" });
});

test("the sets of folders remembered are bounded, and forgotten with the rest", async () => {
  const r = rig((m, where, paths) => (where.length ? { "x.rs": [`${where[0]}/x.rs`] } : { [paths[0]]: [] }));
  const inSet = (i) => rel("/srv/shop/x.rs", "x.rs", [`/srv/set${i}`]);
  // With the direct checks' own (empty) set, one more than are remembered.
  for (let i = 0; i < MOST_FOLDER_SETS; i++) { r.l.locate(inSet(i)); await r.gather(); }
  assert.deepEqual(r.l.known(inSet(MOST_FOLDER_SETS - 1)), { at: `/srv/set${MOST_FOLDER_SETS - 1}/x.rs` });
  assert.deepEqual(r.l.known(inSet(1)), { at: "/srv/set1/x.rs" });
  // The oldest set's number is gone, and with it what was found there.
  assert.equal(r.l.known(inSet(0)), null);
  r.l.forget();
  assert.equal(r.l.known(inSet(1)), null);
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
