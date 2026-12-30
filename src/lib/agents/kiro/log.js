// Kiro's log, either of its engines' (engine.js). Its v3 engine's:
// ~/.kiro/sessions/<workspace>/<session id>/messages.jsonl, a line for each
// message: { id, timestamp, payload: { type, … } }. Its v2 engine's:
// ~/.kiro/sessions/cli/<session id>.jsonl, a line for each message: { version,
// kind: "Prompt" | "AssistantMessage" | "ToolResults" | "Compaction", data:
// { message_id, content: [{ kind, data }], … } }.

import { Transcript, extOf, toText } from "../../parse.js";
import { v2SessionOf } from "./engine.js";

export { whyNot } from "./engine.js";

/** The session a log file is, by its folder or its name; null for a file that isn't one. */
export const idOfLog = (file) => /\/(sess_[0-9a-z-]+)\/messages\.jsonl$/i.exec(file)?.[1] ?? v2SessionOf(file);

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

// The v2 engine's tools, by the names the other agents' have. Its MCP
// servers' tools go by their own names, the server told with their results.
const V2_TOOLS = {
  shell: "Bash", execute_bash: "Bash", read: "Read", fs_read: "Read", write: "Write", fs_write: "Write", glob: "Glob", grep: "Grep",
  web_fetch: "WebFetch", web_search: "WebSearch", use_subagent: "Agent", subagent: "Agent", delegate: "Agent",
};

/** A v2 tool call as { name, input }, its input as the other agents' cards read it. */
export function toolOfV2(toolName, args) {
  const input = args && typeof args === "object" ? args : {};
  const { __tool_use_purpose: purpose, ...rest } = input;
  const name = V2_TOOLS[toolName] ?? String(toolName ?? "tool");
  switch (name) {
    case "Bash": return { name, input: purpose ? { ...rest, description: purpose } : rest };
    case "Read": {
      // What it reads: files, a folder's list, or a search in them.
      const [op] = Array.isArray(rest.operations) ? rest.operations : [rest];
      if (op?.mode === "Directory") return { name: "LS", input: { path: op.path } };
      if (op?.mode === "Search") return { name: "Grep", input: { pattern: op.pattern, path: op.path } };
      return { name, input: typeof op?.path === "string" ? { file_path: op.path } : {} };
    }
    case "Write": {
      const { path, command, content, oldStr, newStr, ...more } = rest;
      const file = typeof path === "string" ? { file_path: path } : {};
      if (command !== "strReplace" && command !== "insert" && command !== "append" && oldStr == null) return { name, input: { ...file, content } };
      return { name: "Edit", input: { ...file, old_string: oldStr, new_string: newStr ?? content, ...more } };
    }
    default: return { name, input: rest };
  }
}

/** A v2 tool's result as text: what it said, a command's output and errors. */
function resultOfV2(content) {
  return (Array.isArray(content) ? content : []).map((c) => {
    const d = c?.data;
    if (typeof d === "string") return d;
    if (d && typeof d === "object" && ("stdout" in d || "stderr" in d)) return [d.stdout, d.stderr].filter(Boolean).join("\n");
    return toText(d) || (d == null ? "" : JSON.stringify(d));
  }).filter(Boolean).join("\n");
}

// What the v2 engine puts around a message of the person's for the agent:
// its context files, each <context_entry>, then <user_message>.
const withoutContextV2 = (text) => {
  const m = /<user_message>([\s\S]*)<\/user_message>/.exec(text);
  return (m ? m[1] : text).replace(/<context_entry>[\s\S]*?<\/context_entry>/g, "").trim();
};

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
    if (d.version && d.kind && !d.payload) return this.readV2(d);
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

  // A line of the v2 engine's log. It has messages only: no turns, so
  // nothing to fork from (engine.js).
  readV2({ kind, data }) {
    const parts = Array.isArray(data?.content) ? data.content.filter((c) => c && typeof c === "object") : [];
    switch (kind) {
      case "Prompt":
        // The results of calls a stopped turn left, sent with the next message.
        for (const c of parts) if (c.kind === "toolResult") this.resultV2(c.data);
        return this.user(withoutContextV2(parts.filter((c) => c.kind === "text").map((c) => String(c.data ?? "")).join("\n")));
      case "AssistantMessage":
        // Its thinking isn't shown, as for the other agents.
        for (const c of parts) {
          if (c.kind === "text") this.assistant(String(c.data ?? ""));
          else if (c.kind === "toolUse" && c.data) {
            const { name, input } = toolOfV2(c.data.name, c.data.input);
            this.toolUse(c.data.toolUseId, name, input);
          }
        }
        return;
      case "ToolResults": {
        for (const c of parts) if (c.kind === "toolResult") this.resultV2(c.data);
        // Which server an MCP tool is, said only with its result.
        for (const [id, r] of Object.entries(data?.results ?? {})) {
          const mcp = r?.tool?.kind?.Mcp;
          const item = this.tools.get(id);
          if (item && mcp?.serverName && mcp?.toolName) item.name = `mcp__${mcp.serverName}__${mcp.toolName}`;
        }
        return;
      }
      case "Compaction":
        this.compacted();
        return this.summarized(String(data?.summary ?? "").trim());
      default:
    }
  }

  resultV2(r) {
    if (r?.toolUseId) this.toolResult(r.toolUseId, resultOfV2(r.content), r.status === "error");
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
