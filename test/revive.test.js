import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openSessions, observe, markClosing, closeFailed, missing, holderStale, settle, toReopen, fromMemory, applied, recordAt,
  KEEP_MS, GRACE_MS, SEEN_EVERY_MS, HOLDER_FRESH_MS, CLOSE_MS,
} from "../src/lib/revive.js";

const live = (address, extra = {}) => ({ address, state: "live", agent: "claude", title: "", labels: {}, foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, ...extra });

test("open sessions by their conversation: a helper's, a log's, or discovery's", () => {
  const terms = [
    live("devdesk/t2", { helper: { session: "s-helper" }, title: "Fix checkout", labels: { "sheepy.group": "Shop" } }),
    live("t3", { title: "Tune cache" }),
    live("t4", { foreground: { name: "claude", pid: 40, cwd: "/srv/api" } }),
    live("t5", { foreground: { name: "zsh", pid: 50 } }),
    { address: "t6", state: "exited" },
  ];
  const got = openSessions(terms, { t3: "/h/.claude/projects/-srv/0412402d-2239-43de-b2a4-2e360538da88.jsonl" },
    { "": [{ session: "s-found", pid: 41, ancestors: [40] }] }, 1000);
  assert.deepEqual(Object.keys(got).sort(), ["0412402d-2239-43de-b2a4-2e360538da88", "s-found", "s-helper"]);
  assert.deepEqual(got["s-helper"], { session: "s-helper", machine: "devdesk", agent: "claude", address: "devdesk/t2", cwd: "/srv/shop", title: "Fix checkout", group: "Shop", seen: 1000 });
  assert.equal(got["s-found"].cwd, "/srv/api");
  assert.equal(got["s-found"].title, null);
});

test("a fork isn't the session it came from until it has its own id", () => {
  const orig = "0412402d-2239-43de-b2a4-2e360538da88";
  const log = { t8: `/h/.claude/projects/-srv/${orig}.jsonl` };
  const unused = live("t8", { helper: { session: null, fork: orig } });
  assert.deepEqual(openSessions([unused], log), {}, "before its first message: not the original, not anything");
  assert.deepEqual(openSessions([live("t8", { helper: { session: orig, fork: orig } })], log), {});
  const own = openSessions([live("t8", { helper: { session: "s-new", fork: orig } })], log);
  assert.deepEqual(Object.keys(own), ["s-new"], "once it has its own id, that one");
});

const NOW = 10_000_000;
const rec = (session, extra = {}) => ({
  session, machine: "devdesk", agent: "claude", address: `devdesk/${session}`, cwd: "/srv/shop", title: "Fix checkout",
  group: null, state: "open", why: "started", holder: "H1", seen: NOW, changed: NOW - 1000, ...extra,
});
const byId = (...rs) => Object.fromEntries(rs.map((r) => [r.session, r]));
const opened = (session, extra = {}) => ({ session, machine: "devdesk", agent: "claude", address: `devdesk/${session}`, cwd: "/srv/shop", title: "Fix checkout", group: null, seen: NOW, ...extra });
const holders = { devdesk: { id: "H1", at: NOW - 1000 } };
const states = (changes) => changes.map((c) => `${c.record.session}:${c.from}->${c.record.state}`);

test("observe: a new session is recorded once its machine's holder is known, with it", () => {
  const open = { a: opened("a") };
  assert.deepEqual(observe({}, open, {}, NOW), [], "no holder known: not yet");
  assert.deepEqual(observe({}, open, { devdesk: { id: "H1", at: NOW - HOLDER_FRESH_MS - 1 } }, NOW), [], "a stale holder isn't trusted");
  const [c] = observe({}, open, holders, NOW);
  assert.equal(c.from, null);
  assert.deepEqual({ ...c.record, changed: 0 }, { ...opened("a"), state: "open", why: "started", holder: "H1", changed: 0 });
  assert.deepEqual(observe({}, { b: opened("b", { machine: null, address: "t1" }) }, holders, NOW), [], "this computer's holder is its own");
  assert.equal(observe({}, { b: opened("b", { machine: null, address: "t1" }) }, { "": { id: "L", at: NOW } }, NOW)[0].record.holder, "L");
});

test("observe: nothing to write while nothing changed; seen written hourly", () => {
  const r = byId(rec("a"));
  assert.deepEqual(observe(r, { a: opened("a") }, holders, NOW + 5000), []);
  assert.deepEqual(observe(r, { a: opened("a") }, {}, NOW + 5000), [], "a holder not known now keeps the one recorded");
  const [c] = observe(r, { a: opened("a") }, holders, NOW + SEEN_EVERY_MS);
  assert.equal(c.record.seen, NOW + SEEN_EVERY_MS);
  assert.equal(c.record.state, "open");
});

test("observe: a session moved, renamed or regrouped is kept current; a name isn't lost to none", () => {
  const r = byId(rec("a"));
  const [c] = observe(r, { a: opened("a", { address: "devdesk/t9", title: null, group: "Shop" }) }, holders, NOW);
  assert.equal(c.record.address, "devdesk/t9");
  assert.equal(c.record.title, "Fix checkout");
  assert.equal(c.record.group, "Shop");
  assert.equal(c.from, "open");
});

test("observe: why a session is open again", () => {
  for (const [state, why] of [["lost", "reopened after a restart"], ["quit", "open again"], ["closed", "open again"]]) {
    const [c] = observe(byId(rec("a", { state, address: "devdesk/old" })), { a: opened("a") }, holders, NOW);
    assert.equal(c.record.state, "open");
    assert.equal(c.record.why, why, state);
    assert.equal(c.from, state);
  }
});

test("observe: a session being closed stays closing while its terminal ends, not past CLOSE_MS", () => {
  const closing = rec("a", { state: "closing", why: "closed in Sheepy", changed: NOW });
  assert.deepEqual(observe(byId(closing), { a: opened("a") }, holders, NOW + 1000), []);
  const [moved] = observe(byId(closing), { a: opened("a", { address: "devdesk/t9" }) }, holders, NOW + 1000);
  assert.equal(moved.record.state, "open", "resumed in another terminal: open");
  const [stuck] = observe(byId(closing), { a: opened("a") }, holders, NOW + CLOSE_MS + 1);
  assert.equal(stuck.record.state, "open");
  assert.equal(stuck.record.why, "its close didn't finish");
});

test("closing in Sheepy, and a close that failed", () => {
  const r = byId(rec("a"), rec("b", { state: "lost" }), rec("c", { state: "closed" }), rec("d"));
  assert.deepEqual(states(markClosing(r, ["devdesk/a", "devdesk/b", "devdesk/c"])), ["a:open->closing", "b:lost->closing"]);
  assert.equal(markClosing(r, "devdesk/a")[0].record.why, "closed in Sheepy");
  const after = applied(r, markClosing(r, ["devdesk/a", "devdesk/b"]), NOW);
  const back = closeFailed(after, ["devdesk/a", "devdesk/d"], "x".repeat(300));
  assert.deepEqual(states(back), ["a:closing->open"]);
  assert.equal(back[0].record.why.length, 200);
  assert.deepEqual(closeFailed(after, []), []);
});

test("missing: open or closing on the machine, not open now, its terminal no longer an agent's, not running elsewhere", () => {
  const r = byId(rec("a"), rec("b", { state: "closing" }), rec("c", { state: "quit" }), rec("d", { machine: null, address: "t4" }),
    rec("e"), rec("f"), rec("g"));
  const got = missing(r, "devdesk", { open: { e: opened("e") }, liveAgents: ["devdesk/f"], elsewhere: ["g"] }, { a: NOW - 50 }, NOW);
  assert.deepEqual(got, { a: NOW - 50, b: NOW }, "since: kept from the last look");
  assert.deepEqual(Object.keys(missing(r, null, {}, {}, NOW)), ["d"]);
  assert.deepEqual(missing({}, "devdesk"), {});
});

test("settle: closed, quit or lost, only after the grace and a holder read after it", () => {
  const r = byId(rec("a"), rec("b", { holder: "H0" }), rec("c", { holder: null }), rec("d", { state: "closing" }));
  const since = { a: NOW, b: NOW, c: NOW, d: NOW };
  const fresh = { id: "H1", at: NOW + GRACE_MS + 1 };
  assert.deepEqual(settle(r, "devdesk", since, fresh, NOW + GRACE_MS - 1), [], "within the grace: nothing");
  assert.deepEqual(states(settle(r, "devdesk", since, { id: "H1", at: NOW + GRACE_MS }, NOW + GRACE_MS)), ["d:closing->closed"],
    "a holder read too early settles only the closed one");
  assert.deepEqual(states(settle(r, "devdesk", since, null, NOW + GRACE_MS)), ["d:closing->closed"], "no holder: only the closed one");
  const got = settle(r, "devdesk", since, fresh, NOW + GRACE_MS + 2);
  assert.deepEqual(states(got), ["a:open->quit", "b:open->lost", "c:open->lost", "d:closing->closed"]);
  assert.match(got[0].record.why, /kept running/);
  assert.match(got[1].record.why, /restarted/);
  assert.deepEqual(settle(r, "other", since, fresh, NOW + GRACE_MS + 2), [], "another machine's: not these");
  assert.deepEqual(settle({}, "devdesk", since, fresh, NOW + GRACE_MS + 2), []);
});

test("settle: a session that ends under the holder from before a herdr-core update quit; it wasn't lost", () => {
  // herdr-core updated: the old holder (H1) keeps its terminals; new ones start under H2.
  const r = byId(rec("a", { holder: "H1" }), rec("b", { holder: "H0" }), rec("c", { holder: "H2" }));
  const since = { a: NOW, b: NOW, c: NOW };
  const after = { id: "H2", live: ["H1", "H2"], at: NOW + GRACE_MS + 1 };
  const got = settle(r, "devdesk", since, after, NOW + GRACE_MS + 2);
  assert.deepEqual(states(got), ["a:open->quit", "b:open->lost", "c:open->quit"]);
  // Without the list (an older answer): the current one only, as before.
  assert.deepEqual(states(settle(r, "devdesk", since, { id: "H2", at: NOW + GRACE_MS + 1 }, NOW + GRACE_MS + 2)),
    ["a:open->lost", "b:open->lost", "c:open->quit"]);
  assert.deepEqual(states(settle(r, "devdesk", since, { id: "H2", live: "H1", at: NOW + GRACE_MS + 1 }, NOW + GRACE_MS + 2)),
    ["a:open->lost", "b:open->lost", "c:open->quit"], "a list that isn't one counts for nothing");
});

test("observe then settle: a session under the holder from before an update keeps it, and is lost when that holder dies", () => {
  // Open under H1. herdr-core is updated: H1 keeps its terminals, H2 is current.
  let r = byId(rec("a", { holder: "H1" }), rec("b", { holder: "H1" }));
  const open = { a: opened("a"), b: opened("b", { address: "devdesk/t9" }) };
  const updated = { devdesk: { id: "H2", live: ["H1", "H2"], at: NOW - 1000 } };
  r = applied(r, observe(r, open, updated, NOW), NOW);
  assert.equal(r.a.holder, "H1", "still in its terminal, under the holder from before");
  assert.equal(r.b.holder, "H2", "in another terminal: under the current one");
  // H1 dies, taking a's terminal: a is missing, and was lost, not quit.
  const later = NOW + 60_000;
  const gone = { devdesk: { id: "H2", live: ["H2"], at: later } };
  r = applied(r, observe(r, { b: opened("b", { address: "devdesk/t9" }) }, gone, later), later);
  const since = missing(r, "devdesk", { open: { b: r.b } }, {}, later);
  assert.deepEqual(Object.keys(since), ["a"]);
  const got = settle(r, "devdesk", since, { ...gone.devdesk, at: later + GRACE_MS + 1 }, later + GRACE_MS + 2);
  assert.deepEqual(states(got), ["a:open->lost"]);
  assert.equal(got[0].record.why, "herdr-core or its machine restarted");
  // Its holder gone but the session still in its terminal (herdr-core
  // started it again under the new one): the new one from then on.
  const back = applied(byId(rec("c", { holder: "H1" })), observe(byId(rec("c", { holder: "H1" })), { c: opened("c") }, gone, later), later);
  assert.equal(back.c.holder, "H2");
  // An answer without the list (an older herdr-core): the current one, as before.
  assert.equal(observe(byId(rec("d", { holder: "H1" })), { d: opened("d") }, holders.devdesk ? { devdesk: { id: "H2", at: NOW - 1000 } } : {}, NOW)[0].record.holder, "H2");
});

test("holderStale: read the holder again once something's been missing the grace and it's older", () => {
  assert.equal(holderStale({}, null, NOW), false);
  assert.equal(holderStale({ a: NOW }, null, NOW + 10), false, "not yet");
  assert.equal(holderStale({ a: NOW }, null, NOW + GRACE_MS), true);
  assert.equal(holderStale({ a: NOW }, { id: "H", at: NOW + GRACE_MS }, NOW + GRACE_MS), true);
  assert.equal(holderStale({ a: NOW }, { id: "H", at: NOW + GRACE_MS + 1 }, NOW + GRACE_MS + 5), false);
});

test("what to reopen: lost on the machine, recent, not tried, not running elsewhere", () => {
  const r = byId(rec("a", { state: "lost" }), rec("b", { state: "quit" }), rec("c", { state: "lost", machine: null }),
    rec("d", { state: "lost" }), rec("e", { state: "lost" }), rec("f", { state: "lost", seen: NOW - KEEP_MS }));
  assert.deepEqual(toReopen(r, "devdesk", { tried: ["d"], elsewhere: ["e"] }, NOW).map((x) => x.session), ["a"]);
  assert.deepEqual(toReopen(r, null, {}, NOW).map((x) => x.session), ["c"]);
  assert.deepEqual(toReopen(null, null), []);
});

test("what Sheepy remembered before records: open, holder unknown; old and broken ones dropped", () => {
  const got = fromMemory({
    s1: { session: "s1", machine: "devdesk", agent: "claude", address: "devdesk/t2", cwd: "/srv/shop", title: "Fix checkout", group: "Shop", seen: NOW },
    old: { session: "old", seen: NOW - KEEP_MS },
    broken: { title: "no session" },
    nul: null,
  }, NOW);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].record, { session: "s1", machine: "devdesk", agent: "claude", address: "devdesk/t2", cwd: "/srv/shop", title: "Fix checkout",
    group: "Shop", state: "open", why: "remembered from before", holder: null, seen: NOW, changed: NOW });
  assert.deepEqual(fromMemory(null), []);
});

test("applied: changed moves only with the state; the same records when nothing changed", () => {
  const r = byId(rec("a"));
  assert.equal(applied(r, []), r);
  const seen = applied(r, [{ record: { ...r.a, seen: NOW + 5 }, from: "open" }], NOW + 5);
  assert.equal(seen.a.changed, NOW - 1000);
  const quit = applied(r, [{ record: { ...r.a, state: "quit" }, from: "open" }], NOW + 5);
  assert.equal(quit.a.changed, NOW + 5);
  assert.equal(recordAt(quit, "devdesk/a").state, "quit");
  assert.equal(recordAt(quit, "nowhere"), null);
});

test("a whole life: started, Sheepy closed, herdr-core restarted: lost and reopened; then quit: stays quit", () => {
  let r = {};
  const step = (changes) => { r = applied(r, changes, NOW); return changes; };
  step(observe(r, { a: opened("a") }, holders, NOW));
  assert.equal(r.a.state, "open");
  // Sheepy starts again later; herdr-core restarted meanwhile (new holder), nothing open.
  let since = missing(r, "devdesk", {}, {}, NOW + 100);
  step(settle(r, "devdesk", since, { id: "H2", at: NOW + 100 + GRACE_MS + 1 }, NOW + 100 + GRACE_MS + 1));
  assert.equal(r.a.state, "lost");
  assert.deepEqual(toReopen(r, "devdesk", {}, NOW).map((x) => x.session), ["a"]);
  step(observe(r, { a: opened("a", { address: "devdesk/n" }) }, { devdesk: { id: "H2", at: NOW } }, NOW));
  assert.equal(r.a.state, "open");
  assert.equal(r.a.holder, "H2");
  // Its agent quits (/exit); herdr-core keeps running.
  since = missing(r, "devdesk", {}, {}, NOW + 200);
  step(settle(r, "devdesk", since, { id: "H2", at: NOW + 200 + GRACE_MS + 1 }, NOW + 200 + GRACE_MS + 1));
  assert.equal(r.a.state, "quit");
  assert.deepEqual(toReopen(r, "devdesk", {}, NOW), []);
});
