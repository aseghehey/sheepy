// Moving through a menu's rows from the keyboard and the pointer: one active
// row at a time, for components/Menu.tsx. Either the menu holds the focus
// (its list is focusable: `listProps` carries its keys), or another control
// keeps it (the message box, whose typing narrows the slash menu): that
// control calls `onKeyDown` from its own handler and takes `ownerProps`, so
// assistive tech hears the active row while the caret stays put.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

/** How long type-ahead keeps what was typed before starting afresh. */
export const TYPE_AHEAD_MS = 600;

export type MenuNavOptions = {
  /** How many rows there are. */
  count: number;
  /** A row chosen: Enter, or a click. */
  onPick: (i: number) => void;
  /** Escape. */
  onClose?: () => void;
  /** Tab, for a menu that completes with it (the slash menu); without, Tab moves the focus on as usual. */
  onTab?: (i: number) => void;
  /** A row's words, for type-ahead (a menu holding the focus); without, typing isn't the menu's. */
  labelOf?: (i: number) => string;
  /** Rows that can't be picked: the keys and the pointer pass over them, and Enter doesn't pick one. */
  disabled?: (i: number) => boolean;
  /** The row active at first. */
  initial?: number;
  /** The menu's list takes the focus (else another control keeps it). */
  holdsFocus?: boolean;
};

/**
 * The active row and the handlers that move it: ↑ and ↓ (round the list),
 * Home and End (in a list holding the focus), Enter to pick, Tab when `onTab` takes it, Escape to close,
 * type-ahead by `labelOf`, and the pointer over a row making it active,
 * all passing over `disabled` rows. The active row is kept scrolled into
 * view. `onKeyDown` says whether it took the key (and then prevents its
 * default).
 */
export function useMenuNav({ count, onPick, onClose, onTab, labelOf, disabled, initial = 0, holdsFocus = false }: MenuNavOptions) {
  const listId = useId();
  const [chosen, setActive] = useState(initial);
  const off = (i: number) => disabled?.(i) ?? false;
  /** The first row after `from`, `step` at a time round the list, that isn't disabled; `from` itself when none is. */
  const next = (from: number, step: 1 | -1) => {
    for (let n = 1; n <= count; n++) {
      const i = (((from + step * n) % count) + count) % count;
      if (!off(i)) return i;
    }
    return from;
  };
  const kept = Math.max(0, Math.min(chosen, count - 1));
  const active = count === 0 ? -1 : off(kept) ? next(kept, 1) : kept;
  const optionId = (i: number) => `${listId}-option-${i}`;
  const typed = useRef({ text: "", at: 0 });

  useEffect(() => { setActive(initial); }, [initial]);
  useLayoutEffect(() => {
    if (active >= 0) document.getElementById(optionId(active))?.scrollIntoView?.({ block: "nearest" });
  }, [active, count]);

  /** The next row from `from` whose words start with what's been typed (the same letter again: the next such row). */
  const typeAhead = (key: string, now: number) => {
    const t = typed.current;
    t.text = now - t.at > TYPE_AHEAD_MS ? key : t.text + key;
    t.at = now;
    const want = t.text.toLowerCase();
    const again = [...want].every((ch) => ch === want[0]);
    const prefix = again ? want[0] : want;
    for (let step = again ? 1 : 0; step <= count; step++) {
      const i = (active + step) % count;
      if (!off(i) && labelOf!(i).toLowerCase().startsWith(prefix)) return i;
    }
    return -1;
  };

  const onKeyDown = (e: KeyboardEvent): boolean => {
    if (e.nativeEvent?.isComposing) return false;
    const take = (then: () => void) => { e.preventDefault(); then(); return true; };
    // Escape closes even an empty menu (filtered to nothing, or still loading).
    if (e.key === "Escape") return onClose ? take(onClose) : false;
    if (count === 0) return false;
    const pickable = !off(active);
    switch (e.key) {
      case "ArrowDown": return take(() => setActive(next(active, 1)));
      case "ArrowUp": return take(() => setActive(next(active, -1)));
      // In a box that keeps the focus, Home and End move its caret.
      case "Home": return holdsFocus ? take(() => setActive(next(count - 1, 1))) : false;
      case "End": return holdsFocus ? take(() => setActive(next(0, -1))) : false;
      case "Enter": return e.shiftKey ? false : take(() => { if (pickable) onPick(active); });
      case "Tab": return onTab && !e.shiftKey ? take(() => { if (pickable) onTab(active); }) : false;
      default: {
        if (!labelOf || e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey || (e.key === " " && !typed.current.text)) return false;
        const i = typeAhead(e.key, Date.now());
        if (i >= 0) setActive(i);
        e.preventDefault();
        return true;
      }
    }
  };

  return {
    active,
    setActive,
    onKeyDown,
    /** A row's MenuItem props: its id, whether it's active or disabled, and the pointer's way to make it active and pick it. */
    itemProps: (i: number) => ({
      id: optionId(i), active: i === active, disabled: off(i),
      onHover: () => { if (i !== active && !off(i)) setActive(i); }, onPick: () => onPick(i),
    }),
    /** The list's: its id and active row, and with `holdsFocus` the focus and keys. */
    listProps: {
      id: listId,
      "aria-activedescendant": active >= 0 ? optionId(active) : undefined,
      ...(holdsFocus ? { tabIndex: 0, onKeyDown: (e: KeyboardEvent) => { onKeyDown(e); } } : {}),
    },
    /** For the control that keeps the focus: which list it drives, and its active row. */
    ownerProps: { "aria-controls": listId, "aria-activedescendant": active >= 0 ? optionId(active) : undefined },
  };
}
