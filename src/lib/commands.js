// ⌘K, the command palette: actions and the sessions to go to, filtered as
// the person types. Plain functions, tested in test/commands.test.js.
import { FONTS, WIDTHS, THEMES, GROUPINGS, stepZoom } from "./view.js";
import { OUTPUT_STYLES } from "./models.js";
import { formatChord } from "./keys.js";

/**
 * Every command: { id, title, group, keys?, run: { kind, ... } }. `run` says
 * what to do; the window carries it out. `keys`: each action's shortcuts
 * (lib/keys.js keysOf), the first shown beside it.
 */
export function commandList(hosts, view, keys = {}) {
  const out = [
    { id: "new", title: "New session…", group: "Sessions", run: { kind: "new-session" } },
    { id: "search", title: "Search conversations…", group: "Search", run: { kind: "search", tab: "search" } },
    { id: "archived", title: "Archived sessions…", group: "Sessions", run: { kind: "search", tab: "archived" } },
    { id: "find", title: "Find in this conversation", group: "Search", run: { kind: "event", name: "sheepy:find" } },
    { id: "mark-unread", title: "Mark this session as unread", group: "Sessions", run: { kind: "event", name: "sheepy:mark-unread" } },
    { id: "mark-all-read", title: "Mark all sessions as read", group: "Sessions", run: { kind: "event", name: "sheepy:mark-all-read" } },
    { id: "restart-session", title: "Restart this session", group: "Sessions", run: { kind: "event", name: "sheepy:restart-session" } },
    { id: "move-to-chat", title: "Move this session to Sheepy's chat", detail: "its terminal closes", group: "Sessions", run: { kind: "event", name: "sheepy:move-to-chat" } },
    { id: "move-to-terminal", title: "Move this session to a terminal", detail: "the agent's own screen", group: "Sessions", run: { kind: "event", name: "sheepy:move-to-terminal" } },
    { id: "fork-session", title: "Fork this session", detail: "a new session with the conversation so far", group: "Sessions", run: { kind: "event", name: "sheepy:fork-session" } },
    { id: "close-session", title: "Close this session…", group: "Sessions", run: { kind: "event", name: "sheepy:close-session" } },
    { id: "close-group", title: "Close this session's group…", group: "Sessions", run: { kind: "event", name: "sheepy:close-group" } },
    { id: "back", title: "Back", detail: "the conversation looked at before", group: "View", run: { kind: "event", name: "sheepy:back" } },
    { id: "forward", title: "Forward", group: "View", run: { kind: "event", name: "sheepy:forward" } },
    { id: "shell", title: "Show or hide the terminal", detail: "a shell where the session runs", group: "View", run: { kind: "event", name: "sheepy:toggle-shell" } },
    { id: "stop", title: "Stop the agent", detail: "what it's doing now", group: "Sessions", run: { kind: "event", name: "sheepy:stop" } },
    { id: "shortcuts", title: "Keyboard shortcuts…", detail: "see and change them", group: "Help", run: { kind: "event", name: "sheepy:shortcuts" } },
    { id: "logs", title: "Show logs", group: "Help", run: { kind: "logs" } },
    { id: "timings", title: "How long things take…", detail: "starting, resuming, forking, opening", group: "Help", run: { kind: "event", name: "sheepy:timings" } },
    { id: "setup", title: "Check setup…", group: "Help", run: { kind: "event", name: "sheepy:setup" } },
    { id: "agent-settings", title: "Agent settings…", group: "Sessions", run: { kind: "event", name: "sheepy:agent-settings" } },
    { id: "notifications", title: "Notifications…", detail: "what's sent, where, and its sound", group: "Sessions", run: { kind: "event", name: "sheepy:notifications" } },
    { id: "toggle-mute", title: "Mute or unmute this session's notifications", group: "Sessions", run: { kind: "event", name: "sheepy:toggle-mute" } },
    { id: "reload", title: "Reload window", group: "Help", run: { kind: "reload" } },
    { id: "restart", title: "Restart Sheepy", group: "Help", run: { kind: "restart" } },
    { id: "sidebar", title: view?.sidebar === false ? "Show sidebar" : "Hide sidebar", group: "View", run: { kind: "view", change: { sidebar: view?.sidebar === false } } },
    { id: "zoom-in", title: "Zoom in", group: "View", run: { kind: "view", change: { zoom: stepZoom(view?.zoom ?? 1, 1) } } },
    { id: "zoom-out", title: "Zoom out", group: "View", run: { kind: "view", change: { zoom: stepZoom(view?.zoom ?? 1, -1) } } },
    { id: "zoom-reset", title: "Actual size", group: "View", run: { kind: "view", change: { zoom: 1 } } },
    // Claude Code's /output-style, for the open session.
    ...OUTPUT_STYLES.map((o) => ({ id: `style-${o}`, title: `Output style: ${o}`, group: "Sessions", run: { kind: "session-command", text: `/output-style ${o}` } })),
    { id: "themes", title: "Appearance: Theme gallery…", detail: "browse all the themes, each drawn as the window", group: "View", run: { kind: "event", name: "sheepy:themes" } },
    ...THEMES.map((t) => ({ id: `theme-${t.id}`, title: `Appearance: ${t.label}`, group: "View", run: { kind: "view", change: { theme: t.id } }, on: view?.theme === t.id })),
    ...GROUPINGS.map((g) => ({ id: `group-${g.id}`, title: `Sidebar: ${g.label}`, group: "View", run: { kind: "view", change: { groupBy: g.id } }, on: (view?.groupBy ?? "folder") === g.id })),
    ...WIDTHS.map((w) => ({ id: `width-${w.id}`, title: `Width: ${w.label}`, group: "View", run: { kind: "view", change: { width: w.id } }, on: view?.width === w.id })),
    ...FONTS.map((f) => ({ id: `font-${f.id}`, title: `Font: ${f.label}`, group: "View", run: { kind: "view", change: { font: f.id } }, on: view?.font === f.id })),
  ];
  for (const c of out) {
    const k = keys[c.id]?.[0];
    if (k) c.keys = formatChord(k);
  }
  for (const h of hosts ?? []) {
    for (const g of h.groups ?? []) {
      for (const s of g.sessions ?? []) {
        out.push({
          id: `go:${s.address}`, title: s.title, group: "Go to", detail: `${h.name} · ${g.name}`, status: s.status,
          run: { kind: "open", target: { kind: "session", address: s.address, title: s.title } },
        });
      }
    }
  }
  return out;
}

/**
 * The commands matching `q`, best first: every word must appear in the
 * title or detail; a title starting with the query, then a word of the
 * title starting with it, rank first. Empty: actions first, then sessions.
 */
export function filterCommands(list, q) {
  const words = String(q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  const scored = [];
  for (const c of list) {
    const hay = `${c.title} ${c.detail ?? ""}`.toLowerCase();
    if (!words.every((w) => hay.includes(w))) continue;
    const title = c.title.toLowerCase();
    const first = words[0];
    const score = title.startsWith(first) ? 3 : title.split(/[\s:·/-]+/).some((t) => t.startsWith(first)) ? 2 : 1;
    scored.push({ c, score });
  }
  return scored.sort((a, b) => b.score - a.score).map((x) => x.c);
}
