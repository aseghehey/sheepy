// The viewer: a file an agent points to, opened beside the conversation.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";
import { CLICK_WAIT_MS, HERE_MISSING_MS, MOST_CHECKED_PER_MESSAGE, MOST_MISSING_MS, MOST_PATHS } from "../src/lib/located.js";
import { WAIT } from "./patience";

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
// The conversation, not the viewer beside it (which may name the same file).
const talk = () => within(document.querySelector(".conversation") as HTMLElement);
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
    await waitFor(() => expect(reads().filter((r: any) => r.path === real).length).toBeGreaterThan(1), WAIT);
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

  // locate_files as the machine answers it (files::locate) over `files`:
  // each full path checked; a relative one looked for in `places`; one it
  // can't look for (with "..", a wildcard) and those past the first 200
  // left out, as not checked.
  function disk(files: string[]) {
    return ({ places, paths }: any) => {
      const out: Record<string, string[]> = {};
      for (const p of paths.slice(0, 200)) {
        if (/^[/~]/.test(p)) out[p] = files.includes(p) ? [p] : [];
        else if (places.length && !/[*?[\]\\]|(^|\/)\.\.(\/|$)/.test(p)) {
          const w = p.replace(/^\.\//, "");
          out[p] = files.filter((f) => places.some((d: string) => f.startsWith(`${d}/`)) && f.endsWith(`/${w}`));
        }
      }
      return out;
    };
  }
  const missing = () => [...document.querySelectorAll(".md .file-missing")].map((a) => a.textContent);

  it("a path the machine checked and didn't find is drawn as missing; a click looks again, then says it isn't there", async () => {
    serve();
    handlers.locate_files = disk(["/srv/shop/PLAN.md"]);
    await conversation([["assistant", "Wrote /srv/shop/PLAN.md, not `src/ops/gone.py`, nor [the notes](/srv/shop/NOTES.md)."]]);
    // Asked together: where each says (a relative one from the session's
    // folder), then the relative one that isn't there in the folders the
    // agent worked in (here, only the session's own).
    await waitFor(() => expect(missing()).toEqual(["src/ops/gone.py", "the notes"]));
    expect(callsOf("locate_files")).toEqual([
      { machine: null, places: [], paths: ["/srv/shop/PLAN.md", "/srv/shop/src/ops/gone.py", "/srv/shop/NOTES.md"] },
      { machine: null, places: ["/srv/shop"], paths: ["src/ops/gone.py"] },
    ]);
    const gone = screen.getByText("src/ops/gone.py").closest("a")!;
    expect(gone.getAttribute("title")).toBe("Sheepy didn't find src/ops/gone.py on this computer. Click to look again.");
    expect(screen.getByText("the notes").closest("a")!.getAttribute("title")).toBe("Sheepy didn't find /srv/shop/NOTES.md on this computer. Click to look again.");
    expect(screen.getByText("/srv/shop/PLAN.md").className).not.toContain("file-missing");
    expect(reads()).toEqual([]);
    fireEvent.click(gone);
    // Looked at again, and still not there: the viewer says so, as a click
    // always did.
    const alert = await waitFor(() => viewer().getByRole("alert"));
    expect(alert.textContent).toContain("There's no file at /srv/shop/src/ops/gone.py");
    expect(callsOf("locate_files").slice(2).map((c: any) => c.paths)).toEqual([["/srv/shop/src/ops/gone.py"], ["src/ops/gone.py"]]);
    await waitFor(() => expect(gone.className).not.toContain("looking"));
    await openLink(screen.getByText("/srv/shop/PLAN.md"));
    expect(await viewer().findByRole("heading", { name: "Shop plan" })).toBeTruthy();
  });

  it("paths with .. or brackets that are there are links, and open the file a click always opened", async () => {
    serve("t1", { "/srv/README.md": "# Readme", "/srv/shop/app/[id]/page.tsx": "export default 1;" });
    handlers.locate_files = disk(["/srv/README.md", "/srv/shop/app/[id]/page.tsx"]);
    await conversation([["assistant", "See `../README.md` and `app/[id]/page.tsx`."]]);
    await openLink(screen.getByText("../README.md"));
    expect(await viewer().findByRole("heading", { name: "Readme" })).toBeTruthy();
    expect(reads().map((r: any) => r.path)).toEqual(["/srv/README.md"]);
    // Asked about as a click opens them: from the session's folder.
    expect(callsOf("locate_files")).toEqual([{ machine: null, places: [], paths: ["/srv/README.md", "/srv/shop/app/[id]/page.tsx"] }]);
    fireEvent.click(screen.getByText("app/[id]/page.tsx"));
    await waitFor(() => expect(reads().map((r: any) => r.path)).toContain("/srv/shop/app/[id]/page.tsx"));
    expect(missing()).toEqual([]);
  });

  const write = (id: string, path: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Write", input: { file_path: path, content: "# Docs plan" } }] } });

  it("a path drawn missing is a link again once the agent writes it", async () => {
    serve("t1", { "/srv/shop/docs/plan.md": "# Docs plan" });
    const there = ["/srv/shop/README.md"];
    handlers.locate_files = disk(there);
    vi.useFakeTimers({ toFake: ["Date"] });
    await conversation([["assistant", "I'll write the plan to `docs/plan.md`."]]);
    await waitFor(() => expect(missing()).toEqual(["docs/plan.md"]));
    const asked = callsOf("locate_files").length;
    there.push("/srv/shop/docs/plan.md");
    // A new line that doesn't name it: not asked again.
    emit("log", { id: "session:t1", from: 100, to: 200, lines: [{ at: 100, line: line("user", "Go on") }] });
    await waitFor(() => expect(document.querySelectorAll(".conversation .msg-row").length).toBe(2));
    expect(callsOf("locate_files").length).toBe(asked);
    // The agent writes it while it's still taken as missing, and nothing
    // names it after: it's checked again where it says once that ends.
    emit("log", { id: "session:t1", from: 200, to: 400, lines: [{ at: 200, line: write("w1", "/srv/shop/docs/plan.md") }, { at: 300, line: line("user", "Thanks") }] });
    await waitFor(() => expect(talk().getAllByText("Thanks").length).toBeGreaterThan(0));
    expect(callsOf("locate_files").length).toBe(asked);
    vi.setSystemTime(Date.now() + HERE_MISSING_MS);
    await waitFor(() => expect(missing()).toEqual([]), { timeout: 3 * HERE_MISSING_MS });
    expect(callsOf("locate_files").slice(asked)).toEqual([{ machine: null, places: [], paths: ["/srv/shop/docs/plan.md"] }]);
    await openLink(screen.getByText("docs/plan.md"));
    expect(await viewer().findByRole("heading", { name: "Docs plan" })).toBeTruthy();
    expect(reads().map((r: any) => r.path)).toEqual(["/srv/shop/docs/plan.md"]);
  });

  it("a busy conversation doesn't have its missing files looked for again and again", async () => {
    serve();
    handlers.locate_files = disk([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    await reviewed("Planned: `docs/a.md`, `docs/b.md` and `src/c.rs`.");
    await waitFor(() => expect(missing()).toEqual(["docs/a.md", "docs/b.md", "src/c.rs"]));
    const asked = callsOf("locate_files").length;
    // A minute of the agent working, a line a second, none naming them.
    for (let s = 1; s <= 60; s++) {
      vi.setSystemTime(Date.now() + 1000);
      emit("log", { id: "session:t1", from: 1000 + s * 100, to: 1100 + s * 100, lines: [{ at: 1000 + s * 100, line: line(s % 2 ? "user" : "assistant", `step ${s}`) }] });
      await waitFor(() => expect(screen.getAllByText(`step ${s}`).length).toBeGreaterThan(0));
    }
    // Then one naming a new file: the only call since is about it.
    emit("log", { id: "session:t1", from: 9000, to: 9100, lines: [{ at: 9000, line: line("assistant", "Wrote /srv/shop/LAST.md") }] });
    await waitFor(() => expect(callsOf("locate_files").length).toBeGreaterThan(asked));
    expect(callsOf("locate_files").slice(asked)).toEqual([{ machine: null, places: [], paths: ["/srv/shop/LAST.md"] }]);
  });

  it("a log read anew doesn't have its missing files looked for again", async () => {
    serve();
    handlers.locate_files = disk([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    const said = "Wrote /srv/shop/GONE.md.";
    await conversation([["assistant", said]]);
    await waitFor(() => expect(missing()).toEqual(["/srv/shop/GONE.md"]));
    const asked = callsOf("locate_files").length;
    vi.setSystemTime(Date.now() + MOST_MISSING_MS);
    // Read again from the start, naming it: not new lines.
    emit("log", { id: "session:t1", first: true, from: 0, to: 200, lines: [{ at: 0, line: line("assistant", said) }, { at: 100, line: line("user", "Is GONE.md there?") }] });
    await waitFor(() => expect(talk().getAllByText("Is GONE.md there?").length).toBeGreaterThan(0));
    // Then one naming a new file: the only call since is about it.
    emit("log", { id: "session:t1", from: 200, to: 300, lines: [{ at: 200, line: line("assistant", "Wrote /srv/shop/LAST.md") }] });
    await waitFor(() => expect(callsOf("locate_files").length).toBeGreaterThan(asked));
    expect(callsOf("locate_files").slice(asked)).toEqual([{ machine: null, places: [], paths: ["/srv/shop/LAST.md"] }]);
  });

  it("a message naming thousands of paths has only its first few hundred checked", async () => {
    serve();
    handlers.locate_files = disk([]);
    const paths = Array.from({ length: 20_000 }, (_, i) => `src/m${i}/F${i}.java`);
    await conversation([["assistant", paths.map((p) => `\`${p}\``).join(" ")]]);
    await waitFor(() => expect(missing().length).toBe(MOST_CHECKED_PER_MESSAGE), { timeout: 30_000 });
    expect(document.querySelectorAll(".conversation a.file-link").length).toBe(20_000);
    // Where each says, then searched for in the session's folder: 400 of
    // each, 200 a call. The rest stay links, unchecked.
    const calls = callsOf("locate_files").map((c: any) => [c.places.length ? "search" : "here", c.paths.length]);
    expect(calls.filter(([k]: any) => k === "search")).toEqual([["search", MOST_PATHS], ["search", MOST_PATHS]]);
    expect(calls.filter(([k]: any) => k === "here")).toEqual([["here", MOST_PATHS], ["here", MOST_PATHS]]);
    expect(missing().slice(-1)).toEqual([paths[MOST_CHECKED_PER_MESSAGE - 1]]);
  }, 60_000);

  it("a Markdown link to a file the machine couldn't check opens as written", async () => {
    serve("t1", { "/srv/shop/docs/plan.md": "# Docs plan\n\n## Steps\n\nOne." });
    handlers.locate_files = () => { throw "couldn't look for files"; };
    await conversation([["assistant", "See [the plan](docs/plan.md#steps)."]]);
    await waitFor(() => expect(callsOf("locate_files").length).toBe(1));
    const link = talk().getByText("the plan");
    expect(link.className).not.toContain("file-missing");
    await openLink(link);
    expect(await viewer().findByRole("heading", { name: "Docs plan" })).toBeTruthy();
    expect(reads().map((r: any) => r.path)).toEqual(["/srv/shop/docs/plan.md"]);
  });

  it("a file found, then moved, is looked for by the viewer when clicked, as main does", async () => {
    const files: Record<string, string> = { "/srv/shop/docs/plan.md": "# Docs plan" };
    serve("t1", files);
    const there = ["/srv/shop/docs/plan.md"];
    handlers.locate_files = disk(there);
    await conversation([["assistant", "See `docs/plan.md`."]]);
    await waitFor(() => expect(callsOf("locate_files").length).toBe(1));
    // The agent moves it; the link's answer is still current.
    delete files["/srv/shop/docs/plan.md"];
    files["/srv/shop/docs/old/plan.md"] = "# Docs plan";
    there.length = 0;
    handlers.find_written = () => ["/srv/shop/docs/old/plan.md"];
    await openLink(talk().getByText("docs/plan.md"));
    expect(await viewer().findByRole("heading", { name: "Docs plan" })).toBeTruthy();
    expect(callsOf("find_written")).toEqual([{ machine: null, places: ["/srv/shop"], written: "docs/plan.md" }]);
  });

  it("a click on a file found in another folder checks first whether the agent has written it where it says", async () => {
    const old = "/srv/review/r7/src/Shop/docs/plan.md";
    serve("t1", { [old]: "# Old copy", "/srv/shop/docs/plan.md": "# New plan" });
    const there = [old];
    handlers.locate_files = disk(there);
    await reviewed("I'll write `docs/plan.md`.");
    await waitFor(() => expect(callsOf("locate_files").length).toBe(2));
    // Written where it says, with no line since.
    there.push("/srv/shop/docs/plan.md");
    await openLink(screen.getByText("docs/plan.md"));
    expect(await viewer().findByRole("heading", { name: "New plan" })).toBeTruthy();
    expect(reads().map((r: any) => r.path)).toEqual(["/srv/shop/docs/plan.md"]);
  });

  it("a click on a path drawn missing opens it once it's there", async () => {
    serve("t1", { "/srv/shop/PLAN2.md": "# Plan two" });
    const there: string[] = [];
    handlers.locate_files = disk(there);
    await conversation([["assistant", "Wrote /srv/shop/PLAN2.md for you."]]);
    await waitFor(() => expect(missing()).toEqual(["/srv/shop/PLAN2.md"]));
    there.push("/srv/shop/PLAN2.md");
    await openLink(screen.getByText("/srv/shop/PLAN2.md"));
    expect(await viewer().findByRole("heading", { name: "Plan two" })).toBeTruthy();
    expect(missing()).toEqual([]);
  });

  it("a link clicked before the answer waits a moment, then opens as it always did, and isn't asked about twice", async () => {
    serve("t1", { "/srv/shop/docs/plan.md": "# Docs plan" });
    handlers.locate_files = () => new Promise(() => {});
    await reviewed("See `docs/plan.md`.");
    await waitFor(() => expect(callsOf("locate_files").length).toBe(1));
    const link = screen.getByText("docs/plan.md").closest("a")!;
    fireEvent.click(link);
    await waitFor(() => expect(link.className).toContain("looking"));
    expect(link.getAttribute("title")).toBe("Looking for it…");
    fireEvent.click(link);
    await waitFor(() => expect(document.querySelector("aside.viewer")).toBeTruthy(), { timeout: 3 * CLICK_WAIT_MS });
    expect(await viewer().findByRole("heading", { name: "Docs plan" })).toBeTruthy();
    // As written, from the session's folder, with where the agent worked.
    expect(reads()[0].path).toBe("/srv/shop/docs/plan.md");
    expect(callsOf("locate_files").length).toBe(1);
    await waitFor(() => expect(link.className).not.toContain("looking"));
  });

  it("a link clicked before it's looked up waits for the answer: a missing file is drawn missing, and the viewer says so", async () => {
    serve("devdesk/t1", {});
    let answer: (v: any) => void = () => {};
    handlers.locate_files = ({ places, paths }: any) => (places.length ? { [paths[0]]: [] } : new Promise((r) => { answer = r; }));
    await conversation([["assistant", "See `docs/gone.md`."]], "devdesk/t1");
    fireEvent.click(talk().getByText("docs/gone.md"));
    await waitFor(() => expect(callsOf("locate_files").length).toBe(1));
    await waitFor(() => expect(talk().getByText("docs/gone.md").closest("a")!.className).toContain("looking"));
    expect(callsOf("locate_files")[0].machine).toBe("devdesk");
    answer({ "/srv/shop/docs/gone.md": [] });
    await waitFor(() => expect(missing()).toEqual(["docs/gone.md"]));
    expect(talk().getByText("docs/gone.md").closest("a")!.getAttribute("title")).toBe("Sheepy didn't find docs/gone.md on devdesk. Click to look again.");
    // Opened as written, as a click on main does: the viewer says it isn't
    // there.
    const alert = await waitFor(() => viewer().getByRole("alert"));
    expect(alert.textContent).toContain("There's no file at /srv/shop/docs/gone.md");
    expect(reads().map((r: any) => [r.machine, r.path])).toEqual([["devdesk", "/srv/shop/docs/gone.md"]]);
  });

  it("a focused link keeps its focus when it's found missing", async () => {
    serve();
    let answer: (v: any) => void = () => {};
    handlers.locate_files = () => new Promise((r) => { answer = r; });
    await conversation([["assistant", "Wrote /srv/shop/GONE.md for you."]]);
    const link = screen.getByText("/srv/shop/GONE.md");
    link.focus();
    expect(document.activeElement).toBe(link);
    await waitFor(() => expect(callsOf("locate_files").length).toBe(1));
    answer({ "/srv/shop/GONE.md": [] });
    await waitFor(() => expect(missing()).toEqual(["/srv/shop/GONE.md"]));
    expect(document.activeElement).toBe(link);
    expect(link.tagName).toBe("A");
  });

  it("past the paths the machine checks at once, the rest are asked about next, not drawn missing", async () => {
    serve();
    const paths = Array.from({ length: 250 }, (_, i) => `/srv/shop/f${i}.md`);
    handlers.locate_files = disk(paths);
    await conversation([["assistant", `Changed ${paths.join(" ")}`]]);
    // The last one is found, and opens.
    await openLink(screen.getByText("/srv/shop/f249.md"));
    await waitFor(() => expect(reads().map((r: any) => r.path)).toEqual(["/srv/shop/f249.md"]));
    expect(callsOf("locate_files").map((c: any) => c.paths.length)).toEqual([200, 50]);
    expect(missing()).toEqual([]);
    expect(document.querySelectorAll(".md a.file-link").length).toBe(250);
  });

  it("a relative path found in a folder the agent worked in opens from there, without a failed read", async () => {
    const real = "/srv/review/r8/src/Shop/crates/api/src/configuration/mod.rs";
    serve("t1", { [real]: "// the real one" });
    handlers.locate_files = disk([real]);
    await reviewed("See `configuration/mod.rs`.");
    await waitFor(() => expect(callsOf("locate_files").length).toBe(2));
    expect(callsOf("locate_files")[1]).toEqual({ machine: null, places: ["/srv/review/r8/src/Shop", "/srv/review/r7/src/Shop", "/srv/shop"], paths: ["configuration/mod.rs"] });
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
