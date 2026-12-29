// Each agent's colour, as its badge after a session's title in the sidebar
// and in Archived shows it (its tone, lib/rowBadges/agent.ts): made from its hue in agents.json (`badge.hue`,
// one for light themes and one for dark; none for a neutral one, which is
// the theme's own text colour) and the theme's colours, so a new agent
// brings its own and it follows light, dark and every colour theme. The CSS
// is made here (agentToneCss, put in the window by main.tsx beside the
// themes'), and test/agent-pill.test.js checks its contrast in every theme.

import { AGENTS, AGENT_IDS } from "./agents.js";
import { PALETTES } from "./themes.js";

/**
 * How much of its hue each part of an agent's badge has: its text and icon
 * (the rest the theme's text colour, so it reads: 4.5:1, WCAG AA), its
 * background and its border (the rest the window under it).
 */
export const TONE_SHARES = { fg: 60, bg: 12, border: 30 };

/** An agent's tone, as a badge names it (`--badge-<tone>-fg`, -bg, -border). */
export const toneOf = (/** @type {string} */ id) => `agent-${id}`;

/** An agent's hue in a light or dark theme: a "#rrggbb", or null for the theme's text colour. */
export function hueOf(/** @type {string} */ id, /** @type {boolean} */ dark) {
  const hue = /** @type {any} */ (AGENTS)[id]?.badge?.hue;
  return hue ? (dark ? hue.dark : hue.light) ?? null : null;
}

const hueVar = (id) => `--agent-${id}-hue`;

/**
 * Whether an agent's logo shows in its own colours in a theme ("light",
 * "dark" or a colour theme's id): those agents.json names for it
 * (`badge.logo.colourOn`), where its colours read 3:1 on its badge's tint
 * over every row it's on (ui-test/composer-badges.test.tsx). In the others
 * it's in its tone.
 */
export function logoInColour(/** @type {string} */ id, /** @type {string} */ theme) {
  const on = /** @type {any} */ (AGENTS)[id]?.badge?.logo?.colourOn ?? [];
  return on.includes(theme);
}

/** A theme's hues (light or dark): `--agent-<id>-hue: …;` each, and which of its logo's two shows. */
const hues = (/** @type {boolean} */ dark, /** @type {string} */ theme) =>
  AGENT_IDS.map((id) => `${hueVar(id)}: ${hueOf(id, dark) ?? "var(--fg)"}; ${logoVars(id, theme)}`).join(" ");
const logoVars = (/** @type {string} */ id, /** @type {string} */ theme) => {
  const colour = logoInColour(id, theme);
  return `--agent-${id}-logo-colour: ${colour ? "inline" : "none"}; --agent-${id}-logo-mono: ${colour ? "none" : "inline"};`;
};

/** Each agent's logo (components/icons.tsx `logo`): the one of its two its theme shows. */
const logos = () => AGENT_IDS.map((id) => `.agent-logo[data-logo="${id}"] > .logo-colour { display: var(--agent-${id}-logo-colour, none); } .agent-logo[data-logo="${id}"] > .logo-mono { display: var(--agent-${id}-logo-mono, inline); }`).join("\n");

/**
 * The CSS for every agent's tone: its hue for Sheepy's light and dark (and
 * the Mac's, when it follows it) and for each colour theme, and its badge's
 * three colours mixed from that hue and the theme's, on every element that
 * sets a theme (a theme's preview too), as styles.css sets the others'.
 */
export function agentToneCss() {
  const { fg, bg, border } = TONE_SHARES;
  const tones = AGENT_IDS.map((id) => {
    const tone = toneOf(id), hue = `var(${hueVar(id)})`;
    return `--badge-${tone}-fg: color-mix(in srgb, ${hue} ${fg}%, var(--fg)); --badge-${tone}-bg: color-mix(in srgb, ${hue} ${bg}%, transparent); --badge-${tone}-border: color-mix(in srgb, ${hue} ${border}%, transparent);`;
  }).join(" ");
  return [
    `:root, [data-theme-preview="light"], [data-theme-preview="dark"] { ${hues(false, "light")} }`,
    `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${hues(true, "dark")} } }`,
    `:root[data-theme="dark"], [data-theme-preview="dark"] { ${hues(true, "dark")} }`,
    ...PALETTES.map((p) => `:root[data-theme="${p.id}"], [data-theme-preview="${p.id}"] { ${hues(p.dark, p.id)} }`),
    `:root, [data-theme-preview] { ${tones} }`,
    logos(),
  ].join("\n");
}
