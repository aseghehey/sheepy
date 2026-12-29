// The window's one source of every agent's models (lib/modelSource.js): asked
// of the agent through agents.py `offers`, the last lists kept in
// localStorage. Components take them with useOffers (components/ModelMenu.tsx).
import { core } from "./core";
import { createModelSource } from "./modelSource.js";

export const { modelsFor, lastModels, forget: forgetModels } = createModelSource({ ask: core.agentModels, store: localStorage });
