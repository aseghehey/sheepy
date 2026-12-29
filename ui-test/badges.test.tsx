// The badges above the message box: the providers' registry (lib/badges.ts),
// one badge (components/badges/Badge.tsx), the row (BadgeRow.tsx), the
// tones' colours in styles.css, and the row in a working session's chat.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
// @ts-expect-error no @types/node here (as in vite.config.ts and shortcuts.test.tsx)
import { readFileSync } from "node:fs";
// @ts-expect-error the same
import { dirname, join } from "node:path";
// @ts-expect-error the same
import { fileURLToPath } from "node:url";
import { composerBadges, PROVIDERS, ORDER, type BadgeSpec, type ChatView, type Registered } from "../src/lib/badges";
import working from "../src/lib/badges/working";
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
    expect(names).toContain("working");
    expect(names).toEqual([...names].sort());
    expect(composerBadges({ ...view, state: "working" }).map((s) => s.id)).toContain("working");
  });
});

describe("the working provider", () => {
  it("says nothing unless the agent works", () => {
    for (const state of ["idle", "blocked", "exited"]) expect(working({ ...view, state })).toEqual([]);
  });

  it("says what it's doing when known, else that it's working, as a busy badge", () => {
    expect(working({ ...view, state: "working" })).toEqual([{ id: "working", tone: "warn", label: "Working…", title: "The agent is working", busy: true, order: ORDER.doing }]);
    expect(working({ ...view, state: "working", activity: "  Running tests " })[0]).toMatchObject({ label: "Running tests", title: "The agent is working: Running tests" });
    expect(working({ ...view, state: "working", activity: "   " })[0].label).toBe("Working…");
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
  // jsdom lays nothing out: the row is 300 px wide, and its badges take 120 px
  // each at full size, 30 px compact.
  const layOut = () => {
    const proto = HTMLElement.prototype as any;
    const was = [Object.getOwnPropertyDescriptor(proto, "scrollWidth"), Object.getOwnPropertyDescriptor(proto, "clientWidth")];
    Object.defineProperty(proto, "clientWidth", { configurable: true, get() { return this.classList.contains("badge-row") ? (globalThis as any).__rowWidth ?? 300 : 0; } });
    Object.defineProperty(proto, "scrollWidth", { configurable: true, get() {
      if (!this.classList.contains("badge-row")) return 0;
      return [...this.querySelectorAll(".badge")].reduce((n: number, b: Element) => n + (b.classList.contains("compact") ? 30 : 120), 0);
    } });
    return () => { Object.defineProperty(proto, "scrollWidth", was[0] ?? { configurable: true, value: 0 }); Object.defineProperty(proto, "clientWidth", was[1] ?? { configurable: true, value: 0 }); };
  };
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; delete (globalThis as any).__rowWidth; });

  it("draws nothing without badges", () => {
    const { container } = render(<BadgeRow specs={[]} />);
    expect(container.innerHTML).toBe("");
  });

  it("shows the badges in the order given, each with its icon from icons.tsx by name", () => {
    render(<BadgeRow specs={[spec("agent", 0, { label: "Claude Code", icon: "TerminalIcon" }), spec("ctx", 200, { label: "12% context", icon: "NoSuchIcon" })]} />);
    const badges = [...document.querySelectorAll(".badge-row .badge")];
    expect(badges.map((b) => b.textContent)).toEqual(["Claude Code", "12% context"]);
    expect(badges[0].querySelector(".badge-icon svg")).toBeTruthy();
    expect(badges[1].querySelector(".badge-icon")).toBeNull();
  });

  it("fits: when its badges don't, those with icons go compact, and open up again when there's room", () => {
    restore = layOut();
    const specs = [spec("a", 0, { label: "Claude Code", icon: "TerminalIcon" }), spec("b", 1, { label: "Opus 5.5", icon: "SlidersIcon" }), spec("c", 2, { label: "High", icon: "CheckIcon" })];
    const { rerender } = render(<BadgeRow specs={specs} />);
    const compact = () => [...document.querySelectorAll(".badge-row .badge")].map((b) => b.classList.contains("compact"));
    expect(compact()).toEqual([true, true, true]);
    expect(screen.getByRole("img", { name: "Opus 5.5" })).toBeTruthy();
    rerender(<BadgeRow specs={specs.slice(0, 2)} />);
    expect(compact()).toEqual([false, false]);
    expect(screen.getByText("Opus 5.5")).toBeTruthy();
  });

  it("hands a badge's action to the chat when it's pressed; one without an action, or with no one to hand it to, is no button", () => {
    const onAction = vi.fn();
    const specs = [spec("model", 0, { label: "Opus 5.5", action: "pick-model" }), spec("ctx", 1, { label: "12%" })];
    const { rerender } = render(<BadgeRow specs={specs} onAction={onAction} />);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Opus 5.5"]);
    fireEvent.click(screen.getByRole("button", { name: "Opus 5.5" }));
    expect(onAction).toHaveBeenCalledWith("pick-model", specs[0]);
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

  it("are each three variables, on every element that sets a theme, made from the theme's own colours", () => {
    for (const tone of ["neutral", "accent", "warn", "danger"]) {
      for (const part of ["fg", "bg", "border"]) {
        expect(tones[`--badge-${tone}-${part}`], `--badge-${tone}-${part}`).toMatch(/var\(--/);
      }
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

  it("an idle session's row says only what it is: nothing busy", async () => {
    serve("idle");
    render(<App />);
    fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
    await screen.findByPlaceholderText(/Message Claude/);
    const row = await waitFor(() => document.querySelector(".badge-row") as HTMLElement);
    expect(row.querySelector(".badge.busy")).toBeNull();
    expect(row.querySelector(".badge-label")?.textContent).toBe("Claude Code");
  });
});
