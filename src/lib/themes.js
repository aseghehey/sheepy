// Colour themes beyond Sheepy's own light and dark: each from its
// published palette, as the window's colour variables. One source: the CSS
// is made from these (themeCss) and the tests check their contrast; where a
// published colour falls short, it is darkened or lightened just enough.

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
  { id: "gruvbox-light", label: "Gruvbox Light", family: "Gruvbox", dark: false, c: {
    bg: "#fbf1c7", sidebar: "#f2e5bc", fg: "#3c3836", muted: "#504945", dim: "#928374", border: "#ebdbb2", card: "#f9f5d7", code: "#f2e5bc",
    accent: "#076678", onAccent: "#fbf1c7", working: "#b57614", blocked: "#9d0006", done: "#79740e",
    kw: "#9d0006", str: "#79740e", com: "#928374", num: "#8f3f71", fn: "#b57614", type: "#af3a03", var: "#427b58" } },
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
  { id: "tokyo-night-storm", label: "Storm", family: "Tokyo Night", dark: true, c: {
    bg: "#24283b", sidebar: "#1f2335", fg: "#c0caf5", muted: "#a9b1d6", dim: "#737aa2", border: "#3b4261", card: "#292e42", code: "#1f2335",
    accent: "#7aa2f7", onAccent: "#1f2335", working: "#e0af68", blocked: "#f7768e", done: "#9ece6a",
    kw: "#bb9af7", str: "#9ece6a", com: "#7a83ad", num: "#ff9e64", fn: "#7aa2f7", type: "#2ac3de", var: "#7dcfff" } },
  { id: "rose-pine", label: "Rosé Pine", family: "Rosé Pine", dark: true, c: {
    bg: "#191724", sidebar: "#16141f", fg: "#e0def4", muted: "#908caa", dim: "#6e6a86", border: "#26233a", card: "#1f1d2e", code: "#1f1d2e",
    accent: "#c4a7e7", onAccent: "#191724", working: "#f6c177", blocked: "#eb6f92", done: "#9ccfd8",
    kw: "#31a8c9", str: "#f6c177", com: "#908caa", num: "#ebbcba", fn: "#ebbcba", type: "#9ccfd8", var: "#c4a7e7" } },
  { id: "rose-pine-moon", label: "Moon", family: "Rosé Pine", dark: true, c: {
    bg: "#232136", sidebar: "#2a273f", fg: "#e0def4", muted: "#908caa", dim: "#6e6a86", border: "#393552", card: "#2a273f", code: "#2a273f",
    accent: "#c4a7e7", onAccent: "#232136", working: "#f6c177", blocked: "#eb6f92", done: "#9ccfd8",
    kw: "#3e8fb0", str: "#f6c177", com: "#908caa", num: "#ea9a97", fn: "#ea9a97", type: "#9ccfd8", var: "#c4a7e7" } },
  { id: "rose-pine-dawn", label: "Dawn", family: "Rosé Pine", dark: false, c: {
    bg: "#faf4ed", sidebar: "#f2e9e1", fg: "#534e74", muted: "#716d89", dim: "#9893a5", border: "#dfdad9", card: "#fffaf3", code: "#f2e9e1",
    accent: "#907aa9", mine: "#286983", onAccent: "#ffffff", working: "#ea9d34", blocked: "#b4637a", done: "#56949f",
    kw: "#286983", str: "#b77a29", com: "#9792a4", num: "#bd726f", fn: "#bd726f", type: "#53909a", var: "#907aa9" } },
  { id: "dracula", label: "Dracula", family: "Dracula", dark: true, c: {
    bg: "#282a36", sidebar: "#21222c", fg: "#f8f8f2", muted: "#c5c8d6", dim: "#7b85b3", border: "#44475a", card: "#343746", code: "#343746",
    accent: "#bd93f9", onAccent: "#21222c", working: "#ffb86c", blocked: "#ff5555", done: "#50fa7b",
    kw: "#ff79c6", str: "#f1fa8c", com: "#7b85b3", num: "#bd93f9", fn: "#50fa7b", type: "#8be9fd", var: "#ffb86c" } },
  { id: "one-dark", label: "One Dark", family: "One", dark: true, c: {
    bg: "#282c34", sidebar: "#21252b", fg: "#b1b8c4", muted: "#9da5b4", dim: "#626875", border: "#3e4451", card: "#2c313a", code: "#21252b",
    accent: "#61afef", onAccent: "#21252b", working: "#e5c07b", blocked: "#e06c75", done: "#98c379",
    kw: "#c678dd", str: "#98c379", com: "#7f848e", num: "#d19a66", fn: "#61afef", type: "#e5c07b", var: "#e06c75" } },
  { id: "one-light", label: "One Light", family: "One", dark: false, c: {
    bg: "#fafafa", sidebar: "#eaeaeb", fg: "#383a42", muted: "#696c77", dim: "#9e9fa5", border: "#dbdbdc", card: "#ffffff", code: "#f0f0f1",
    accent: "#4078f2", mine: "#3c71e3", onAccent: "#ffffff", working: "#c18401", blocked: "#e45649", done: "#50a14f",
    kw: "#a626a4", str: "#4d9b4c", com: "#97989e", num: "#986801", fn: "#4078f2", type: "#ba7f01", var: "#e45649" } },
  { id: "github-dark", label: "GitHub Dark", family: "GitHub", dark: true, c: {
    bg: "#0d1117", sidebar: "#010409", fg: "#e6edf3", muted: "#9198a1", dim: "#6e7681", border: "#30363d", card: "#161b22", code: "#161b22",
    accent: "#4493f8", mine: "#1f6feb", onAccent: "#ffffff", working: "#d29922", blocked: "#f85149", done: "#3fb950",
    kw: "#ff7b72", str: "#a5d6ff", com: "#8b949e", num: "#79c0ff", fn: "#d2a8ff", type: "#ffa657", var: "#7ee787" } },
  { id: "github-light", label: "GitHub Light", family: "GitHub", dark: false, c: {
    bg: "#ffffff", sidebar: "#f6f8fa", fg: "#1f2328", muted: "#59636e", dim: "#818b98", border: "#d1d9e0", card: "#ffffff", code: "#f6f8fa",
    accent: "#0969da", onAccent: "#ffffff", working: "#9a6700", blocked: "#d1242f", done: "#1a7f37",
    kw: "#cf222e", str: "#0a3069", com: "#59636e", num: "#0550ae", fn: "#8250df", type: "#953800", var: "#116329" } },
  { id: "monokai", label: "Monokai", family: "Monokai", dark: true, c: {
    bg: "#272822", sidebar: "#1e1f1c", fg: "#f8f8f2", muted: "#cfcfc2", dim: "#75715e", border: "#3e3d32", card: "#3e3d32", code: "#1e1f1c",
    accent: "#66d9ef", onAccent: "#272822", working: "#e6db74", blocked: "#f92672", done: "#a6e22e",
    kw: "#f92672", str: "#e6db74", com: "#75715e", num: "#ae81ff", fn: "#a6e22e", type: "#66d9ef", var: "#fd971f" } },
  { id: "night-owl", label: "Night Owl", family: "Night Owl", dark: true, c: {
    bg: "#011627", sidebar: "#010e1a", fg: "#d6deeb", muted: "#a1aab8", dim: "#5f7e97", border: "#1d3b53", card: "#0b2942", code: "#0b2942",
    accent: "#82aaff", onAccent: "#011627", working: "#ecc48d", blocked: "#ef5350", done: "#addb67",
    kw: "#c792ea", str: "#ecc48d", com: "#637777", num: "#f78c6c", fn: "#82aaff", type: "#ffcb8b", var: "#7fdbca" } },
  { id: "ayu-mirage", label: "Mirage", family: "Ayu", dark: true, c: {
    bg: "#1f2430", sidebar: "#1c212b", fg: "#cccac2", muted: "#b8bcc4", dim: "#707a8c", border: "#2d3340", card: "#242936", code: "#1c212b",
    accent: "#ffcc66", onAccent: "#1f2430", working: "#ffa659", blocked: "#f28779", done: "#87d96c",
    kw: "#ffad66", str: "#d5ff80", com: "#7b8496", num: "#dfbfff", fn: "#ffd173", type: "#73d0ff", var: "#5ccfe6" } },
  { id: "ayu-dark", label: "Dark", family: "Ayu", dark: true, c: {
    bg: "#0b0e14", sidebar: "#0d1017", fg: "#bfbdb6", muted: "#acb6bf", dim: "#565b66", border: "#1b1f29", card: "#131721", code: "#131721",
    accent: "#e6b450", onAccent: "#0b0e14", working: "#ffb454", blocked: "#d95757", done: "#7fd962",
    kw: "#ff8f40", str: "#aad94c", com: "#646b76", num: "#d2a6ff", fn: "#ffb454", type: "#59c2ff", var: "#39bae6" } },
  { id: "everforest", label: "Everforest", family: "Everforest", dark: true, c: {
    bg: "#2d353b", sidebar: "#232a2e", fg: "#d3c6aa", muted: "#9da9a0", dim: "#7a8478", border: "#475258", card: "#343f44", code: "#343f44",
    accent: "#a7c080", onAccent: "#2d353b", working: "#dbbc7f", blocked: "#e67e80", done: "#a7c080",
    kw: "#e67e80", str: "#83c092", com: "#859289", num: "#d699b6", fn: "#a7c080", type: "#dbbc7f", var: "#7fbbb3" } },
  { id: "kanagawa", label: "Kanagawa", family: "Kanagawa", dark: true, c: {
    bg: "#1f1f28", sidebar: "#16161d", fg: "#dcd7ba", muted: "#c8c093", dim: "#727169", border: "#363646", card: "#2a2a37", code: "#2a2a37",
    accent: "#7e9cd8", onAccent: "#1f1f28", working: "#ff9e3b", blocked: "#e82424", done: "#98bb6c",
    kw: "#957fb8", str: "#98bb6c", com: "#727169", num: "#d27e99", fn: "#7e9cd8", type: "#7aa89f", var: "#e6c384" } },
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

/**
 * The CSS for every palette: :root[data-theme="<id>"] { … } for the window,
 * and [data-theme-preview="<id>"] { … } for the theme gallery's pictures.
 */
export function themeCss() {
  return PALETTES.flatMap((p) => {
    const vars = Object.entries(paletteVars(p)).map(([k, v]) => `${k}: ${v};`).join(" ");
    return [`:root[data-theme="${p.id}"] { ${vars} color-scheme: ${p.dark ? "dark" : "light"}; }`, `[data-theme-preview="${p.id}"] { ${vars} }`];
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
