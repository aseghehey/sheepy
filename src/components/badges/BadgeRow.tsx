import { Fragment, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import * as Icons from "../icons";
import { priorityOf, type BadgeSpec } from "../../lib/badges";
import { fitBadges, type Fit, type FitItem } from "../../lib/badgeFit";
import { Badge } from "./Badge";
import { BadgePopover } from "./BadgePopover";

/** An icon of components/icons.tsx by its export's name; none for a name it hasn't. */
function iconOf(name?: string) {
  const Icon = name ? (Icons as Record<string, unknown>)[name] : null;
  return typeof Icon === "function" ? (Icon as (p: { size?: number }) => ReactNode)({ size: 12 }) : undefined;
}

/** A label's floor when truncated, in CSS pixels (.badge-floor in styles.css is as wide). */
const FLOOR = 56;

type Pressed = (action: string, spec: BadgeSpec, el: HTMLElement) => void;

/**
 * Every badge's widths, from the hidden copy of the row drawn to be measured
 * (each badge whole, and as its icon), and the room the row has. All are the
 * page's pixels, so the chat's zoom cancels out; `scale` turns them back
 * into the row's own CSS pixels.
 */
function measure(fit: HTMLElement, ghost: HTMLElement, specs: BadgeSpec[]) {
  const w = (el: Element | null | undefined) => (el ? el.getBoundingClientRect().width : 0);
  const kids = [...ghost.children];
  const more = ghost.querySelector(".badge-more");
  const floorEl = ghost.querySelector(".badge-floor");
  const scale = w(floorEl) / FLOOR || 1;
  const gap = kids.length > 1 ? Math.max(0, kids[1].getBoundingClientRect().left - kids[0].getBoundingClientRect().right) : 0;
  const items: FitItem[] = specs.map((s) => {
    const whole = ghost.querySelector(`[data-ghost="${CSS.escape(s.id)}"]`);
    const icon = ghost.querySelector(`[data-ghost-compact="${CSS.escape(s.id)}"]`);
    const full = w(whole);
    const label = w(whole?.querySelector(".badge-label"));
    return { id: s.id, order: s.order, priority: priorityOf(s), danger: s.tone === "danger", full,
      compact: icon ? w(icon) : null, min: Math.min(full, full - label + FLOOR * scale) };
  });
  // Labels longer than a label may be (.badge-label's max-width): cut short at any width.
  const long = specs.filter((s) => {
    const l = ghost.querySelector(`[data-ghost="${CSS.escape(s.id)}"] .badge-label`) as HTMLElement | null;
    return l != null && l.scrollWidth > l.clientWidth + 1;
  }).map((s) => s.id);
  return { input: { width: w(fit), gap, more: w(more), items }, scale, long };
}

const same = (a: Fit | null, b: Fit | null) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The slim row of badges above the message box, in the order given
 * (lib/badges.ts composerBadges). It's measured as it's drawn and whenever
 * its room or its badges' sizes change (the window, the sidebar, the chat's
 * width and zoom, a label), and fitted by lib/badgeFit.ts: when they don't
 * all fit, the lowest priority give way first, to their icon, then into a
 * "+N" button that lists them (on hover, or pressed), then their labels
 * truncate. A badge with an `action` is a button, and `onAction` is told its
 * action, its spec and the element to anchor a popover to (for one folded
 * into "+N", that button). Nothing is drawn without badges. What the busy
 * ones say is also told to assistive tech as it changes (a polite live
 * region), as the row itself isn't one: it would read out every badge.
 */
export function BadgeRow({ specs, onAction }: { specs: BadgeSpec[]; onAction?: Pressed }) {
  const fitEl = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const moreEl = useRef<HTMLButtonElement>(null);
  const [fit, setFit] = useState<{ fit: Fit; scale: number } | null>(null);
  const [long, setLong] = useState<string[]>([]);
  const [pinned, setPinned] = useState(false);
  const [hover, setHover] = useState(false);
  const leave = useRef<ReturnType<typeof setTimeout> | null>(null);
  const specsNow = useRef(specs);
  specsNow.current = specs;

  const refit = useCallback(() => {
    const f = fitEl.current, g = ghost.current;
    if (!f || !g) return;
    const { input, scale, long: cut } = measure(f, g, specsNow.current);
    setLong((was) => (was.join("\u0000") === cut.join("\u0000") ? was : cut));
    // Not laid out (hidden, or no layout at all): everything as it is.
    const next = input.width > 0 ? { fit: fitBadges(input), scale } : null;
    setFit((was) => (same(was?.fit ?? null, next?.fit ?? null) && was?.scale === next?.scale ? was : next));
  }, []);

  // Before the window paints: whenever the badges change, and whenever the
  // room or the badges' sizes do (the copy measured changes size with them).
  useLayoutEffect(refit);
  const any = specs.length > 0;
  useLayoutEffect(() => {
    if (!any || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => refit());
    if (fitEl.current) ro.observe(fitEl.current);
    if (ghost.current) ro.observe(ghost.current);
    return () => ro.disconnect();
  }, [any, refit]);

  const hidden = fit ? specs.filter((s) => fit.fit.hidden.includes(s.id)) : [];
  const open = hidden.length > 0 && (pinned || hover);
  useLayoutEffect(() => { if (!hidden.length) { setPinned(false); setHover(false); } }, [hidden.length]);
  useLayoutEffect(() => () => { if (leave.current) clearTimeout(leave.current); }, []);
  if (!any) return null;

  const of = new Map(fit?.fit.badges.map((b) => [b.id, b]) ?? []);
  const press = (s: BadgeSpec, from: "row" | "more") => (s.action && onAction ? (el: HTMLElement) => {
    if (from === "more") { setPinned(false); setHover(false); }
    onAction(s.action!, s, from === "more" && moreEl.current ? moreEl.current : el);
  } : undefined);
  const hoverOn = () => { if (leave.current) clearTimeout(leave.current); leave.current = null; setHover(true); };
  const hoverOff = () => { if (leave.current) clearTimeout(leave.current); leave.current = setTimeout(() => setHover(false), 200); };
  const said = specs.filter((s) => s.busy).map((s) => s.label).join(", ");
  const names = hidden.map((s) => s.label).join(", ");

  return (
    <div className="badge-row" role="group" aria-label="About this session">
      <div className="badge-fit" ref={fitEl}>
        {specs.map((s) => {
          const f = of.get(s.id);
          if (f?.mode === "hidden") return null;
          return <Badge key={s.id} id={s.id} tone={s.tone} icon={iconOf(s.icon)} label={s.label} title={s.title} busy={s.busy}
            compact={f?.mode === "compact"} truncated={long.includes(s.id)} width={f?.width != null ? f.width / (fit?.scale ?? 1) : undefined} onClick={press(s, "row")} />;
        })}
        {hidden.length > 0 && (
          <button ref={moreEl} type="button" className="badge badge-more" aria-haspopup="dialog" aria-expanded={open}
            aria-label={`${hidden.length} more: ${names}`} title={names}
            onClick={() => { if (pinned) { setPinned(false); setHover(false); } else setPinned(true); }} onMouseEnter={hoverOn} onMouseLeave={hoverOff}>
            +{hidden.length}
          </button>
        )}
      </div>
      {hidden.length > 0 && moreEl.current && (
        <BadgePopover open={open} anchor={moreEl.current} label={`${hidden.length} more about this session`} className="badge-more-list" focus={pinned}
          onClose={() => { setPinned(false); setHover(false); }} onMouseEnter={hoverOn} onMouseLeave={hoverOff}>
          {hidden.map((s) => (
            <Badge key={s.id} id={s.id} tone={s.tone} icon={iconOf(s.icon)} label={s.label} title={s.title} busy={s.busy} truncated={long.includes(s.id)} onClick={press(s, "more")} />
          ))}
        </BadgePopover>
      )}
      {/* The row as it would be with room for everything, to measure: each
          badge whole and as its icon, the "+N" button and a label's floor. */}
      <div className="badge-measure" aria-hidden="true">
        <div className="badge-ghost" ref={ghost}>
          <span className="badge badge-more">+{specs.length < 10 ? 9 : specs.length}</span>
          {specs.map((s) => (
            <Fragment key={s.id}>
              <span data-ghost={s.id}><Badge ghost tone={s.tone} icon={iconOf(s.icon)} label={s.label} busy={s.busy} /></span>
              {iconOf(s.icon) != null && <span data-ghost-compact={s.id}><Badge ghost tone={s.tone} icon={iconOf(s.icon)} label={s.label} busy={s.busy} compact /></span>}
            </Fragment>
          ))}
          <span className="badge-floor" />
        </div>
      </div>
      <span className="badge-said" role="status" aria-live="polite">{said}</span>
    </div>
  );
}
