// Claude Code's slash commands (lib/slash.js says what each field means).
// In Sheepy's chat it runs `claude -p`, which takes the commands its
// initialize lists (the helper passes them on): what it can't do there, it
// says "isn't available in this environment", so those are its terminal's.

export const commands = [
  { name: "model", help: "Choose the model", args: "[model]", group: "session", chat: "pick", pick: "model" },
  { name: "effort", help: "Choose how hard it thinks", args: "[low|medium|high|xhigh|max]", group: "session", chat: "pick", pick: "effort" },
  { name: "status", help: "Show the session's settings and status", group: "session", chat: "status" },
  { name: "rename", help: "Name this session", args: "<name>", group: "session" },
  { name: "clear", help: "Start over with an empty conversation", aliases: ["reset", "new"], group: "session" },
  { name: "output-style", help: "Choose how it writes its replies", args: "[style]", group: "session" },
  { name: "config", help: "Open its settings", group: "session", chat: "settings" },
  { name: "permissions", help: "See and change what it may do without asking", group: "session", chat: "terminal" },
  { name: "mcp", help: "Show its MCP servers and reconnect them", group: "session", chat: "mcp" },
  // Sheepy's own (lib/handoff.js agentCommand): Claude Code's terminal has /agents to manage them, no /agent.
  { name: "agent", help: "Switch to another of Claude Code's agents", args: "[name|none]", group: "session", chat: "switch", terminal: false },
  { name: "help", help: "List every command", group: "session", chat: "menu" },
  { name: "context", help: "Show what's using the context", group: "context" },
  { name: "compact", help: "Summarize the conversation to free up context", args: "[instructions]", group: "context" },
  { name: "usage", help: "Show what this session and your plan have used", aliases: ["cost", "stats"], group: "context" },
  { name: "init", help: "Write a CLAUDE.md for this project", group: "project" },
  { name: "code-review", help: "Review the changes or a pull request", args: "[pr]", aliases: ["review"], group: "project" },
  { name: "memory", help: "Edit its memory files", group: "project", chat: "terminal" },
  { name: "hooks", help: "Manage its hooks", group: "project", chat: "terminal" },
  // Its terminal's look: nothing to see in Sheepy's chat.
  { name: "color", help: "Colour its prompt bar", args: "[colour]", group: "session", chat: "off" },
  { name: "focus", help: "Show only your prompt and its reply", group: "session", chat: "off" },
];
