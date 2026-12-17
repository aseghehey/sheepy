// The viewer: a file an agent points to, opened beside the conversation.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";

const web = vi.hoisted(() => ({ opened: [] as string[] }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: async (u: string) => { web.opened.push(u); }, revealItemInDir: async () => {} }));
afterEach(() => { web.opened.length = 0; vi.useRealTimers(); });

const PLAN = [
  "# Shop plan", "", "Intro with a [jump](#next-steps) and [the API notes](../api/NOTES.md#usage).", "",
  "| Step | Owner |", "| --- | --- |", "| Cache | Ana |", "",
  "- [x] Measure", "- [ ] Ship", "", "> [!WARNING]", "> Back up first.", "",
  "```ts", "const x: number = 1;", "```", "", "See [the site](https://example.com).", "",
  "![screenshot](img/shot.png)", "", "## Next steps", "", "Done.",
].join("\n");

function serve(address = "t1", files: Record<string, string> = { "/srv/shop/PLAN.md": PLAN }) {
  handlers.terminals = () => ({ terminals: [{ address, state: "live", agent: "claude", title: "Fix checkout", labels: {},
    foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, status: { state: "idle" } }] });
  handlers.machines = () => ({ machines: address.includes("/") ? [{ name: "devdesk", state: "connected" }] : [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => "/h/.claude/projects/p/s1.jsonl";
  handlers.read_file = ({ path, binary }: any) => {
    if (binary) return { path, size: 3, mtime: 1, text: null, data: "AAEC" };
    if (!(path in files)) throw `There's no file at ${path}`;
    return { path, size: files[path].length, mtime: 1000, text: files[path], data: null };
  };
}
const line = (role: string, text: string) => JSON.stringify(role === "user"
  ? { type: "user", message: { role: "user", content: text } }
  : { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

async function conversation(messages: [string, string][], address = "t1") {
  render(<App />);
  fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
  await waitFor(() => expect(callsOf("follow").length).toBe(1));
  emit("log", { id: `session:${address}`, first: true, from: 0, to: 100 * messages.length,
    lines: messages.map(([role, text], i) => ({ at: i * 100, line: line(role, text) })) });
  await waitFor(() => expect(document.querySelectorAll(".conversation .msg-row").length).toBe(messages.length));
}
const viewer = () => within(document.querySelector("aside.viewer") as HTMLElement);
// A file link opens once Sheepy has looked it up (lib/located.js).
async function openLink(link: HTMLElement) {
  fireEvent.click(link);
  await waitFor(() => expect(document.querySelector("aside.viewer")).toBeTruthy());
}
// The documents' reads (not their comments files', which are read alongside).
const reads = () => callsOf("read_file").filter((a: any) => !a.binary && !a.path.startsWith("~/.sheepy/comments/"));

describe("paths in an agent's message", () => {
  it("open the file beside the conversation, drawn as GitHub draws Markdown", async () => {
    serve();
    await conversation([["assistant", "Decisions to review: 2 in /srv/shop/PLAN.md."]]);
    const link = screen.getByText("/srv/shop/PLAN.md");
    expect(link.tagName).toBe("A");
    expect(link.className).toContain("file-link");
    await openLink(link);
    expect(await viewer().findByRole("heading", { level: 1, name: "Shop plan" })).toBeTruthy();
    expect(reads()[0]).toEqual({ machine: null, path: "/srv/shop/PLAN.md", known: null, binary: false });
    const doc = document.querySelector("aside.viewer .doc") as HTMLElement;
    expect(doc.querySelector("h1")!.id).toBe("user-content-shop-plan");
    expect([...doc.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["Step", "Owner"]);
    expect([...doc.querySelectorAll('li.task-list-item input[type="checkbox"]')].map((c: any) => c.checked)).toEqual([true, false]);
    expect(doc.querySelector("blockquote.alert.alert-warning .alert-title")!.textContent).toBe("Warning");
    expect(doc.querySelector("pre code.language-ts .hljs-keyword")).toBeTruthy();
    expect(doc.querySelector("script, iframe")).toBeNull();
    // The header: its name, its path on hover.
    expect(viewer().getByText("PLAN.md")).toBeTruthy();
    expect(document.querySelector(".viewer-title")!.getAttribute("title")).toBe("/srv/shop/PLAN.md on this computer");
  });

  it("in inline code, relative ones are from the session's folder; a line number is left off", async () => {
    serve("t1", { "/srv/shop/docs/plan.md": "# Docs plan", "/srv/shop/NOTES.md": "# Notes" });
    await conversation([["assistant", "Updated `docs/plan.md:12` and `NOTES.md`, not `npm test`."]]);
    expect(screen.getByText("npm test").closest("a")).toBeNull();
    await openLink(screen.getByText("docs/plan.md:12"));
    expect(await viewer().findByRole("heading", { name: "Docs plan" })).toBeTruthy();
    expect(reads()[0].path).toBe("/srv/shop/docs/plan.md");
  });

  it("on another machine are read there, and the header says which", async () => {
    serve("devdesk/t1");
    await conversation([["assistant", "Wrote ~/notes/todo.txt and /srv/shop/PLAN.md"]], "devdesk/t1");
    await openLink(screen.getByText("/srv/shop/PLAN.md"));
    await viewer().findByRole("heading", { name: "Shop plan" });
    expect(reads()[0]).toMatchObject({ machine: "devdesk", path: "/srv/shop/PLAN.md" });
    expect(viewer().getByText("devdesk")).toBeTruthy();
    expect(document.querySelector(".viewer-title")!.getAttribute("title")).toBe("/srv/shop/PLAN.md on devdesk");
  });

  it("aren't links in the person's own messages, or in code blocks", async () => {
    serve();
    await conversation([["user", "look at /srv/shop/PLAN.md please"], ["assistant", "```\ncat /srv/shop/PLAN.md\n```\n\nOK, reading it now."]]);
    expect(document.querySelector(".conversation a.file-link")).toBeNull();
  });
});

describe("the viewer", () => {
  it("shows tabs for several files, switches between them, and closes them", async () => {
    serve("t1", { "/srv/shop/PLAN.md": PLAN, "/srv/shop/data.json": '{"a": 1}\n' });
    await conversation([["assistant", "See /srv/shop/PLAN.md and /srv/shop/data.json today."]]);
    await openLink(screen.getByText("/srv/shop/PLAN.md"));
    await viewer().findByRole("heading", { name: "Shop plan" });
    expect(viewer().queryByRole("tablist")).toBeNull();
    fireEvent.click(screen.getByText("/srv/shop/data.json"));
    // A file that isn't Markdown: one highlighted block.
    await waitFor(() => expect(document.querySelector("aside.viewer .doc-code pre code.language-json")).toBeTruthy());
    expect(document.querySelector("aside.viewer .doc-code .hljs-attr")!.textContent).toBe('"a"');
    const tabs = viewer().getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["PLAN.md", "data.json"]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.click(tabs[0]);
    expect(await viewer().findByRole("heading", { name: "Shop plan" })).toBeTruthy();
    // The same file again: its tab, not a new one.
    await openLink(screen.getByText("/srv/shop/data.json"));
    await waitFor(() => expect(viewer().getAllByRole("tab")[1].getAttribute("aria-selected")).toBe("true"));
    expect(viewer().getAllByRole("tab").length).toBe(2);
    fireEvent.click(viewer().getByLabelText("Close data.json"));
    await viewer().findByRole("heading", { name: "Shop plan" });
    expect(viewer().queryByRole("tablist")).toBeNull();
    fireEvent.click(viewer().getByLabelText("Close the viewer"));
    expect(document.querySelector("aside.viewer")).toBeNull();
  });

  it("closes with Esc", async () => {
    serve();
    await conversation([["assistant", "Wrote /srv/shop/PLAN.md for you."]]);
    await openLink(screen.getByText("/srv/shop/PLAN.md"));
    await viewer().findByRole("heading", { name: "Shop plan" });
    fireEvent.keyDown(viewer().getByRole("document"), { key: "Escape" });
    expect(document.querySelector("aside.viewer")).toBeNull();
  });

  it("says plainly when a file can't be read, and tries again", async () => {
    serve();
    await conversation([["assistant", "Wrote /srv/shop/GONE.md for you."]]);
    await openLink(screen.getByText("/srv/shop/GONE.md"));
    const alert = await viewer().findByRole("alert");
    expect(alert.textContent).toContain("Couldn't open GONE.md");
    expect(alert.textContent).toContain("There's no file at /srv/shop/GONE.md");
    handlers.read_file = ({ path }: any) => ({ path, size: 6, mtime: 5, text: "# Back", data: null });
    fireEvent.click(viewer().getByText("Try again"));
    expect(await viewer().findByRole("heading", { name: "Back" })).toBeTruthy();
    expect(viewer().queryByRole("alert")).toBeNull();
  });

  it("says a relative path wasn't in the session's folder, as the agent wrote it", async () => {
    serve();
    await conversation([["assistant", "The ops tool: `src/ops/rolling_upgrade.py:229`."]]);
    await openLink(screen.getByText("src/ops/rolling_upgrade.py:229"));
    const alert = await viewer().findByRole("alert");
    expect(alert.textContent).toContain("There's no file at /srv/shop/src/ops/rolling_upgrade.py");
    expect(alert.textContent).toContain("The agent wrote src/ops/rolling_upgrade.py, which Sheepy looked for in this session's folder");
  });

  // The agent worked in another checkout (a code review's, say) and named
  // a file there by a path relative to it.
  async function reviewed(text: string) {
    render(<App />);
    fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
    await waitFor(() => expect(callsOf("follow").length).toBe(1));
    const tool = (id: string, input: object) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input }] } });
    const lines = [
      line("user", "Review the change"),
      tool("u1", { command: "cd /srv/review/r7/src/Shop && git log -1" }),
      tool("u2", { command: "cd /srv/review/r8/src/Shop && sed -n 60,175p crates/api/src/configuration/mod.rs" }),
      line("assistant", text),
    ];
    emit("log", { id: "session:t1", first: true, from: 0, to: 100 * lines.length, lines: lines.map((l, i) => ({ at: i * 100, line: l })) });
    await waitFor(() => expect(document.querySelectorAll(".conversation .msg-row").length).toBe(2));
  }

  it("a relative path not in the session's folder is looked for where the agent worked", async () => {
    const real = "/srv/review/r8/src/Shop/crates/api/src/configuration/mod.rs";
    serve("t1", { [real]: "pub fn resolve() {}" });
    handlers.find_written = ({ places, written }: any) => (written === "configuration/mod.rs" && places[0] === "/srv/review/r8/src/Shop" ? [real] : []);
    await reviewed("Admission pins it (`configuration/mod.rs:113-120`).");
    await openLink(screen.getByText("configuration/mod.rs:113-120"));
    await waitFor(() => expect(document.querySelector("aside.viewer .doc")?.textContent).toContain("pub fn resolve() {}"));
    expect(viewer().queryByRole("alert")).toBeNull();
    // The latest folders first, the session's own last.
    expect(callsOf("find_written")[0]).toEqual({ machine: null, places: ["/srv/review/r8/src/Shop", "/srv/review/r7/src/Shop", "/srv/shop"], written: "configuration/mod.rs" });
    expect(document.querySelector(".viewer-title")!.getAttribute("title")).toBe(`${real} on this computer`);
    // Looked at for changes from where it was found, not looked for again.
    await waitFor(() => expect(reads().filter((r: any) => r.path === real).length).toBeGreaterThan(1), { timeout: 4000 });
    expect(callsOf("find_written").length).toBe(1);
  });

  it("several files by that name are offered to pick from", async () => {
    const a = "/srv/review/r8/src/Shop/crates/api/src/configuration/mod.rs";
    const b = "/srv/review/r8/src/Shop/crates/cell/src/configuration/mod.rs";
    serve("t1", { [a]: "// api", [b]: "// cell" });
    handlers.find_written = () => [a, b];
    await reviewed("See `configuration/mod.rs`.");
    await openLink(screen.getByText("configuration/mod.rs"));
    const alert = await viewer().findByRole("alert");
    expect(alert.textContent).toContain("there are 2 files by that name in the folders the agent worked in");
    fireEvent.click(within(alert).getByText(b));
    expect(await viewer().findByText("// cell")).toBeTruthy();
    expect(viewer().queryByRole("alert")).toBeNull();
  });

  it("says where it looked when the file isn't on the machine at all", async () => {
    serve();
    handlers.find_written = () => [];
    await reviewed("See `configuration/mod.rs`.");
    await openLink(screen.getByText("configuration/mod.rs"));
    const alert = await viewer().findByRole("alert");
    await waitFor(() => expect(alert.textContent).toContain("Sheepy looked for it in this session's folder and the 2 other folders the agent worked in, and didn't find it"));
    expect(alert.textContent).toContain("There's no file at /srv/shop/configuration/mod.rs");
    // Trying again looks again.
    fireEvent.click(viewer().getByText("Try again"));
    await waitFor(() => expect(callsOf("find_written").length).toBe(2));
  });

  it("a path that isn't on the machine is drawn as text, and nothing is read", async () => {
    serve();
    handlers.locate_files = ({ paths }: any) => (paths.includes("/srv/shop/PLAN.md") ? { "/srv/shop/PLAN.md": ["/srv/shop/PLAN.md"] } : {});
    await conversation([["assistant", "Wrote /srv/shop/PLAN.md, not `src/ops/gone.py`, nor [the notes](/srv/shop/NOTES.md)."]]);
    // Looked up together: where each is said to be, then the relative one
    // that isn't there in the folders the agent worked in (here, only the
    // session's own).
    await waitFor(() => expect(document.querySelectorAll(".file-missing").length).toBe(2));
    expect(callsOf("locate_files")).toEqual([
      { machine: null, base: "/srv/shop", places: [], paths: ["/srv/shop/PLAN.md", "src/ops/gone.py", "/srv/shop/NOTES.md"] },
      { machine: null, base: "/srv/shop", places: ["/srv/shop"], paths: ["src/ops/gone.py"] },
    ]);
    await waitFor(() => expect(screen.getByText("src/ops/gone.py").closest("a")).toBeNull());
    expect(screen.getByText("the notes").closest("a")).toBeNull();
    expect(screen.getByText("src/ops/gone.py").closest(".file-missing")!.getAttribute("title")).toBe("Sheepy didn't find src/ops/gone.py on this computer");
    expect(screen.getByText("/srv/shop/PLAN.md").tagName).toBe("A");
    fireEvent.click(screen.getByText("src/ops/gone.py"));
    fireEvent.click(screen.getByText("the notes"));
    await new Promise((r) => setTimeout(r, 60));
    expect(document.querySelector("aside.viewer")).toBeNull();
    expect(reads()).toEqual([]);
    await openLink(screen.getByText("/srv/shop/PLAN.md"));
    expect(await viewer().findByRole("heading", { name: "Shop plan" })).toBeTruthy();
  });

  it("a link clicked before it's looked up waits for the answer: a missing file isn't opened", async () => {
    serve("devdesk/t1", {});
    let answer: (v: any) => void = () => {};
    handlers.locate_files = ({ places }: any) => (places.length ? {} : new Promise((r) => { answer = r; }));
    await conversation([["assistant", "See `docs/gone.md`."]], "devdesk/t1");
    fireEvent.click(screen.getByText("docs/gone.md"));
    await waitFor(() => expect(callsOf("locate_files").length).toBe(1));
    await waitFor(() => expect(screen.getByText("docs/gone.md").closest("a")!.className).toContain("looking"));
    expect(callsOf("locate_files")[0].machine).toBe("devdesk");
    answer({});
    await waitFor(() => expect(screen.getByText("docs/gone.md").closest("a")).toBeNull());
    expect(screen.getByText("docs/gone.md").closest(".file-missing")!.getAttribute("title")).toBe("Sheepy didn't find docs/gone.md on devdesk");
    expect(document.querySelector("aside.viewer")).toBeNull();
    expect(reads()).toEqual([]);
  });

  it("a relative path found in a folder the agent worked in opens from there, without a failed read", async () => {
    const real = "/srv/review/r8/src/Shop/crates/api/src/configuration/mod.rs";
    serve("t1", { [real]: "// the real one" });
    handlers.locate_files = ({ places, paths }: any) => (places.length ? { [paths[0]]: [real] } : {});
    await reviewed("See `configuration/mod.rs`.");
    await waitFor(() => expect(callsOf("locate_files").length).toBe(2));
    expect(callsOf("locate_files")[1]).toMatchObject({ base: "/srv/shop", places: ["/srv/review/r8/src/Shop", "/srv/review/r7/src/Shop", "/srv/shop"], paths: ["configuration/mod.rs"] });
    await openLink(screen.getByText("configuration/mod.rs"));
    expect(await viewer().findByText("// the real one")).toBeTruthy();
    expect(reads().map((r: any) => r.path)).toEqual([real]);
    expect(callsOf("find_written")).toEqual([]);
  });

  it("doesn't say so for a full path", async () => {
    serve();
    await conversation([["assistant", "Wrote /srv/shop/GONE.md for you."]]);
    await openLink(screen.getByText("/srv/shop/GONE.md"));
    const alert = await viewer().findByRole("alert");
    expect(alert.textContent).not.toContain("The agent wrote");
  });

  it("sends web addresses to the browser: in inline code, without https, and as links", async () => {
    serve();
    await conversation([["assistant", "See `https://example.com/status`, `code.example.com/packages/Shop/src/cart.py` and [the guide](docs.example.com/guide)."]]);
    fireEvent.click(screen.getByText("https://example.com/status"));
    fireEvent.click(screen.getByText("code.example.com/packages/Shop/src/cart.py"));
    fireEvent.click(screen.getByText("the guide"));
    await waitFor(() => expect(web.opened).toEqual(["https://example.com/status", "https://code.example.com/packages/Shop/src/cart.py", "https://docs.example.com/guide"]));
    expect(document.querySelector("aside.viewer")).toBeNull();
    expect(reads()).toEqual([]);
  });

  it("redraws a file when it changes, asking only whether it did", async () => {
    serve();
    let file = { text: "# First", mtime: 1000 };
    handlers.read_file = ({ path, known }: any) => (known && known.mtime === file.mtime
      ? { path, size: file.text.length, mtime: file.mtime, text: null, data: null }
      : { path, size: file.text.length, mtime: file.mtime, text: file.text, data: null });
    await conversation([["assistant", "Wrote /srv/shop/PLAN.md for you."]]);
    // The viewer's clock from here on (the window's own waits keep theirs).
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await openLink(screen.getByText("/srv/shop/PLAN.md"));
    await viewer().findByRole("heading", { name: "First" });
    await act(async () => { vi.advanceTimersByTime(2100); });
    await waitFor(() => expect(reads().length).toBe(2));
    expect(reads()[1].known).toEqual({ size: 7, mtime: 1000 });
    expect(viewer().getByRole("heading", { name: "First" })).toBeTruthy();
    file = { text: "# Second", mtime: 2000 };
    await act(async () => { vi.advanceTimersByTime(2100); });
    expect(await viewer().findByRole("heading", { name: "Second" })).toBeTruthy();
    // Reload reads it all again.
    fireEvent.click(viewer().getByLabelText("Reload"));
    await waitFor(() => expect(reads()[reads().length - 1].known).toBeNull());
  });

  it("follows links: other files open in it, anchors scroll, the web opens in the browser", async () => {
    const seen: string[] = [];
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { seen.push(this.id); });
    serve("t1", { "/srv/shop/PLAN.md": PLAN, "/srv/api/NOTES.md": "# API\n\n## Usage\n\nCall it." });
    await conversation([["assistant", "Wrote /srv/shop/PLAN.md for you."]]);
    await openLink(screen.getByText("/srv/shop/PLAN.md"));
    await viewer().findByRole("heading", { name: "Shop plan" });
    fireEvent.click(viewer().getByText("jump"));
    expect(seen).toContain("user-content-next-steps");
    fireEvent.click(viewer().getByText("the site"));
    expect(web.opened).toEqual(["https://example.com"]);
    fireEvent.click(viewer().getByText("the API notes"));
    expect(await viewer().findByRole("heading", { name: "Usage" })).toBeTruthy();
    expect(reads().map((r: any) => r.path)).toContain("/srv/api/NOTES.md");
    await waitFor(() => expect(seen).toContain("user-content-usage"));
    expect(viewer().getAllByRole("tab").map((t) => t.textContent)).toEqual(["PLAN.md", "NOTES.md"]);
    scroll.mockRestore();
  });

  it("shows a file's images from its own folder", async () => {
    serve();
    await conversation([["assistant", "Wrote /srv/shop/PLAN.md for you."]]);
    await openLink(screen.getByText("/srv/shop/PLAN.md"));
    await viewer().findByRole("heading", { name: "Shop plan" });
    await waitFor(() => expect((document.querySelector("aside.viewer img") as HTMLImageElement)?.getAttribute("src")).toBe("data:image/png;base64,AAEC"));
    expect(callsOf("read_file").find((a: any) => a.binary)).toEqual({ machine: null, path: "/srv/shop/img/shot.png", known: null, binary: true });
  });

  it("is resized from its edge and keeps its width", async () => {
    serve();
    await conversation([["assistant", "Wrote /srv/shop/PLAN.md for you."]]);
    await openLink(screen.getByText("/srv/shop/PLAN.md"));
    await viewer().findByRole("heading", { name: "Shop plan" });
    const edge = viewer().getByRole("separator", { name: "Resize the viewer" });
    expect((document.querySelector("aside.viewer") as HTMLElement).style.width).toBe("520px");
    fireEvent.keyDown(edge, { key: "ArrowLeft", shiftKey: true });
    expect((document.querySelector("aside.viewer") as HTMLElement).style.width).toBe("560px");
    expect(JSON.parse(localStorage.getItem("view")!).viewerWidth).toBe(560);
    fireEvent.mouseDown(edge, { button: 0, clientX: 500 });
    fireEvent.mouseMove(window, { clientX: 440 });
    fireEvent.mouseUp(window);
    expect((document.querySelector("aside.viewer") as HTMLElement).style.width).toBe("620px");
    fireEvent.doubleClick(edge);
    expect((document.querySelector("aside.viewer") as HTMLElement).style.width).toBe("520px");
  });
});
