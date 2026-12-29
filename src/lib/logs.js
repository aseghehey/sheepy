// Each agent's log reader (agents/<agent>/log.js), and which session a log
// file is.

import { DEFAULT_AGENT, isAgent } from "./agents.js";
import * as claude from "./agents/claude/log.js";
import * as codex from "./agents/codex/log.js";
import * as kiro from "./agents/kiro/log.js";

const READERS = {
  claude: { Log: claude.ClaudeLog, idOfLog: claude.idOfLog },
  codex: { Log: codex.CodexLog, idOfLog: codex.idOfLog },
  kiro: { Log: kiro.KiroLog, idOfLog: kiro.idOfLog },
};

/**
 * A reader for one of `agent`'s logs: feed it the log's lines, and its
 * `entries` are the conversation (lib/parse.js Transcript).
 * @param {string} agent
 * @param {{ sidechain?: boolean }} [options]
 */
export const logReader = (agent, options) => new READERS[isAgent(agent) ? agent : DEFAULT_AGENT].Log(options);

/** The session a log file is, whichever agent wrote it; null when it can't be told. */
export function sessionOfLog(file) {
  for (const { idOfLog } of Object.values(READERS)) {
    const id = idOfLog(String(file ?? ""));
    if (id) return id;
  }
  return null;
}
