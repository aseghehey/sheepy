// Codex's slash commands (lib/slash.js).

export const commands = [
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
];

/** Those that work in Sheepy's chat: its own compaction, and Sheepy's /model, /status, /config. */
export const inChat = [
  { name: "compact", help: "Summarize the conversation to free up context" },
  { name: "model", help: "Choose the model and reasoning effort" },
  { name: "status", help: "Show the session's settings and status" },
  { name: "config", help: "Open the agent's settings" },
];
