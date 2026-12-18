// A Claude Code session's unsent draft, kept the same in its terminal and
// in the chat's message box (docs/usage.md, "Chat and Terminal"). What's
// typed in the terminal is brought to the message box on going back to the
// chat; the message box's is put in the terminal's input on opening it, if
// that input is empty. A send from the chat empties the terminal's copy
// first: herdr-core holds a send while a draft is there, then adds to it.
//
// Never a draft lost, and never typing into anything else:
// - Sheepy types only while the session runs Claude Code, asked again of
//   herdr-core right before each clear and paste.
// - It empties only a copy it knows is the chat's (the "copy", kept per
//   session), and checks the input is empty after, before a send.
// - It never empties the message box from the terminal's screen: only once
//   the conversation's log shows its draft was sent.
// - Every read and key press has a time limit, and a read that comes back
//   after the person typed (here or there) is dropped.
// What it can't be sure of, it leaves as it is, or says so.
import { useEffect, useRef, useState } from "react";
import { core } from "../lib/core";
import { agentOf } from "../lib/sessions.js";
import { plainError } from "../lib/errors.js";
import { terminalDraft, clearKeys, keyEffect, sameDraft, leftOf, bracketedPaste, inTime } from "../lib/draft.js";

/** How long one step (a screen read, key presses, a paste) may take, over ssh too. */
export const STEP_MS = 5000;
/** Rounds of emptying the terminal's input before Sheepy stops trying. */
const CLEAR_ROUNDS = 3;
/** A long paste Claude Code shows folded: its text isn't on the screen. */
const FOLDED = /\[Pasted text #\d+/;
const LEFT_BEHIND = "This session's terminal input still holds part of an earlier copy of this message, and Sheepy couldn't empty it (its cursor may be mid-way, or vim mode on). Empty it in the terminal, then send again.";

/**
 * The chat's draft that Sheepy knows is in the terminal's input too, kept
 * across restarts (the terminal keeps its input), and where the newest of
 * the person's messages started in the log when it was made.
 */
type Copy = { text: string; after: number };
/** The terminal's draft for the message box, put in only over the text it was read against (`over`). */
export type Brought = { id: number; text: string; over: string };
/** What happened in the terminal view since it opened. */
type Visit = { n: number; keys: number; typed: "adds" | "edits" | null; spaced: boolean; base: string | null };

type Said = { kind: string; text?: string; from?: number | null };
/** The newest of the person's messages in the log. */
function lastSaid(entries: Said[]) {
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i].kind === "user") return entries[i];
  return null;
}

export function useDraftMirror({ address, terminal, running, asking, entries }: {
  address: string;
  terminal: unknown;
  /** The session runs in its terminal (not ended, not a shell left behind). */
  running: boolean;
  /** The agent waits on a question: a send answers it. */
  asking: boolean;
  entries: Said[];
}) {
  const now = useRef({ terminal, running, asking, entries });
  now.current = { terminal, running, asking, entries };
  const visit = useRef<Visit>({ n: 0, keys: 0, typed: null, spaced: false, base: null });
  const [brought, setBrought] = useState<Brought | null>(null);
  const nextId = useRef(0);
  const bring = (text: string, over: string) => setBrought({ id: ++nextId.current, text, over });

  const draft = () => localStorage.getItem(`draft:${address}`) ?? "";
  const copyKey = `draft.copy:${address}`;
  const readCopy = (): Copy | null => {
    try { return JSON.parse(localStorage.getItem(copyKey) ?? "null"); } catch { return null; }
  };
  const remember = (text: string) => localStorage.setItem(copyKey, JSON.stringify({ text, after: lastSaid(now.current.entries)?.from ?? -1 }));
  const forget = () => localStorage.removeItem(copyKey);

  const mirrors = () => now.current.running && agentOf(now.current.terminal) === "claude";
  const stillClaude = async () => mirrors() && agentOf(await inTime(core.terminal(address), STEP_MS)) === "claude";
  const read = async (): Promise<string | null> => terminalDraft(await inTime(core.screen(address, 0), STEP_MS));
  const press = (there: string) => inTime(core.keys(address, clearKeys(there)), STEP_MS);

  // Sent from the terminal: the message box's copy goes once the log shows
  // it sent (Enter there may only have answered a question).
  useEffect(() => {
    const copy = readCopy();
    const said = lastSaid(entries);
    if (!copy || !said || !mirrors() || (said.from ?? -1) <= copy.after || !sameDraft(said.text, copy.text)) return;
    forget();
    const before = draft();
    if (sameDraft(before, copy.text)) bring("", before);
  }, [entries]);

  const onTerminalView = () => {
    visit.current = { n: visit.current.n + 1, keys: 0, typed: null, spaced: false, base: null };
    setBrought(null);
  };

  const onTyped = (data: string) => {
    const v = visit.current;
    v.keys++;
    const effect = keyEffect(data);
    if (effect === "adds") { v.typed = "adds"; v.spaced = / $/.test(data); }
    else if (effect === "edits") { if (!v.typed) v.typed = "edits"; v.spaced = false; }
  };

  // The terminal opened and drew: the message box's draft into its input,
  // when that's empty or holds an older copy of the chat's.
  const onTerminalStarted = async (id: string) => {
    const v = visit.current;
    const { n, keys } = v;
    // Left, or typed into: what's in the terminal is the person's now.
    const moved = () => visit.current.n !== n || visit.current.keys !== keys;
    if (!mirrors()) return;
    try {
      let there = await read();
      v.base = there;
      const text = draft();
      if (there === null || !text.trim() || moved()) return;
      if (there === text) { remember(text); return; }
      // Only a space more (the screen doesn't show one at the end): just that.
      const rest = text.slice(there.length);
      if (there && text.startsWith(there) && /^ +$/.test(rest)) {
        if (!(await stillClaude()) || moved()) return;
        await inTime(core.terminalInput(id, rest), STEP_MS);
        remember(text);
        v.base = text;
        return;
      }
      if (sameDraft(there, text)) { remember(text); return; }
      const copy = readCopy();
      // A draft of the person's own, a suggestion Claude Code greys in, or
      // part of an older copy cut there: left as it is (and a send from the
      // chat says so while it's that part).
      if (there && !(copy && sameDraft(there, copy.text))) return;
      for (let i = 0; there && copy && leftOf(there, copy.text) && i < CLEAR_ROUNDS; i++) {
        if (!(await stillClaude()) || moved()) return;
        await press(there);
        there = await read();
      }
      if (there !== "" || !(await stillClaude()) || moved()) return;
      await inTime(core.terminalInput(id, bracketedPaste(text)), STEP_MS);
      remember(text);
      v.base = text;
    } catch { /* the terminal keeps its own, and the message box its own */ }
  };

  // Back to the chat: what was typed in the terminal into the message box.
  const onChatView = async () => {
    const { typed, spaced, base } = visit.current;
    const n = ++visit.current.n;
    if (!mirrors() || !typed) return;
    const before = draft();
    try {
      const there = await read();
      // Back in the terminal, or typed in here, meanwhile: that stays.
      if (visit.current.n !== n || draft() !== before) return;
      // No box, a folded paste, or emptied there (sent or deleted: the log
      // says which): the message box keeps its draft.
      if (there === null || FOLDED.test(there) || !there.trim()) return;
      // Only deleted there: anything but what's left of what was there (a
      // suggestion Claude Code greys in) isn't the person's.
      if (typed === "edits" && !(base !== null && leftOf(there, base))) return;
      // The message box's own draft, which the terminal's isn't a copy of, stays.
      const copy = readCopy();
      if (before.trim() && !sameDraft(before, base) && !(copy && sameDraft(before, copy.text))) return;
      remember(there);
      bring(spaced ? `${there} ` : there, before);
    } catch { /* the message box keeps its own */ }
  };

  // Before a send from the chat: the terminal's copy of the draft emptied,
  // and seen empty. A reason not to send, else null.
  const beforeSend = async (message: string): Promise<string | null> => {
    const copy = readCopy();
    if (!copy || !mirrors()) return null;
    const ours = (there: string) => leftOf(there, copy.text) || leftOf(there, message);
    // Told once; a second send goes as it would without a copy there.
    const unsure = (why: string) => {
      forget();
      return `Sheepy couldn't make sure this session's terminal input is empty (${why}), and it may still hold an earlier copy of this message. Look in the terminal, then send again to send anyway.`;
    };
    const offScreen = "it isn't on its screen: a menu may be open there";
    try {
      let there = await read();
      // A question in its place: the send answers it, and doesn't go in.
      if (there === null) return now.current.asking ? null : unsure(offScreen);
      // A draft of the person's own: held by herdr-core, as without Sheepy.
      if (there && !sameDraft(there, copy.text) && !sameDraft(there, message)) {
        if (ours(there)) return LEFT_BEHIND;
        forget();
        return null;
      }
      for (let i = 0; there && ours(there) && i < CLEAR_ROUNDS; i++) {
        if (!(await stillClaude())) return unsure("Claude Code may not be what runs there now");
        await press(there);
        there = await read();
        if (there === null) return unsure(offScreen);
      }
      if (there && ours(there)) return LEFT_BEHIND;
      forget();
      return null;
    } catch (e) {
      return unsure(plainError(e));
    }
  };

  return { brought, onTerminalView, onChatView, onTerminalStarted, onTyped, beforeSend };
}
