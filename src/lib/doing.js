// What a busy agent is doing, as the chat says it: the step it's on, its
// background tasks, how long each has run, whether it has gone quiet, and
// how full its context is. From the helper's `doing` events
// (src-tauri/src/sheepy_agent.py, class Doing). Plain functions, tested in
// test/doing.test.js.

import { can } from "./agents.js";

// Claude Code says a tool still runs every 30 s (a tool_progress heartbeat;
// measured with Claude Code 2.1.358 during a 100 s command: at 30, 60 and
// 90 s). Three missed in a row, and it isn't running as it says.
export const CLAUDE_HEARTBEAT_MS = 30_000;
export const QUIET_IN_STEP_MS = 3 * CLAUDE_HEARTBEAT_MS;
// Otherwise (it's thinking or writing, or a step that doesn't beat runs),
// the agents' own watchdogs end a stream that's silent for 5 minutes and
// retry, saying so: Claude Code's body idle timeout (API_FORCE_IDLE_TIMEOUT,
// code.claude.com/docs/en/env-vars) and Codex's stream_idle_timeout_ms
// (DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000, codex-rs/model-provider-info).
// Twice that with no word at all, and not even a retry was said; it's also
// Claude Code's own stall timeout for a sub-agent (10 minutes,
// CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS).
export const STREAM_IDLE_MS = 5 * 60_000;
export const QUIET_MS = 2 * STREAM_IDLE_MS;
// The tools whose steps an agent that beats (feature "beatsDuringSteps":
// Claude Code) beats for (seen in its stream: Bash).
const BEATS = new Set(["Bash"]);

/** Nothing known yet. */
export const NO_DOING = { steps: [], tasks: [], context: null, heard: null, at: null };

/** A `doing` event as the chat keeps it; anything else leaves `prev` as it was. */
export function readDoing(prev, e) {
  if (!e || e.t !== "doing") return prev;
  return {
    steps: Array.isArray(e.steps) ? e.steps.filter((s) => s && typeof s === "object") : [],
    tasks: Array.isArray(e.tasks) ? e.tasks.filter((s) => s && typeof s === "object") : [],
    context: e.context && typeof e.context === "object" ? e.context : null,
    heard: Number.isFinite(e.heard) ? e.heard : prev?.heard ?? null,
    at: Number.isFinite(e.at) ? e.at : null,
  };
}

const base = (p) => String(p ?? "").split("/").filter(Boolean).pop() ?? "";
const host = (u) => { try { return new URL(u).host || u; } catch { return u; } };

/** What a step is, in words: "Reading parse.js", "Run the tests", "Sub-agent: Check the types". */
export function stepText(step) {
  const tool = String(step?.tool ?? "");
  const what = typeof step?.what === "string" && step.what.trim() ? step.what.trim() : null;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) return `${mcp[2]} (${mcp[1]})`;
  switch (tool) {
    case "Bash": return what ?? "Running a command";
    case "Agent": case "Task": return what ? `Sub-agent: ${what}` : "A sub-agent";
    case "Read": return what ? `Reading ${base(what)}` : "Reading";
    case "Edit": case "MultiEdit": case "NotebookEdit": return what ? `Editing ${what.split(", ").map(base).join(", ")}` : "Editing";
    case "Write": return what ? `Writing ${base(what)}` : "Writing";
    case "Grep": return what ? `Searching for ${what}` : "Searching";
    case "Glob": return what ? `Finding ${what}` : "Finding files";
    case "WebFetch": return what ? `Fetching ${host(what)}` : "Fetching a page";
    case "WebSearch": return what ? `Searching the web for ${what}` : "Searching the web";
    case "Compact": return "Compacting the conversation";
    case "Sleep": return "Waiting";
    case "TodoWrite": return "Updating its to-do list";
    case "Skill": return what ? `Using ${what}` : "Using a skill";
    default: return what ? `${tool}: ${what}` : tool || "Working";
  }
}

/** A step or task's whole description: what it is, and what its own work is doing now. */
export function fullText(x, text = stepText(x)) {
  return x?.now ? `${text} (${x.now})` : text;
}

/** How long, as a clock: "8s", "2:05", "1:02:03". */
export function clock(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const [h, m, r] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
  const two = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(r)}` : `${m}:${two(r)}`;
}

/** The step to show: the one that started last (the others run beside it). */
export function currentStep(doing) {
  const steps = doing?.steps ?? [];
  return steps.length ? steps[steps.length - 1] : null;
}

/**
 * Whether the agent has gone quiet while it works: how long it hasn't said
 * anything (`for`), and whether that's longer than it would be silent while
 * still running (`stuck`; QUIET_IN_STEP_MS while a step it beats for runs,
 * for an agent that "beatsDuringSteps", else QUIET_MS). Null when nothing's
 * known of when it last said anything.
 */
export function quietness(doing, now, agent = "claude") {
  if (!Number.isFinite(doing?.heard)) return null;
  const quiet = Math.max(0, now - doing.heard);
  const steps = doing.steps ?? [];
  // Another (Codex) says nothing while a command it runs is silent: only the stream's own watchdog counts.
  const beating = can(agent, "beatsDuringSteps") && steps.length > 0 && steps.every((s) => BEATS.has(s.tool));
  return { for: quiet, stuck: quiet > (beating ? QUIET_IN_STEP_MS : QUIET_MS) };
}

// Codex compacts at 90% of a model's context window (ModelInfo::
// auto_compact_token_limit, codex-rs/protocol/src/openai_models.rs), and
// reports as its window the part of it a request may use, 95% by default
// (usable_context_window, effective_context_window_percent): so at 90/95 of
// the window it reports.
export const CODEX_COMPACTS_AT = 90 / 95;

/**
 * How full a context is: { used, max, threshold, pct, level }. `level`:
 * "full" at or past where the agent compacts (or its whole window when it
 * doesn't), "high" within one compaction buffer of it (the room the agent
 * keeps free past that point: max − threshold, 33k tokens of Claude Code's
 * 400k as recorded), else "ok". An agent that doesn't say where it
 * compacts but "compactsNearWindow" (Codex) compacts at CODEX_COMPACTS_AT of
 * its window. A context told only as a share (`percent`, Kiro's log) has
 * no tokens and no known point where it compacts: "high" from
 * SHARE_HIGH_PCT, "full" when it's all used. Null when it isn't known.
 */
export function contextLevel(ctx, agent = "claude") {
  if (ctx && !Number.isFinite(ctx.used) && Number.isFinite(ctx.percent)) {
    const pct = Math.max(0, Math.min(100, Math.round(ctx.percent)));
    return { used: null, max: null, threshold: null, pct, level: pct >= 100 ? "full" : pct >= SHARE_HIGH_PCT ? "high" : "ok" };
  }
  if (!ctx || !Number.isFinite(ctx.used)) return null;
  const max = Number.isFinite(ctx.max) && ctx.max > 0 ? ctx.max : Number.isFinite(ctx.window) && ctx.window > 0 ? ctx.window : null;
  let threshold = Number.isFinite(ctx.threshold) ? ctx.threshold : null;
  if (threshold == null && can(agent, "compactsNearWindow") && max && ctx.threshold !== null) threshold = Math.floor(max * CODEX_COMPACTS_AT);
  const pct = max ? Math.min(100, Math.round((100 * ctx.used) / max)) : null;
  let level = "ok";
  if (max && threshold != null && threshold < max) {
    if (ctx.used >= threshold) level = "full";
    else if (threshold - ctx.used <= max - threshold) level = "high";
  } else if (max && ctx.used >= max) level = "full";
  return { used: ctx.used, max, threshold, pct, level };
}

// Where a context told only as a share is said to be near full: Kiro says
// neither its window nor where it compacts.
export const SHARE_HIGH_PCT = 90;

/** "12.3k": a count of tokens, short. */
export function tokens(n) {
  if (!Number.isFinite(n)) return "?";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

/** The tasks still running. */
export const runningTasks = (doing) => (doing?.tasks ?? []).filter((t) => t.state === "running");

/** A task's state, in words, with its time: "running 1:05", "done in 40s", "failed after 3s", "stopped". */
export function taskState(t, now) {
  const took = Number.isFinite(t?.ended) && Number.isFinite(t?.since) ? clock(t.ended - t.since) : null;
  switch (t?.state) {
    case "running": return Number.isFinite(t.since) ? `running ${clock(now - t.since)}` : "running";
    case "done": return took ? `done in ${took}` : "done";
    case "failed": return took ? `failed after ${took}` : "failed";
    default: return "stopped";
  }
}

/** A background task's name: what it was asked to do, else its kind. */
export function taskText(t) {
  const what = typeof t?.what === "string" && t.what.trim() ? t.what.trim() : null;
  return what ?? (t?.kind === "agent" ? "A sub-agent" : "A command");
}

/**
 * Why a message sent while the agent works waits, in a line, and whether
 * "Send now" can send it at once:
 * - An agent that "takesMidTurn" (Claude Code) takes a message sent
 *   mid-turn at its next step (measured:
 *   sent during a 30 s command, it went into the turn the moment the command
 *   ended, and the reply heeded it). While a step runs, Send now stops that
 *   step (interrupt): Claude Code then runs the message at once, as its next
 *   turn (measured: under a second after the Stop).
 * - An agent that "steersTurn" (Codex): its helper holds messages until the
 *   turn ends; Send now puts them into the turn that runs (turn/steer, the
 *   helper's `steer`), taken at its next step.
 * - Any other (Kiro) takes the next message only once its turn ends, and
 *   has no Send now.
 * `doing`: as readDoing keeps it; `name`: the agent's ("Claude").
 */
export function waitingWhy(doing, now, agent, name) {
  const step = currentStep(doing);
  const q = quietness(doing, now, agent);
  if (q?.stuck) return { text: `${name} has said nothing for ${clock(q.for)}: it may be stuck. Your message goes when it's ready, or stop it.`, now: false, stuck: true };
  if (can(agent, "steersTurn")) {
    const what = step ? ` running ${quote(stepText(step))} (${clock(now - step.since)})` : "";
    return { text: `${name} is busy${what}; your message goes when its turn ends.`, now: true, stuck: false, how: "Send now: into the turn that runs, taken at its next step" };
  }
  if (!can(agent, "takesMidTurn")) {
    const what = step ? ` running ${quote(stepText(step))} (${clock(now - step.since)})` : "";
    return { text: `${name} is busy${what}; your message goes when its turn ends.`, now: false, stuck: false };
  }
  if (step) {
    return { text: `${name} is busy running ${quote(stepText(step))} (${clock(now - step.since)}); your message goes in when that step ends.`, now: true, stuck: false,
      how: `Send now: stop ${quote(stepText(step))} so ${name} reads your message at once` };
  }
  return { text: `${name} is busy; your message goes in at its next step.`, now: false, stuck: false };
}

const quote = (s) => `“${s}”`;
