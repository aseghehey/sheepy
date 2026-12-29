// Sheepy's one dropdown (components/Menu.tsx) and its keys
// (components/useMenuNav.ts): roles, keys, type-ahead, a menu driven from the
// message box, the active row kept in view, a row's detail, and the
// --menu-* tokens' sizes and colours in every theme.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { Menu, MenuItem, MenuSection } from "../src/components/Menu";
import { BadgePopover } from "../src/components/badges/BadgePopover";
import { TYPE_AHEAD_MS, useMenuNav } from "../src/components/useMenuNav";
import { cardOf, colour, contrast, derived, over, prop, themes } from "./cssColours";

type Row = { label: string; detail?: string; hint?: string; selected?: boolean; off?: boolean };
const MODELS: Row[] = [
  { label: "Default", hint: "recommended" }, { label: "Opus", detail: "1M context", selected: true }, { label: "Sonnet" },
  { label: "Haiku" }, { label: "Sonnet Large" },
];

/** A menu holding the focus, as a picker's would. */
function Picker({ rows = MODELS, onPick = () => {}, onClose = () => {}, onTab }: {
  rows?: Row[]; onPick?: (i: number) => void; onClose?: () => void; onTab?: (i: number) => void;
}) {
  const nav = useMenuNav({ count: rows.length, onPick, onClose, onTab, labelOf: (i) => rows[i].label, disabled: (i) => !!rows[i].off, holdsFocus: true });
  return (
    <Menu label="Models" header="Claude's models" footer={<button>Effort</button>} listProps={nav.listProps}>
      <MenuSection title="Models">
        {rows.map((r, i) => <MenuItem key={r.label} {...nav.itemProps(i)} detail={r.detail} hint={r.hint} selected={r.selected}>{r.label}</MenuItem>)}
      </MenuSection>
    </Menu>
  );
}

/** A menu the message box drives, floating by it: the focus stays in the box. */
function Typed({ onPick, onTab }: { onPick: (i: number) => void; onTab?: (i: number) => void }) {
  const [box, setBox] = useState<HTMLTextAreaElement | null>(null);
  const [open, setOpen] = useState(true);
  const nav = useMenuNav({ count: MODELS.length, onPick, onTab, onClose: () => setOpen(false) });
  return (
    <div className="chat">
      <textarea aria-label="Message" ref={setBox} {...nav.ownerProps} onKeyDown={(e) => { nav.onKeyDown(e); }} />
      {box && open && (
        <BadgePopover anchor={box} onClose={() => setOpen(false)} label="Commands" focus={false}>
          <Menu label="Commands" listProps={nav.listProps}>
            {MODELS.map((r, i) => <MenuItem key={r.label} {...nav.itemProps(i)}>{r.label}</MenuItem>)}
          </Menu>
        </BadgePopover>
      )}
    </div>
  );
}

const list = () => screen.getByRole("listbox");
const row = (name: string) => screen.getByRole("option", { name });
const activeRow = () => document.getElementById(list().getAttribute("aria-activedescendant")!)!;
const key = (el: Element, k: string, more = {}) => fireEvent.keyDown(el, { key: k, ...more });

afterEach(() => vi.restoreAllMocks());

describe("a menu", () => {
  it("is a named list of options in titled groups, with its header and footer around it, the current choice selected and checked", () => {
    render(<Picker />);
    expect(list().getAttribute("aria-label")).toBe("Models");
    expect(screen.getByRole("group", { name: "Models" })).toBeTruthy();
    expect(screen.getAllByRole("option").map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "true", "false", "false", "false"]);
    expect(screen.getByRole("option", { name: "Opus, 1M context" }).querySelector(".menu-check")).toBeTruthy();
    expect(document.querySelector(".menu > .menu-header")?.textContent).toBe("Claude's models");
    expect(document.querySelector(".menu > .menu-list.popover-scroll + .menu-footer button")).toBeTruthy();
    expect(activeRow()).toBe(row("Default"));
    expect(activeRow().getAttribute("data-active")).toBe("true");
  });

  it("moves with the arrows round the list, Home and End; Enter picks the active row; Escape closes; Tab is left alone", () => {
    const onPick = vi.fn(), onClose = vi.fn();
    render(<Picker onPick={onPick} onClose={onClose} />);
    const l = list();
    expect(l.tabIndex).toBe(0);
    key(l, "ArrowUp");
    expect(activeRow()).toBe(row("Sonnet Large"));
    key(l, "ArrowDown");
    expect(activeRow()).toBe(row("Default"));
    key(l, "ArrowDown");
    expect(activeRow()).toBe(row("Opus, 1M context"));
    key(l, "End");
    expect(activeRow()).toBe(row("Sonnet Large"));
    key(l, "Home");
    expect(activeRow()).toBe(row("Default"));
    key(l, "ArrowDown");
    key(l, "Enter");
    expect(onPick).toHaveBeenCalledWith(1);
    key(l, "Escape");
    expect(onClose).toHaveBeenCalledOnce();
    expect(key(l, "Tab"), "Tab moves the focus on, as usual").toBe(true);
  });

  it("completes with Tab when its owner asks", () => {
    const onTab = vi.fn();
    render(<Picker onTab={onTab} />);
    key(list(), "ArrowDown");
    expect(key(list(), "Tab"), "its default is prevented").toBe(false);
    expect(onTab).toHaveBeenCalledWith(1);
  });

  it("jumps to a row by typing its first letters; the same letter again goes to the next one; a pause starts afresh", () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    render(<Picker />);
    const l = list();
    key(l, "s");
    expect(activeRow()).toBe(row("Sonnet"));
    key(l, "s");
    expect(activeRow()).toBe(row("Sonnet Large"));
    key(l, "s");
    expect(activeRow(), "round to the first again").toBe(row("Sonnet"));
    now += TYPE_AHEAD_MS + 1;
    key(l, "h");
    expect(activeRow()).toBe(row("Haiku"));
    now += TYPE_AHEAD_MS + 1;
    key(l, "Home");
    key(l, "s");
    expect(activeRow()).toBe(row("Sonnet"));
    for (const k of "onnet l") key(l, k);
    expect(activeRow(), "the words typed so far, spaces too").toBe(row("Sonnet Large"));
    now += TYPE_AHEAD_MS + 1;
    key(l, "o");
    expect(activeRow()).toBe(row("Opus, 1M context"));
    key(l, "o", { metaKey: true });
    key(l, "z");
    expect(activeRow(), "nothing starts with oz, and ⌘ isn't typing").toBe(row("Opus, 1M context"));
  });

  it("keeps the active row in view as it moves", () => {
    const seen = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    render(<Picker />);
    seen.mockClear();
    key(list(), "End");
    expect(seen).toHaveBeenCalledWith({ block: "nearest" });
    expect(seen.mock.contexts[seen.mock.contexts.length - 1]).toBe(activeRow());
  });

  it("keeps its active row on the list when the list gets shorter", () => {
    const { rerender } = render(<Picker />);
    key(list(), "End");
    rerender(<Picker rows={MODELS.slice(0, 2)} />);
    expect(activeRow()).toBe(row("Opus, 1M context"));
  });

  it("makes the row under the pointer active, and picks it with a click", () => {
    const onPick = vi.fn();
    render(<Picker onPick={onPick} />);
    const haiku = screen.getByRole("option", { name: "Haiku" });
    fireEvent.mouseMove(haiku);
    expect(activeRow()).toBe(haiku);
    fireEvent.click(haiku);
    expect(onPick).toHaveBeenCalledWith(3);
  });

  it("passes over disabled rows: the first active row, the arrows, Home and End, type-ahead and the pointer; Enter and Tab never pick one", () => {
    const onPick = vi.fn(), onTab = vi.fn();
    const rows = MODELS.map((r, i) => ({ ...r, off: i === 0 || i === 2 || i === 4 }));
    render(<Picker rows={rows} onPick={onPick} onTab={onTab} />);
    const l = list();
    expect(activeRow(), "the first row is off").toBe(row("Opus, 1M context"));
    key(l, "ArrowDown");
    expect(activeRow()).toBe(row("Haiku"));
    key(l, "ArrowDown");
    expect(activeRow(), "round, past the last and the first").toBe(row("Opus, 1M context"));
    key(l, "ArrowUp");
    expect(activeRow()).toBe(row("Haiku"));
    key(l, "Home");
    expect(activeRow()).toBe(row("Opus, 1M context"));
    key(l, "End");
    expect(activeRow()).toBe(row("Haiku"));
    key(l, "s");
    expect(activeRow(), "no Sonnet to type to").toBe(row("Haiku"));
    fireEvent.mouseMove(row("Default"));
    expect(activeRow(), "the pointer over a disabled row leaves the active one").toBe(row("Haiku"));
    expect(row("Sonnet").getAttribute("aria-disabled")).toBe("true");
    key(l, "Enter");
    expect(onPick).toHaveBeenCalledWith(3);
    onPick.mockClear();
    const { container } = render(<Picker rows={MODELS.map((r) => ({ ...r, off: true }))} onPick={onPick} onTab={onTab} />);
    const all = container.querySelector("[role=listbox]")!;
    key(all, "Enter");
    key(all, "Tab");
    key(all, "ArrowDown");
    key(all, "Enter");
    expect(onPick, "with every row off, nothing is picked").not.toHaveBeenCalled();
    expect(onTab).not.toHaveBeenCalled();
  });

  it("closes with Escape when it has no rows (filtered to nothing, or still loading)", () => {
    const onClose = vi.fn();
    render(<Picker rows={[]} onClose={onClose} />);
    expect(key(list(), "Escape")).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
    expect(key(list(), "ArrowDown"), "nothing else is the menu's").toBe(true);
  });

  it("doesn't pick a disabled row with a click", () => {
    const onPick = vi.fn();
    render(<Menu label="L"><MenuItem disabled onPick={onPick}>Off</MenuItem></Menu>);
    fireEvent.click(screen.getByRole("option", { name: "Off" }));
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.getByRole("option").getAttribute("aria-disabled")).toBe("true");
  });
});

describe("a menu the message box drives", () => {
  it("floats by the box, which keeps the focus as the keys move the menu's active row, and as a row is clicked", () => {
    const onPick = vi.fn(), onTab = vi.fn();
    render(<Typed onPick={onPick} onTab={onTab} />);
    const box = screen.getByRole("textbox", { name: "Message" });
    box.focus();
    expect(document.querySelector(".badge-popover > .menu")).toBeTruthy();
    expect(document.activeElement).toBe(box);
    expect(box.getAttribute("aria-controls")).toBe(list().id);
    key(box, "ArrowDown");
    key(box, "ArrowDown");
    expect(document.activeElement).toBe(box);
    expect(box.getAttribute("aria-activedescendant")).toBe(activeRow().id);
    expect(activeRow()).toBe(row("Sonnet"));
    expect(key(box, "s"), "typing is the box's").toBe(true);
    expect(key(box, "Home"), "and Home and End move its caret").toBe(true);
    expect(key(box, "End")).toBe(true);
    expect(activeRow()).toBe(row("Sonnet"));
    key(box, "Tab");
    expect(onTab).toHaveBeenCalledWith(2);
    key(box, "Enter", { shiftKey: true });
    expect(onPick, "Shift-Enter is a new line").not.toHaveBeenCalled();
    key(box, "Enter");
    expect(onPick).toHaveBeenCalledWith(2);
    const haiku = screen.getByRole("option", { name: "Haiku" });
    expect(fireEvent.mouseDown(haiku), "a press doesn't take the focus").toBe(false);
    fireEvent.click(haiku);
    expect(onPick).toHaveBeenLastCalledWith(3);
    expect(document.activeElement).toBe(box);
    act(() => { key(box, "Escape"); });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("a row's detail", () => {
  it("is quiet words after the row's own, part of its name after a comma; the hint describes the row", () => {
    render(<Menu label="L"><MenuItem detail="1M context" hint="⌘1" onPick={() => {}}>Opus</MenuItem></Menu>);
    const row = screen.getByRole("option", { name: "Opus, 1M context" });
    expect(row.querySelector(".menu-name > .menu-label")?.textContent).toBe("Opus");
    expect(row.querySelector(".menu-name > .menu-label + .menu-detail")?.textContent).toBe("1M context");
    expect(row.querySelector(".menu-name + .menu-hint")?.textContent).toBe("⌘1");
    expect(row.getAttribute("aria-describedby")).toBe(row.querySelector(".menu-hint")!.id);
  });

  it("is cut short first when the row is narrow: the words keep their width unless they alone are too wide", () => {
    // jsdom lays nothing out: the rules that make it so. The words never
    // shrink (flex: none) but are held to the row and cut with an ellipsis;
    // the detail shrinks, to nothing, with an ellipsis.
    expect(prop(".menu-name", "min-width")).toBe("0");
    expect(prop(".menu-label", "flex")).toBe("none");
    expect(prop(".menu-label", "max-width")).toBe("100%");
    expect(prop(".menu-label", "text-overflow")).toBe("ellipsis");
    expect(prop(".menu-detail", "flex")).toBe("0 1 auto");
    expect(prop(".menu-detail", "min-width")).toBe("0");
    expect(prop(".menu-detail", "overflow")).toBe("hidden");
    expect(prop(".menu-detail", "text-overflow")).toBe("ellipsis");
    expect(prop(".menu-item", "white-space")).toBe("nowrap");
  });

  it("has nothing after the words without one, and the name is the words alone", () => {
    render(<Menu label="L"><MenuItem onPick={() => {}}>Sonnet</MenuItem></Menu>);
    expect(screen.getByRole("option", { name: "Sonnet" }).querySelector(".menu-detail")).toBeNull();
  });
});

describe("the menus' tokens", () => {
  it("size every menu alike: 26px rows of 12.5px text, 240 to 280px wide, at most 320px tall, only the list scrolling", () => {
    expect(["--menu-row-h", "--menu-font", "--menu-pad-x", "--menu-pad", "--menu-gap"].map((t) => derived[t])).toEqual(["26px", "12.5px", "8px", "4px", "2px"]);
    expect(prop(".menu-item", "height")).toBe("var(--menu-row-h)");
    expect(prop(".menu", "font-size")).toBe("var(--menu-font)");
    expect([prop(".menu", "min-width"), prop(".menu", "max-width"), prop(".menu", "max-height")]).toEqual(["240px", "280px", "320px"]);
    expect(prop(".menu-list", "overflow-y")).toBe("auto");
    expect(prop(".badge-popover:has(> .menu)", "overflow-y"), "in a popover, the list scrolls, not the card").toBe("hidden");
    expect(prop(".badge-popover > .menu", "min-height"), "and the menu shrinks to the popover's height").toBe("0");
  });

  it("read in light, dark and every colour theme: words on the card and on the active row, quiet words too, and the active row is seen", () => {
    expect(prop(".menu-item[data-active]", "background")).toBe("var(--menu-active-bg)");
    for (const sel of [".menu-detail", ".menu-hint", ".menu-header", ".menu-section-title"]) expect(prop(sel, "color"), sel).toBe("var(--menu-quiet)");
    expect(prop(".menu-check", "color")).toBe("var(--fg)");
    for (const [name, theme] of themes) {
      const card = cardOf(theme);
      const active = over(colour(derived["--menu-active-bg"], theme), card);
      const fg = colour(theme["--fg"], theme), quiet = colour(derived["--menu-quiet"], theme);
      for (const [part, text, under] of [["words", fg, card], ["words, active", fg, active], ["quiet", quiet, card], ["quiet, active", quiet, active]] as const) {
        expect(contrast(over(text, under), under), `${part} in ${name}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(active, card), `the active row in ${name}`).toBeGreaterThanOrEqual(1.08);
    }
  });
});
