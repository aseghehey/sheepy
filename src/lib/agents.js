// The agents Sheepy knows. What each is and can do is in agents.json, which
// the Rust side reads too (src-tauri/src/agent.rs); the window asks "can it
// do this?" (can), never "is it Claude Code?". What's more than data is each
// agent's own, in agents/<agent>/, behind one door for all: its log
// (lib/logs.js), its slash commands (lib/slash.js), its settings
// (lib/agentSettings.js). docs/agents.md says how to add one.

import manifest from "./agents.json" with { type: "json" };

/** @typedef {keyof typeof manifest} AgentId */
/** @typedef {keyof typeof manifest.claude.features} Feature */

/** Every agent, by its id: what it's called, what runs it, what it can do. */
export const AGENTS = manifest;

/** Their ids, in the order they're shown. */
export const AGENT_IDS = /** @type {AgentId[]} */ (Object.keys(manifest));

/** The agent a session is when nothing says which. */
export const DEFAULT_AGENT = AGENT_IDS[0];

/** Whether `id` names an agent Sheepy knows. */
export const isAgent = (id) => typeof id === "string" && Object.hasOwn(manifest, id);

/**
 * The id as an agent's: itself, or the default's for one Sheepy doesn't know.
 * @param {unknown} id
 * @returns {AgentId}
 */
export const agentId = (id) => (isAgent(id) ? /** @type {AgentId} */ (id) : DEFAULT_AGENT);

/** What the manifest says of an agent (of the default, for one Sheepy doesn't know). */
export const agentNamed = (/** @type {unknown} */ id) => manifest[agentId(id)];

/**
 * Whether an agent can do something: a feature of its in agents.json.
 * @param {unknown} id
 * @param {Feature} feature
 */
export const can = (id, feature) => isAgent(id) && manifest[agentId(id)].features[feature] === true;

/** Its short name where it isn't the usual agent's session, else null: a list says so only then. */
export const otherAgent = (/** @type {unknown} */ id) => (isAgent(id) && id !== DEFAULT_AGENT ? agentNamed(id).short : null);

/** The agents' names as a sentence lists them: "Claude Code, Codex and Kiro". */
export function agentNames() {
  const names = AGENT_IDS.map((id) => manifest[id].label);
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
