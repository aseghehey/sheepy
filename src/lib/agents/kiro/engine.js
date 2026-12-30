// Which of Kiro's engines keeps a session, and what that means in Sheepy.
// Its v3 engine keeps one in ~/.kiro/sessions/<workspace>/sess_<id>/; its v2
// engine (kiro-cli 2's own, and its default there) as
// ~/.kiro/sessions/cli/<id>.json and <id>.jsonl, its log. The app (Rust:
// agent/kiro.rs) and the chat's helper (agents/kiro/run.py) say the same.

const V2_LOG = /\/\.kiro\/sessions\/cli\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** The v2 session a log file is, by its name; null for any other file. */
export const v2SessionOf = (file) => V2_LOG.exec(String(file ?? ""))?.[1] ?? null;

// What a v2 session can't do that a v3 one can.
const V2_CANT = {
  fork: "Kiro's v2 engine can't fork a session: only a session of its v3 engine (kiro-cli chat --v3) can be forked.",
  rename: "Kiro's v2 engine can't rename a session: it names one itself.",
};

/** Why the session whose log is `file` can't do `action` ("fork", "rename"); null where it can. */
export const whyNot = (file, action) => (v2SessionOf(file) ? V2_CANT[action] ?? null : null);
