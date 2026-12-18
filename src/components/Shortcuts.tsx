import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useReturnFocus } from "./focus";
import { ACTIONS, CANCEL, chordOf, formatChord, keysOf, parseKeys, recordPress, removeChord, resetAction, changed, filterActions, shortcutHint } from "../lib/keys.js";
import { commandList } from "../lib/commands.js";

type Changes = Record<string, string[]>;
type Action = { id: string; title: string; group: string; keys: string[] };

// Every action a shortcut can run: the window's, and the palette's commands (a theme, a font).
const BINDABLE = new Set([...ACTIONS.map((a) => a.id), ...commandList([], undefined).map((c) => c.id)]);

/** A person's shortcut changes, kept across restarts (lib/keys.js has the defaults). */
export function useKeys() {
  const [changes, setState] = useState<Changes>(() => parseKeys(localStorage.getItem("keys"), BINDABLE));
  const set = (c: Changes) => { localStorage.setItem("keys", JSON.stringify(c)); setState(c); };
  const keys = useMemo(() => keysOf(changes), [changes]);
  return { changes, keys, set };
}

/** Each action's shortcuts, for showing them where the action is (a button's title, a hint). */
export const KeysContext = createContext<Record<string, string[]>>(keysOf({}));

/** The shortcut an action has now, as shown ("⌘⇧F"); "" when it has none. */
export function useShortcut(id: string) {
  return formatChord(useContext(KeysContext)[id]?.[0] ?? "");
}

/** " (⇧⌘F)" for a title, or nothing when the action has no shortcut. */
export function useShortcutHint(id: string) {
  return shortcutHint(useContext(KeysContext), id);
}

/** While a shortcut is being set, keys go to that, not to what they run. */
export const recording = { on: false };

// Keyboard shortcuts (⌘/ or ⌘K): every action and its shortcuts. Choose one
// to set a new shortcut: the next keys pressed are it (Escape cancels); a
// key a dialog uses for itself is pressed twice. Palette commands without a
// default (a theme, a font) can take one too. Esc closes the panel and Tab
// goes round inside it, wherever in it the focus is.
export function Shortcuts({ changes, onChange, more, onClose }: {
  changes: Changes; onChange: (c: Changes) => void; more: Action[]; onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [setting, setSetting] = useState<{ id: string; add: boolean } | null>(null);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const changesNow = useRef(changes);
  changesNow.current = changes;
  const searchBox = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  // The action whose shortcut was being set: its button takes the focus back after.
  const lastSet = useRef<string | null>(null);
  // What had the focus is noted first, then the search box takes it.
  useReturnFocus(true);
  useEffect(() => { searchBox.current?.focus(); }, []);
  const all: Action[] = useMemo(() => byGroup([...ACTIONS, ...more.filter((m) => !ACTIONS.some((a) => a.id === m.id))]), [more]);
  const keys = keysOf(changes, all);
  const shown = filterActions(all, keys, q) as Action[];
  const title = (id: string) => all.find((a) => a.id === id)?.title ?? id;

  useEffect(() => {
    recording.on = Boolean(setting);
    if (!setting) {
      // The row's button that started it (Change, Set, Add) left the page while it was set.
      const back = box.current?.querySelector<HTMLElement>(`[data-sets="${lastSet.current}"]`);
      if (back && !box.current?.contains(document.activeElement)) back.focus();
      return;
    }
    lastSet.current = setting.id;
    cancel.current?.focus();
    // A key a dialog uses for itself, pressed once: set when it's pressed again.
    let warned: string | null = null;
    const press = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const chord = chordOf(e);
      // Esc and ⌘. cancel, as in every Mac dialog.
      if ((e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) || chord === CANCEL) { setSetting(null); return; }
      const r = recordPress(changesNow.current, setting.id, e, { replace: !setting.add, actions: all });
      if (!r) return;
      if (r.error !== undefined || !r.changes || !r.took) { setNote({ text: r.error ?? "That isn't a shortcut.", error: true }); return; }
      if (r.warning && warned !== chord) { warned = chord; setNote({ text: `${r.warning} Press it again to set it.`, error: true }); return; }
      onChange(r.changes);
      setSetting(null);
      setNote(r.took.length
        ? { text: `${formatChord(chord)} now runs “${title(setting.id)}”; it was ${r.took.map((t: string) => `“${title(t)}”`).join(" and ")}'s.`, error: false }
        : null);
    };
    window.addEventListener("keydown", press, true);
    return () => { window.removeEventListener("keydown", press, true); recording.on = false; };
  }, [setting]);

  // Esc and Tab, from anywhere in the panel or with the focus nowhere (on
  // the page itself); not while a shortcut is being set, which takes every key.
  useEffect(() => {
    const press = (e: KeyboardEvent) => {
      const at = document.activeElement;
      const here = !at || at === document.body || Boolean(box.current?.contains(at));
      if (recording.on || e.defaultPrevented || !here || e.metaKey || e.ctrlKey || e.altKey) return;
      // ⇧Esc too, as in every dialog here.
      if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
      if (e.key !== "Tab") return;
      const stops = [...(box.current?.querySelectorAll<HTMLElement>("input, button:not(:disabled)") ?? [])];
      const [first, last] = [stops[0], stops[stops.length - 1]];
      const inside = Boolean(at && box.current?.contains(at));
      const next = e.shiftKey ? (!inside || at === first ? last : null) : (!inside || at === last ? first : null);
      if (!next) return;
      e.preventDefault();
      next.focus();
    };
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, [onClose]);

  // A change from ×, or Reset; or why it can't be made.
  const apply = (r: { changes?: Changes; error?: string }) => {
    if (r.changes) onChange(r.changes);
    setNote(r.error ? { text: r.error, error: true } : null);
  };

  let lastGroup = "";
  return (
    <div className="palette-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={box} className="palette shortcuts" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
        <div className="palette-title">Keyboard shortcuts</div>
        <input ref={searchBox} className="palette-input" value={q} placeholder="Find an action or a shortcut" spellCheck={false}
          aria-label="Find an action or a shortcut" onChange={(e) => setQ(e.target.value)} />
        {note && <div className={`hint shortcut-note ${note.error ? "error" : ""}`} role={note.error ? "alert" : "status"}>{note.text}</div>}
        <div className="palette-list" role="list">
          {!shown.length && <div className="hint">No action or shortcut matches.</div>}
          {shown.map((a) => {
            const heading = a.group !== lastGroup ? a.group : null;
            lastGroup = a.group;
            const mine = keys[a.id] ?? [];
            const now = setting?.id === a.id;
            return (
              <div key={a.id}>
                {heading && <div className="pop-heading">{heading}</div>}
                <div className={`shortcut ${now ? "on" : ""}`} role="listitem">
                  <span className="label">{a.title}</span>
                  {now ? (
                    <span className="keys recording" aria-live="polite">Press the keys… Esc cancels</span>
                  ) : (
                    <span className="shortcut-keys">
                      {mine.map((k) => (
                        <span key={k} className="keys chip">
                          {formatChord(k)}
                          <button className="link chip-x" title={`Remove ${formatChord(k)}`} aria-label={`Remove ${formatChord(k)} from ${a.title}`}
                            onClick={() => apply(removeChord(changes, a.id, k, all))}>×</button>
                        </span>
                      ))}
                    </span>
                  )}
                  {!now && (
                    <span className="shortcut-actions">
                      <button className="link" data-sets={a.id} aria-label={`${mine.length ? "Change" : "Set"} the shortcut for ${a.title}`}
                        onClick={() => { setNote(null); setSetting({ id: a.id, add: false }); }}>{mine.length ? "Change" : "Set"}</button>
                      {mine.length > 0 && (
                        <button className="link" aria-label={`Add another shortcut for ${a.title}`} onClick={() => { setNote(null); setSetting({ id: a.id, add: true }); }}>Add</button>
                      )}
                      {changed(changes, a.id) && (
                        <button className="link" aria-label={`Reset the shortcut for ${a.title}`} onClick={() => apply(resetAction(changes, a.id, all))}>Reset</button>
                      )}
                    </span>
                  )}
                  {now && <span className="shortcut-actions"><button ref={cancel} className="link" onClick={() => setSetting(null)}>Cancel</button></span>}
                </div>
              </div>
            );
          })}
        </div>
        <div className="palette-foot">
          Shortcuts with ⌘ or ⌃ work while you type; others, once you aren't typing in a box or using a dialog. In a terminal, only ⌘ shortcuts and ⌃` do.
        </div>
        <div className="form-actions">
          <button disabled={!Object.keys(changes).length} onClick={() => { onChange({}); setNote({ text: "Every shortcut is back to its default.", error: false }); }}>Reset all</button>
          <button className="primary" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}

/** The actions with each group's together, the groups in the order they first come. */
function byGroup(list: Action[]) {
  const groups = [...new Set(list.map((a) => a.group))];
  return [...list].sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group));
}
