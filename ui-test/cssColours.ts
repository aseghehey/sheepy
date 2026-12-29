// The window's colours (styles.css, and the sheets in src/styles/) worked out for Sheepy's light and dark themes and
// every colour theme, as a browser would: color-mix in sRGB of "#rrggbb",
// "transparent" and var(--x), for tests that measure contrast.
// @ts-expect-error no @types/node here (as in vite.config.ts and shortcuts.test.tsx)
import { readFileSync, readdirSync } from "node:fs";
// @ts-expect-error the same
import { dirname, join } from "node:path";
// @ts-expect-error the same
import { fileURLToPath } from "node:url";
import { PALETTES, paletteVars } from "../src/lib/themes.js";

const src = join(dirname(fileURLToPath(import.meta.url)), "../src");
/** Every rule, in the order main.tsx loads the sheets: styles.css, then src/styles/'s. */
export const css: string = [join(src, "styles.css"), ...readdirSync(join(src, "styles")).sort().map((f: string) => join(src, "styles", f))]
  .map((path) => readFileSync(path, "utf8")).join("\n");

/** Every block with exactly this selector, joined. */
const blocks = (selector: string) => [...css.matchAll(new RegExp(`(?:^|\\n)${selector.replace(/[.[\]()*+?^$|]/g, "\\$&")} \\{([^}]*)\\}`, "g"))]
  .map((m) => m[1]).join("\n");
const varsOf = (text: string) => Object.fromEntries([...text.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

/** The variables made from a theme's own (the badges' tones, the menus'), on every element that sets a theme. */
export const derived = varsOf(blocks(":root, [data-theme-preview]"));
const light = varsOf(blocks(':root, [data-theme-preview="light"], [data-theme-preview="dark"]'));
const dark = { ...light, ...varsOf(blocks(':root[data-theme="dark"], [data-theme-preview="dark"]')) };

export type Rgba = [number, number, number, number];
const hex = (h: string): Rgba => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 1];

/** A colour as `theme` makes it. */
export function colour(v: string, theme: Record<string, string>): Rgba {
  v = v.trim();
  if (v === "transparent") return [0, 0, 0, 0];
  if (/^#[0-9a-f]{6}$/i.test(v)) return hex(v);
  const ref = /^var\((--[\w-]+)\)$/.exec(v);
  if (ref) return colour(theme[ref[1]] ?? derived[ref[1]], theme);
  const mix = /^color-mix\(in srgb, (.+) (\d+)%, (.+)\)$/.exec(v);
  if (!mix) throw new Error(`can't read ${v}`);
  const [a, b, p] = [colour(mix[1], theme), colour(mix[3], theme), Number(mix[2]) / 100];
  // Premultiplied, as CSS mixes colours with transparency.
  const alpha = a[3] * p + b[3] * (1 - p);
  const ch = (i: number) => (alpha ? (a[i] * a[3] * p + b[i] * b[3] * (1 - p)) / alpha : 0);
  return [ch(0), ch(1), ch(2), alpha];
}

/** `top` drawn over `under`. */
export const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1) as Rgba;
const lum = ([r, g, b]: Rgba) => [r, g, b].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; })
  .reduce((n, c, i) => n + c * [0.2126, 0.7152, 0.0722][i], 0);
/** WCAG's contrast ratio of two opaque colours. */
export const contrast = (x: Rgba, y: Rgba) => { const [a, b] = [lum(x), lum(y)].sort((m, n) => n - m); return (a + 0.05) / (b + 0.05); };

/** Every theme by name, its variables. */
export const themes: [string, Record<string, string>][] = [["light", light], ["dark", dark],
  ...PALETTES.map((p) => [p.id, { ...(p.dark ? dark : light), ...paletteVars(p) }] as [string, Record<string, string>])];

/** A theme's card, over its window. */
export const cardOf = (theme: Record<string, string>) => over(colour(theme["--card"], theme), colour(theme["--bg"], theme));

/** A rule by its whole selector, and one of its properties. */
export const rule = (sel: string) => { const at = css.search(new RegExp(`(^|\\n)${sel.replace(/[.[\]()*+?^$|]/g, "\\$&")} \\{`)); return at < 0 ? "" : css.slice(at, css.indexOf("}", at)); };
export const prop = (sel: string, name: string) => new RegExp(`(?:^|[;{\\s])${name}:\\s*([^;]+);`).exec(rule(sel))?.[1].trim() ?? "";
