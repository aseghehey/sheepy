// Errors as a person reads them. herdr-core answers some failures as JSON
// ({"error":{"message":…,"hint":…}}): its message and hint, not the JSON.
// Plain functions, tested in test/errors.test.js.

/**
 * Text with no ids in it (decision 1): a terminal's address (`t3`,
 * `vps/t3`), a process id, a conversation's UUID. An error from Sheepy's
 * side or herdr-core's can name them; the person reads what it's about
 * instead.
 */
export function withoutIds(text) {
  const addr = String.raw`(?:[A-Za-z0-9._-]+\/)?t\d+`;
  const out = String(text ?? "")
    .replace(new RegExp(String.raw`\s*\((?:in|at|on) \`?${addr}\`?\)`, "g"), "")
    .replace(new RegExp(String.raw`\`${addr}\`|(?<![\w/.-])${addr}(?![\w/.-]*[\w/-])`, "g"), "its terminal")
    .replace(/\b(P|p)rocess `?\d+`?/g, (_, p) => `${p === "P" ? "I" : "i"}ts process`)
    .replace(/\bpid `?\d+`?/gi, "its process")
    .replace(/\b(?:conversation|session) [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "the conversation")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "its conversation");
  return out.startsWith("its ") && !String(text ?? "").startsWith("its ") ? `I${out.slice(1)}` : out;
}

/** An error's words, without ids: herdr-core's message (and hint), or the text as it is. */
export function plainError(e) {
  return withoutIds(wordsOf(e));
}

function wordsOf(e) {
  const text = String(e ?? "").trim();
  const at = text.indexOf("{");
  if (at >= 0) {
    try {
      const v = JSON.parse(text.slice(at));
      const err = v?.error ?? v;
      if (err && typeof err === "object" && typeof err.message === "string") {
        const head = text.slice(0, at).trim().replace(/[:\s]+$/, "");
        const message = err.message.replace(/\.$/, "");
        const hint = typeof err.hint === "string" && err.hint.trim() ? ` (${err.hint.trim().replace(/\.$/, "")})` : "";
        return `${head ? `${head}: ` : ""}${message.charAt(0).toUpperCase()}${message.slice(1)}${hint}.`;
      }
    } catch { /* not JSON after all */ }
  }
  return text;
}

/**
 * What holds a conversation open in Sheepy though nothing Sheepy shows
 * does, from a resume's error (src-tauri/src/lib.rs `unseen_error`): a
 * chat's helper on a machine with no terminal of its own, `{ machine, key,
 * since, sure }`; else null. Its way through: end that helper and resume
 * (the `resume` command's `clear`).
 */
export function holderOf(e) {
  const text = String(e ?? "");
  const at = text.indexOf("{");
  if (at < 0) return null;
  try {
    const h = JSON.parse(text.slice(at))?.error?.holder;
    if (!h || typeof h.key !== "string" || !/^[0-9a-f]{8,48}$/i.test(h.key)) return null;
    return { machine: typeof h.machine === "string" && h.machine ? h.machine : null, key: h.key,
      since: Number.isFinite(h.since) ? h.since : null, sure: h.sure !== false,
      busy: h.busy === "working" || h.busy === "waiting" ? h.busy : null };
  } catch { return null; }
}
