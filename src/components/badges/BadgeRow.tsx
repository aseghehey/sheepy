import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import * as Icons from "../icons";
import type { BadgeSpec } from "../../lib/badges";
import { Badge } from "./Badge";

/** An icon of components/icons.tsx by its export's name; none for a name it hasn't. */
function iconOf(name?: string) {
  const Icon = name ? (Icons as Record<string, unknown>)[name] : null;
  return typeof Icon === "function" ? (Icon as (p: { size?: number }) => ReactNode)({ size: 12 }) : undefined;
}

/**
 * The slim row of badges above the message box, in the order given
 * (lib/badges.ts composerBadges). When they don't fit, every badge with an
 * icon goes compact; once there's room again, they open up. A badge with
 * an `action` is a button, and `onAction` is told its action when pressed.
 * Nothing is drawn without badges. What the busy ones say is also told to
 * assistive tech as it changes (a polite live region), as the row itself
 * isn't one: it would read out every badge at every change.
 */
export function BadgeRow({ specs, onAction }: { specs: BadgeSpec[]; onAction?: (action: string, spec: BadgeSpec) => void }) {
  const row = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = row.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [specs.length > 0]);
  // Whenever what's shown or the room changes, try them at full size; if
  // they overflow, compact, before the window paints either.
  const shape = specs.map((s) => `${s.id}\u0000${s.label}\u0000${s.icon ?? ""}`).join("\u0001");
  useLayoutEffect(() => setCompact(false), [shape, width]);
  useLayoutEffect(() => {
    const el = row.current;
    if (el && !compact && el.scrollWidth > el.clientWidth + 1) setCompact(true);
  });
  if (!specs.length) return null;
  const said = specs.filter((s) => s.busy).map((s) => s.label).join(", ");
  return (
    <div className="badge-row" ref={row} role="group" aria-label="About this session">
      {specs.map((s) => (
        <Badge key={s.id} tone={s.tone} icon={iconOf(s.icon)} label={s.label} title={s.title} busy={s.busy} compact={compact}
          onClick={s.action && onAction ? () => onAction(s.action!, s) : undefined} />
      ))}
      <span className="badge-said" role="status" aria-live="polite">{said}</span>
    </div>
  );
}
