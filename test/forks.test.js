// Forking from a point in a conversation: where each message can be forked
// from (Transcript.forkPoint), and which sessions are forks of which
// (lib/forks.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Transcript } from "../src/lib/parse.js";
import { newLinks, forkOf, forkedAddresses, forkParents, nestForks, parentAddress, sessionOf, linksOf, recordsIn } from "../src/lib/forks.js";

const feed = (kind, records) => {
  const t = new Transcript(kind);
  records.forEach((r) => t.feed(JSON.stringify(r)));
  return t;
};
const say = (uuid, text) => ({ type: "user", uuid, message: { role: "user", content: text } });
const reply = (uuid, ...blocks) => ({ type: "assistant", uuid, message: { role: "assistant", content: blocks } });
const text = (t) => ({ type: "text", text: t });
const call = (id) => ({ type: "tool_use", id, name: "Bash", input: { command: "ls" } });
const result = (uuid, id) => ({ type: "user", uuid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

test("Claude Code: a reply forks through itself, a message of the person's from before it", () => {
  const t = feed("claude", [
    say("u1", "Find the slow query"),
    reply("a1", text("Looking.")),
    reply("a2", call("c1")),
    result("r1", "c1"),
    reply("a3", text("It's the join on orders.")),
    say("u2", "Fix it"),
    reply("a4", text("Fixed.")),
  ]);
  const kinds = t.entries.map((e) => e.kind);
  assert.deepEqual(kinds, ["user", "assistant", "tools", "assistant", "user", "assistant"]);
  assert.equal(t.forkPoint(0), null, "nothing before the first message");
  assert.deepEqual(t.forkPoint(1), { at: "a1", draft: null }, "a reply before tool calls: through it, without them");
  assert.equal(t.forkPoint(2), null, "tool calls aren't a point");
  assert.deepEqual(t.forkPoint(3), { at: "a3", draft: null });
  assert.deepEqual(t.forkPoint(4), { at: "a3", draft: "Fix it" }, "before it, the message to send again");
  assert.deepEqual(t.forkPoint(5), { at: "a4", draft: null });
  assert.equal(t.forkPoint(9), null);
  assert.equal(t.latestPoint(), "a4");
  assert.equal(t.ends.a3, 4, "where a fork through a3 begins: after the first four entries");
  assert.equal(t.ends.a4, 6);
});

test("Claude Code: a reply that also calls a tool isn't a point; one merged from records forks through its last", () => {
  const t = feed("claude", [
    say("u1", "Go"),
    reply("a1", text("First.")),
    reply("a2", text("Second.")),
    reply("a3", text("Calling"), call("c1")),
  ]);
  assert.equal(t.entries[1].text, "First.\n\nSecond.\n\nCalling");
  assert.deepEqual(t.forkPoint(1), { at: "a2", draft: null });
  assert.equal(t.latestPoint(), "a2");
  assert.equal(t.ends.a3, undefined);
});

test("Claude Code: slash commands and sub-agents' lines aren't points", () => {
  const t = feed("claude", [
    say("u1", "Go"),
    reply("a1", text("Done.")),
    say("u2", "<command-name>/rename</command-name><command-args>Brie</command-args>"),
    { ...reply("s1", text("A sub-agent's reply")), isSidechain: true },
  ]);
  assert.equal(t.entries[2].command, true);
  assert.equal(t.forkPoint(2), null);
  assert.equal(t.latestPoint(), "a1", "a sub-agent's reply isn't the conversation's");
});

const codexStart = (id, nested = false) => ({ type: "event_msg", payload: nested ? { type: "task_started", turn_attribution: { turn_id: id } } : { type: "task_started", turn_id: id } });
const codexDone = (id, type = "task_complete") => ({ type: "event_msg", payload: { type, turn_id: id } });
const codexSay = (role, t) => ({ type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text: t }] } });

test("Codex: whole turns, once they're over; a message of the person's forks from the turn before", () => {
  const t = feed("codex", [
    codexStart("T1", true), codexSay("user", "Find the slow query"), codexSay("assistant", "It's the join."), codexDone("T1"),
    codexStart("T2"), codexSay("user", "Fix it"), codexSay("assistant", "Working on it"),
  ]);
  assert.equal(t.forkPoint(0), null);
  assert.deepEqual(t.forkPoint(1), { at: "T1", draft: null });
  assert.deepEqual(t.forkPoint(2), { at: "T1", draft: "Fix it" });
  assert.equal(t.forkPoint(3), null, "a turn still going can't be forked through");
  assert.equal(t.latestPoint(), "T1");
  assert.equal(t.ends.T1, 2);
});

test("Codex: an interrupted turn is over too, and so is one the next turn follows", () => {
  const t = feed("codex", [
    codexStart("T1"), codexSay("user", "One"), codexSay("assistant", "A"), codexDone("T1", "turn_aborted"),
    codexStart("T2"), codexSay("user", "Two"), codexSay("assistant", "B"),
    codexStart("T3"), codexSay("user", "Three"),
  ]);
  assert.deepEqual(t.entries.map((e) => e.text), ["One", "A", "Interrupted", "Two", "B", "Three"]);
  assert.deepEqual(t.forkPoint(1), { at: "T1", draft: null });
  assert.equal(t.ends.T1, 3, "a fork through T1 begins after its note");
  assert.deepEqual(t.forkPoint(4), { at: "T2", draft: null }, "T2 ended when T3 began");
  assert.deepEqual(t.forkPoint(5), { at: "T2", draft: "Three" });
  assert.equal(t.latestPoint(), "T2");
});

const term = (address, helper, extra = {}) => ({ address, state: "live", foreground: { cwd: "/srv/shop" }, helper, ...extra });

test("a fork's link is kept once it has its own id, with its parent's name", () => {
  const terms = [
    term("devdesk/t1", { agent: "claude", fork: "p1", forkAt: "a3", session: "f1" }),
    term("devdesk/t2", { agent: "claude", fork: "p1", session: null }),
    term("devdesk/t3", { agent: "claude", fork: "p1", session: "p1" }),
    term("t4", { agent: "codex", fork: "p2", session: "f2" }),
    term("t5", { agent: "claude", session: "s5" }),
    term("t6", null),
  ];
  const links = newLinks(terms, { f2: { session: "f2" } }, { p1: { title: "Brie Otter" } });
  assert.deepEqual(links, [{ session: "f1", machine: "devdesk", parent: "p1", at: "a3", agent: "claude", cwd: "/srv/shop", title: "Brie Otter" }],
    "not one without its own id yet, nor one already kept");
  assert.deepEqual(newLinks(null), []);
});

test("what a session was forked from: as kept, else as its helper says", () => {
  const forks = { f1: { session: "f1", parent: "p1", at: "a3", title: "Old name", machine: "devdesk", cwd: "/srv/shop", agent: "claude" } };
  assert.deepEqual(forkOf("f1", null, forks, { p1: { title: "Brie Otter" } }),
    { parent: "p1", at: "a3", title: "Brie Otter", machine: "devdesk", cwd: "/srv/shop", agent: "claude" }, "the parent's name now");
  assert.equal(forkOf("f1", null, forks).title, "Old name", "else its name when forked");
  const t = term("devdesk/t2", { agent: "codex", fork: "p2", forkAt: "T1", session: null });
  assert.deepEqual(forkOf(null, t, forks), { parent: "p2", at: "T1", title: null, machine: "devdesk", cwd: "/srv/shop", agent: "codex" });
  assert.equal(forkOf("s5", term("t5", { agent: "claude", session: "s5" }), forks), null);
  assert.equal(forkOf(null, null), null);
});

test("forks' sidebar rows: by their helper, or a kept link to their session", () => {
  const terms = [
    term("t1", { fork: "p1", session: null }),
    term("t2", null),
    term("t3", { session: "f3" }),
    term("t4", null),
  ];
  const F2 = "0412402d-2239-43de-b2a4-2e360538da88", S4 = "1512402d-2239-43de-b2a4-2e360538da88";
  const logs = { t2: `/h/.claude/projects/-srv/${F2}.jsonl`, t4: `/h/.claude/projects/-srv/${S4}.jsonl` };
  assert.deepEqual([...forkedAddresses(terms, logs, { [F2]: {}, f3: {} })], ["t1", "t2", "t3"]);
  assert.equal(sessionOf(terms[1], logs), F2);
  assert.equal(sessionOf(null), null);
});

test("a fork's parent, where it's open on the fork's machine", () => {
  const open = { p1: { address: "devdesk/t9", machine: "devdesk" }, p2: { address: "t8", machine: null } };
  assert.equal(parentAddress({ parent: "p1", machine: "devdesk" }, open), "devdesk/t9");
  assert.equal(parentAddress({ parent: "p2", machine: null }, open), "t8");
  assert.equal(parentAddress({ parent: "p1", machine: null }, open), null, "the same id on another machine isn't it");
  assert.equal(parentAddress({ parent: "p3", machine: null }, open), null);
  assert.equal(parentAddress(null, open), null);
});

test("each open fork's parent, where it's open on the fork's machine", () => {
  const terms = [
    term("devdesk/t1", { session: "p1" }),
    term("devdesk/t2", { fork: "p1", session: null }),
    term("devdesk/t3", { session: "f3" }),
    term("t4", { fork: "p1", session: null }),
    term("devdesk/t5", { fork: "gone", session: null }),
    term("devdesk/t6", { session: "s6" }),
  ];
  const open = { p1: { address: "devdesk/t1", machine: "devdesk" }, f2: { address: "devdesk/t2", machine: "devdesk" } };
  const got = forkParents(terms, {}, { f3: { parent: "f2", machine: "devdesk" } }, open);
  assert.deepEqual([...got], [["devdesk/t2", "devdesk/t1"], ["devdesk/t3", "devdesk/t2"]],
    "a fork of a fork: its parent is the fork; another machine's or a closed parent: none");
  assert.deepEqual([...forkParents(null)], []);
  const self = forkParents([term("t7", { fork: "p7", session: null })], {}, {}, { p7: { address: "t7", machine: null } });
  assert.equal(self.size, 0, "never its own parent");
});

// A session as sessions_state gives it (src-tauri/src/sessions/view.rs
// Session): this computer's machine is "", and an archived one has no address.
const recorded = (id, extra = {}) => ({ machine: "", agent: "claude", agent_session_id: id, address: null, cwd: "/srv/shop", title: null, grp: null,
  forked_from: null, forked_at: null, now: "running", ...extra });

test("the record's fork links: each fork with an id of its own, by it, its parent named as the record has it", () => {
  const state = { acting: true, machines: [], sessions: [
    recorded("p1", { address: "t1", title: "Brie Otter", grp: "Shop" }),
    recorded("f1", { address: "t2", title: "Gouda Heron", forked_from: "p1", forked_at: "a3" }),
    recorded("p2", { machine: "vps", agent: "codex", cwd: "/srv/api", title: "Fix the cart", now: "archived", closed: true, why: "closed in Sheepy", at: 1 }),
    recorded("f2", { machine: "vps", agent: "codex", address: "vps/t4", cwd: "/srv/api", forked_from: "p2" }),
    recorded("f3", { machine: "vps", address: "vps/t5", forked_from: "gone" }),
    recorded("s4", { address: "t6" }),
    recorded("s5", { address: "t7", forked_from: "" }),
    recorded(null, { address: "t8", forked_from: "p1", forked_at: "a3" }),
    recorded("s6", { address: "t9", forked_from: "s6" }),
  ] };
  assert.deepEqual(linksOf(state), {
    f1: { session: "f1", machine: null, parent: "p1", at: "a3", agent: "claude", cwd: "/srv/shop", title: "Brie Otter" },
    f2: { session: "f2", machine: "vps", parent: "p2", at: null, agent: "codex", cwd: "/srv/api", title: "Fix the cart" },
    f3: { session: "f3", machine: "vps", parent: "gone", at: null, agent: "claude", cwd: "/srv/shop", title: null },
  }, "none with no parent, an empty one or itself, nor a fork with no id of its own yet (its helper says it)");
  // As the window takes them: what a fork was forked from, and its sidebar row.
  assert.deepEqual(forkOf("f1", null, linksOf(state), recordsIn(state)),
    { parent: "p1", at: "a3", title: "Brie Otter", machine: null, cwd: "/srv/shop", agent: "claude" });
  const terms = [term("t1", { session: "p1" }), term("t2", { session: "f1" })];
  assert.deepEqual([...forkedAddresses(terms, {}, linksOf(state))], ["t2"]);
  assert.deepEqual([...forkParents(terms, {}, linksOf(state), { p1: { address: "t1", machine: null } })], [["t2", "t1"]]);
});

test("what the record has of each session, by its id, as today's records have it", () => {
  const state = { sessions: [
    recorded("p1", { address: "t1", title: "Brie Otter", grp: "Shop" }),
    recorded("p2", { machine: "vps", agent: "codex", cwd: "/srv/api", now: "archived", closed: false, why: "its agent quit", at: 1 }),
    recorded(null, { address: "t8", title: "New session" }),
  ] };
  assert.deepEqual(recordsIn(state), {
    p1: { session: "p1", machine: null, agent: "claude", cwd: "/srv/shop", title: "Brie Otter", group: "Shop" },
    p2: { session: "p2", machine: "vps", agent: "codex", cwd: "/srv/api", title: null, group: null },
  }, "not a session with no id of its own yet");
});

test("a missing or malformed record has no links and no sessions", () => {
  const malformed = [undefined, null, 7, "sessions", {}, { sessions: null }, { sessions: "f1" }, { sessions: { f1: recorded("f1", { forked_from: "p1" }) } },
    { sessions: [null, 7, "f1", [], { title: "Brie Otter" }, { agent_session_id: 5, forked_from: "p1" }, { agent_session_id: "", forked_from: "p1" }] }];
  for (const state of malformed) {
    assert.deepEqual(linksOf(state), {}, JSON.stringify(state));
    assert.deepEqual(recordsIn(state), {}, JSON.stringify(state));
  }
  assert.deepEqual(linksOf({ sessions: [recorded("f1", { forked_from: { session: "p1" } }), recorded("f2", { forked_from: 7 })] }), {}, "a parent that isn't an id");
});

test("a group's forks right after their parents, a level deeper each", () => {
  const s = (a) => ({ address: a });
  const rows = (list, parents) => nestForks(list.map(s), new Map(parents)).map((r) => `${"  ".repeat(r.depth)}${r.session.address}`);
  assert.deepEqual(rows(["a", "b", "fa", "c", "ffa", "fa2"], [["fa", "a"], ["ffa", "fa"], ["fa2", "a"]]),
    ["a", "  fa", "    ffa", "  fa2", "b", "c"]);
  assert.deepEqual(rows(["fx", "a"], [["fx", "x"]]), ["fx", "a"], "a parent in another group: the fork stays put");
  assert.deepEqual(rows(["fa", "a"], [["fa", "a"]]), ["a", "  fa"], "listed before its parent: still under it");
  assert.deepEqual(rows(["a", "b"], [["a", "b"], ["b", "a"]]), ["a", "  b"], "a loop: everyone still shown, once");
  assert.deepEqual(rows(["a"], [["a", "a"]]), ["a"]);
  assert.deepEqual(nestForks(undefined), []);
  assert.deepEqual(nestForks([s("a")], undefined).map((r) => r.depth), [0]);
});
