// The settings people change most in their agents' own files, and editing
// one without disturbing the rest: keys of Claude Code's settings.json
// (JSON), top-level lines of Codex's config.toml (comments, sections and
// order kept). Plain functions, tested in test/agentSettings.test.js.

import { MODEL_CHOICES, OUTPUT_STYLES } from "./models.js";

/** The common settings, per agent: { key, label, options: [{ value, label }], help }. "" means not set (the agent's default). */
export const COMMON = {
  claude: [
    { key: "model", label: "Default model", help: "What new sessions start with",
      options: MODEL_CHOICES.filter((m) => m.id !== "default").map((m) => ({ value: m.id, label: m.label })) },
    { key: "permissions.defaultMode", label: "Permission mode", help: "What Claude may do without asking",
      options: [
        { value: "default", label: "Ask first" },
        { value: "acceptEdits", label: "Accept edits" },
        { value: "plan", label: "Plan only" },
        { value: "bypassPermissions", label: "Never ask" },
      ] },
    { key: "outputStyle", label: "Output style", help: "How Claude writes its replies",
      options: OUTPUT_STYLES.map((o) => ({ value: o, label: o })) },
  ],
  codex: [
    { key: "model", label: "Default model", help: "What new sessions start with", options: [] },
    { key: "model_reasoning_effort", label: "Reasoning effort", help: "How hard it thinks by default",
      options: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"].map((x) => ({ value: x, label: x })) },
    { key: "approval_policy", label: "Approvals", help: "When Codex asks before running something",
      options: [
        { value: "untrusted", label: "Ask unless trusted" },
        { value: "on-request", label: "When it asks" },
        { value: "on-failure", label: "When something fails" },
        { value: "never", label: "Never ask" },
      ] },
    { key: "sandbox_mode", label: "Sandbox", help: "What Codex's commands may touch",
      options: [
        { value: "read-only", label: "Read only" },
        { value: "workspace-write", label: "Its folder" },
        { value: "danger-full-access", label: "Everything" },
      ] },
  ],
};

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
  return agent === "codex" ? getTomlTop(text, key) : getJson(text, key);
}

/** The agent's file with a setting changed. */
export function setSetting(agent, text, key, value) {
  return agent === "codex" ? setTomlTop(text, key, value) : setJson(text, key, value);
}
