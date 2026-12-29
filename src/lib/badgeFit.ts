// How the badges above the message box fit their row: a pure function from
// the row's width and each badge's measured widths to what's shown in full,
// shrunk to its icon, truncated, or folded into "+N". BadgeRow measures and
// draws; everything it decides is decided here, so it's tested as a function.
//
// When they don't all fit at full size, the row gives way in passes, the
// lowest priority first each time (equal priorities: the later in the row
// first, as `order` then the row place say):
//   1. shrink to its icon, each badge that has one;
//   2. fold into "+N" (never a danger badge, nor the most important badge
//      left, which truncates instead);
//   3. truncate labels, the longest first, down to each one's floor;
//   4. only if even that can't fit (a row narrower than its floors): fold
//      what's left, danger badges too, so nothing ever overflows.

export type FitItem = {
  id: string;
  /** Its place in the row (BadgeSpec.order). */
  order: number;
  /** 0–100, higher keeps its full form longer (lib/badges.ts priorityOf). */
  priority: number;
  /** A danger badge is never folded while it can be shown at all. */
  danger?: boolean;
  /** Its width with its whole label. */
  full: number;
  /** Its width as its icon alone; null or absent: it has no icon. */
  compact?: number | null;
  /** Its narrowest with its label truncated (no wider than `full`). */
  min: number;
};

export type FitInput = {
  /** The row's width for badges. */
  width: number;
  /** The space between two badges. */
  gap: number;
  /** The width of the "+N" button. */
  more: number;
  /** The badges, in the row's order. */
  items: FitItem[];
};

export type Fitted = {
  id: string;
  mode: "full" | "compact" | "hidden";
  /** Set when its label is truncated: the width it's held to. */
  width?: number;
};

/** Each badge, in the order given, as it's to be drawn; `hidden`: the ids folded into "+N", in order. */
export type Fit = { badges: Fitted[]; hidden: string[] };

/** The order in which badges give way: lowest priority first, then the later in the row. */
export function givingWay(items: FitItem[]): number[] {
  return items.map((_, i) => i).sort((a, b) =>
    items[a].priority - items[b].priority || items[b].order - items[a].order || b - a);
}

export function fitBadges({ width, gap, more, items }: FitInput): Fit {
  const room = Math.max(0, Number.isFinite(width) ? width : 0);
  const mode: Fitted["mode"][] = items.map(() => "full");
  const caps: (number | undefined)[] = items.map(() => undefined);
  const wide = (i: number, floor: boolean) => (mode[i] === "compact" ? items[i].compact! : floor ? Math.min(items[i].full, items[i].min) : items[i].full);
  const total = (floor: boolean) => {
    let n = 0, sum = 0, folded = false;
    items.forEach((_, i) => { if (mode[i] === "hidden") folded = true; else { n++; sum += wide(i, floor); } });
    const parts = n + (folded ? 1 : 0);
    return sum + (folded ? more : 0) + gap * Math.max(0, parts - 1);
  };
  // A hair of slack, for measurements in fractions of a pixel.
  const fits = (floor = false) => total(floor) <= room + 0.5;
  const done = (): Fit => ({
    badges: items.map((it, i) => ({ id: it.id, mode: mode[i], ...(caps[i] != null ? { width: caps[i] } : {}) })),
    hidden: items.filter((_, i) => mode[i] === "hidden").map((it) => it.id),
  });
  if (!items.length || fits()) return done();
  const order = givingWay(items);

  // 1. Icons.
  for (const i of order) {
    const c = items[i].compact;
    if (c == null || !(c < items[i].full)) continue;
    mode[i] = "compact";
    if (fits()) return done();
  }
  // 2. Fold, but never a danger badge, nor the last one standing.
  const top = order[order.length - 1];
  for (const i of order) {
    if (i === top || items[i].danger) continue;
    mode[i] = "hidden";
    if (fits()) return done();
  }
  // 3. Truncate; 4. else fold what's left until the floors fit.
  for (const i of [-1, ...order]) {
    if (i >= 0) mode[i] = "hidden";
    if (fits(true)) { truncate(); return done(); }
  }
  return done();

  // The room left for labels, shared out as water fills: the longest are cut
  // to one level, none below its floor nor above its whole label.
  function truncate() {
    const open = items.map((_, i) => i).filter((i) => mode[i] === "full" && items[i].min < items[i].full);
    const fixed = total(true) - open.reduce((n, i) => n + items[i].min, 0);
    const left = room - fixed;
    const at = (level: number) => open.reduce((n, i) => n + Math.min(items[i].full, Math.max(items[i].min, level)), 0);
    let lo = 0, hi = Math.max(0, ...open.map((i) => items[i].full));
    for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; if (at(mid) <= left) lo = mid; else hi = mid; }
    for (const i of open) {
      // (Bisection lands a hair under the level: not a pixel less for it.)
      const w = Math.floor(Math.min(items[i].full, Math.max(items[i].min, lo)) + 1e-6);
      if (w < items[i].full) caps[i] = w;
    }
  }
}
