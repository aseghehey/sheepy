// The badges above the message box: what a session is (its agent, model,
// effort), what it's doing, how full its context is. Each kind comes from
// a provider, a file in src/lib/badges/ whose default export is a pure
// function from the chat's view (ChatView) to its badges (BadgeSpec[]).
// The providers are found by their files: adding a kind of badge is adding
// a file there, nothing else. composerBadges runs them all, each on its own
// (one that throws or returns nonsense gives no badges, and the others still
// show), and puts the badges in a stable order.

/**
 * What a provider sees of a chat: plain data, so a provider stays a pure
 * function. Fields may be added; a provider reads only those it needs.
 */
export type ChatView = {
  /** The session's agent ("claude", "codex", "kiro"…), or null when not known. */
  agent: string | null;
  model?: string | null;
  effort?: string | null;
  /** "idle", "working", "blocked" (it asks), as the sidebar says. */
  state: string;
  /** What it's doing, in words, when known (herdr-core's status message). */
  activity?: string | null;
  /**
   * How much of its context window it has used, when known: `used` tokens,
   * of `max` (or `window`), compacting at `threshold` (null: it doesn't on
   * its own; absent: not said). See lib/doing.js contextLevel.
   */
  usage?: { used: number; window?: number | null; max?: number | null; threshold?: number | null } | null;
  /** Now, in ms since the epoch: for anything that counts time. */
  now?: number;
  /** The agent of its own it runs as (Claude Code's `--agent`), when it runs as one. */
  runsAs?: string | null;
  /** The efforts its model takes, as its session says: [] for a model with no effort setting; null when not said. */
  efforts?: string[] | null;
  /** Whether the chat can open its model and effort picker (`pick-model`). */
  pickModel?: boolean;
  /** Whether the chat can switch it to another of its agent's own agents (`switch-agent`). */
  switchAgent?: boolean;
  /** The agent's name in words ("Claude", "Codex"). */
  agentName?: string;
  /** What it's doing, as its helper says (lib/doing.js readDoing): its steps, background tasks, when it last said anything. */
  doing?: { steps: any[]; tasks: any[]; heard: number | null } | null;
};

/**
 * One badge. `tone` names its colours: Badge reads `--badge-<tone>-fg`,
 * `-bg` and `-border` (neutral's when a tone has none); `icon` is the name
 * of an icon in components/icons.tsx ("TerminalIcon"); `action` makes it a
 * button, whose press BadgeRow hands to the chat by that name (Chat.tsx
 * badgeActions: "tasks", "stop"; one it has none for does nothing);
 * `order` places it in the row (smallest first; see ORDER).
 */
export type BadgeSpec = {
  id: string;
  tone: string;
  icon?: string;
  label: string;
  title?: string;
  busy?: boolean;
  action?: string;
  order: number;
  /** How long it keeps its full form as the row narrows, 0–100 (50 when unsaid): the lowest gives way first. Its place is `order`'s. */
  priority?: number;
};

export type BadgeProvider = (view: ChatView) => BadgeSpec[];

/** Where each kind of badge goes in the row, left to right: who, then what it's doing, then its context. */
export const ORDER = { who: 0, doing: 100, context: 200 } as const;

export type Registered = { name: string; provide: BadgeProvider };

/** The providers, by file name: one per file in ./badges/, its default export. */
const found = import.meta.glob<{ default?: unknown }>("./badges/*.ts", { eager: true });
export const PROVIDERS: Registered[] = Object.keys(found).sort().flatMap((path) => {
  const provide = found[path].default;
  return typeof provide === "function" ? [{ name: path.replace(/^.*\/|\.ts$/g, ""), provide: provide as BadgeProvider }] : [];
});

const isSpec = (s: unknown): s is BadgeSpec => {
  const b = s as BadgeSpec;
  return Boolean(b) && typeof b === "object" && typeof b.id === "string" && b.id !== "" && typeof b.label === "string" && typeof b.tone === "string";
};

/**
 * Every provider's badges for `view`, in order: by `order`, then by the
 * provider's name, then as the provider listed them. A provider that throws,
 * or returns something that isn't a list, gives none (`onError` hears of
 * it); a badge without an id, label or tone is left out, and so is one whose
 * id an earlier badge has.
 */
export function composerBadges(view: ChatView, providers: Registered[] = PROVIDERS, onError: (name: string, e: unknown) => void = warn): BadgeSpec[] {
  const out: { spec: BadgeSpec; at: number }[] = [];
  const ids = new Set<string>();
  for (const { name, provide } of providers) {
    let given: unknown;
    try { given = provide(view); } catch (e) { onError(name, e); continue; }
    if (!Array.isArray(given)) { if (given != null) onError(name, new Error("it didn't return a list")); continue; }
    for (const s of given) {
      if (!isSpec(s) || ids.has(s.id)) continue;
      ids.add(s.id);
      out.push({ spec: { ...s, order: Number.isFinite(s.order) ? s.order : 0 }, at: out.length });
    }
  }
  return out.sort((a, b) => a.spec.order - b.spec.order || a.at - b.at).map((x) => x.spec);
}

function warn(name: string, e: unknown) {
  console.warn(`badges: the ${name} provider failed: ${e instanceof Error ? e.message : String(e)}`);
}
