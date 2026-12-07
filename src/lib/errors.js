// Errors as a person reads them. herdr-core answers some failures as JSON
// ({"error":{"message":…,"hint":…}}): its message and hint, not the JSON.
// Plain functions, tested in test/errors.test.js.

/** An error's words: herdr-core's message (and hint), or the text as it is. */
export function plainError(e) {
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
