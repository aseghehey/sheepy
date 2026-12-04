// Reads a question an agent asks on its terminal screen (a trust or
// permission prompt): the question's text and its choices, if it has any.

const MARKER = /^(\s*)([❯›>])\s+/;
const NUMBER = /^\s*\d+[.)]\s+/;
// A menu's hint line: Claude Code's "Enter to confirm · Esc to cancel",
// Codex's "enter select · esc back", "Press enter to confirm or esc to cancel".
const HINT = /(Enter (to )?(confirm|select|save|submit)|Esc (to )?(cancel|exit|back|close)|↑\/↓|to navigate)/i;
const RULE = /^\s*[─━—\-▔▁═]{8,}\s*$/;
// Drawing inside a prompt: the dashed rules around a command, a search
// field's box edges ("╭────╮"). Not where the question starts (RULE), left
// out of its text.
const DASHED = /^\s*[╭╮╰╯┌┐└┘╌╍┄┅┈┉─━—\-▔▁═]{8,}\s*$/;

// A menu waiting at the bottom of the screen: its hint line ("Enter to confirm ·
// Esc to cancel") is among the last lines. "form" when ←/→ change its values,
// which a pick-one list can't show.
export function menuAtBottom(screen) {
  let lines = (screen ?? "").split("\n").filter((l) => l.trim());
  // Claude keeps its input box (a rule, ❯, a rule, its footer) under the menu.
  const rules = lines.flatMap((l, i) => (RULE.test(l) ? [i] : []));
  const box = rules.at(-2);
  if (box !== undefined && lines.length - box <= 6 && /^\s*❯/.test(lines[box + 1] ?? "")) lines = lines.slice(0, box);
  const hint = lines.slice(-2).find((l) => HINT.test(l));
  return hint ? (/←|→|to change/.test(hint) ? "form" : "menu") : null;
}

// The progress row of a question in several parts ("← ☐ Log level ☐ Cache
// ✔ Submit →"): each part and whether it's answered (✔/☒).
const STEPS = /^\s*←?\s*((?:[☐☑☒✔✓□■]\s*[^☐☑☒✔✓□■←→]+?\s*)+)→?\s*$/u;
function stepsOf(line) {
  const m = STEPS.exec(line ?? "");
  if (!m) return null;
  const out = [...m[1].matchAll(/([☐☑☒✔✓□■])\s*([^☐☑☒✔✓□■]+)/gu)].map((x) => ({ label: x[2].trim(), done: /[☑☒✔✓■]/u.test(x[1]) }));
  return out.length >= 2 ? out : null;
}

// { question, options: [label], details: [text], selected, steps, lines } or
// null when the screen has no menu. `details`: each option's description, the
// lines under its label. `steps`: the parts of a question in several.
// `lines`: the question's screen lines as they are, without their frame.
export function parsePrompt(screen) {
  // A ✔ marks the current choice; read it as an indent, so its line lines up.
  const current = new Set();
  const lines = (screen ?? "").split("\n").map((l, i) => {
    const m = /^(\s*(?:[❯›>]\s+)?)[✔✓]\s/.exec(l);
    if (!m) return l;
    current.add(i);
    return m[1] + "  " + l.slice(m[0].length);
  });
  const at = lines.findLastIndex((l) => MARKER.test(l) && !HINT.test(l));
  if (at < 0) return null;
  // Unselected options sit where the marker's text starts; deeper lines continue one.
  const indent = MARKER.exec(lines[at])[0].length;
  const depth = (l) => l.length - l.trimStart().length;
  // A long list's scroll marks ("↑ 2 more", "↓") aren't choices.
  const SCROLL = /^\s*[↑↓](\s+\d+\s+more)?\s*$/;
  const isOption = (l) => MARKER.test(l) || (l.trim() && depth(l) === indent && !HINT.test(l) && !RULE.test(l) && !SCROLL.test(l));
  const continues = (l) => l.trim() && depth(l) > indent && !HINT.test(l) && !RULE.test(l) && !SCROLL.test(l);

  let first = at;
  while (first > 0 && (isOption(lines[first - 1]) || continues(lines[first - 1]))) first--;
  while (first < at && !isOption(lines[first])) first++;
  let last = at;
  while (last + 1 < lines.length && (isOption(lines[last + 1]) || continues(lines[last + 1]))) last++;
  const options = [];
  const details = [];
  let selected = 0;
  const take = (i) => {
    const l = lines[i];
    const text = clean(l.replace(MARKER, "").replace(NUMBER, ""));
    if (!isOption(l)) { details[details.length - 1] = `${details[details.length - 1]} ${text}`.trim(); return; }
    if (i === at) selected = options.length;
    options.push(current.has(i) ? `${text} ✓` : text);
    details.push("");
  };
  for (let i = first; i <= last; i++) take(i);
  // Numbered options can go on past a rule line ("4. Chat about this").
  for (let i = last + 1; i < lines.length; i++) {
    if (RULE.test(lines[i]) || !lines[i].trim() || SCROLL.test(lines[i])) continue;
    const n = /^\s*(?:[❯›>]\s+)?(\d+)[.)]\s+/.exec(lines[i]);
    if (!n || Number(n[1]) !== options.length + 1) break;
    if (MARKER.test(lines[i])) selected = options.length;
    options.push(clean(lines[i].replace(MARKER, "").replace(NUMBER, "")));
    details.push("");
  }
  if (options.length < 2) return null;

  // The question: what's above the options, back to the last rule line,
  // without a progress row (kept as `steps`).
  let top = first;
  while (top > 0 && !RULE.test(lines[top - 1])) top--;
  // Without a rule above it (Codex draws none), the question starts after the
  // last item of the conversation on the screen (• or ⏺), not at its top.
  if (top === 0 || !RULE.test(lines[top - 1])) {
    const item = lines.slice(0, first).findLastIndex((l) => /^\s*[•⏺]\s/.test(l));
    if (item >= 0) {
      // The item goes on to the next blank line ("+ Show details").
      top = item + 1;
      while (top < first && lines[top].trim()) top++;
    } else {
      // Nothing marks where it starts: Codex draws its menus and prompts
      // below a run of blank lines (its parts are one blank line apart), so
      // it starts after the last run of three or more.
      let blanks = 0;
      for (let i = first - 1; i >= 0; i--) {
        if (lines[i].trim()) { if (blanks >= 3) { top = i + 1 + blanks; break; } blanks = 0; }
        else blanks += 1;
      }
    }
  }
  let steps = null;
  // A dashed rule becomes a paragraph break: the command it frames stays apart.
  const above = lines.slice(top, first).map((l) => (DASHED.test(l) ? "" : l)).filter((l) => {
    if (/^\s*[↑↓](\s+\d+\s+more)?\s*$/.test(l)) return false;
    const st = stepsOf(l);
    if (st) { steps = st; return false; }
    return true;
  });
  const question = reflow(above);
  return { question, options, details, selected, steps, lines: above.map(clean).filter(Boolean) };
}

// Terminal-wrapped text as paragraphs, without the frame the terminal draws
// around it (box edges) or its checkbox and tab glyphs.
export function reflow(lines) {
  return lines.map((l) => clean(l)).join("\n").replace(/\n{2,}/g, "\u0000").replace(/\n/g, " ")
    .split("\u0000").map((p) => p.trim()).filter(Boolean).join("\n\n");
}

export function clean(l) {
  return l.replace(/^[\s│┃|]+|[\s│┃|]+$/g, "").replace(/^[□☐☑☒■◻◼]\s*/u, "").replace(/\s+[│┃]\s+/g, " ").trim();
}

// The keys that move the selection from `from` to `to` and confirm it.
export function choose(from, to) {
  const keys = Array(Math.abs(to - from)).fill(to > from ? "down" : "up");
  return [...keys, "enter"];
}

// The option of a question menu that takes the person's own words ("Type
// something.", "Other"), or -1. Once something is typed in it, it shows that
// instead: then it's the one just above "Chat about this". Never "Chat about
// this" itself, which sets the question aside.
export function freeTextOption(options) {
  const o = options ?? [];
  const i = o.findIndex((x) => isTypeOption(x));
  if (i >= 0) return i;
  const chat = o.findIndex((x) => /^chat about this\b/i.test(String(x).trim()));
  return chat >= 2 ? chat - 1 : -1;
}

// What's already typed in the free-text option `i` ("" when it's empty).
export function typedIn(q, i) {
  const o = String(q?.options?.[i] ?? "").replace(/ ✓$/, "");
  return i < 0 || isTypeOption(o) ? "" : o;
}

// The keys that put the selection on the free-text option `i` and empty it,
// without Enter (that would submit it): then the answer is pasted and sent.
export function toFreeText(q, i) {
  const moves = choose(q.selected, i).slice(0, -1);
  const typed = typedIn(q, i);
  return typed ? [...moves, "end", ...Array(typed.length + 20).fill("backspace")] : moves;
}

// An option whose answer is the person's own words: "Type something.", "Other".
export function isTypeOption(label) {
  return /^(type something|other|something else)\b/i.test(String(label ?? "").replace(/^\d+[.)]\s*/, "").trim());
}

// The hint line of the menu at the bottom of the screen, or null.
export function menuHint(screen) {
  const lines = (screen ?? "").split("\n").filter((l) => l.trim());
  return lines.slice(-4).reverse().find((l) => HINT.test(l))?.trim() ?? null;
}

const KEY_NAMES = { enter: "enter", return: "enter", esc: "esc", escape: "esc", tab: "tab", space: "space", "shift+tab": "shift+tab" };
const ARROWS = { "←/→": [["left", "←"], ["right", "→"]], "↑/↓": [["up", "↑"], ["down", "↓"]], "←": [["left", "←"]], "→": [["right", "→"]], "↑": [["up", "↑"]], "↓": [["down", "↓"]] };

/**
 * The keys a menu's hint line offers, as buttons: [{ keys, label }] in its
 * order. "←/→ to adjust" gives ← and →, "s to use this session only" gives
 * s, "Enter to save" gives Enter (labelled Save), Codex's "esc back" gives
 * Esc. Moving up and down is left out: the choices are clicked.
 */
export function hintKeys(hint) {
  const out = [];
  const parts = String(hint ?? "").replace(/^press\s+/i, "").split(/\s+·\s+|\s+or\s+|,\s+/);
  for (const raw of parts) {
    const m = /^\s*(?:press\s+)?(\S+?)\s+(?:to\s+)?(.+?)\s*$/i.exec(raw);
    if (!m) continue;
    const [, token, what] = m;
    const action = what.replace(/^to\s+/i, "");
    const label = action.charAt(0).toUpperCase() + action.slice(1);
    const arrows = ARROWS[token];
    if (arrows) {
      if (token.includes("↑") || token.includes("↓")) continue;
      for (const [k, glyph] of arrows) out.push({ keys: [k], label: glyph, title: label });
      continue;
    }
    const named = KEY_NAMES[token.toLowerCase()];
    if (named) { out.push({ keys: [named], label, title: token }); continue; }
    if (/^[a-z0-9]$/i.test(token)) out.push({ keys: [token.toLowerCase()], label, title: `${token} key` });
  }
  const seen = new Set();
  return out.filter((b) => { const k = b.keys.join(" "); if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * A menu at the bottom of the screen without choices to pick (a slider, a
 * panel): its lines as drawn, from its top (the last rule line above it) to
 * its hint, their common indent taken off. null without a menu there.
 */
export function menuPanel(screen) {
  const lines = (screen ?? "").split("\n");
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const hintAt = lines.findLastIndex((l) => HINT.test(l));
  if (hintAt < 0 || lines.length - hintAt > 4) return null;
  let top = hintAt;
  while (top > 0 && !RULE.test(lines[top - 1]) && !/^\s*▔{8,}\s*$/.test(lines[top - 1])) top--;
  const body = lines.slice(top, hintAt);
  while (body.length && !body[0].trim()) body.shift();
  while (body.length && !body[body.length - 1].trim()) body.pop();
  if (!body.length) return null;
  // Each paragraph loses its own indent: a slider drawn far right of its
  // title keeps its shape, without the gap.
  const out = [];
  let para = [];
  const flush = () => {
    if (!para.length) return;
    const indent = Math.min(...para.map((l) => l.length - l.trimStart().length));
    out.push(para.map((l) => l.slice(indent).replace(/\s+$/, "")).join("\n"));
    para = [];
  };
  for (const l of body) { if (l.trim()) para.push(l); else flush(); }
  flush();
  return out.join("\n\n");
}

/**
 * A settings list (Claude Code's /config): choices drawn as a name and its
 * value in columns ("Auto-compact      on", "Theme   Dark mode ›"). Its rows,
 * [{ name, value, more, note }] (`more`: the value opens a list of its own;
 * `note`: a line without a value, which can't be picked), or null when the
 * choices aren't that: fewer than six, or mostly without a value.
 */
export function settingsRows(options) {
  const rows = (options ?? []).map((o) => {
    const [name, ...rest] = clean(String(o)).replace(/ ✓$/, "").split(/\s{2,}/);
    const value = rest.join(" ").trim();
    return { name: name.trim(), value: value.replace(/\s*›$/, ""), more: /›$/.test(value), note: !value };
  });
  if (rows.length < 6 || rows.filter((r) => !r.note).length < rows.length * 0.6) return null;
  return rows;
}

/**
 * The keys from the highlighted row to row `to` of a settings list, then
 * Enter: notes are skipped, as the agent skips them.
 */
export function settingsKeys(rows, from, to) {
  const pickable = rows.map((r, i) => (r.note ? -1 : i)).filter((i) => i >= 0);
  const a = Math.max(0, pickable.indexOf(from));
  const b = pickable.indexOf(to);
  if (b < 0) return null;
  return choose(a, b);
}
