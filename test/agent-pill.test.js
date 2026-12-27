import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PALETTES, contrast } from "../src/lib/themes.js";

// The pill that says which Claude Code agent a session runs as (header,
// message box, sidebar row): its colours as styles.css mixes them from the
// theme's, worked out here for every theme, Sheepy's light and dark too.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const root = /^:root \{ --agent-fg: color-mix\(in srgb, var\(--accent\) (\d+)%, var\(--fg\)\); --agent-bg: color-mix\(in srgb, var\(--accent\) (\d+)%, transparent\);/m.exec(css);
// The message box's own pill, on the box's card.
const onBox = /^\.composer-as \{[^}]*background: color-mix\(in srgb, var\(--accent\) (\d+)%, var\(--card\)\)/m.exec(css);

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
  assert.ok(onBox, "the message box's pill on the card");
  assert.ok(Number(root[1]) < 100, "the icon drawn toward the text colour");
});

test("the agent's name reads on its pill in every theme, wherever the pill is, and its icon shows", () => {
  const [iconShare, bgShare, boxShare] = [Number(root[1]), Number(root[2]), Number(onBox[1])];
  assert.match(css, /^\.agent-pill, \.composer-as, \.row-agent \{[^}]*color: var\(--fg\);/m, "the name in the text colour");
  assert.match(css, /^\.agent-pill svg, \.composer-as svg, \.row-agent svg \{[^}]*color: var\(--agent-fg\);/m, "the icon in the accent");
  for (const p of [...SHEEPY, ...PALETTES]) {
    const c = p.c;
    const icon = mix(c.accent, iconShare, c.fg);
    // Over the chat (header), the sidebar (its row), and the message box.
    for (const [where, under] of [["header", mix(c.accent, bgShare, c.bg)], ["sidebar", mix(c.accent, bgShare, c.sidebar)], ["message box", mix(c.accent, boxShare, c.card)]]) {
      const text = contrast(c.fg, under);
      assert.ok(text >= 4.5, `${p.id}, ${where}: the name ${text.toFixed(2)} (${c.fg} on ${under})`);
      // WCAG's 3:1 for a graphic.
      const shape = contrast(icon, under);
      assert.ok(shape >= 3, `${p.id}, ${where}: the icon ${shape.toFixed(2)} (${icon} on ${under})`);
    }
  }
});
