import { PALETTES } from "./themes.js";
// How the conversation is drawn: font, column width, zoom. Kept in
// localStorage; anything stored that isn't a known choice falls back to the
// default. Tested in test/view.test.js.

export const FONTS = [
  { id: "system", label: "System", css: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif' },
  { id: "rounded", label: "Rounded", css: 'ui-rounded, "SF Pro Rounded", -apple-system, sans-serif' },
  { id: "serif", label: "New York", css: 'ui-serif, "New York", Georgia, serif' },
  { id: "avenir", label: "Avenir", css: '"Avenir Next", Avenir, -apple-system, sans-serif' },
  { id: "mono", label: "Monospace", css: 'ui-monospace, "SF Mono", Menlo, monospace' },
];

export const WIDTHS = [
  { id: "small", label: "Small", px: 640 },
  { id: "medium", label: "Medium", px: 820 },
  { id: "wide", label: "Wide", px: 1120 },
];

export const ZOOMS = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75];

export const THEMES = [
  { id: "system", label: "System", family: "Sheepy" },
  { id: "light", label: "Light", family: "Sheepy" },
  { id: "dark", label: "Dark", family: "Sheepy" },
  ...PALETTES.map((p) => ({ id: p.id, label: p.family === p.label || p.label.startsWith(p.family) ? p.label : `${p.family} ${p.label}`, family: p.family })),
];

export const DEFAULT_VIEW = { font: "system", width: "medium", zoom: 1, theme: "system", sidebar: true, sidebarWidth: 280, groupBy: "folder", viewerWidth: 520 };

/** How the sidebar lists sessions outside the person's own groups. */
export const GROUPINGS = [
  { id: "folder", label: "Grouped by folder" },
  { id: "none", label: "One list, newest first" },
];

/** How narrow and how wide the sidebar can be dragged. */
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 560;

/** A sidebar width within its limits, in whole pixels (the default for anything odd). */
export function clampSidebar(px) {
  const n = Number(px);
  if (!Number.isFinite(n)) return DEFAULT_VIEW.sidebarWidth;
  return Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, n)));
}

/** How narrow and how wide the file viewer (on the right) can be dragged. */
export const VIEWER_MIN = 320;
export const VIEWER_MAX = 1200;

/** A viewer width within its limits, in whole pixels (the default for anything odd). */
export function clampViewer(px) {
  const n = Number(px);
  if (!Number.isFinite(n)) return DEFAULT_VIEW.viewerWidth;
  return Math.round(Math.min(VIEWER_MAX, Math.max(VIEWER_MIN, n)));
}

/** A view from whatever was stored. */
export function parseView(stored) {
  let v = null;
  try { v = JSON.parse(stored ?? "null"); } catch { v = null; }
  if (!v || typeof v !== "object") return { ...DEFAULT_VIEW };
  return {
    font: FONTS.some((f) => f.id === v.font) ? v.font : DEFAULT_VIEW.font,
    width: WIDTHS.some((w) => w.id === v.width) ? v.width : DEFAULT_VIEW.width,
    zoom: ZOOMS.includes(v.zoom) ? v.zoom : DEFAULT_VIEW.zoom,
    theme: THEMES.some((t) => t.id === v.theme) ? v.theme : DEFAULT_VIEW.theme,
    sidebar: typeof v.sidebar === "boolean" ? v.sidebar : DEFAULT_VIEW.sidebar,
    sidebarWidth: v.sidebarWidth == null ? DEFAULT_VIEW.sidebarWidth : clampSidebar(v.sidebarWidth),
    groupBy: GROUPINGS.some((g) => g.id === v.groupBy) ? v.groupBy : DEFAULT_VIEW.groupBy,
    viewerWidth: v.viewerWidth == null ? DEFAULT_VIEW.viewerWidth : clampViewer(v.viewerWidth),
  };
}

/** ⌃⌘S, the Mac's Show/Hide Sidebar: whether a key press is it. */
export function isSidebarKey(e) {
  return Boolean(e?.metaKey && e?.ctrlKey && !e?.altKey && !e?.shiftKey && String(e?.key ?? "").toLowerCase() === "s");
}

/** The CSS variables a view sets on the conversation. */
export function viewStyle(v) {
  const font = FONTS.find((f) => f.id === v.font) ?? FONTS[0];
  const width = WIDTHS.find((w) => w.id === v.width) ?? WIDTHS[1];
  return { "--chat-font": font.css, "--col": `${width.px}px`, "--zoom": String(v.zoom) };
}

/** The next zoom step up (+1) or down (-1), staying within the steps. */
export function stepZoom(zoom, dir) {
  const i = ZOOMS.indexOf(zoom);
  const at = i < 0 ? ZOOMS.indexOf(1) : i;
  return ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, at + dir))];
}

/**
 * Where a small card about a sidebar row goes, in the window: just above the
 * row, from its left edge (a little in), or just below it when there's no
 * room above. `row`: { left, top, bottom } in pixels; `card`: its height.
 */
export function cardPlace(row, card = 90, gap = 6, margin = 8) {
  const left = Math.round((row?.left ?? 0) + 12);
  const above = (row?.top ?? 0) - gap - card;
  const top = above >= margin ? above : (row?.bottom ?? 0) + gap;
  return { left, top: Math.round(top) };
}
