// The agents' own slash commands, for suggesting them as "/" is typed in the
// message box. Anything else typed after "/" is still sent as it is (a
// skill, a custom command). Plain functions, tested in test/slash.test.js.

import { DEFAULT_AGENT, can } from "./agents.js";
import * as claude from "./agents/claude/slash.js";
import * as codex from "./agents/codex/slash.js";
import * as kiro from "./agents/kiro/slash.js";

/** @typedef {{ name: string, help: string, args?: string }} SlashCommand */

/**
 * Each agent's own commands (in its terminal), and the ones that work in
 * Sheepy's chat until its helper says which it takes (null: none known).
 * @type {Record<string, { commands: SlashCommand[], inChat: SlashCommand[] | null }>}
 */
const AGENT_COMMANDS = { claude, codex, kiro };

/** The agent's own slash commands. */
export const slashOf = (agent) => (AGENT_COMMANDS[agent] ?? AGENT_COMMANDS[DEFAULT_AGENT]).commands;

/** Those that work in Sheepy's chat, with Sheepy's /mcp, until its helper says; null: not known. */
export const inChatOf = (agent) => withMcp((AGENT_COMMANDS[agent] ?? AGENT_COMMANDS[DEFAULT_AGENT]).inChat, agent);

/**
 * The commands to suggest for what's typed: only while it's "/" and a name
 * (no space yet), the ones starting with it first, then the ones containing
 * it. [] otherwise. `list`: the agent's own, when it said (a session Sheepy's
 * helper runs: skills and custom commands too), else Sheepy's.
 * @param {string} agent
 * @param {string} text
 * @param {SlashCommand[] | null} [list]
 */
export function slashMatches(agent, text, list = null) {
  const m = /^\/([\w:-]*)$/.exec(String(text ?? ""));
  if (!m) return [];
  const q = m[1].toLowerCase();
  const all = list?.length ? list : slashOf(agent);
  // The one with that very name first: Enter runs it, not a longer one
  // that starts the same ("/mcp", not an MCP server's "/mcp__…" prompt).
  const exact = all.filter((c) => c.name.toLowerCase() === q);
  const starts = all.filter((c) => c.name.toLowerCase() !== q && c.name.startsWith(q));
  const has = all.filter((c) => !c.name.startsWith(q) && c.name.includes(q));
  return [...exact, ...starts, ...has];
}

/** A slash command: what's sent opens the agent's own menu or runs its command, not a message. */
export const isSlash = (text) => /^\/[\w:-]+(\s|$)/.test(String(text ?? "").trim());

/**
 * Why a slash command can't be sent as typed, or null. The agents complete
 * a name on Enter: "/con" runs /config, a lone "/" whatever their list has
 * first. So "/" and the start of one of their commands aren't sent; a whole
 * name, or one they don't list here (a skill, a custom command), is.
 * @param {string} agent
 * @param {string} text
 * @param {SlashCommand[] | null} [list] the agent's own commands, when it said
 */
export function unfinishedSlash(agent, text, list = null) {
  const m = /^\/([\w:-]*)(\s|$)/.exec(String(text ?? "").trim());
  if (!m) return null;
  const name = m[1].toLowerCase();
  const all = list?.length ? list : slashOf(agent);
  if (all.some((c) => c.name === name)) return null;
  if (name && !all.some((c) => c.name.startsWith(name))) return null;
  return name ? `“/${name}” isn't a whole command: the agent would run whichever one it completes it to. Pick one below, or type its full name.`
    : "Type a command's name after the /, or pick one below.";
}

/** Sheepy's /mcp in its chat, where the agents' own is a screen they draw only in a terminal. */
export const MCP_IN_CHAT = { name: "mcp", help: "Show its MCP servers and reconnect them" };

/** The same, for an agent whose servers Sheepy can't reconnect. */
const MCP_LISTED = { name: "mcp", help: "Show its MCP servers" };

/** An agent's own commands in Sheepy's chat, with Sheepy's /mcp in place of (or as well as) theirs. */
export function withMcp(list, agent = DEFAULT_AGENT) {
  if (!list) return list;
  const reconnects = can(agent, "reconnectsMcp") || can(agent, "reloadsMcp");
  return [...list.filter((c) => c.name !== "mcp"), reconnects ? MCP_IN_CHAT : MCP_LISTED];
}
