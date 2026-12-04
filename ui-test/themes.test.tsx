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
  it("are offered by family beside Sheepy's own, and applied to the window", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByTitle("Font, width, appearance, sidebar and zoom"));
    const pick = screen.getByLabelText("Theme") as HTMLSelectElement;
    expect([...pick.querySelectorAll("optgroup")].map((g) => g.label)).toEqual(["Catppuccin", "Nord", "Gruvbox", "Solarized", "Tokyo Night", "Rosé Pine", "Dracula"]);
    fireEvent.change(pick, { target: { value: "mocha" } });
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("mocha"));
    expect(pick.value).toBe("mocha");
    fireEvent.click(screen.getByText("Dark"));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
    expect(pick.value).toBe("");
    expect(JSON.parse(localStorage.getItem("view") ?? "{}").theme).toBe("dark");
  });

  it("each sets the window's colours", () => {
    expect(themeCss()).toMatch(/:root\[data-theme="mocha"\] \{ --bg: #1e1e2e;/);
  });
});
