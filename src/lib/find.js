// Finding inside a conversation: which words a search matched, and marking them
// in a message's markdown (bold), never inside code.

// The words a hit's highlights cover, lowercased, from every hit given.
export function matchedWords(hits) {
  const words = new Set();
  for (const h of hits ?? []) {
    for (const [s, e] of h.highlights ?? []) {
      const w = (h.snippet ?? "").slice(s, e).trim().toLowerCase();
      if (w.length >= 2) words.add(w);
    }
  }
  return [...words];
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// `text` with each of `words` in bold where it starts a word, outside fenced
// and inline code (bold there would show the asterisks).
export function markWords(text, words) {
  if (!text || !words?.length) return text;
  const re = new RegExp(`(?<![\\p{L}\\p{N}_*])(${words.map(escapeRe).join("|")})[\\p{L}\\p{N}]*`, "giu");
  return text
    .split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/)
    .map((part, i) => (i % 2 === 1 ? part : part.split(/(`[^`\n]*`)/).map((p, j) => (j % 2 === 1 ? p : p.replace(re, "**$&**"))).join("")))
    .join("");
}

/**
 * Where `words` occur in `text`, case-insensitively: sorted, non-overlapping
 * [start, end) pairs, every occurrence (inside words too: "test" in
 * "tests"), for highlighting just what was searched for.
 */
export function matchRanges(text, words) {
  const t = String(text ?? "").toLowerCase();
  const ws = [...new Set((words ?? []).map((w) => String(w).toLowerCase()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!t || !ws.length) return [];
  const found = [];
  for (const w of ws) {
    for (let at = t.indexOf(w); at >= 0; at = t.indexOf(w, at + w.length)) found.push([at, at + w.length]);
  }
  found.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const out = [];
  for (const r of found) {
    const last = out.at(-1);
    if (last && r[0] < last[1]) { last[1] = Math.max(last[1], r[1]); continue; }
    out.push([...r]);
  }
  return out;
}
