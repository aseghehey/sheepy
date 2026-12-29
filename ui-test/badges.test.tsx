// The badges above the message box: the providers' registry (lib/badges.ts),
// one badge (components/badges/Badge.tsx), the row (BadgeRow.tsx), the
// tones' colours in styles.css, and the row in a working session's chat.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
// @ts-expect-error no @types/node here (as in vite.config.ts and shortcuts.test.tsx)
import { readFileSync } from "node:fs";
// @ts-expect-error the same
import { dirname, join } from "node:path";
// @ts-expect-error the same
import { fileURLToPath } from "node:url";
import { composerBadges, PROVIDERS, ORDER, type BadgeSpec, type ChatView, type Registered } from "../src/lib/badges";
import activity from "../src/lib/badges/activity";
import background from "../src/lib/badges/background";
import context from "../src/lib/badges/context";
import { Badge, toneStyle } from "../src/components/badges/Badge";
import { BadgeRow } from "../src/components/badges/BadgeRow";
import { PALETTES, paletteVars } from "../src/lib/themes.js";
import App from "../src/App";
import { handlers } from "./tauri";

const view: ChatView = { agent: "claude", model: "claude-opus-5-5", effort: "high", state: "idle" };
const spec = (id: string, order: number, more: Partial<BadgeSpec> = {}): BadgeSpec => ({ id, tone: "neutral", label: id, order, ...more });
const provider = (name: string, provide: Registered["provide"]): Registered => ({ name, provide });

describe("the badges' registry", () => {
  it("puts every provider's badges in order: by order, then by provider, then as listed", () => {
    const out = composerBadges(view, [
      provider("a", () => [spec("a2", 200), spec("a1", 0)]),
      provider("b", () => [spec("b1", 0), spec("b2", 100), spec("b3", 0)]),
    ]);
    expect(out.map((s) => s.id)).toEqual(["a1", "b1", "b3", "b2", "a2"]);
  });

  it("gives nothing without providers, or with providers that have nothing to say", () => {
    expect(composerBadges(view, [])).toEqual([]);
    expect(composerBadges(view, [provider("quiet", () => [])])).toEqual([]);
  });

  it("keeps a provider that throws, or returns nonsense, from taking the others' badges with it", () => {
    const onError = vi.fn();
    const out = composerBadges(view, [
      provider("broken", () => { throw new Error("boom"); }),
      provider("good", () => [spec("ok", 0)]),
      provider("odd", () => "not a list" as unknown as BadgeSpec[]),
      provider("silent", () => undefined as unknown as BadgeSpec[]),
    ], onError);
    expect(out.map((s) => s.id)).toEqual(["ok"]);
    expect(onError.mock.calls.map(([name, e]) => [name, (e as Error).message])).toEqual([["broken", "boom"], ["odd", "it didn't return a list"]]);
  });

  it("tells the console of a failing provider when no one else listens", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(composerBadges(view, [provider("broken", () => { throw "plain"; })])).toEqual([]);
    expect(warn).toHaveBeenCalledWith("badges: the broken provider failed: plain");
    warn.mockRestore();
  });

  it("leaves out a badge without an id, label or tone, and a second badge with an id already shown", () => {
    const out = composerBadges(view, [
      provider("a", () => [spec("same", 0, { label: "first" }), { id: "", tone: "neutral", label: "x", order: 0 },
        { id: "nolabel", tone: "neutral", order: 0 } as unknown as BadgeSpec, null as unknown as BadgeSpec, { id: "notone", label: "x", order: 0 } as unknown as BadgeSpec]),
      provider("b", () => [spec("same", 0, { label: "second" }), spec("nan", NaN)]),
    ]);
    expect(out.map((s) => [s.id, s.label, s.order])).toEqual([["same", "first", 0], ["nan", "nan", 0]]);
  });

  it("finds its providers by their files in src/lib/badges, sorted by name", () => {
    const names = PROVIDERS.map((p) => p.name);
    expect(names).toEqual(["activity", "background", "context", "model", "runs-as"]);
    expect(composerBadges({ ...view, state: "working", usage: { used: 10, max: 100 } }).map((s) => s.id)).toEqual(["model", "activity", "context"]);
  });
});

// What the helper says it's doing (lib/doing.js readDoing), at NOW.
const NOW = 1_000_000;
const doing = (steps: any[] = [], tasks: any[] = [], heard = NOW) => ({ steps, tasks, heard, context: null, at: NOW });
const step = (tool: string, what: string | null, since: number) => ({ id: `${tool}${since}`, tool, what, since, now: null });

describe("the activity provider", () => {
  const working: ChatView = { ...view, state: "working", now: NOW, agentName: "Claude" };
  it("says nothing unless the agent works", () => {
    for (const state of ["idle", "blocked", "exited"]) expect(activity({ ...working, state, doing: doing([step("Bash", "x", 0)]) })).toEqual([]);
  });

  it("without its helper: what herdr-core says it's doing, else that it works, as a busy badge", () => {
    expect(activity({ ...view, state: "working" })).toEqual([{ id: "activity", tone: "warn", label: "Working…", title: "The agent is working", busy: true, order: ORDER.doing, priority: 90 }]);
    expect(activity({ ...working, activity: "  Running tests " })[0]).toMatchObject({ label: "Running tests", title: "Claude is working: Running tests" });
    expect(activity({ ...working, activity: "   " })[0].label).toBe("Working…");
    // Thinking, between steps.
    expect(activity({ ...working, doing: doing() })[0].label).toBe("Working…");
  });

  it("the step it's on, how long it has run, and the others beside it in the tooltip", () => {
    const one = activity({ ...working, doing: doing([step("Bash", "Run the tests", NOW - 65_000)]) });
    expect(one).toEqual([{ id: "activity", tone: "warn", label: "Run the tests · 1:05", title: "Claude is running:\nRun the tests: 1:05", busy: true, order: ORDER.doing, priority: 90 }]);
    const two = activity({ ...working, doing: doing([step("Bash", "Run the tests", NOW - 65_000), step("Read", "/srv/shop/parse.js", NOW - 2000)]) })[0];
    expect(two.label).toBe("Reading parse.js +1 · 2s");
    expect(two.title).toBe("Claude is running:\nRun the tests: 1:05\nReading parse.js: 2s");
  });

  it("once it's quieter than it would be while working: that it may be stuck, as a button that stops it", () => {
    // Bash beats every 30 s: past three missed, and past 10 minutes otherwise (lib/doing.js).
    const bash = doing([step("Bash", "Run the tests", NOW - 200_000)], [], NOW - 90_000);
    expect(activity({ ...working, doing: bash })[0].tone).toBe("warn");
    const quiet = activity({ ...working, doing: { ...bash, heard: NOW - 90_001 } })[0];
    expect(quiet).toMatchObject({ tone: "danger", label: "May be stuck · quiet 1:30", action: "stop", priority: 90 });
    expect(quiet.busy).toBeFalsy();
    expect(quiet.title).toMatch(/^Claude has said nothing for 1:30/);
    // Codex says nothing while a command runs: its stream's limit only.
    expect(activity({ ...working, agent: "codex", agentName: "Codex", doing: { ...bash, heard: NOW - 90_001 } })[0].tone).toBe("warn");
  });
});

describe("the background provider", () => {
  const task = (id: string, state: string, more: any = {}) => ({ id, kind: "command", what: `Task ${id}`, state, since: NOW - 40_000, ended: state === "running" ? null : NOW - 10_000, now: null, ...more });
  it("nothing without tasks", () => {
    expect(background(view)).toEqual([]);
    expect(background({ ...view, doing: doing() })).toEqual([]);
  });

  it("how many still run, each in the tooltip with its state, and a button that lists them", () => {
    const [b] = background({ ...view, now: NOW, doing: doing([], [task("a", "running"), task("b", "done", { kind: "agent" }), task("c", "failed")]) });
    expect(b).toEqual({ id: "background", tone: "accent", label: "1 in background", busy: true, action: "tasks", order: ORDER.doing + 10, priority: 40,
      title: "Task a: running 40s\nTask b: done in 30s\nTask c: failed after 30s" });
  });

  it("all done: how many, quiet", () => {
    expect(background({ ...view, now: NOW, doing: doing([], [task("a", "done")]) })[0]).toMatchObject({ tone: "neutral", label: "1 background task done", busy: false, priority: 10 });
    expect(background({ ...view, now: NOW, doing: doing([], [task("a", "done"), task("b", "stopped")]) })[0].label).toBe("2 background tasks done");
  });
});

describe("the context provider", () => {
  it("nothing when it isn't known", () => {
    expect(context(view)).toEqual([]);
    expect(context({ ...view, usage: null })).toEqual([]);
  });

  it("its share of the window, the tokens and where it compacts in the tooltip; warn near it, danger at it", () => {
    // Claude Code's own numbers, as recorded: a 400k window, compacting at 367k.
    const at = (used: number) => context({ ...view, agentName: "Claude", usage: { used, max: 400000, threshold: 367000 } })[0];
    expect(at(19391)).toEqual({ id: "context", tone: "neutral", label: "5% context", order: ORDER.context, priority: 25,
      title: "19,391 of 400,000 tokens of context used (5%)\nClaude compacts the conversation at 367,000 (92%)" });
    expect(at(334000)).toMatchObject({ tone: "warn", priority: 80 });
    expect(at(367000)).toMatchObject({ tone: "danger", label: "92% context", priority: 80 });
    expect(at(367000).title).toMatch(/Claude compacts the conversation now: it's past 367,000$/);
  });

  it("Codex's: where it compacts from its window; a log's: its window only; else tokens", () => {
    expect(context({ ...view, agent: "codex", agentName: "Codex", usage: { used: 100000, max: 258400 } })[0].title).toBe(
      "100,000 of 258,400 tokens of context used (39%)\nCodex compacts the conversation at 244,800 (95%)");
    expect(context({ ...view, usage: { used: 50000, window: 200000 } })[0]).toMatchObject({ label: "25% context", title: "50,000 of 200,000 tokens of context used (25%)" });
    expect(context({ ...view, usage: { used: 60 } })[0]).toMatchObject({ label: "60 tokens", title: "60 tokens of context used" });
  });
});

const Dot = () => <svg data-testid="dot" />;

describe("a badge", () => {
  it("is plain text without an action, and a button with one, pressed by click or keyboard", () => {
    const { rerender } = render(<Badge label="Opus 5.5" title="The model" />);
    const plain = screen.getByText("Opus 5.5").closest(".badge") as HTMLElement;
    expect(plain.tagName).toBe("SPAN");
    expect(plain.title).toBe("The model");
    expect(screen.queryByRole("button")).toBeNull();
    const pressed = vi.fn();
    rerender(<Badge label="Opus 5.5" title="Change the model" onClick={pressed} />);
    const button = screen.getByRole("button", { name: "Opus 5.5" });
    expect(button.getAttribute("type")).toBe("button");
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(pressed).toHaveBeenCalledTimes(1);
  });

  it("compact, shows its icon alone, with its label in the tooltip and as its name", () => {
    render(<Badge label="Claude Code" title="This session's agent" icon={<Dot />} compact />);
    const b = screen.getByRole("img", { name: "Claude Code" });
    expect(b.title).toBe("Claude Code\nThis session's agent");
    expect(b.querySelector(".badge-label")).toBeNull();
    expect(within(b).getByTestId("dot")).toBeTruthy();
    expect(b.className).toBe("badge compact");
  });

  it("compact as a button keeps its name for assistive tech", () => {
    render(<Badge label="High effort" icon={<Dot />} compact onClick={() => {}} />);
    expect(screen.getByRole("button", { name: "High effort" }).title).toBe("High effort");
  });

  it("compact without an icon keeps its label, as there's nothing else to show", () => {
    render(<Badge label="62% context" title="Context used" compact />);
    const b = screen.getByText("62% context").closest(".badge") as HTMLElement;
    expect(b.className).toBe("badge");
    expect(b.title).toBe("Context used");
  });

  it("while busy, has a spinner that assistive tech doesn't read", () => {
    render(<Badge label="Running tests" busy />);
    const b = screen.getByText("Running tests").closest(".badge") as HTMLElement;
    expect(b.className).toBe("badge busy");
    expect(b.querySelector(".badge-busy")!.getAttribute("aria-hidden")).toBe("true");
  });

  it("takes its tone's colours by name, and neutral's for a tone without them or a name that can't be one", () => {
    expect(toneStyle("agent-kiro")).toEqual({
      "--b-fg": "var(--badge-agent-kiro-fg, var(--badge-neutral-fg))",
      "--b-bg": "var(--badge-agent-kiro-bg, var(--badge-neutral-bg))",
      "--b-border": "var(--badge-agent-kiro-border, var(--badge-neutral-border))",
    });
    for (const bad of ["", "Warn", "x;color:red", "-x", "a b"]) expect(toneStyle(bad)).toEqual(toneStyle("neutral"));
    render(<Badge tone="warn" label="Working" />);
    const b = screen.getByText("Working").closest(".badge") as HTMLElement;
    expect(b.style.getPropertyValue("--b-fg")).toBe("var(--badge-warn-fg, var(--badge-neutral-fg))");
  });
});

describe("the row of badges", () => {
  it("draws nothing without badges", () => {
    const { container } = render(<BadgeRow specs={[]} />);
    expect(container.innerHTML).toBe("");
  });

  it("shows the badges in the order given, each with its icon from icons.tsx by name", () => {
    render(<BadgeRow specs={[spec("agent", 0, { label: "Claude Code", icon: "TerminalIcon" }), spec("ctx", 200, { label: "12% context", icon: "NoSuchIcon" })]} />);
    const badges = [...document.querySelectorAll(".badge-fit .badge")];
    expect(badges.map((b) => b.textContent)).toEqual(["Claude Code", "12% context"]);
    expect(badges[0].querySelector(".badge-icon svg")).toBeTruthy();
    expect(badges[1].querySelector(".badge-icon")).toBeNull();
  });

  it("hands a badge's action to the chat when it's pressed; one without an action, or with no one to hand it to, is no button", () => {
    const onAction = vi.fn();
    const specs = [spec("model", 0, { label: "Opus 5.5", action: "pick-model" }), spec("ctx", 1, { label: "12%" })];
    const { rerender } = render(<BadgeRow specs={specs} onAction={onAction} />);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Opus 5.5"]);
    fireEvent.click(screen.getByRole("button", { name: "Opus 5.5" }));
    expect(onAction).toHaveBeenCalledWith("pick-model", specs[0], screen.getByRole("button", { name: "Opus 5.5" }));
    rerender(<BadgeRow specs={specs} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("tells assistive tech what the busy badges say, politely", () => {
    render(<BadgeRow specs={[spec("agent", 0, { label: "Claude Code" }), spec("w", 100, { label: "Running tests", busy: true })]} />);
    const said = screen.getByRole("status");
    expect(said.getAttribute("aria-live")).toBe("polite");
    expect(said.textContent).toBe("Running tests");
  });
});

// The tones' colours, from styles.css, worked out for Sheepy's light and dark
// themes and every colour theme, as a browser would: color-mix in sRGB of
// "#rrggbb", "transparent" and var(--x).
describe("the tones' colours", () => {
  const css: string = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"), "utf8");
  const block = (selector: string) => {
    const at = css.indexOf(`${selector} {`);
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
  };
  const varsOf = (text: string) => Object.fromEntries([...text.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const tones = varsOf(block(":root, [data-theme-preview]"));
  const light = varsOf(block(':root, [data-theme-preview="light"], [data-theme-preview="dark"]'));
  const dark = { ...light, ...varsOf(block(':root[data-theme="dark"], [data-theme-preview="dark"]')) };
  type Rgba = [number, number, number, number];
  const hex = (h: string): Rgba => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 1];
  const colour = (v: string, theme: Record<string, string>): Rgba => {
    v = v.trim();
    if (v === "transparent") return [0, 0, 0, 0];
    if (/^#[0-9a-f]{6}$/i.test(v)) return hex(v);
    const ref = /^var\((--[\w-]+)\)$/.exec(v);
    if (ref) return colour(theme[ref[1]] ?? tones[ref[1]], theme);
    const mix = /^color-mix\(in srgb, (.+) (\d+)%, (.+)\)$/.exec(v);
    if (!mix) throw new Error(`can't read ${v}`);
    const [a, b, p] = [colour(mix[1], theme), colour(mix[3], theme), Number(mix[2]) / 100];
    // Premultiplied, as CSS mixes colours with transparency.
    const alpha = a[3] * p + b[3] * (1 - p);
    const ch = (i: number) => (alpha ? (a[i] * a[3] * p + b[i] * b[3] * (1 - p)) / alpha : 0);
    return [ch(0), ch(1), ch(2), alpha];
  };
  const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1) as Rgba;
  const lum = ([r, g, b]: Rgba) => [r, g, b].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; })
    .reduce((n, c, i) => n + c * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (x: Rgba, y: Rgba) => { const [a, b] = [lum(x), lum(y)].sort((m, n) => n - m); return (a + 0.05) / (b + 0.05); };
  const themes: [string, Record<string, string>][] = [["light", light], ["dark", dark],
    ...PALETTES.map((p) => [p.id, { ...(p.dark ? dark : light), ...paletteVars(p) }] as [string, Record<string, string>])];
  // A rule of styles.css by its whole selector, and one of its properties.
  const rule = (sel: string) => { const at = css.search(new RegExp(`(^|\\n)${sel.replace(/[.[\]]/g, "\\$&")} \\{`)); return at < 0 ? "" : css.slice(at, css.indexOf("}", at)); };
  const prop = (sel: string, name: string) => new RegExp(`(?:^|[;{\\s])${name}:\\s*([^;]+);`).exec(rule(sel))?.[1].trim() ?? "";

  it("are each three variables, on every element that sets a theme, made from the theme's own colours", () => {
    for (const tone of ["neutral", "accent", "warn", "danger"]) {
      for (const part of ["fg", "bg", "border"]) {
        expect(tones[`--badge-${tone}-${part}`], `--badge-${tone}-${part}`).toMatch(/var\(--/);
      }
    }
  });

  it("a badge's popover reads in light, dark and every colour theme: the background tasks' heading, names, states and a failure, on its card", () => {
    // styles.css: .badge-popover is var(--card) with var(--fg); in .tasks-pop the
    // heading is the accent badge's text, a task's name var(--fg), its state and "None now." QUIET,
    // a failed one's state the danger badge's text. Muted alone is too faint on
    // some themes' cards (4.3:1 in Frappé): a quarter of the text colour in it.
    const QUIET = "color-mix(in srgb, var(--muted) 75%, var(--fg))";
    expect(prop(".badge-popover", "background")).toBe("var(--card)");
    const parts: [string, string][] = [
      ["popover text", prop(".badge-popover", "color")],
      ["heading", prop(".tasks-pop .tasks-head", "color")],
      ["task", prop(".tasks-pop .status-row dt", "color")],
      ["state", prop(".tasks-pop .status-row dd", "color")],
      ["none", prop(".tasks-pop .hint", "color")],
      ["failed", prop(".tasks-pop .task-failed dd", "color").replace(/^var\((--[\w-]+), .+\)$/, "var($1)")],
    ];
    expect(parts.map(([, v]) => v)).toEqual(["var(--fg)", "var(--badge-accent-fg)", "var(--fg)", QUIET, QUIET, "var(--badge-danger-fg)"]);
    for (const [name, theme] of themes) {
      const card = over(colour(theme["--card"], theme), colour(theme["--bg"], theme));
      for (const [part, v] of parts) {
        expect(contrast(over(colour(v, theme), card), card), `${part} in ${name}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("a badge's popover shows the background tasks' dividers in light, dark and every colour theme, quietly, on its card", () => {
    // The rows' dividers and the list's edge (.status-row, .status-rows) are
    // the text colour, a little of it: the theme's --border is its card's
    // own colour in dark and several themes. Seen (1.15:1 or more against the
    // card) and no louder than a hairline (1.5:1 at most).
    const line = prop(".tasks-pop .status-rows, .tasks-pop .status-row", "border-color");
    expect(line, "the dividers' colour, from the theme's").toMatch(/var\(--/);
    for (const [name, theme] of themes) {
      const card = over(colour(theme["--card"], theme), colour(theme["--bg"], theme));
      const seen = contrast(over(colour(line, theme), card), card);
      expect(seen, `dividers in ${name}`).toBeGreaterThanOrEqual(1.15);
      expect(seen, `dividers in ${name}`).toBeLessThanOrEqual(1.5);
    }
  });

  it("read in light, dark and every colour theme: a badge's text on its background, over the window's", () => {
    for (const [name, theme] of themes) {
      for (const tone of ["neutral", "accent", "warn", "danger"]) {
        const page = colour(theme["--bg"], theme);
        const fg = colour(tones[`--badge-${tone}-fg`], theme);
        const bg = over(colour(tones[`--badge-${tone}-bg`], theme), page);
        expect(contrast(over(fg, bg), bg), `${tone} in ${name}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("in a chat", () => {
  function serve(state: string, msg?: string) {
    handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Fix checkout", labels: {},
      foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, status: msg ? { state, msg } : { state }, status_ms: 5 }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.locate = () => null;
    handlers.discover = () => ({ sessions: [] });
  }

  it("a working session's row says what it's doing, above the message box", async () => {
    serve("working", "Running the tests");
    render(<App />);
    fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
    const badge = await screen.findByText("Running the tests", { selector: ".badge-label" });
    const row = badge.closest(".badge-row") as HTMLElement;
    expect(row.closest(".dock")).toBeTruthy();
    expect(row.nextElementSibling?.className).not.toBe("badge-row");
    expect(row.querySelector(".badge.busy")).toBeTruthy();
  });

  it("an idle session has no row", async () => {
    serve("idle");
    render(<App />);
    fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
    await screen.findByPlaceholderText(/Message Claude/);
    expect(document.querySelector(".badge-row")).toBeNull();
  });
});
