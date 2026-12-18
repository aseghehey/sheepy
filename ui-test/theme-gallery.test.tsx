// The theme gallery: every theme drawn as the window; pointing at one shows
// it on the whole window, clicking keeps it, closing puts back the kept one.
import { describe, expect, it, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { ThemeGallery } from "../src/components/ThemeGallery";
import { ViewMenu, useView } from "../src/components/ViewMenu";
import { THEMES } from "../src/lib/view.js";
import App from "../src/App";
import { handlers } from "./tauri";

function Harness({ open = true }: { open?: boolean }) {
  const [view, setView] = useView();
  return open ? <ThemeGallery theme={view.theme} onPick={(theme) => setView({ theme })} onClose={() => (window as any).closed = true} /> : null;
}
const theme = () => document.documentElement.dataset.theme;
const saved = () => JSON.parse(localStorage.getItem("view") ?? "{}").theme;

describe("theme gallery", () => {
  beforeEach(() => { localStorage.clear(); (window as any).closed = false; document.documentElement.dataset.theme = "system"; });

  it("draws every theme in its own colours, by family, with the kept one marked", () => {
    localStorage.setItem("view", JSON.stringify({ theme: "nord" }));
    render(<Harness />);
    const gallery = screen.getByRole("dialog", { name: "Themes" });
    for (const t of THEMES) expect(within(gallery).getByRole("button", { name: t.label })).toBeTruthy();
    expect(within(gallery).getByRole("button", { name: "Nord" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(gallery).getByRole("button", { name: "Catppuccin Mocha" }).getAttribute("aria-pressed")).toBe("false");
    // Each picture carries its theme; System's shows light and dark.
    expect(within(gallery).getByRole("button", { name: "Catppuccin Mocha" }).querySelector('[data-theme-preview="mocha"]')).toBeTruthy();
    const system = within(gallery).getByRole("button", { name: "System" });
    expect([...system.querySelectorAll("[data-theme-preview]")].map((e) => e.getAttribute("data-theme-preview"))).toEqual(["light", "dark"]);
    expect(within(gallery).getByRole("region", { name: "Rosé Pine" })).toBeTruthy();
  });

  it("shows a theme on the window while pointed at, without keeping it", async () => {
    render(<Harness />);
    const mocha = screen.getByRole("button", { name: "Catppuccin Mocha" });
    fireEvent.mouseEnter(mocha);
    await waitFor(() => expect(theme()).toBe("mocha"));
    expect(saved()).toBeUndefined();
    fireEvent.mouseEnter(screen.getByRole("button", { name: "GitHub Light" }));
    await waitFor(() => expect(theme()).toBe("github-light"));
    fireEvent.mouseLeave(screen.getByRole("dialog", { name: "Themes" }).querySelector(".tg-grid")!);
    await waitFor(() => expect(theme()).toBe("system"));
    expect(saved()).toBeUndefined();
  });

  it("keeps the one clicked, and closing while pointing at another puts the kept one back", async () => {
    const { rerender } = render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Kanagawa" }));
    await waitFor(() => expect(saved()).toBe("kanagawa"));
    expect(screen.getByRole("button", { name: "Kanagawa" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.mouseEnter(screen.getByRole("button", { name: "One Light" }));
    await waitFor(() => expect(theme()).toBe("one-light"));
    rerender(<Harness open={false} />);
    expect(theme()).toBe("kanagawa");
    expect(saved()).toBe("kanagawa");
  });

  it("can be tried from the keyboard: tabbing to a theme shows it, Escape closes", async () => {
    render(<Harness />);
    const dawn = screen.getByRole("button", { name: "Rosé Pine Dawn" });
    fireEvent.focus(dawn);
    await waitFor(() => expect(theme()).toBe("rose-pine-dawn"));
    fireEvent.blur(dawn);
    await waitFor(() => expect(theme()).toBe("system"));
    fireEvent.keyDown(dawn, { key: "Escape" });
    expect((window as any).closed).toBe(true);
  });

  it("filters to light or dark themes; System is in both", () => {
    render(<Harness />);
    const show = (t: string) => fireEvent.click(screen.getByRole("button", { name: t }));
    show("Dark themes only");
    expect(screen.queryByRole("button", { name: "Catppuccin Latte" })).toBeNull();
    expect(screen.queryByRole("button", { name: "GitHub Light" })).toBeNull();
    expect(screen.getByRole("button", { name: "Catppuccin Mocha" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "System" })).toBeTruthy();
    show("Light themes only");
    expect(screen.queryByRole("button", { name: "Catppuccin Mocha" })).toBeNull();
    expect(screen.getByRole("button", { name: "GitHub Light" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Dracula" })).toBeNull();
    show("All themes");
    expect(screen.getByRole("button", { name: "Dracula" })).toBeTruthy();
  });

  it("opens from the Aa menu's All themes…", () => {
    let opened = 0;
    function Menu() {
      const [view, setView] = useView();
      useEffect(() => { const on = () => { opened++; }; window.addEventListener("sheepy:themes", on); return () => window.removeEventListener("sheepy:themes", on); }, []);
      return <ViewMenu view={view} setView={setView} />;
    }
    render(<Menu />);
    fireEvent.click(screen.getByTitle("Font, width, appearance, sidebar, names and zoom"));
    fireEvent.click(screen.getByRole("button", { name: "All themes…" }));
    expect(opened).toBe(1);
    expect(screen.queryByLabelText("Theme")).toBeNull();
  });

  it("opens from the command palette: ⌘K, \"gallery\", Enter", async () => {
    handlers.terminals = () => ({ terminals: [] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.locate = () => null;
    handlers.discover = () => ({ sessions: [] });
    render(<App />);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await screen.findByRole("dialog", { name: "Commands" });
    const box = within(palette).getByRole("combobox");
    fireEvent.change(box, { target: { value: "gallery" } });
    await waitFor(() => expect(within(palette).getAllByRole("option")[0].textContent).toContain("Appearance: Theme gallery…"));
    fireEvent.keyDown(box, { key: "Enter" });
    const gallery = await screen.findByRole("dialog", { name: "Themes" });
    expect(screen.queryByRole("dialog", { name: "Commands" })).toBeNull();
    fireEvent.click(within(gallery).getByRole("button", { name: "Night Owl" }));
    await waitFor(() => expect(saved()).toBe("night-owl"));
    fireEvent.click(within(gallery).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Themes" })).toBeNull());
    expect(theme()).toBe("night-owl");
  });
});
