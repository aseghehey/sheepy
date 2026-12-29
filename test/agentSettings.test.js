import { test } from "node:test";
import assert from "node:assert/strict";
import { getJson, setJson, getTomlTop, setTomlTop, getSetting, setSetting, settingsOf } from "../src/lib/agentSettings.js";

test("Claude Code's settings.json: read and change keys, dotted ones too, keeping the rest", () => {
  const text = '{\n  "model": "opus",\n  "permissions": { "allow": ["Bash(ls)"], "defaultMode": "plan" },\n  "hooks": {}\n}\n';
  assert.equal(getJson(text, "model"), "opus");
  assert.equal(getJson(text, "permissions.defaultMode"), "plan");
  assert.equal(getJson(text, "outputStyle"), "");
  const next = JSON.parse(setJson(text, "permissions.defaultMode", "acceptEdits"));
  assert.deepEqual(next.permissions, { allow: ["Bash(ls)"], defaultMode: "acceptEdits" });
  assert.deepEqual(next.hooks, {});
  assert.deepEqual(Object.keys(next), ["model", "permissions", "hooks"], "key order kept");
  assert.equal("model" in JSON.parse(setJson(text, "model", "")), false, "\"\" removes it");
});

test("settings.json from nothing, and a broken one isn't overwritten", () => {
  assert.equal(setJson("", "outputStyle", "Learning"), '{\n  "outputStyle": "Learning"\n}\n');
  assert.deepEqual(JSON.parse(setJson("{}", "permissions.defaultMode", "plan")), { permissions: { defaultMode: "plan" } });
  assert.throws(() => setJson('{"model": ', "model", "opus"));
  assert.throws(() => setJson("[1]", "model", "opus"), /JSON object/);
});

test("Codex's config.toml: top-level values read, with quotes, comments and sections around them", () => {
  const text = '# my config\nmodel = "openai.gpt-5.6-sol" # the one that works\nmodel_reasoning_effort = \'high\'\n\n[model_providers.x]\nmodel = "not this one"\n';
  assert.equal(getTomlTop(text, "model"), "openai.gpt-5.6-sol");
  assert.equal(getTomlTop(text, "model_reasoning_effort"), "high");
  assert.equal(getTomlTop(text, "sandbox_mode"), "", "only the top level counts");
});

test("config.toml: a value changed where it is, added before the first section, removed; the rest untouched", () => {
  const text = '# my config\nmodel = "a"\n\n[model_providers.x]\nname = "x"\n';
  assert.equal(setTomlTop(text, "model", "b"), '# my config\nmodel = "b"\n\n[model_providers.x]\nname = "x"\n');
  assert.equal(setTomlTop(text, "sandbox_mode", "read-only"), '# my config\nmodel = "a"\nsandbox_mode = "read-only"\n\n[model_providers.x]\nname = "x"\n');
  assert.equal(setTomlTop(text, "model", ""), '# my config\n\n[model_providers.x]\nname = "x"\n');
  assert.equal(setTomlTop("", "model", "a"), 'model = "a"\n');
  assert.equal(setTomlTop('[s]\nk = 1\n', "model", "a"), 'model = "a"\n[s]\nk = 1\n');
  assert.equal(setTomlTop("", "x", 'say "hi"'), 'x = "say \\"hi\\""\n');
  assert.equal(getTomlTop(setTomlTop("", "x", 'say "hi"'), "x"), 'say "hi"');
});

test("each agent's settings go to its own format, and the common ones are there", () => {
  assert.equal(getSetting("claude", setSetting("claude", "{}", "model", "sonnet"), "model"), "sonnet");
  assert.equal(getSetting("codex", setSetting("codex", "", "approval_policy", "never"), "approval_policy"), "never");
  assert.deepEqual(settingsOf("claude").map((f) => f.key), ["model", "permissions.defaultMode", "outputStyle"]);
  assert.deepEqual(settingsOf("codex").map((f) => f.key), ["model", "model_reasoning_effort", "approval_policy", "sandbox_mode"]);
});
