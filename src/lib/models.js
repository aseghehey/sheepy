// Which model and effort a Claude Code session runs with: as its log says
// (every reply records them), or as just changed from here. Plain functions,
// tested in test/models.test.js.

import { agentNamed, can } from "./agents.js";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/**
 * An agent's own default model, as New session and the model's badge name
 * it while it isn't known: "Claude's default".
 * @param {unknown} agent
 */
export const defaultModelLabel = (agent) => `${agentNamed(agent).short}'s default`;

/** Why a model's effort can't be chosen or shown: it has none. */
export const NO_EFFORT = "This model has no effort setting";

// What /model takes: Claude Code's aliases, newest of each family.
export const MODEL_CHOICES = [
  { id: "default", label: "Default" },
  { id: "opus", label: "Opus" },
  { id: "opus[1m]", label: "Opus (1M context)" },
  { id: "fable", label: "Fable" },
  { id: "sonnet", label: "Sonnet" },
  { id: "sonnet[1m]", label: "Sonnet (1M context)" },
  { id: "haiku", label: "Haiku" },
];

export const OUTPUT_STYLES = ["default", "Explanatory", "Learning"];

/**
 * Whether Sheepy offers a model menu for `agent`: one its program lists
 * (feature "asksForModels"), or Claude Code's aliases ("modelAliases").
 * An agent with neither has no model or effort menu.
 */
export const hasModelMenu = (agent) => can(agent, "asksForModels") || can(agent, "modelAliases");

/**
 * The models and efforts Sheepy offers `agent` without asking its program:
 * Claude Code's aliases and every effort for one with "modelAliases",
 * none for another (an agent that "asksForModels" is asked instead).
 */
export function knownModels(agent) {
  if (!can(agent, "modelAliases")) return { models: [], efforts: [] };
  return { models: MODEL_CHOICES.filter((m) => m.id !== "default").map((m) => ({ id: m.id, label: m.label })), efforts: EFFORTS };
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A model id as people say it: "global.anthropic.claude-opus-5-5" → "Opus 5.5",
 * "claude-sonnet-4-6[1m]" → "Sonnet 4.6 (1M)", "claude-3-5-haiku-20241022" →
 * "Haiku 3.5", "opus" → "Opus", "claude-opus-5.5" (Kiro's) → "Opus 5.5".
 * Anything else as it is; null when empty.
 */
export function modelName(id) {
  let s = String(id ?? "").trim();
  if (!s) return null;
  const long = /\[1m\]$/i.test(s);
  s = s.replace(/\[1m\]$/i, "").split("/").pop();
  s = s.replace(/^(global|us|eu|apac|jp|au)\./, "").replace(/^anthropic\./, "").replace(/-v\d+(:\d+)?$/, "").replace(/^claude-/, "");
  let name = s;
  // Codex's: "openai.gpt-5.6-sol" → "GPT-5.6 Sol", "gpt-6" → "GPT-6".
  const gpt = /^(?:openai\.)?gpt-([\d.]+)(?:-([a-z][\w-]*))?$/i.exec(s);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? ` ${gpt[2].split("-").map(cap).join(" ")}` : ""}${long ? " (1M)" : ""}`;
  const m = /^(opus|sonnet|haiku|fable)(?:-(\d+))?(?:[-.](\d{1,2}))?(?:-\d{8})?$/i.exec(s);
  const old = /^(\d+)(?:-(\d))?-(opus|sonnet|haiku)(?:-\d{8})?$/i.exec(s);
  if (m) name = cap(m[1].toLowerCase()) + (m[2] ? ` ${m[2]}${m[3] ? `.${m[3]}` : ""}` : "");
  else if (old) name = `${cap(old[3].toLowerCase())} ${old[1]}${old[2] ? `.${old[2]}` : ""}`;
  return long ? `${name} (1M)` : name;
}

/**
 * The Claude Code alias a model is under, as MODEL_CHOICES has them:
 * "claude-opus-5-5[1m]" → "opus[1m]", "global.anthropic.claude-sonnet-4-6" →
 * "sonnet", "claude-3-5-haiku-20241022" → "haiku", "Opus 5.5 (1M)" →
 * "opus[1m]". null for one of no family Claude Code has an alias for.
 */
export function modelAlias(id) {
  const name = modelName(id);
  if (!name) return null;
  const family = /^(opus|sonnet|haiku|fable)\b/i.exec(name)?.[1]?.toLowerCase();
  if (!family) return null;
  return /\(1M\)$/i.test(name) || /\[1m\]$/i.test(String(id).trim()) ? `${family}[1m]` : family;
}

/**
 * What to show for a session: `log` { model, effort, at } from its log,
 * `change` { model?, effort?, at } made from here (ms). A change wins until
 * a reply after it says what's in effect.
 */
export function shownModel(log, change) {
  const logAt = log?.at ? Date.parse(log.at) : 0;
  const fresh = change && change.at > logAt;
  const model = fresh && change.model ? (change.model === "default" ? null : change.model) : log?.model ?? null;
  const effort = fresh && change.effort ? change.effort : log?.effort ?? null;
  return { model: modelName(model) ?? (fresh && change.model === "default" ? "Default" : null), effort, pending: Boolean(fresh), id: model ?? null };
}

/** "Opus 5.5 · high", or null when nothing's known yet. */
export function modelLabel(shown) {
  const parts = [shown?.model, shown?.effort].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** A value /model or /effort can take safely (no spaces or shell-ish characters). */
export function validModel(id) {
  return /^[A-Za-z0-9._:\/\[\]-]{1,80}$/.test(String(id ?? ""));
}
