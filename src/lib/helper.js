// Sessions whose agent Sheepy's helper runs through the agent's own protocol
// (src-tauri/src/sheepy_agent.py): how a terminal is known as one, its state
// as the sidebar shows it, and what its events say. Plain functions, tested
// in test/helper.test.js.
import { readDoing, NO_DOING } from "./doing.js";

import { agentId } from "./agents.js";

const KEY = "sheepy.helper";

/** The helper this Sheepy comes with (sheepy_agent.py VERSION): older ones are restarted on it. */
export const HELPER_VERSION = 14;
const AGENT = "sheepy.agent";

/** A helper's terminal: { key, agent }, or null for any other. */
export function helperOf(t) {
  const key = t?.labels?.[KEY];
  if (!key || !/^[0-9a-f]{8,48}$/.test(key)) return null;
  return { key, agent: agentId(t.labels[AGENT]) };
}

/** What helper state `s` says of `key`, as `read` makes it; undefined when it doesn't say. */
const says = (s, key, read) => (s && key in s ? read(s[key]) : undefined);

// The helper's state as a terminal's status: waiting is asking.
const STATUS = { working: "working", starting: "working", waiting: "blocked", idle: "idle", exited: "idle" };

/**
 * The terminals, a helper's with what its state says: its status (working,
 * blocked when it asks, idle), its title, and `helper` (its key, agent,
 * session, log, model, effort, agentName). `states`: { [machine or ""]: [state, …] }
 * as agent_states gives them.
 */
export function withHelperStates(terminals, states) {
  return (terminals ?? []).map((t) => {
    const h = helperOf(t);
    if (!h) return t;
    const machine = t.address.includes("/") ? t.address.split("/")[0] : "";
    const s = (states?.[machine] ?? []).find((x) => x?.key === h.key) ?? null;
    // Its name: the helper's (the person's, Claude Code's, or one it made),
    // else the one it was moved with, else "New session" until its first message.
    const title = s?.title || t.labels?.["sheepy.title"] || "New session";
    return {
      ...t,
      agent: h.agent,
      title,
      // Finished turns and when its state last changed: what unread goes by.
      turn: Number.isFinite(s?.turns) ? s.turns : t.turn,
      status_ms: s?.updated || t.status_ms,
      status: { app: h.agent, state: STATUS[s?.state] ?? "idle" },
      // `fork`: the session it was forked from; `forkAt`: where in it, when
      // from a point in the conversation.
      helper: { ...h, session: s?.session ?? null, fork: s?.fork ?? null, forkAt: s?.fork_at ?? null, log: s?.log ?? null, model: s?.model ?? null, effort: s?.effort ?? null, state: s?.state ?? null, version: s ? (s.version ?? 1) : null,
        // The Claude Code agent it runs as (`claude --agent`), null for none
        // (and for a helper too old to say).
        agentName: typeof s?.agent_name === "string" && s.agent_name ? s.agent_name : null,
        // The efforts its model takes now, as its agent says: [] for a model
        // with no effort setting; null where it doesn't say (and which the
        // agent's list of models says, ModelMenu useOffers).
        efforts: Array.isArray(s?.efforts) ? s.efforts.filter((x) => typeof x === "string") : null,
        turns: Number.isFinite(s?.turns) ? s.turns : null,
        // For notifications (helper 7 on; older ones say none of it): when its
        // state last changed, the questions it's waiting on, work still running,
        // messages queued, when the person last sent or answered, and whether
        // they stopped this work.
        stateAt: s?.state_at ?? null, asks: Array.isArray(s?.asks) ? s.asks : [], background: Array.isArray(s?.background) ? s.background : [],
        queued: s?.queued ?? 0, inputAt: s?.input_at || null, stopped: Boolean(s?.stopped),
        // The first line of its last answer, and its latest turn's failure;
        // null for none. This Sheepy's helper always writes both. Undefined
        // when it doesn't say: a helper from before them (version 7 too)
        // may have failed.
        // Whether its title is a name the person gave (--name, /rename): only then the Mac shows it.
        named: s?.named === true,
        reply: says(s, "reply", (r) => (typeof r === "string" ? r : null)),
        failed: says(s, "failed", (f) => (f && Number.isFinite(f.at) ? { at: f.at, text: String(f.text ?? "") } : null)) },
    };
  });
}

/** The machines with helpers among the terminals ("" for this computer). */
export function helperMachines(terminals) {
  const out = new Set();
  for (const t of terminals ?? []) {
    if (t?.state === "live" && helperOf(t)) out.add(t.address.includes("/") ? t.address.split("/")[0] : "");
  }
  return [...out];
}

/**
 * What a helper's events say so far: { asks, commands, queue, error,
 * session, log, mcp, doing (what it's doing now: lib/doing.js), notice }. `asks`: the questions still waiting, oldest first.
 * `replay`: these are the events written before the window started reading
 * them (the first read of the file): an error among them is the past, said
 * when it happened, and isn't told again each time the chat opens; one
 * while the window reads is.
 * @param {{ asks: any[], commands: any[] | null, queue: string[], error: string | null, session: string | null, log: string | null, mcp?: any, doing?: any, notice?: any }} prev
 * @param {any[]} events
 * @param {{ replay?: boolean }} [how]
 */
export function readEvents(prev, events, { replay = false } = {}) {
  const s = { asks: [...(prev?.asks ?? [])], commands: prev?.commands ?? null, queue: prev?.queue ?? [], error: prev?.error ?? null, session: prev?.session ?? null, log: prev?.log ?? null, mcp: prev?.mcp ?? null,
    doing: prev?.doing ?? NO_DOING, notice: prev?.notice ?? null };
  for (const e of events ?? []) {
    if (!e || typeof e !== "object") continue;
    if (e.t === "ask") { if (!s.asks.some((a) => a.id === e.id)) s.asks.push({ id: e.id, tool: e.tool, kind: e.kind ?? null, input: e.input ?? {}, suggestions: e.suggestions ?? [], reason: e.reason ?? null, plain: e.plain === true }); }
    else if (e.t === "asked") s.asks = s.asks.filter((a) => a.id !== e.id);
    else if (e.t === "commands") s.commands = (e.commands ?? []).filter((c) => c?.name).map((c) => ({ name: c.name, help: c.help ?? "", args: c.args || undefined }));
    else if (e.t === "queue") { s.queue = e.texts ?? []; if (!s.queue.length) s.notice = null; }
    // Its MCP servers (/mcp): the latest list, or why the latest ask failed.
    else if (e.t === "mcp") s.mcp = Array.isArray(e.servers) ? { servers: e.servers, error: null } : { servers: s.mcp?.servers ?? null, error: e.error ?? "Couldn't read its MCP servers" };
    else if (e.t === "error") { if (!replay) s.error = e.text ?? "Something went wrong"; }
    else if (e.t === "session" || e.t === "ready") { if (e.session) s.session = e.session; if (e.log) s.log = e.log; }
    // A notice is about the turn it came in: the next status is news of its own.
    else if (e.t === "status") { if (e.state === "working") s.error = null; s.notice = null; }
    // What it's doing now (lib/doing.js); once it has ended, nothing.
    else if (e.t === "doing") s.doing = readDoing(s.doing, e);
    // A word from the helper for the person, not an error (Codex's Send now with no turn to go into).
    else if (e.t === "notice" && e.from === "helper") s.notice = { text: String(e.text ?? ""), at: e.at ?? null };
    else if (e.t === "exit") { s.asks = []; s.doing = NO_DOING; }
  }
  return s;
}

export const NO_EVENTS = { asks: [], commands: null, queue: [], error: null, session: null, log: null, mcp: null, doing: NO_DOING, notice: null };

/**
 * The answer to a question, as the helper passes it on. `choice`: "allow",
 * "always" (allow, and the rules the agent suggested, so it doesn't ask
 * again), or "deny"; `answers` for Claude Code's questions (AskUserQuestion:
 * { [question]: label }).
 * @param {{ id: string | number, kind?: string | null, input?: any, suggestions?: any[] }} ask
 * @param {"allow" | "always" | "deny"} choice
 * @param {Record<string, string> | null} [answers]
 */
export function answerFor(ask, choice, answers = null) {
  const allow = choice === "allow" || choice === "always";
  // Codex's questions: answers by each question's id.
  if (ask.kind === "item/tool/requestUserInput") {
    const byId = {};
    if (allow) for (const q of ask.input?.questions ?? []) if (answers?.[q.question] != null) byId[q.id] = { answers: [answers[q.question]] };
    return { id: ask.id, behavior: allow ? "allow" : "deny", result: { answers: byId } };
  }
  // An MCP server's request for input: accepted, or declined.
  if (ask.kind === "mcpServer/elicitation/request") {
    return { id: ask.id, behavior: allow ? "allow" : "deny", result: allow ? { action: "accept", content: {} } : { action: "decline" } };
  }
  if (ask.kind) {
    // Codex: its own decisions.
    return { id: ask.id, behavior: allow ? "allow" : "deny", decision: choice === "always" ? "acceptForSession" : allow ? "accept" : "decline" };
  }
  const out = { id: ask.id, behavior: allow ? "allow" : "deny" };
  if (allow && answers) out.updatedInput = { ...ask.input, answers };
  if (choice === "always" && ask.suggestions?.length) out.updatedPermissions = ask.suggestions;
  return out;
}

/** The first helper that says what still runs in the background, and what's queued. */
const SAYS_BACKGROUND = 7;

/**
 * The helper sessions to restart on this Sheepy's helper (`current`): an
 * older one's, with a conversation to resume, and only when a restart ends
 * nothing. Restarting stops its agent, and with it any command or sub-agent
 * still running in the background: idle isn't enough, since Claude Code is
 * idle while a background command runs and Codex while a sub-agent does.
 * So: idle with nothing in the background and nothing queued. A helper
 * too old to say (before 7) is idle at every pause like that; it's
 * restarted only before its first turn, when nothing can be running yet,
 * and otherwise stays on its helper until its session ends.
 */
export function outdatedHelpers(terms, current = HELPER_VERSION) {
  return (terms ?? []).filter((t) => {
    const h = t?.state === "live" ? t.helper : null;
    if (!h || h.version == null || h.version >= current || h.state !== "idle" || !h.session) return false;
    return h.version >= SAYS_BACKGROUND ? !h.background?.length && !h.queued : h.turns === 0;
  });
}
