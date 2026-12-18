// The agents' own slash commands, for suggesting them as "/" is typed in the
// message box. Anything else typed after "/" is still sent as it is (a
// skill, a custom command). Plain functions, tested in test/slash.test.js.

/** @typedef {{ name: string, help: string, args?: string }} SlashCommand */

/** @type {Record<"claude" | "codex", SlashCommand[]>} */
export const SLASH = {
  claude: [
    { name: "model", help: "Choose the model", args: "[model]" },
    { name: "effort", help: "Choose how hard it thinks", args: "[low|medium|high|xhigh|max]" },
    { name: "compact", help: "Summarize the conversation to free up context", args: "[instructions]" },
    { name: "clear", help: "Start over with an empty conversation" },
    { name: "context", help: "Show what's using the context" },
    { name: "cost", help: "Show what this session has used" },
    { name: "status", help: "Show the session's settings and status" },
    { name: "config", help: "Open the settings" },
    { name: "permissions", help: "See and change what it may do without asking" },
    { name: "output-style", help: "Choose how it writes its replies", args: "[style]" },
    { name: "rename", help: "Name this session", args: "<name>" },
    { name: "memory", help: "Edit its memory files" },
    { name: "agents", help: "Manage its sub-agents" },
    { name: "mcp", help: "Manage its MCP servers" },
    { name: "hooks", help: "Manage its hooks" },
    { name: "review", help: "Review a pull request", args: "[pr]" },
    { name: "init", help: "Write a CLAUDE.md for this project" },
    { name: "help", help: "List every command" },
  ],
  codex: [
    { name: "model", help: "Choose the model and reasoning effort" },
    { name: "permissions", help: "Choose what Codex may do without asking" },
    { name: "status", help: "Show the session's settings and usage" },
    { name: "compact", help: "Summarize the conversation to free up context" },
    { name: "new", help: "Start a new conversation" },
    { name: "review", help: "Review your changes" },
    { name: "diff", help: "Show the changes, including untracked files" },
    { name: "mention", help: "Mention a file", args: "<file>" },
    { name: "mcp", help: "List its MCP tools" },
    { name: "init", help: "Write an AGENTS.md for this project" },
  ],
};

/**
 * The commands to suggest for what's typed: only while it's "/" and a name
 * (no space yet), the ones starting with it first, then the ones containing
 * it. [] otherwise. `list`: the agent's own, when it said (a session Sheepy's
 * helper runs: skills and custom commands too), else Sheepy's.
 * @param {"claude" | "codex"} agent
 * @param {string} text
 * @param {SlashCommand[] | null} [list]
 */
export function slashMatches(agent, text, list = null) {
  const m = /^\/([\w:-]*)$/.exec(String(text ?? ""));
  if (!m) return [];
  const q = m[1].toLowerCase();
  const all = list?.length ? list : SLASH[agent] ?? SLASH.claude;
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
 * @param {"claude" | "codex"} agent
 * @param {string} text
 * @param {SlashCommand[] | null} [list] the agent's own commands, when it said
 */
export function unfinishedSlash(agent, text, list = null) {
  const m = /^\/([\w:-]*)(\s|$)/.exec(String(text ?? "").trim());
  if (!m) return null;
  const name = m[1].toLowerCase();
  const all = list?.length ? list : SLASH[agent] ?? SLASH.claude;
  if (all.some((c) => c.name === name)) return null;
  if (name && !all.some((c) => c.name.startsWith(name))) return null;
  return name ? `“/${name}” isn't a whole command: the agent would run whichever one it completes it to. Pick one below, or type its full name.`
    : "Type a command's name after the /, or pick one below.";
}

/** Sheepy's /mcp in its chat, where the agents' own is a screen they draw only in a terminal. */
export const MCP_IN_CHAT = { name: "mcp", help: "Show its MCP servers and reconnect them" };

/** An agent's own commands in Sheepy's chat, with Sheepy's /mcp in place of (or as well as) theirs. */
export function withMcp(list) {
  if (!list) return list;
  return [...list.filter((c) => c.name !== "mcp"), MCP_IN_CHAT];
}

/** Codex's commands that work in Sheepy's chat: its own compaction, and Sheepy's /model, /status, /config. */
export const CODEX_IN_CHAT = [
  { name: "compact", help: "Summarize the conversation to free up context" },
  { name: "model", help: "Choose the model and reasoning effort" },
  { name: "status", help: "Show the session's settings and status" },
  { name: "config", help: "Open the agent's settings" },
  MCP_IN_CHAT,
];
