// Sheepy's one dropdown: a compact list of choices (the slash menu, the model
// picker, the agent picker, the status cards), the same look and keys
// everywhere. Its rows' size and colours are the --menu-* tokens in
// styles/menu.css; useMenuNav.ts moves the active row. It's drawn in place:
// to float, it goes in a BadgePopover (by a badge, or by the message box).
import { useId, type HTMLAttributes, type ReactNode } from "react";

type MenuProps = {
  /** What the list is, for assistive tech ("Models"). */
  label: string;
  /** A small, quiet line above the list. */
  header?: ReactNode;
  /** Controls under the list (an effort segment): they stay in view as the list scrolls. */
  footer?: ReactNode;
  className?: string;
  /** useMenuNav's `listProps`: the list's id, active row, and keys when it holds the focus. */
  listProps?: HTMLAttributes<HTMLDivElement>;
  children: ReactNode;
};

/** A header, the list (the only part that scrolls), and a footer. */
export function Menu({ label, header, footer, className, listProps, children }: MenuProps) {
  return (
    <div className={className ? `menu ${className}` : "menu"}>
      {header != null && <div className="menu-header">{header}</div>}
      <div {...listProps} className="menu-list popover-scroll" role="listbox" aria-label={label}>{children}</div>
      {footer != null && <div className="menu-footer">{footer}</div>}
    </div>
  );
}

/** Rows under a small title ("Session"). */
export function MenuSection({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className="menu-section" role="group" aria-labelledby={id}>
      <div className="menu-section-title" id={id} role="presentation">{title}</div>
      {children}
    </div>
  );
}

type ItemProps = {
  /** The row's words. */
  children: string;
  /** Quieter words just after them ("1M context"): the first to be cut short when the row is narrow. */
  detail?: string;
  /** At the row's end ("⌘K", "<model>"); not shown on a selected row, which has its check there. */
  hint?: ReactNode;
  icon?: ReactNode;
  /** The row the keys are on (useMenuNav's `itemProps`). */
  active?: boolean;
  /** The current choice: it has a check. */
  selected?: boolean;
  disabled?: boolean;
  /** Its id, for the list's aria-activedescendant (useMenuNav's `itemProps`). */
  id?: string;
  onPick: () => void;
  /** The pointer over it (useMenuNav's `itemProps`: it becomes the active row). */
  onHover?: () => void;
};

/**
 * One row: an icon, its words and their detail, and at the end a hint or,
 * when it's the current choice, a check. Its name is its words then its
 * detail ("Opus, 1M context"); the hint describes it. A press doesn't take
 * the focus from where it is (the message box keeps its caret).
 */
export function MenuItem({ children, detail, hint, icon, active, selected, disabled, id, onPick, onHover }: ItemProps) {
  const hintId = `${useId()}-hint`;
  const end = selected ? <span className="menu-check" aria-hidden="true">✓</span>
    : hint != null ? <span className="menu-hint" id={hintId}>{hint}</span> : null;
  return (
    <div id={id} className="menu-item" role="option" aria-label={detail ? `${children}, ${detail}` : children} aria-describedby={!selected && hint != null ? hintId : undefined}
      aria-selected={!!selected} aria-disabled={disabled || undefined} data-active={active || undefined}
      onMouseMove={onHover} onMouseDown={(e) => e.preventDefault()} onClick={disabled ? undefined : onPick}>
      {icon != null && <span className="menu-icon" aria-hidden="true">{icon}</span>}
      <span className="menu-name">
        <span className="menu-label">{children}</span>
        {detail && <span className="menu-detail">{detail}</span>}
      </span>
      {end}
    </div>
  );
}
