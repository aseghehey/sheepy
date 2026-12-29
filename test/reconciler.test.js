// What the window shows of the session reconciler (src/lib/reconciler.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcilerLines, STALE_MS, conversationName, reachOf, checking, endedIn, timeOf, runsAgain, loopsOf, windowRole, updatingNow,
  violationsOf, violationText, violationLines, VIOLATIONS_LISTED } from "../src/lib/reconciler.js";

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

test("each machine's check violations, by name: kind and session's name only; a missing or malformed list is passed over", () => {
  const ID = "5791b893-935c-4c6e-a1d2-3b4c5d6e7f80";
  const state = { machines: [
    { machine: "", violations: [{ kind: "two_copies", session: "Fix the build", about: "t1,t2", conversation: ID }] },
    { machine: "vps", violations: [{ kind: "lost", session: null }, { kind: "action_stuck", session: "  docs " }, { kind: "fork_mismatch", session: "  " },
      { kind: "closed_running", session: 7 }, null, 3, { kind: 7 }, { kind: "" }, { session: "Fix the build" }] },
    { machine: "devdesk", violations: [] },
    { machine: "box" },
    { machine: "old", violations: "two_copies" },
    { machine: 7, violations: [{ kind: "lost", session: null }] }, null,
  ] };
  assert.deepEqual(violationsOf(state), {
    "": [{ kind: "two_copies", session: "Fix the build" }],
    vps: [{ kind: "lost", session: null }, { kind: "action_stuck", session: "docs" }, { kind: "fork_mismatch", session: null },
      { kind: "closed_running", session: null }],
    devdesk: [],
  });
  assert.deepEqual(violationsOf(null), {});
  assert.deepEqual(violationsOf({ acting: false }), {});
});

test("each violation in its words: its session's name in quotes, else a session; any other kind said plainly", () => {
  const said = (kind, session) => violationText({ kind, session });
  assert.equal(said("two_copies", "Fix the build"), "“Fix the build” runs twice here.");
  // What the record holds, not who closed it: the migration closes a session only the development build knew.
  assert.equal(said("closed_running", "Fix the build"), "“Fix the build” is closed in Sheepy's record, but it runs here.");
  assert.equal(said("lost", "Fix the build"), "“Fix the build” had a terminal here, and now has neither a terminal nor a record of its end.");
  assert.equal(said("action_stuck", "Fix the build"), "Sheepy's action on “Fix the build” hasn't finished.");
  assert.equal(said("fork_mismatch", "Fix the build"), "“Fix the build”'s terminal names another parent than Sheepy's record.");
  assert.equal(said("helper_gone_twice", "Fix the build"), "Sheepy's check found a problem with “Fix the build”: helper gone twice");
  // No name: "A session" where it begins the sentence, without quotes.
  assert.equal(said("two_copies", null), "A session runs twice here.");
  assert.equal(said("closed_running", null), "A session is closed in Sheepy's record, but it runs here.");
  assert.equal(said("lost", null), "A session had a terminal here, and now has neither a terminal nor a record of its end.");
  assert.equal(said("action_stuck", null), "Sheepy's action on a session hasn't finished.");
  assert.equal(said("fork_mismatch", null), "A session's terminal names another parent than Sheepy's record.");
  assert.equal(said("helper_gone", null), "Sheepy's check found a problem with a session: helper gone");
  // A name is as it is: not capitalized.
  assert.equal(said("two_copies", "shop"), "“shop” runs twice here.");
});

test("at most five lines for a machine's violations, then how many more", () => {
  const many = (n) => Array.from({ length: n }, (_, i) => ({ kind: "two_copies", session: `S${i + 1}` }));
  assert.equal(VIOLATIONS_LISTED, 5);
  assert.deepEqual(violationLines(many(5)), ["“S1” runs twice here.", "“S2” runs twice here.", "“S3” runs twice here.",
    "“S4” runs twice here.", "“S5” runs twice here."]);
  assert.deepEqual(violationLines(many(6)).slice(4), ["“S5” runs twice here.", "and 1 more"]);
  assert.deepEqual(violationLines(many(12)).slice(5), ["and 7 more"]);
  assert.deepEqual(violationLines([]), []);
  assert.deepEqual(violationLines(undefined), []);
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


test("runsAgain: an ended conversation that runs again, by the record or a live terminal on its machine", () => {
  const c = { machine: "vps", agent_session_id: "c1" };
  const row = (now, more = {}) => ({ machine: "vps", agent_session_id: "c1", now, ...more });
  assert.equal(runsAgain(c, { sessions: [row("archived")] }, []), false, "archived");
  assert.equal(runsAgain(c, { sessions: [row("ended")] }, []), false, "its terminal finished: not running");
  assert.equal(runsAgain(c, { sessions: [row("archived"), row("running")] }, []), true, "resumed");
  assert.equal(runsAgain(c, { sessions: [row("recovering")] }, []), true, "being brought back");
  assert.equal(runsAgain(c, { sessions: [{ ...row("running"), machine: "" }] }, []), false, "the same id on another machine");
  assert.equal(runsAgain(c, null, [{ address: "vps/t4", state: "live", labels: { "sheepy.agent_session_id": "c1" } }]), true, "its label");
  assert.equal(runsAgain(c, null, [{ address: "vps/t4", state: "live", labels: {}, helper: { session: "c1" } }]), true, "its helper");
  assert.equal(runsAgain(c, null, [{ address: "vps/t4", state: "finished", labels: { "sheepy.agent_session_id": "c1" } }]), false, "finished");
  assert.equal(runsAgain(c, null, [{ address: "t4", state: "live", labels: { "sheepy.agent_session_id": "c1" } }]), false, "this computer's");
  assert.equal(runsAgain({ machine: null, agent_session_id: "c1" }, null, [{ address: "t4", state: "live", labels: { "sheepy.agent_session_id": "c1" } }]), true, "this computer, as null");
  assert.equal(runsAgain({ machine: "vps" }, { sessions: [row("running")] }, []), false, "no id");
});

test("windowRole: one Sheepy decides on a home; the record is shown only by the one whose loops act", () => {
  const role = (l) => windowRole(loopsOf(l));
  assert.deepEqual(role(null), { decides: false, fromRecord: false }, "not known: nothing decided");
  assert.deepEqual(role({ held: true, here: true, acts: true }), { decides: false, fromRecord: true }, "this one acts");
  assert.deepEqual(role({ held: true, here: false, acts: true }), { decides: false, fromRecord: false }, "another acts: this one neither decides nor has the live record");
  assert.deepEqual(role({ held: true, here: true, acts: false }), { decides: true, fromRecord: false }, "this one holds it, only watching: its window decides");
  assert.deepEqual(role({ held: true, here: false, acts: false }), { decides: false, fromRecord: false }, "another holds it, only watching: that one's window decides");
  assert.deepEqual(role({ held: false, here: false, acts: false, waits: true }), { decides: false, fromRecord: false }, "free, and this one's about to take it: not yet");
  assert.deepEqual(role({ held: false, here: false, acts: false, waits: false }), { decides: true, fromRecord: false }, "no loops anywhere: the window decides, as before");
  assert.deepEqual(role(true), { decides: false, fromRecord: true }, "an older answer: true");
  assert.deepEqual(role(false), { decides: true, fromRecord: false }, "an older answer: false");
  assert.equal(loopsOf("yes"), null);
});

test("updatingNow: herdr-core being updated on a machine, or here (every machine with it)", () => {
  const reach = { "": { now: "live" }, vps: { now: "updating" }, devdesk: { now: "checking" } };
  assert.equal(updatingNow(reach, "vps"), true);
  assert.equal(updatingNow(reach, "devdesk"), false);
  assert.equal(updatingNow(reach, null), false);
  const here = { "": { now: "updating" }, vps: { now: "live" } };
  assert.equal(updatingNow(here, null), true);
  assert.equal(updatingNow(here, "vps"), true, "its line runs through this computer's herdr-core");
  assert.equal(updatingNow(here, "box"), true);
  for (const r of [null, undefined, {}, { vps: null }]) assert.equal(updatingNow(r, "vps"), false);
  assert.deepEqual(reachOf({ machines: [{ machine: "vps", reach: { now: "updating" } }] }), { vps: { now: "updating" } });
});
