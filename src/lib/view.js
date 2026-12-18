import { PALETTES } from "./themes.js";
import { NAMINGS } from "./names.js";
// How the conversation is drawn: font, text size, column width, zoom. Kept in
// localStorage; anything stored that isn't a known choice falls back to the
// default. Tested in test/view.test.js.

// `em`: how wide a letter of ordinary English is in the font, on average, as
// a share of the text size (measured on macOS), to turn characters into pixels.
export const FONTS = [
  { id: "system", label: "System", css: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif', em: 0.453 },
  { id: "rounded", label: "Rounded", css: 'ui-rounded, "SF Pro Rounded", -apple-system, sans-serif', em: 0.437 },
  { id: "serif", label: "New York", css: 'ui-serif, "New York", Georgia, serif', em: 0.458 },
  { id: "avenir", label: "Avenir", css: '"Avenir Next", Avenir, -apple-system, sans-serif', em: 0.444 },
  { id: "mono", label: "Monospace", css: 'ui-monospace, "SF Mono", Menlo, monospace', em: 0.618 },
];

// The conversation's column, as a share of the room the conversation has
// (beside the sidebar and the file viewer), so it adapts to any window:
// - Wide keeps a 5% margin either side (90% of the room).
// - Medium keeps 15% either side (70%).
// - Small is for reading: about 90 letters a line at the chosen font and text
//   size, or 60% of the room (20% either side) when that's narrower.
export const WIDTHS = [
  { id: "small", label: "Small", chars: 90, share: 60 },
  { id: "medium", label: "Medium", chars: null, share: 70 },
  { id: "wide", label: "Wide", chars: null, share: 90 },
];

/** The space either side of a message's text (.entry's padding). */
export const COL_PAD = 56;

export const ZOOMS = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75];

/** The conversation's text size, in pixels; unlike zoom, only the text grows. */
export const SIZES = [12, 13, 14, 15, 16, 18, 20];

/** Every theme; `dark` is null for System, which is either as the Mac is set. */
export const THEMES = [
  { id: "system", label: "System", family: "Sheepy", dark: null },
  { id: "light", label: "Light", family: "Sheepy", dark: false },
  { id: "dark", label: "Dark", family: "Sheepy", dark: true },
  ...PALETTES.map((p) => ({ id: p.id, label: p.family === p.label || p.label.startsWith(p.family) ? p.label : `${p.family} ${p.label}`, family: p.family, dark: p.dark })),
];

/** The themes to show for "all", "light" or "dark"; System is in each. */
export function themesFor(tone) {
  return tone === "light" || tone === "dark" ? THEMES.filter((t) => t.dark === null || t.dark === (tone === "dark")) : THEMES;
}

export const DEFAULT_VIEW = { font: "system", width: "medium", zoom: 1, size: 14, theme: "system", sidebar: true, sidebarWidth: 280, groupBy: "folder", naming: "random", viewerWidth: 520, shellHeight: 280 };

/** How the sidebar lists sessions outside the person's own groups. */
export const GROUPINGS = [
  { id: "folder", label: "Grouped by folder" },
  { id: "none", label: "One list, newest first" },
];

/** How narrow and how wide the sidebar can be dragged. */
// Narrow enough to give the conversation room, wide enough for the
// window's buttons beside its traffic lights.
export const SIDEBAR_MIN = 236;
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

/** How short and how tall the terminal panel (at the bottom) can be dragged. */
export const SHELL_MIN = 120;
export const SHELL_MAX = 900;

/** A terminal panel height within its limits, in whole pixels (the default for anything odd). */
export function clampShell(px) {
  const n = Number(px);
  if (!Number.isFinite(n)) return DEFAULT_VIEW.shellHeight;
  return Math.round(Math.min(SHELL_MAX, Math.max(SHELL_MIN, n)));
}

/** ⌃`, as in VS Code: whether a key press shows or hides the terminal panel. */
export function isShellKey(e) {
  return Boolean(e?.ctrlKey && !e?.metaKey && !e?.altKey && (e?.key === "`" || e?.code === "Backquote"));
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
    size: SIZES.includes(v.size) ? v.size : DEFAULT_VIEW.size,
    theme: THEMES.some((t) => t.id === v.theme) ? v.theme : DEFAULT_VIEW.theme,
    sidebar: typeof v.sidebar === "boolean" ? v.sidebar : DEFAULT_VIEW.sidebar,
    sidebarWidth: v.sidebarWidth == null ? DEFAULT_VIEW.sidebarWidth : clampSidebar(v.sidebarWidth),
    groupBy: GROUPINGS.some((g) => g.id === v.groupBy) ? v.groupBy : DEFAULT_VIEW.groupBy,
    naming: NAMINGS.some((n) => n.id === v.naming) ? v.naming : DEFAULT_VIEW.naming,
    viewerWidth: v.viewerWidth == null ? DEFAULT_VIEW.viewerWidth : clampViewer(v.viewerWidth),
    shellHeight: v.shellHeight == null ? DEFAULT_VIEW.shellHeight : clampShell(v.shellHeight),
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
  const size = SIZES.includes(v.size) ? v.size : DEFAULT_VIEW.size;
  return { "--chat-font": font.css, "--col": colWidth(width, font, size), "--zoom": String(v.zoom), "--chat-size": `${size}px` };
}

/**
 * The column's widest, as CSS: `width.share` of the room, or, for a width
 * with a letter limit, enough for `width.chars` letters of `font` at `size`
 * pixels when that's narrower.
 */
export function colWidth(width, font, size) {
  if (width.chars == null) return `${width.share}%`;
  const px = Math.round(width.chars * font.em * size) + COL_PAD;
  return `min(${px}px, ${width.share}%)`;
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
