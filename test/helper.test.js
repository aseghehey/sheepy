import { test } from "node:test";
import assert from "node:assert/strict";
import { helperOf, withHelperStates, helperMachines, readEvents, NO_EVENTS, answerFor } from "../src/lib/helper.js";

const term = (address, labels = {}, extra = {}) => ({ address, state: "live", labels, foreground: { name: "Python" }, agent: null, status: null, title: "", ...extra });

test("a helper's terminal is known by its labels; others aren't", () => {
  assert.deepEqual(helperOf(term("t1", { "sheepy.helper": "6b133875abcd", "sheepy.agent": "codex" })), { key: "6b133875abcd", agent: "codex" });
  assert.deepEqual(helperOf(term("t1", { "sheepy.helper": "6b133875abcd" })), { key: "6b133875abcd", agent: "claude" });
  assert.equal(helperOf(term("t1", { "sheepy.helper": "../etc" })), null);
  assert.equal(helperOf(term("t1")), null);
  assert.equal(helperOf(null), null);
});

test("a helper's state becomes its terminal's status, title and details", () => {
  const ts = [
    term("devhost/t2", { "sheepy.helper": "aaaa1111", "sheepy.agent": "claude", "sheepy.title": "Fix checkout" }, { turn: 0 }),
    term("t3", { "sheepy.helper": "bbbb2222", "sheepy.agent": "codex" }),
    term("t4", {}, { agent: "claude", title: "plain" }),
  ];
  const got = withHelperStates(ts, {
    devhost: [{ key: "aaaa1111", state: "waiting", session: "s1", log: "/l/s1.jsonl", model: "opus", turns: 3, updated: 99 }],
    "": [{ key: "bbbb2222", state: "working", title: "Run tests" }],
  });
  assert.deepEqual(got[0].status, { app: "claude", state: "blocked" });
  assert.equal(got[0].title, "Fix checkout", "the name it was moved with, until the helper has one");
  assert.equal(got[0].turn, 3, "finished turns, for unread");
  assert.equal(got[0].status_ms, 99);
  assert.equal(got[0].agent, "claude");
  assert.deepEqual(got[0].helper, { key: "aaaa1111", agent: "claude", session: "s1", fork: null, forkAt: null, log: "/l/s1.jsonl", model: "opus", effort: null, state: "waiting", version: 1, agentName: null, efforts: null, turns: 3,
    stateAt: null, asks: [], background: [], queued: 0, inputAt: null, stopped: false, named: false, reply: undefined, failed: undefined }, "an older helper says nothing for notifications");
  assert.equal(withHelperStates([ts[0]], { devhost: [{ key: "aaaa1111", title: "Checkout fix", named: true }] })[0].helper.named, true, "a name the person gave");
  assert.equal(withHelperStates([ts[0]], { devhost: [{ key: "aaaa1111", title: "Checkout fix", named: "yes" }] })[0].helper.named, false, "only true says so");
  // The Claude Code agent it runs as: a name, else none (an older helper says nothing).
  const onDevhost = term("devhost/t2", { "sheepy.helper": "aaaa1111", "sheepy.agent": "claude" });
  const as = (agent_name) => withHelperStates([onDevhost], { devhost: [{ key: "aaaa1111", agent_name }] })[0].helper.agentName;
  assert.equal(as("oncall"), "oncall");
  assert.equal(as("demo:reviewer"), "demo:reviewer");
  for (const none of [null, undefined, "", 3, ["oncall"]]) assert.equal(as(none), null, String(none));
  // The efforts its model takes now: [] for a model with none; null where it doesn't say.
  const efforts = (e) => withHelperStates([onDevhost], { devhost: [{ key: "aaaa1111", efforts: e }] })[0].helper.efforts;
  assert.deepEqual(efforts([]), [], "none");
  assert.deepEqual(efforts(["low", "high"]), ["low", "high"]);
  assert.deepEqual(efforts(["low", 3, null, "max"]), ["low", "max"], "only names");
  for (const none of [null, undefined, "high", 3, {}]) assert.equal(efforts(none), null, String(none));
  const told = withHelperStates([ts[0]], { devhost: [{ key: "aaaa1111", reply: "All tests pass.", failed: { at: 9, text: "usage limit" } }] })[0].helper;
  assert.deepEqual([told.reply, told.failed], ["All tests pass.", { at: 9, text: "usage limit" }]);
  const none = withHelperStates([ts[0]], { devhost: [{ key: "aaaa1111", reply: null, failed: null }] })[0].helper;
  assert.deepEqual([none.reply, none.failed], [null, null], "this helper says so: no answer yet, and no failure");
  const bad = withHelperStates([ts[0]], { devhost: [{ key: "aaaa1111", reply: 4, failed: { text: "no time" } }] })[0].helper;
  assert.deepEqual([bad.reply, bad.failed], [null, null], "a failure without its time isn't one");
  // Version 7 from before this Sheepy writes neither key: not known, not "none".
  const v7 = withHelperStates([ts[0]], { devhost: [{ key: "aaaa1111", version: 7, state: "idle" }] })[0].helper;
  assert.deepEqual([v7.reply, v7.failed], [undefined, undefined]);
  const now = withHelperStates([ts[0]], { devhost: [{ key: "aaaa1111", state: "waiting", version: 7, state_at: 7, asks: [{ id: "r1", text: "Tea or coffee?" }],
    background: [{ kind: "agent", since: 5 }], queued: 2, input_at: 3, stopped: true }] })[0].helper;
  assert.deepEqual([now.stateAt, now.asks, now.background, now.queued, now.inputAt, now.stopped], [7, [{ id: "r1", text: "Tea or coffee?" }], [{ kind: "agent", since: 5 }], 2, 3, true]);
  const unsent = withHelperStates([ts[0]], { devhost: [{ key: "aaaa1111", state: "idle", version: 7, input_at: 0 }] })[0].helper;
  assert.equal(unsent.inputAt, null, "input_at 0: nothing sent yet, so no Done for it");
  const odd = withHelperStates([ts[0]], { devhost: [{ key: "aaaa1111", asks: "x", background: {} }] })[0].helper;
  assert.deepEqual([odd.asks, odd.background], [[], []], "anything else there is nothing");
  const fork = withHelperStates([ts[1]], { "": [{ key: "bbbb2222", fork: "p1", fork_at: "T1" }] })[0].helper;
  assert.equal(fork.fork, "p1", "a fork names the session it came from");
  assert.equal(fork.forkAt, "T1", "and where in it");
  assert.equal(got[1].status.state, "working");
  assert.equal(got[1].title, "Run tests");
  assert.equal(got[2], ts[2], "other terminals as they were");
  assert.equal(withHelperStates([ts[1]], {})[0].status.state, "idle", "no state yet: idle");
  assert.equal(withHelperStates([ts[1]], {})[0].title, "New session");
  assert.equal(withHelperStates([ts[0]], { devhost: [{ key: "aaaa1111", title: "Checkout timeout with large carts" }] })[0].title,
    "Checkout timeout with large carts", "the helper's name wins");
  assert.deepEqual(helperMachines(ts), ["devhost", ""]);
});

test("events: questions waiting until answered, commands, the queue, the latest error, the session", () => {
  let s = readEvents(NO_EVENTS, [
    { t: "ready", session: null },
    { t: "commands", commands: [{ name: "model", help: "Set the model", argumentHint: "" }, { name: "" }] },
    { t: "session", session: "s1", log: "/l/s1.jsonl" },
    { t: "ask", id: "r1", tool: "Bash", input: { command: "rm -f x" }, suggestions: [{ type: "addRules" }] },
    { t: "ask", id: "r2", tool: "AskUserQuestion", input: { questions: [] } },
    { t: "error", text: "rate limited" },
  ]);
  assert.deepEqual(s.asks.map((a) => a.id), ["r1", "r2"]);
  assert.deepEqual(s.asks.map((a) => a.plain), [false, false]);
  assert.equal(readEvents(NO_EVENTS, [{ t: "ask", id: 1, tool: "ExitPlanMode", input: {}, plain: true }]).asks[0].plain, true, "a name only to show, kept as that");
  assert.deepEqual(s.commands, [{ name: "model", help: "Set the model", args: undefined }]);
  assert.equal(s.session, "s1");
  assert.equal(s.log, "/l/s1.jsonl");
  assert.equal(s.error, "rate limited");
  s = readEvents(s, [{ t: "asked", id: "r1" }, { t: "ask", id: "r2", tool: "AskUserQuestion" }, { t: "status", state: "working" }, { t: "queue", texts: ["next"] }]);
  assert.deepEqual(s.asks.map((a) => a.id), ["r2"], "answered ones go, a repeat isn't added");
  assert.equal(s.error, null, "working again clears the error");
  assert.deepEqual(s.queue, ["next"]);
  assert.deepEqual(readEvents(s, [{ t: "exit", code: 0 }]).asks, []);
  assert.deepEqual(readEvents(NO_EVENTS, [null, "x", { t: "nope" }]), NO_EVENTS);
});

test("events: an error written before the window read them is the past, not told again each time the chat opens", () => {
  const past = [{ t: "ready", session: "s1" }, { t: "error", text: "Kiro doesn't let its effort be changed here" }, { t: "status", state: "idle" }];
  const opened = readEvents(NO_EVENTS, past, { replay: true });
  assert.equal(opened.error, null);
  assert.equal(opened.session, "s1", "the rest of what it said is read as ever");
  // One while the window reads them is told.
  assert.equal(readEvents(opened, [{ t: "error", text: "rate limited" }]).error, "rate limited");
  assert.equal(readEvents(NO_EVENTS, past).error, "Kiro doesn't let its effort be changed here", "read as they come, it's the latest error");
});

test("events: what it's doing, the latest of it, gone once it exits; the helper's notices until the next status", () => {
  const doing = { t: "doing", at: 5, heard: 4, steps: [{ id: "u1", tool: "Bash", what: "Run the tests", since: 1 }], tasks: [], context: { used: 10 } };
  let s = readEvents(NO_EVENTS, [doing]);
  assert.deepEqual(s.doing, { steps: doing.steps, tasks: [], context: { used: 10 }, heard: 4, at: 5 });
  s = readEvents(s, [{ ...doing, steps: [], heard: 9, at: 9 }]);
  assert.deepEqual(s.doing.steps, [], "the latest says it all");
  assert.equal(s.doing.heard, 9);
  assert.deepEqual(readEvents(s, [{ t: "exit", code: 0 }]).doing, NO_EVENTS.doing, "nothing runs once it has ended");
  // Only the helper's own notices: an agent's message isn't one.
  s = readEvents(NO_EVENTS, [{ t: "queue", texts: ["a"] }, { t: "notice", text: "from the agent" }]);
  assert.equal(s.notice, null);
  s = readEvents(s, [{ t: "notice", from: "helper", text: "no turn to go into", at: 7 }]);
  assert.deepEqual(s.notice, { text: "no turn to go into", at: 7 });
  assert.deepEqual(readEvents(s, [{ t: "doing", steps: [] }]).notice, s.notice, "it stays while nothing new is said");
  assert.equal(readEvents(s, [{ t: "status", state: "idle" }]).notice, null, "the next status is news of its own");
  assert.equal(readEvents(s, [{ t: "queue", texts: [] }]).notice, null, "nothing left waiting: nothing to say");
  assert.deepEqual(readEvents(s, [{ t: "queue", texts: ["a", "b"] }]).notice, s.notice, "still waiting: still so");
});

test("answers as the helper passes them on: Claude Code's and Codex's", () => {
  const bash = { id: "r1", tool: "Bash", kind: null, input: { command: "ls" }, suggestions: [{ type: "addRules", rules: [] }] };
  assert.deepEqual(answerFor(bash, "allow"), { id: "r1", behavior: "allow" });
  assert.deepEqual(answerFor(bash, "always"), { id: "r1", behavior: "allow", updatedPermissions: bash.suggestions });
  assert.deepEqual(answerFor(bash, "deny"), { id: "r1", behavior: "deny" });
  const q = { id: "r2", tool: "AskUserQuestion", kind: null, input: { questions: [{ question: "Which?" }] }, suggestions: [] };
  assert.deepEqual(answerFor(q, "allow", { "Which?": "S" }), { id: "r2", behavior: "allow", updatedInput: { questions: [{ question: "Which?" }], answers: { "Which?": "S" } } });
  const codex = { id: 7, tool: "Bash", kind: "item/commandExecution/requestApproval", input: {}, suggestions: [] };
  assert.deepEqual(answerFor(codex, "allow"), { id: 7, behavior: "allow", decision: "accept" });
  assert.deepEqual(answerFor(codex, "always"), { id: 7, behavior: "allow", decision: "acceptForSession" });
  assert.deepEqual(answerFor(codex, "deny"), { id: 7, behavior: "deny", decision: "decline" });
});

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { HELPER_VERSION, outdatedHelpers } from "../src/lib/helper.js";
test("the helper's version is the one Sheepy expects", () => {
  const py = readFileSync(new URL("../src-tauri/src/sheepy_agent.py", import.meta.url), "utf8");
  assert.equal(Number(/^VERSION = (\d+)$/m.exec(py)[1]), HELPER_VERSION);
});

// Sheepy restarts only the helpers older than its own version
// (outdatedHelpers), so a branch that changes the helper since it last met
// main is numbered above main's, now (AGENTS.md, "The helper's Python"):
// else the helpers already running on main's number are never restarted
// onto it. What makes the helper: the files agentd.rs joins into HELPER,
// its boot, and agentd.rs. Checked against origin/main where the clone has
// it; a shallow one (CI's checkout) hasn't, and the test says so.
test("a helper changed since the branch met main is numbered above main's", (t) => {
  const root = new URL("..", import.meta.url).pathname;
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const base = git("merge-base", "origin/main", "HEAD");
  const main = git("show", "origin/main:src-tauri/src/sheepy_agent.py");
  if (base.status !== 0 || main.status !== 0) { t.skip("no origin/main in this clone: compare the helper's VERSION with main's by hand"); return; }
  const agentd = readFileSync(new URL("../src-tauri/src/agentd.rs", import.meta.url), "utf8");
  const joined = /const HELPER: &str = concat!\(([^;]*)\);/.exec(agentd);
  assert.ok(joined, "agentd.rs joins HELPER with concat!");
  const parts = [...joined[1].matchAll(/include_str!\("([^"]+)"\)/g)].map(([, p]) => `src-tauri/src/${p}`);
  assert.ok(parts.includes("src-tauri/src/sheepy_agent.py"), parts.join(" "));
  const changed = git("diff", "--quiet", base.stdout.trim(), "--", ...parts, "src-tauri/src/helper_boot.py", "src-tauri/src/agentd.rs").status !== 0;
  const mains = Number(/^VERSION = (\d+)$/m.exec(main.stdout)[1]);
  if (changed) assert.ok(HELPER_VERSION > mains, `the helper changed since this branch met main: its VERSION (${HELPER_VERSION}) must be main's plus one, ${mains + 1}`);
  else assert.ok(HELPER_VERSION >= mains, `never below main's (${mains}): ${HELPER_VERSION}`);
});

test("a session on an older helper is moved to this one only when a restart would end nothing", () => {
  const t = (key, helper) => ({ address: key, state: "live", helper: { key, state: "idle", version: 7, session: "s", turns: 3, background: [], queued: 0, ...helper } });
  // At the next version: helpers that say what still runs (7 on).
  const next = [
    t("idle"), t("command", { background: [{ kind: "command", since: 1 }] }), t("agent", { background: [{ kind: "agent", since: 1 }] }),
    t("queued", { queued: 1 }), t("working", { state: "working" }), t("waiting", { state: "waiting" }), t("exited", { state: "exited" }),
    t("current", { version: 8 }), t("no session", { session: null }), { ...t("ended"), state: "dead" },
    // Ones too old to say (6 and before): only before their first turn, when nothing can be running yet.
    t("old, unused", { version: 6, turns: 0 }), t("old, used", { version: 6 }), t("unversioned", { version: null, turns: 0 }),
  ];
  assert.deepEqual(outdatedHelpers(next, 8).map((x) => x.address), ["idle", "old, unused"]);
  // This version (14: it says the efforts its model takes, and an effort
  // for a model without one is no error; 13: records its machine's boot and
  // its own start, and writes its state whole, through a full disk; 12: a
  // Codex chat's state says the model its turns run on, and a resumed thread
  // keeps its name as the person's; 11: each agent's part of the helper is
  // its own, Kiro is one of them; 10: says what the agent is doing, its
  // background tasks and how full its context is, and steers Codex; 9:
  // commands taken are remembered across a restart, its folder is the
  // person's alone): 13's, 12's, 11's, 10's, 9's, 8's and 7's sessions, as
  // they are when this Sheepy is installed, moved once each is idle with
  // nothing running, and 6's only before their first turn.
  assert.equal(HELPER_VERSION, 14);
  assert.deepEqual(outdatedHelpers([t("13, idle", { version: 13 }), t("13, working", { version: 13, state: "working" }), t("12, idle", { version: 12 }), t("12, working", { version: 12, state: "working" }), t("11, idle", { version: 11 }), t("11, working", { version: 11, state: "working" }), t("10, idle", { version: 10 }), t("10, working", { version: 10, state: "working" }), t("9, idle", { version: 9 }), t("9, working", { version: 9, state: "working" }), t("8, idle", { version: 8 }), t("8, working", { version: 8, state: "working" }), t("7, idle"), t("7, working", { state: "working" }), t("old, unused", { version: 6, turns: 0 }), t("old, used", { version: 6 }), t("this", { version: 14 })]).map((x) => x.address),
    ["13, idle", "12, idle", "11, idle", "10, idle", "9, idle", "8, idle", "7, idle", "old, unused"]);
});

test("Codex's questions are answered by each question's id; an MCP server's request accepted or declined", () => {
  const q = { id: 9, tool: "AskUserQuestion", kind: "item/tool/requestUserInput", suggestions: [],
    input: { questions: [{ id: "size", question: "Which size?", options: [{ label: "S" }] }, { id: "why", question: "Why?" }] } };
  assert.deepEqual(answerFor(q, "allow", { "Which size?": "S", "Why?": "smaller is faster" }),
    { id: 9, behavior: "allow", result: { answers: { size: { answers: ["S"] }, why: { answers: ["smaller is faster"] } } } });
  assert.deepEqual(answerFor(q, "deny"), { id: 9, behavior: "deny", result: { answers: {} } });
  const mcp = { id: 3, tool: "Question", kind: "mcpServer/elicitation/request", input: {}, suggestions: [] };
  assert.deepEqual(answerFor(mcp, "allow"), { id: 3, behavior: "allow", result: { action: "accept", content: {} } });
  assert.deepEqual(answerFor(mcp, "deny"), { id: 3, behavior: "deny", result: { action: "decline" } });
});

test("/mcp's events: the latest list, or why it failed with the last list kept", () => {
  const list = [{ name: "github", status: "connected", tools: 2 }];
  assert.equal(readEvents(NO_EVENTS, []).mcp, null);
  const got = readEvents(NO_EVENTS, [{ t: "mcp", servers: list }]);
  assert.deepEqual(got.mcp, { servers: list, error: null });
  assert.deepEqual(readEvents(got, [{ t: "mcp", error: "refused" }]).mcp, { servers: list, error: "refused" });
  assert.deepEqual(readEvents(NO_EVENTS, [{ t: "mcp" }]).mcp, { servers: null, error: "Couldn't read its MCP servers" });
});
