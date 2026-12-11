// New sessions get a random, memorable name unless names come from the chat.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NewSessionPalette } from "../src/components/NewSessionPalette";
import { ViewMenu } from "../src/components/ViewMenu";
import { CHEESES, ANIMALS } from "../src/lib/names.js";
import { DEFAULT_VIEW } from "../src/lib/view.js";
import { handlers, callsOf } from "./tauri";

async function start(taken: string[] = []) {
  handlers.list_dirs = () => ({ state: "dir", path: "/home/me", dirs: [] });
  handlers.new_session = () => "t9";
  const onStarted = vi.fn();
  render(<NewSessionPalette hosts={[]} initial={{ machine: null, folder: "", group: "" }} taken={taken}
    folders={() => []} groups={() => []} onDone={() => {}} onStarted={onStarted} />);
  await screen.findByText("Start in ~");
  fireEvent.keyDown(screen.getByLabelText("Folder"), { key: "Enter" });
  await waitFor(() => expect(onStarted).toHaveBeenCalled());
  return { title: callsOf("new_session")[0].title, shown: onStarted.mock.calls[0][1] };
}

describe("a new session's name", () => {
  it("is a cheese and an animal, shown at once", async () => {
    const { title, shown } = await start();
    const [cheese, animal] = String(title).split(" ");
    expect(CHEESES).toContain(cheese);
    expect(ANIMALS).toContain(animal);
    expect(shown).toBe(title);
  });

  it("isn't the name of a session there is", async () => {
    const all = CHEESES.flatMap((c) => ANIMALS.map((a) => `${c} ${a}`));
    const { title } = await start(all.filter((n) => n !== all[77]));
    expect(title).toBe(all[77]);
  });

  it("comes from the conversation when that's chosen: none given, the folder's shown meanwhile", async () => {
    localStorage.setItem("view", JSON.stringify({ ...DEFAULT_VIEW, naming: "auto" }));
    const { title, shown } = await start();
    expect(title).toBeNull();
    expect(shown).toBe("~");
  });

  it("is chosen in the Aa menu", () => {
    const setView = vi.fn();
    render(<ViewMenu view={{ ...DEFAULT_VIEW }} setView={setView} />);
    fireEvent.click(screen.getByText("Aa"));
    fireEvent.click(screen.getByText("From the chat"));
    expect(setView).toHaveBeenCalledWith({ naming: "auto" });
  });
});
