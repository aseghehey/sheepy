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

test("the popular themes are offered, in their light and dark variants", () => {
  const ids = ["one-dark", "one-light", "github-dark", "github-light", "monokai", "gruvbox", "gruvbox-light", "tokyo-night", "tokyo-night-storm",
    "rose-pine", "rose-pine-moon", "rose-pine-dawn", "night-owl", "ayu-mirage", "ayu-dark", "everforest", "kanagawa"];
  for (const id of ids) assert.ok(PALETTES.some((p) => p.id === id), id);
  const of = (id) => PALETTES.find((p) => p.id === id);
  for (const [dark, light] of [["one-dark", "one-light"], ["github-dark", "github-light"], ["gruvbox", "gruvbox-light"], ["rose-pine", "rose-pine-dawn"]]) {
    assert.equal(of(dark).dark, true, dark);
    assert.equal(of(light).dark, false, light);
    assert.equal(of(dark).family, of(light).family, `${dark} and ${light} are listed together`);
  }
  // Labels read as the theme's own name, never the family twice.
  const label = (id) => THEMES.find((t) => t.id === id)?.label;
  assert.equal(label("one-dark"), "One Dark");
  assert.equal(label("github-light"), "GitHub Light");
  assert.equal(label("tokyo-night-storm"), "Tokyo Night Storm");
  assert.equal(label("ayu-mirage"), "Ayu Mirage");
  assert.equal(label("kanagawa"), "Kanagawa");
  // A theme someone picked that later goes away falls back to System.
  assert.equal(parseView(JSON.stringify({ theme: "no-such-theme" })).theme, "system");
});

test("the gallery's pictures get each theme's colours, and Sheepy's own light and dark", async () => {
  const { themesFor } = await import("../src/lib/view.js");
  const css = themeCss();
  for (const p of PALETTES) assert.match(css, new RegExp(`\\[data-theme-preview="${p.id}"\\] \\{ --bg: ${p.c.bg};`), p.id);
  // A picture is never the window: the window's rules stay on :root.
  assert.doesNotMatch(css, /:root\[data-theme-preview/);
  const styles = (await import("node:fs")).readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(styles, /:root, \[data-theme-preview="light"\], \[data-theme-preview="dark"\] \{\n  --bg: #ffffff;/);
  assert.match(styles, /:root\[data-theme="dark"\], \[data-theme-preview="dark"\] \{\n    --bg: #1c1c1e;/);
  assert.match(styles, /\[data-theme-preview="dark"\] \{ --hl-kw: #ff7b72;/);
  // Light or dark: System in both, every other theme in one.
  const ids = (tone) => themesFor(tone).map((t) => t.id);
  assert.deepEqual(ids("all"), THEMES.map((t) => t.id));
  for (const t of THEMES) {
    if (t.id === "system") { assert.ok(ids("light").includes(t.id) && ids("dark").includes(t.id)); continue; }
    assert.notEqual(ids("light").includes(t.id), ids("dark").includes(t.id), t.id);
  }
  assert.ok(ids("dark").includes("dark") && !ids("dark").includes("light") && ids("light").includes("gruvbox-light"));
});

test("text on the accent (your messages' colour) is each theme's own colour for it, never a fixed one", async () => {
  const styles = (await import("node:fs")).readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const onAccent = [...styles.matchAll(/([^{}]+)\{([^{}]*background:\s*var\(--mine\)[^{}]*)\}/g)]
    .map(([, selector, body]) => [selector.trim(), /(?:^|;)\s*color:\s*([^;]+)/.exec(body)?.[1].trim()])
    .filter(([, color]) => color);
  assert.ok(onAccent.length >= 5, "the buttons and bubbles on the accent are found");
  assert.deepEqual(onAccent.filter(([, color]) => color !== "var(--mine-fg)"), []);
});
