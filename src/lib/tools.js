// How a tool's name reads in a conversation's "N tool calls" line.
// Tested in test/tools.test.js.

/**
 * An MCP tool's own name, without its server ("mcp__github__create_issue"
 * → "create_issue", "mcp__asana-mcp__asana___UpdateTask" → "UpdateTask");
 * other names as they are.
 */
export function toolLabel(name) {
  const s = String(name ?? "");
  if (!s.startsWith("mcp__")) return s;
  const rest = s.slice(5);
  const at = rest.indexOf("__");
  const tool = at >= 0 ? rest.slice(at + 2) : rest;
  // A server's own prefix inside the tool's name ("asana___UpdateTask").
  const own = tool.split(/_{3,}/).pop();
  return own || tool || s;
}

/** The distinct tools of a group of calls, in order, as they read. */
export function toolNames(items) {
  return [...new Set((items ?? []).map((i) => toolLabel(i?.name)))].join(", ");
}
