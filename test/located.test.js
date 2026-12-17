import { test } from "node:test";
import assert from "node:assert/strict";
import { locator, placeOf, GATHER_MS, FOUND_MS, MISSING_MS, FAILED_MS } from "../src/lib/located.js";

test("what a lookup says of a path", () => {
  assert.deepEqual(placeOf(["/srv/a.md"]), { at: "/srv/a.md" });
  assert.deepEqual(placeOf(["/srv/a/x.rs", "/srv/b/x.rs"]), { choices: ["/srv/a/x.rs", "/srv/b/x.rs"] });
  assert.deepEqual(placeOf([]), { missing: true });
  assert.deepEqual(placeOf(undefined), { missing: true });
  assert.deepEqual(placeOf("nope"), { missing: true });
});

// A locator on a clock the test moves, its gathering run by hand.
function rig(answer) {
  let t = 1000;
  const timers = [];
  const calls = [];
  const lookUp = async (...args) => { calls.push(args); return answer(...args); };
  const l = locator(lookUp, { now: () => t, later: (f, ms) => { assert.equal(ms, GATHER_MS); timers.push(f); } });
  const flush = async () => { while (timers.length) await timers.shift()(); };
  return { l, calls, flush, tick: (ms) => { t += ms; } };
}

test("the links drawn together are looked up in one call, each answered", async () => {
  const r = rig((m, base, places) => (places.length ? { "util.rs": ["/a/util.rs", "/b/util.rs"] } : { "NOTES.md": ["/srv/shop/NOTES.md"] }));
  const places = ["/srv/review", "/srv/shop"];
  const a = r.l.locate("devdesk", "/srv/shop", places, "NOTES.md");
  const b = r.l.locate("devdesk", "/srv/shop", places, "util.rs");
  const c = r.l.locate("devdesk", "/srv/shop", places, "gone.md");
  const d = r.l.locate("devdesk", "/srv/shop", places, "NOTES.md");
  await r.flush();
  // Where they're said to be first, then the folders for those not there.
  assert.deepEqual(r.calls, [
    ["devdesk", "/srv/shop", [], ["NOTES.md", "util.rs", "gone.md"]],
    ["devdesk", "/srv/shop", places, ["util.rs", "gone.md"]],
  ]);
  assert.deepEqual(await a, { at: "/srv/shop/NOTES.md" });
  assert.deepEqual(await b, { choices: ["/a/util.rs", "/b/util.rs"] });
  assert.deepEqual(await c, { missing: true });
  assert.deepEqual(await d, { at: "/srv/shop/NOTES.md" });
});

test("a full path, or a relative one found in the session's folder, isn't looked for further", async () => {
  const r = rig((m, b, places, paths) => (places.length ? { "b/x.rs": ["/srv/r/b/x.rs"] } : { "a.md": ["/srv/a.md"] }));
  const a = r.l.locate(null, "/srv", ["/srv/r"], "a.md");
  const full = r.l.locate(null, "/srv", ["/srv/r"], "/srv/gone.md");
  const b = r.l.locate(null, "/srv", ["/srv/r"], "b/x.rs");
  await r.flush();
  assert.deepEqual(r.calls.map((c) => c[3]), [["a.md", "/srv/gone.md", "b/x.rs"], ["b/x.rs"]]);
  assert.deepEqual(await a, { at: "/srv/a.md" });
  assert.deepEqual(await full, { missing: true });
  assert.deepEqual(await b, { at: "/srv/r/b/x.rs" });
  // Nothing found on the first look and nowhere else to look: one call.
  const r2 = rig(() => ({}));
  const c = r2.l.locate(null, "/srv", [], "c.md");
  await r2.flush();
  assert.equal(r2.calls.length, 1);
  assert.deepEqual(await c, { missing: true });
});

test("another machine, folder or set of folders is its own lookup", async () => {
  const r = rig(() => ({}));
  r.l.locate(null, "/srv/shop", [], "a.md");
  r.l.locate("devdesk", "/srv/shop", [], "a.md");
  r.l.locate("devdesk", "/srv/other", [], "a.md");
  r.l.locate("devdesk", "/srv/other", ["/srv/x"], "a.md");
  await r.flush();
  // The last also looks in its folder, a second call.
  assert.deepEqual(r.calls.map((c) => [c[0], c[1], c[2]]), [
    [null, "/srv/shop", []], ["devdesk", "/srv/shop", []], ["devdesk", "/srv/other", []],
    ["devdesk", "/srv/other", []], ["devdesk", "/srv/other", ["/srv/x"]],
  ]);
});

test("what's learned is kept: a file found for minutes, one missing briefly", async () => {
  const r = rig((m, b, p, paths) => (paths.includes("here.md") ? { "here.md": ["/srv/here.md"] } : {}));
  r.l.locate(null, "/srv", [], "here.md");
  r.l.locate(null, "/srv", [], "gone.md");
  await r.flush();
  assert.deepEqual(r.l.known(null, "/srv", [], "here.md"), { at: "/srv/here.md" });
  assert.deepEqual(r.l.known(null, "/srv", [], "gone.md"), { missing: true });
  assert.equal(r.l.known(null, "/srv", [], "never.md"), null);
  // Known: answered without asking the machine again.
  assert.deepEqual(await r.l.locate(null, "/srv", [], "here.md"), { at: "/srv/here.md" });
  assert.equal(r.calls.length, 1);
  r.tick(MISSING_MS);
  assert.equal(r.l.known(null, "/srv", [], "gone.md"), null);
  assert.ok(r.l.known(null, "/srv", [], "here.md"));
  r.tick(FOUND_MS - MISSING_MS);
  assert.equal(r.l.known(null, "/srv", [], "here.md"), null);
  r.l.locate(null, "/srv", [], "here.md");
  await r.flush();
  assert.equal(r.calls.length, 2);
  r.l.forget();
  assert.equal(r.l.known(null, "/srv", [], "here.md"), null);
});

test("a machine that doesn't answer leaves the links as they are, and is asked again soon", async () => {
  let fail = true;
  const r = rig(() => { if (fail) throw new Error("devdesk isn't connected"); return { "a.md": ["/srv/a.md"] }; });
  const a = r.l.locate("devdesk", "/srv", [], "a.md");
  await r.flush();
  assert.deepEqual(await a, { unknown: true });
  fail = false;
  r.tick(FAILED_MS);
  const again = r.l.locate("devdesk", "/srv", [], "a.md");
  await r.flush();
  assert.deepEqual(await again, { at: "/srv/a.md" });
  // An answer that isn't one (an older Sheepy's machine side): unknown too.
  const odd = rig(() => null);
  const b = odd.l.locate(null, "/srv", [], "b.md");
  await odd.flush();
  assert.deepEqual(await b, { unknown: true });
});
