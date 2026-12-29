// Images pasted or dropped into the message box go with the message.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Composer } from "../src/components/Composer";
import App from "../src/App";
import { callsOf, handlers, emit } from "./tauri";

const picture = (name = "shot.png", type = "image/png") => new File(["hello"], name, { type });
const clipboard = (files: File[], text = "") => ({
  items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
  files,
  types: ["Files"],
  getData: () => text,
});

describe("images in the message box", () => {
  it("a pasted screenshot is shown, can be taken off, and goes with the message", async () => {
    const sendVia = vi.fn(async () => {});
    render(<Composer address="t1" working={false} sendVia={sendVia} />);
    const box = screen.getByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.paste(box, { clipboardData: clipboard([picture(), picture("two.png")]) });
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Remove image 2" }));
    expect(screen.getAllByRole("img")).toHaveLength(1);
    fireEvent.change(box, { target: { value: "what's this error?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendVia).toHaveBeenCalledWith("what's this error?", [{ ext: "png", data: "aGVsbG8=" }]));
    await waitFor(() => expect(screen.queryByRole("img")).toBeNull());
    expect(box.value).toBe("");
  });

  it("an image alone can be sent", async () => {
    const sendVia = vi.fn(async () => {});
    render(<Composer address="t1" working={false} sendVia={sendVia} />);
    const box = screen.getByPlaceholderText("Message Claude");
    const send = screen.getByTitle("Send (Enter)") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.drop(box, { dataTransfer: clipboard([picture("a.jpg", "image/jpeg")]) });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(sendVia).toHaveBeenCalledWith("", [{ ext: "jpeg", data: "aGVsbG8=" }]));
  });

  it("text pasted is text; a file that isn't a picture isn't taken", async () => {
    const sendVia = vi.fn(async () => {});
    render(<Composer address="t1" working={false} sendVia={sendVia} />);
    const box = screen.getByPlaceholderText("Message Claude");
    fireEvent.paste(box, { clipboardData: clipboard([new File(["%PDF"], "a.pdf", { type: "application/pdf" })], "hi") });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("to an agent in a terminal: saved on its machine, the path in the message", async () => {
    handlers.save_image = ({ ext }) => `~/.sheepy/images/pasted-1.${ext}`;
    render(<Composer address="devbox/t1" working={false} />);
    const box = screen.getByPlaceholderText("Message Claude");
    fireEvent.paste(box, { clipboardData: clipboard([picture()]) });
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(1));
    fireEvent.change(box, { target: { value: "look" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(callsOf("send")).toHaveLength(1));
    expect(callsOf("save_image")).toEqual([{ machine: "devbox", ext: "png", data: "aGVsbG8=" }]);
    expect(callsOf("send")[0]).toMatchObject({ address: "devbox/t1", text: "look ~/.sheepy/images/pasted-1.png" });
  });

  it("a message sent to a terminal's agent shows its pasted image, not the path", async () => {
    handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Fix checkout",
      foreground: { name: "claude", pid: 101, cwd: "/home/me/shop" }, labels: {}, status: { app: "claude-code", state: "idle" } }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.locate = () => "/h/.claude/projects/-shop/00000000-0000-4000-8000-000000000019.jsonl";
    handlers.read_file = ({ path, binary }) => ({ path, size: 5, mtime: 1, text: null, data: binary ? "aGVsbG8=" : null });
    render(<App />);
    fireEvent.click(await screen.findByText("Fix checkout"));
    await waitFor(() => expect(callsOf("follow").length).toBe(1));
    const path = "/Users/me/.sheepy/images/pasted-17.png";
    emit("log", { id: "session:t1", first: true, from: 0, to: 100, lines: [{ at: 0, line: JSON.stringify({ type: "user", message: { role: "user", content: `what's this? ${path}` } }) }] });
    const img = (await screen.findByAltText("Pasted image")) as HTMLImageElement;
    expect(img.src).toBe("data:image/png;base64,aGVsbG8=");
    expect(img.title).toBe(path);
    expect(screen.getByText("what's this?")).toBeTruthy();
    expect(screen.queryByText(new RegExp(path))).toBeNull();
    expect(callsOf("read_file").filter((c) => c.binary)).toEqual([{ machine: null, path, known: null, binary: true }]);
  });
});
