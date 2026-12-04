import { test } from "node:test";
import assert from "node:assert/strict";
import { PALETTES, paletteVars, themeCss, contrast } from "../src/lib/themes.js";
import { THEMES, parseView } from "../src/lib/view.js";

test("every theme is readable: text, secondary text, your messages and code on their backgrounds", () => {
  for (const p of PALETTES) {
    const c = p.c;
    assert.ok(contrast(c.fg, c.bg) >= 7, `${p.id}: text ${contrast(c.fg, c.bg).toFixed(2)}`);
    assert.ok(contrast(c.fg, c.sidebar) >= 4.5, `${p.id}: sidebar text`);
    assert.ok(contrast(c.fg, c.card) >= 4.5, `${p.id}: card text`);
    assert.ok(contrast(c.muted, c.bg) >= 4.5, `${p.id}: secondary text ${contrast(c.muted, c.bg).toFixed(2)}`);
    assert.ok(contrast(c.onAccent, c.mine ?? c.accent) >= 4.5, `${p.id}: your messages ${contrast(c.onAccent, c.mine ?? c.accent).toFixed(2)}`);
    assert.ok(contrast(c.dim, c.bg) >= 2.5, `${p.id}: dim text ${contrast(c.dim, c.bg).toFixed(2)}`);
    for (const k of ["kw", "str", "num", "fn", "type", "var"]) assert.ok(contrast(c[k], c.code) >= 3, `${p.id}: code ${k} ${contrast(c[k], c.code).toFixed(2)}`);
    assert.ok(contrast(c.com, c.code) >= 2.5, `${p.id}: code comments`);
  }
});

test("every theme sets every colour the window uses, and can be chosen and kept", () => {
  const css = themeCss();
  const used = ["--bg", "--sidebar", "--fg", "--muted", "--dim", "--border", "--hover", "--selected", "--accent", "--mine", "--mine-fg",
    "--code-bg", "--card", "--working", "--blocked", "--done", "--shadow", "--hl-kw", "--hl-str", "--hl-com", "--hl-num", "--hl-fn", "--hl-type", "--hl-var"];
  for (const p of PALETTES) {
    assert.deepEqual(Object.keys(paletteVars(p)).sort(), [...used].sort(), p.id);
    assert.match(css, new RegExp(`:root\\[data-theme="${p.id}"\\] \\{[^}]*color-scheme: ${p.dark ? "dark" : "light"};`));
    assert.ok(THEMES.some((t) => t.id === p.id), `${p.id} is offered`);
    assert.equal(parseView(JSON.stringify({ theme: p.id })).theme, p.id);
  }
  assert.equal(new Set(PALETTES.map((p) => p.id)).size, PALETTES.length);
  assert.equal(contrast("#000000", "#ffffff").toFixed(0), "21");
});
