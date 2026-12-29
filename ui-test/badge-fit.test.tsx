// How the badges above the message box fit their row: the pure fit
// (lib/badgeFit.ts), the row that measures and draws it (BadgeRow.tsx) at
// several widths and zooms, its "+N" list, and the popover a badge anchors.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Profiler, type ReactNode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { fitBadges, givingWay, type FitInput, type FitItem } from "../src/lib/badgeFit";
import { priorityOf, PRIORITY, type BadgeSpec } from "../src/lib/badges";
import { BadgeRow } from "../src/components/badges/BadgeRow";
import { Badge, toneStyle } from "../src/components/badges/Badge";
import { BadgePopover, placePopover, popoverMaxHeight, POPOVER_ROOM } from "../src/components/badges/BadgePopover";

const item = (id: string, full: number, more: Partial<FitItem> = {}): FitItem => ({ id, order: 0, priority: 50, full, min: Math.min(full, 40), ...more });
const fit = (width: number, items: FitItem[], more: Partial<FitInput> = {}) => fitBadges({ width, gap: 6, more: 30, items, ...more });
/** What each badge is drawn as: full, compact, hidden, or cut:<width>. */
const shape = (f: ReturnType<typeof fitBadges>) => Object.fromEntries(f.badges.map((b) => [b.id, b.width != null ? `cut:${b.width}` : b.mode]));

describe("a badge's priority", () => {
  it("is its own, held to 0–100, else 50", () => {
    expect(PRIORITY).toEqual({ min: 0, default: 50, max: 100 });
    expect(priorityOf({})).toBe(50);
    expect(priorityOf({ priority: 85 })).toBe(85);
    expect(priorityOf({ priority: 0 })).toBe(0);
    expect(priorityOf({ priority: -5 })).toBe(0);
    expect(priorityOf({ priority: 500 })).toBe(100);
    expect(priorityOf({ priority: NaN })).toBe(50);
    expect(priorityOf({ priority: "9" as unknown as number })).toBe(50);
  });
});

describe("fitting the badges", () => {
  it("nothing to fit: nothing", () => {
    expect(fit(300, [])).toEqual({ badges: [], hidden: [] });
    expect(fit(0, [])).toEqual({ badges: [], hidden: [] });
  });

  it("everything fits: all in full, nothing cut or folded; the gaps count, the last pixel too", () => {
    const items = [item("a", 100), item("b", 100), item("c", 100)];
    expect(fit(312, items)).toEqual({ badges: [{ id: "a", mode: "full" }, { id: "b", mode: "full" }, { id: "c", mode: "full" }], hidden: [] });
    // 300 of badges and two gaps of 6: a pixel less and the last folds (it ties, and comes last).
    expect(fit(311, items).hidden).toEqual(["c"]);
  });

  it("no room at all (zero, negative or not a number): everything folded into +N", () => {
    for (const width of [0, -10, NaN]) {
      const f = fit(width, [item("a", 100, { compact: 24 }), item("b", 80, { danger: true })]);
      expect(f.hidden).toEqual(["a", "b"]);
      expect(f.badges.every((b) => b.mode === "hidden")).toBe(true);
    }
  });

  it("one badge wider than the row truncates to the row, rather than folding away", () => {
    expect(fit(150, [item("long", 400, { min: 60 })])).toEqual({ badges: [{ id: "long", mode: "full", width: 150 }], hidden: [] });
  });

  it("one badge with an icon too wide for the row shows its icon", () => {
    expect(shape(fit(150, [item("model", 400, { compact: 28 })]))).toEqual({ model: "compact" });
  });

  it("a row narrower than a badge's floor folds it, even a danger badge: nothing overflows", () => {
    expect(fit(35, [item("a", 200, { min: 60, danger: true })]).hidden).toEqual(["a"]);
  });

  it("gives way lowest priority first: icons first, then folding, then truncating", () => {
    const items = [
      item("low", 120, { priority: 10, compact: 28, order: 0 }),
      item("mid", 120, { priority: 50, compact: 28, order: 1 }),
      item("plain", 120, { priority: 30, order: 2 }),
      item("high", 200, { priority: 90, order: 3, min: 60 }),
    ];
    // Full: 560 + 18.
    expect(shape(fit(578, items))).toEqual({ low: "full", mid: "full", plain: "full", high: "full" });
    expect(shape(fit(500, items))).toEqual({ low: "compact", mid: "full", plain: "full", high: "full" });
    expect(shape(fit(420, items))).toEqual({ low: "compact", mid: "compact", plain: "full", high: "full" });
    // Nothing left to shrink to an icon: the lowest folds first (the icon "low", then "plain").
    // Folding the icon alone wouldn't do (the +N is wider), so "plain" folds too.
    expect(fit(380, items).hidden).toEqual(["low", "plain"]);
    expect(shape(fit(300, items))).toEqual({ low: "hidden", mid: "compact", plain: "hidden", high: "full" });
    expect(shape(fit(250, items))).toEqual({ low: "hidden", mid: "hidden", plain: "hidden", high: "full" });
    // The last one standing truncates instead of folding: 200 - 6 - 30 = 164 for it.
    expect(shape(fit(200, items))).toEqual({ low: "hidden", mid: "hidden", plain: "hidden", high: "cut:164" });
  });

  it("never folds a danger badge, whatever its priority: it truncates", () => {
    const items = [item("stuck", 200, { priority: 0, danger: true, min: 60, order: 0 }), item("ok", 100, { priority: 99, order: 1 })];
    expect(shape(fit(250, items))).toEqual({ stuck: "cut:144", ok: "full" });
    expect(fit(250, items).hidden).toEqual([]);
  });

  it("truncates the longest labels first, down to one level, none below its floor", () => {
    const items = [item("long", 300, { min: 50, danger: true }), item("short", 80, { min: 50, danger: true }), item("mid", 150, { min: 50, danger: true })];
    // 530 and two gaps wanted, 400 there: only the longest is cut (to 158); at
    // 300 it's cut to where the next is too (104 each), the short one whole.
    expect(shape(fit(400, items))).toEqual({ long: "cut:158", short: "full", mid: "full" });
    expect(shape(fit(300, items))).toEqual({ long: "cut:104", short: "full", mid: "cut:104" });
    const total = (w: number) => fit(w, items).badges.reduce((n, b, i) => n + (b.width ?? items[i].full), 0) + 12;
    for (const w of [400, 300, 250, 170]) expect(total(w)).toBeLessThanOrEqual(w);
    expect(shape(fit(162, items))).toEqual({ long: "cut:50", short: "cut:50", mid: "cut:50" });
  });

  it("equal priorities give way in the reverse of order; equal orders, the later in the row first", () => {
    const tied = [item("a", 100, { order: 1, compact: 20 }), item("b", 100, { order: 2, compact: 20 }), item("c", 100, { order: 0, compact: 20 })];
    expect(givingWay(tied).map((i) => tied[i].id)).toEqual(["b", "a", "c"]);
    expect(shape(fit(300, tied))).toEqual({ a: "full", b: "compact", c: "full" });
    const same = [item("x", 100, { compact: 20 }), item("y", 100, { compact: 20 })];
    expect(givingWay(same)).toEqual([1, 0]);
    expect(shape(fit(150, same))).toEqual({ x: "full", y: "compact" });
    // And priority before either.
    const ranked = [item("p", 100, { priority: 10, order: 0 }), item("q", 100, { priority: 10, order: 5 }), item("r", 100, { priority: 5, order: 9 })];
    expect(givingWay(ranked).map((i) => ranked[i].id)).toEqual(["r", "q", "p"]);
  });

  it("the +N button and its gap take room: folding one badge must make room for it too", () => {
    // Two of 100: 206 to fit. At 180, folding "b" leaves a + gap + more = 136.
    const f = fit(180, [item("a", 100, { priority: 60 }), item("b", 100)]);
    expect(f.hidden).toEqual(["b"]);
    expect(shape(fit(120, [item("a", 100, { priority: 60, min: 40 }), item("b", 100)]))).toEqual({ a: "cut:84", b: "hidden" });
  });

  // The chat's five badges with its widths at 11.5 px, in a row of 400,
  // 560 and 820 px: the model·effort (with an icon), the Claude agent's
  // name, what it's doing, its background tasks and its context.
  const five = (activity: Partial<FitItem>, background: Partial<FitItem>, context: Partial<FitItem>): FitItem[] => [
    item("model", 125, { order: 10, priority: 35, compact: 28, min: 90 }),
    item("name", 100, { order: 20, priority: 85, min: 74 }),
    item("activity", 168, { order: 100, min: 74, ...activity }),
    item("background", 158, { order: 110, min: 74, ...background }),
    item("context", 84, { order: 200, min: 74, ...context }),
  ];
  const stuck = five({ priority: 90, danger: true }, { priority: 10 }, { priority: 25 });

  it("all five at 820 px: all in full", () => {
    expect(shape(fit(820, stuck))).toEqual({ model: "full", name: "full", activity: "full", background: "full", context: "full" });
  });

  it("all five at 560 px: the model·effort is its icon and the done background tasks fold", () => {
    const f = fit(560, stuck);
    expect(shape(f)).toEqual({ model: "compact", name: "full", activity: "full", background: "hidden", context: "full" });
    expect(f.hidden).toEqual(["background"]);
  });

  it("all five at 400 px: the stuck activity in full, the model·effort its icon, the neutral context and done tasks in +N", () => {
    const f = fit(400, stuck);
    expect(shape(f)).toEqual({ model: "compact", name: "full", activity: "full", background: "hidden", context: "hidden" });
    expect(f.hidden).toEqual(["background", "context"]);
  });

  it("while working, at 400 px: the near-full context outlasts the running tasks and the model", () => {
    const busy = five({ priority: 90 }, { priority: 40 }, { priority: 80 });
    // The model·effort (35) gives way before the running tasks (40): to its icon, then into +N.
    expect(shape(fit(400, busy))).toEqual({ model: "hidden", name: "full", activity: "full", background: "hidden", context: "full" });
    expect(shape(fit(300, busy))).toEqual({ model: "hidden", name: "hidden", activity: "full", background: "hidden", context: "hidden" });
  });
});

// jsdom lays nothing out: these give the row's copy measured the widths a
// browser would, from each badge's label (6 px a letter), its icon (+17),
// spinner (+14) and padding (+18), a label no wider than 276 (24em, as
// styles.css holds it); 28 compact, 30 the "+N", 56 the floor, with gaps
// of 6, all times the zoom; the row is __row px wide.
const letters = (el: Element) => (el.getAttribute("data-label") ?? el.textContent ?? "").length * 6;
const G = globalThis as any;
function layOut() {
  const proto = Element.prototype as any;
  const was = proto.getBoundingClientRect;
  const html = HTMLElement.prototype as any;
  const sizes = ["scrollWidth", "clientWidth"].map((k) => [k, Object.getOwnPropertyDescriptor(html, k)] as const);
  // A label's whole length, and what it's shown in.
  Object.defineProperty(html, "scrollWidth", { configurable: true, get() { return this.classList.contains("badge-label") ? letters(this) : 0; } });
  Object.defineProperty(html, "clientWidth", { configurable: true, get() { return this.classList.contains("badge-label") ? Math.min(276, letters(this)) : 0; } });
  const z = () => G.__zoom ?? 1;
  const wide = (el: Element): number => {
    if (el.classList.contains("badge-fit")) return G.__row ?? 0;
    if (el.classList.contains("badge-floor")) return 56 * z();
    if (el.classList.contains("badge-more")) return 30 * z();
    if (el.classList.contains("badge-label")) return Math.min(276, letters(el)) * z();
    const badge = el.matches("[data-ghost], [data-ghost-compact]") ? el.firstElementChild : el.classList.contains("badge") ? el : null;
    if (!badge) return 0;
    if (badge.classList.contains("compact")) return 28 * z();
    const label = badge.querySelector(".badge-label");
    return (18 + (badge.querySelector(".badge-icon") ? 17 : 0) + (badge.querySelector(".badge-busy") ? 14 : 0)) * z() + (label ? wide(label) : 0);
  };
  proto.getBoundingClientRect = function (this: Element) {
    let left = 0;
    const parent = this.parentElement;
    if (parent?.classList.contains("badge-ghost")) for (const k of parent.children) { if (k === this) break; left += wide(k) + 6 * z(); }
    const width = wide(this);
    return { left, right: left + width, width, top: 300, bottom: 322, height: 22, x: left, y: 300, toJSON() {} } as DOMRect;
  };
  return () => {
    proto.getBoundingClientRect = was;
    for (const [k, d] of sizes) if (d) Object.defineProperty(html, k, d); else delete html[k];
  };
}

// A ResizeObserver that a test can fire, as the window would on a resize.
const observers: Set<() => void> = new Set();
class FakeResize { cb: () => void; constructor(cb: () => void) { this.cb = cb; } observe() { observers.add(this.cb); } unobserve() {} disconnect() { observers.delete(this.cb); } }
const resize = (row: number, zoom = G.__zoom ?? 1) => act(() => { G.__row = row; G.__zoom = zoom; observers.forEach((cb) => cb()); });

const spec = (id: string, order: number, more: Partial<BadgeSpec> = {}): BadgeSpec => ({ id, tone: "neutral", label: id, order, ...more });
// The chat's five, as their providers give them, the agent stuck.
const FIVE: BadgeSpec[] = [
  spec("model", 10, { label: "Opus 5.5 · high", icon: "SlidersIcon", priority: 35, action: "pick-model" }),
  spec("name", 20, { label: "code-reviewer", priority: 85 }),
  spec("activity", 100, { tone: "danger", label: "May be stuck · quiet 1:30", priority: 90, action: "stop", title: "It may be stuck" }),
  spec("background", 110, { label: "2 background tasks done", priority: 10, action: "tasks" }),
  spec("context", 200, { label: "12% context", priority: 25 }),
];
const inRow = () => Object.fromEntries([...document.querySelectorAll(".badge-fit [data-badge-id]")].map((b) => [b.getAttribute("data-badge-id"), b.classList.contains("compact") ? "compact" : b.classList.contains("cut") ? "cut" : "full"]));
const more = () => document.querySelector(".badge-fit .badge-more") as HTMLButtonElement | null;

describe("the row, fitted", () => {
  let restore: () => void;
  let wasRO: unknown;
  beforeEach(() => { restore = layOut(); wasRO = G.ResizeObserver; G.ResizeObserver = FakeResize; });
  afterEach(() => { restore(); G.ResizeObserver = wasRO; observers.clear(); delete G.__row; delete G.__zoom; vi.useRealTimers(); });

  it("at 820, 560 and 400 px, and back: what's in full, an icon or behind +N, in a stable order", () => {
    G.__row = 820;
    render(<BadgeRow specs={FIVE} />);
    expect(inRow()).toEqual({ model: "full", name: "full", activity: "full", background: "full", context: "full" });
    expect(more()).toBeNull();
    // 653 px in full: at 560 the model·effort (35) is its icon, all still shown.
    resize(560);
    expect(inRow()).toEqual({ model: "compact", name: "full", activity: "full", background: "full", context: "full" });
    expect(more()).toBeNull();
    // Then the done background tasks (10) fold.
    resize(520);
    expect(inRow()).toEqual({ model: "compact", name: "full", activity: "full", context: "full" });
    expect(more()!.textContent).toBe("+1");
    resize(400);
    expect(Object.keys(inRow())).toEqual(["model", "name", "activity"]);
    expect(inRow()).toEqual({ model: "compact", name: "full", activity: "full" });
    expect(more()!.getAttribute("aria-label")).toBe("2 more: 2 background tasks done, 12% context");
    expect(screen.getByRole("img", { name: "Opus 5.5 · high" }).title).toBe("Opus 5.5 · high");
    resize(820);
    expect(inRow()).toEqual({ model: "full", name: "full", activity: "full", background: "full", context: "full" });
  });

  it("the sidebar opening, or the chat's column narrowing, is a narrower row: it refits without a new render", () => {
    G.__row = 700;
    render(<BadgeRow specs={FIVE} />);
    expect(more()).toBeNull();
    resize(360);
    expect(more()).toBeTruthy();
    for (const [id, mode] of Object.entries(inRow())) expect([id, mode]).not.toEqual([id, "cut"]);
  });

  it("zoomed, the same row holds less, and a cut label is held to the row's own pixels", () => {
    G.__row = 820;
    render(<BadgeRow specs={FIVE} />);
    expect(more()).toBeNull();
    // At 1.5x the badges are half again as wide on screen; the row isn't.
    resize(820, 1.5);
    expect(inRow()).toEqual({ model: "compact", name: "full", activity: "full", context: "full" });
    resize(820, 1);
    expect(more()).toBeNull();
  });

  it("zoomed 2x, a label cut to the room is held to the row's own pixels: 160 px of screen is 80 CSS px", () => {
    G.__row = 1000; G.__zoom = 2;
    render(<BadgeRow specs={[spec("a", 0, { label: "Reading the whole checkout flow", tone: "warn" })]} />);
    expect(inRow()).toEqual({ a: "full" });
    resize(160, 2);
    const b = document.querySelector('.badge-fit [data-badge-id="a"]') as HTMLElement;
    expect(b.classList.contains("cut")).toBe(true);
    expect(b.style.maxWidth).toBe("80px");
    expect(b.title).toBe("Reading the whole checkout flow");
  });

  it("a long activity label ends in an ellipsis at any width, its whole text in the tooltip, the rest still shown", () => {
    G.__row = 400;
    const long = "Running the whole test suite against every supported database and then some";
    const specs = [spec("activity", 100, { tone: "warn", label: long, priority: 90, busy: true, title: "Claude is working" }), spec("context", 200, { label: "62% context", tone: "warn", priority: 80 })];
    render(<BadgeRow specs={specs} />);
    // Held to 24em (276 px) of label: 308, the context 84 and a gap fit 400.
    expect(inRow()).toEqual({ activity: "cut", context: "full" });
    const b = document.querySelector('.badge-fit [data-badge-id="activity"]') as HTMLElement;
    expect(b.title).toBe(`${long}\nClaude is working`);
    expect(b.querySelector(".badge-label")!.textContent).toBe(long);
    expect(b.style.maxWidth).toBe("");
    // Narrower: the context (80) folds before the activity (90) is cut further, to 300 less the +1 and a gap.
    resize(300);
    expect(inRow()).toEqual({ activity: "cut" });
    expect(b.style.maxWidth).toBe("264px");
  });

  it("many badges: a dozen fold behind one +N, the most important kept", () => {
    G.__row = 400;
    const many = Array.from({ length: 12 }, (_, i) => spec(`b${i}`, i, { label: `badge number ${i}`, priority: i === 7 ? 99 : 50 }));
    render(<BadgeRow specs={many} />);
    const shown = Object.keys(inRow());
    expect(shown).toContain("b7");
    expect(shown.length).toBeLessThan(12);
    expect(more()!.textContent).toBe(`+${12 - shown.length}`);
    // Shown in their order, the hidden listed in theirs.
    expect(shown).toEqual([...shown].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
  });

  it("the +N list: shown on hover, gone after the pointer leaves; pressed, it stays and takes the focus; Escape gives it back", () => {
    vi.useFakeTimers();
    G.__row = 400;
    render(<BadgeRow specs={FIVE} />);
    fireEvent.mouseEnter(more()!);
    const list = screen.getByRole("dialog", { name: "2 more about this session" });
    expect([...list.querySelectorAll(".badge")].map((b) => b.textContent)).toEqual(["2 background tasks done", "12% context"]);
    expect(more()!.getAttribute("aria-expanded")).toBe("true");
    expect(list.contains(document.activeElement)).toBe(false);
    fireEvent.mouseLeave(more()!);
    act(() => { vi.advanceTimersByTime(250); });
    expect(screen.queryByRole("dialog")).toBeNull();
    // Pressed.
    more()!.focus();
    fireEvent.click(more()!);
    const pinned = screen.getByRole("dialog");
    fireEvent.mouseLeave(more()!);
    act(() => { vi.advanceTimersByTime(250); });
    expect(screen.getByRole("dialog")).toBe(pinned);
    // Nothing in it is a button (no onAction), so it takes the focus itself.
    expect(document.activeElement).toBe(pinned);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(more());
  });

  it("a press outside the +N list closes it; pressing +N again does too", () => {
    G.__row = 400;
    render(<><BadgeRow specs={FIVE} /><p>elsewhere</p></>);
    fireEvent.click(more()!);
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.pointerDown(more()!);
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.pointerDown(screen.getByText("elsewhere"));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(more()!);
    fireEvent.click(more()!);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("each badge's root says its id, and a pressed badge hands the chat its own element to anchor to", () => {
    G.__row = 820;
    const onAction = vi.fn();
    render(<BadgeRow specs={FIVE} onAction={onAction} />);
    const model = document.querySelector('.badge-fit [data-badge-id="model"]') as HTMLElement;
    expect(model.tagName).toBe("BUTTON");
    expect(document.querySelectorAll("[data-badge-id]").length).toBe(5);
    fireEvent.click(model);
    expect(onAction).toHaveBeenCalledWith("pick-model", FIVE[0], model);
  });

  it("a folded badge's action fires from the +N list, which closes, with the +N button as the anchor", () => {
    G.__row = 400;
    const onAction = vi.fn();
    render(<BadgeRow specs={FIVE} onAction={onAction} />);
    fireEvent.click(more()!);
    const list = screen.getByRole("dialog");
    // Pressed open, its first control has the focus.
    const tasks = within(list).getByRole("button", { name: "2 background tasks done" });
    expect(document.activeElement).toBe(tasks);
    expect(tasks.getAttribute("data-badge-id")).toBe("background");
    fireEvent.click(tasks);
    expect(onAction).toHaveBeenCalledWith("tasks", FIVE[3], more());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("unmeasured (no layout yet, or hidden): every badge in full, none folded", () => {
    G.__row = 0;
    render(<BadgeRow specs={FIVE} />);
    expect(Object.keys(inRow())).toEqual(["model", "name", "activity", "background", "context"]);
    expect(more()).toBeNull();
  });

  it("the copy it measures isn't read, focused or found as text", () => {
    G.__row = 820;
    render(<BadgeRow specs={FIVE} onAction={() => {}} />);
    const copy = document.querySelector(".badge-measure") as HTMLElement;
    expect(copy.getAttribute("aria-hidden")).toBe("true");
    expect(copy.querySelector("button, [title], [data-badge-id]")).toBeNull();
    expect(copy.textContent).not.toContain("code-reviewer");
    expect(screen.getAllByText("code-reviewer").length).toBe(1);
  });
});

describe("a popover anchored to a badge", () => {
  const win = { width: 800, height: 600 };
  it("goes above its anchor, below when there's no room above, never off the window's sides", () => {
    expect(placePopover({ left: 100, top: 400, bottom: 422, width: 80 }, { width: 200, height: 120 }, win)).toEqual({ left: 100, top: 274, below: false });
    expect(placePopover({ left: 100, top: 60, bottom: 82, width: 80 }, { width: 200, height: 120 }, win)).toEqual({ left: 100, top: 88, below: true });
    expect(placePopover({ left: 700, top: 400, bottom: 422, width: 80 }, { width: 200, height: 120 }, win).left).toBe(592);
    expect(placePopover({ left: -20, top: 400, bottom: 422, width: 80 }, { width: 200, height: 120 }, win).left).toBe(8);
    // No room either way: above, held to the window's top.
    expect(placePopover({ left: 0, top: 60, bottom: 82, width: 80 }, { width: 200, height: 580 }, win)).toMatchObject({ top: 8, below: false });
  });

  it("floats over the page (not in the row), focuses its first control, closes on Escape and gives the focus back", () => {
    const onClose = vi.fn();
    const { rerender } = render(<button>Opus 5.5</button>);
    const anchor = screen.getByRole("button", { name: "Opus 5.5" });
    anchor.focus();
    rerender(<><button>Opus 5.5</button><BadgePopover anchor={anchor} label="Model" onClose={onClose}><button>Sonnet</button></BadgePopover></>);
    const card = screen.getByRole("dialog", { name: "Model" });
    expect(card.parentElement).toBe(document.body);
    expect(card.classList.contains("badge-popover")).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Sonnet" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(<button>Opus 5.5</button>);
    expect(document.activeElement).toBe(anchor);
  });

  it("closes on a press outside it and its anchor, not inside; without `focus`, leaves the focus be", () => {
    const onClose = vi.fn();
    const { rerender } = render(<><button>anchor</button><p>outside</p></>);
    const anchor = screen.getByRole("button", { name: "anchor" });
    rerender(<><button>anchor</button><p>outside</p><BadgePopover anchor={anchor} label="Card" onClose={onClose} focus={false}><button>inside</button></BadgePopover></>);
    expect(document.activeElement).toBe(document.body);
    fireEvent.pointerDown(screen.getByRole("button", { name: "inside" }));
    fireEvent.pointerDown(anchor);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(screen.getByText("outside"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("flips below a badge at the window's top", () => {
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    anchor.getBoundingClientRect = () => ({ left: 10, top: 4, bottom: 26, width: 40, right: 50, height: 22, x: 10, y: 4, toJSON() {} }) as DOMRect;
    render(<BadgePopover anchor={anchor} label="Card" onClose={() => {}}>hi</BadgePopover>);
    expect(screen.getByRole("dialog").classList.contains("below")).toBe(true);
    anchor.remove();
  });

  // jsdom lays nothing out: a badge 22 px tall at y `top` in a chat
  // `chat` px tall, in a window 1000 px tall, and a popover __popH px tall.
  function laidOut(top: number, chat = 700) {
    const host = document.createElement("div");
    host.className = "chat";
    host.getBoundingClientRect = () => rect(0, 0, 900, chat);
    const anchor = document.createElement("button");
    anchor.textContent = "anchor";
    host.appendChild(anchor);
    document.body.appendChild(host);
    anchor.getBoundingClientRect = () => rect(40, top, 80, 22);
    const was = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      return this.classList.contains("badge-popover") ? rect(0, 0, 200, G.__popH ?? 100) : was.call(this);
    };
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 1000 });
    return { anchor, restore: () => { HTMLElement.prototype.getBoundingClientRect = was; host.remove(); delete G.__popH; Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 }); } };
  }
  const rect = (left: number, top: number, width: number, height: number) =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;
  // Frames, run by the test: the next one at a time.
  const frame = () => act(() => { vi.advanceTimersToNextFrame(); });
  const frames = () => { vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] }); return vi.spyOn(globalThis, "requestAnimationFrame"); };
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("is never taller than 40% of its chat, 24rem, or the room beside its badge", () => {
    // 40% of 700; 24rem of 16 px is under 40% of 1200; the room above a badge at y 100 (86) is less than below it (866).
    expect(popoverMaxHeight({ top: 600, bottom: 622 }, 700, 1000)).toBe(280);
    expect(popoverMaxHeight({ top: 600, bottom: 622 }, 1200, 1000)).toBe(384);
    expect(popoverMaxHeight({ top: 600, bottom: 622 }, 1200, 1000, 20)).toBe(480);
    expect(popoverMaxHeight({ top: 300, bottom: 322 }, 2000, 500)).toBe(286);
    expect(popoverMaxHeight({ top: 300, bottom: 322 }, 0, 500)).toBe(0);
    expect(POPOVER_ROOM).toEqual({ share: 0.4, capRem: 24 });
    const { anchor, restore } = laidOut(600);
    try {
      render(<BadgePopover anchor={anchor} label="Card" onClose={() => {}}>hi</BadgePopover>);
      expect(screen.getByRole("dialog").style.maxHeight).toBe("280px");
    } finally { restore(); }
  });

  it("places itself again when its content grows after it opens, above its badge while there's room; once a frame, only when a size changed", async () => {
    const wasRO = G.ResizeObserver;
    const seen = new Map<Element, () => void>();
    let live = 0;
    G.ResizeObserver = class { cb: () => void; constructor(cb: () => void) { this.cb = cb; live++; } observe(el: Element) { seen.set(el, this.cb); } unobserve() {} disconnect() { seen.clear(); live--; } };
    const { anchor, restore } = laidOut(600);
    const asked = frames();
    try {
      G.__popH = 100;
      let commits = 0;
      const counted = (pop: ReactNode) => <Profiler id="pop" onRender={() => { commits++; }}>{pop}</Profiler>;
      const { rerender } = render(counted(<BadgePopover anchor={anchor} label="Switch to" onClose={() => {}}><p>Loading…</p></BadgePopover>));
      const card = screen.getByRole("dialog");
      expect(card.style.top).toBe(`${600 - 6 - 100}px`);
      // It watches its own size (and its anchor's and the chat's).
      expect(seen.has(card)).toBe(true);
      expect(seen.has(anchor)).toBe(true);
      // The list it shows loads: it grows to 300 px, still room above the badge.
      G.__popH = 300;
      rerender(counted(<BadgePopover anchor={anchor} label="Switch to" onClose={() => {}}><p>Sonnet</p><p>Haiku</p></BadgePopover>));
      asked.mockClear();
      seen.get(card)!(); seen.get(card)!(); seen.get(card)!();
      expect(asked).toHaveBeenCalledTimes(1);
      await frame();
      expect(card.style.top).toBe(`${600 - 6 - 300}px`);
      expect(card.classList.contains("below")).toBe(false);
      // Told again with nothing changed: placed as it was, nothing drawn again.
      const style = card.getAttribute("style");
      const drawn = commits;
      seen.get(card)!();
      await frame();
      expect(card.getAttribute("style")).toBe(style);
      expect(commits).toBe(drawn);
      // Closed: it stops watching.
      rerender(<></>);
      expect(live).toBe(0);
    } finally { restore(); G.ResizeObserver = wasRO; }
  });

  describe("opening and closing", () => {
    const motion = (reduce: boolean) => { G.matchMedia = (q: string) => ({ matches: reduce && /reduced-motion: reduce/.test(q), addEventListener() {}, removeEventListener() {} }); };
    let style: HTMLStyleElement;
    const wasMM = G.matchMedia;
    beforeEach(() => {
      // As styles.css has it (vitest gives a test no CSS).
      style = document.createElement("style");
      style.textContent = ".badge-popover { transition: opacity 0.14s ease-out, transform 0.14s ease-out; }";
      document.head.appendChild(style);
    });
    afterEach(() => { style.remove(); G.matchMedia = wasMM; });
    const card = () => document.querySelector(".badge-popover") as HTMLElement | null;

    it("fades in on the next frame, and out before it's gone, when its owner closes it", async () => {
      motion(false);
      frames();
      const anchor = document.createElement("button");
      document.body.appendChild(anchor);
      const { rerender } = render(<BadgePopover anchor={anchor} label="Card" onClose={() => {}}><button>inside</button></BadgePopover>);
      expect(card()!.hasAttribute("data-open")).toBe(false);
      await frame();
      expect(card()!.hasAttribute("data-open")).toBe(true);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "inside" }));
      rerender(<BadgePopover open={false} anchor={anchor} label="Card" onClose={() => {}}><button>inside</button></BadgePopover>);
      // Closing: still drawn, fading, out of reach and hidden from assistive tech, the focus back on its anchor.
      const out = card()!;
      expect(out.hasAttribute("data-open")).toBe(false);
      expect(out.hasAttribute("data-closing")).toBe(true);
      expect(out.getAttribute("aria-hidden")).toBe("true");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(anchor);
      fireEvent.transitionEnd(out);
      expect(card()).toBeNull();
      // Opened again while closing, it's back.
      rerender(<BadgePopover anchor={anchor} label="Card" onClose={() => {}}>hi</BadgePopover>);
      rerender(<BadgePopover open={false} anchor={anchor} label="Card" onClose={() => {}}>hi</BadgePopover>);
      rerender(<BadgePopover open anchor={anchor} label="Card" onClose={() => {}}>hi</BadgePopover>);
      expect(screen.getByRole("dialog")).toBe(card());
      await frame();
      expect(card()!.hasAttribute("data-open")).toBe(true);
      anchor.remove();
    });

    it("with reduced motion: shown at once, and gone at once", () => {
      motion(true);
      const anchor = document.createElement("button");
      document.body.appendChild(anchor);
      const { rerender } = render(<BadgePopover anchor={anchor} label="Card" onClose={() => {}}>hi</BadgePopover>);
      expect(card()!.hasAttribute("data-open")).toBe(true);
      rerender(<BadgePopover open={false} anchor={anchor} label="Card" onClose={() => {}}>hi</BadgePopover>);
      expect(card()).toBeNull();
      anchor.remove();
    });

    it("closed with no transition in its style, it's gone at once; never opened, it isn't drawn", () => {
      motion(false);
      style.textContent = "";
      const anchor = document.createElement("button");
      document.body.appendChild(anchor);
      const { rerender } = render(<BadgePopover open={false} anchor={anchor} label="Card" onClose={() => {}}>hi</BadgePopover>);
      expect(card()).toBeNull();
      rerender(<BadgePopover anchor={anchor} label="Card" onClose={() => {}}>hi</BadgePopover>);
      expect(card()).not.toBeNull();
      rerender(<BadgePopover open={false} anchor={anchor} label="Card" onClose={() => {}}>hi</BadgePopover>);
      expect(card()).toBeNull();
      anchor.remove();
    });
  });
});

describe("a small badge (size sm)", () => {
  it("is the same badge, smaller: its class only, the same tones, icon, title, compact, busy and press", () => {
    const pressed = vi.fn();
    const { rerender } = render(<Badge size="sm" tone="accent" label="Forked" title="Forked from Fix checkout" busy onClick={pressed} />);
    const b = screen.getByRole("button", { name: "Forked" });
    expect(b.className).toBe("badge sm busy");
    expect(b.title).toBe("Forked from Fix checkout");
    for (const [k, v] of Object.entries(toneStyle("accent"))) expect(b.style.getPropertyValue(k)).toBe(v);
    fireEvent.click(b);
    expect(pressed).toHaveBeenCalledWith(b);
    rerender(<Badge size="sm" label="Shell" icon={<svg data-testid="i" />} compact />);
    const c = screen.getByRole("img", { name: "Shell" });
    expect(c.className).toBe("badge sm compact");
    expect(c.title).toBe("Shell");
  });
});
