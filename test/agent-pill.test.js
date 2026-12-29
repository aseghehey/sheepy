import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PALETTES, contrast } from "../src/lib/themes.js";
import { AGENT_IDS } from "../src/lib/agents.js";
import { TONE_SHARES, agentToneCss, hueOf, toneOf } from "../src/lib/agentTones.js";

// The pill in the header that says which Claude Code agent a session runs
// as: its colours as styles.css mixes them from the theme's, worked out
// here for every theme, Sheepy's light and dark too. (Above the message box
// it's a badge in the badges' accent tone, which ui-test/badges.test.tsx
// checks with the others.)
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const root = /^:root \{ --agent-fg: color-mix\(in srgb, var\(--accent\) (\d+)%, var\(--fg\)\); --agent-bg: color-mix\(in srgb, var\(--accent\) (\d+)%, transparent\);/m.exec(css);

const rgb = (hex) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const hex = (c) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
/** color-mix(in srgb, a p%, b): the channels in proportion. */
const mix = (a, p, b) => hex(rgb(a).map((v, i) => (v * p) / 100 + rgb(b)[i] * (1 - p / 100)));

const SHEEPY = [
  { id: "light", c: { bg: "#ffffff", sidebar: "#f4f4f6", fg: "#1d1d1f", card: "#ffffff", accent: "#0071e3" } },
  { id: "dark", c: { bg: "#1c1c1e", sidebar: "#161618", fg: "#f5f5f7", card: "#2c2c2e", accent: "#0a84ff" } },
];

test("the agent's pill is mixed from the theme's accent and text colours", () => {
  assert.ok(root, "--agent-fg and --agent-bg in styles.css");
  assert.ok(Number(root[1]) < 100, "the icon drawn toward the text colour");
});

test("the agent's name reads on its pill in every theme, and its icon shows", () => {
  const [iconShare, bgShare] = [Number(root[1]), Number(root[2])];
  assert.match(css, /^\.agent-pill \{[^}]*color: var\(--fg\);/m, "the name in the text colour");
  assert.match(css, /^\.agent-pill svg \{[^}]*color: var\(--agent-fg\);/m, "the icon in the accent");
  assert.doesNotMatch(css, /composer-as|as-agent/, "not on the message box's edge too: it's a badge above it");
  for (const p of [...SHEEPY, ...PALETTES]) {
    const c = p.c;
    const icon = mix(c.accent, iconShare, c.fg);
    const under = mix(c.accent, bgShare, c.bg);
    const text = contrast(c.fg, under);
    assert.ok(text >= 4.5, `${p.id}: the name ${text.toFixed(2)} (${c.fg} on ${under})`);
    // WCAG's 3:1 for a graphic.
    const shape = contrast(icon, under);
    assert.ok(shape >= 3, `${p.id}: the icon ${shape.toFixed(2)} (${icon} on ${under})`);
  }
});


// The badges above the message box that say which agent runs a session
// (lib/badges/agent.ts): each agent's tone, made from its hue in
// agents.json (lib/agentTones.js), in every theme. Its name and its icon
// are drawn in the same colour (the icon is the text's, currentColor).
const RGB = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
/** The hue of "#rrggbb" in degrees, and its lightness (0 to 1). */
function hsl(h) {
  const [r, g, b] = RGB(h).map((v) => v / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const hue = d === 0 ? 0 : max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { hue: (hue * 60 + 360) % 360, light: (max + min) / 2 };
}
const THEMES = [{ id: "light", dark: false, c: { bg: "#ffffff", fg: "#1d1d1f" } }, { id: "dark", dark: true, c: { bg: "#1c1c1e", fg: "#f5f5f7" } }, ...PALETTES];

test("each agent's badge reads in every theme, light and dark: its name 4.5:1, its icon 3:1, on its tint over the window", () => {
  const { fg, bg } = TONE_SHARES;
  for (const id of AGENT_IDS) {
    for (const p of THEMES) {
      const hue = hueOf(id, p.dark) ?? p.c.fg;
      const under = mix(hue, bg, p.c.bg);
      const text = mix(hue, fg, p.c.fg);
      const ratio = contrast(text, under);
      assert.ok(ratio >= 4.5, `${id} in ${p.id}: its name ${ratio.toFixed(2)} (${text} on ${under})`);
      assert.ok(ratio >= 3, `${id} in ${p.id}: its icon`);
    }
  }
});

test("Kiro is purple, Claude Code orange, Codex the theme's own text colour; each lighter in dark themes", () => {
  const kiro = [hsl(hueOf("kiro", false)), hsl(hueOf("kiro", true))];
  const claude = [hsl(hueOf("claude", false)), hsl(hueOf("claude", true))];
  for (const h of kiro) assert.ok(h.hue >= 250 && h.hue <= 290, `Kiro purple: ${h.hue}`);
  for (const h of claude) assert.ok(h.hue >= 10 && h.hue <= 35, `Claude Code orange: ${h.hue}`);
  assert.ok(kiro[1].light > kiro[0].light && claude[1].light > claude[0].light);
  assert.equal(hueOf("codex", false), null);
  assert.equal(hueOf("codex", true), null);
  assert.match(agentToneCss(), /--agent-codex-hue: var\(--fg\);/, "near-black in light themes, near-white in dark");
});

test("every agent's tone is its three colours, on every element that sets a theme, with its hue for each theme", () => {
  const css = agentToneCss();
  const { fg, bg, border } = TONE_SHARES;
  for (const id of AGENT_IDS) {
    assert.equal(toneOf(id), `agent-${id}`);
    const tones = new RegExp(`^:root, \\[data-theme-preview\\] \\{.*--badge-agent-${id}-fg: color-mix\\(in srgb, var\\(--agent-${id}-hue\\) ${fg}%, var\\(--fg\\)\\); --badge-agent-${id}-bg: color-mix\\(in srgb, var\\(--agent-${id}-hue\\) ${bg}%, transparent\\); --badge-agent-${id}-border: color-mix\\(in srgb, var\\(--agent-${id}-hue\\) ${border}%, transparent\\);`, "m");
    assert.match(css, tones, id);
    for (const p of PALETTES) {
      const rule = css.split("\n").find((l) => l.startsWith(`:root[data-theme="${p.id}"], [data-theme-preview="${p.id}"] {`));
      assert.ok(rule?.includes(`--agent-${id}-hue: ${hueOf(id, p.dark) ?? "var(--fg)"};`), `${id} in ${p.id}`);
    }
  }
  assert.ok(css.indexOf('@media (prefers-color-scheme: dark)') < css.indexOf(':root[data-theme="latte"]'), "a colour theme's hue wins over the Mac's dark");
});
