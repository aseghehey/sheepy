// Each agent's tone (lib/agentTones.js): the badges' and the sidebar's icon
// colours, its logo in its own colours or its tone, and the row badges'
// tiles, worked out over every theme's colours as a browser would.
import { describe, expect, it } from "vitest";
import { AGENTS, AGENT_IDS } from "../src/lib/agents.js";
import { agentToneCss, logoInColour } from "../src/lib/agentTones.js";
import { PALETTES, paletteVars } from "../src/lib/themes.js";
// @ts-expect-error type error without @types/node package (as in vite.config.ts)
import { readFileSync } from "node:fs";
// @ts-expect-error the same
import { fileURLToPath } from "node:url";
// @ts-expect-error the same
import { dirname, join } from "node:path";

// Each agent's tone as the window gets it (lib/agentTones.js, put in beside
// the themes by main.tsx) over styles.css's theme colours, worked out as a
// browser would for Sheepy's light and dark and every colour theme: its name
// 4.5:1 and its icon (drawn in the same colour) 3:1 on its tint over the
// window.
describe("each agent's tone", () => {
  const styles: string = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"), "utf8");
  const tones = agentToneCss();
  const block = (css: string, selector: string) => {
    const at = css.indexOf(`${selector} {`);
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
  };
  const varsOf = (text: string) => Object.fromEntries([...text.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const light = { ...varsOf(block(styles, ':root, [data-theme-preview="light"], [data-theme-preview="dark"]')), ...varsOf(block(tones, ':root, [data-theme-preview="light"], [data-theme-preview="dark"]')) };
  const dark = { ...light, ...varsOf(block(styles, ':root[data-theme="dark"], [data-theme-preview="dark"]')), ...varsOf(block(tones, ':root[data-theme="dark"], [data-theme-preview="dark"]')) };
  const all = varsOf(block(tones, ":root, [data-theme-preview]"));
  type Rgba = [number, number, number, number];
  const hex = (h: string): Rgba => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 1];
  const colour = (v: string, theme: Record<string, string>): Rgba => {
    v = v.trim();
    if (v === "transparent") return [0, 0, 0, 0];
    if (/^#[0-9a-f]{6}$/i.test(v)) return hex(v);
    const rgba = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(v);
    if (rgba) return rgba.slice(1).map(Number) as Rgba;
    const ref = /^var\((--[\w-]+)\)$/.exec(v);
    if (ref) return colour(theme[ref[1]] ?? all[ref[1]], theme);
    const mix = /^color-mix\(in srgb, (.+) ([\d.]+)%, (.+)\)$/.exec(v);
    if (!mix) throw new Error(`can't read ${v}`);
    const [a, b, p] = [colour(mix[1], theme), colour(mix[3], theme), Number(mix[2]) / 100];
    const alpha = a[3] * p + b[3] * (1 - p);
    const ch = (i: number) => (alpha ? (a[i] * a[3] * p + b[i] * b[3] * (1 - p)) / alpha : 0);
    return [ch(0), ch(1), ch(2), alpha];
  };
  const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1) as Rgba;
  const lum = ([r, g, b]: Rgba) => [r, g, b].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; })
    .reduce((n, c, i) => n + c * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (x: Rgba, y: Rgba) => { const [a, b] = [lum(x), lum(y)].sort((m, n) => n - m); return (a + 0.05) / (b + 0.05); };
  const themes: [string, Record<string, string>][] = [["light", light], ["dark", dark],
    ...PALETTES.map((p) => [p.id, { ...(p.dark ? dark : light), ...paletteVars(p), ...varsOf(block(tones, `:root[data-theme="${p.id}"], [data-theme-preview="${p.id}"]`)) }] as [string, Record<string, string>])];

  it("is three colours for every agent, made from its hue and the theme's", () => {
    for (const id of AGENT_IDS) for (const part of ["fg", "bg", "border"]) expect(all[`--badge-agent-${id}-${part}`], `${id} ${part}`).toMatch(new RegExp(`var\\(--agent-${id}-hue\\)`));
  });

  it("reads in light, dark and every colour theme: the agent's name 4.5:1, its icon 3:1", () => {
    expect(themes.length).toBe(PALETTES.length + 2);
    for (const [name, theme] of themes) {
      const page = colour(theme["--bg"], theme);
      for (const id of AGENT_IDS) {
        const fg = colour(all[`--badge-agent-${id}-fg`], theme);
        const bg = over(colour(all[`--badge-agent-${id}-bg`], theme), page);
        const ratio = contrast(over(fg, bg), bg);
        expect(ratio, `${id}'s name in ${name}`).toBeGreaterThanOrEqual(4.5);
        expect(ratio, `${id}'s icon in ${name}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  // A row's badges (components/RowBadges.tsx): the agent's in its tone, the
  // fork's and the shell's neutral, each icon on its tone's tint, over the
  // sidebar, a row under the pointer, a chosen row, and Archived's card and
  // its row under the pointer.
  it("draws a row's badges' icons 3:1 on every row they're on, in every theme", () => {
    // The look's :root (styles.css), where --hov and --sel are; the shared tones'.
    const sel = styles.indexOf("--sel:");
    const look = { ...varsOf(styles.slice(styles.lastIndexOf(":root {", sel), styles.indexOf("}", sel))), ...varsOf(block(styles, ":root, [data-theme-preview]")) };
    expect(look["--badge-neutral-fg"]).toBeTruthy();
    expect(look["--sel"]).toBe("color-mix(in srgb, var(--fg) 9%, transparent)");
    for (const [name, theme] of themes) {
      const t = { ...look, ...theme };
      const sidebar = colour(t["--sidebar"], t), card = colour(t["--card"], t);
      const unders: [string, Rgba][] = [["the sidebar", sidebar], ["a row under the pointer", over(colour(t["--hov"], t), sidebar)],
        ["a chosen row", over(colour(t["--sel"], t), sidebar)], ["Archived", card], ["Archived under the pointer", over(colour(t["--hover"], t), card)]];
      for (const tone of [...AGENT_IDS.map((id) => `agent-${id}`), "neutral"]) {
        for (const [where, under] of unders) {
          const tint = over(colour(t[`--badge-${tone}-bg`] ?? all[`--badge-${tone}-bg`], t), under);
          const fg = over(colour(t[`--badge-${tone}-fg`] ?? all[`--badge-${tone}-fg`], t), tint);
          expect(contrast(fg, tint), `${tone}'s icon on ${where} in ${name}`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  // An agent's logo (components/icons.tsx): in its own colours in the
  // themes agents.json names (`badge.logo.colourOn`), each one where its
  // colours that meet the badge's tint (`outer`) read 3:1 on it over every
  // row it's on, and every such theme named; in the others in its tone, as
  // the test above checks. A logo that is a tile of its own (`tile`) is
  // never in its colours: on the row's tile it would be a square in a square.
  it("shows an agent's logo in its own colours just where they read 3:1, in its tone elsewhere", () => {
    const sel = styles.indexOf("--sel:");
    const look = { ...varsOf(styles.slice(styles.lastIndexOf(":root {", sel), styles.indexOf("}", sel))), ...varsOf(block(styles, ":root, [data-theme-preview]")) };
    const shown = new Set<string>();
    for (const [name, theme] of themes) {
      const t = { ...look, ...theme };
      const sidebar = colour(t["--sidebar"], t), card = colour(t["--card"], t);
      const unders: Rgba[] = [sidebar, over(colour(t["--hov"], t), sidebar), over(colour(t["--sel"], t), sidebar), card, over(colour(t["--hover"], t), card)];
      for (const id of AGENT_IDS) {
        const inColour = logoInColour(id, name);
        // The window's CSS for that theme shows that one of its two.
        expect(theme[`--agent-${id}-logo-colour`], `${id} in ${name}`).toBe(inColour ? "inline" : "none");
        expect(theme[`--agent-${id}-logo-mono`], `${id} in ${name}`).toBe(inColour ? "none" : "inline");
        const least = Math.min(...unders.flatMap((under) => {
          const tint = over(colour(t[`--badge-agent-${id}-bg`] ?? all[`--badge-agent-${id}-bg`], t), under);
          return (AGENTS as any)[id].badge.logo.outer.map((outer: string) => contrast(hex(outer), tint));
        }));
        const { tile } = (AGENTS as any)[id].badge.logo;
        if (inColour) {
          shown.add(id);
          expect(tile, `${id}'s logo is a tile of its own: never in its colours on the row's tile`).toBe(false);
          expect(least, `${id}'s logo in ${name}`).toBeGreaterThanOrEqual(3);
        } else if (!tile) expect(least, `${id}'s logo reads in ${name}: name it in colourOn`).toBeLessThan(3);
      }
    }
    // Every agent's whose logo isn't a tile of its own shows in its own colours in some theme.
    expect([...shown].sort()).toEqual(AGENT_IDS.filter((id) => !(AGENTS as any)[id].badge.logo.tile).sort());
    // Kiro's and Codex's are tiles (a purple, a white one): their glyphs alone, in the tone, so no square sits in a square.
    expect(AGENT_IDS.filter((id) => (AGENTS as any)[id].badge.logo.tile).sort()).toEqual(["codex", "kiro"]);
    expect(tones).toContain('.agent-logo[data-logo="kiro"] > .logo-colour { display: var(--agent-kiro-logo-colour, none); }');
  });

  // Each row badge is a small rounded tile (styles.css .row-badge > .badge):
  // one size (16 px wide, and as tall: its least height over its 12 px icon), its icon centred; the tile itself seen on the sidebar and on a
  // chosen row by its edge (a share of its text colour), 1.5:1 in every theme.
  it("draws a row's badges as tiles, one size, each seen on the sidebar and on a chosen row", () => {
    const rule = (selector: string) => { const at = styles.indexOf(`\n${selector} {`); expect(at, selector).toBeGreaterThan(-1); return styles.slice(at, styles.indexOf("}", at)); };
    const tile = rule(".row-badge > .badge");
    for (const want of [/width:\s*16px/, /min-height:\s*16px/, /padding:\s*0/, /border-radius:\s*4px/, /justify-content:\s*center/]) expect(tile).toMatch(want);
    const share = Number(/border-color:\s*color-mix\(in srgb, var\(--b-fg\) (\d+)%, transparent\)/.exec(tile)![1]) / 100;
    const sel = styles.indexOf("--sel:");
    const look = { ...varsOf(styles.slice(styles.lastIndexOf(":root {", sel), styles.indexOf("}", sel))), ...varsOf(block(styles, ":root, [data-theme-preview]")) };
    let least = 99;
    for (const [name, theme] of themes) {
      const t = { ...look, ...theme };
      const sidebar = colour(t["--sidebar"], t);
      for (const [where, under] of [["the sidebar", sidebar], ["a chosen row", over(colour(t["--sel"], t), sidebar)]] as [string, Rgba][]) {
        for (const tone of [...AGENT_IDS.map((id) => `agent-${id}`), "neutral"]) {
          const tint = over(colour(t[`--badge-${tone}-bg`] ?? all[`--badge-${tone}-bg`], t), under);
          const fg = colour(t[`--badge-${tone}-fg`] ?? all[`--badge-${tone}-fg`], t);
          const edge = over([fg[0], fg[1], fg[2], fg[3] * share] as Rgba, under);
          const r = contrast(edge, under);
          least = Math.min(least, r);
          expect(r, `${tone}'s tile on ${where} in ${name}`).toBeGreaterThanOrEqual(1.5);
          expect(lum(tint), `${tone}'s tint on ${where} in ${name}`).not.toBe(lum(under));
        }
      }
    }
    expect(least).toBeGreaterThanOrEqual(1.5);
  });

  it("is quiet: a soft tint, its text near the theme's own", () => {
    for (const [name, theme] of themes) {
      for (const id of AGENT_IDS) {
        expect(colour(all[`--badge-agent-${id}-bg`], theme)[3], `${id} in ${name}`).toBeLessThanOrEqual(0.15);
      }
    }
    // Codex: the theme's own text colour, near-black in light, near-white in dark.
    expect(lum(colour(all["--badge-agent-codex-fg"], light))).toBeLessThan(0.05);
    expect(lum(colour(all["--badge-agent-codex-fg"], dark))).toBeGreaterThan(0.8);
  });
});
