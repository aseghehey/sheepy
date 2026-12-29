import { useLayoutEffect, useRef, type RefObject } from "react";

// Things that open over the chat and close again (a card, a picker, a
// confirm): Escape closes the topmost one wherever the focus is, and a
// press outside it closes it too. They stack in the order they opened, so
// two open at once close one at a time, the last opened first; none is
// left that nothing closes. Escape is taken before anything under the
// focus sees it (the message box would stop the agent with it).

export type Closed = "escape" | "outside";

interface Layer {
  box: () => HTMLElement | null;
  // What opened it: a press there is the opener's own (it toggles), not a
  // press outside.
  anchor: () => HTMLElement | null;
  close: (how: Closed) => void;
}

const stack: Layer[] = [];

// Whether `t` is in a dialog of its own that isn't a layer (a palette over
// everything): what happens there is that dialog's, not the layer's. A
// layer opened from in a dialog (from its anchor there) is that dialog's.
function elsewhere(top: Layer, t: EventTarget | null) {
  const modal = t instanceof Element ? t.closest('[aria-modal="true"], .palette-backdrop') : null;
  const box = top.box();
  const anchor = top.anchor();
  if (!modal || !box || box.contains(modal) || modal.contains(box)) return false;
  return !(anchor && modal.contains(anchor));
}

function onKey(e: KeyboardEvent) {
  const top = stack[stack.length - 1];
  if (!top || e.key !== "Escape" || e.isComposing || elsewhere(top, e.target)) return;
  e.preventDefault();
  e.stopPropagation();
  top.close("escape");
}

function onDown(e: Event) {
  const top = stack[stack.length - 1];
  const t = e.target as Node | null;
  if (!top || !t || elsewhere(top, t)) return;
  if (top.box()?.contains(t) || top.anchor()?.contains(t)) return;
  top.close("outside");
}

function listen(on: boolean) {
  const f = on ? document.addEventListener.bind(document) : document.removeEventListener.bind(document);
  f("keydown", onKey, true);
  f("pointerdown", onDown, true);
}

/** How many are open now (for tests). */
export function openLayers() {
  return stack.length;
}

/**
 * While mounted, `box` is an open layer that `onClose` closes. `focus`:
 * the focus moves into it as it opens (to `focus.current`, else the box)
 * and back to what had it once it closes, if the focus is still in it or
 * nowhere.
 */
export function useLayer(
  box: RefObject<HTMLElement | null>,
  onClose: (how: Closed) => void,
  { anchor, focus }: { anchor?: RefObject<HTMLElement | null>; focus?: RefObject<HTMLElement | null> | true } = {},
) {
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const layer: Layer = { box: () => box.current, anchor: () => anchor?.current ?? null, close: (how) => close.current(how) };
    stack.push(layer);
    if (stack.length === 1) listen(true);
    const el = box.current;
    if (focus) {
      const to = focus === true ? el : focus.current ?? el;
      if (to && to === el && !to.hasAttribute("tabindex")) to.setAttribute("tabindex", "-1");
      to?.focus();
    }
    return () => {
      const i = stack.indexOf(layer);
      if (i >= 0) stack.splice(i, 1);
      if (stack.length === 0) listen(false);
      if (!focus) return;
      const now = document.activeElement;
      const lost = !now || now === document.body || Boolean(el?.contains(now)) || !now.isConnected;
      if (lost && before && before.isConnected && before !== document.body) before.focus();
    };
  }, []);
}
