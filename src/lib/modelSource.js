// Each agent's models, as the agent itself lists them on a machine
// (src-tauri/src/agents.py `offers`): Claude Code's `initialize` answer,
// `codex debug models`, `kiro-cli chat --list-models`. The one place a list
// of models comes from: /model's picker, the model's badge, New session and
// Agent settings all ask modelsFor (the window's: lib/offers.ts, and
// useOffers in components/ModelMenu.tsx). Plain functions, tested in
// test/model-source.test.js.
//
// When a list is asked again. It changes when the agent does (an update
// brings new models) and when its settings or account do, which Sheepy
// can't watch. So:
//   - the first time a list is wanted after Sheepy starts, it's asked whole;
//   - after that, each time it's wanted (once a minute at most), only its
//     version is (a stamp of `<program> --version`, a fraction of a second),
//     and the whole list again once that changed.
// The last list each agent gave on each machine is kept, so it shows at
// once and stays when the agent can't be asked (failing open); the session's
// own model is always among the choices, and /model takes any id typed.

import { can } from "./agents.js";
import { modelName } from "./models.js";

/**
 * A model as the window offers it: `efforts` undefined where not known (the
 * session's own model, when the list doesn't name it).
 * @typedef {{ id: string, label: string, efforts?: string[], effort: string | null, resolved: string | null }} Model
 */
/**
 * An agent's list on a machine: `standard`, what a session gets without
 * choosing; `stamp`, its version's; `at`, when it was given; `error`, why the
 * latest ask failed (the list then the last one it gave).
 * @typedef {{ models: Model[], standard: string | null, stamp: string | null, at: number, error: string | null }} Offer
 */

/** How long a list is taken as current before its agent's version is checked again. */
export const RECHECK_MS = 60_000;

/** Where the last list of each agent on each machine is kept. */
export const KEPT_PREFIX = "models:";

/** What's known of an agent that lists no models, or of one never asked yet. @type {Offer} */
export const NO_MODELS = Object.freeze({ models: [], standard: null, stamp: null, at: 0, error: null });

/**
 * An agents.py `offers` answer's models, as the window lists them: each
 * one's id, name, efforts ([] for a model without an effort setting) and the
 * model it stands for now (Claude Code's aliases), where said.
 * @param {any} answer
 * @returns {Model[]}
 */
export function listOf(answer) {
  const models = Array.isArray(answer?.models) ? answer.models : [];
  return models.filter((m) => typeof m?.slug === "string" && m.slug).map((m) => ({
    id: m.slug,
    label: typeof m.name === "string" && m.name ? m.name : m.slug,
    efforts: Array.isArray(m.efforts) ? m.efforts.filter((e) => typeof e === "string") : [],
    effort: typeof m.effort === "string" ? m.effort : null,
    resolved: typeof m.resolved === "string" ? m.resolved : null,
  }));
}

/** What an agent's list calls the model a session gets without choosing (Claude Code lists it first). */
export const DEFAULT_MODEL = "default";

/**
 * The models for a menu that has its own "default" choice (a settings file's
 * model, New session's): without the list's entry for it, which would show
 * twice and, picked, write "default" where the menu's own leaves it unset.
 * @param {Model[]} models
 * @returns {Model[]}
 */
export const namedModels = (models) => models.filter((m) => m.id !== DEFAULT_MODEL);

/**
 * The model of `models` that `id` names: by its own id, or the one an alias
 * stands for (a named one before the default, which stands for one too).
 * @param {Model[]} models
 * @param {string | null | undefined} id
 * @returns {Model | null}
 */
export const modelIn = (models, id) => (id ? models.find((m) => m.id === id) ?? namedModels(models).find((m) => m.resolved === id)
  ?? models.find((m) => m.resolved === id) ?? null : null);

/**
 * The efforts model `id` takes: its own, where the list says (its efforts
 * unknown, as for a model it doesn't list: every effort any model takes).
 */
export function effortsFor(models, id) {
  const own = modelIn(models, id)?.efforts;
  return own ?? [...new Set(models.flatMap((m) => m.efforts ?? []))];
}

/**
 * The choices with the session's own model among them, at the end when the list doesn't name it.
 * @param {Model[]} models
 * @param {string | null | undefined} current
 * @returns {Model[]}
 */
export function withCurrent(models, current) {
  if (!current || modelIn(models, current)) return models;
  return [...models, { id: current, label: modelName(current) ?? current, efforts: undefined, effort: null, resolved: null }];
}

/**
 * The source of every agent's models on every machine.
 * `ask(machine, agent, stamp)`: agents.py `offers` (core.agentModels);
 * `store`: where the last lists are kept (localStorage); `now`: the time.
 * @param {{ ask: (machine: string | null, agent: any, stamp: string | null) => Promise<any>, store: { getItem(k: string): string | null, setItem(k: string, v: string): void }, now?: () => number }} deps
 */
export function createModelSource({ ask, store, now = Date.now }) {
  // While Sheepy runs, by agent and machine: the list, when it was last
  // checked, whether a whole one came this run, and the ask under way.
  const runs = new Map();
  const keyOf = (agent, machine) => `${agent}:${machine ?? ""}`;
  const kept = (key) => {
    try {
      const offer = JSON.parse(store.getItem(KEPT_PREFIX + key) ?? "null");
      return Array.isArray(offer?.models) ? { ...NO_MODELS, ...offer, error: null } : null;
    } catch { return null; }
  };
  const keep = (key, offer) => {
    try { store.setItem(KEPT_PREFIX + key, JSON.stringify({ models: offer.models, standard: offer.standard, stamp: offer.stamp, at: offer.at })); } catch { /* full or gone: it's asked again next start */ }
  };

  /**
   * The latest list known of `agent` on `machine`, at once: this run's, or the one kept.
   * @param {string} agent
   * @param {string | null} machine
   * @returns {Offer}
   */
  function lastModels(agent, machine) {
    if (!can(agent, "asksForModels")) return NO_MODELS;
    const key = keyOf(agent, machine);
    return runs.get(key)?.offer ?? kept(key) ?? NO_MODELS;
  }

  const settle = (key, last, answer) => {
    const at = now();
    const models = listOf(answer);
    let offer;
    if (answer?.same && last?.models.length) offer = { ...last, error: null };
    else if (models.length) {
      offer = { models, standard: typeof answer?.default === "string" ? answer.default : null, stamp: typeof answer?.stamp === "string" ? answer.stamp : null, at, error: null };
      keep(key, offer);
    } else offer = { ...(last ?? NO_MODELS), error: "It didn't list its models." };
    runs.set(key, { offer, checked: at, whole: offer.error === null || Boolean(runs.get(key)?.whole), pending: null });
    return offer;
  };
  const failed = (key, last, e) => {
    const offer = { ...(last ?? NO_MODELS), error: String(e?.message ?? e) };
    runs.set(key, { offer, checked: now(), whole: Boolean(runs.get(key)?.whole), pending: null });
    return offer;
  };

  /**
   * `agent`'s models on `machine` (null: this computer), as current as the
   * refresh rule above keeps them: { models, standard (what a session gets
   * without choosing), stamp, at, error (why the latest ask failed, its last
   * list kept) }. It never fails.
   * @param {string} agent
   * @param {string | null} machine
   * @returns {Promise<Offer>}
   */
  function modelsFor(agent, machine) {
    if (!can(agent, "asksForModels")) return Promise.resolve(NO_MODELS);
    const key = keyOf(agent, machine);
    const run = runs.get(key);
    if (run?.pending) return run.pending;
    if (run && now() - run.checked < RECHECK_MS) return Promise.resolve(run.offer);
    const last = run?.offer ?? kept(key);
    // Its version only, once this run has had a whole list.
    const stamp = run?.whole && last?.models.length ? last.stamp : null;
    const pending = Promise.resolve().then(() => ask(machine, agent, stamp))
      .then((answer) => settle(key, last, answer), (e) => failed(key, last, e));
    runs.set(key, { offer: last ?? NO_MODELS, checked: run?.checked ?? 0, whole: Boolean(run?.whole), pending });
    return pending;
  }

  /** Forgets this run's lists (the tests', each starting as Sheepy does). */
  const forget = () => runs.clear();

  return { modelsFor, lastModels, forget };
}
