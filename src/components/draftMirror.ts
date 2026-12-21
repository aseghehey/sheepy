// What's typed and not sent in a Claude Code session's terminal, shown in a
// note over the chat's message box on going back to the chat (docs/usage.md,
// "Chat and Terminal"). Only shown, never put in the message box: herdr-core
// holds a send from the chat behind a draft typed in the terminal and then
// adds the chat's message to it, so a copy in the message box would be sent
// twice. Sheepy never types into the terminal or the message box, so every
// send goes as it would without this.
//
// - Read only while the session runs Claude Code and it isn't asking a
//   question; a read has a time limit, and one that comes back late, or
//   after going back to the terminal, does nothing.
// - The note shows what the last read found. It goes once a read finds the
//   terminal's input empty, the conversation's log shows the draft sent
//   (from the terminal, or from the chat, added to it), or Claude Code quits.
import { useEffect, useRef, useState } from "react";
import { core } from "../lib/core";
import { agentOf, statusOf } from "../lib/sessions.js";
import { terminalDraft, keyEffect, typedText, leftOf, contains, inTime, draftPreview } from "../lib/draft.js";

/** How long a read of the terminal's screen may take, over ssh too. */
export const READ_MS = 5000;
/** A long paste Claude Code shows folded: its text isn't on the screen. */
const FOLDED = /\[Pasted text #\d+/;
const unsentNote = (draft: string) =>
  `Unsent in the terminal: “${draftPreview(draft)}”. Send or clear it there first: a message sent from here is added to it.`;

/**
 * The terminal's draft, as last read; `log` and `after`: the log loaded
 * then (null: none yet), and where the newest of the person's messages in
 * it started. Only a newer message in that same log can show it was sent.
 */
type Unsent = { text: string; log: string | null; after: number };
/** The terminal view since it opened: what was there, what was typed. */
type Visit = { n: number; typed: boolean; lastDeleted: boolean; added: string; base: string | null };
const newVisit = (n: number): Visit => ({ n, typed: false, lastDeleted: false, added: "", base: null });

type Said = { kind: string; text?: string; from?: number | null };
/** The newest of the person's messages in the log. */
function lastSaid(entries: Said[]) {
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i].kind === "user") return entries[i];
  return null;
}

export function useDraftMirror({ address, terminal, entries, log }: {
  address: string;
  /** The session's terminal: read only while it runs Claude Code. */
  terminal: unknown;
  entries: Said[];
  /** The session's log, once loaded; else null. */
  log: string | null;
}) {
  const now = useRef({ terminal, entries, log });
  now.current = { terminal, entries, log };
  const visit = useRef<Visit>(newVisit(0));
  const [unsent, setUnsent] = useState<Unsent | null>(null);

  const reads = () => {
    const t = now.current.terminal;
    return agentOf(t) === "claude" && statusOf(t) !== "blocked";
  };
  const read = async (): Promise<string | null> => terminalDraft(await inTime(core.screen(address, 0), READ_MS));

  // Sent, from the terminal as it was or with more added, or from the chat
  // (added to it): the note goes once the log shows it.
  useEffect(() => {
    const said = lastSaid(entries);
    if (unsent && unsent.log === log && said && (said.from ?? -1) > unsent.after && contains(said.text, unsent.text)) setUnsent(null);
  }, [entries]);

  // Claude Code quit (something else, or nothing, in front now): its draft went with it.
  useEffect(() => { if (agentOf(terminal) !== "claude") setUnsent(null); }, [terminal]);

  const onTerminalView = () => { visit.current = newVisit(visit.current.n + 1); };

  // The terminal opened and drew: what its input holds then, so that after
  // only deleting there, what's left is known to be the person's.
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
    try {
      const there = await read();
      // Back in the terminal, or a question asked, meanwhile: nothing.
      if (visit.current.n !== n || !reads()) return;
      // Last a deletion: what's left is what was there or typed, else it's a
      // suggestion Claude Code greys into an empty box.
      const suggestion = lastDeleted && !(base !== null && leftOf(there ?? "", base + added));
      // No box, a folded paste, emptied there (sent or deleted), or a suggestion: no note.
      const shown = there !== null && !FOLDED.test(there) && there.trim() !== "" && !suggestion;
      const { log: file, entries: seen } = now.current;
      setUnsent(shown ? { text: there, log: file, after: lastSaid(seen)?.from ?? -1 } : null);
    } catch { /* not known: the note stays as it was */ }
  };

  return { note: unsent && unsentNote(unsent.text), onTerminalView, onChatView, onTerminalStarted, onTyped };
}
