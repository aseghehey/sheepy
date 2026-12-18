// Colour themes: picked in the Aa menu, applied to the whole window, kept.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ViewMenu, useView } from "../src/components/ViewMenu";
import { themeCss } from "../src/lib/themes.js";

function Harness() {
  const [view, setView] = useView();
  return <ViewMenu view={view} setView={setView} />;
}

describe("colour themes", () => {
  it("are all in one dropdown, Sheepy's own first, by family, and applied to the window", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByTitle("Font, width, appearance, sidebar, names and zoom"));
    const pick = screen.getByLabelText("Theme") as HTMLSelectElement;
    expect([...pick.querySelectorAll("optgroup")].map((g) => g.label)).toEqual(["Sheepy", "Catppuccin", "Nord", "Gruvbox", "Solarized", "Tokyo Night", "Rosé Pine", "Dracula", "One", "GitHub", "Monokai", "Night Owl", "Ayu", "Everforest", "Kanagawa"]);
    expect([...pick.querySelectorAll('optgroup[label="Rosé Pine"] option')].map((o) => o.textContent)).toEqual(["Rosé Pine", "Rosé Pine Moon", "Rosé Pine Dawn"]);
    expect([...pick.querySelectorAll('optgroup[label="Sheepy"] option')].map((o) => o.textContent)).toEqual(["System", "Light", "Dark"]);
    expect(pick.value).toBe("system");
    fireEvent.change(pick, { target: { value: "mocha" } });
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("mocha"));
    expect(pick.value).toBe("mocha");
    fireEvent.change(pick, { target: { value: "dark" } });
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
    expect(pick.value).toBe("dark");
    expect(JSON.parse(localStorage.getItem("view") ?? "{}").theme).toBe("dark");
  });

  it("each sets the window's colours", () => {
    expect(themeCss()).toMatch(/:root\[data-theme="mocha"\] \{ --bg: #1e1e2e;/);
    expect(themeCss()).toMatch(/:root\[data-theme="github-light"\] \{ --bg: #ffffff;[^}]*color-scheme: light;/);
  });
});
