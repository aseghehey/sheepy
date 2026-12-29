import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeResults, sessionLabel, snippetParts, archived, ago, terminalOfLive } from "../src/lib/palette.js";

test("results from every machine, best first or newest first", () => {
  const answers = [
    { machine: null, answer: { sessions: [{ session: "a", best: 3, last_ts: 300 }, { session: "b", best: 9, last_ts: 100 }] } },
    { machine: "vps", answer: { sessions: [{ session: "c", best: 5, last_ts: 900 }] } },
    { machine: "down", answer: null },
  ];
  assert.deepEqual(mergeResults(answers).map((s) => s.session), ["b", "c", "a"]);
  assert.deepEqual(mergeResults(answers, "recent").map((s) => s.session), ["c", "a", "b"]);
  assert.equal(mergeResults(answers)[1].machine, "vps");
  assert.deepEqual(mergeResults(null), []);
});

test("a session's label: its name, title, or how it began", () => {
  assert.equal(sessionLabel({ name: "rebuild", title: "T", first: "F" }), "rebuild");
  assert.equal(sessionLabel({ name: " ", title: "Fix login", first: "F" }), "Fix login");
  assert.equal(sessionLabel({ first: "line one\n  line two" }), "line one line two");
  assert.equal(sessionLabel({ first: "x".repeat(120) }).length, 90);
  assert.equal(sessionLabel({ session: "5791b893-935c", project: "/srv/shop/" }), "shop", "its folder's name, never its id");
  assert.equal(sessionLabel({ session: "5791b893-935c" }), "Session");
});

test("snippet highlights as parts, bad ranges ignored", () => {
  assert.deepEqual(snippetParts("the rename first", [[4, 10]]), [
    { text: "the ", hit: false }, { text: "rename", hit: true }, { text: " first", hit: false },
  ]);
  assert.deepEqual(snippetParts("abc", [[2, 1], [0, 99], [1, 2]]), [{ text: "a", hit: false }, { text: "b", hit: true }, { text: "c", hit: false }]);
  assert.deepEqual(snippetParts("", []), []);
});

test("archived: not running, newest first, filtered by name or folder", () => {
  const lists = [{ machine: "vps", answer: { sessions: [
    { session: "1", name: "Library work", project: "/w/dms", last_ts: 5 },
    { session: "2", title: "Deploy fix", project: "/w/infra", last_ts: 9 },
    { session: "3", title: "Live one", live: { pid: 7 }, last_ts: 99 },
  ] } }];
  assert.deepEqual(archived(lists).map((s) => s.session), ["2", "1"]);
  assert.deepEqual(archived(lists, "dms").map((s) => s.session), ["1"]);
  assert.deepEqual(archived(lists, "DEPLOY").map((s) => s.label), ["Deploy fix"]);
});

test("ago", () => {
  const now = 10 * 86400000;
  assert.equal(ago(now - 30000, now), "now");
  assert.equal(ago(now - 5 * 60000, now), "5m");
  assert.equal(ago(now - 3 * 3600000, now), "3h");
  assert.equal(ago(now - 2 * 86400000, now), "2d");
});

test("a live session's terminal, through its process or a launcher above it", () => {
  const terminals = [
    { address: "vps/t1", state: "live", foreground: { pid: 40 } },
    { address: "t2", state: "live", foreground: { pid: 7 } },
  ];
  assert.equal(terminalOfLive({ pid: 99, ancestors: [40] }, "vps", terminals)?.address, "vps/t1");
  assert.equal(terminalOfLive({ pid: 7 }, null, terminals)?.address, "t2");
  assert.equal(terminalOfLive({ pid: 7 }, "vps", terminals), null, "same pid, other machine");
  assert.equal(terminalOfLive(null, null, terminals), null);
});

import { archivedMatching } from "../src/lib/palette.js";

test("archived: what was said counts too, running sessions only counted", () => {
  const lists = [{ machine: "vps", answer: { sessions: [
    { session: "a", name: "Library work", project: "/w/dms", last_ts: 5 },
    { session: "b", title: "Deploy fix", project: "/w/infra", last_ts: 9 },
    { session: "c", name: "Billing service follow ups", live: { pid: 3 }, last_ts: 99 },
  ] } }];
  const results = [
    { machine: "vps", session: "b", last_ts: 9, hits: [{ snippet: "Created REVIEW-4242", highlights: [] }] },
    { machine: "vps", session: "c", last_ts: 99, hits: [] },
  ];
  const { rows, running } = archivedMatching(lists, "REVIEW-4242", results);
  assert.deepEqual(rows.map((r) => r.session), ["b"], "matched by what was said, not by its name");
  assert.equal(rows[0].hit.snippet, "Created REVIEW-4242");
  assert.equal(running, 1, "the running one is counted, not listed");
  assert.deepEqual(archivedMatching(lists, "dms", []).rows.map((r) => r.session), ["a"]);
});

import { searchNotes } from "../src/lib/palette.js";
test("search says which machines it couldn't include, and why", () => {
  const known = [{ name: "devhost", state: "needs_login" }, { name: "build", state: "unreachable" }, { name: "ok", state: "connected" }, { name: "new", state: "connecting" }];
  assert.deepEqual(searchNotes(known), [
    { text: "devhost needs a login: refresh your credentials, or run herdr-core machine login devhost. Its sessions aren't included.", reconnect: "devhost" },
    { text: "build can't be reached. Its sessions aren't included.", reconnect: null },
    { text: "new is still connecting. Its sessions aren't included.", reconnect: null },
  ]);
  assert.deepEqual(searchNotes([{ name: "ok", state: "connected" }]), []);
  assert.deepEqual(searchNotes(null), []);
});

test("search says which machines' answers failed, once per machine", () => {
  assert.deepEqual(searchNotes([], { "": "encontra isn't installed on that machine", vps: "Error: sh took longer than 60s" }).map((n) => n.text), [
    "This computer: encontra isn't installed on that machine. Its sessions aren't included.",
    "vps: sh took longer than 60s. Its sessions aren't included.",
  ]);
  // A machine already said to be out of reach isn't said twice.
  assert.equal(searchNotes([{ name: "devhost", state: "needs_login" }], { devhost: "needs a login typed by a person" }).length, 1);
});
