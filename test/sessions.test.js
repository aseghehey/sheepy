import { test } from "node:test";
import assert from "node:assert/strict";
import { isLeftShell, statusOf, activityOf, sessionTitle, whereOf, windows, subagentRow } from "../src/lib/sessions.js";

const term = (address, extra = {}) => ({
  address, state: "live", agent: "claude-code", title: "", cwd: "/home/me",
  foreground: { name: "claude", argv: ["claude", "-r"], cwd: "/home/me/dms", pid: 10 },
  labels: { where: "dms / Library work", "herdr.tab": "tb1" },
  status: { app: "claude-code", state: "done" },
  ...extra,
});

test("Claude Code terminals, live only", () => {
  assert.equal(agentOf(term("t1")), "claude");
  assert.equal(agentOf(term("t1", { agent: null, foreground: { name: "node", argv: ["/usr/bin/claude"] } })), "claude");
  assert.equal(agentOf(term("t1", { state: "exited" })), null);
  assert.equal(agentOf({ address: "t2", state: "live", foreground: { name: "zsh" }, status: null }), null);
});

test("status words", () => {
  assert.equal(statusOf(term("t", { status: { state: "working" } })), "working");
  assert.equal(statusOf(term("t", { status: { state: "error" } })), "error", "a failed turn, back at the prompt: not a question");
  assert.equal(statusOf(term("t", { status: "blocked" })), "blocked");
  assert.equal(statusOf(term("t", { status: null })), "idle");
});

test("a session's name is its title, never a path or the program", () => {
  assert.equal(sessionTitle(term("t", { title: "✳ Fix the login" })), "Fix the login");
  assert.equal(sessionTitle(term("t", { title: "~/projects/dms" })), "dms");
  assert.equal(sessionTitle(term("t", { title: "Claude Code" })), "dms");
  assert.equal(sessionTitle(term("t", { title: null, foreground: null, cwd: "/a/b" })), "b");
});

test("a session with no title or folder is named by its agent, never its address", () => {
  const bare = { foreground: { name: "claude", pid: 10 }, cwd: "/" };
  assert.equal(sessionTitle(term("vps/t7", { title: null, ...bare })), "Claude Code");
  assert.equal(sessionTitle(term("t8", { title: null, agent: "codex", status: null, foreground: { name: "codex", pid: 11 }, cwd: "" })), "Codex");
  assert.equal(sessionTitle({ address: "t9", state: "exited", title: "", cwd: "" }), "Session", "not running: no agent to name it by");
});

test("a session Sheepy named (a random name) shows it until its agent titles it", () => {
  const named = { "sheepy.title": "Brie Otter" };
  assert.equal(sessionTitle(term("t", { title: "codex", labels: named })), "codex", "a title of its own wins");
  assert.equal(sessionTitle(term("t", { title: "~/projects/dms", labels: named })), "Brie Otter");
  assert.equal(sessionTitle(term("t", { title: null, labels: named })), "Brie Otter");
});

test("where: space and tab", () => {
  assert.deepEqual(whereOf(term("t")), { where: "dms / Library work", space: "dms", tab: "Library work" });
  assert.deepEqual(whereOf(term("t", { labels: {} })), { where: "", space: "Ungrouped", tab: "Ungrouped" });
  assert.deepEqual(whereOf(term("t", { labels: { where: "solo" } })), { where: "solo", space: "solo", tab: "solo" });
});


test("sub-agent rows from their metadata", () => {
  assert.deepEqual(subagentRow({ id: "a9d536708fe67e8ab", file: "/x.jsonl", mtime: 5, meta: { description: "Inventory the reviews", agentType: "general-purpose", finished: true, toolUseId: "toolu_1" } }),
    { id: "a9d536708fe67e8ab", file: "/x.jsonl", title: "Inventory the reviews", type: "general-purpose", finished: true, toolUseId: "toolu_1", mtime: 5 });
  assert.equal(subagentRow({ id: "abcdef1234", file: "/y", meta: {} }).title, "A sub-agent", "no description: never its id");
  assert.equal(subagentRow({ id: "abcdef1234", file: "/y", meta: { description: "  ", agentType: "Explore" } }).title, "Explore agent", "its type");
});

import { mergeFacts } from "../src/lib/sessions.js";

test("an update without a terminal list keeps the one from before", () => {
  const a = mergeFacts(null, { terminals: [{ address: "t1" }], machines: [{ name: "m", state: "connected" }], seq: 1 });
  const b = mergeFacts(a, { channel: null, seq: 2 });
  assert.deepEqual(b.terminals, [{ address: "t1" }]);
  assert.deepEqual(b.machines, [{ name: "m", state: "connected" }]);
  assert.equal(b.seq, 2);
  const c = mergeFacts(b, { terminals: null, machines: [{ name: "m", state: "unreachable" }] });
  assert.deepEqual(c.terminals, [{ address: "t1" }]);
  assert.equal(c.machines[0].state, "unreachable");
  assert.deepEqual(mergeFacts(null, null), { terminals: [], machines: [] });
  assert.deepEqual(mergeFacts(null, "garbage"), { terminals: [], machines: [] });
});

import { cleanGroup, GROUP_LABEL } from "../src/lib/sessions.js";


test("group names are kept as one tidy line", () => {
  assert.equal(cleanGroup("  a\n b  "), "a b");
  assert.equal(cleanGroup("x".repeat(80)).length, 60);
  assert.equal(cleanGroup(null), "");
});


import { agentOf, hosts } from "../src/lib/sessions.js";

test("Claude Code, Codex and Kiro terminals are all agents", () => {
  assert.equal(agentOf(term("t", { foreground: { name: "codex", argv: ["codex"] }, agent: null, status: null })), "codex");
  assert.equal(agentOf(term("t", { foreground: { name: "kiro-cli", argv: ["/home/me/.local/bin/kiro-cli", "chat"] }, agent: null, status: null })), "kiro");
  assert.equal(agentOf(term("t")), "claude");
  assert.equal(agentOf({ state: "live", foreground: { name: "zsh" } }), null);
  assert.equal(agentOf(term("t", { state: "exited" })), null);
});

test("groups under their host, this computer first, hosts without sessions listed", () => {
  const h = hosts([
    term("vps/t1", { foreground: { name: "claude", cwd: "/w/A" } }),
    term("t2", { foreground: { name: "claude", cwd: "/w/B" }, status: { state: "blocked" } }),
    term("alpha/t3", { foreground: { name: "claude", cwd: "/w/C" } }),
  ], [{ name: "vps", state: "connected" }, { name: "zeta", state: "unreachable" }]);
  assert.deepEqual(h.map((x) => [x.name, x.groups.map((g) => g.name)]), [
    ["This computer", ["B"]], ["alpha", ["C"]], ["vps", ["A"]], ["zeta", []],
  ]);
  assert.equal(h[0].status, "blocked");
});

import { orderGroups, moveGroup } from "../src/lib/sessions.js";

test("groups in the person's order, new ones after", () => {
  const groups = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  assert.deepEqual(orderGroups(groups, ["c", "a"]).map((g) => g.id), ["c", "a", "b", "d"]);
  assert.deepEqual(orderGroups(groups, []).map((g) => g.id), ["a", "b", "c", "d"]);
  assert.deepEqual(orderGroups(groups, ["gone", "d"]).map((g) => g.id), ["d", "a", "b", "c"]);
});

test("moving a group before another, or to the end", () => {
  assert.deepEqual(moveGroup(["a", "b", "c", "d"], "d", "b"), ["a", "d", "b", "c"]);
  assert.deepEqual(moveGroup(["a", "b", "c"], "a", null), ["b", "c", "a"]);
  assert.deepEqual(moveGroup(["a", "b", "c"], "b", "b"), ["a", "c", "b"], "onto itself: to the end of the rest");
});

import { withMoves, pendingMoves } from "../src/lib/sessions.js";
test("a move shows at once and is dropped once herdr-core has it", () => {
  const ts = [{ address: "t1", labels: { "sheepy.group": "A" } }, { address: "h/t2", labels: {} }];
  const moves = { "h/t2": "B" };
  const shown = withMoves(ts, moves);
  assert.equal(shown[1].labels["sheepy.group"], "B");
  assert.equal(shown[0], ts[0], "the others untouched");
  assert.equal(withMoves(ts, {}), ts);
  assert.deepEqual(pendingMoves(ts, moves), { "h/t2": "B" });
  assert.deepEqual(pendingMoves(shown, moves), {}, "done once the picture shows it");
  assert.deepEqual(pendingMoves([], moves), {}, "a session that's gone");
});

test("a session that has just started (status still null) doesn't break the sidebar", () => {
  const fresh = { address: "devdesk/t20", agent: "claude", status: null, labels: {}, foreground: { cwd: "/w" } };
  assert.equal(activityOf(fresh), null);
  assert.equal(activityOf({ status: { msg: "Reading files" } }), "Reading files");
  assert.equal(activityOf({}), null);
  assert.equal(activityOf(null), null);
  assert.doesNotThrow(() => windows([fresh]));
  assert.doesNotThrow(() => hosts([fresh], []));
});

import { visibleSubagents } from "../src/lib/sessions.js";
const sub = (id, finished) => ({ id, finished, title: id });
test("sub-agents: collapsed shows none but the open one; the counts say the rest", () => {
  const rows = [sub("r1", false), sub("r2", false), sub("d1", true), sub("d2", true), sub("d3", true)];
  const v = visibleSubagents(rows, { open: false });
  assert.deepEqual(v.shown, [], "not even the running ones");
  assert.deepEqual([v.running, v.total, v.more], [2, 5, 5]);
  assert.deepEqual(visibleSubagents(rows, { open: false, current: "d3" }).shown.map((r) => r.id), ["d3"]);
  assert.deepEqual(visibleSubagents([sub("d1", true)], { open: false }).shown, [], "nothing running: just the header");
});

test("sub-agents: expanded shows the newest, all on asking, and keeps the open one", () => {
  const rows = Array.from({ length: 12 }, (_, i) => sub(`a${i}`, i > 1));
  const v = visibleSubagents(rows, { open: true, limit: 8 });
  assert.equal(v.shown.length, 8);
  assert.equal(v.more, 4);
  assert.equal(visibleSubagents(rows, { open: true, all: true }).shown.length, 12);
  const withCur = visibleSubagents(rows, { open: true, limit: 8, current: "a11" });
  assert.equal(withCur.shown.at(-1).id, "a11");
  assert.equal(withCur.more, 3);
  assert.deepEqual(visibleSubagents(null, { open: true }), { shown: [], running: 0, total: 0, more: 0 });
});

test("Codex sessions are listed with Claude Code's; other programs aren't", () => {
  const live = (address, extra) => ({ address, state: "live", labels: {}, ...extra });
  const ws = windows([
    live("t1", { agent: "claude", foreground: { name: "claude", cwd: "/w" } }),
    live("t2", { foreground: { name: "launcher", cwd: "/w" }, status: { app: "codex", state: "idle" } }),
    live("t3", { foreground: { name: "zsh", cwd: "/w" } }),
  ]);
  const listed = ws.flatMap((w) => w.sessions.map((s) => [s.address, s.agent]));
  assert.deepEqual(listed, [["t1", "claude"], ["t2", "codex"]]);
});

test("a shell Sheepy left is listed as one, in its group; nothing else without an agent is", () => {
  const live = (address, extra) => ({ address, state: "live", labels: {}, ...extra });
  const left = { "sheepy.left": "0412402d-2239-43de-b2a4-2e360538da88", "sheepy.title": "API work" };
  const ws = windows([
    live("t1", { foreground: { name: "claude", cwd: "/w" } }),
    live("t2", { foreground: { name: "sh", cwd: "/w" }, labels: left }),
    live("t3", { foreground: { name: "sh", cwd: "/w" }, labels: { ...left, "sheepy.group": "Release" } }),
    live("t4", { foreground: { name: "zsh", cwd: "/w" } }),
    { ...live("t5", { foreground: null, labels: left }), state: "finished" },
    // Its agent started again in it: a session, not a shell.
    live("t6", { foreground: { name: "claude", cwd: "/w" }, labels: left }),
  ]);
  const listed = ws.map((w) => [w.name, w.sessions.map((s) => [s.address, s.title, s.agent, s.shell])]);
  assert.deepEqual(listed, [
    ["Release", [["t3", "API work", null, true]]],
    ["w", [["t1", "w", "claude", false], ["t2", "API work", null, true], ["t6", "API work", "claude", false]]],
  ]);
  assert.ok(isLeftShell(live("t2", { foreground: { name: "sh" }, labels: left })));
  assert.ok(!isLeftShell(live("t4", { foreground: { name: "zsh" } })));
  assert.ok(!isLeftShell(null));
});

import { lockedElsewhere } from "../src/lib/sessions.js";
import { sessionOfLog } from "../src/lib/logs.js";
test("a conversation locked to another copy is recognized on the screen", () => {
  assert.equal(lockedElsewhere("  🔒  This conversation is open in another app        r to retry\n      Close it there and press R to continue here."), true);
  assert.equal(lockedElsewhere("› Ask Codex to do anything"), false);
  assert.equal(lockedElsewhere(null), false);
});

test("a conversation's id from its log's name", () => {
  assert.equal(sessionOfLog("/h/.codex/sessions/2026/12/02/rollout-2026-12-02T06-10-41-01a2355f-9596-7920-932d-3f9cfaed69bd.jsonl"), "01a2355f-9596-7920-932d-3f9cfaed69bd");
  assert.equal(sessionOfLog("/h/.claude/projects/-w/0412402d-2239-43de-b2a4-2e360538da88.jsonl"), "0412402d-2239-43de-b2a4-2e360538da88");
  assert.equal(sessionOfLog("/tmp/notes.txt"), null);
  assert.equal(sessionOfLog(null), null);
});




test("a title without the folder some end with", () => {
  assert.equal(sessionTitle(term("t", { title: "Respond to greeting | sam", foreground: { name: "claude", cwd: "/home/sam" } })), "Respond to greeting");
  assert.equal(sessionTitle(term("t", { title: "A | B", foreground: { name: "claude", cwd: "/home/me" } })), "A | B");
});

test("by folder: groups by name, sessions in the order they started; a group as urgent as its most urgent session", () => {
  const list = windows([
    term("vps/t10", { foreground: { name: "claude", cwd: "/srv/dms" }, status: { state: "done" }, status_ms: 100, created_ms: 2 }),
    term("vps/t2", { foreground: { name: "claude", cwd: "/srv/dms" }, status: { state: "blocked" }, status_ms: 300, created_ms: 1 }),
    term("vps/t3", { foreground: { name: "claude", cwd: "/srv/infra" }, status: { state: "idle" }, status_ms: 900, created_ms: 3, labels: { where: "Resumed / Deploy" } }),
    { address: "vps/t4", state: "live", foreground: { name: "zsh", cwd: "/srv/dms" } },
    term("t5", { foreground: { name: "claude", cwd: "/srv/api" }, status: { state: "idle" }, status_ms: 50, created_ms: 9 }),
  ]);
  assert.deepEqual(list.map((w) => [w.id, w.name, w.folder, w.status, w.sessions.map((s) => s.address)]), [
    ["local:folder:/srv/api", "api", "/srv/api", "idle", ["t5"]],
    ["vps:folder:/srv/dms", "dms", "/srv/dms", "blocked", ["vps/t2", "vps/t10"]],
    ["vps:folder:/srv/infra", "infra", "/srv/infra", "idle", ["vps/t3"]],
  ]);
  assert.equal(list[1].machine, "vps");
});

test("by folder, nothing moves when a session gets busy or a new one starts (it goes at the end)", () => {
  const ts = [
    term("t1", { foreground: { name: "claude", cwd: "/w/b" }, status_ms: 1, created_ms: 1 }),
    term("t2", { foreground: { name: "claude", cwd: "/w/b" }, status_ms: 2, created_ms: 2 }),
    term("t3", { foreground: { name: "claude", cwd: "/w/a" }, status_ms: 3, created_ms: 3 }),
  ];
  const order = (l) => l.flatMap((w) => [w.name, ...w.sessions.map((s) => s.address)]);
  const before = order(windows(ts));
  assert.deepEqual(before, ["a", "t3", "b", "t1", "t2"]);
  const busier = ts.map((t) => (t.address === "t1" ? { ...t, status_ms: 999, status: { state: "working" } } : t));
  assert.deepEqual(order(windows(busier)), before, "a busy one stays where it was");
  const more = [...ts, term("t4", { foreground: { name: "claude", cwd: "/w/b" }, status_ms: 0, created_ms: 4 })];
  assert.deepEqual(order(windows(more)), ["a", "t3", "b", "t1", "t2", "t4"]);
});

test("the person's own groups stay, first, whatever the folder; \"Ungrouped\" is none", () => {
  const list = windows([
    term("vps/t1", { foreground: { name: "claude", cwd: "/srv/dms" }, labels: { [GROUP_LABEL]: "  Release   week " }, status_ms: 10 }),
    term("t2", { foreground: { name: "claude", cwd: "/srv/infra" }, labels: { [GROUP_LABEL]: "Release week" }, status_ms: 20 }),
    term("vps/t3", { foreground: { name: "claude", cwd: "/srv/dms" }, labels: { [GROUP_LABEL]: "Ungrouped" }, status_ms: 5 }),
  ]);
  assert.deepEqual(list.map((w) => [w.id, w.name, w.own, w.sessions.map((s) => s.address)]), [
    ["vps:group:Release week", "Release week", true, ["vps/t1"]],
    ["local:group:Release week", "Release week", true, ["t2"]],
    ["vps:folder:/srv/dms", "dms", false, ["vps/t3"]],
  ]);
});

test("folders of the same name on a host are told apart; one list, newest first, when not grouping by folder", () => {
  const ts = [
    term("t1", { foreground: { name: "claude", cwd: "/w/dms/src" }, status_ms: 3 }),
    term("t2", { foreground: { name: "claude", cwd: "/w/infra/src" }, status_ms: 2 }),
    term("t3", { foreground: { name: "claude", cwd: null }, cwd: null, status_ms: 1 }),
    term("t4", { foreground: { name: "claude", cwd: "/w/x" }, labels: { [GROUP_LABEL]: "Mine" }, status_ms: 0 }),
  ];
  assert.deepEqual(windows(ts).map((w) => w.name), ["Mine", "~", "src · dms", "src · infra"]);
  const flat = windows(ts, { byFolder: false });
  assert.deepEqual(flat.map((w) => [w.id, w.name, w.sessions.map((s) => s.address)]), [
    ["local:all", "Sessions", ["t1", "t2", "t3"]],
    ["local:group:Mine", "Mine", ["t4"]],
  ]);
});

import { sidebarSessions, stepSession } from "../src/lib/sessions.js";
test("the sessions as the sidebar lists them: hosts, groups in the person's order, forks after their parents", () => {
  const s = (address) => ({ address, title: address });
  const list = [
    { id: "local", groups: [{ id: "a", sessions: [s("a1"), s("a2")] }, { id: "b", sessions: [s("b1")] }] },
    { id: "vps", groups: [{ id: "c", sessions: [s("c1")] }] },
  ];
  const at = (rows) => rows.map((r) => r.session.address);
  assert.deepEqual(at(sidebarSessions(list)), ["a1", "a2", "b1", "c1"]);
  assert.deepEqual(at(sidebarSessions(list, { order: { local: ["b", "a"] } })), ["b1", "a1", "a2", "c1"]);
  assert.deepEqual(at(sidebarSessions(list, { closed: new Set(["a2"]) })), ["a1", "b1", "c1"]);
  assert.deepEqual(at(sidebarSessions(list, { nest: (x) => [...x].reverse().map((session) => ({ session })) })), ["a2", "a1", "b1", "c1"]);
  const folded = sidebarSessions(list, { folded: new Set(["b", "vps"]) });
  assert.deepEqual(folded.map((r) => r.hidden), [false, false, true, true], "a folded group, and a folded host");
  assert.deepEqual(folded.map((r) => r.folds), [[], [], ["b"], ["vps"]], "what to unfold for each");
  assert.deepEqual(sidebarSessions(list, { folded: new Set(["local", "a"]) })[0].folds, ["local", "a"], "its host and its group");
  assert.deepEqual(sidebarSessions(null), []);
  assert.deepEqual(sidebarSessions([{ id: "x", groups: [] }]), []);
});

test("the next and previous session, going round, past folded ones; or the next unread", () => {
  const rows = ["a", "b", "c", "d"].map((address) => ({ session: { address }, hidden: address === "c" }));
  const step = (cur, dir, o) => stepSession(rows, cur, dir, o)?.address ?? null;
  assert.equal(step("a", 1), "b");
  assert.equal(step("b", 1), "d", "c is folded away");
  assert.equal(step("d", 1), "a", "round from the bottom");
  assert.equal(step("a", -1), "d", "round from the top");
  assert.equal(step(null, 1), "a", "nothing open: the first");
  assert.equal(step(null, -1), "d", "nothing open: the last");
  assert.equal(step("gone", 1), "a", "the open one isn't listed");
  const unread = { ok: (s) => s.address === "c", folded: true };
  assert.equal(step("a", 1, unread), "c", "an unread one in a folded group");
  assert.equal(step("d", -1, unread), "c");
  assert.equal(step("c", 1, unread), null, "the open one is the only unread one");
  assert.equal(step("a", 1, { ok: () => false }), null);
  assert.equal(stepSession([], "a", 1), null);
  assert.equal(stepSession([{ session: { address: "a" }, hidden: false }], "a", 1), null, "only the open one");
});

test("a session named as another agent is keeps its name; one titled only by its own agent's has none", () => {
  const titled = (title, name) => sessionTitle({ state: "live", title, cwd: "/srv/shop", foreground: { name, argv: [name], cwd: "/srv/shop" } });
  assert.equal(titled("Kiro", "claude"), "Kiro");
  assert.equal(titled("Kiro", "kiro-cli"), "shop");
  assert.equal(titled("Claude Code", "claude"), "shop");
});
