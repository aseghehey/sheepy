// Kiro's log: ~/.kiro/sessions/<workspace>/<session id>/messages.jsonl, a
// line for each message: { id, timestamp, payload: { type, … } }.

import { Transcript, extOf } from "../../parse.js";

/** The session a log file is, by its folder; null for a file that isn't one. */
export const idOfLog = (file) => /\/(sess_[0-9a-z-]+)\/messages\.jsonl$/i.exec(file)?.[1] ?? null;

// Kiro's tools, by the names the other agents' have.
const TOOLS = {
  execute_bash: "Bash", read_file: "Read", read_files: "Read", fs_write: "Write", write_file: "Write", fs_append: "Edit", str_replace: "Edit",
  delete_file: "Delete", grep_search: "Grep", file_search: "Glob", list_directory: "LS", web_fetch: "WebFetch",
  web_search: "WebSearch", load_resource: "Load", invoke_sub_agent: "Agent",
};
// The tools whose `path` is a file (for the others it's a folder).
const FILE_TOOLS = new Set(["read_file", "fs_write", "write_file", "fs_append", "str_replace", "delete_file"]);

/**
 * A tool call as { name, input }: Kiro's own tools by the names the other
 * agents use, and an MCP server's ("tool_call" with the server's and the
 * tool's names in `tool_id`, "mcp::github::create_issue") as theirs are.
 */
export function toolOf(toolName, args) {
  const input = args ?? {};
  if (toolName === "tool_call" && typeof input.tool_id === "string") {
    const [server, tool] = input.tool_id.split("::").slice(-2);
    return { name: tool ? `mcp__${server}__${tool}` : server, input: input.arguments ?? {} };
  }
  const name = TOOLS[toolName] ?? String(toolName ?? "tool");
  if (!FILE_TOOLS.has(toolName) || typeof input.path !== "string") return { name, input };
  const { path, ...rest } = input;
  return { name, input: { file_path: path, ...rest } };
}

// A message Kiro put in the conversation itself: what the person sent while
// it worked, told to the agent again (their own message is logged too), or
// news of a job in the background.
const isKirosOwn = (p) => Boolean(p._meta?.kiro?.syntheticUserMessageReason ?? p._meta?.kiro?.notification);

// The line Kiro has its agent end with after a message sent while it worked:
// "[STEERING steer-<id>: what it did about it]".
const withoutSteeringIds = (text) => String(text ?? "").replace(/\[STEERING steer-[\w-]+:\s*([\s\S]*?)\]/g, "$1");

export class KiroLog extends Transcript {
  reset() {
    super.reset();
    // Every line read, to go back to an earlier one (rewind).
    this.lines = [];
  }

  feed(line, at = null) {
    this.lines.push({ id: null, line, at });
    super.feed(line, at);
  }

  /** @param {any} d */
  read(d) {
    const p = d.payload ?? {};
    const line = this.lines.at(-1);
    if (line) line.id = d.id ?? null;
    switch (p.type) {
      case "user":
        if (!isKirosOwn(p)) this.user(p.content, (p.images ?? []).filter((i) => i?.data).map((i) => ({ data: i.data, ext: extOf(i.mimeType) })));
        return;
      case "assistant": return this.reply(p);
      case "tool_call": return this.call(p);
      case "tool_result": return this.toolResult(p.toolCallId, p.content, p.success === false);
      case "turn_start":
        this.turn = p.turnId ?? null;
        return;
      case "turn_end":
        if (p.stopReason === "cancelled") this.note("Interrupted");
        // Kiro forks through a message, by its id: this turn's last.
        return this.endTurn(p.turnId, d.id);
      case "session_metadata":
        if (p.key === "contextUsage" && Number.isFinite(p.value?.usagePercentage)) this.context = { percent: p.value.usagePercentage };
        return;
      case "sub_agent_start": return this.toolUse(p.subSessionId, "Agent", { description: p.explanation || p.subAgentName, prompt: p.prompt });
      case "sub_agent_complete": return this.toolResult(p.subSessionId, p.response, /fail|error|abort|cancel/i.test(p.status ?? ""));
      case "tombstone":
        if (p.kind === "summarization") return this.compacted();
        return this.rewind(p.effectiveFromMessageId);
      // The rest is Kiro's own: its instructions, credits, hooks, approvals.
      default:
    }
  }

  // What it says, thinks (not shown, as for the other agents), or the summary
  // that takes a long conversation's place.
  reply(p) {
    if (p.operationType === "Summary") return this.summarized(String(p.content ?? "").trim());
    if (p.operationType !== "Reasoning") this.assistant(withoutSteeringIds(p.content));
  }

  // Kiro may start a turn by itself (a job in the background is done).
  goesOn(reply) { return reply.turn === this.turn; }

  // The same call is logged again as it goes on (asked for, allowed, done).
  call(p) {
    if (this.tools.has(p.toolCallId)) return;
    const { name, input } = toolOf(p.toolName, p.args);
    // A sub-agent's call, when its start has been logged: that one.
    const started = name === "Agent" && input.prompt ? this.agents().find((i) => i.prompt === input.prompt) : null;
    if (started) return void this.tools.set(p.toolCallId, started);
    this.toolUse(p.toolCallId, name, input);
  }

  agents() { return this.entries.flatMap((e) => (e.kind === "tools" ? e.items.filter((i) => i.name === "Agent") : [])); }

  toolUse(id, name, input) {
    super.toolUse(id, name, input);
    if (name === "Agent") this.tools.get(id).prompt = input.prompt;
  }

  // The person went back to an earlier point: message `from` and what came
  // after it are no longer in the conversation. One that isn't here is from
  // before the part of the log that was read, unless that's all of it.
  rewind(from) {
    const found = this.lines.map((l) => l.id).lastIndexOf(from);
    const partRead = this.lines[0].at > 0;
    if (found < 0 && !partRead) return;
    const at = Math.max(found, 0);
    const kept = this.lines.slice(0, at);
    this.reset();
    for (const l of kept) this.feed(l.line, l.at);
  }
}
