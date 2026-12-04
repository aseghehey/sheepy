// The message box's Markdown shortcuts.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Composer } from "../src/components/Composer";
import { callsOf } from "./tauri";

function box() {
  render(<Composer address="t1" working={false} />);
  return screen.getByPlaceholderText("Message Claude") as HTMLTextAreaElement;
}
const type = (el: HTMLTextAreaElement, value: string, start = value.length, end = start) => {
  fireEvent.change(el, { target: { value } });
  el.setSelectionRange(start, end);
};

describe("the message box's shortcuts", () => {
  it("Shift+Enter continues a list and ends it on an empty item, without sending", () => {
    const el = box();
    type(el, "- milk");
    fireEvent.keyDown(el, { key: "Enter", shiftKey: true });
    expect(el.value).toBe("- milk\n- ");
    expect(el.selectionStart).toBe(9);
    fireEvent.keyDown(el, { key: "Enter", shiftKey: true });
    expect(el.value).toBe("- milk\n");
    expect(callsOf("send")).toEqual([]);
  });

  it("Tab indents a list item; off a list Tab does what it usually does", () => {
    const el = box();
    type(el, "- a\n- b");
    fireEvent.keyDown(el, { key: "Tab" });
    expect(el.value).toBe("- a\n  - b");
    fireEvent.keyDown(el, { key: "Tab", shiftKey: true });
    expect(el.value).toBe("- a\n- b");
    type(el, "plain");
    expect(fireEvent.keyDown(el, { key: "Tab" })).toBe(true);
    expect(el.value).toBe("plain");
  });

  it("⌘B, ⌘I and ⌘E format the selection, and again take it back", () => {
    const el = box();
    type(el, "make it bold", 8, 12);
    fireEvent.keyDown(el, { key: "b", metaKey: true });
    expect(el.value).toBe("make it **bold**");
    expect([el.selectionStart, el.selectionEnd]).toEqual([10, 14]);
    fireEvent.keyDown(el, { key: "b", metaKey: true });
    expect(el.value).toBe("make it bold");
    type(el, "run ls", 4, 6);
    fireEvent.keyDown(el, { key: "e", metaKey: true });
    expect(el.value).toBe("run `ls`");
  });

  it("a web address pasted over selected text makes a link", () => {
    const el = box();
    type(el, "see the docs", 8, 12);
    fireEvent.paste(el, { clipboardData: { getData: () => "https://example.com/docs" } });
    expect(el.value).toBe("see the [docs](https://example.com/docs)");
  });
});
