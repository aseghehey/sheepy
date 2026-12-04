// Colour themes beyond Sheepy's own light and dark: each from its
// published palette, as the window's colour variables. One source: the CSS
// is made from these (themeCss) and the tests check their contrast.

/**
 * @typedef {{ id: string, label: string, family: string, dark: boolean, c: Record<string, string> }} Palette
 * `c`: bg, sidebar, fg, muted, dim, border, card, code, accent, mine (your
 * messages' colour, when the accent is too light for text on it), onAccent,
 * working, blocked, done, and code colours kw, str, com, num, fn, type, var.
 */

/** @type {Palette[]} */
export const PALETTES = [
  { id: "latte", label: "Latte", family: "Catppuccin", dark: false, c: {
    bg: "#eff1f5", sidebar: "#e6e9ef", fg: "#4c4f69", muted: "#5c5f77", dim: "#8c8fa1", border: "#ccd0da", card: "#ffffff", code: "#e6e9ef",
    accent: "#1e66f5", onAccent: "#ffffff", working: "#df8e1d", blocked: "#d20f39", done: "#40a02b",
    kw: "#8839ef", str: "#2f7a1f", com: "#7c7f93", num: "#c4500a", fn: "#1a5ad6", type: "#9a640f", var: "#127278" } },
  { id: "frappe", label: "Frappé", family: "Catppuccin", dark: true, c: {
    bg: "#303446", sidebar: "#292c3c", fg: "#c6d0f5", muted: "#a5adce", dim: "#838ba7", border: "#414559", card: "#414559", code: "#292c3c",
    accent: "#8caaee", onAccent: "#232634", working: "#e5c890", blocked: "#e78284", done: "#a6d189",
    kw: "#ca9ee6", str: "#a6d189", com: "#949cbb", num: "#ef9f76", fn: "#8caaee", type: "#e5c890", var: "#81c8be" } },
  { id: "macchiato", label: "Macchiato", family: "Catppuccin", dark: true, c: {
    bg: "#24273a", sidebar: "#1e2030", fg: "#cad3f5", muted: "#a5adcb", dim: "#8087a2", border: "#363a4f", card: "#363a4f", code: "#1e2030",
    accent: "#8aadf4", onAccent: "#181926", working: "#eed49f", blocked: "#ed8796", done: "#a6da95",
    kw: "#c6a0f6", str: "#a6da95", com: "#939ab7", num: "#f5a97f", fn: "#8aadf4", type: "#eed49f", var: "#8bd5ca" } },
  { id: "mocha", label: "Mocha", family: "Catppuccin", dark: true, c: {
    bg: "#1e1e2e", sidebar: "#181825", fg: "#cdd6f4", muted: "#a6adc8", dim: "#7f849c", border: "#313244", card: "#313244", code: "#181825",
    accent: "#89b4fa", onAccent: "#11111b", working: "#f9e2af", blocked: "#f38ba8", done: "#a6e3a1",
    kw: "#cba6f7", str: "#a6e3a1", com: "#9399b2", num: "#fab387", fn: "#89b4fa", type: "#f9e2af", var: "#94e2d5" } },
  { id: "nord", label: "Nord", family: "Nord", dark: true, c: {
    bg: "#2e3440", sidebar: "#272c36", fg: "#eceff4", muted: "#d8dee9", dim: "#7b88a1", border: "#3b4252", card: "#3b4252", code: "#3b4252",
    accent: "#88c0d0", onAccent: "#2e3440", working: "#ebcb8b", blocked: "#bf616a", done: "#a3be8c",
    kw: "#81a1c1", str: "#a3be8c", com: "#8c97ad", num: "#b48ead", fn: "#88c0d0", type: "#8fbcbb", var: "#d08770" } },
  { id: "gruvbox", label: "Gruvbox Dark", family: "Gruvbox", dark: true, c: {
    bg: "#282828", sidebar: "#1d2021", fg: "#ebdbb2", muted: "#bdae93", dim: "#928374", border: "#3c3836", card: "#32302f", code: "#32302f",
    accent: "#83a598", onAccent: "#1d2021", working: "#fabd2f", blocked: "#fb4934", done: "#b8bb26",
    kw: "#fb4934", str: "#b8bb26", com: "#928374", num: "#d3869b", fn: "#fabd2f", type: "#fe8019", var: "#8ec07c" } },
  { id: "solarized-light", label: "Solarized Light", family: "Solarized", dark: false, c: {
    bg: "#fdf6e3", sidebar: "#eee8d5", fg: "#073642", muted: "#586e75", dim: "#8a9898", border: "#e4ddc8", card: "#fffbf0", code: "#eee8d5",
    accent: "#268bd2", mine: "#1b6aa5", onAccent: "#ffffff", working: "#b58900", blocked: "#dc322f", done: "#859900",
    kw: "#677700", str: "#1d7d75", com: "#7d8b8b", num: "#b0286b", fn: "#1b6aa5", type: "#8a6900", var: "#a83c0f" } },
  { id: "solarized-dark", label: "Solarized Dark", family: "Solarized", dark: true, c: {
    bg: "#002b36", sidebar: "#00232c", fg: "#eee8d5", muted: "#93a1a1", dim: "#657b83", border: "#073642", card: "#073642", code: "#073642",
    accent: "#268bd2", mine: "#1b6aa5", onAccent: "#ffffff", working: "#b58900", blocked: "#dc322f", done: "#859900",
    kw: "#859900", str: "#2aa198", com: "#839496", num: "#e0609f", fn: "#4b9fe0", type: "#b58900", var: "#e0703c" } },
  { id: "tokyo-night", label: "Tokyo Night", family: "Tokyo Night", dark: true, c: {
    bg: "#1a1b26", sidebar: "#16161e", fg: "#c0caf5", muted: "#a9b1d6", dim: "#737aa2", border: "#292e42", card: "#24283b", code: "#24283b",
    accent: "#7aa2f7", onAccent: "#16161e", working: "#e0af68", blocked: "#f7768e", done: "#9ece6a",
    kw: "#bb9af7", str: "#9ece6a", com: "#7a83ad", num: "#ff9e64", fn: "#7aa2f7", type: "#2ac3de", var: "#7dcfff" } },
  { id: "rose-pine", label: "Rosé Pine", family: "Rosé Pine", dark: true, c: {
    bg: "#191724", sidebar: "#16141f", fg: "#e0def4", muted: "#908caa", dim: "#6e6a86", border: "#26233a", card: "#1f1d2e", code: "#1f1d2e",
    accent: "#c4a7e7", onAccent: "#191724", working: "#f6c177", blocked: "#eb6f92", done: "#9ccfd8",
    kw: "#31a8c9", str: "#f6c177", com: "#908caa", num: "#ebbcba", fn: "#ebbcba", type: "#9ccfd8", var: "#c4a7e7" } },
  { id: "dracula", label: "Dracula", family: "Dracula", dark: true, c: {
    bg: "#282a36", sidebar: "#21222c", fg: "#f8f8f2", muted: "#c5c8d6", dim: "#7b85b3", border: "#44475a", card: "#343746", code: "#343746",
    accent: "#bd93f9", onAccent: "#21222c", working: "#ffb86c", blocked: "#ff5555", done: "#50fa7b",
    kw: "#ff79c6", str: "#f1fa8c", com: "#7b85b3", num: "#bd93f9", fn: "#50fa7b", type: "#8be9fd", var: "#ffb86c" } },
];

/** "#rrggbb" and an opacity as rgba(). */
function rgba(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/** One palette as the window's colour variables. */
export function paletteVars(p) {
  const c = p.c;
  return {
    "--bg": c.bg, "--sidebar": c.sidebar, "--fg": c.fg, "--muted": c.muted, "--dim": c.dim, "--border": c.border,
    "--hover": rgba(c.fg, p.dark ? 0.07 : 0.06), "--selected": rgba(c.accent, p.dark ? 0.24 : 0.16),
    "--accent": c.accent, "--mine": c.mine ?? c.accent, "--mine-fg": c.onAccent, "--code-bg": c.code, "--card": c.card,
    "--working": c.working, "--blocked": c.blocked, "--done": c.done,
    "--shadow": p.dark
      ? "0 0 0 0.5px rgba(255, 255, 255, 0.1), 0 1px 2px rgba(0, 0, 0, 0.3), 0 8px 28px rgba(0, 0, 0, 0.45)"
      : "0 0 0 0.5px rgba(0, 0, 0, 0.1), 0 1px 2px rgba(0, 0, 0, 0.06), 0 8px 28px rgba(0, 0, 0, 0.12)",
    "--hl-kw": c.kw, "--hl-str": c.str, "--hl-com": c.com, "--hl-num": c.num, "--hl-fn": c.fn, "--hl-type": c.type, "--hl-var": c.var,
  };
}

/** The CSS for every palette: :root[data-theme="<id>"] { … }. */
export function themeCss() {
  return PALETTES.map((p) => {
    const vars = Object.entries(paletteVars(p)).map(([k, v]) => `${k}: ${v};`).join(" ");
    return `:root[data-theme="${p.id}"] { ${vars} color-scheme: ${p.dark ? "dark" : "light"}; }`;
  }).join("\n");
}

/** WCAG contrast ratio of two "#rrggbb" colours (1 to 21). */
export function contrast(a, b) {
  const lum = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}
