// What's typed and not sent in a Claude Code session's terminal, shown in a
// note over the chat's message box on going back to the chat (docs/usage.md,
// "Chat and Terminal"). Only shown, never put in the message box: herdr-core
// holds a send from the chat behind a draft typed in the terminal and then
// adds the chat's message to it, so a copy in the message box would be sent
// twice. Sheepy never types into the terminal or the message box, so every
// send goes as it would without this.
//
// When Sheepy can't tell for sure, it shows no note: that's how it was
// without this, and a wrong note is worse than none.
// - Read only on leaving a visit to the terminal where keys that put in or
//   took away text were pressed, while the session runs Claude Code and it
//   isn't asking a question; a read has a time limit, and one that comes
//   back late, or after going back to the terminal, does nothing.
// - Noted only what can be told apart from a greyed suggestion (draft.js
//   doesn't see the screen's colours): text the box didn't have when the
//   terminal opened, after a key that puts text in; or, after deleting,
//   what's left of that text or of the draft noted before.
// - The note goes once the terminal's input is read empty, the person has a
//   newer message in the log (a send from either place takes the terminal's
//   input), a send from the chat lands, Claude Code quits or starts again,
//   or the person closes it.
import { useEffect, useRef, useState } from "react";
import { core } from "../lib/core";
import { can } from "../lib/agents.js";
import { agentOf, statusOf } from "../lib/sessions.js";
import { terminalDraft, keyEffect, typedText, leftOf, inTime, draftPreview, isPlaceholder } from "../lib/draft.js";

/** How long a read of the terminal's screen may take, over ssh too. */
export const READ_MS = 5000;
/** A long paste Claude Code shows folded: its text isn't on the screen. */
const FOLDED = /\[Pasted text #\d+/;
const unsentNote = (draft: string) =>
  `Unsent in the terminal: “${draftPreview(draft)}”. Send or clear it there first: a message sent from here is added to it.`;

/**
 * The terminal's draft, as last read; `after`: where the newest of the
 * person's messages in the log started when the read began (-1: none, or
 * the log not loaded yet); `pid`: Claude Code's process then. Another log
 * comes only with another process.
 */
type Unsent = { text: string; after: number; pid: number | null };
/** Each session's note, by address: kept while Sheepy runs, as the chat view is made anew for each session it shows. */
const notes = new Map<string, Unsent>();
/** No session has a note (for tests). */
export const forgetNotes = () => notes.clear();

/** The terminal view since it opened: what was there, what was typed. */
type Visit = { n: number; typed: boolean; lastDeleted: boolean; added: string; base: string | null };
const newVisit = (n: number): Visit => ({ n, typed: false, lastDeleted: false, added: "", base: null });

type Said = { kind: string; from?: number | null };
/** The newest of the person's messages in the log. */
function lastSaid(entries: Said[]) {
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i].kind === "user") return entries[i];
  return null;
}
const pidOf = (t: any): number | null => t?.foreground?.pid ?? null;

export function useDraftMirror({ address, terminal, entries, own }: {
  address: string;
  /** The session's terminal, as last listed (null: not in the listing). */
  terminal: unknown;
  /** The session's log, as loaded so far. */
  entries: Said[];
  /** Whether this view is the session's own conversation: not a sub-agent's, whose log isn't the session's. */
  own: boolean;
}) {
  const now = useRef({ terminal, entries });
  now.current = { terminal, entries };
  const visit = useRef<Visit>(newVisit(0));
  const [unsent, setShown] = useState<Unsent | null>(() => (own ? notes.get(address) ?? null : null));
  const setUnsent = (u: Unsent | null) => {
    if (u) notes.set(address, u);
    else notes.delete(address);
    setShown(u);
  };

  const reads = () => {
    const t = now.current.terminal;
    return can(agentOf(t), "draftOnScreen") && statusOf(t) !== "blocked";
  };
  const read = async (): Promise<string | null> => terminalDraft(await inTime(core.screen(address, 0), READ_MS));

  // A newer message from the person: sent, from the terminal or from the
  // chat (added to it).
  useEffect(() => {
    const said = lastSaid(entries);
    if (unsent && said && (said.from ?? -1) > unsent.after) setUnsent(null);
  }, [entries, unsent]);

  // Listed with something else in front, or Claude Code started again: its draft went with it.
  useEffect(() => {
    if (unsent && terminal && (!can(agentOf(terminal), "draftOnScreen") || pidOf(terminal) !== unsent.pid)) setUnsent(null);
  }, [terminal, unsent]);

  const onTerminalView = () => { visit.current = newVisit(visit.current.n + 1); };

  // The terminal opened and drew: what its input holds then, so that what
  // the visit changed is known.
  const onTerminalStarted = async () => {
    const v = visit.current;
    if (!reads()) return;
    try { v.base = await read(); } catch { /* not known: nothing noted after only deleting */ }
  };

  const onTyped = (data: string) => {
    const v = visit.current;
    const effect = keyEffect(data);
    if (!effect) return;
    v.typed = true;
    v.lastDeleted = effect === "edits";
    if (effect === "adds") v.added += typedText(data);
  };

  // Back to the chat, after typing in the terminal: what its input holds now.
  const onChatView = async () => {
    const { typed, lastDeleted, added, base } = visit.current;
    const n = ++visit.current.n;
    if (!typed || !reads()) return;
    const { entries: seen, terminal: t } = now.current;
    const before = { after: lastSaid(seen)?.from ?? -1, pid: pidOf(t) };
    try {
      const there = await read();
      // Back in the terminal, or a question asked, meanwhile: nothing.
      if (visit.current.n !== n || !reads()) return;
      // No box, a folded paste, or empty (as a note would show it): no note.
      if (there === null || FOLDED.test(there) || !draftPreview(there) || isPlaceholder(there)) return setUnsent(null);
      // The box as it was when the terminal opened: nothing to tell it from a suggestion by.
      if (there === base) return;
      if (lastDeleted) {
        // Not known what was there: the note stays as it was.
        if (base === null) return;
        // What's left of the draft noted before, or of what was typed, else a suggestion.
        const mine = unsent?.text === base ? base : "";
        if (!leftOf(there, mine + added)) return setUnsent(null);
      }
      setUnsent({ text: there, ...before });
    } catch { /* not known: the note stays as it was */ }
  };

  return {
    note: unsent && unsentNote(unsent.text),
    dismiss: () => setUnsent(null),
    onSent: () => setUnsent(null),
    onTerminalView, onChatView, onTerminalStarted, onTyped,
  };
}
