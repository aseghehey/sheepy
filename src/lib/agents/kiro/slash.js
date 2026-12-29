// Kiro's slash commands (lib/slash.js).

export const commands = [
  { name: "model", help: "Choose the model", args: "[model]" },
  { name: "effort", help: "Choose how hard it thinks", args: "[level]" },
  { name: "compact", help: "Summarize the conversation to free up context" },
  { name: "clear", help: "Start over with an empty conversation" },
  { name: "context", help: "Show and manage its context files" },
  { name: "usage", help: "Show what your plan has used" },
  { name: "agent", help: "Switch to another of its agents" },
  { name: "tools", help: "List its tools" },
  { name: "mcp", help: "Show its MCP servers" },
  { name: "rewind", help: "Go back to an earlier message" },
  { name: "help", help: "List every command" },
];

/** Those that work in Sheepy's chat: Sheepy's /model, /effort and /status. */
export const inChat = [
  { name: "model", help: "Choose the model" },
  { name: "effort", help: "Choose how hard it thinks" },
  { name: "status", help: "Show the session's settings and status" },
];
