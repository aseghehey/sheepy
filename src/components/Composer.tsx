import { DEFAULT_AGENT, agentNamed } from "../lib/agents.js";
import type { AgentId } from "../lib/agents.js";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { placeholder, waitingNote } from "../lib/placeholder.js";
import { AgentIcon } from "./icons";
import { core, machineOf } from "../lib/core";
import { annotationMessage } from "../lib/anno.js";
import { parsePrompt, freeTextOption, toFreeText } from "../lib/prompt.js";
import type { Anno } from "./Annotations";
import { commandsFor, onEnter, parseSlash, slashMenu, unfinishedSlash, type SlashCommand } from "../lib/slash.js";
import { SlashMenu } from "./SlashMenu";
import { useMenuNav } from "./useMenuNav";
import { plainError } from "../lib/errors.js";
import { continueList, indentList, toggleMark, pasteLink, applyEdit } from "../lib/editing.js";
import { imageFiles, readImage, withImagePaths } from "../lib/images.js";
import { useAutoGrow } from "./useAutoGrow";

export type PastedImage = { ext: string; data: string };

// The message box: Enter sends, Shift+Enter starts a new line, Escape (or
// Stop) interrupts a working agent. What's typed and not sent is kept per
// session. It's a plain text area: the Mac's own editing, spelling, Look Up,
// Services and right-click menu come with it.
//
// Typing "/" shows the agent's slash commands (SlashMenu), narrowed as a name
// is typed: ↑/↓ pick one (round the list), Enter runs it (or, for one that
// needs more, fills it in), Tab fills it in, Esc hides the menu, and the
// pointer picks and runs one too. Anything typed is still sent as it is.
//
// Markdown shortcuts (lib/editing.js): Shift+Enter continues a list (an
// empty item ends it), Tab and Shift+Tab indent list items, ⌘B, ⌘I and ⌘E
// make the selection bold, italic or code (again: back), and a web address
// pasted over selected text makes a link. They edit as typing would, so ⌘Z
// undoes them.
//
// Images pasted (⌘V) or dropped in go with the message, shown above it until
// it's sent (× takes one off). Through `sendVia` they're sent as images; to
// an agent in a terminal, they're saved on its machine and their paths added.
// `sendVia` and `stopVia`: a session Sheepy's helper runs takes messages and
// interruptions through it; `commands`: the slash commands to offer
// (lib/slash.js commandsFor; a terminal's, when not given). `local`: in
// Sheepy's chat, the commands Sheepy runs itself (/model, /status and the
// like): true when it took the text, or what to say when it can't be done.
export function Composer({ agent = DEFAULT_AGENT, agentName = agentNamed(agent).short, runsAs = null, address, working, blocked = false, annos = [], onSentAnnos, onSent, sendVia, stopVia, commands = null, local, note, onDismissNote }: {
  agent?: AgentId; agentName?: string;
  /** The Claude Code agent the session runs as (`claude --agent`), shown on the box; none for Claude Code's default. */
  runsAs?: string | null; address: string; working: boolean; blocked?: boolean; annos?: Anno[];
  onSentAnnos?: () => void; onSent?: (text: string, working: boolean) => void;
  sendVia?: (text: string, images: PastedImage[]) => Promise<void>; stopVia?: () => Promise<void>; commands?: SlashCommand[] | null;
  local?: (text: string) => boolean | string;
  /** A note shown over the box (draftMirror.ts: a draft unsent in the terminal), with a button to close it. */
  note?: string | null; onDismissNote?: () => void;
}) {
  const key = `draft:${address}`;
  const [text, setText] = useState(() => localStorage.getItem(key) ?? "");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  // While the agent works the box says only "…"; this says what a message does then.
  const waits = working && !blocked;
  const waitsId = useId();
  const [hidden, setHidden] = useState(false);
  // The box the slash menu floats above.
  const [shell, setShell] = useState<HTMLDivElement | null>(null);
  const [images, setImages] = useState<(PastedImage & { id: number })[]>([]);
  const nextImage = useRef(0);
  const addImages = (files: File[]) => {
    for (const f of files) {
      readImage(f).then((img: PastedImage) => setImages((all) => [...all, { ...img, id: nextImage.current++ }]))
        .catch((e: unknown) => setError(plainError(String(e).replace(/^Error: /, ""))));
    }
  };
  useEffect(() => { setImages([]); }, [address]);
  const offered = useMemo(() => commands ?? commandsFor(agent), [commands, agent]);
  const suggestions = useMemo(() => (hidden || annos.length ? [] : slashMenu(text, offered)), [hidden, annos.length, text, offered]);
  // The menu's keys are the box's: ↑/↓, Enter runs, Tab fills in, Esc hides.
  const nav = useMenuNav({
    count: suggestions.length, onPick: (i) => choose(suggestions[i]), onTab: (i) => choose(suggestions[i], true), onClose: () => setHidden(true),
  });
  useEffect(() => { nav.setActive(0); setHidden(false); }, [text]);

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

  // Grows with what's typed, up to TEXT_ROOM of the chat, then scrolls.
  useAutoGrow(box, text);

  useEffect(() => { box.current?.focus(); }, [address]);

  // A command from the menu: run it, or fill it in when it needs more (`<name>`).
  const choose = (c: SlashCommand, fill = false) => {
    if (fill || onEnter(c, Boolean(local)) === "fill") { setText(`/${c.name} `); box.current?.focus(); return; }
    send(`/${c.name}`);
  };
  // In Sheepy's chat, /help is this menu.
  const showsMenu = (message: string) => {
    const typed = parseSlash(message);
    return Boolean(local && typed && !typed.arg && offered.some((c) => c.chat === "menu" && c.name === typed.name.toLowerCase()));
  };

  const send = async (typed?: string) => {
    // Queued annotations go with it: each quote and its comment, then what's typed.
    const message = typed ?? (annos.length ? annotationMessage(annos, text) : text.trim());
    const pics = typed ? [] : images.map(({ ext, data }) => ({ ext, data }));
    if ((!message && !pics.length) || sending) return;
    if (!annos.length && !pics.length && showsMenu(message)) { setText("/"); setHidden(false); box.current?.focus(); return; }
    const took = !annos.length && !pics.length ? local?.(message) : false;
    if (took === true) { setText(""); setError(null); return; }
    if (typeof took === "string") { setError(took); return; }
    // Never half a command: the agent would complete it to one of its own.
    const unfinished = annos.length || pics.length ? null : unfinishedSlash(message, offered);
    if (unfinished) { setError(unfinished); setHidden(false); return; }
    setSending(true);
    setError(null);
    try {
      if (sendVia) await sendVia(message, pics);
      else {
        const paths = await Promise.all(pics.map((p) => core.saveImage(machineOf(address), p.ext, p.data)));
        const said = withImagePaths(message, paths);
        try {
          await core.send(address, said);
        } catch (e) {
          if (!String(e).startsWith("blocked:")) throw e;
          await answerWith(said);
        }
      }
      setText("");
      if (pics.length) setImages([]);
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
  // Shortcuts (lib/keys.js): to the message box; stop the agent from anywhere.
  const workingNow = useRef(working);
  workingNow.current = working;
  const stopNow = useRef(stop);
  stopNow.current = stop;
  useEffect(() => {
    const focus = () => box.current?.focus();
    const halt = () => { if (workingNow.current) stopNow.current(); };
    window.addEventListener("sheepy:focus-message", focus);
    window.addEventListener("sheepy:stop", halt);
    return () => { window.removeEventListener("sheepy:focus-message", focus); window.removeEventListener("sheepy:stop", halt); };
  }, []);

  return (
    <div className="composer-wrap"
      onDragOver={(e) => { if (Array.from(e.dataTransfer.types).includes("Files")) e.preventDefault(); }}
      onDrop={(e) => {
        const files = imageFiles(e.dataTransfer);
        if (!files.length) return;
        e.preventDefault();
        addImages(files);
        box.current?.focus();
      }}>
      {error && <div className="banner">{error}</div>}
      {note && (
        <div className="banner info terminal-note" role="status">
          <span>{note}</span>
          <button type="button" className="c-x" aria-label="Dismiss" onClick={onDismissNote}>×</button>
        </div>
      )}
      {suggestions.length > 0 && shell && (
        <SlashMenu agent={agent} anchor={shell} items={suggestions} grouped={text === "/"} nav={nav} onClose={() => setHidden(true)} />
      )}
      {images.length > 0 && (
        <div className="composer-images" aria-label="Images to send">
          {images.map((im, i) => (
            <div key={im.id} className="composer-image">
              <img src={`data:image/${im.ext};base64,${im.data}`} alt={`Image ${i + 1}`} />
              <button aria-label={`Remove image ${i + 1}`} title="Remove" onClick={() => setImages((all) => all.filter((x) => x.id !== im.id))}>×</button>
            </div>
          ))}
        </div>
      )}
      {runsAs && (
        <div className="composer-as" title={`Runs as Claude Code's ${runsAs} agent`}>
          <AgentIcon size={11} /><span className="agent-pill-name">{runsAs}</span>
        </div>
      )}
      <div className={`composer ${runsAs ? "as-agent" : ""}`} ref={setShell}>
        {waits && <span id={waitsId} className="sr-only">{waitingNote(agentName)}</span>}
        <textarea
          ref={box}
          value={text}
          rows={1}
          placeholder={placeholder({ agentName, working, blocked })}
          aria-label={`Message ${agentName}`}
          aria-describedby={waits ? waitsId : undefined}
          title={waits ? waitingNote(agentName) : undefined}
          {...(suggestions.length ? nav.ownerProps : {})}
          spellCheck
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = imageFiles(e.clipboardData);
            if (files.length) {
              addImages(files);
              // A picture copied from a page comes with its address too: not that.
              e.preventDefault();
              return;
            }
            const el = e.currentTarget;
            const edit = pasteLink(el.value, el.selectionStart, el.selectionEnd, e.clipboardData.getData("text/plain"));
            if (edit) { e.preventDefault(); apply(edit); }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (suggestions.length && nav.onKeyDown(e)) return;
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
        {working && !text.trim() && !annos.length && !images.length ? (
          <button className="send stop" title="Stop (Esc)" onClick={stop}>■</button>
        ) : (
          <button className="send" title="Send (Enter)" disabled={(!text.trim() && !annos.length && !images.length) || sending} onClick={() => send()}>↑</button>
        )}
      </div>
    </div>
  );
}
