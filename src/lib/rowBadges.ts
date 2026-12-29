// The small badges after a session's title in the sidebar (and in Archived):
// which agent it is, that it's a fork, that it's a shell Sheepy left. As the
// badges above the message box (lib/badges.ts), each kind comes from a
// provider, a file in src/lib/rowBadges/ whose default export is a pure
// function from what's known of the row (RowView) to its badges
// (RowBadgeSpec[]), found by its file: adding a kind is adding a file there.
// rowBadges runs them all, each on its own (one that throws or returns
// nonsense gives none, and the others still show), in a stable order.
// components/RowBadges.tsx draws them, each the same small icon-only Badge.

/**
 * What a provider sees of a row: plain data. Fields may be added; a
 * provider reads only those it needs, and says nothing where its data
 * isn't there (an Archived row has an agent, but is never a shell).
 */
export type RowView = {
  /** The session's agent ("claude", "codex", "kiro"…), when known. */
  agent?: unknown;
  /** A fork of another conversation. */
  forked?: boolean;
  /** A shell Sheepy left where a conversation moved on from. */
  shell?: boolean;
  /** Being closed: a row on its way out shows none of its tags. */
  closing?: boolean;
};

/**
 * One row badge. Always icon-only, so every row badge is one size: `icon`
 * names an icon in components/icons.tsx, and `label` is what it says, on
 * hover and to assistive tech (with `title`, more, on hover). `tone` names
 * its colours (`--badge-<tone>-fg`, `-bg`, `-border`, as a composer badge).
 * `order` places it after the title (smallest first); `priority`, 0–100,
 * is how long it stays as the sidebar narrows: below NARROW_KEEPS it hides
 * in a narrow sidebar (styles.css), the others stay.
 */
export type RowBadgeSpec = {
  id: string;
  tone: string;
  icon: string;
  label: string;
  title?: string;
  order: number;
  priority: number;
};

export type RowBadgeProvider = (row: RowView) => RowBadgeSpec[];
export type RowRegistered = { name: string; provide: RowBadgeProvider };

/** Where each kind goes after the title, left to right: who it is, then what it is. */
export const ROW_ORDER = { who: 0, what: 10 } as const;

/** In a narrow sidebar (250 px or less), the badges below this priority hide. */
export const NARROW_KEEPS = 50;

/** The providers, by file name: one per file in ./rowBadges/, its default export. */
const found = import.meta.glob<{ default?: unknown }>("./rowBadges/*.ts", { eager: true });
export const ROW_PROVIDERS: RowRegistered[] = Object.keys(found).sort().flatMap((path) => {
  const provide = found[path].default;
  return typeof provide === "function" ? [{ name: path.replace(/^.*\/|\.ts$/g, ""), provide: provide as RowBadgeProvider }] : [];
});

const isSpec = (s: unknown): s is RowBadgeSpec => {
  const b = s as RowBadgeSpec;
  return Boolean(b) && typeof b === "object" && typeof b.id === "string" && b.id !== "" && typeof b.label === "string" && b.label !== ""
    && typeof b.tone === "string" && typeof b.icon === "string" && b.icon !== "";
};

/**
 * Every provider's badges for `row`, in order: by `order`, then by the
 * provider's name, then as the provider listed them. A provider that throws,
 * or returns something that isn't a list, gives none (`onError` hears of
 * it); a badge without an id, label, tone or icon is left out, and so is one
 * whose id an earlier badge has. A priority that isn't a number is 50.
 */
export function rowBadges(row: RowView, providers: RowRegistered[] = ROW_PROVIDERS, onError: (name: string, e: unknown) => void = warn): RowBadgeSpec[] {
  const out: { spec: RowBadgeSpec; at: number }[] = [];
  const ids = new Set<string>();
  for (const { name, provide } of providers) {
    let given: unknown;
    try { given = provide(row); } catch (e) { onError(name, e); continue; }
    if (!Array.isArray(given)) { if (given != null) onError(name, new Error("it didn't return a list")); continue; }
    for (const s of given) {
      if (!isSpec(s) || ids.has(s.id)) continue;
      ids.add(s.id);
      out.push({ spec: { ...s, order: Number.isFinite(s.order) ? s.order : 0, priority: Number.isFinite(s.priority) ? s.priority : 50 }, at: out.length });
    }
  }
  return out.sort((a, b) => a.spec.order - b.spec.order || a.at - b.at).map((x) => x.spec);
}

function warn(name: string, e: unknown) {
  console.warn(`row badges: the ${name} provider failed: ${e instanceof Error ? e.message : String(e)}`);
}
