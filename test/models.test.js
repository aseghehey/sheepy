import { test } from "node:test";
import assert from "node:assert/strict";
import { modelName, modelAlias, shownModel, modelLabel, validModel } from "../src/lib/models.js";

test("model ids as people say them", () => {
  assert.equal(modelName("global.anthropic.claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelName("claude-opus-5-5"), "Opus 5.5");
  // Kiro's ids put a dot in the version.
  assert.equal(modelName("claude-opus-5.5"), "Opus 5.5");
  assert.equal(modelName("claude-sonnet-4.6"), "Sonnet 4.6");
  assert.equal(modelName("fast-model"), "fast-model", "one it doesn't know, as it is");
  assert.equal(modelName("claude-sonnet-4-6[1m]"), "Sonnet 4.6 (1M)");
  assert.equal(modelName("global.anthropic.claude-opus-5-5[1m]"), "Opus 5.5 (1M)");
  assert.equal(modelName("claude-haiku-4-5-20251001"), "Haiku 4.5");
  assert.equal(modelName("us.anthropic.claude-3-5-haiku-20241022-v1:0"), "Haiku 3.5");
  assert.equal(modelName("claude-fable-5"), "Fable 5");
  assert.equal(modelName("opus"), "Opus");
  assert.equal(modelName("some-router"), "some-router");
  assert.equal(modelName(""), null);
  assert.equal(modelName(null), null);
});

test("a change made here shows until a later reply says what's in effect", () => {
  const log = { model: "global.anthropic.claude-opus-5-5", effort: "high", at: "2026-11-25T14:00:00Z" };
  assert.deepEqual(shownModel(log, null), { model: "Opus 5.5", effort: "high", pending: false, id: "global.anthropic.claude-opus-5-5" });
  const change = { model: "sonnet", at: Date.parse("2026-11-25T14:05:00Z") };
  assert.deepEqual(shownModel(log, change), { model: "Sonnet", effort: "high", pending: true, id: "sonnet" });
  const later = { model: "global.anthropic.claude-sonnet-5-5", effort: "medium", at: "2026-11-25T14:06:00Z" };
  assert.deepEqual(shownModel(later, change), { model: "Sonnet 5.5", effort: "medium", pending: false, id: "global.anthropic.claude-sonnet-5-5" });
  assert.deepEqual(shownModel(null, { model: "default", at: 1 }), { model: "Default", effort: null, pending: true, id: null });
  assert.deepEqual(shownModel(null, null), { model: null, effort: null, pending: false, id: null });
});

test("labels and safe values", () => {
  assert.equal(modelLabel({ model: "Opus 5.5", effort: "xhigh" }), "Opus 5.5 · xhigh");
  assert.equal(modelLabel({ model: null, effort: null }), null);
  assert.ok(validModel("opus[1m]"));
  assert.ok(validModel("global.anthropic.claude-opus-5-5"));
  assert.ok(!validModel("opus; rm -rf"));
  assert.ok(!validModel(""));
});

test("Codex's model ids as people say them", () => {
  assert.equal(modelName("openai.gpt-5.6-sol"), "GPT-5.6 Sol");
  assert.equal(modelName("gpt-6-luna"), "GPT-6 Luna");
  assert.equal(modelName("gpt-5"), "GPT-5");
  assert.equal(modelName("openai.gpt-5.1-codex-max"), "GPT-5.1 Codex Max");
});

test("the Claude Code alias a model is under", () => {
  assert.equal(modelAlias("claude-opus-5-5[1m]"), "opus[1m]");
  assert.equal(modelAlias("claude-opus-5-5"), "opus");
  assert.equal(modelAlias("global.anthropic.claude-sonnet-4-6"), "sonnet");
  assert.equal(modelAlias("claude-sonnet-4-6[1m]"), "sonnet[1m]");
  assert.equal(modelAlias("claude-3-5-haiku-20241022"), "haiku");
  assert.equal(modelAlias("claude-fable-5"), "fable");
  assert.equal(modelAlias("claude-opus-5.5"), "opus", "Kiro's, with a dot");
  assert.equal(modelAlias("Opus 5.5 (1M)"), "opus[1m]", "as it's shown");
  assert.equal(modelAlias("opus"), "opus");
  assert.equal(modelAlias("opus[1m]"), "opus[1m]");
  assert.equal(modelAlias("fast-model"), null, "no family with an alias");
  assert.equal(modelAlias("gpt-6"), null);
  assert.equal(modelAlias(""), null);
  assert.equal(modelAlias(null), null);
});
