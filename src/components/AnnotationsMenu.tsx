import { useEffect, useLayoutEffect, useState, type KeyboardEvent } from "react";
import { BadgePopover, badgeAnchor } from "./badges/BadgePopover";
import { Menu, MenuItem } from "./Menu";
import { useMenuNav } from "./useMenuNav";
import type { Notes } from "./Annotations";

/** A quote on one line, its line breaks as spaces (the menu cuts it short with an ellipsis). */
export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * What the annotations badge opens (lib/badges/annotations.ts): a menu of
 * the finished annotations (not the one open in the dock), a row each with its number (its marker's in the
 * conversation), its quote and its comment. The row the keys or the pointer
 * are on lights its marker and its text; picking one opens it in the dock
 * to edit; × or Delete removes it. Anchored to the badge, or the "+N" it's
 * folded into, wherever that is now in the dock `within`; it closes once
 * the badge is gone.
 */
export function AnnotationsMenu({ notes, within }: { notes: Notes; within: HTMLElement | null }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const open = notes.menu != null && notes.finished.length > 0;
  // Follows the badge as the row refits (folded into "+N", or back out).
  useLayoutEffect(() => {
    const el = open ? badgeAnchor(within, "annotations") : null;
    if (el !== anchor) setAnchor(el);
  });
  if (!open || !anchor) return null;
  return (
    <BadgePopover anchor={anchor} label="Annotations" className="annos-pop" onClose={notes.closeMenu}>
      <Rows key={notes.menu!.n} notes={notes} />
    </BadgePopover>
  );
}

/**
 * The menu's rows (the finished annotations), opened at the row asked for (a
 * marker's). The active row's marker and text are lit; a marker pointed at
 * makes its row the active one, and once it's left, the active row's are lit again.
 */
function Rows({ notes }: { notes: Notes }) {
  const rows = notes.finished;
  const at = Math.max(0, rows.findIndex(({ a }) => a.id === notes.menu?.id));
  const nav = useMenuNav({
    count: rows.length, initial: at, holdsFocus: true,
    onPick: (i) => notes.edit(rows[i].a.id), onClose: notes.closeMenu, labelOf: (i) => oneLine(rows[i].a.quote),
  });
  const lit = rows[nav.active]?.a.id ?? null;
  useEffect(() => {
    if (!lit) return;
    notes.point(lit, true);
    return () => notes.point(lit, false);
  }, [lit]);
  useEffect(() => {
    const i = rows.findIndex(({ a }) => a.id === notes.hot);
    if (i >= 0) nav.setActive(i);
    else if (notes.hot == null && lit) notes.point(lit, true);
  }, [notes.hot]);
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === "Delete" || e.key === "Backspace") && lit) { e.preventDefault(); notes.remove(lit); return; }
    nav.onKeyDown(e);
  };
  return (
    <Menu label="Annotations" header="↩ edits · ⌫ removes" listProps={{ ...nav.listProps, onKeyDown: keys }}
      footer={<button type="button" className="link" onClick={notes.clear}>Remove all</button>}>
      {rows.map(({ a, n }, i) => (
        <MenuItem key={a.id} {...nav.itemProps(i)} icon={<span className="anno-num">{n}</span>} detail={oneLine(a.comment) || undefined}
          hint={<button type="button" className="anno-remove" tabIndex={-1} aria-label={`Remove annotation ${n}`} title="Remove"
            onClick={(e) => { e.stopPropagation(); notes.remove(a.id); }}>×</button>}>
          {oneLine(a.quote)}
        </MenuItem>
      ))}
    </Menu>
  );
}
