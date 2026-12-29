// Kiro's slash commands (lib/slash.js says what each field means). Its
// helper speaks ACP, where Kiro takes no slash commands of its own (it lists
// its agents as commands, which the helper passes on): text after a "/" is a
// message to the model, which answers as if it ran it. So its own commands
// are its terminal's, apart from the model, effort and status, which are
// Sheepy's there.

export const commands = [
  { name: "model", help: "Choose the model", args: "[model]", group: "session", chat: "pick", pick: "model" },
  { name: "effort", help: "Choose how hard it thinks", args: "[level]", group: "session", chat: "pick", pick: "effort" },
  { name: "status", help: "Show the session's settings and status", group: "session", chat: "status", terminal: false },
  { name: "mcp", help: "Show its MCP servers", group: "session", chat: "mcp" },
  { name: "clear", help: "Start over with an empty conversation", group: "session", chat: "terminal" },
  { name: "agent", help: "Switch to another of its agents", group: "session", chat: "terminal" },
  { name: "help", help: "List every command", group: "session", chat: "menu" },
  { name: "compact", help: "Summarize the conversation to free up context", group: "context", chat: "terminal" },
  { name: "context", help: "Show and manage its context files", group: "context", chat: "terminal" },
  { name: "usage", help: "Show what your plan has used", group: "context", chat: "terminal" },
  { name: "tools", help: "List its tools", group: "project", chat: "terminal" },
  { name: "rewind", help: "Go back to an earlier message", group: "project", chat: "terminal" },
];
