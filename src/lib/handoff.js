// A session switched to another Claude Code agent: a fresh conversation as
// that agent, whose first message is the old one so far (src-tauri/src/
// lib.rs `switch_to`, src-tauri/src/agents/claude/agents.py `handoff`), marked
// <sheepy-handoff from="<old session>" was="<old agent>" to="<new agent>"
// end="<the old log's size>">. The chat shows it as a divider, with the old
// conversation's own messages above it, read from its log (kept: the old
// session is archived). Plain functions, tested in test/handoff-window.test.js.

import { plausibleAgent } from "./claudeAgents.js";
import { can } from "./agents.js";

const MARK = /^<sheepy-handoff from="([0-9a-fA-F][0-9a-fA-F-]{7,63})" was="([^"]*)" (?:to="([^"]*)" )?end="(\d+)">/;

/**
 * The handoff a message is, or null: { from, was, to, end } (`was`, `to`:
 * the agents, null for Claude Code on its own; `end`: where the old log's
 * messages end).
 * @param {unknown} text
 */
export function handoffOf(text) {
  const m = MARK.exec(String(text ?? "").trimStart());
  if (!m) return null;
  const agent = (/** @type {string | undefined} */ a) => (a && plausibleAgent(a) ? a : null);
  return { from: m[1], was: agent(m[2]), to: agent(m[3]), end: Number(m[4]) };
}

/** Whether a message is a handoff (not one of the person's to show as queued). */
export const isHandoff = (text) => handoffOf(text) !== null;

/**
 * The handoff a Claude Code log begins with: its first message's, from its
 * first lines ({ line }, oldest first); null when it begins otherwise.
 */
export function handoffStart(lines, look = 60) {
  for (const l of (lines ?? []).slice(0, look)) {
    let d;
    try { d = JSON.parse(l?.line ?? ""); } catch { continue; }
    if (!d || typeof d !== "object" || d.isSidechain) continue;
    if (d.type === "assistant") return null;
    if (d.type !== "user" || d.isMeta) continue;
    const c = d.message?.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
    return handoffOf(text);
  }
  return null;
}

/** An agent as the chat names it: its name, or Claude Code on its own. */
export const agentLabel = (name) => name ?? "Claude Code on its own";

/** The divider a handoff is in the chat. */
export function switchedText(h) {
  const to = `Switched to ${agentLabel(h?.to ?? null)} · earlier messages were passed on`;
  return h?.was ? `${to} from ${h.was}` : to;
}

/** What a switch's confirm says. */
export function switchBody(to) {
  return `${agentLabel(to)} starts a fresh conversation that's given this one so far; this one is kept (Archived).`;
}

/**
 * Sheepy's /agent in its chat: null when `text` isn't it; { open: true }
 * alone (the list of agents); { to: null } for none ("/agent none");
 * { to: name } for one; { error } for a name no agent can have.
 * @param {unknown} text
 */
export function agentCommand(text) {
  const m = /^\/agent(?:\s+([\s\S]*))?$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const arg = (m[1] ?? "").trim();
  if (!arg) return { open: true };
  if (/^(none|default|off)$/i.test(arg)) return { to: null };
  if (!plausibleAgent(arg)) return { error: `“${arg.slice(0, 60)}” isn't an agent's name.` };
  return { to: arg };
}

/** Sheepy's /agent in a Claude Code chat: switches it to another agent. */
export const AGENT_IN_CHAT = { name: "agent", help: "Switch to another of Claude Code's agents", args: "[name|none]" };

/** A chat's commands, with Sheepy's /agent among them when it's Claude Code's. */
export function withAgent(list, agent) {
  if (!list || !can(agent, "hasAgents")) return list;
  return [...list.filter((c) => c.name !== "agent"), AGENT_IN_CHAT];
}
