// Codex's slash commands (lib/slash.js says what each field means). Its
// helper speaks Codex's app-server protocol, where /compact is a request of
// its own and its other commands are its terminal's screens.

export const commands = [
  { name: "model", help: "Choose the model", args: "[model]", group: "session", chat: "pick", pick: "model" },
  { name: "effort", help: "Choose how hard it reasons", args: "[level]", group: "session", chat: "pick", pick: "effort", terminal: false },
  { name: "status", help: "Show the session's settings and usage", group: "session", chat: "status" },
  { name: "permissions", help: "Choose what Codex may do without asking", group: "session", chat: "terminal" },
  { name: "config", help: "Open its settings", group: "session", chat: "settings", terminal: false },
  { name: "mcp", help: "Show its MCP servers and reload them", group: "session", chat: "mcp" },
  { name: "new", help: "Start a new conversation", group: "session", chat: "terminal" },
  { name: "help", help: "List every command", group: "session", chat: "menu", terminal: false },
  { name: "compact", help: "Summarize the conversation to free up context", group: "context" },
  { name: "review", help: "Review your changes", group: "project", chat: "terminal" },
  { name: "diff", help: "Show the changes, including untracked files", group: "project", chat: "terminal" },
  { name: "mention", help: "Mention a file", args: "<file>", group: "project", chat: "terminal" },
  { name: "init", help: "Write an AGENTS.md for this project", group: "project", chat: "terminal" },
];
