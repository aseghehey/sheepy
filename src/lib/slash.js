// The slash commands, one menu for every agent. Each agent declares its
// commands in one registry (agents/<agent>/slash.js), an entry per command:
//
//   name     what's typed after the "/"
//   help     what it does, in a few words
//   args     what it takes: "<x>" needs it (Enter fills in "/name "), "[x]" may
//   aliases  other names it goes by
//   group    where it sits in the menu (GROUPS)
//   chat     how it runs in Sheepy's chat (CHAT_RUNS), "agent" when not said
//   pick     for chat "pick": which picker ("model" or "effort")
//   terminal false when the agent's terminal has no such command
//
// In a terminal every command is typed into the agent, which draws its own
// menu. In Sheepy's chat the helper says which of the agent's own commands it
// takes (Claude Code's skills and custom commands too): those are offered with
// Sheepy's own, and the rest of the registry's only where it says how they run
// here. Plain functions, tested in test/slash.test.js.

import { DEFAULT_AGENT, agentNamed } from "./agents.js";
import * as claude from "./agents/claude/slash.js";
import * as codex from "./agents/codex/slash.js";
import * as kiro from "./agents/kiro/slash.js";

/**
 * @typedef {{ name: string, help: string, args?: string, aliases?: string[], group?: string,
 *   chat?: "agent" | "pick" | "status" | "mcp" | "settings" | "switch" | "menu" | "terminal" | "off", pick?: "model" | "effort", terminal?: boolean }} SlashCommand
 */

const REGISTRIES = /** @type {Record<string, { commands: SlashCommand[] }>} */ ({ claude, codex, kiro });

/** The menu's groups, in order; "more" is what the agent lists that the registry doesn't. */
export const GROUPS = ["session", "context", "project", "more"];

/** A group's heading. */
export const groupLabel = (group, agent) => ({ session: "Session", context: "Context", project: "Project" })[group] ?? `More from ${agentNamed(agent).short}`;

/**
 * How a command runs in Sheepy's chat:
 *   agent     sent to the agent, which runs it
 *   pick      Sheepy's picker of its values (`pick`) when given none; given one, that one
 *   status    Sheepy's card of the session's settings
 *   mcp       Sheepy's card of its MCP servers
 *   settings  Agent settings (given more, it goes to the agent)
 *   switch    Sheepy's switch to another of the agent's own agents (Claude Code's): alone, the list; given one, that one
 *   menu      this menu, every command in it
 *   terminal  only in the agent's terminal: not offered, and typed, Sheepy says how to get there
 *   off       means nothing in Sheepy's chat (a terminal's look): not offered, sent as typed
 */
export const CHAT_RUNS = ["agent", "pick", "status", "mcp", "settings", "switch", "menu", "terminal", "off"];

/** Runs Sheepy does itself in its chat: offered whatever the agent lists. */
const SHEEPYS = new Set(["pick", "status", "mcp", "settings", "switch", "menu"]);

/** An agent's registry (the default agent's, for one Sheepy doesn't know). */
export const registryOf = (agent) => (REGISTRIES[agent] ?? REGISTRIES[DEFAULT_AGENT]).commands;

const runOf = (c) => c.chat ?? "agent";
const lower = (s) => String(s ?? "").toLowerCase();
const named = (c, name) => lower(c.name) === lower(name) || (c.aliases ?? []).some((a) => lower(a) === lower(name));

/**
 * The commands to offer, in the menu's order (by group, then as listed;
 * the agent's own extras by name). `chat`: in Sheepy's chat, else in a
 * terminal. `said`: the commands the helper says the agent takes there
 * (null: it hasn't said).
 * @param {string} agent
 * @param {{ chat?: boolean, said?: { name: string, help?: string, args?: string }[] | null }} [where]
 * @returns {SlashCommand[]}
 */
export function commandsFor(agent, { chat = false, said = null } = {}) {
  const registry = registryOf(agent);
  if (!chat) return order(registry.filter((c) => c.terminal !== false));
  const listed = said ?? null;
  const offered = registry.filter((c) => SHEEPYS.has(runOf(c)) || (runOf(c) === "agent" && (!listed || listed.some((s) => named(c, s.name)))));
  const extras = (listed ?? [])
    .filter((s) => s?.name && !s.name.startsWith("__") && !registry.some((c) => named(c, s.name)))
    .map((s) => ({ name: s.name, help: s.help ?? "", args: s.args || undefined, group: "more" }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return order([...offered, ...extras]);
}

const order = (list) => GROUPS.flatMap((g) => list.filter((c) => (GROUPS.includes(c.group ?? "") ? c.group : "more") === g));

/**
 * A command of the agent's by a name it goes by, wherever it runs: the
 * registry's first (with how it runs in the chat), then one the helper said.
 * @param {string} agent
 * @param {string} name
 * @param {{ name: string, help?: string, args?: string }[] | null} [said]
 * @returns {SlashCommand | null}
 */
export function commandNamed(agent, name, said = null) {
  const own = registryOf(agent).find((c) => named(c, name));
  if (own) return own;
  const s = (said ?? []).find((c) => named(c, name));
  return s ? { name: s.name, help: s.help ?? "", args: s.args || undefined, group: "more" } : null;
}

/** What's typed as a command: its name and what follows; null for anything else. */
export function parseSlash(text) {
  const m = /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(String(text ?? "").trim());
  return m ? { name: m[1], arg: (m[2] ?? "").trim() } : null;
}

/**
 * The menu for what's typed: only while it's "/" and a name (no space
 * yet). With nothing after the "/", every command in its groups; else the
 * matches, best first: the very name, one it goes by, those starting with
 * it, those containing it, then those whose help says it.
 * @param {string} text
 * @param {SlashCommand[]} list commandsFor's
 * @returns {SlashCommand[]}
 */
export function slashMenu(text, list) {
  const m = /^\/([\w:-]*)$/.exec(String(text ?? ""));
  if (!m) return [];
  const q = lower(m[1]);
  if (!q) return list;
  const names = (c) => [lower(c.name), ...(c.aliases ?? []).map(lower)];
  const ranks = [
    (c) => lower(c.name) === q,
    (c) => names(c).includes(q),
    (c) => names(c).some((n) => n.startsWith(q)),
    (c) => names(c).some((n) => n.includes(q)),
    (c) => q.length > 1 && lower(c.help).split(/[^a-z0-9]+/).some((w) => w.startsWith(q)),
  ];
  const seen = new Set();
  return ranks.flatMap((rank) => list.filter((c) => !seen.has(c) && rank(c) && seen.add(c)));
}

/** What Enter does with a command chosen in the menu: "fill" in "/name " for one that needs more, else "run". */
export const onEnter = (c, chat) => (c.args?.startsWith("<") && !(chat && runOf(c) === "pick") ? "fill" : "run");

/** A slash command: what's sent opens the agent's own menu or runs its command, not a message. */
export const isSlash = (text) => /^\/[\w:-]+(\s|$)/.test(String(text ?? "").trim());

/**
 * Why a slash command can't be sent as typed, or null. The agents complete
 * a name on Enter: "/con" runs /config, a lone "/" whatever their list has
 * first. So "/" and the start of one of their commands aren't sent; a whole
 * name, or one they don't list (a skill, a custom command), is.
 * @param {string} text
 * @param {SlashCommand[]} list commandsFor's
 */
export function unfinishedSlash(text, list) {
  const m = /^\/([\w:-]*)(\s|$)/.exec(String(text ?? "").trim());
  if (!m) return null;
  const name = lower(m[1]);
  const names = list.flatMap((c) => [lower(c.name), ...(c.aliases ?? []).map(lower)]);
  if (names.includes(name)) return null;
  if (name && !names.some((n) => n.startsWith(name))) return null;
  return name ? `“/${name}” isn't a whole command: the agent would run whichever one it completes it to. Pick one below, or type its full name.`
    : "Type a command's name after the /, or pick one below.";
}

/** What Sheepy says of a command typed in its chat that works only in the agent's terminal. */
export const onlyInTerminal = (agent, name) =>
  `/${name} works only in ${agentNamed(agent).short}'s own terminal. To use it, move this session there: ⌘K, then “Move this session to a terminal”.`;
