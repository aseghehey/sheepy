// The settings people change most in their agents' own files, and editing
// one without disturbing the rest: keys of Claude Code's settings.json
// (JSON), top-level lines of Codex's config.toml (comments, sections and
// order kept). Plain functions, tested in test/agentSettings.test.js.

import { AGENT_IDS, can } from "./agents.js";
import * as claude from "./agents/claude/settings.js";
import * as codex from "./agents/codex/settings.js";

/** @typedef {{ key: string, label: string, help: string, options: { value: string, label: string }[] }} SettingField */

// Each agent's settings: the common ones, and what its file is written in.
const SETTINGS = { claude, codex };
const FORMATS = { json: { get: getJson, set: setJson }, toml: { get: getTomlTop, set: setTomlTop } };

/** The agents whose settings can be changed here. */
export const SETTINGS_AGENTS = AGENT_IDS.filter((id) => can(id, "settingsFile"));

/**
 * An agent's common settings. A value of "" means not set (the agent's default).
 * @param {string} agent
 * @returns {SettingField[]}
 */
export const settingsOf = (agent) => SETTINGS[agent].fields;

/** A JSON settings file's value at a dotted key ("permissions.defaultMode"), or "". */
export function getJson(text, key) {
  let v = parseJson(text);
  for (const part of key.split(".")) v = v && typeof v === "object" ? v[part] : undefined;
  return v == null ? "" : String(v);
}

/** The JSON settings file with `key` set to `value` ("" removes it), two-space indented. */
export function setJson(text, key, value) {
  const root = parseJson(text);
  const parts = key.split(".");
  let o = root;
  for (const part of parts.slice(0, -1)) {
    if (!o[part] || typeof o[part] !== "object" || Array.isArray(o[part])) o[part] = {};
    o = o[part];
  }
  const last = parts.at(-1);
  if (value === "" || value == null) delete o[last];
  else o[last] = value;
  return `${JSON.stringify(root, null, 2)}\n`;
}

function parseJson(text) {
  if (!String(text ?? "").trim()) return {};
  const v = JSON.parse(text);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("settings.json has to be a JSON object");
  return v;
}

const TOP_KEY = (key) => new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`);

/** A TOML file's top-level (before any [section]) string value of `key`, or "". */
export function getTomlTop(text, key) {
  for (const line of String(text ?? "").split("\n")) {
    if (/^\s*\[/.test(line)) break;
    if (!TOP_KEY(key).test(line)) continue;
    const v = line.slice(line.indexOf("=") + 1).replace(/\s+#.*$/, "").trim();
    const m = /^"((?:[^"\\]|\\.)*)"$/.exec(v) ?? /^'([^']*)'$/.exec(v);
    return m ? m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\") : v;
  }
  return "";
}

/**
 * The TOML file with top-level `key` set to the string `value` ("" removes
 * it): its line replaced where it is, or added after the other top-level
 * lines (before the first [section]); everything else as it was.
 */
export function setTomlTop(text, key, value) {
  const lines = String(text ?? "").split("\n");
  const section = lines.findIndex((l) => /^\s*\[/.test(l));
  const top = section < 0 ? lines.length : section;
  const at = lines.slice(0, top).findIndex((l) => TOP_KEY(key).test(l));
  const line = `${key} = "${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  if (value === "" || value == null) {
    if (at >= 0) lines.splice(at, 1);
  } else if (at >= 0) {
    lines[at] = line;
  } else {
    // After the last top-level line that says something (not a blank before a section).
    let put = top;
    while (put > 0 && !lines[put - 1].trim()) put--;
    lines.splice(put, 0, line);
  }
  let out = lines.join("\n");
  if (out && !out.endsWith("\n")) out += "\n";
  return out;
}

/** A setting's value in an agent's file. */
export function getSetting(agent, text, key) {
  return FORMATS[SETTINGS[agent].format].get(text, key);
}

/** The agent's file with a setting changed. */
export function setSetting(agent, text, key, value) {
  return FORMATS[SETTINGS[agent].format].set(text, key, value);
}
