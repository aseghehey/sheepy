// Notifications' rules (src/lib/notify.js): signals, not noise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, prime, parseSettings, asksOf, waitingCount, doneState, fold, releaseNote, muteKey, offerOf, DEFAULTS, MIN_WORK, COMMAND_HOLD, FOLD } from "../src/lib/notify.js";

const T0 = 1_000_000;
// A session the helper runs, as withHelperStates gives it.
const s = (address, h = {}, more = {}) => ({
  address, state: "live", title: more.title ?? `Session ${address}`, labels: {},
  helper: { key: `k-${address}`, agent: "claude", state: "idle", stateAt: T0, asks: [], background: [], queued: 0, inputAt: T0 - 60000, stopped: false, reply: "All tests pass.", failed: null, ...h },
  ...more,
});
const settings = parseSettings(null);
const ctx = (over = {}) => ({ now: T0 + 1000, focused: false, open: null, settings, muted: [], unread: () => true, ...over });
const kinds = (out) => out.map((n) => `${n.kind}:${n.to}:${n.address}`);

test("settings: defaults, and anything saved that isn't a choice falls back", () => {
  assert.deepEqual(parseSettings(null), DEFAULTS);
  assert.deepEqual(parseSettings("not json"), DEFAULTS);
  const got = parseSettings(JSON.stringify({ needs: { how: "app", sound: false }, done: { how: "loud", wait: 45000, sound: "yes" }, release: { how: "both" } }));
  assert.deepEqual(got.needs, { how: "app", sound: false });
  assert.deepEqual(got.done, { how: "both", sound: false, wait: 0 }, "only the choices offered");
  assert.equal(got.release.how, "both");
  assert.equal(parseSettings(JSON.stringify({ done: { wait: 60000 } })).done.wait, 60000);
});

test("needs you: each question once, with its words, at once", () => {
  const memo = prime({}, [s("a")]);
  const q = [{ id: "r1", text: "Tea or coffee?" }];
  const first = decide(memo, [s("a", { state: "waiting", asks: q })], ctx());
  assert.deepEqual(kinds(first.out), ["needs:mac:a"]);
  assert.equal(first.out[0].title, "Session a needs you");
  assert.equal(first.out[0].body, "Tea or coffee?");
  assert.equal(first.out[0].sound, true, "needs you plays a sound by default");
  const again = decide(first.memo, [s("a", { state: "waiting", asks: q })], ctx({ now: T0 + 5000 }));
  assert.deepEqual(again.out, [], "not twice");
  const second = decide(again.memo, [s("a", { state: "waiting", asks: [...q, { id: "r2", text: "And sugar?" }] })], ctx());
  assert.deepEqual(second.out.map((n) => n.body), ["And sugar?"], "a new question is new");
});

test("needs you: nothing for the session in view; in the window when Sheepy is in front; once more on leaving", () => {
  const q = [{ id: "r1", text: "Deploy now?" }];
  const memo = prime({}, [s("a"), s("b")]);
  const look = decide(memo, [s("a", { state: "waiting", asks: q })], ctx({ focused: true, open: "a" }));
  assert.deepEqual(look.out, [], "the person is looking at it");
  const left = decide(look.memo, [s("a", { state: "waiting", asks: q })], ctx({ focused: false }));
  assert.deepEqual(left.out, [], "seen there: not sent again on leaving");

  const front = decide(memo, [s("b", { state: "waiting", asks: q })], ctx({ focused: true, open: "a" }));
  assert.deepEqual(kinds(front.out), ["needs:app:b"], "another session, Sheepy in front: in the window");
  const away = decide(front.memo, [s("b", { state: "waiting", asks: q })], ctx({ focused: false }));
  assert.deepEqual(kinds(away.out), ["needs:mac:b"], "still unanswered when the person leaves: once on the Mac");
  assert.deepEqual(decide(away.memo, [s("b", { state: "waiting", asks: q })], ctx({ focused: false })).out, [], "and only once");
});

test("needs you: off, in the window only, or muted", () => {
  const q = [{ id: "r1", text: "Go?" }];
  const memo = prime({}, [s("a")]);
  const off = parseSettings(JSON.stringify({ needs: { how: "off" } }));
  assert.deepEqual(decide(memo, [s("a", { state: "waiting", asks: q })], ctx({ settings: off })).out, []);
  const app = parseSettings(JSON.stringify({ needs: { how: "app" } }));
  assert.deepEqual(kinds(decide(memo, [s("a", { state: "waiting", asks: q })], ctx({ settings: app })).out), ["needs:app:a"], "kept for when the person is back");
  const away = decide(decide(memo, [s("a", { state: "waiting", asks: q })], ctx({ settings: app, focused: true })).memo, [s("a", { state: "waiting", asks: q })], ctx({ settings: app }));
  assert.deepEqual(away.out, [], "in the window only: never the Mac");
  assert.deepEqual(decide(memo, [s("a", { state: "waiting", asks: q })], ctx({ muted: ["k-a"] })).out, [], "muted, by its helper");
});

test("no replay: what was waiting or done when Sheepy started isn't told", () => {
  const terms = [s("a", { state: "waiting", asks: [{ id: "r1", text: "Old question" }] }), s("b")];
  const memo = prime({}, terms);
  assert.deepEqual(decide(memo, terms, ctx()).out, []);
  // A session seen for the first time later is primed the same way.
  const more = prime(memo, [...terms, s("c")]);
  assert.deepEqual(decide(more, [...terms, s("c")], ctx()).out, []);
});

test("a session the helper doesn't run: needs you from herdr-core's blocked, and nothing else", () => {
  const plain = (state, ms) => ({ address: "p", state: "live", title: "Plain claude", agent: "claude", status: { state, msg: "Approve the edit?" }, status_ms: ms, labels: {} });
  const memo = prime({}, [plain("working", 1)]);
  const got = decide(memo, [plain("blocked", 2)], ctx());
  assert.deepEqual(kinds(got.out), ["needs:mac:p"]);
  assert.equal(got.out[0].body, "Approve the edit?");
  assert.deepEqual(decide(got.memo, [plain("idle", 3)], ctx()).out, [], "no Done without the helper's word on it");
  assert.equal(asksOf(plain("idle", 3)).length, 0);
});

test("done: once, after the real end, with its answer's first line", () => {
  const memo = prime({}, [s("a", { state: "working", inputAt: T0 - 90000 })]);
  const got = decide(memo, [s("a", { inputAt: T0 - 90000 })], ctx());
  assert.deepEqual(kinds(got.out), ["done:mac:a"]);
  assert.equal(got.out[0].title, "Session a is done");
  assert.equal(got.out[0].body, "All tests pass.");
  assert.equal(got.out[0].sound, false, "done is quiet by default");
  assert.deepEqual(decide(got.memo, [s("a", { inputAt: T0 - 90000 })], ctx({ now: T0 + 60000 })).out, [], "once per message the person sent");
});

test("done: ten messages in one stretch of work are one notification at most", () => {
  let memo = prime({}, [s("a", { state: "working", inputAt: T0 - 120000 })]);
  let sent = 0;
  for (let i = 0; i < 10; i++) {
    // The agent talks, pauses, and goes on: idle only at the end.
    const r = decide(memo, [s("a", { state: i < 9 ? "working" : "idle", stateAt: T0 + i * 1000, inputAt: T0 - 120000 })], ctx({ now: T0 + i * 1000 + 500 }));
    memo = r.memo;
    sent += r.out.length;
  }
  assert.equal(sent, 1);
});

test("done: not for quick exchanges, work the person stopped, a queued follow-up, a question, or a failure", () => {
  const memo = prime({}, [s("a", { state: "working" })]);
  const cases = {
    quick: { inputAt: T0 - (MIN_WORK - 1) },
    stopped: { stopped: true },
    queued: { queued: 1 },
    asking: { asks: [{ id: "r", text: "?" }] },
    failed: { failed: { at: T0, text: "overloaded" } },
    older: { stateAt: null },
    noInput: { inputAt: null },
  };
  for (const [why, h] of Object.entries(cases)) {
    const got = decide(memo, [s("a", h)], ctx()).out.filter((n) => n.kind === "done");
    assert.deepEqual(got, [], why);
  }
  assert.equal(doneState(s("a", { inputAt: T0 - MIN_WORK }), memo, ctx()), "ready", "30 s exactly is enough");
});

test("done: a sub-agent holds it back; a background command for a minute at most", () => {
  const memo = prime({}, [s("a", { state: "working" })]);
  const agent = s("a", { background: [{ kind: "agent", since: T0 - 5000 }] });
  assert.equal(doneState(agent, memo, ctx({ now: T0 + 10 * 60000 })), "wait", "however long it takes");
  const server = s("a", { background: [{ kind: "command", since: T0 - 5000 }] });
  assert.equal(doneState(server, memo, ctx({ now: T0 + COMMAND_HOLD - 1 })), "wait");
  assert.equal(doneState(server, memo, ctx({ now: T0 + COMMAND_HOLD })), "ready", "a server that never ends doesn't block it forever");
});

test("done: nothing when the person saw it (in view, or read since), and the wait after done", () => {
  const memo = prime({}, [s("a", { state: "working" })]);
  assert.deepEqual(decide(memo, [s("a")], ctx({ focused: true, open: "a" })).out, [], "in view");
  const read = decide(memo, [s("a")], ctx({ unread: () => false }));
  assert.deepEqual(read.out, [], "they opened it already");
  assert.deepEqual(decide(read.memo, [s("a")], ctx({ now: T0 + 999999 })).out, [], "and it's settled, not held");

  const wait = parseSettings(JSON.stringify({ done: { wait: 60000 } }));
  const early = decide(memo, [s("a")], ctx({ settings: wait, now: T0 + 59000 }));
  assert.deepEqual(early.out, [], "not yet");
  assert.deepEqual(kinds(decide(early.memo, [s("a")], ctx({ settings: wait, now: T0 + 60000 })).out), ["done:mac:a"]);
  assert.deepEqual(decide(early.memo, [s("a")], ctx({ settings: wait, now: T0 + 60000, unread: () => false })).out, [], "opened while it waited: nothing");
});

test("done and stopped for the Mac close together fold into one", () => {
  const terms = ["a", "b", "c", "d", "e"].map((x) => s(x, { state: "working" }));
  const memo = prime({}, terms);
  const got = decide(memo, ["a", "b", "c", "d"].map((x) => s(x)), ctx());
  assert.equal(got.out.length, 1);
  assert.equal(got.out[0].title, "4 sessions done");
  assert.equal(got.out[0].body, "Session a, Session b, Session c and 1 more");
  assert.equal(got.out[0].address, null, "it opens no one session");
  // Another within FOLD: held, then told on its own after.
  const soon = decide(got.memo, [...["a", "b", "c", "d"].map((x) => s(x)), s("e")], ctx({ now: T0 + 1000 + FOLD - 1 }));
  assert.deepEqual(soon.out, []);
  const after = decide(soon.memo, [...["a", "b", "c", "d"].map((x) => s(x)), s("e")], ctx({ now: T0 + 1000 + FOLD }));
  assert.deepEqual(kinds(after.out), ["done:mac:e"]);
  assert.equal(fold([{ kind: "stopped", title: "X stopped", id: "1" }, { kind: "done", title: "Y is done", id: "2" }])[0].title, "1 session done, 1 stopped");
});

test("stopped: a failed turn, once; not when the person stopped it", () => {
  const memo = prime({}, [s("a", { state: "working" })]);
  const failed = { at: T0, text: "usage limit reached" };
  const got = decide(memo, [s("a", { failed })], ctx());
  assert.deepEqual(kinds(got.out), ["stopped:mac:a"]);
  assert.equal(got.out[0].body, "usage limit reached");
  assert.deepEqual(decide(got.memo, [s("a", { failed })], ctx({ now: T0 + FOLD * 2 })).out, [], "once");
  assert.deepEqual(decide(memo, [s("a", { failed, stopped: true })], ctx()).out.filter((n) => n.kind === "stopped"), []);
  const old = prime({}, [s("a", { failed })]);
  assert.deepEqual(decide(old, [s("a", { failed })], ctx()).out, [], "not a failure from before Sheepy started");
});

test("the badge: sessions waiting on the person, not muted ones or ended ones", () => {
  const terms = [s("a", { state: "waiting", asks: [{ id: "1", text: "?" }] }), s("b", { state: "waiting", asks: [{ id: "2", text: "?" }] }), s("c"),
    { ...s("d", { state: "waiting", asks: [{ id: "3", text: "?" }] }), state: "dead" }];
  assert.equal(waitingCount(terms), 2);
  assert.equal(waitingCount(terms, ["k-b"]), 1);
  assert.equal(muteKey({ address: "x" }), "x", "a session without a helper: by its address");
});

test("a new release: on the Mac only if asked, in the background, once per version", () => {
  const both = parseSettings(JSON.stringify({ release: { how: "both" } }));
  assert.equal(releaseNote("v0.2.9", { focused: false, settings, told: null }), null, "the update bar is enough by default");
  assert.equal(releaseNote("v0.2.9", { focused: false, settings: both, told: null }).title, "Sheepy 0.2.9 is ready");
  assert.equal(releaseNote("v0.2.9", { focused: true, settings: both, told: null }), null, "in front: the bar shows it");
  assert.equal(releaseNote("v0.2.9", { focused: false, settings: both, told: "v0.2.9" }), null, "once");
});

test("a session that comes after Sheepy started is news; one whose state isn't read yet waits", () => {
  const memo = prime({}, [s("a")]);
  const q = [{ id: "r1", text: "Which branch?" }];
  const later = prime(memo, [s("a"), s("n", { state: "waiting", asks: q })], { fresh: false });
  assert.deepEqual(kinds(decide(later, [s("a"), s("n", { state: "waiting", asks: q })], ctx()).out), ["needs:mac:n"], "its first question is told");
  const unread = s("u", { state: null, asks: [], stateAt: null });
  const waiting = prime(memo, [unread]);
  assert.equal("u" in waiting.asks, false, "not taken as it is before its state is read");
  assert.deepEqual(decide(waiting, [unread], ctx()).out, []);
  // Its state read: then taken as it is (at startup), so an old question isn't replayed.
  const read = prime(waiting, [s("u", { state: "waiting", asks: q })]);
  assert.deepEqual(decide(read, [s("u", { state: "waiting", asks: q })], ctx()).out, []);
});

test("asking to turn on Mac notifications: only when something goes to the Mac, and not after 'not now'", () => {
  const on = parseSettings(null);
  assert.equal(offerOf({ status: "unasked", settings: on, declined: false }), "ask");
  assert.equal(offerOf({ status: "off", settings: on, declined: false }), "settings");
  // Allowed, not known yet, or sent by the plugin (tauri dev): nothing to ask.
  for (const status of ["allowed", "unknown", "unsupported", null, undefined]) assert.equal(offerOf({ status, settings: on, declined: false }), null);
  assert.equal(offerOf({ status: "off", settings: on, declined: true }), null);
  // Everything in Sheepy only, or off: the Mac isn't wanted.
  const none = parseSettings(JSON.stringify({ needs: { how: "app" }, done: { how: "off" }, stopped: { how: "app" }, release: { how: "app" } }));
  assert.equal(offerOf({ status: "off", settings: none, declined: false }), null);
  // One kind to the Mac is enough.
  const one = parseSettings(JSON.stringify({ needs: { how: "app" }, done: { how: "off" }, stopped: { how: "both" }, release: { how: "app" } }));
  assert.equal(offerOf({ status: "off", settings: one, declined: false }), "settings");
  assert.equal(offerOf({ status: "off", settings: undefined, declined: false }), null);
});
