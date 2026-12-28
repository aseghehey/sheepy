import { test } from "node:test";
import assert from "node:assert/strict";
import {
  plausibleAgent, agentList, sourceHeading, agentRows, rememberAgent, recentAgents, agentStore, agentsKey,
  AGENTS_FRESH_MS, AGENTS_KEPT_MS, RECENT_AGENTS, RECENT_KEY,
} from "../src/lib/claudeAgents.js";

const A = (name, source = "user", description = "", plugin = null) => ({ name, description, source, plugin });

test("an agent's name is the same plausible one the helper and Rust take", () => {
  for (const ok of ["reviewer", "on-call_2", "a.b", "demo:reviewer", "x:y:z:w", "R2", "a".repeat(64)]) assert.equal(plausibleAgent(ok), true, ok);
  for (const bad of ["", "-rm", ".hidden", "a b", "a/b", "a;b", "x:", ":x", "a:b:c:d:e", "a".repeat(65), "naïve", "a\nb", null, undefined, 3, {}])
    assert.equal(plausibleAgent(bad), false, String(bad));
});

test("the listing keeps only well-formed agents, each once, and says what it passed over", () => {
  const got = agentList({
    agents: [
      { name: "reviewer", description: "Reviews diffs", source: "user", plugin: null, path: "/h/.claude/agents/reviewer.md" },
      { name: "reviewer", description: "a twin", source: "project" },
      { name: "has space", description: "x", source: "user" },
      null,
      "oncall",
      { name: "oncall", description: 7, source: "project" },
      { name: "demo:lint", description: "Lints", source: "plugin", plugin: " demo " },
      { name: "odd:one", source: "plugin", plugin: "" },
      { name: "who", source: "elsewhere" },
    ],
    skipped: [{ path: "/p/.claude/agents/x.md", why: "has no name" }, null, { why: "no path" }],
    partial: true,
  });
  assert.deepEqual(got.agents, [
    A("reviewer", "user", "Reviews diffs"),
    A("oncall", "project"),
    A("demo:lint", "plugin", "Lints", "demo"),
    A("odd:one", "plugin"),
    A("who", "user"),
  ]);
  assert.deepEqual(got.skipped, [{ path: "/p/.claude/agents/x.md", why: "has no name" }]);
  assert.equal(got.partial, true);
  for (const nothing of [null, undefined, {}, { agents: "x", skipped: 3 }, "text"])
    assert.deepEqual(agentList(nothing), { agents: [], skipped: [], partial: false });
});

test("each agent's section is named for where it comes from", () => {
  assert.equal(sourceHeading(A("a")), "Yours");
  assert.equal(sourceHeading(A("a", "project")), "This project");
  assert.equal(sourceHeading(A("d:a", "plugin", "", "demo")), "Plugin demo");
  assert.equal(sourceHeading(A("d:a", "plugin")), "Plugins");
});

const LIST = [
  A("oncall", "project", "Pages through alerts"),
  A("reviewer", "user", "Reviews a diff for bugs"),
  A("writer", "user", "Drafts release notes"),
  A("zeta:review-bot", "plugin", "Second opinion", "zeta"),
  A("alpha:triage", "plugin", "Sorts new issues", "alpha"),
  A("api-reviewer", "project", "Checks an API change"),
];
const shown = (rows) => rows.map((r) => (r.kind === "default" ? "Default" : `${r.heading}: ${r.agent.name}`));

test("with nothing typed: Default, then the ones chosen lately, then yours, this project's and each plugin's", () => {
  assert.deepEqual(shown(agentRows(LIST, "", [])), [
    "Default",
    "Yours: reviewer", "Yours: writer",
    "This project: api-reviewer", "This project: oncall",
    "Plugin alpha: alpha:triage", "Plugin zeta: zeta:review-bot",
  ]);
  // Lately chosen first, newest first, and not again in their section; a
  // recent one that isn't here any more (or a twin in the list) left out.
  assert.deepEqual(shown(agentRows(LIST, "  ", ["zeta:review-bot", "gone", "oncall", "zeta:review-bot"])), [
    "Default",
    "Recent: zeta:review-bot", "Recent: oncall",
    "Yours: reviewer", "Yours: writer",
    "This project: api-reviewer",
    "Plugin alpha: alpha:triage",
  ]);
  assert.deepEqual(shown(agentRows([], "", ["oncall"])), ["Default"]);
  assert.deepEqual(shown(agentRows(undefined, undefined, undefined)), ["Default"]);
});

test("typing narrows to names, then words of names, then descriptions, case aside", () => {
  assert.deepEqual(shown(agentRows(LIST, "REV", [])), [
    "Yours: reviewer",
    "This project: api-reviewer",
    "Plugin zeta: zeta:review-bot",
  ]);
  // A description match comes after a name match in the same section.
  assert.deepEqual(shown(agentRows(LIST, "re", [])), [
    "Yours: reviewer", "Yours: writer",
    "This project: api-reviewer",
    "Plugin zeta: zeta:review-bot",
  ]);
  assert.deepEqual(shown(agentRows(LIST, "alerts", [])), ["This project: oncall"]);
  assert.deepEqual(shown(agentRows(LIST, "nothing like it", [])), []);
  // "Default" stays while what's typed could be it.
  assert.deepEqual(shown(agentRows(LIST, "def", [])), ["Default"]);
  assert.deepEqual(shown(agentRows(LIST, "no agent", [])), ["Default"]);
  // Recent ones narrowed too, best match first.
  assert.deepEqual(shown(agentRows(LIST, "rev", ["zeta:review-bot", "writer", "reviewer"])), [
    "Recent: reviewer", "Recent: zeta:review-bot",
    "This project: api-reviewer",
  ]);
});

test("the ones chosen lately: newest first, each once, only plausible names, at most five", () => {
  assert.deepEqual(rememberAgent([], "oncall"), ["oncall"]);
  assert.deepEqual(rememberAgent(["a", "oncall", "b"], "oncall"), ["oncall", "a", "b"]);
  assert.deepEqual(rememberAgent(["a", "b", "c", "d", "e"], "f"), ["f", "a", "b", "c", "d"]);
  assert.equal(rememberAgent(["a", "b", "c", "d", "e", "f"], null).length, RECENT_AGENTS);
  assert.deepEqual(rememberAgent(["a", "bad name", 3, null], "x y"), ["a"]);
  assert.deepEqual(rememberAgent("junk", "a"), ["a"]);
  const store = (v) => ({ getItem: (k) => (k === RECENT_KEY ? v : null) });
  assert.deepEqual(recentAgents(store(JSON.stringify(["oncall", "bad name", "reviewer"]))), ["oncall", "reviewer"]);
  for (const odd of [null, "", "{", "\"text\"", "{}", "42"]) assert.deepEqual(recentAgents(store(odd)), [], String(odd));
  assert.deepEqual(recentAgents(null), []);
  assert.deepEqual(recentAgents({ getItem() { throw new Error("no storage"); } }), []);
});

test("the agents are kept per machine and folder a short while, asked once at a time", async () => {
  let t = 1000;
  const asked = [];
  let answer = { agents: [{ name: "oncall", source: "project" }] };
  const store = agentStore(async (m, f) => { asked.push(agentsKey(m, f)); return answer; }, () => t);
  assert.deepEqual(store.look("devdesk", "/srv/shop"), { list: null, stale: true });
  // Two asks at once (the picker opened twice): one question.
  const [a, b] = await Promise.all([store.ask("devdesk", "/srv/shop"), store.ask("devdesk", "/srv/shop")]);
  assert.deepEqual(asked, ["devdesk|/srv/shop"]);
  assert.deepEqual(a, b);
  assert.deepEqual(a.list.agents.map((x) => x.name), ["oncall"]);
  assert.deepEqual(store.look("devdesk", "/srv/shop"), { list: a.list, stale: false });
  // Another folder, or the same folder here, is another question.
  assert.equal(store.look("devdesk", "/srv/other").list, null);
  assert.equal(store.look(null, "/srv/shop").list, null);
  t += AGENTS_FRESH_MS + 1;
  assert.deepEqual(store.look("devdesk", "/srv/shop"), { list: a.list, stale: true });
  answer = { agents: [] };
  const again = await store.ask("devdesk", "/srv/shop");
  assert.deepEqual(asked, ["devdesk|/srv/shop", "devdesk|/srv/shop"]);
  assert.deepEqual(again.list.agents, []);
  t += AGENTS_KEPT_MS + 1;
  assert.deepEqual(store.look("devdesk", "/srv/shop"), { list: null, stale: true });
});

test("a failed ask says why and keeps what was known", async () => {
  let t = 0;
  let fail = null;
  const store = agentStore(async () => { if (fail) throw fail; return { agents: [{ name: "reviewer" }] }; }, () => t);
  const first = await store.ask(null, "~/code");
  fail = new Error("python3 isn't installed there");
  t += AGENTS_FRESH_MS + 1;
  assert.deepEqual(await store.ask(null, "~/code"), { error: "python3 isn't installed there" });
  assert.equal(store.look(null, "~/code").list, first.list);
  fail = "timed out";
  assert.deepEqual(await store.ask(null, "~/code"), { error: "timed out" });
  // A throw before any promise is still an answer, not a crash.
  const sync = agentStore(() => { throw new Error("no machine"); });
  assert.deepEqual(await sync.ask("vps", "/srv"), { error: "no machine" });
  // And it can be asked again after.
  assert.deepEqual(await sync.ask("vps", "/srv"), { error: "no machine" });
});
