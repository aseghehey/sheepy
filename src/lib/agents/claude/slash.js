// Claude Code's slash commands (lib/slash.js).

export const commands = [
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
];

// Its helper says which work in Sheepy's chat.
export const inChat = null;
