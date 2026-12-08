// The comment box for a quote: inside the window, wherever the highlight is,
// and moved by its top strip.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { useRef } from "react";
import { QuoteLayer } from "../src/components/Annotations";

function Harness() {
  const root = useRef<HTMLDivElement>(null);
  return (
    <div ref={root} style={{ zoom: 1.25 } as any}>
      <div className="msg-row"><p id="reply">The cache times out after thirty seconds.</p></div>
      <QuoteLayer root={root} onAdd={() => {}} />
    </div>
  );
}

const sized = (w: number, h: number) => {
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get() { return (this as HTMLElement).classList.contains("quote-box") ? w : 0; } });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return (this as HTMLElement).classList.contains("quote-box") ? h : 0; } });
};

function highlightAt(x: number, y: number) {
  const text = document.getElementById("reply")!.firstChild!;
  const range = document.createRange();
  range.setStart(text, 4);
  range.setEnd(text, 9);
  (range as any).getClientRects = () => [{ right: x, bottom: y, left: x - 40, top: y - 16 }];
  (range as any).getBoundingClientRect = () => ({ right: x, bottom: y, left: x - 40, top: y - 16 });
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  fireEvent.mouseUp(document);
}

describe("the comment box for a quote", () => {
  beforeEach(() => { (window as any).innerWidth = 1000; (window as any).innerHeight = 700; sized(360, 160); });
  afterEach(() => { delete (HTMLElement.prototype as any).offsetWidth; delete (HTMLElement.prototype as any).offsetHeight; });

  it("opens inside the window by its real size, near the edge too, at the window's top level", async () => {
    render(<Harness />);
    highlightAt(990, 690);
    fireEvent.mouseDown(await screen.findByTitle("Quote this (then comment)"));
    const box = await screen.findByRole("dialog", { name: "Comment on the quote" });
    expect(box.parentElement).toBe(document.body);
    expect(parseFloat(box.style.left)).toBe(1000 - 360 - 8);
    expect(parseFloat(box.style.top)).toBe(700 - 160 - 8);
  });

  it("moves by its top strip, never out of the window", async () => {
    render(<Harness />);
    highlightAt(400, 200);
    fireEvent.mouseDown(await screen.findByTitle("Quote this (then comment)"));
    const box = await screen.findByRole("dialog", { name: "Comment on the quote" });
    const [left, top] = [parseFloat(box.style.left), parseFloat(box.style.top)];
    fireEvent.mouseDown(screen.getByTitle("Drag to move"), { button: 0, clientX: left + 10, clientY: top + 5 });
    fireEvent.mouseMove(window, { clientX: left + 110, clientY: top + 55 });
    expect([parseFloat(box.style.left), parseFloat(box.style.top)]).toEqual([left + 100, top + 50]);
    fireEvent.mouseMove(window, { clientX: 5000, clientY: -500 });
    expect([parseFloat(box.style.left), parseFloat(box.style.top)]).toEqual([1000 - 360 - 8, 8]);
    fireEvent.mouseUp(window);
  });
});
