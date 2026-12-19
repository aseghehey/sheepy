// What's typed in a Claude Code session's terminal, brought into the chat's
// message box on going back to the chat (docs/usage.md, "Chat and
// Terminal"). Only that way: Sheepy never types a draft into the terminal,
// so every send goes as it would without this.
//
// Never a draft lost:
// - Read only while the session runs Claude Code and it isn't asking a
//   question; a read has a time limit, and one that comes back late, or
//   after the person typed in the chat, does nothing.
// - The message box's own draft is never replaced: when the terminal has a
//   different one, a note says so. Only a draft Sheepy brought itself, not
//   changed since, makes way for the terminal's newer one.
// - A brought draft is still in the terminal, and herdr-core holds a send
//   from the chat behind it, then adds to it: a note says to empty it there
//   first. (Emptying it is the person's to do: Sheepy never types there.)
// - The message box is never emptied from the screen: only once the
//   conversation's log shows the draft Sheepy brought was sent.
import { useEffect, useRef, useState } from "react";
import { core } from "../lib/core";
import { agentOf, statusOf } from "../lib/sessions.js";
import { terminalDraft, keyEffect, typedText, sameDraft, leftOf, contains, inTime } from "../lib/draft.js";

/** How long a read of the terminal's screen may take, over ssh too. */
export const READ_MS = 5000;
/** A long paste Claude Code shows folded: its text isn't on the screen. */
const FOLDED = /\[Pasted text #\d+/;
export const DIFFERENT_DRAFT = "The terminal has a different draft: it's still there, and this one stays.";
export const STILL_THERE = "Brought from the terminal, where it's still typed: empty it there before you send it from here, or it's sent twice.";
/** A note for the message box, shown while its text is `over`. */
export type Note = { text: string; over: string };

/**
 * The draft Sheepy last brought from the terminal into the message box,
 * kept across restarts; `log` and `after`: the log loaded then (null: none
 * yet), and where the newest of the person's messages in it started. Only
 * a newer message in that same log can show the draft was sent.
 */
type Record = { text: string; log: string | null; after: number };
/** The terminal's draft for the message box, put in only over the text it was read against (`over`). */
export type Brought = { id: number; text: string; over: string };
/** The terminal view since it opened: what was there, what was typed. */
type Visit = { n: number; typed: boolean; lastDeleted: boolean; added: string; spaced: boolean; base: string | null };
const newVisit = (n: number): Visit => ({ n, typed: false, lastDeleted: false, added: "", spaced: false, base: null });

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
  const [brought, setBrought] = useState<Brought | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const nextId = useRef(0);
  const bring = (text: string, over: string) => setBrought({ id: ++nextId.current, text, over });

  const draft = () => localStorage.getItem(`draft:${address}`) ?? "";
  const recordKey = `draft.brought:${address}`;
  const readRecord = (): Record | null => {
    try { return JSON.parse(localStorage.getItem(recordKey) ?? "null"); } catch { return null; }
  };
  const record = (text: string) => {
    const { log: file, entries: seen } = now.current;
    localStorage.setItem(recordKey, JSON.stringify({ text, log: file, after: lastSaid(seen)?.from ?? -1 }));
  };

  const reads = () => {
    const t = now.current.terminal;
    return agentOf(t) === "claude" && statusOf(t) !== "blocked";
  };
  const read = async (): Promise<string | null> => terminalDraft(await inTime(core.screen(address, 0), READ_MS));

  // Sent from the terminal, as brought or with more added there: the
  // message box's copy goes once the log shows it (Enter there may only
  // have answered a question).
  useEffect(() => {
    const r = readRecord();
    const said = lastSaid(entries);
    if (!r || r.log !== log || !said || (said.from ?? -1) <= r.after || !contains(said.text, r.text)) return;
    localStorage.removeItem(recordKey);
    const before = draft();
    if (sameDraft(before, r.text)) bring("", before);
  }, [entries]);

  const onTerminalView = () => {
    visit.current = newVisit(visit.current.n + 1);
    setBrought(null);
    setNote(null);
  };

  // The terminal opened and drew: what its input holds then, so that after
  // only deleting there, what's left is known to be the person's.
  const onTerminalStarted = async () => {
    const v = visit.current;
    if (!reads()) return;
    try { v.base = await read(); } catch { /* not known: nothing brought after only deleting */ }
  };

  const onTyped = (data: string) => {
    const v = visit.current;
    const effect = keyEffect(data);
    if (!effect) return;
    v.typed = true;
    v.lastDeleted = effect === "edits";
    if (effect === "adds") v.added += typedText(data);
    v.spaced = effect === "adds" && / $/.test(data);
  };

  // Back to the chat: what was typed in the terminal into the message box.
  const onChatView = async () => {
    const { typed, lastDeleted, added, spaced, base } = visit.current;
    const n = ++visit.current.n;
    if (!typed || !reads()) return;
    const before = draft();
    try {
      const there = await read();
      // Back in the terminal, typed in here, or a question asked, meanwhile: nothing.
      if (visit.current.n !== n || draft() !== before || !reads()) return;
      // No box, a folded paste, or emptied there (sent or deleted: the log
      // says which): the message box keeps its draft.
      if (there === null || FOLDED.test(there) || !there.trim() || sameDraft(there, before)) return;
      // Last a deletion: what's left is what was there or typed, else it's a
      // suggestion Claude Code greys into an empty box.
      if (lastDeleted && !(base !== null && leftOf(there, base + added))) return;
      const r = readRecord();
      if (before.trim() && !(r && sameDraft(before, r.text))) { setNote({ text: DIFFERENT_DRAFT, over: before }); return; }
      record(there);
      const text = spaced ? `${there} ` : there;
      bring(text, before);
      setNote({ text: STILL_THERE, over: text });
    } catch { /* the message box keeps its own */ }
  };

  return { brought, note, onTerminalView, onChatView, onTerminalStarted, onTyped };
}
