import { test } from "node:test";
import assert from "node:assert/strict";
import { openSessions, remember, forget, toReopen, KEEP_MS } from "../src/lib/revive.js";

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
