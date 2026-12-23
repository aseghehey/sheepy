// What the window shows of the session reconciler (src/lib/reconciler.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcilerLines, STALE_MS, conversationName, reachOf, checking, endedIn, timeOf } from "../src/lib/reconciler.js";

const now = new Date(2026, 11, 22, 12, 0).getTime();

test("nothing when the reconciler doesn't act", () => {
  assert.deepEqual(reconcilerLines(null, now), []);
  assert.deepEqual(reconcilerLines({ acting: false, actions: [{ kind: "resume", state: "running" }] }, now), []);
});

test("an action running, and one waiting after a failure, with when it's tried again", () => {
  const lines = reconcilerLines({ acting: true, beat: { app: "sheepy 0.2.1", pid: 7, beat: now - 1000 }, actions: [
    { kind: "reopen", state: "running", machine: "devdesk", session: "shop", attempts: 0 },
    { kind: "move_helper", state: "waiting", machine: "", session: "docs", attempts: 2, error: "it didn't start.", retry_at: new Date(2026, 11, 22, 12, 5).getTime() },
    { kind: "stop_copy", state: "waiting", machine: "vps", session: "api", attempts: 0, error: "16 execs are running already" },
  ] }, now);
  assert.deepEqual(lines.map((l) => [l.text, l.failed]), [
    ["Reopening “shop” on devdesk…", false],
    ["Couldn't move “docs” on this computer: it didn't start. Tried again at 12:05.", true],
    ["Couldn't stop a second copy of “api” on vps: 16 execs are running already", false],
  ]);
  assert.equal(new Set(lines.map((l) => l.id)).size, 3);
});

test("each kind of action in its own words, and one Sheepy doesn't know in plain words, never its code", () => {
  const says = (kind, state) => reconcilerLines({ acting: true, actions: [
    { kind, state, machine: "vps", session: "shop", attempts: 1, error: state === "waiting" ? "No route to host." : null },
  ] }, now)[0].text;
  assert.deepEqual(
    ["reopen", "close", "take_over", "to_terminal", "move_helper", "retry", "stop_copy", "archive", "constructor", "made_up"]
      .map((k) => [says(k, "running"), says(k, "waiting")]),
    [
      ["Reopening “shop” on vps…", "Couldn't reopen “shop” on vps: No route to host."],
      ["Closing “shop” on vps…", "Couldn't close “shop” on vps: No route to host."],
      ["Bringing in “shop” on vps…", "Couldn't bring in “shop” on vps: No route to host."],
      ["Moving “shop” to a terminal on vps…", "Couldn't move “shop” to a terminal on vps: No route to host."],
      ["Moving “shop” on vps…", "Couldn't move “shop” on vps: No route to host."],
      ["Starting “shop” again on vps…", "Couldn't start “shop” again on vps: No route to host."],
      ["Stopping a second copy of “shop” on vps…", "Couldn't stop a second copy of “shop” on vps: No route to host."],
      ["Ending “shop” on vps…", "Couldn't end “shop” on vps: No route to host."],
      ["Acting on “shop” on vps…", "Couldn't act on “shop” on vps: No route to host."],
      ["Acting on “shop” on vps…", "Couldn't act on “shop” on vps: No route to host."],
    ],
  );
});

test("a herdr-core update, and a reconciler that stopped answering", () => {
  const lines = reconcilerLines({ acting: true, beat: { app: "sheepy 0.2.1", pid: 7, beat: now - STALE_MS - 1 }, actions: [
    { kind: "core_update", state: "running", machine: "" },
  ] }, now);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, "The Sheepy keeping sessions (sheepy 0.2.1) hasn't answered since 11:58.", "no process id");
  assert.equal(lines[0].failed, true);
  assert.equal(lines[1].text, "Updating herdr-core… sessions are left alone until it's done.");
  const waiting = reconcilerLines({ acting: true, actions: [{ kind: "core_update", state: "waiting", machine: "", error: "devdesk: disk full", retry_at: now }] }, now);
  assert.match(waiting[0].text, /^herdr-core isn't up to date everywhere yet: devdesk: disk full \(tried again at 12:00\)$/);
  assert.equal(waiting[0].failed, true);
});

test("a conversation's name: its title, else its folder's, never its id", () => {
  assert.equal(conversationName({ title: " Fix the build ", cwd: "/srv/shop", agent_session_id: "c1" }), "Fix the build");
  assert.equal(conversationName({ title: "  ", cwd: "/srv/shop/", agent_session_id: "c1" }), "shop");
  assert.equal(conversationName({ title: null, cwd: "", agent_session_id: "c1" }), "A session");
  assert.equal(conversationName(null), "A session");
});

test("each machine's reach, by name; checking while any is", () => {
  const state = { machines: [
    { machine: "", reach: { now: "live" } },
    { machine: "vps", reach: { now: "down", why: "vps didn't answer within 30 s", retry_at: now } },
    { machine: "devdesk", reach: { now: "checking" } },
    { machine: 7, reach: { now: "live" } }, null,
  ] };
  assert.deepEqual(reachOf(state), { "": { now: "live" }, vps: { now: "down", why: "vps didn't answer within 30 s", retry_at: now }, devdesk: { now: "checking" } });
  assert.equal(checking(state), true);
  assert.equal(checking({ machines: [{ machine: "", reach: { now: "live" } }] }), false);
  assert.deepEqual(reachOf(null), {});
  assert.equal(checking(null), false);
  assert.equal(timeOf(new Date(2026, 11, 22, 9, 5).getTime()), "09:05");
});

test("a conversation the record has as ended: from its archive row, only while it runs nowhere", () => {
  const row = { machine: "vps", agent: "claude", agent_session_id: "c1", cwd: "/srv/shop", title: "Fix the build", grp: "Shop",
    now: "archived", closed: false, why: "it was stopped outside Sheepy", at: now };
  const state = (...sessions) => ({ sessions });
  assert.deepEqual(endedIn(state(row), "vps", "c1"), { session: "c1", machine: "vps", agent: "claude", cwd: "/srv/shop",
    title: "Fix the build", group: "Shop", state: "ended", why: "it was stopped outside Sheepy" });
  assert.equal(endedIn(state({ ...row, machine: "" }), "", "c1").machine, null, "this computer");
  assert.equal(endedIn(state({ ...row, closed: true, why: "closed in Sheepy" }), "vps", "c1").state, "closed");
  assert.equal(endedIn(state(row, { ...row, address: "vps/t9", now: "running" }), "vps", "c1"), null, "running again");
  assert.equal(endedIn(state({ ...row, address: "vps/t1", now: "ended", reason: "exited" }), "vps", "c1"), null, "not decided yet");
  assert.equal(endedIn(state(row), "devdesk", "c1"), null, "another machine's");
  assert.equal(endedIn(state(row), "vps", null), null);
  assert.equal(endedIn(null, "vps", "c1"), null);
});

