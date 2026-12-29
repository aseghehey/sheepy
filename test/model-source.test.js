// lib/modelSource.js: where every agent's models come from, when they're
// asked again, and what's shown when the agent can't be asked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createModelSource, effortsFor, listOf, modelIn, namedModels, withCurrent, KEPT_PREFIX, NO_MODELS, RECHECK_MS } from "../src/lib/modelSource.js";

// What agents.py `offers` gives (test/agents.test.js runs it on the recorded output).
const answer = (slugs, stamp = "aaaaaaaaaaaaaaaa", more = {}) => ({
  models: slugs.map((slug) => ({ slug, name: slug.toUpperCase(), efforts: ["low", "high"], effort: null, resolved: null })),
  default: slugs[0] ?? null, stamp, ...more,
});

// A source with a clock, a store and an agent the test answers for.
function source({ store = new Map(), answers = [] } = {}) {
  let clock = 1_000_000;
  const asked = [];
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const ask = async (machine, agent, stamp) => {
    asked.push({ machine, agent, stamp });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const src = createModelSource({ ask, store: storage, now: () => clock });
  return { ...src, asked, store, answers, later: (ms) => { clock += ms; } };
}

test("listOf: an answer's models, each with its id, name, efforts and what it stands for; junk left out", () => {
  assert.deepEqual(listOf({ models: [
    { slug: "opus", name: "Opus", efforts: ["low", 3, "max"], effort: "low", resolved: "claude-opus-5-6" },
    { slug: "plain" },
    { name: "no id" }, null, "text",
  ] }), [
    { id: "opus", label: "Opus", efforts: ["low", "max"], effort: "low", resolved: "claude-opus-5-6" },
    { id: "plain", label: "plain", efforts: [], effort: null, resolved: null },
  ]);
  assert.deepEqual(listOf(null), []);
  assert.deepEqual(listOf({ models: "no" }), []);
});

test("effortsFor and modelIn: a model by its id or by the model its alias stands for; one not listed takes every effort listed", () => {
  const models = listOf({ models: [
    { slug: "opus", efforts: ["low", "max"], resolved: "claude-opus-5-6" },
    { slug: "router", efforts: [] },
    { slug: "claude-opus-5-6", efforts: ["high"] },
  ] });
  assert.equal(modelIn(models, "claude-opus-5-6")?.id, "claude-opus-5-6", "its own id first");
  assert.equal(modelIn(listOf({ models: [{ slug: "opus", resolved: "claude-opus-5-6" }] }), "claude-opus-5-6")?.id, "opus");
  assert.equal(modelIn(models, null), null);
  assert.deepEqual(effortsFor(models, "opus"), ["low", "max"]);
  assert.deepEqual(effortsFor(models, "router"), [], "a model without an effort setting takes none");
  assert.deepEqual(effortsFor(models, "unknown"), ["low", "max", "high"]);
});

test("modelIn and namedModels: the model a session's id stands for is a named one before the default; menus with their own default leave the list's out", () => {
  const models = listOf({ models: [
    { slug: "default", name: "Default", resolved: "claude-opus-5-6" },
    { slug: "opus", name: "Opus", resolved: "claude-opus-5-6" },
    { slug: "sonnet", name: "Sonnet", resolved: "claude-sonnet-5-6" },
  ] });
  assert.equal(modelIn(models, "claude-opus-5-6")?.id, "opus");
  assert.equal(modelIn(models, "claude-sonnet-5-6")?.id, "sonnet");
  assert.equal(modelIn(models, "default")?.id, "default", "by its own id, it's the default");
  assert.equal(modelIn(models.slice(0, 1), "claude-opus-5-6")?.id, "default", "with nothing else, the default");
  assert.deepEqual(namedModels(models).map((m) => m.id), ["opus", "sonnet"]);
});

test("withCurrent: the session's own model is a choice, named, when the list doesn't have it; its efforts unknown", () => {
  const models = listOf(answer(["opus"]));
  assert.equal(withCurrent(models, "opus"), models);
  assert.equal(withCurrent(models, null), models);
  const more = withCurrent(models, "claude-sonnet-4-6");
  assert.deepEqual(more.at(-1), { id: "claude-sonnet-4-6", label: "Sonnet 4.6", efforts: undefined, effort: null, resolved: null });
  assert.deepEqual(effortsFor(more, "claude-sonnet-4-6"), ["low", "high"]);
});

test("the first time a list is wanted after Sheepy starts, it's asked whole, and kept", async () => {
  const s = source({ answers: [answer(["opus", "sonnet"])] });
  const offer = await s.modelsFor("claude", "vps");
  assert.deepEqual(s.asked, [{ machine: "vps", agent: "claude", stamp: null }]);
  assert.deepEqual(offer.models.map((m) => m.id), ["opus", "sonnet"]);
  assert.equal(offer.standard, "opus");
  assert.equal(offer.error, null);
  assert.deepEqual(JSON.parse(s.store.get(`${KEPT_PREFIX}claude:vps`)).models.map((m) => m.id), ["opus", "sonnet"]);
});

test("a kept list shows at once on the next start, and is asked again whole then, never trusted by its stamp", async () => {
  const store = new Map();
  const first = source({ store, answers: [answer(["opus"], "aaaaaaaaaaaaaaaa")] });
  await first.modelsFor("claude", null);
  // Sheepy starts again: the list is there before any ask...
  const next = source({ store, answers: [answer(["opus", "fable"], "aaaaaaaaaaaaaaaa")] });
  assert.deepEqual(next.lastModels("claude", null).models.map((m) => m.id), ["opus"]);
  // ...and the first ask is whole, though the version is the same (its settings may not be).
  const offer = await next.modelsFor("claude", null);
  assert.deepEqual(next.asked, [{ machine: null, agent: "claude", stamp: null }]);
  assert.deepEqual(offer.models.map((m) => m.id), ["opus", "fable"]);
});

test("within a minute a list is taken as current; after, only the version is asked, and the list again once that changed", async () => {
  const s = source({ answers: [answer(["opus"], "aaaaaaaaaaaaaaaa"), { stamp: "aaaaaaaaaaaaaaaa", same: true }, answer(["opus", "new-model"], "bbbbbbbbbbbbbbbb")] });
  await s.modelsFor("claude", null);
  s.later(RECHECK_MS - 1);
  await s.modelsFor("claude", null);
  assert.equal(s.asked.length, 1, "not asked again within the minute");
  s.later(1);
  const same = await s.modelsFor("claude", null);
  assert.deepEqual(s.asked[1], { machine: null, agent: "claude", stamp: "aaaaaaaaaaaaaaaa" });
  assert.deepEqual(same.models.map((m) => m.id), ["opus"], "the same version: the same list");
  s.later(RECHECK_MS);
  // The version changed (an update): its answer is the whole new list.
  const updated = await s.modelsFor("claude", null);
  assert.deepEqual(s.asked[2], { machine: null, agent: "claude", stamp: "aaaaaaaaaaaaaaaa" });
  assert.deepEqual(updated.models.map((m) => m.id), ["opus", "new-model"]);
  assert.equal(updated.stamp, "bbbbbbbbbbbbbbbb");
  assert.equal(JSON.parse(s.store.get(`${KEPT_PREFIX}claude:`)).stamp, "bbbbbbbbbbbbbbbb");
});

test("asks under way are shared: wanting a list twice at once asks once", async () => {
  const s = source({ answers: [answer(["opus"])] });
  const [a, b] = await Promise.all([s.modelsFor("claude", null), s.modelsFor("claude", null)]);
  assert.equal(a, b);
  assert.equal(s.asked.length, 1);
});

test("fail open: an agent that can't be asked keeps its last list, says why, and is asked whole again a minute on", async () => {
  const store = new Map();
  await source({ store, answers: [answer(["opus", "sonnet"])] }).modelsFor("kiro", "box");
  const s = source({ store, answers: [new Error("kiro-cli isn't installed there"), answer([]), answer(["opus"])] });
  const failed = await s.modelsFor("kiro", "box");
  assert.deepEqual(failed.models.map((m) => m.id), ["opus", "sonnet"]);
  assert.equal(failed.error, "kiro-cli isn't installed there");
  s.later(RECHECK_MS);
  const empty = await s.modelsFor("kiro", "box");
  assert.deepEqual(s.asked[1].stamp, null, "no whole list yet this run: asked whole");
  assert.deepEqual(empty.models.map((m) => m.id), ["opus", "sonnet"], "an empty answer isn't a list");
  assert.equal(empty.error, "It didn't list its models.");
  s.later(RECHECK_MS);
  const back = await s.modelsFor("kiro", "box");
  assert.equal(back.error, null);
  assert.deepEqual(back.models.map((m) => m.id), ["opus"]);
});

test("fail open with nothing ever known: no models, and why", async () => {
  const s = source({ answers: [new Error("no route to host")] });
  assert.deepEqual(s.lastModels("codex", "far"), NO_MODELS);
  const offer = await s.modelsFor("codex", "far");
  assert.deepEqual(offer.models, []);
  assert.equal(offer.error, "no route to host");
});

test("a kept list that doesn't parse, or a store that can't keep one, is no list", async () => {
  const store = new Map([[`${KEPT_PREFIX}claude:`, "{not json"]]);
  const s = source({ store, answers: [answer(["opus"])] });
  assert.deepEqual(s.lastModels("claude", null), NO_MODELS);
  const full = createModelSource({ ask: async () => answer(["opus"]), store: { getItem: () => null, setItem: () => { throw new Error("full"); } } });
  assert.deepEqual((await full.modelsFor("claude", null)).models.map((m) => m.id), ["opus"]);
});

test("each agent and machine has its own list; an agent that lists none is never asked; forget starts over", async () => {
  const s = source({ answers: [answer(["opus"]), answer(["gpt"]), answer(["opus", "fable"])] });
  await s.modelsFor("claude", null);
  await s.modelsFor("codex", null);
  assert.deepEqual(s.lastModels("claude", null).models.map((m) => m.id), ["opus"]);
  assert.deepEqual(s.lastModels("codex", null).models.map((m) => m.id), ["gpt"]);
  assert.deepEqual(await s.modelsFor("no-such-agent", null), NO_MODELS);
  assert.deepEqual(s.lastModels("no-such-agent", null), NO_MODELS);
  s.forget();
  await s.modelsFor("claude", null);
  assert.deepEqual(s.asked.map((a) => [a.agent, a.stamp]), [["claude", null], ["codex", null], ["claude", null]]);
});
