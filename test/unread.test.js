import { test } from "node:test";
import assert from "node:assert/strict";
import { isUnread, markRead, markUnread, noticeNew, unreadCount, parseSeen } from "../src/lib/unread.js";

const t = (address, state, status_ms, turn) => ({ address, state: "live", agent: "claude", status: state == null ? null : { state }, status_ms, turn });

test("unread once the agent finishes or asks after the person last looked", () => {
  const seen = { a: { at: 1000 } };
  assert.equal(isUnread(t("a", "done", 2000), seen), true);
  assert.equal(isUnread(t("a", "blocked", 2000), seen), true, "a question waiting");
  assert.equal(isUnread(t("a", "done", 900), seen), false, "finished before it was looked at");
  assert.equal(isUnread(t("a", "working", 2000), seen), false, "still working: not yet");
  assert.equal(isUnread(t("a", "idle", 2000), seen), false);
  assert.equal(isUnread(t("a", null, 2000), seen), false, "no status yet");
});

test("a session never seen before isn't unread", () => {
  assert.equal(isUnread(t("new", "done", 2000), {}), false);
  assert.equal(isUnread(t("new", "done", 2000), null), false);
  assert.equal(isUnread(null, { a: { at: 1 } }), false);
});

test("marking read and unread", () => {
  let seen = markRead({}, "a", 5000);
  assert.deepEqual(seen, { a: { at: 5000 } });
  assert.equal(isUnread(t("a", "done", 4000), seen), false);
  seen = markUnread(seen, "a", 6000);
  assert.deepEqual(seen.a, { at: 5000, unread: true }, "keeps when it was last seen");
  assert.equal(isUnread(t("a", "idle", 1), seen), true, "marked unread stays unread whatever the status");
  seen = markRead(seen, ["a", "b"], 7000);
  assert.deepEqual(seen, { a: { at: 7000 }, b: { at: 7000 } });
  assert.deepEqual(markUnread({}, "x", 8000), { x: { at: 8000, unread: true } });
});

test("first sight: a reply no one has looked at (done) is unread; anything else is read", () => {
  const seen = { a: { at: 1000, unread: true } };
  const next = noticeNew(seen, [t("a", "done", 5000), t("b", "done", 3000, 7), t("c", null, undefined), t("d", "idle", 4000, 3)], 9000);
  assert.deepEqual(next.a, { at: 1000, unread: true }, "known ones aren't touched");
  assert.deepEqual(next.b, { at: 2999, turn: 6 });
  assert.equal(isUnread(t("b", "done", 3000, 7), next), true);
  assert.deepEqual(next.c, { at: 9000 }, "no change time yet: now");
  assert.deepEqual(next.d, { at: 4000, turn: 3 });
  assert.equal(isUnread(t("d", "idle", 4000, 3), next), false);
  assert.equal(noticeNew(next, [t("a", "done", 1)], 9000), next, "nothing new: the same object (no re-render)");
});

test("a finished turn stays unread after the status settles to idle, until opened", () => {
  const seen = markRead({}, "a", 1000, { a: 4 });
  assert.deepEqual(seen.a, { at: 1000, turn: 4 });
  assert.equal(isUnread(t("a", "working", 1500, 5), seen), false, "working: not a reply yet");
  assert.equal(isUnread(t("a", "done", 2000, 5), seen), true);
  assert.equal(isUnread(t("a", "idle", 3000, 5), seen), true, "done, then idle: still unread");
  const opened = markRead(seen, "a", 4000, { a: 5 });
  assert.equal(isUnread(t("a", "idle", 3000, 5), opened), false);
});

test("the list keeps only the newest when it grows", () => {
  const seen = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`t${i}`, { at: i }]));
  assert.deepEqual(Object.keys(noticeNew(seen, [], 0, 3)).sort(), ["t3", "t4", "t5"]);
});

test("counting unread sessions, and reading storage", () => {
  const seen = { a: { at: 1 }, b: { at: 1 } };
  assert.equal(unreadCount([{ terminal: t("a", "done", 2) }, { terminal: t("b", "idle", 2) }, { terminal: t("c", "done", 2) }], seen), 1);
  assert.deepEqual(parseSeen('{"a":{"at":5},"b":{"at":"x"},"c":null}'), { a: { at: 5 } });
  for (const bad of [null, "", "{", "[]", "7"]) assert.deepEqual(parseSeen(bad), {});
});

test("seen before its turns were known: the turns then are the ones seen, and a later one is unread", () => {
  const t = (turn, state = "idle") => ({ address: "h", status: { state }, status_ms: 100, turn });
  let seen = noticeNew({}, [t(undefined)], 1000);
  assert.equal("turn" in seen.h, false);
  seen = noticeNew(seen, [t(4)], 2000);
  assert.equal(seen.h.turn, 4, "its turns as first known");
  assert.equal(isUnread(t(4), seen), false, "nothing new yet");
  assert.equal(isUnread(t(5), seen), true, "a turn after that is");
  assert.equal(noticeNew(seen, [t(5)], 3000), seen, "known now: left as it is");
  const marked = markUnread(noticeNew({}, [t(undefined)], 1000), "h");
  assert.equal(noticeNew(marked, [t(4)], 2000), marked, "marked unread by the person: left so");
});
