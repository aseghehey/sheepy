// Claude Code's agents (`claude --agent <name>`) for the New session picker:
// which there are for a machine and folder (asked over herdr-core, kept a
// short while), the rows the picker shows for what's typed, and the ones
// chosen lately. Plain functions, tested in test/agent-picker.test.js.

/** How long a machine and folder's agents are used as they are before asking again. */
export const AGENTS_FRESH_MS = 15_000;
/** How long they're shown at all while asking again (then it's "Looking…" anew). */
export const AGENTS_KEPT_MS = 10 * 60_000;
/** How many agents chosen lately are kept, newest first. */
export const RECENT_AGENTS = 5;
export const RECENT_KEY = "new.agents.recent";

/**
 * As the helper and Rust take them (agentd::valid_agent_name): up to four
 * colon-joined parts (a plugin's agent is "plugin:name"), each 1–64 letters,
 * digits, dots, underscores or dashes, starting with a letter or digit.
 */
export function plausibleAgent(name) {
  if (typeof name !== "string") return false;
  const parts = name.split(":");
  return parts.length <= 4 && parts.every((p) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(p));
}

/** The answer of `claude_agents` as the picker uses it: only well-formed agents, each once. */
export function agentList(answer) {
  const seen = new Set();
  const agents = [];
  for (const a of Array.isArray(answer?.agents) ? answer.agents : []) {
    if (!a || !plausibleAgent(a.name) || seen.has(a.name)) continue;
    const source = a.source === "project" || a.source === "plugin" ? a.source : "user";
    const plugin = source === "plugin" && typeof a.plugin === "string" && a.plugin.trim() ? a.plugin.trim() : null;
    seen.add(a.name);
    agents.push({ name: a.name, description: typeof a.description === "string" ? a.description : "", source, plugin });
  }
  const skipped = Array.isArray(answer?.skipped) ? answer.skipped.filter((s) => s && typeof s.path === "string") : [];
  return { agents, skipped, partial: answer?.partial === true };
}

/** The heading of an agent's section. */
export function sourceHeading(a) {
  if (a.source === "project") return "This project";
  if (a.source === "plugin") return a.plugin ? `Plugin ${a.plugin}` : "Plugins";
  return "Yours";
}

const ORDER = { user: 0, project: 1, plugin: 2 };

// How well `name`/`description` match what's typed: 0 a name starting with
// it, 1 a word of the name starting with it, 2 a name containing it, 3 only
// the description; -1 none.
function rank(a, q) {
  if (!q) return 0;
  const name = a.name.toLowerCase();
  if (name.startsWith(q)) return 0;
  if (name.split(/[:._-]/).some((w) => w.startsWith(q))) return 1;
  if (name.includes(q)) return 2;
  if (a.description.toLowerCase().includes(q)) return 3;
  return -1;
}

/**
 * The picker's rows for `query`: None (no agent: Claude Code on its own)
 * first while nothing is typed (or what's typed could be it), then the agents chosen lately
 * that are still there (as "Recent"), then the rest by source — yours, this
 * project's, each plugin's — each section best match first, then by name.
 * Each row: { kind: "default" } or { kind: "agent", agent, heading }.
 */
export function agentRows(agents, query = "", recent = []) {
  const q = String(query ?? "").trim().toLowerCase();
  const rows = [];
  if (!q || "none".startsWith(q) || "default".startsWith(q) || "no agent".includes(q) || "on its own".includes(q)) rows.push({ kind: "default" });
  const byName = new Map((agents ?? []).map((a) => [a.name, a]));
  const lately = [];
  for (const n of recent ?? []) {
    const a = byName.get(n);
    if (a && !lately.includes(a) && rank(a, q) >= 0) lately.push(a);
  }
  if (q) lately.sort((x, y) => rank(x, q) - rank(y, q));
  for (const a of lately) rows.push({ kind: "agent", agent: a, heading: "Recent" });
  const rest = (agents ?? [])
    .filter((a) => !lately.includes(a) && rank(a, q) >= 0)
    .sort((x, y) => (ORDER[x.source] - ORDER[y.source])
      || String(x.plugin ?? "").localeCompare(String(y.plugin ?? ""))
      || rank(x, q) - rank(y, q)
      || x.name.toLowerCase().localeCompare(y.name.toLowerCase()));
  for (const a of rest) rows.push({ kind: "agent", agent: a, heading: sourceHeading(a) });
  return rows;
}

/** The agents chosen lately with `name` put first (none: as they were). */
export function rememberAgent(recent, name) {
  const list = Array.isArray(recent) ? recent.filter((n) => typeof n === "string" && plausibleAgent(n)) : [];
  if (!plausibleAgent(name)) return list.slice(0, RECENT_AGENTS);
  return [name, ...list.filter((n) => n !== name)].slice(0, RECENT_AGENTS);
}

/** The agents chosen lately, as kept in `storage` (anything odd there: none). */
export function recentAgents(storage) {
  try {
    const v = JSON.parse(storage?.getItem(RECENT_KEY) ?? "[]");
    return rememberAgent(Array.isArray(v) ? v : [], null);
  } catch {
    return [];
  }
}

/** Where a picker's agents are kept: per machine ("" here) and folder. */
export const agentsKey = (machine, folder) => `${machine ?? ""}|${folder}`;

/**
 * A short-lived store of the agents per machine and folder, over `ask`
 * (machine, folder) → the answer of `claude_agents`. `look(machine, folder)`
 * gives what's known now ({ agents, skipped, partial } or null) and whether
 * to ask again; `ask` asks (at most once at a time per machine and folder)
 * and resolves to { list } or { error }.
 */
export function agentStore(ask, now = () => Date.now()) {
  const known = new Map();
  const asking = new Map();
  return {
    look(machine, folder) {
      const k = agentsKey(machine, folder);
      const got = known.get(k);
      const age = got ? now() - got.at : Infinity;
      if (age > AGENTS_KEPT_MS) return { list: null, stale: true };
      return { list: got.list, stale: age > AGENTS_FRESH_MS };
    },
    ask(machine, folder) {
      const k = agentsKey(machine, folder);
      if (asking.has(k)) return asking.get(k);
      const p = Promise.resolve()
        .then(() => ask(machine, folder))
        .then((answer) => {
          const list = agentList(answer);
          known.set(k, { list, at: now() });
          return { list };
        }, (e) => ({ error: String(e?.message ?? e) }))
        .finally(() => asking.delete(k));
      asking.set(k, p);
      return p;
    },
  };
}
