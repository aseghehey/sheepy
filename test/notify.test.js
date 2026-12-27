// Notifications' rules (src/lib/notify.js): signals, not noise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { adoptShown, decide, prime, dismissed, parseSettings, asksOf, waitingCount, doneState, fold, releaseNote, endedNote, muteKey, offerOf, needsSignIn, stillSigningIn, DEFAULTS, MIN_WORK, COMMAND_HOLD, FOLD, STARTUP } from "../src/lib/notify.js";
import { withHelperStates } from "../src/lib/helper.js";

const T0 = 1_000_000;
// A session the helper runs, as withHelperStates gives it; named by the
// person (so the Mac shows its name) unless a test says otherwise.
const s = (address, h = {}, more = {}) => ({
  address, state: "live", title: more.title ?? `Session ${address}`, labels: {},
  helper: { key: `k-${address}`, agent: "claude", state: "idle", stateAt: T0, asks: [], background: [], queued: 0, inputAt: T0 - 60000, stopped: false, reply: "All tests pass.", failed: null, named: true, ...h },
  ...more,
});
const settings = parseSettings(null);
const ctx = (over = {}) => ({ now: T0 + 1000, focused: false, open: null, settings, muted: [], unread: () => true, ...over });
const kinds = (out) => out.map((n) => `${n.kind}:${n.to}:${n.address}`);
// Sheepy started a minute before T0; a machine first reached after its first STARTUP.
const STARTED = T0 - 60000;
const LATE = { now: T0, started: STARTED };

test("settings: defaults, and anything saved that isn't a choice falls back", () => {
  assert.deepEqual(parseSettings(null), DEFAULTS);
  assert.deepEqual(parseSettings("not json"), DEFAULTS);
  const got = parseSettings(JSON.stringify({ needs: { how: "app", sound: false }, done: { how: "loud", wait: 45000, sound: "yes" }, release: { how: "both" } }));
  assert.deepEqual(got.needs, { how: "app", sound: false });
  assert.deepEqual(got.done, { how: "both", sound: false, wait: 0 }, "only the choices offered");
  assert.equal(got.release.how, "both");
  assert.equal(parseSettings(JSON.stringify({ done: { wait: 60000 } })).done.wait, 60000);
});

test("needs you: each question once, at once; its words in the window, not on the Mac", () => {
  const memo = prime({}, [s("a")]);
  const q = [{ id: "r1", text: "Tea or coffee?" }];
  const first = decide(memo, [s("a", { state: "waiting", asks: q })], ctx());
  assert.deepEqual(kinds(first.out), ["needs:mac:a"]);
  assert.equal(first.out[0].title, "Session a needs you");
  assert.equal(first.out[0].body, "It asks a question");
  assert.equal(first.out[0].sound, true, "needs you plays a sound by default");
  const again = decide(first.memo, [s("a", { state: "waiting", asks: q })], ctx({ now: T0 + 5000 }));
  assert.deepEqual(again.out, [], "not twice");
  const second = decide(again.memo, [s("a", { state: "waiting", asks: [...q, { id: "r2", text: "And sugar?" }] })], ctx());
  assert.deepEqual(second.out.map((n) => n.id), ["a:ask:r2"], "a new question is new");
  const front = decide(memo, [s("a", { state: "waiting", asks: q })], ctx({ focused: true }));
  assert.equal(front.out[0].body, "Tea or coffee?", "in the window, where the chat shows it anyway");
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
  assert.equal(got.out[0].body, "It asks a question");
  assert.equal(decide(memo, [plain("blocked", 2)], ctx({ focused: true })).out[0].body, "Approve the edit?");
  assert.deepEqual(decide(got.memo, [plain("idle", 3)], ctx()).out, [], "no Done without the helper's word on it");
  assert.equal(asksOf(plain("idle", 3)).length, 0);
});

test("done: once, after the real end; its answer's first line in the window", () => {
  const memo = prime({}, [s("a", { state: "working", inputAt: T0 - 90000 })]);
  const got = decide(memo, [s("a", { inputAt: T0 - 90000 })], ctx());
  assert.deepEqual(kinds(got.out), ["done:mac:a"]);
  assert.equal(got.out[0].title, "Session a is done");
  assert.equal(got.out[0].body, "It finished and is waiting for you");
  assert.equal(decide(memo, [s("a", { inputAt: T0 - 90000 })], ctx({ focused: true })).out[0].body, "All tests pass.");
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

test("stopped for the Mac is held with Done: within FOLD of the last, it waits, then goes (folded with what came meanwhile)", () => {
  const memo = prime({}, ["a", "b", "c"].map((x) => s(x, { state: "working" })));
  const first = decide(memo, [s("a")], ctx());
  assert.deepEqual(kinds(first.out), ["done:mac:a"]);
  const failed = { at: T0 + 2000, text: "overloaded" };
  const soon = decide(first.memo, [s("a"), s("b", { state: "working", failed })], ctx({ now: T0 + 3000 }));
  assert.deepEqual(soon.out, [], "held");
  const later = decide(soon.memo, [s("a"), s("b", { state: "working", failed }), s("c")], ctx({ now: T0 + 1000 + FOLD }));
  assert.deepEqual(later.out.map((n) => [n.title, n.about]), [["1 session done, 1 stopped", ["b", "c"]]]);
  assert.deepEqual(decide(later.memo, [s("a"), s("b", { state: "working", failed }), s("c")], ctx({ now: T0 + 3 * FOLD })).out, [], "and told once");
  // In the window, nothing is held.
  assert.deepEqual(kinds(decide(first.memo, [s("b", { state: "working", failed })], ctx({ now: T0 + 3000, focused: true })).out), ["stopped:app:b"]);
});

test("stopped: a failed turn, once; not when the person stopped it", () => {
  const memo = prime({}, [s("a", { state: "working" })]);
  const failed = { at: T0, text: "usage limit reached" };
  const got = decide(memo, [s("a", { failed })], ctx());
  assert.deepEqual(kinds(got.out), ["stopped:mac:a"]);
  assert.equal(got.out[0].body, "Its turn failed");
  assert.equal(decide(memo, [s("a", { failed })], ctx({ focused: true })).out[0].body, "usage limit reached");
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
  const later = prime(memo, [s("a"), s("n", { state: "waiting", asks: q })], LATE);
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
  const none = parseSettings(JSON.stringify({ needs: { how: "app" }, done: { how: "off" }, stopped: { how: "app" }, ended: { how: "app" }, release: { how: "app" } }));
  assert.equal(offerOf({ status: "off", settings: none, declined: false }), null);
  // One kind to the Mac is enough.
  const one = parseSettings(JSON.stringify({ needs: { how: "app" }, done: { how: "off" }, stopped: { how: "both" }, ended: { how: "app" }, release: { how: "app" } }));
  assert.equal(offerOf({ status: "off", settings: one, declined: false }), "settings");
  const ends = parseSettings(JSON.stringify({ needs: { how: "app" }, done: { how: "off" }, stopped: { how: "app" }, release: { how: "app" } }));
  assert.equal(offerOf({ status: "off", settings: ends, declined: false }), "settings", "ends go to the Mac by default");
  assert.equal(offerOf({ status: "off", settings: undefined, declined: false }), null);
});

test("ids: a question's is its session's address with the question's, so two Codex sessions' question 0 differ; so do Done's and Stopped's", () => {
  const terms = [s("a", { state: "working" }), s("b", { state: "working" })];
  const memo = prime({}, terms);
  const asking = [s("a", { state: "waiting", asks: [{ id: 0, text: "Run make deploy?" }] }), s("b", { state: "waiting", asks: [{ id: 0, text: "Edit a.js?" }] })];
  const got = decide(memo, asking, ctx({ focused: true }));
  assert.deepEqual(got.out.map((n) => n.id), ["a:ask:0", "b:ask:0"], "text, which Rust takes, and one per session");
  const failed = { at: T0, text: "overloaded" };
  const ended = decide(memo, [s("a", { failed }), s("b", { failed })], ctx({ focused: true }));
  assert.deepEqual(ended.out.map((n) => n.id), [`a:failed:${T0}`, `b:failed:${T0}`]);
  const done = decide(memo, [s("a"), s("b")], ctx({ focused: true }));
  assert.deepEqual(done.out.map((n) => n.id), [`a:done:${T0 - 60000}`, `b:done:${T0 - 60000}`]);
});

test("a helper that doesn't say whether its turn failed (a version 7 from before): no Done claiming it finished, and no Stopped", () => {
  const term = { address: "t1", state: "live", labels: { "sheepy.helper": "6b133871abcd", "sheepy.agent": "claude" } };
  const v7 = { key: "6b133871abcd", version: 7, state: "idle", state_at: T0, input_at: T0 - 5 * 60000, asks: [], background: [], queued: 0, stopped: false, turns: 3 };
  const [old] = withHelperStates([term], { "": [v7] });
  const memo = prime({}, withHelperStates([term], { "": [{ ...v7, state: "working" }] }));
  assert.equal(doneState(old, memo, ctx()), "no");
  assert.deepEqual(decide(memo, [old], ctx()).out, []);
  // This Sheepy's helper, saying there was no failure: its Done, with its answer.
  const [now] = withHelperStates([term], { "": [{ ...v7, reply: "Migrated 40 files.", failed: null }] });
  assert.deepEqual(decide(memo, [now], ctx({ focused: true })).out.map((n) => [n.kind, n.body]), [["done", "Migrated 40 files."]]);
});

test("a machine reached late: what happened since Sheepy started is told, what came before isn't", () => {
  const before = STARTED - 3 * 3600000;
  const old = [
    s("q", { state: "waiting", stateAt: before, asks: [{ id: "r1", text: "Run the migration?" }] }),
    s("f", { stateAt: before, inputAt: before - 90000, failed: { at: before, text: "yesterday's failure" } }),
    s("d", { stateAt: before, inputAt: before - 90000 }),
  ];
  const quiet = prime({}, old, LATE);
  assert.deepEqual(decide(quiet, old, ctx()).out, [], "all from before Sheepy started");
  const since = [
    s("q", { state: "waiting", stateAt: STARTED + 1000, asks: [{ id: "r1", text: "Run the migration?" }] }),
    s("f", { stateAt: STARTED + 1000, inputAt: STARTED - 90000, failed: { at: STARTED + 1000, text: "usage limit reached" } }),
    s("d", { stateAt: STARTED + 1000, inputAt: STARTED - 90000 }),
  ];
  const told = decide(prime({}, since, LATE), since, ctx());
  assert.deepEqual([...kinds(told.out)].sort(), ["needs:mac:q", "stopped:mac:null"], "the failure and the Done fold into one");
  assert.equal(told.out.find((n) => n.address === null).title, "1 session done, 1 stopped");
  // When it doesn't say when (a helper from before state_at): taken as old.
  const unstamped = [s("u", { state: "waiting", stateAt: null, asks: [{ id: "r", text: "?" }] })];
  assert.deepEqual(decide(prime({}, unstamped, LATE), unstamped, ctx()).out, []);
  // At Sheepy's start (within STARTUP), all of it is old, whatever its time.
  assert.deepEqual(decide(prime({}, since, { now: STARTED + STARTUP - 1, started: STARTED }), since, ctx()).out, []);
});

test("each question by when it was asked: one from before Sheepy started is old, one since is told", () => {
  // A machine reached late: waiting since before Sheepy started, and a second question since.
  const before = STARTED - 3 * 3600000;
  const late = [s("q", { state: "waiting", stateAt: before, asks: [{ id: "r1", text: "Old one?", at: before }, { id: "r2", text: "New one?", at: STARTED + 1000 }] })];
  assert.deepEqual(decide(prime({}, late, LATE), late, ctx()).out.map((n) => `${n.to}:${n.id}`), ["mac:q:ask:r2"]);
  // At Sheepy's start: a question asked since, there at the first read, is news like any other: a notice, then the Mac on leaving.
  const early = [s("e", { state: "waiting", stateAt: STARTED + 2000, asks: [{ id: "r1", text: "Deploy?", at: STARTED + 2000 }, { id: "r0", text: "Older?", at: STARTED - 1 }] })];
  const memo = prime({}, early, { now: STARTED + 3000, started: STARTED });
  const front = decide(memo, early, ctx({ focused: true }));
  assert.deepEqual(front.out.map((n) => `${n.to}:${n.id}`), ["app:e:ask:r1"], "a notice: it was asked after Sheepy started, and the one from before isn't news");
  const away = decide(front.memo, early, ctx());
  assert.deepEqual(away.out.map((n) => `${n.to}:${n.id}`), ["mac:e:ask:r1"], "still unanswered on leaving: once on the Mac");
  assert.deepEqual(decide(away.memo, early, ctx()).out, [], "once");
  // Read there first (its session opened): not sent.
  const read = decide(memo, early, ctx({ focused: true, open: "e" }));
  assert.deepEqual(decide(read.memo, early, ctx()).out, []);
});

test("needs you: a question read in Sheepy, or its notice dismissed, isn't sent to the Mac on leaving", () => {
  const q = [{ id: "r1", text: "Deploy now?" }];
  const memo = prime({}, [s("a"), s("b")]);
  const asking = [s("a", { state: "waiting", asks: q }), s("b", { state: "waiting", asks: [{ id: "r2", text: "Ship it?" }] })];
  const front = decide(memo, asking, ctx({ focused: true, open: "c" }));
  assert.deepEqual(kinds(front.out), ["needs:app:a", "needs:app:b"]);
  const opened = decide(front.memo, asking, ctx({ focused: true, open: "a" }));
  assert.deepEqual(opened.out, []);
  const gone = dismissed(opened.memo, front.out[1]);
  assert.deepEqual(decide(gone, asking, ctx({ focused: false })).out, [], "a read, b dismissed");
  // Not dismissed, and not opened: once on the Mac.
  assert.deepEqual(kinds(decide(dismissed(opened.memo, front.out[0]), asking, ctx({ focused: false })).out), ["needs:mac:b"]);
  assert.equal(dismissed(opened.memo, { kind: "done", address: "b", id: "b:done:1" }), opened.memo, "only a question's notice");
});

test("on the Mac, a session's name only when the person gave it; else its folder's, as names can hold what was typed or made up", () => {
  const shop = { foreground: { name: "Python", pid: 7, cwd: "/srv/shop" } };
  const ask = [{ id: "r1", text: "Go?" }];
  const firstMessage = s("a", { state: "waiting", asks: ask, named: false }, { ...shop, title: "psql -U admin -pPr0dPass123 then fix the failing…" });
  const modelTitle = s("b", { named: false }, { ...shop, title: "Rotate key ghp_abcdefghijklmnopqrstuvwxyz0123" });
  const older = s("c", { state: "waiting", asks: ask, named: undefined }, { ...shop, title: "token sk-live-51Habc123 for the release" });
  const terminal = { address: "p", state: "live", title: "✳ token=sk-live-51Habc123 | shop", agent: "claude", status: { state: "blocked", msg: "Approve?" }, status_ms: 2, labels: {}, ...shop };
  const renamed = s("d", { state: "waiting", asks: ask }, { ...shop, title: "Checkout fix" });
  const started = s("e", { state: "waiting", asks: ask, named: false }, { ...shop, title: "Fix the cart", labels: { "sheepy.title": "Brie Otter" } });
  const before = [s("a", { named: false }, shop), s("b", { state: "working", named: false }, shop), s("c", { named: undefined }, shop),
    { ...terminal, status: { state: "working" }, status_ms: 1 }, s("d", {}, shop), s("e", { named: false }, shop)];
  const now = [firstMessage, modelTitle, older, terminal, renamed, started];
  const mac = decide(prime({}, before), now, ctx()).out;
  assert.deepEqual(mac.map((n) => [n.to, n.title, n.body]), [
    ["mac", "shop needs you", "It asks a question"],
    ["mac", "shop needs you", "It asks a question"],
    ["mac", "shop needs you", "It asks a question"],
    ["mac", "Checkout fix needs you", "It asks a question"],
    ["mac", "Brie Otter needs you", "It asks a question"],
    ["mac", "shop is done", "It finished and is waiting for you"],
  ]);
  // Folded: the same names.
  const two = [s("f", { named: false }, { ...shop, title: "Rotate key ghp_abcdefghijklmnopqrstuvwxyz0123" }), s("g", { named: false }, { foreground: { cwd: "/srv/api" }, title: "pass hunter2" })];
  const folded = decide(prime({}, two.map((t) => ({ ...t, helper: { ...t.helper, state: "working" } }))), two, ctx()).out;
  assert.deepEqual(folded.map((n) => [n.title, n.body]), [["2 sessions done", "shop, api"]]);
  for (const n of [...mac, ...folded]) {
    for (const bit of ["Pr0dPass", "psql", "ghp_", "sk-live", "token", "hunter2", "Rotate"]) assert.ok(!`${n.title} ${n.body}`.includes(bit), `${n.id}: ${bit}`);
  }
  // In the window: the session's full name, as the sidebar shows it.
  const app = decide(prime({}, before), now, ctx({ focused: true })).out;
  assert.deepEqual(app.map((n) => n.title), ["psql -U admin -pPr0dPass123 then fix the failing… needs you", "Rotate key ghp_abcdefghijklmnopqrstuvwxyz0123 is done",
    "token sk-live-51Habc123 for the release needs you", "token=sk-live-51Habc123 needs you", "Checkout fix needs you", "Fix the cart needs you"]);
});

test("after a restart: what Notification Center still shows is taken back if stale, else kept to take back later", () => {
  const shown = [
    { address: "a", id: "a:ask:r1" },          // still asked
    { address: "a", id: "a:ask:r0" },          // answered while Sheepy wasn't running
    { address: "b", id: "b:done:5" },          // its session still there
    { address: "gone", id: "gone:failed:7" },  // its session closed
    { address: "c", id: "c:ask:r1" },          // its helper's state not read yet
    { address: "devdesk/t1", id: "devdesk/t1:ask:9" }, // on a machine not reached yet
    { address: null, id: "a:done:1,b:done:2" }, // a fold: nothing to judge it by
  ];
  const terms = [s("a", { state: "waiting", asks: [{ id: "r1", text: "Go?" }] }), s("b"), s("c", { state: null })];
  const got = adoptShown(shown, terms);
  assert.deepEqual(got.stale, [{ address: "a", id: "a:ask:r0" }, { address: "gone", id: "gone:failed:7" }]);
  assert.deepEqual(got.keep, [{ address: "a", id: "a:ask:r1", kind: "needs" }, { address: "b", id: "b:done:5", kind: "done" }]);
  assert.deepEqual(got.wait, [{ address: "c", id: "c:ask:r1" }, { address: "devdesk/t1", id: "devdesk/t1:ask:9" }]);
  assert.deepEqual(adoptShown(got.wait, [...terms.slice(0, 2), s("c"), s("devdesk/t1", { state: "waiting", asks: [{ id: 9, text: "?" }] })]),
    { stale: [{ address: "c", id: "c:ask:r1" }], keep: [{ address: "devdesk/t1", id: "devdesk/t1:ask:9", kind: "needs" }], wait: [] }, "judged once known");
  assert.deepEqual(adoptShown([{ address: "a", id: "a:failed:3" }], [s("a")]).keep, [{ address: "a", id: "a:failed:3", kind: "stopped" }]);
});

test("needs you: dismissing one of a session's two questions marks only that one read", () => {
  const memo = prime({}, [s("a")]);
  const asking = [s("a", { state: "waiting", asks: [{ id: "r1", text: "Deploy now?" }, { id: "r2", text: "And tag it?" }] })];
  const front = decide(memo, asking, ctx({ focused: true }));
  assert.deepEqual(front.out.map((n) => n.id), ["a:ask:r1", "a:ask:r2"]);
  const away = decide(dismissed(front.memo, front.out[0]), asking, ctx());
  assert.deepEqual(away.out.map((n) => `${n.to}:${n.id}`), ["mac:a:ask:r2"], "the other is still sent on leaving");
});

test("done: not for a turn that failed as it was sent (the failure at the very time of the message)", () => {
  const memo = prime({}, [s("a", { state: "working" })]);
  const at = T0 - 60000;
  assert.equal(doneState(s("a", { inputAt: at, failed: { at, text: "overloaded" } }), memo, ctx()), "no");
  assert.equal(doneState(s("a", { inputAt: at, failed: { at: at - 1, text: "the turn before" } }), memo, ctx()), "ready");
});

test("a Mac notification says only the session's name and what happened: no question, command, reply or error", () => {
  const key = "-----BEGIN OPENSSH PRIVATE KEY----- b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ -----END OPENSSH PRIVATE KEY-----";
  const url = "https://deploy:Pr0dPass@git.example.com/x.git";
  const curl = "curl -u admin:hunter2222 https://api.example.com";
  const secret = `${key} ${url} ${curl}`;
  const memo = prime({}, [s("a", { state: "working" }), s("b", { state: "working" }), s("c", { state: "working" })]);
  const terms = [
    s("a", { state: "waiting", asks: [{ id: "r1", text: `Allow Bash: ${secret}?` }] }),
    s("b", { failed: { at: T0, text: `401 from ${secret}` } }),
    s("c", { reply: `Ran ${secret}` }),
  ];
  const mac = decide(memo, terms, ctx()).out;
  // b's Stopped and c's Done fold into one, which names the sessions only.
  assert.deepEqual(mac.map((n) => [n.title, n.body]), [["Session a needs you", "It asks a question"], ["1 session done, 1 stopped", "Session b, Session c"]]);
  const one = (t) => decide(memo, [t], ctx()).out[0];
  assert.deepEqual([one(terms[1]), one(terms[2])].map((n) => [n.title, n.body]), [["Session b stopped", "Its turn failed"], ["Session c is done", "It finished and is waiting for you"]]);
  const left = decide(decide(memo, terms.slice(0, 1), ctx({ focused: true })).memo, terms.slice(0, 1), ctx()).out;
  assert.deepEqual(left.map((n) => [n.to, n.body]), [["mac", "It asks a question"]], "an unanswered question sent on leaving Sheepy too");
  for (const n of [...mac, one(terms[1]), one(terms[2]), ...left]) {
    for (const bit of ["PRIVATE KEY", "b3BlbnNz", "Pr0dPass", "deploy:", "hunter2222", "admin:", "curl"]) {
      assert.ok(!`${n.title} ${n.body}`.includes(bit), `${n.id}: ${bit}`);
    }
  }
  // In the window the words stay, as the chat shows them anyway.
  assert.deepEqual(decide(memo, terms, ctx({ focused: true })).out.map((n) => n.body), [`Allow Bash: ${secret}?`, `401 from ${secret}`, `Ran ${secret}`]);
});

test("stopped: nothing for the session the person is looking at; told once they look away, if it's new", () => {
  const memo = prime({}, [s("a", { state: "working" })]);
  const failed = { at: T0, text: "overloaded" };
  const seen = decide(memo, [s("a", { failed })], ctx({ focused: true, open: "a" }));
  assert.deepEqual(seen.out, [], "they see it in the conversation");
  assert.deepEqual(decide(seen.memo, [s("a", { failed })], ctx({ focused: false })).out, [], "and it isn't told later");
  assert.deepEqual(kinds(decide(memo, [s("a", { failed })], ctx({ focused: true, open: "b" })).out), ["stopped:app:a"], "another session in view: a notice");
});

// A session the helper doesn't run, as herdr-core shows it: blocked, of
// `kind` (the program's own report: permission, question or auth), or at
// work.
const blocked = (address, kind, more = {}) => ({
  address, state: "live", title: `Plain ${address}`, agent: "claude", cwd: "/srv/shop", labels: {},
  status: { state: "blocked", kind, msg: kind === "auth" ? "Please run /login" : "Approve the edit?" }, status_ms: T0, ...more,
});
const atWork = (address) => ({ ...blocked(address, null), status: { state: "working" } });

test("expired credentials on a machine: one notice for the machine, naming its sessions, not one each", () => {
  const all = ["vps/t1", "vps/t2", "vps/t3", "vps/t4", "devdesk/t1", "t9"];
  const memo = prime({}, all.map(atWork));
  const terms = [blocked("vps/t1", "auth"), blocked("vps/t2", "auth"), blocked("vps/t3", "question"), blocked("devdesk/t1", "auth"), blocked("t9", "auth"), atWork("vps/t4")];
  const got = decide(memo, terms, ctx());
  assert.deepEqual(got.out.map((n) => [n.kind, n.to, n.title, n.body, n.address]), [
    ["needs", "mac", "shop needs you", "It asks a question", "vps/t3"],
    ["needs", "mac", "Sign in again on vps", "2 sessions wait for it", null],
    ["needs", "mac", "Sign in again on devdesk", "1 session waits for it", null],
    ["needs", "mac", "Sign in again on this computer", "1 session waits for it", null],
  ], "a question is still the session's own");
  assert.deepEqual(got.out[1].about, ["vps/t1", "vps/t2"]);
  assert.equal(got.out[1].sound, true);
  assert.equal(new Set(got.out.map((n) => n.id)).size, 4, "ids differ");
  assert.equal(waitingCount(terms), 5, "the badge still counts each session");
  // Another session there blocked later: still the one notice.
  const later = [...terms.slice(0, 5), blocked("vps/t4", "auth", { status_ms: T0 + 4000 })];
  const more = decide(got.memo, later, ctx({ now: T0 + 5000 }));
  assert.deepEqual(more.out, [], "told once while any of its sessions waits");
  // Signed in again everywhere, then expired again: news again.
  const back = decide(more.memo, all.map(atWork), ctx({ now: T0 + 6000 }));
  assert.deepEqual(back.out, []);
  const again = decide(back.memo, [blocked("vps/t1", "auth", { status_ms: T0 + 7000 })], ctx({ now: T0 + 7000 }));
  assert.deepEqual(again.out.map((n) => [n.title, n.about]), [["Sign in again on vps", ["vps/t1"]]]);
  // A session the helper runs isn't one: its own failure says it.
  assert.equal(needsSignIn({ ...blocked("vps/t1", "auth"), helper: { key: "k" } }), false);
  assert.equal(needsSignIn(blocked("vps/t1", "permission")), false);
});

test("expired credentials: in the window when Sheepy is in front, by name; once on the Mac on leaving; not if dismissed or muted", () => {
  const memo = prime({}, ["vps/t1", "vps/t2"].map(atWork));
  const terms = [blocked("vps/t1", "auth"), blocked("vps/t2", "auth")];
  const front = decide(memo, terms, ctx({ focused: true }));
  assert.deepEqual(front.out.map((n) => [n.to, n.title, n.body, n.machine]), [["app", "Sign in again on vps", "Plain vps/t1, Plain vps/t2 wait for it", "vps"]]);
  const away = decide(front.memo, terms, ctx());
  assert.deepEqual(away.out.map((n) => [n.to, n.title, n.body]), [["mac", "Sign in again on vps", "2 sessions wait for it"]], "once on the Mac, not once per session");
  assert.deepEqual(decide(away.memo, terms, ctx()).out, [], "and only once");
  const seen = dismissed(front.memo, front.out[0]);
  assert.deepEqual(decide(seen, terms, ctx()).out, [], "dismissed in the window: not sent on leaving");
  const one = decide(memo, terms, ctx({ muted: [muteKey(terms[0])] }));
  assert.deepEqual(one.out.map((n) => [n.body, n.about]), [["1 session waits for it", ["vps/t2"]]], "a muted session isn't told or named");
  assert.deepEqual(decide(memo, terms, ctx({ muted: terms.map(muteKey) })).out, [], "all muted: nothing");
});

test("expired credentials: the notice stands while any session on its machine waits on a sign-in", () => {
  const memo = prime({}, ["vps/t1", "vps/t2", "vps/t4", "devdesk/t1"].map(atWork));
  const terms = [blocked("vps/t1", "auth"), blocked("vps/t2", "auth")];
  const n = decide(memo, terms, ctx()).out[0];
  assert.deepEqual(stillSigningIn(n, terms), ["vps/t1", "vps/t2"]);
  assert.deepEqual(stillSigningIn(n, [atWork("vps/t1"), terms[1]]), ["vps/t2"], "signed in there");
  assert.deepEqual(stillSigningIn(n, [atWork("vps/t1"), { ...terms[1], state: "finished" }]), [], "ended");
  assert.deepEqual(stillSigningIn(n, []), [], "gone");
  // One blocked after the notice was told: it's about that one too, so the
  // notice isn't taken back while it waits.
  const later = [atWork("vps/t1"), atWork("vps/t2"), blocked("vps/t4", "auth", { status_ms: T0 + 4000 })];
  assert.deepEqual(stillSigningIn(n, later), ["vps/t4"], "a session blocked later on the same machine");
  assert.deepEqual(stillSigningIn(n, [blocked("devdesk/t1", "auth")]), [], "another machine's isn't");
  assert.deepEqual(stillSigningIn(n, terms, [muteKey(terms[0])]), ["vps/t2"], "a muted one isn't");
});

test("expired credentials: the window's notice names who waits now, as that changes, without a sound", () => {
  const memo = prime({}, ["vps/t1", "vps/t2", "vps/t4"].map(atWork));
  const first = decide(memo, [blocked("vps/t1", "auth")], ctx({ focused: true }));
  assert.deepEqual(first.out.map((n) => [n.to, n.body, n.about]), [["app", "Plain vps/t1 waits for it", ["vps/t1"]]]);
  const terms = [blocked("vps/t1", "auth"), blocked("vps/t4", "auth", { status_ms: T0 + 4000 })];
  const more = decide(first.memo, terms, ctx({ focused: true, now: T0 + 5000 }));
  assert.deepEqual(more.out.map((n) => [n.to, n.body, n.about, n.sound, n.machine]), [["app", "Plain vps/t1, Plain vps/t4 wait for it", ["vps/t1", "vps/t4"], false, "vps"]], "one more waits");
  const same = decide(more.memo, terms, ctx({ focused: true, now: T0 + 6000 }));
  assert.deepEqual(same.out, [], "nothing changed: nothing told");
  const fewer = decide(same.memo, [atWork("vps/t1"), terms[1]], ctx({ focused: true, now: T0 + 7000 }));
  assert.deepEqual(fewer.out.map((n) => [n.body, n.about]), [["Plain vps/t4 waits for it", ["vps/t4"]]], "one signed in: no longer named");
  // Through prime, as the window calls it before each decide.
  const primed = prime(fewer.memo, [atWork("vps/t1"), terms[1]], { now: T0 + 8000 });
  assert.deepEqual(decide(primed, [atWork("vps/t1"), terms[1]], ctx({ focused: true, now: T0 + 8000 })).out, [], "prime keeps who it named");
  // Dismissed: not told again because who waits changed.
  const seen = dismissed(more.memo, more.out[0]);
  assert.deepEqual(decide(seen, [atWork("vps/t1"), terms[1]], ctx({ focused: true, now: T0 + 7000 })).out, [], "dismissed stays dismissed");
});

test("a session that ended without a close: on the Mac in the background, its name and where, never why", () => {
  const n = { key: "ended:vps:c1", resume: true, machine: "vps", failed: true,
    text: "“Fix the build” ended on vps (its agent stopped with code 1: token sk-123 expired). Sheepy no longer runs it.",
    conversation: { machine: "vps", agent: "claude", agent_session_id: "c1", cwd: "/srv/shop", title: "Fix the build", grp: null } };
  const settings = parseSettings(null);
  assert.deepEqual(settings.ended, { how: "both", sound: false });
  const note = endedNote(n, { focused: false, settings });
  assert.deepEqual(note, { kind: "ended", to: "mac", address: null, id: "ended:vps:c1", title: "Fix the build",
    body: "It ended on vps: Sheepy no longer runs it.", sound: false });
  assert.ok(!JSON.stringify(note).includes("sk-123"), "not its error");
  assert.equal(endedNote({ ...n, conversation: { ...n.conversation, machine: "", title: null } }, { focused: false, settings }).body,
    "It ended on this computer: Sheepy no longer runs it.");
  assert.equal(endedNote({ ...n, conversation: { ...n.conversation, title: null } }, { focused: false, settings }).title, "shop");
  assert.equal(endedNote(n, { focused: true, settings }), null, "in front: the window shows it");
  assert.equal(endedNote(n, { focused: false, settings: { ...settings, ended: { how: "app", sound: false } } }), null, "kept in Sheepy");
  assert.equal(endedNote(n, { focused: false, settings: { ...settings, ended: { how: "both", sound: true } } }).sound, true);
  assert.equal(endedNote({ ...n, resume: false }, { focused: false, settings }), null, "not an end");
  assert.equal(endedNote({ ...n, conversation: null }, { focused: false, settings }), null);
  assert.deepEqual(parseSettings(JSON.stringify({ ended: { how: "app", sound: true } })).ended, { how: "app", sound: true });
});

