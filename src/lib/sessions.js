// Claude Code sessions from herdr-core's terminals, grouped: by the group the
// person put a session in (its "sheepy.group" label), else by the Herdr
// window (space and tab) it's in. Plain functions, tested in test/sessions.test.js.

/** The label that holds a session's group. */
export const GROUP_LABEL = "sheepy.group";

/** A group name as kept: one line, trimmed, at most 60 characters. */
export function cleanGroup(name) {
  return String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
}

/** The agents Sheepy knows: how each is started, and what it's called. */
export const AGENTS = {
  claude: { label: "Claude Code", short: "Claude", argv: ["claude", "--dangerously-skip-permissions"] },
  codex: { label: "Codex", short: "Codex", argv: ["codex"] },
  kiro: { label: "Kiro", short: "Kiro", argv: ["kiro-cli", "chat"] },
};

/** Which agent a terminal runs (claude, codex, kiro), or null: its foreground program, else what it reports. */
export function agentOf(t) {
  if (t?.state !== "live") return null;
  const names = [
    t?.foreground?.name, (t?.foreground?.argv?.[0] ?? "").split("/").pop(),
    t?.agent, typeof t?.status === "object" ? t?.status?.app : null,
  ].map((x) => String(x ?? "").toLowerCase());
  if (names.some((n) => n === "claude" || n === "claude-code")) return "claude";
  if (names.some((n) => n === "codex")) return "codex";
  if (names.some((n) => n === "kiro-cli" || n === "kiro" || n === "kiro-cli-chat" || n === "q")) return "kiro";
  return null;
}

/** The label of a terminal Sheepy untied from a conversation (lib.rs `untie`): its id. */
export const LEFT_LABEL = "sheepy.left";

/**
 * A live terminal Sheepy untied from its conversation, with no agent in
 * front: only its shell runs now, and maybe the person's jobs in it. Listed
 * as a shell, for the person to close once its work is done.
 */
export function isLeftShell(t) {
  return t?.state === "live" && agentOf(t) === null && Boolean(t?.labels?.[LEFT_LABEL]);
}

/** The terminal runs one of the agents. */
export function isClaude(t) {
  return agentOf(t) === "claude";
}

/**
 * working | blocked | error | done | idle, from what herdr-core reports.
 * "error": the agent's last turn failed and it's back at its prompt (not
 * waiting on a question).
 */
export function statusOf(t) {
  const s = typeof t?.status === "object" ? t?.status?.state : t?.status;
  if (s === "working" || s === "blocked" || s === "done" || s === "error") return s;
  return "idle";
}

/** What the agent says it's doing now, if anything. */
export function activityOf(t) {
  return typeof t?.status === "object" ? (t.status?.msg ?? null) : null;
}

/**
 * A session's name: its terminal's title (Claude Code sets it from the
 * session's name), else its folder's last part, else its agent's name.
 * Never an id (a terminal's address, a conversation's): none is shown to
 * the person (decision 1).
 */
export function sessionTitle(t) {
  // Status glyphs off, but not a path's leading ~ or /; nor the folder some
  // titles end with ("Respond to greeting | me").
  const cwd0 = String(t?.foreground?.cwd ?? t?.cwd ?? "").split("/").filter(Boolean).pop() ?? "";
  let title = (t?.title ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}~/]+/u, "").trim();
  if (cwd0 && title.endsWith(` | ${cwd0}`)) title = title.slice(0, -(cwd0.length + 3)).trim();
  if (title && !/^[~/]/.test(title) && title.toLowerCase() !== "claude" && title.toLowerCase() !== "claude code") return title;
  // The name Sheepy started it with (a terminal whose agent hasn't titled it).
  const named = String(t?.labels?.["sheepy.title"] ?? "").trim();
  if (named) return named;
  const cwd = t?.foreground?.cwd ?? t?.cwd ?? "";
  return cwd.split("/").filter(Boolean).pop() ?? AGENTS[agentOf(t) ?? t?.agent]?.label ?? "Session";
}

/** The window ("space / tab") and its parts. */
export function whereOf(t) {
  const where = t?.labels?.where ?? t?.where ?? "";
  const [space, tab] = where.includes(" / ") ? where.split(" / ") : [where, ""];
  return { where, space: space || "Ungrouped", tab: tab || space || "Ungrouped" };
}

const RANK = { blocked: 3, error: 3, working: 2, done: 1, idle: 0 };

// A folder's group's name: its last part ("~" for none).
const folderName = (cwd) => String(cwd ?? "").split("/").filter(Boolean).pop() ?? "~";

/**
 * The sidebar's groups: [{ id, name, folder, machine, own, status, last,
 * sessions: [{ address, title, status, activity, machine, agent, cwd, last, terminal, shell }] }].
 * `shell`: a shell Sheepy left (`isLeftShell`), its agent null.
 *
 * A session the person put in a group of their own is in it; the rest are
 * grouped by their folder (`byFolder`, the default), or all in one list.
 * By folder, an order that stays put: groups by name (the person's own
 * first), sessions in the order they started. In one list, the latest
 * active first (`last`: when its status last changed), groups too. Two folders with the same name on a host are told
 * apart by the folder above them. A group's status is its most urgent
 * session's.
 */
export function windows(terminals, { byFolder = true } = {}) {
  const groups = new Map();
  for (const t of terminals ?? []) {
    const agent = agentOf(t);
    // Claude Code and Codex (Kiro comes later), and the shells Sheepy left.
    const shell = isLeftShell(t);
    if (agent !== "claude" && agent !== "codex" && !shell) continue;
    const machine = t.address.includes("/") ? t.address.split("/")[0] : null;
    const host = machine ?? "local";
    // "Ungrouped" was a group's name for none.
    const label = cleanGroup(t.labels?.[GROUP_LABEL]);
    const own = label === "Ungrouped" ? "" : label;
    const cwd = t.foreground?.cwd ?? t.cwd ?? null;
    const [id, name, folder] = own ? [`${host}:group:${own}`, own, null]
      : byFolder ? [`${host}:folder:${cwd ?? ""}`, folderName(cwd), cwd ?? ""]
      : [`${host}:all`, "Sessions", null];
    if (!groups.has(id)) groups.set(id, { id, name, folder, machine, own: Boolean(own), status: "idle", last: 0, sessions: [] });
    const g = groups.get(id);
    const last = Number(t.status_ms ?? t.created_ms ?? 0) || 0;
    const s = { address: t.address, title: sessionTitle(t), status: statusOf(t), activity: activityOf(t), machine, agent, cwd, last, terminal: t, shell };
    g.sessions.push(s);
    g.last = Math.max(g.last, last);
    if (RANK[s.status] > RANK[g.status]) g.status = s.status;
  }
  const list = [...groups.values()];
  // Same-named folders on one host: "src · dms" and "src · infra".
  const base = new Map(list.map((g) => [g, g.name]));
  for (const g of list) {
    if (g.folder == null) continue;
    const twin = list.some((o) => o !== g && o.folder != null && o.machine === g.machine && base.get(o) === base.get(g));
    if (twin) g.name = `${base.get(g)} · ${folderName(g.folder.split("/").slice(0, -1).join("/"))}`;
  }
  const byAddress = (a, b) => a.address.localeCompare(b.address, undefined, { numeric: true });
  if (byFolder) {
    // By folder: an order that stays put. Groups by name (the person's own
    // first), sessions in the order they started, a new one at the end:
    // nothing moves when a session gets busy.
    const started = (x) => Number(x.terminal?.created_ms ?? 0) || 0;
    for (const g of list) g.sessions.sort((a, b) => started(a) - started(b) || byAddress(a, b));
    return list.sort((a, b) => Number(b.own) - Number(a.own) || a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
  }
  // One list, newest first: by when each last changed, as that's what it's for.
  const byLast = (a, b) => b.last - a.last;
  for (const g of list) g.sessions.sort((a, b) => byLast(a, b) || byAddress(a, b));
  return list.sort((a, b) => byLast(a, b) || a.name.localeCompare(b.name));
}

/** A sub-agent's row: what it was asked to do, its type, whether it finished. */
export function subagentRow(s) {
  const m = s?.meta ?? {};
  return {
    id: s.id,
    file: s.file,
    // Never its id (decision 1): what it was asked, else its type.
    title: (typeof m.description === "string" && m.description.trim()) || (typeof m.agentType === "string" && m.agentType.trim() ? `${m.agentType.trim()} agent` : "A sub-agent"),
    type: typeof m.agentType === "string" ? m.agentType : null,
    finished: m.finished === true,
    toolUseId: typeof m.toolUseId === "string" ? m.toolUseId : null,
    mtime: s.mtime ?? 0,
  };
}

/**
 * What herdr-core knows after an update. An event can carry only part of the
 * picture (no terminal list, say, when only a machine changed): what it
 * leaves out is kept from before, and lists are always lists.
 */
export function mergeFacts(prev, next) {
  const base = prev ?? { terminals: [], machines: [] };
  if (!next || typeof next !== "object") return base;
  return {
    ...base,
    ...next,
    terminals: Array.isArray(next.terminals) ? next.terminals : (base.terminals ?? []),
    machines: Array.isArray(next.machines) ? next.machines : (base.machines ?? []),
  };
}

/**
 * The groups under their host: [{ id, name, machine, status, groups }], this
 * computer first, then the other machines by name. `machines`: every machine
 * herdr-core reaches, so a host with no sessions is still listed.
 * `options`: windows' ({ byFolder }).
 */
export function hosts(terminals, machines = [], options = {}) {
  const list = windows(terminals, options);
  const byHost = new Map([[null, []]]);
  for (const m of machines ?? []) if (m?.name && !byHost.has(m.name)) byHost.set(m.name, []);
  for (const g of list) {
    if (!byHost.has(g.machine)) byHost.set(g.machine, []);
    byHost.get(g.machine).push(g);
  }
  return [...byHost.entries()]
    .sort(([a], [b]) => (a === null ? -1 : b === null ? 1 : a.localeCompare(b)))
    .map(([machine, groups]) => ({
      id: `host:${machine ?? "local"}`,
      name: machine ?? "This computer",
      machine,
      status: groups.reduce((s, g) => (RANK[g.status] > RANK[s] ? g.status : s), "idle"),
      groups,
    }));
}

/** Groups in the person's order (ids, as kept), the rest after them as they came. */
export function orderGroups(groups, order) {
  const at = new Map((order ?? []).map((id, i) => [id, i]));
  return [...(groups ?? [])].map((g, i) => ({ g, i })).sort((a, b) => {
    const x = at.has(a.g.id) ? at.get(a.g.id) : Infinity;
    const y = at.has(b.g.id) ? at.get(b.g.id) : Infinity;
    return x === y ? a.i - b.i : x - y;
  }).map((x) => x.g);
}

/** The order after moving group `id` to just before `before` (null: to the end). */
export function moveGroup(ids, id, before) {
  const rest = ids.filter((x) => x !== id);
  const at = before == null ? rest.length : rest.indexOf(before);
  rest.splice(at < 0 ? rest.length : at, 0, id);
  return rest;
}

// Moves the person just made (address → group), shown at once, before
// herdr-core's next picture has them: the terminals with those groups.
export function withMoves(terminals, moves) {
  const list = terminals ?? [];
  if (!moves || !Object.keys(moves).length) return list;
  return list.map((t) => (t.address in moves ? { ...t, labels: { ...t.labels, [GROUP_LABEL]: moves[t.address] } } : t));
}

// The moves herdr-core's picture doesn't show yet (the rest are done).
export function pendingMoves(terminals, moves) {
  const out = {};
  for (const [address, group] of Object.entries(moves ?? {})) {
    const t = (terminals ?? []).find((x) => x.address === address);
    if (t && cleanGroup(t.labels?.[GROUP_LABEL]) !== cleanGroup(group)) out[address] = group;
  }
  return out;
}

/**
 * Which of a session's sub-agents to list (`rows` as subagentRow gives them,
 * running first, then newest). Collapsed: none but the one open now (the
 * header says how many, and how many run). Expanded: the newest `limit`, or
 * every one with `all`.
 * { shown, running, total, more }: `more` is how many expanding or "all"
 * would add.
 * @param {any[] | null | undefined} rows
 * @param {{ open?: boolean, all?: boolean, current?: string | null, limit?: number }} [opts]
 * @returns {{ shown: any[], running: number, total: number, more: number }}
 */
export function visibleSubagents(rows, { open = false, all = false, current = null, limit = 8 } = {}) {
  const list = rows ?? [];
  const running = list.filter((r) => !r.finished).length;
  let shown;
  // Folded: none, until the person lists them; only the one open, so where they are stays in view.
  if (!open) shown = list.filter((r) => r.id === current);
  else if (all) shown = list;
  else {
    shown = list.slice(0, limit);
    const cur = list.find((r) => r.id === current);
    if (cur && !shown.includes(cur)) shown = [...shown, cur];
  }
  return { shown, running, total: list.length, more: list.length - shown.length };
}

/**
 * Whether an agent's screen says its conversation is locked to another copy
 * of it (Codex: "This conversation is open in another app … press R to
 * continue here"): what's sent from here can't reach it until that copy ends.
 */
export function lockedElsewhere(screen) {
  return /conversation is open in another app/i.test(String(screen ?? ""));
}

/** A conversation's id from its log's name (Claude Code: <id>.jsonl; Codex: rollout-<time>-<id>.jsonl), or null. */
export function sessionOfLog(file) {
  const name = String(file ?? "").split("/").pop() ?? "";
  const codex = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name);
  if (codex) return codex[1];
  const claude = /^([0-9a-f-]{16,})\.jsonl$/i.exec(name);
  return claude ? claude[1] : null;
}

/**
 * The sessions as the sidebar lists them, top to bottom: hosts in order,
 * each host's groups in the person's order (`order`: host id → group ids),
 * forks after their parents (`nest`: lib/forks.js nestForks). `folded`: the
 * host and group ids folded away; their sessions are `hidden`. `closed`:
 * addresses just closed, left out. [{ session, hidden, folds }], `folds`:
 * the folded ids that hide it.
 */
export function sidebarSessions(hostList, { order = {}, folded = new Set(), closed = new Set(), nest = (s) => s.map((session) => ({ session })) } = {}) {
  const out = [];
  for (const h of hostList ?? []) {
    for (const g of orderGroups(h.groups, order[h.id])) {
      // The folded host or group a row is hidden in, to unfold for it.
      const folds = [h.id, g.id].filter((id) => folded.has(id));
      const list = (g.sessions ?? []).filter((s) => !closed.has(s.address));
      for (const { session } of nest(list)) out.push({ session, hidden: folds.length > 0, folds });
    }
  }
  return out;
}

/**
 * The session `dir` (1: down, -1: up) from `current` in `list` (from
 * sidebarSessions), going round at the ends. Only sessions `ok` takes,
 * besides the current one; folded-away ones only when `folded` is true
 * (unread ones are worth unfolding for). Null when there's none to go to.
 * @param {{ session: any, hidden: boolean }[]} list
 * @param {string | null} current
 * @param {number} dir
 * @param {{ ok?: (s: any) => boolean, folded?: boolean }} [options]
 */
export function stepSession(list, current, dir, { ok = (_s) => true, folded = false } = {}) {
  const rows = list ?? [];
  const n = rows.length;
  if (!n) return null;
  const at = rows.findIndex((r) => r.session.address === current);
  const start = at < 0 ? (dir > 0 ? -1 : n) : at;
  for (let i = 1; i <= n; i++) {
    const r = rows[(((start + dir * i) % n) + n) % n];
    if (r.session.address === current) continue;
    if (r.hidden && !folded) continue;
    if (ok(r.session)) return r.session;
  }
  return null;
}
