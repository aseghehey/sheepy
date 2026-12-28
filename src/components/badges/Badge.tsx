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
 * With `onClick` it's a button (focusable, Enter and Space press it); else
 * plain text. `compact` shows the icon alone, its label in the tooltip and
 * its name (a badge without an icon keeps its label).
 */
export function Badge({ tone = "neutral", icon, label, title, onClick, busy = false, compact = false }: {
  tone?: string; icon?: ReactNode; label: string; title?: string; onClick?: () => void; busy?: boolean; compact?: boolean;
}) {
  const small = compact && icon != null;
  const tip = small ? [label, title].filter(Boolean).join("\n") : title;
  const inner = (
    <>
      {busy && <span className="badge-busy" aria-hidden="true" />}
      {icon != null && <span className="badge-icon" aria-hidden="true">{icon}</span>}
      {!small && <span className="badge-label">{label}</span>}
    </>
  );
  const cls = `badge${small ? " compact" : ""}${busy ? " busy" : ""}`;
  return onClick
    ? <button type="button" className={cls} style={toneStyle(tone)} title={tip} aria-label={small ? label : undefined} onClick={onClick}>{inner}</button>
    : <span className={cls} style={toneStyle(tone)} title={tip} aria-label={small ? label : undefined} role={small ? "img" : undefined}>{inner}</span>;
}
