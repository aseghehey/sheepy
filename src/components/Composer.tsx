import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { core } from "../lib/core";
import { annotationMessage } from "../lib/anno.js";
import { parsePrompt, freeTextOption, toFreeText } from "../lib/prompt.js";
import type { Anno } from "./Annotations";
import { slashMatches, unfinishedSlash } from "../lib/slash.js";
import { plainError } from "../lib/errors.js";
import { continueList, indentList, toggleMark, pasteLink, applyEdit } from "../lib/editing.js";

// The message box: Enter sends, Shift+Enter starts a new line, Escape (or
// Stop) interrupts a working agent. What's typed and not sent is kept per
// session. It's a plain text area: the Mac's own editing, spelling, Look Up,
// Services and right-click menu come with it.
//
// Typing "/" suggests the agent's slash commands: ↑/↓ pick one, Enter runs it
// (or, for one that needs more, fills it in), Tab fills it in, Esc hides the
// list. Anything typed is still sent as it is.
//
// Markdown shortcuts (lib/editing.js): Shift+Enter continues a list (an
// empty item ends it), Tab and Shift+Tab indent list items, ⌘B, ⌘I and ⌘E
// make the selection bold, italic or code (again: back), and a web address
// pasted over selected text makes a link. They edit as typing would, so ⌘Z
// undoes them.
// `sendVia` and `stopVia`: a session Sheepy's helper runs takes messages and
// interruptions through it; `commands`: that agent's own slash commands.
// `local`: commands Sheepy answers itself (in its chat, /status and the
// like): true when it took the text.
export function Composer({ agent = "claude", agentName = "Claude", address, working, blocked = false, annos = [], onSentAnnos, onSent, sendVia, stopVia, commands = null, local }: {
  agent?: "claude" | "codex"; agentName?: string; address: string; working: boolean; blocked?: boolean; annos?: Anno[];
  onSentAnnos?: () => void; onSent?: (text: string, working: boolean) => void;
  sendVia?: (text: string) => Promise<void>; stopVia?: () => Promise<void>; commands?: { name: string; help: string; args?: string }[] | null;
  local?: (text: string) => boolean;
}) {
  const key = `draft:${address}`;
  const [text, setText] = useState(() => localStorage.getItem(key) ?? "");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const [pick, setPick] = useState(0);
  const [hidden, setHidden] = useState(false);
  useEffect(() => { setPick(0); setHidden(false); }, [text]);
  const suggestions = hidden || annos.length ? [] : slashMatches(agent, text, commands);

  // An edit to the text, made the way typing makes it (the Mac's undo keeps
  // it); where the editor can't, the text is set and the selection after.
  const pendingSel = useRef<[number, number] | null>(null);
  const apply = (e: { from: number; to: number; insert: string; start: number; end: number }) => {
    const el = box.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(e.from, e.to);
    const done = typeof document.execCommand === "function"
      && (e.insert ? document.execCommand("insertText", false, e.insert) : e.from === e.to || document.execCommand("delete"));
    if (done) { el.setSelectionRange(e.start, e.end); return; }
    pendingSel.current = [e.start, e.end];
    setText(applyEdit(el.value, e));
  };
  useLayoutEffect(() => {
    const sel = pendingSel.current;
    if (sel && box.current) { box.current.setSelectionRange(sel[0], sel[1]); pendingSel.current = null; }
  }, [text]);

  useEffect(() => {
    if (text.trim()) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  }, [key, text]);

  // Grows with what's typed, up to a third of the window. A scroll bar only
  // once the text is taller than that: the chat's zoom makes the measured
  // height a pixel off, which alone would show one.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const max = window.innerHeight / 3;
    el.style.height = "auto";
    const needed = el.scrollHeight + 2;
    el.style.height = `${Math.min(needed, max)}px`;
    el.style.overflowY = needed > max ? "auto" : "hidden";
  }, [text]);

  useEffect(() => { box.current?.focus(); }, [address]);

  // A suggested command: run it, or fill it in when it needs more (`<name>`).
  const choose = (c: { name: string; args?: string }, fill = false) => {
    if (fill || c.args?.startsWith("<")) { setText(`/${c.name} `); box.current?.focus(); return; }
    send(`/${c.name}`);
  };

  const send = async (typed?: string) => {
    // Queued annotations go with it: each quote and its comment, then what's typed.
    const message = typed ?? (annos.length ? annotationMessage(annos, text) : text.trim());
    if (!message || sending) return;
    if (!annos.length && local?.(message)) { setText(""); return; }
    // Never half a command: the agent would complete it to one of its own.
    const unfinished = annos.length ? null : unfinishedSlash(agent, message, commands);
    if (unfinished) { setError(unfinished); setHidden(false); return; }
    setSending(true);
    setError(null);
    try {
      if (sendVia) await sendVia(message);
      else {
        try {
          await core.send(address, message);
        } catch (e) {
          if (!String(e).startsWith("blocked:")) throw e;
          await answerWith(message);
        }
      }
      setText("");
      onSent?.(message, working);
      if (annos.length) onSentAnnos?.();
    } catch (e) {
      setError(plainError(String(e).replace(/^blocked: /, "")));
    } finally {
      setSending(false);
      box.current?.focus();
    }
  };

  // The agent waits on a question: a message is its answer when the
  // question takes the person's own words ("Type something."), chosen first;
  // else it has to be answered in the card.
  const answerWith = async (message: string) => {
    const q = parsePrompt(await core.screen(address, 60));
    const i = q ? freeTextOption(q.options) : -1;
    if (!q || i < 0) throw new Error("The agent is waiting on a question: answer it in the card above (or press Esc there to dismiss it).");
    // Only move to it (no Enter: that could submit it empty) and empty what's
    // typed there, then type the answer and press Enter once.
    const moves = toFreeText(q, i);
    if (moves.length) await core.keys(address, moves);
    await new Promise((r) => setTimeout(r, 300));
    await core.send(address, message, true);
  };

  const stop = () => (stopVia ? stopVia() : core.interrupt(address)).catch((e) => setError(plainError(e)));

  return (
    <div className="composer-wrap">
      {error && <div className="banner">{error}</div>}
      {suggestions.length > 0 && (
        <div className="slash-list" role="listbox" aria-label="Slash commands">
          {suggestions.map((c, i) => (
            <button key={c.name} role="option" aria-selected={i === pick} className={`slash-item ${i === pick ? "on" : ""}`}
              onMouseDown={(e) => e.preventDefault()} onClick={() => choose(c)}>
              <span className="slash-name">/{c.name}</span>{c.args && <span className="slash-args">{c.args}</span>}
              <span className="slash-help">{c.help}</span>
            </button>
          ))}
        </div>
      )}
      <div className="composer">
        <textarea
          ref={box}
          value={text}
          rows={1}
          placeholder={blocked ? "Answer the question above, or type your own answer" : working ? `Message ${agentName} (it's queued until ${agentName} is ready)` : `Message ${agentName}`}
          spellCheck
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const el = e.currentTarget;
            const edit = pasteLink(el.value, el.selectionStart, el.selectionEnd, e.clipboardData.getData("text/plain"));
            if (edit) { e.preventDefault(); apply(edit); }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (suggestions.length) {
              const move = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
              if (move) { e.preventDefault(); setPick((p) => (p + move + suggestions.length) % suggestions.length); return; }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); choose(suggestions[pick] ?? suggestions[0], e.key === "Tab"); return; }
              if (e.key === "Escape") { e.preventDefault(); setHidden(true); return; }
            }
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); return; }
            const el = e.currentTarget;
            const [a, b] = [el.selectionStart, el.selectionEnd];
            const edit = e.key === "Enter" && e.shiftKey && a === b ? continueList(el.value, a)
              : e.key === "Tab" && !e.metaKey && !e.altKey ? indentList(el.value, a, b, e.shiftKey ? -1 : 1)
              : e.metaKey && !e.shiftKey && !e.altKey && ["b", "i", "e"].includes(e.key.toLowerCase())
                ? toggleMark(el.value, a, b, { b: "**", i: "_", e: "`" }[e.key.toLowerCase() as "b" | "i" | "e"])
              : null;
            if (edit) { e.preventDefault(); apply(edit); }
            else if (e.key === "Escape" && working) { e.preventDefault(); stop(); }
          }}
        />
        {working && !text.trim() && !annos.length ? (
          <button className="send stop" title="Stop (Esc)" onClick={stop}>■</button>
        ) : (
          <button className="send" title="Send (Enter)" disabled={(!text.trim() && !annos.length) || sending} onClick={() => send()}>↑</button>
        )}
      </div>
    </div>
  );
}
