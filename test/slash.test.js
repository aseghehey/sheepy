// lib/slash.js: each agent's registry of slash commands, what the menu
// offers in a terminal and in Sheepy's chat, how it narrows as a name is
// typed, and what Enter does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { commandNamed, commandsFor, groupLabel, isSlash, onEnter, onlyInTerminal, parseSlash, registryOf, slashMenu, unfinishedSlash } from "../src/lib/slash.js";

const names = (list) => list.map((c) => c.name);
// What Claude Code 2.1.358's helper said it takes in its chat (some of them, and a skill).
const CLAUDE_SAID = [
  { name: "compact", help: "Free up context", args: "<optional custom summarization instructions>" },
  { name: "clear", help: "Start a new session" }, { name: "usage", help: "Show session cost" }, { name: "context", help: "Show context usage" },
  { name: "model", help: "Set the AI model", args: "<model>" }, { name: "effort", help: "Set the effort", args: "<low|medium|high|xhigh|max|auto>" },
  { name: "rename", help: "Rename the conversation", args: "[name]" }, { name: "config", help: "Set a setting", args: "key=value" },
  { name: "color", help: "Set the prompt bar color" }, { name: "__remote-workflow", help: "internal" },
  { name: "review-pr", help: "Review a pull request (project skill)", args: "<pr>" }, { name: "goal", help: "Set a goal" },
];

test("in a terminal: the agent's own commands, in their groups", () => {
  const claude = commandsFor("claude");
  assert.deepEqual(names(claude).slice(0, 4), ["model", "effort", "status", "rename"]);
  assert.ok(names(claude).includes("permissions") && names(claude).includes("color"), "its terminal has them all");
  assert.deepEqual([...new Set(claude.map((c) => c.group))], ["session", "context", "project"]);
  assert.ok(!names(commandsFor("codex")).includes("effort"), "Codex's terminal has no /effort");
  assert.ok(!names(commandsFor("kiro")).includes("status"));
});

test("in Sheepy's chat: Sheepy's own, the agent's it says it takes, then the rest it takes by name; never its terminal's", () => {
  const chat = commandsFor("claude", { chat: true, said: CLAUDE_SAID });
  // Sheepy's /agent among them: a switch to another of Claude Code's agents.
  assert.deepEqual(names(chat), ["model", "effort", "status", "rename", "clear", "config", "mcp", "agent", "help", "context", "compact", "usage", "goal", "review-pr"]);
  assert.ok(!names(chat).includes("permissions"), "only in its terminal");
  assert.ok(!names(chat).includes("color"), "a terminal's look, nothing in the chat");
  assert.ok(!names(chat).includes("__remote-workflow"), "its internal ones");
  assert.equal(chat.find((c) => c.name === "model").args, "[model]", "the registry's own words");
  assert.equal(chat.find((c) => c.name === "review-pr").group, "more");
  // Before the helper says: the registry's.
  assert.ok(names(commandsFor("claude", { chat: true })).includes("init"));
  // Codex's chat: /compact goes to Codex, the rest are Sheepy's.
  assert.deepEqual(names(commandsFor("codex", { chat: true })), ["model", "effort", "status", "config", "mcp", "help", "compact"]);
  // Kiro's: Sheepy's, and the agents Kiro lists.
  assert.deepEqual(names(commandsFor("kiro", { chat: true, said: [{ name: "reviewer", help: "Reviews changes", args: "task to delegate" }] })),
    ["model", "effort", "status", "mcp", "help", "reviewer"]);
});

test("groups are headed by what they hold; the agent's own extras by its name", () => {
  assert.equal(groupLabel("session", "claude"), "Session");
  assert.equal(groupLabel("more", "kiro"), "More from Kiro");
});

test("the menu narrows as a name is typed: the very name, a name it goes by, those starting with it, containing it, then by what they do", () => {
  const all = commandsFor("claude");
  assert.equal(slashMenu("/", all), all, "a lone / lists them all");
  assert.deepEqual(names(slashMenu("/mo", all)), ["model", "memory"]);
  assert.deepEqual(names(slashMenu("/cost", all)), ["usage"], "by its alias");
  assert.equal(slashMenu("/st", all)[0].name, "status");
  assert.ok(names(slashMenu("/st", all)).includes("output-style"));
  assert.ok(names(slashMenu("/summ", all)).includes("compact"), "by what it does");
  assert.deepEqual(names(slashMenu("/MOD", all)), ["model"], "whatever the case");
  const mcp = [{ name: "mcp__github__review", help: "" }, { name: "mcp-tools", help: "" }, { name: "mcp", help: "" }];
  assert.deepEqual(names(slashMenu("/mcp", mcp)), ["mcp", "mcp__github__review", "mcp-tools"], "Enter runs the one with that very name");
});

test("the menu shows nothing once there's a space, for a message, or for a path", () => {
  const all = commandsFor("claude");
  for (const text of ["/model ", "fix /model", "", "/tmp/x", "/zzzz"]) assert.deepEqual(slashMenu(text, all), [], text);
});

test("Enter runs a command, fills in one that needs more, and opens a picker in the chat even for one that does", () => {
  const model = commandNamed("claude", "model");
  assert.equal(onEnter(model, true), "run");
  assert.equal(onEnter(commandNamed("claude", "rename"), true), "fill");
  assert.equal(onEnter({ name: "model", help: "", args: "<model>", chat: "pick", pick: "model" }, true), "run");
  assert.equal(onEnter({ name: "model", help: "", args: "<model>", chat: "pick", pick: "model" }, false), "fill", "in a terminal it's typed");
  assert.equal(onEnter(commandNamed("claude", "context"), false), "run");
});

test("a command by any name it goes by: the registry's with how it runs, else one the helper said", () => {
  assert.equal(commandNamed("claude", "cost").name, "usage");
  assert.equal(commandNamed("claude", "Model").chat, "pick");
  assert.deepEqual(commandNamed("claude", "review-pr", CLAUDE_SAID), { name: "review-pr", help: "Review a pull request (project skill)", args: "<pr>", group: "more" });
  assert.equal(commandNamed("claude", "nothing", CLAUDE_SAID), null);
  assert.equal(commandNamed("kiro", "compact").chat, "terminal");
  assert.equal(registryOf("gemini"), registryOf("claude"), "an agent Sheepy doesn't know: the usual one's");
});

test("what's typed as a command: its name and the rest", () => {
  assert.deepEqual(parseSlash("/model sonnet"), { name: "model", arg: "sonnet" });
  assert.deepEqual(parseSlash("  /compact  keep the plan \n"), { name: "compact", arg: "keep the plan" });
  assert.deepEqual(parseSlash("/my-skill:run"), { name: "my-skill:run", arg: "" });
  assert.equal(parseSlash("/tmp/x is the folder"), null);
  assert.equal(parseSlash("fix it"), null);
});

test("tells a slash command from a message", () => {
  assert.equal(isSlash("/effort"), true);
  assert.equal(isSlash("  /model sonnet"), true);
  assert.equal(isSlash("/my-skill:run do it"), true);
  assert.equal(isSlash("/tmp/x is the folder"), false);
  assert.equal(isSlash("see /model"), false);
  assert.equal(isSlash("/"), false);
});

test("half a command isn't sent: the agent would complete it to one of its own", () => {
  const all = commandsFor("claude");
  assert.match(unfinishedSlash("/", all), /Type a command's name/);
  assert.match(unfinishedSlash("/con", all), /“\/con” isn't a whole command/);
  assert.match(unfinishedSlash("/effor high", all), /“\/effor”/);
  assert.match(unfinishedSlash("/perm", commandsFor("codex")), /“\/perm”/);
  assert.equal(unfinishedSlash("/config", all), null);
  assert.equal(unfinishedSlash("/cost", all), null, "a name it goes by is whole");
  assert.equal(unfinishedSlash("/effort high", all), null);
  assert.equal(unfinishedSlash("/my-skill do it", all), null, "a name it doesn't list goes as typed");
  assert.equal(unfinishedSlash("/tmp/x is the folder", all), null, "a path isn't a command");
  assert.equal(unfinishedSlash("fix it", all), null);
});

test("a terminal's command typed in the chat says where it works, and how to get there", () => {
  assert.match(onlyInTerminal("kiro", "compact"), /^\/compact works only in Kiro's own terminal\. .*Move this session to a terminal/);
});
