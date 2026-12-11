// Keyboard use and what assistive tech is told: row buttons, palettes,
// focus coming back, the working line.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf } from "./tauri";

function serve(state = "idle") {
  handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Fix checkout", labels: {},
    foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, status: { state }, status_ms: 5 }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.locate = () => null;
  handlers.discover = () => ({ sessions: [] });
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);

describe("keyboard and assistive tech", () => {
  it("row buttons are focusable and run with Enter or Space, without opening the row", async () => {
    serve();
    render(<App />);
    await side().findByText("Fix checkout");
    const mark = side().getByLabelText("Mark as unread");
    expect(mark.getAttribute("tabindex")).toBe("0");
    expect(mark.getAttribute("role")).toBe("button");
    fireEvent.keyDown(mark, { key: "Enter" });
    expect(side().getByLabelText("Mark as read")).toBeTruthy();
    expect(document.querySelector(".chat-head")).toBeNull();
    fireEvent.keyDown(side().getByLabelText("Close Fix checkout"), { key: " " });
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
  });

  it("the command palette is a labelled dialog whose list says which item is chosen", async () => {
    serve();
    render(<App />);
    await side().findByText("Fix checkout");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Commands" });
    const box = within(dialog).getByRole("combobox");
    const options = within(dialog).getAllByRole("option");
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(box.getAttribute("aria-activedescendant")).toBe(options[0].id);
    fireEvent.keyDown(box, { key: "ArrowDown" });
    await waitFor(() => expect(box.getAttribute("aria-activedescendant")).toBe(options[1].id));
    expect(options[1].getAttribute("aria-selected")).toBe("true");
  });

  it("gives the focus back to what had it when a palette closes", async () => {
    serve();
    render(<App />);
    await side().findByText("Fix checkout");
    const opener = side().getByTitle("New session");
    opener.focus();
    fireEvent.click(opener);
    const folder = await screen.findByLabelText("Folder");
    expect(screen.getByRole("dialog", { name: "New Claude Code session" })).toBeTruthy();
    fireEvent.keyDown(folder, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("announces what the agent is doing while it works", async () => {
    serve("working");
    render(<App />);
    fireEvent.click(await side().findByText("Fix checkout"));
    const line = await screen.findByRole("status");
    expect(line.getAttribute("aria-live")).toBe("polite");
    expect(line.textContent).toContain("Working");
  });
});

describe("the host's health card", () => {
  it("is a small card placed by the host name, not a panel down the window", async () => {
    serve();
    handlers.machine_stats = () => "cpu 10\nmem 17\n";
    render(<App />);
    await side().findByText("Fix checkout");
    fireEvent.mouseEnter(document.querySelector(".host-head") as HTMLElement);
    const card = await screen.findByRole("tooltip");
    expect(card.style.top).not.toBe("");
    expect(card.style.bottom).toBe("");
    expect(card.style.height).toBe("");
    fireEvent.mouseLeave(document.querySelector(".host-head") as HTMLElement);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

describe("the Aa menu", () => {
  it("picks the font from a dropdown, kept with the view", async () => {
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Fix checkout"));
    fireEvent.click(await screen.findByTitle("Font, width, appearance, sidebar, names and zoom"));
    const font = screen.getByLabelText("Font") as HTMLSelectElement;
    expect(font.tagName).toBe("SELECT");
    const other = [...font.options].find((o) => o.value !== font.value)!.value;
    fireEvent.change(font, { target: { value: other } });
    expect(JSON.parse(localStorage.getItem("view")!).font).toBe(other);
  });

  it("⌘K's output style goes to the open Claude Code session", async () => {
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Fix checkout"));
    await screen.findByPlaceholderText(/Message Claude/);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(await screen.findByText("Output style: Learning"));
    await waitFor(() => expect(callsOf("send").slice(-1)[0]).toEqual({ address: "t1", text: "/output-style Learning", force: false }));
  });
});
