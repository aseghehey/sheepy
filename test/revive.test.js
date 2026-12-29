import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openSessions, observe, markClosing, closeFailed, missing, holderStale, settle, toReopen, fromMemory, applied, recordAt,
  KEEP_MS, GRACE_MS, SEEN_EVERY_MS, HOLDER_FRESH_MS, CLOSE_MS,
} from "../src/lib/revive.js";

const live = (address, extra = {}) => ({ address, state: "live", agent: "claude", title: "", labels: {}, foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, ...extra });

test("open sessions by their conversation: a helper's, a log's, or discovery's", () => {
  const terms = [
    live("devhost/t2", { helper: { session: "s-helper" }, title: "Fix checkout", labels: { "sheepy.group": "Shop" } }),
    live("t3", { title: "Tune cache" }),
    live("t4", { foreground: { name: "claude", pid: 40, cwd: "/srv/api" } }),
    live("t5", { foreground: { name: "zsh", pid: 50 } }),
    { address: "t6", state: "exited" },
  ];
  const got = openSessions(terms, { t3: "/h/.claude/projects/-srv/0412402d-2239-43de-b2a4-2e360538da88.jsonl" },
    { "": [{ session: "s-found", pid: 41, ancestors: [40] }] }, 1000);
  assert.deepEqual(Object.keys(got).sort(), ["0412402d-2239-43de-b2a4-2e360538da88", "s-found", "s-helper"]);
  assert.deepEqual(got["s-helper"], { session: "s-helper", machine: "devhost", agent: "claude", address: "devhost/t2", cwd: "/srv/shop", title: "Fix checkout", group: "Shop", seen: 1000 });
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
  session, machine: "devhost", agent: "claude", address: `devhost/${session}`, cwd: "/srv/shop", title: "Fix checkout",
  group: null, state: "open", why: "started", holder: "H1", seen: NOW, changed: NOW - 1000, ...extra,
});
const byId = (...rs) => Object.fromEntries(rs.map((r) => [r.session, r]));
const opened = (session, extra = {}) => ({ session, machine: "devhost", agent: "claude", address: `devhost/${session}`, cwd: "/srv/shop", title: "Fix checkout", group: null, seen: NOW, ...extra });
const holders = { devhost: { id: "H1", at: NOW - 1000 } };
const states = (changes) => changes.map((c) => `${c.record.session}:${c.from}->${c.record.state}`);

test("observe: a new session is recorded once its machine's holder is known, with it", () => {
  const open = { a: opened("a") };
  assert.deepEqual(observe({}, open, {}, NOW), [], "no holder known: not yet");
  assert.deepEqual(observe({}, open, { devhost: { id: "H1", at: NOW - HOLDER_FRESH_MS - 1 } }, NOW), [], "a stale holder isn't trusted");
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
  const [c] = observe(r, { a: opened("a", { address: "devhost/t9", title: null, group: "Shop" }) }, holders, NOW);
  assert.equal(c.record.address, "devhost/t9");
  assert.equal(c.record.title, "Fix checkout");
  assert.equal(c.record.group, "Shop");
  assert.equal(c.from, "open");
});

test("observe: why a session is open again", () => {
  for (const [state, why] of [["lost", "reopened after a restart"], ["quit", "open again"], ["closed", "open again"]]) {
    const [c] = observe(byId(rec("a", { state, address: "devhost/old" })), { a: opened("a") }, holders, NOW);
    assert.equal(c.record.state, "open");
    assert.equal(c.record.why, why, state);
    assert.equal(c.from, state);
  }
});

test("observe: a session being closed stays closing while its terminal ends, not past CLOSE_MS", () => {
  const closing = rec("a", { state: "closing", why: "closed in Sheepy", changed: NOW });
  assert.deepEqual(observe(byId(closing), { a: opened("a") }, holders, NOW + 1000), []);
  const [moved] = observe(byId(closing), { a: opened("a", { address: "devhost/t9" }) }, holders, NOW + 1000);
  assert.equal(moved.record.state, "open", "resumed in another terminal: open");
  const [stuck] = observe(byId(closing), { a: opened("a") }, holders, NOW + CLOSE_MS + 1);
  assert.equal(stuck.record.state, "open");
  assert.equal(stuck.record.why, "its close didn't finish");
});

test("closing in Sheepy, and a close that failed", () => {
  const r = byId(rec("a"), rec("b", { state: "lost" }), rec("c", { state: "closed" }), rec("d"));
  assert.deepEqual(states(markClosing(r, ["devhost/a", "devhost/b", "devhost/c"])), ["a:open->closing", "b:lost->closing"]);
  assert.equal(markClosing(r, "devhost/a")[0].record.why, "closed in Sheepy");
  const after = applied(r, markClosing(r, ["devhost/a", "devhost/b"]), NOW);
  const back = closeFailed(after, ["devhost/a", "devhost/d"], "x".repeat(300));
  assert.deepEqual(states(back), ["a:closing->open"]);
  assert.equal(back[0].record.why.length, 200);
  assert.deepEqual(closeFailed(after, []), []);
});

test("missing: open or closing on the machine, not open now, its terminal no longer an agent's, not running elsewhere", () => {
  const r = byId(rec("a"), rec("b", { state: "closing" }), rec("c", { state: "quit" }), rec("d", { machine: null, address: "t4" }),
    rec("e"), rec("f"), rec("g"));
  const got = missing(r, "devhost", { open: { e: opened("e") }, liveAgents: ["devhost/f"], elsewhere: ["g"] }, { a: NOW - 50 }, NOW);
  assert.deepEqual(got, { a: NOW - 50, b: NOW }, "since: kept from the last look");
  assert.deepEqual(Object.keys(missing(r, null, {}, {}, NOW)), ["d"]);
  assert.deepEqual(missing({}, "devhost"), {});
});

test("settle: closed, quit or lost, only after the grace and a holder read after it", () => {
  const r = byId(rec("a"), rec("b", { holder: "H0" }), rec("c", { holder: null }), rec("d", { state: "closing" }));
  const since = { a: NOW, b: NOW, c: NOW, d: NOW };
  const fresh = { id: "H1", at: NOW + GRACE_MS + 1 };
  assert.deepEqual(settle(r, "devhost", since, fresh, NOW + GRACE_MS - 1), [], "within the grace: nothing");
  assert.deepEqual(states(settle(r, "devhost", since, { id: "H1", at: NOW + GRACE_MS }, NOW + GRACE_MS)), ["d:closing->closed"],
    "a holder read too early settles only the closed one");
  assert.deepEqual(states(settle(r, "devhost", since, null, NOW + GRACE_MS)), ["d:closing->closed"], "no holder: only the closed one");
  const got = settle(r, "devhost", since, fresh, NOW + GRACE_MS + 2);
  assert.deepEqual(states(got), ["a:open->quit", "b:open->lost", "c:open->lost", "d:closing->closed"]);
  assert.match(got[0].record.why, /kept running/);
  assert.match(got[1].record.why, /restarted/);
  assert.deepEqual(settle(r, "other", since, fresh, NOW + GRACE_MS + 2), [], "another machine's: not these");
  assert.deepEqual(settle({}, "devhost", since, fresh, NOW + GRACE_MS + 2), []);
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
  assert.deepEqual(toReopen(r, "devhost", { tried: ["d"], elsewhere: ["e"] }, NOW).map((x) => x.session), ["a"]);
  assert.deepEqual(toReopen(r, null, {}, NOW).map((x) => x.session), ["c"]);
  assert.deepEqual(toReopen(null, null), []);
});

test("what Sheepy remembered before records: open, holder unknown; old and broken ones dropped", () => {
  const got = fromMemory({
    s1: { session: "s1", machine: "devhost", agent: "claude", address: "devhost/t2", cwd: "/srv/shop", title: "Fix checkout", group: "Shop", seen: NOW },
    old: { session: "old", seen: NOW - KEEP_MS },
    broken: { title: "no session" },
    nul: null,
  }, NOW);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].record, { session: "s1", machine: "devhost", agent: "claude", address: "devhost/t2", cwd: "/srv/shop", title: "Fix checkout",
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
  assert.equal(recordAt(quit, "devhost/a").state, "quit");
  assert.equal(recordAt(quit, "nowhere"), null);
});

test("a whole life: started, Sheepy closed, herdr-core restarted: lost and reopened; then quit: stays quit", () => {
  let r = {};
  const step = (changes) => { r = applied(r, changes, NOW); return changes; };
  step(observe(r, { a: opened("a") }, holders, NOW));
  assert.equal(r.a.state, "open");
  // Sheepy starts again later; herdr-core restarted meanwhile (new holder), nothing open.
  let since = missing(r, "devhost", {}, {}, NOW + 100);
  step(settle(r, "devhost", since, { id: "H2", at: NOW + 100 + GRACE_MS + 1 }, NOW + 100 + GRACE_MS + 1));
  assert.equal(r.a.state, "lost");
  assert.deepEqual(toReopen(r, "devhost", {}, NOW).map((x) => x.session), ["a"]);
  step(observe(r, { a: opened("a", { address: "devhost/n" }) }, { devhost: { id: "H2", at: NOW } }, NOW));
  assert.equal(r.a.state, "open");
  assert.equal(r.a.holder, "H2");
  // Its agent quits (/exit); herdr-core keeps running.
  since = missing(r, "devhost", {}, {}, NOW + 200);
  step(settle(r, "devhost", since, { id: "H2", at: NOW + 200 + GRACE_MS + 1 }, NOW + 200 + GRACE_MS + 1));
  assert.equal(r.a.state, "quit");
  assert.deepEqual(toReopen(r, "devhost", {}, NOW), []);
});

test("a reopen that fails for a reason that can clear is tried again after 5 s, 15 s, 30 s, then every minute, for 10 minutes", async () => {
  const { afterFailure, afterSuccess, notDue, nextDue, REOPEN_FOR_MS } = await import("../src/lib/revive.js");
  const why = "Sheepy can't tell whether it's open on vps already (lsof didn't answer in 5 s), so nothing was started: try again in a moment.";
  let t = afterFailure({}, "s1", why, 1000);
  assert.deepEqual(t.s1, { first: 1000, attempts: 1, next: 6000, why });
  assert.deepEqual(notDue(t, 5999), ["s1"], "not due before its time");
  assert.deepEqual(notDue(t, 6000), [], "due then");
  assert.equal(nextDue(t), 6000);
  const waits = [];
  let at = 1000;
  for (let i = 0; i < 20 && t.s1.next != null; i++) {
    waits.push(t.s1.next - at);
    at = t.s1.next;
    t = afterFailure(t, "s1", why, at);
  }
  assert.deepEqual(waits.slice(0, 5), [5000, 15000, 30000, 60000, 60000]);
  assert.ok(at - 1000 <= REOPEN_FOR_MS && at - 1000 > REOPEN_FOR_MS - 60000, `given up at ${at - 1000} ms`);
  assert.equal(t.s1.next, null, "given up: it waits for the person");
  assert.equal(nextDue(t), null);
  assert.deepEqual(notDue(t, at + 1e9), ["s1"], "never tried again on its own");
  // Back: nothing more to try, nothing to list.
  const back = afterSuccess(t, "s1");
  assert.equal(back.s1.back, true);
  assert.equal(back.s1.next, null);
});

test("a reopen that fails for good isn't tried again: it runs outside Sheepy, or it's not a conversation; one open where the sidebar shows it is back", async () => {
  const { afterFailure, mayClear, backAlready } = await import("../src/lib/revive.js");
  for (const why of ["Another copy of it runs on vps already, outside Sheepy, so nothing was started: quit that copy, then resume it again.",
    "It's open in another program's Codex on vps (an editor's, or the Codex app's), so nothing was started.", "not a session id"]) {
    assert.equal(mayClear(why), false, why);
    assert.equal(afterFailure({}, "s1", why, 0).s1.next, null, why);
  }
  const shown = "It's open in Sheepy already: “Fix the cart” on vps, in the sidebar.";
  assert.equal(backAlready(shown), true);
  assert.equal(mayClear(shown), false);
  // A helper nothing shows holds it: its claim may be found stale (its
  // machine's boot, its process gone), so it's tried again meanwhile.
  const unseen = JSON.stringify({ error: { message: "It's open in Sheepy already, but in nothing Sheepy shows: chat helper abcd1234abcd on vps has it", holder: { key: "abcd1234abcd" } } });
  assert.equal(backAlready(unseen), false);
  assert.equal(mayClear(unseen), true);
  assert.equal(mayClear("Sheepy is already continuing this conversation"), true, "another action of Sheepy's on it ends");
});

test("the sessions that couldn't come back yet: by machine, still lost, oldest try first, with why and when", async () => {
  const { afterFailure, afterSuccess, notBack } = await import("../src/lib/revive.js");
  const records = {
    s1: { session: "s1", machine: "vps", state: "lost", title: "Fix checkout" },
    s2: { session: "s2", machine: "vps", state: "lost", title: "Tune cache" },
    s3: { session: "s3", machine: null, state: "lost" },
    s4: { session: "s4", machine: "vps", state: "open" },
    s5: { session: "s5", machine: "vps", state: "lost" },
  };
  let t = afterFailure({}, "s2", "busy", 100);
  t = afterFailure(t, "s1", "busy", 200);
  t = afterFailure(t, "s3", "busy", 300);
  t = afterFailure(t, "s4", "busy", 400);
  t = afterSuccess(afterFailure(t, "s5", "busy", 50), "s5");
  assert.deepEqual(notBack(records, t, "vps").map((x) => [x.record.session, x.why, x.next]), [["s2", "busy", 5100], ["s1", "busy", 5200]],
    "s4 runs again, s5 came back, s3 is this computer's");
  assert.deepEqual(notBack(records, t, null).map((x) => x.record.session), ["s3"]);
  assert.deepEqual(notBack(null, t, "vps"), []);
});

test("a session that runs again has its tries forgotten: lost again later, it's reopened afresh", async () => {
  const { afterFailure, afterSuccess, forgetOpen, notDue, notBack, toReopen } = await import("../src/lib/revive.js");
  let t = afterSuccess(afterFailure({}, "s1", "busy", 100), "s1");
  t = afterFailure(t, "s2", "busy", 200);
  const same = forgetOpen(t, ["s9"]);
  assert.equal(same, t, "none of them open: the same tries");
  t = forgetOpen(t, ["s1", "s9"]);
  assert.deepEqual(Object.keys(t), ["s2"], "s1 runs again: forgotten");
  // A second restart loses it again: it's to reopen, and listed when that fails.
  const records = { s1: { session: "s1", machine: "vps", state: "lost", seen: 1000 } };
  assert.deepEqual(toReopen(records, "vps", { tried: notDue(t, 1000) }, 1000).map((r) => r.session), ["s1"]);
  t = afterFailure(t, "s1", "busy", 1000);
  assert.deepEqual(notBack(records, t, "vps").map((x) => x.record.session), ["s1"]);
});

test("a session the person dismissed isn't tried again on its own or listed, until it runs again", async () => {
  const { afterFailure, dismissed, forgetOpen, notDue, notBack } = await import("../src/lib/revive.js");
  const records = { s1: { session: "s1", machine: "vps", state: "lost" }, s2: { session: "s2", machine: "vps", state: "lost" } };
  let t = afterFailure(afterFailure({}, "s1", "busy", 100), "s2", "busy", 100);
  t = dismissed(t, "s1");
  assert.equal(t.s1.next, null);
  assert.deepEqual(notDue(t, 1e9), ["s1"], "not tried again");
  assert.deepEqual(notBack(records, t, "vps").map((x) => x.record.session), ["s2"], "not listed");
  assert.deepEqual(Object.keys(forgetOpen(t, ["s1"])), ["s2"], "forgotten once it runs");
});
