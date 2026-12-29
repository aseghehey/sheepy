import type { CSSProperties, ReactNode } from "react";

// A tone is a name; its colours are CSS variables named after it
// (--badge-<tone>-fg, -bg, -border, in styles.css or set by whoever adds
// the tone), with neutral's where a tone has none. A name that couldn't be
// a variable's is neutral.
const TONE = /^[a-z][a-z0-9-]*$/;

/** The style that gives a badge its tone's colours. */
export function toneStyle(tone: string): CSSProperties {
  const t = TONE.test(tone) ? tone : "neutral";
  const of = (part: string) => `var(--badge-${t}-${part}, var(--badge-neutral-${part}))`;
  return { "--b-fg": of("fg"), "--b-bg": of("bg"), "--b-border": of("border") } as CSSProperties;
}

/**
 * One badge: a label, with an icon before it and a spinner while `busy`.
 * With `onClick` it's a button (focusable, Enter and Space press it), told
 * its own element (to anchor a popover to); else plain text. `compact` shows
 * the icon alone, its label in the tooltip and its name (a badge without an
 * icon keeps its label). A label too long for the badge ends in an ellipsis,
 * its whole text in the tooltip. `size="sm"`: smaller, for tags in a list
 * (the sidebar's rows). `id` is set as `data-badge-id`; `width` holds it to
 * that many pixels, its label truncated; `truncated`: its label is cut
 * short anyway (it's longer than a label may be), so the tooltip has it. `ghost`: drawn only to be measured
 * (BadgeRow), its label in CSS so it isn't text a reader or a test finds.
 */
export function Badge({ tone = "neutral", icon, label, title, onClick, busy = false, compact = false, size, id, width, truncated = false, ghost = false }: {
  tone?: string; icon?: ReactNode; label: string; title?: string; onClick?: (el: HTMLElement) => void; busy?: boolean; compact?: boolean;
  size?: "sm"; id?: string; width?: number; truncated?: boolean; ghost?: boolean;
}) {
  const small = compact && icon != null;
  const cut = (width != null || truncated) && !small;
  const tip = small || cut ? [label, title].filter(Boolean).join("\n") : title;
  const inner = (
    <>
      {busy && <span className="badge-busy" aria-hidden="true" />}
      {icon != null && <span className="badge-icon" aria-hidden="true">{icon}</span>}
      {!small && (ghost ? <span className="badge-label" data-label={label} /> : <span className="badge-label">{label}</span>)}
    </>
  );
  const cls = `badge${size === "sm" ? " sm" : ""}${small ? " compact" : ""}${busy ? " busy" : ""}${cut ? " cut" : ""}`;
  const style = { ...toneStyle(tone), ...(!small && width != null ? { maxWidth: `${width}px` } : {}) };
  const common = { className: cls, style, title: ghost ? undefined : tip, "data-badge-id": id };
  return onClick && !ghost
    ? <button type="button" {...common} aria-label={small ? label : undefined} onClick={(e) => onClick(e.currentTarget)}>{inner}</button>
    : <span {...common} aria-label={!ghost && small ? label : undefined} role={!ghost && small ? "img" : undefined}>{inner}</span>;
}
