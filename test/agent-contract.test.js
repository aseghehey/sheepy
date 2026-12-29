// What every agent in agents.json has to have for the window, whichever it
// is. A new agent passes these before anything else is written for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AGENTS, AGENT_IDS, DEFAULT_AGENT, agentId, agentNamed, agentNames, can, isAgent, otherAgent } from "../src/lib/agents.js";
import { SETTINGS_AGENTS, getSetting, setSetting, settingsOf } from "../src/lib/agentSettings.js";
import { helperOf } from "../src/lib/helper.js";
import { logReader, sessionOfLog } from "../src/lib/logs.js";
import { agentOf, sessionTitle, windows } from "../src/lib/sessions.js";
import { CHAT_RUNS, GROUPS, registryOf } from "../src/lib/slash.js";
import { PALETTES } from "../src/lib/themes.js";

const icons = readFileSync(new URL("../src/components/icons.tsx", import.meta.url), "utf8");
const U = "00000000-0000-4000-8000-000000000019";

// Each agent's log of one short conversation: where it is, the session it
// is, and its lines: "Add a health check" → a command → "Added /health.".
const LOGS = {
  claude: { file: `/home/me/.claude/projects/-srv-shop/${U}.jsonl`, session: U, lines: [
    { type: "user", message: { content: "Add a health check" } },
    { type: "assistant", uuid: "u1", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "src" }] } },
    { type: "assistant", uuid: "u2", message: { id: "m2", model: "claude-opus-5-5", content: [{ type: "text", text: "Added /health." }] } },
  ] },
  codex: { file: `/home/me/.codex/sessions/2026/12/01/rollout-2026-12-01T15-45-27-${U}.jsonl`, session: U, lines: [
    { type: "event_msg", payload: { type: "task_started", turn_id: "T1" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Add a health check" }] } },
    { type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: "{\"cmd\":\"ls\"}", call_id: "c1" } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "src" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Added /health." }] } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "T1" } },
  ] },
  kiro: { file: `/home/me/.kiro/sessions/0123456789abcdef/sess_${U}/messages.jsonl`, session: `sess_${U}`, lines: [
    { id: "m1", payload: { type: "user", content: "Add a health check" } },
    { id: "m2", payload: { type: "turn_start", turnId: "T1" } },
    { id: "m3", payload: { type: "tool_call", toolCallId: "c1", toolName: "execute_bash", args: { command: "ls" }, turnId: "T1" } },
    { id: "m4", payload: { type: "tool_result", toolCallId: "c1", content: "src", success: true, turnId: "T1" } },
    { id: "m5", payload: { type: "assistant", operationType: "Say", content: "Added /health.", turnId: "T1" } },
    { id: "m6", payload: { type: "turn_end", turnId: "T1", stopReason: "end_turn" } },
  ] },
};

test("the manifest says the same things of every agent", () => {
  assert.deepEqual(Object.keys(LOGS), AGENT_IDS, "each has a log to test here");
  const first = AGENTS[DEFAULT_AGENT];
  for (const id of AGENT_IDS) {
    const a = AGENTS[id];
    assert.deepEqual(Object.keys(a), Object.keys(first), id);
    assert.deepEqual(Object.keys(a.features), Object.keys(first.features), id);
    assert.ok(Object.values(a.features).every((f) => typeof f === "boolean"), id);
    assert.ok(a.label && a.short && a.program && a.quit.startsWith("/"), id);
    assert.ok(a.processNames.includes(a.program), id);
    assert.ok(a.resume.includes("{session}"), id);
    assert.ok(a.install.command && a.install.signIn && a.install.docs.startsWith("https://"), id);
    // Its badge after a session's title (lib/rowBadges/agent.ts): an icon of
    // components/icons.tsx, its own, and its hue for light and dark themes,
    // or none to be drawn in the theme's text colour.
    assert.match(a.badge.icon, /^[A-Z]\w*Icon$/, id);
    assert.match(icons, new RegExp(`^export const ${a.badge.icon} = `, "m"), `${id}'s icon is in icons.tsx`);
    assert.ok(a.badge.hue === null || (/^#[0-9a-f]{6}$/i.test(a.badge.hue.light) && /^#[0-9a-f]{6}$/i.test(a.badge.hue.dark)), id);
    // Its logo: drawn as the agent's (`logo("<id>", …)`), shown in its own
    // colours in the themes `colourOn` names ("light", "dark", a colour
    // theme's id) and else in its tone; `outer` its colours where they meet
    // the badge's tint, which the tone tests check read 3:1 just there
    // (ui-test/composer-badges.test.tsx).
    assert.match(icons, new RegExp(`^export const ${a.badge.icon} = \\([^)]*\\) => logo\\("${id}", `, "m"), `${id}'s icon is its logo`);
    const themes = ["light", "dark", ...PALETTES.map((p) => p.id)];
    assert.ok(Array.isArray(a.badge.logo.colourOn) && a.badge.logo.colourOn.every((t) => themes.includes(t)), id);
    assert.ok(a.badge.logo.outer.length && a.badge.logo.outer.every((c) => /^#[0-9a-f]{6}$/.test(c)), id);
    // A logo that is a tile of its own is never drawn in its colours on the
    // row's tile (a square in a square): its glyph alone, in the tone.
    assert.equal(typeof a.badge.logo.tile, "boolean", id);
    if (a.badge.logo.tile) assert.deepEqual(a.badge.logo.colourOn, [], id);
  }
  assert.equal(new Set(AGENT_IDS.map((id) => AGENTS[id].badge.icon)).size, AGENT_IDS.length, "an icon each");
});

for (const id of AGENT_IDS) {
  const { file, session, lines } = LOGS[id];

  test(`${id}: its terminal is known, listed and named`, () => {
    for (const name of AGENTS[id].processNames) {
      const t = { address: "t1", state: "live", foreground: { name, argv: [`/home/me/bin/${name}`], cwd: "/srv/shop" }, title: AGENTS[id].untitled[0] ?? "" };
      assert.equal(agentOf(t), id);
      assert.equal(sessionTitle(t), "shop", "not by its agent's name");
      assert.deepEqual(windows([t]).flatMap((g) => g.sessions.map((s) => s.agent)), [id]);
    }
    assert.equal(helperOf({ labels: { "sheepy.helper": "6b133875abcd", "sheepy.agent": id } }).agent, id);
  });

  test(`${id}: its log is its session's, and reads as a conversation that can be forked`, () => {
    assert.equal(sessionOfLog(file), session);
    const t = logReader(id);
    lines.forEach((l, i) => t.feed(JSON.stringify(l), i * 100));
    t.feed("not json");
    assert.deepEqual(t.entries.map((e) => e.kind), ["user", "tools", "assistant"]);
    assert.equal(t.entries[0].text, "Add a health check");
    assert.deepEqual(t.entries[1].items.map((i) => [i.command, i.result, i.error]), [["ls", "src", false]]);
    assert.equal(t.entries[2].text, "Added /health.");
    const at = t.latestPoint();
    assert.ok(at);
    assert.deepEqual(t.forkPoint(2), { at, draft: null });
    assert.equal(t.forkPoint(0), null, "nothing before the first message");
    assert.equal(t.forkPoint(1), null, "not from a tool call");
    assert.equal(t.ends[at], 3);
  });

  test(`${id}: its slash commands are one registry, each entry saying what it is and how it runs`, () => {
    const registry = registryOf(id);
    assert.ok(registry.length > 3);
    for (const c of registry) {
      assert.ok(/^[\w-]+$/.test(c.name) && c.help, `${id} /${c.name}`);
      assert.ok(GROUPS.includes(c.group), `${id} /${c.name}'s group`);
      assert.ok(CHAT_RUNS.includes(c.chat ?? "agent"), `${id} /${c.name} says how it runs in the chat`);
      assert.equal(c.chat === "pick", ["model", "effort"].includes(c.pick), `${id} /${c.name}: a picker says which`);
      if (c.chat === "switch") assert.ok(can(id, "hasAgents") && c.terminal === false, `${id} /${c.name}: a switch to its own agents is Sheepy's, for an agent that has them`);
    }
    assert.equal(new Set(registry.map((c) => c.name)).size, registry.length, `${id}: each command once`);
  });

  test(`${id}: its settings can be changed exactly when it says so`, () => {
    assert.equal(SETTINGS_AGENTS.includes(id), can(id, "settingsFile"));
    if (!can(id, "settingsFile")) return;
    const { key } = settingsOf(id)[0];
    assert.equal(getSetting(id, setSetting(id, "", key, "x"), key), "x");
  });
}

test("an agent Sheepy doesn't know can do nothing, and reads as the usual one", () => {
  for (const id of ["gemini", "toString", null, undefined]) {
    assert.equal(isAgent(id), false);
    assert.equal(can(id, "subAgentLogs"), false);
    assert.equal(agentId(id), DEFAULT_AGENT);
    assert.equal(agentNamed(id), AGENTS[DEFAULT_AGENT]);
    assert.equal(otherAgent(id), null);
  }
  assert.ok(logReader("gemini") instanceof logReader(DEFAULT_AGENT).constructor);
  assert.equal(registryOf("gemini"), registryOf(DEFAULT_AGENT));
});

test("the agents' names, in a sentence and in a list of mostly the usual one's sessions", () => {
  assert.equal(agentNames(), "Claude Code, Codex and Kiro");
  assert.equal(otherAgent("claude"), null);
  assert.equal(otherAgent("kiro"), "Kiro");
});

test("a reader has to say how its log is read", async () => {
  const { Transcript } = await import("../src/lib/parse.js");
  assert.throws(() => new Transcript().feed("{}"), /each agent's reader/);
});
