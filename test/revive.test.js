import { test } from "node:test";
import assert from "node:assert/strict";
import { openSessions, remember, forget, toReopen, endedOnPurpose, KEEP_MS } from "../src/lib/revive.js";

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

test("the memory keeps what was open, takes what's open now, and forgets old and closed ones", () => {
  let mem = remember({}, { a: { session: "a", address: "t1", title: "Named", seen: 0 } }, 0);
  mem = remember(mem, { a: { session: "a", address: "t9", title: null, seen: 10 }, b: { session: "b", address: "t2", seen: 10 } }, 10);
  assert.equal(mem.a.address, "t9", "moved: its new address");
  assert.equal(mem.a.title, "Named", "a name isn't lost to one not known yet");
  assert.deepEqual(Object.keys(remember(mem, {}, KEEP_MS + 20)), [], "two weeks unseen: forgotten");
  assert.deepEqual(Object.keys(forget(mem, ["t9"])), ["b"]);
});

test("what to reopen on a machine: remembered, not open, not running elsewhere", () => {
  const mem = {
    a: { session: "a", machine: null }, b: { session: "b", machine: null }, c: { session: "c", machine: "devdesk" }, d: { session: "d", machine: null },
  };
  const got = toReopen(mem, { b: {} }, null, ["d"]);
  assert.deepEqual(got.map((x) => x.session), ["a"]);
  assert.deepEqual(toReopen(mem, {}, "devdesk").map((x) => x.session), ["c"]);
});

test("a session being closed isn't remembered again while it's still running", () => {
  const mem = forget({ a: { session: "a", address: "t1", seen: 0 } }, ["t1"]);
  const open = { a: { session: "a", address: "t1", seen: 5 }, b: { session: "b", address: "t2", seen: 5 } };
  assert.deepEqual(Object.keys(remember(mem, open, 5, ["t1"])), ["b"], "closing: skipped");
  assert.deepEqual(Object.keys(remember(mem, open, 5)).sort(), ["a", "b"], "otherwise remembered");
  // Reopened later from Archived: a new terminal, remembered again.
  assert.equal(remember(mem, { a: { session: "a", address: "t7", seen: 9 } }, 9, ["t1"]).a.address, "t7");
});

test("ended on purpose: its agent quit while herdr-core kept running; not when everything went", () => {
  const t = (address, created_ms, extra = {}) => live(address, { created_ms, ...extra });
  const mem = {
    a: { session: "a", address: "t1", machine: null }, b: { session: "b", address: "t2", machine: null },
    c: { session: "c", address: "devdesk/t3", machine: "devdesk" }, d: { session: "d", address: "devdesk/t4", machine: "devdesk" },
  };
  const before = [t("t1", 1), t("t2", 2), t("t9", 9, { agent: "zsh", foreground: { name: "zsh" } }), t("devdesk/t3", 3), t("devdesk/t4", 4)];
  // Here: t1 quit (/exit, its terminal gone), t2 now a shell, t9 kept going.
  // devdesk rebooted: all its terminals gone at once.
  const now = [t("t2", 2, { agent: "zsh", foreground: { name: "zsh" } }), t("t9", 9, { agent: "zsh", foreground: { name: "zsh" } })];
  assert.deepEqual(endedOnPurpose(mem, before, now).sort(), ["t1", "t2"]);
  // herdr-core restarted here: the same addresses may come back, but new terminals.
  const restarted = [t("t9", 99, { agent: "zsh", foreground: { name: "zsh" } })];
  assert.deepEqual(endedOnPurpose(mem, before, restarted), [], "a restart: nothing ended on purpose");
  // The first look (Sheepy just started): nothing to compare with.
  assert.deepEqual(endedOnPurpose(mem, [], now), []);
  // Still running: not ended.
  assert.deepEqual(endedOnPurpose(mem, before, before), []);
});
