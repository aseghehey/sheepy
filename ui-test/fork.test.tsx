// Forking a session: a new one with the conversation so far, opened in its place.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf, emit, reset } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";
import { WAIT } from "./patience";

const LOG = "/h/.claude/projects/-srv-api/00000000-0000-4000-8000-000000000019.jsonl";
function serve() {
  handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Tune cache", labels: {},
    foreground: { name: "claude", pid: 7, cwd: "/srv/api" }, status: { state: "idle" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => LOG;
  handlers.fork_session = () => "t9";
}
// A fork's name: a random cheese and animal, never its parent's.
const A_NAME = expect.stringMatching(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);

describe("forking a session", () => {
  it("starts a fork of this conversation, named as one, and opens it", async () => {
    localStorage.removeItem("target");
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    fireEvent.click(await screen.findByRole("button", { name: "Fork this session" }));
    await waitFor(() => expect(callsOf("fork_session")).toEqual([{ address: "t1", log: LOG, title: A_NAME, at: null }]));
    await waitFor(() => expect(document.querySelector(".chat-title")?.textContent).toBe(callsOf("fork_session")[0].title));
    expect(JSON.parse(localStorage.getItem("target") ?? "null")).toMatchObject({ kind: "session", address: "t9" });
  });

  it("from ⌘K too; a fork that fails says why and stays put", async () => {
    localStorage.removeItem("target");
    serve();
    handlers.fork_session = () => { throw "the fork didn't start: claude isn't installed there"; };
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await screen.findByRole("button", { name: "Fork this session" });
    window.dispatchEvent(new Event("sheepy:fork-session"));
    expect(await screen.findByText(/the fork didn't start/, {}, WAIT)).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("target") ?? "null")).toMatchObject({ address: "t1" });
  });
});

// A session Sheepy's helper runs on this computer, before its first message:
// its helper knows no conversation yet, so it has no log.
const FRESH = "c0ffee00c0ff";
const FRESH_LOG = "/h/.claude/projects/-srv-shop/9d1c7a52-1f2e-4a3b-8c4d-5e6f7a8b9c0d.jsonl";
const FORK_FIRST = "Send a message first: there's no conversation to fork yet.";
function serveFresh() {
  handlers.terminals = () => ({ terminals: [{ address: "t3", state: "live", agent: null, title: "", status: null,
    labels: { "sheepy.helper": FRESH, "sheepy.agent": "claude", "sheepy.title": "Brie Otter" },
    foreground: { name: "Python", pid: 30, cwd: "/srv/shop" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [{ key: FRESH, state: "idle", session: null, log: null, version: HELPER_VERSION }];
  handlers.agent_events = () => `/h/.sheepy/agents/${FRESH}/events.jsonl`;
  handlers.agent_command = () => null;
  handlers.fork_session = () => "t9";
}
const forkButton = () => screen.findByRole("button", { name: "Fork this session" });

describe("before a session's first message", () => {
  it("Fork is there but can't be used, says to send a message first, and starts nothing; then it forks", async () => {
    localStorage.removeItem("target");
    serveFresh();
    render(<App />);
    fireEvent.click(await side().findByText("Brie Otter"));
    const fork = await forkButton();
    expect(fork.getAttribute("aria-disabled")).toBe("true");
    expect(fork.title).toBe(FORK_FIRST);
    fireEvent.click(fork);
    expect(await screen.findByText(FORK_FIRST)).toBeTruthy();
    window.dispatchEvent(new Event("sheepy:fork-session"));
    expect(callsOf("fork_session")).toEqual([]);
    // The first message: the helper names the conversation and its log,
    // and the log has it.
    await waitFor(() => expect(callsOf("follow").some((f: any) => f.id === `agent::${FRESH}`)).toBe(true));
    emit("log", { id: `agent::${FRESH}`, first: true, from: 0, to: 10, lines: [
      { at: 0, line: JSON.stringify({ t: "session", session: "9d1c7a52-1f2e-4a3b-8c4d-5e6f7a8b9c0d", log: FRESH_LOG }) }] });
    await waitFor(() => expect(callsOf("follow").some((f: any) => f.file === FRESH_LOG)).toBe(true));
    emit("log", { id: "session:t3", first: true, from: 0, to: 100, lines: [say("u1", "Find the slow query"), reply("a1", "It's the join.")]
      .map((r, i) => ({ at: i, line: JSON.stringify(r) })) });
    await screen.findByText("It's the join.");
    await waitFor(() => expect((screen.getByRole("button", { name: "Fork this session" })).getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(screen.getByRole("button", { name: "Fork this session" }));
    await waitFor(() => expect(callsOf("fork_session")).toEqual([{ address: "t3", log: FRESH_LOG, title: A_NAME, at: "a1" }]));
  });

  it("a session whose log can't be read: Fork says that, not that nothing was said", async () => {
    localStorage.removeItem("target");
    const CODEX_LOG = "/h/.codex/sessions/2026/12/23/rollout-2026-12-23T04-00-00-01a20000-0000-7000-8000-000000000010.jsonl";
    handlers.terminals = () => ({ terminals: [{ address: "t4", state: "live", title: null, labels: {},
      foreground: { name: "codex", pid: 41, cwd: "/srv/api" }, status: { app: "codex", state: "idle" } }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.discover = () => ({ sessions: [] });
    handlers.locate = () => CODEX_LOG;
    handlers.fork_session = () => "t9";
    render(<App />);
    fireEvent.click(await side().findByText("api", { selector: ".row .label" }));
    await following("t4");
    emit("log", { id: "session:t4", error: "permission denied" });
    await waitFor(async () => expect((await forkButton()).title).toBe("Its conversation couldn't be read, so it can't be forked: permission denied"));
    expect((await forkButton()).getAttribute("aria-disabled")).toBe("true");
    expect(callsOf("fork_session")).toEqual([]);
  });

  it("a Codex session whose log has nothing said in it yet can't be forked either", async () => {
    localStorage.removeItem("target");
    const CODEX_LOG = "/h/.codex/sessions/2026/12/23/rollout-2026-12-23T04-00-00-01a20000-0000-7000-8000-000000000010.jsonl";
    handlers.terminals = () => ({ terminals: [{ address: "t4", state: "live", title: null, labels: {},
      foreground: { name: "codex", pid: 41, cwd: "/srv/api" }, status: { app: "codex", state: "idle" } }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.discover = () => ({ sessions: [] });
    handlers.locate = () => CODEX_LOG;
    handlers.fork_session = () => "t9";
    render(<App />);
    fireEvent.click(await side().findByText("api", { selector: ".row .label" }));
    await following("t4");
    emit("log", { id: "session:t4", first: true, from: 0, to: 100, lines: [
      { type: "session_meta", payload: { id: "01a20000-0000-7000-8000-000000000010", cwd: "/srv/api" } },
      { type: "turn_context", payload: { model: "openai.gpt-5.6-sol", effort: "high" } },
    ].map((r, i) => ({ at: i, line: JSON.stringify(r) })) });
    await waitFor(async () => expect((await forkButton()).getAttribute("aria-disabled")).toBe("true"));
    expect((await forkButton()).title).toBe(FORK_FIRST);
    window.dispatchEvent(new Event("sheepy:fork-session"));
    expect(await screen.findByText(FORK_FIRST)).toBeTruthy();
    expect(callsOf("fork_session")).toEqual([]);
  });
});

const say = (uuid: string, text: string) => ({ type: "user", uuid, message: { role: "user", content: text } });
const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });
const conversation = (address = "t1", records = [say("u1", "Find the slow query"), reply("a1", "It's the join on orders."), say("u2", "Fix it"), reply("a2", "Fixed.")]) =>
  emit("log", { id: `session:${address}`, first: true, from: 0, to: 100, lines: records.map((r, i) => ({ at: i, line: JSON.stringify(r) })) });
// The conversation's own log is followed (not just the helper's events),
// so what's sent for it is taken.
const following = (address: string) => waitFor(() => expect(callsOf("follow").some((c: any) => c.id === `session:${address}` && !c.plain)).toBe(true));
// The conversation's own messages, not the outline's list of prompts.
const NOT_OUTLINE = { ignore: "script, style, .outline *" };
const rowOf = (text: string) => screen.getByText(text, NOT_OUTLINE).closest(".msg-row") as HTMLElement;

describe("a message's actions", () => {
  it("are icons, named for what they do; Copy copies the message and shows a check", async () => {
    localStorage.removeItem("target");
    serve();
    const wrote: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { wrote.push(t); } } });
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await following("t1");
    conversation();
    await screen.findByText("It's the join on orders.");
    const actions = rowOf("It's the join on orders.").querySelector(".msg-actions") as HTMLElement;
    const fork = within(actions).getByRole("button", { name: "Fork" });
    const copy = within(actions).getByRole("button", { name: "Copy" });
    for (const b of [fork, copy]) {
      expect(b.textContent).toBe("");
      expect(b.querySelector("svg")).toBeTruthy();
      expect(b.title).not.toBe("");
    }
    fireEvent.click(copy);
    await waitFor(() => expect(within(actions).getByRole("button", { name: "Copied" })).toBeTruthy());
    expect(wrote).toEqual(["It's the join on orders."]);
    expect(within(actions).getByRole("button", { name: "Copied" }).classList.contains("done")).toBe(true);
    // Back to Copy after a moment.
    await waitFor(() => expect(within(actions).getByRole("button", { name: "Copy" })).toBeTruthy(), WAIT);
  });
});

describe("forking from a point in the conversation", () => {
  it("a reply forks through it; the header's Fork, from the latest reply", async () => {
    localStorage.removeItem("target");
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await following("t1");
    conversation();
    await screen.findByText("It's the join on orders.");
    fireEvent.click(within(rowOf("It's the join on orders.")).getByRole("button", { name: "Fork" }));
    await waitFor(() => expect(callsOf("fork_session")).toEqual([{ address: "t1", log: LOG, title: A_NAME, at: "a1" }]));
    expect(localStorage.getItem("draft:t9")).toBeNull();
  });

  it("a message of the person's forks from before it, the message waiting in the fork's message box", async () => {
    localStorage.removeItem("target");
    localStorage.removeItem("draft:t9");
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await following("t1");
    conversation();
    await screen.findByText("Fix it", NOT_OUTLINE);
    expect(within(rowOf("Find the slow query")).queryByRole("button", { name: "Fork" })).toBeNull();
    fireEvent.click(within(rowOf("Fix it")).getByRole("button", { name: "Fork" }));
    await waitFor(() => expect(callsOf("fork_session")).toEqual([{ address: "t1", log: LOG, title: A_NAME, at: "a1" }]));
    await waitFor(() => expect(localStorage.getItem("draft:t9")).toBe("Fix it"));
  });

  it("from the header: through the latest reply", async () => {
    localStorage.removeItem("target");
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await following("t1");
    conversation();
    await screen.findByText("Fixed.");
    fireEvent.click(screen.getByRole("button", { name: "Fork this session" }));
    await waitFor(() => expect(callsOf("fork_session")).toEqual([{ address: "t1", log: LOG, title: A_NAME, at: "a2" }]));
  });
});

// Two sessions Sheepy's helper runs on devhost: the original (t1, "p1") and a fork of it (t2).
const KEY1 = "aaaa1111aaaa", KEY2 = "bbbb2222bbbb";
const P1 = "00000000-0000-4000-8000-000000000019", F1 = "00000000-0000-4000-8000-000000000021";
const helperTerm = (n: number, key: string, title: string) => ({ address: `devhost/t${n}`, state: "live", agent: null, title: "", status: null,
  labels: { "sheepy.helper": key, "sheepy.agent": "claude", "sheepy.title": title, "sheepy.group": "Shop" },
  foreground: { name: "Python", pid: 70 + n, cwd: "/srv/shop" } });
// `helperSaysFork: false`: the fork's helper was started again since, on its
// own conversation (a restart, or herdr-core bringing it back), so it no
// longer says it's a fork.
function serveForks({ parentOpen = true, forkSession = F1 as string | null, helperSaysFork = true } = {}) {
  handlers.terminals = () => ({ terminals: [...(parentOpen ? [helperTerm(1, KEY1, "Brie Otter")] : []), helperTerm(2, KEY2, "Gouda Heron")] });
  handlers.machines = () => ({ machines: [{ name: "devhost", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [
    ...(parentOpen ? [{ key: KEY1, state: "idle", session: P1, log: `/h/.claude/projects/-srv-shop/${P1}.jsonl`, version: HELPER_VERSION, title: "Brie Otter" }] : []),
    { key: KEY2, state: "idle", session: forkSession, ...(helperSaysFork ? { fork: P1, fork_at: "a1" } : {}),
      log: `/h/.claude/projects/-srv-shop/${forkSession ?? P1}.jsonl`, version: HELPER_VERSION, title: "Gouda Heron" },
  ];
  handlers.agent_events = ({ key }: any) => `/h/.sheepy/agents/${key}/events.jsonl`;
  handlers.store_sessions = () => [{ session: P1, machine: "devhost", agent: "claude", address: "devhost/t1", cwd: "/srv/shop", title: "Brie Otter",
    group: "Shop", state: parentOpen ? "open" : "closed", why: "closed in Sheepy", holder: "H1", seen: Date.now(), changed: Date.now() }];
  handlers.store_apply = () => null;
  handlers.store_forks = () => [];
  handlers.store_fork = () => null;
  handlers.herdr_holder = () => "H1";
  handlers.resume = () => "devhost/t5";
}

// A session on devhost as sessions_state gives it (src-tauri/src/sessions/view.rs
// Session), running unless `extra` says otherwise.
const inRecord = (id: string, title: string, extra: Record<string, unknown> = {}) => ({ machine: "devhost", agent: "claude", agent_session_id: id,
  address: null, cwd: "/srv/shop", title, grp: "Shop", forked_from: null, forked_at: null, now: "running", status: "idle", ...extra });
const ARCHIVED = { address: null, now: "archived", closed: true, why: "closed in Sheepy", at: 1 };
// Sheepy acts, and the record has `sessions()` (as they are when it's looked at).
function actingWith(sessions: () => any[]) {
  handlers.sessions_acting = () => true;
  handlers.sessions_state = () => ({ acting: true, machines: [], sessions: sessions() });
}
const forkedRow = (name: string) => Boolean(within(side().getByText(name).closest(".row") as HTMLElement).queryByText("Forked"));
const divider = () => document.querySelector(".forked-from") as HTMLElement | null;
const shownDivider = () => waitFor(() => { const d = divider(); if (!d) throw new Error("no divider yet"); return d; });

describe("a fork, shown as one", () => {
  it("its sidebar row says Forked, and its link to its parent is kept once it has its own id", async () => {
    localStorage.removeItem("target");
    serveForks();
    render(<App />);
    const row = (await side().findByText("Gouda Heron")).closest(".row") as HTMLElement;
    await waitFor(() => expect(within(row).getByText("Forked")).toBeTruthy());
    const parent = side().getByText("Brie Otter").closest(".row") as HTMLElement;
    expect(within(parent).queryByText("Forked")).toBeNull();
    await waitFor(() => expect(callsOf("store_fork")).toEqual([{ fork: { session: F1, machine: "devhost", parent: P1, at: "a1", agent: "claude", cwd: "/srv/shop", title: "Brie Otter" } }]));
  });

  it("sits right under its parent in the sidebar, a step in, and the group's sessions are nested under it", async () => {
    localStorage.removeItem("target");
    serveForks();
    // Another session in the group that started between them.
    const base = handlers.terminals;
    handlers.terminals = () => {
      const [parent, fork] = base({}).terminals;
      return { terminals: [parent, { ...helperTerm(3, "cccc3333cccc", "Tune queue"), address: "devhost/t1b" }, fork] };
    };
    render(<App />);
    await side().findByText("Gouda Heron");
    const names = () => [...document.querySelectorAll("aside.sidebar .window-rows .row .label")].map((e) => e.textContent);
    await waitFor(() => expect(names().indexOf("Gouda Heron")).toBe(names().indexOf("Brie Otter") + 1));
    expect(names()).toContain("Tune queue");
    const fork = side().getByText("Gouda Heron").closest(".fork-child") as HTMLElement;
    expect(fork.style.getPropertyValue("--depth")).toBe("1");
    expect(side().getByText("Brie Otter").closest(".fork-child")).toBeNull();
    expect(side().getByText("Tune queue").closest(".window-rows")).toBeTruthy();
  });

  it("a fork with no id of its own yet is a fork too, and isn't kept as one until it has", async () => {
    localStorage.removeItem("target");
    serveForks({ forkSession: null });
    render(<App />);
    const row = (await side().findByText("Gouda Heron")).closest(".row") as HTMLElement;
    await waitFor(() => expect(within(row).getByText("Forked")).toBeTruthy());
    expect(callsOf("store_fork")).toEqual([]);
  });

  it("its chat shows where it began, and opens its parent where it runs", async () => {
    localStorage.removeItem("target");
    serveForks();
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devhost/t2");
    conversation("devhost/t2", [say("u1", "Find the slow query"), reply("a1", "It's the join on orders."), say("u3", "Try an index instead")]);
    await screen.findByText("Try an index instead", NOT_OUTLINE);
    const divider = document.querySelector(".forked-from") as HTMLElement;
    expect(divider.textContent).toMatch(/Forked from Brie Otter/);
    // After the reply it was forked through, before the fork's own messages.
    const order = [...document.querySelectorAll(".forked-from, .msg-row")].map((e) => e.classList.contains("forked-from") ? "|" : e.textContent?.slice(0, 8));
    expect(order.indexOf("|")).toBe(2);
    fireEvent.click(within(divider).getByRole("button", { name: "Brie Otter" }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem("target") ?? "null")).toMatchObject({ address: "devhost/t1" }));
    expect(callsOf("resume")).toEqual([]);
  });

  it("carries its parent's earlier conversation, before the parent's last compaction, view only", async () => {
    localStorage.removeItem("target");
    serveForks();
    const B = "b0b0b0b0-0000-4000-8000-000000000001";
    const PARENT_LOG = `/h/.claude/projects/-srv-shop/${P1}.jsonl`;
    handlers.log_line_of = () => 500;
    handlers.page = ({ file, from, to }: any) => file === PARENT_LOG
      ? { from: 0, to, lines: [say("p1", "Earlier question"), reply("p2", "Earlier answer")].map((r, i) => ({ at: i * 200, line: JSON.stringify(r) })).filter((l) => l.at >= from && l.at < to) }
      : { from, to, lines: [] };
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devhost/t2");
    conversation("devhost/t2", [{ type: "custom-title", customTitle: "Gouda Heron" } as any, { type: "system", subtype: "compact_boundary", uuid: B, logicalParentUuid: "p2" } as any,
      say("u1", "Find the slow query"), reply("a1", "It's the join on orders."), say("u3", "Try an index instead")]);
    await screen.findByText("Try an index instead", NOT_OUTLINE);
    // Its own log is all here, and begins at the parent's compaction: the rest is in the parent's.
    await waitFor(() => expect(callsOf("log_line_of")).toEqual([{ machine: "devhost", file: PARENT_LOG, uuid: B }]));
    fireEvent.click(await screen.findByRole("button", { name: "Load earlier messages" }));
    expect(await screen.findByText("Earlier answer", NOT_OUTLINE)).toBeTruthy();
    expect(callsOf("page").filter((c: any) => c.file === PARENT_LOG).map((c: any) => c.to)).toEqual([500]);
    // All of it now: nothing earlier to load.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull());
    // The parent's part: copied from, never forked from (the fork's agent has only the summary of it).
    expect(within(rowOf("Earlier answer")).queryByRole("button", { name: "Fork" })).toBeNull();
    expect(within(rowOf("Earlier answer")).getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(within(rowOf("Earlier question")).queryByRole("button", { name: "Fork" })).toBeNull();
    expect(within(rowOf("It's the join on orders.")).getByRole("button", { name: "Fork" })).toBeTruthy();
    // In order: the parent's earlier conversation, then the fork's log, the divider after its point.
    const order = [...document.querySelectorAll(".forked-from, .msg-row")].map((e) => e.classList.contains("forked-from") ? "|" : e.textContent?.slice(0, 8));
    expect(order).toEqual(["Earlier ", "Earlier ", "Find the", "It's the", "|", "Try an i"]);
  });

  it("without the parent's log, or a fork log that begins with the conversation, there's nothing earlier", async () => {
    localStorage.removeItem("target");
    serveForks();
    handlers.log_line_of = () => null;
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devhost/t2");
    conversation("devhost/t2", [{ type: "system", subtype: "compact_boundary", uuid: "b0b0b0b0-0000-4000-8000-000000000002" } as any, say("u1", "Find the slow query"), reply("a1", "It's the join on orders.")]);
    await screen.findByText("It's the join on orders.", NOT_OUTLINE);
    await waitFor(() => expect(callsOf("log_line_of").length).toBe(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
    // Drawn afresh, its calls too: `following` must wait for this window, not find the last one's.
    cleanup();
    reset();
    localStorage.removeItem("target");
    serveForks();
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devhost/t2");
    conversation("devhost/t2", [say("u1", "Find the slow query"), reply("a1", "It's the join on orders.")]);
    await screen.findByText("It's the join on orders.", NOT_OUTLINE);
    await new Promise((r) => setTimeout(r, 50));
    expect(callsOf("log_line_of")).toEqual([]);
    expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
  });

  it("a parent that isn't running any more is resumed, in its folder and group", async () => {
    localStorage.removeItem("target");
    serveForks({ parentOpen: false });
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devhost/t2");
    conversation("devhost/t2", [say("u1", "Find the slow query"), reply("a1", "It's the join on orders.")]);
    const divider = await waitFor(() => { const d = document.querySelector(".forked-from"); if (!d) throw new Error("no divider yet"); return d as HTMLElement; });
    fireEvent.click(within(divider).getByRole("button", { name: "Brie Otter" }));
    await waitFor(() => expect(callsOf("resume")).toEqual([{ machine: "devhost", project: "/srv/shop", session: P1, title: "Brie Otter", agent: "claude" }]));
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "devhost/t5", group: "Shop" }]));
    await waitFor(() => expect(JSON.parse(localStorage.getItem("target") ?? "null")).toMatchObject({ address: "devhost/t5" }));
  });

  it("while Sheepy acts, one only the record links sits under its parent, and its chat says what it was forked from, its terminal gone too", async () => {
    localStorage.removeItem("target");
    // Made by another Sheepy on this Mac (a development build): today's store
    // has neither it nor its parent.
    serveForks({ helperSaysFork: false });
    handlers.store_sessions = () => [];
    let forkRuns = true;
    actingWith(() => [inRecord(P1, "Brie Otter", { address: "devhost/t1" }),
      inRecord(F1, "Gouda Heron", { forked_from: P1, forked_at: "a1", ...(forkRuns ? { address: "devhost/t2" } : ARCHIVED) })]);
    render(<App />);
    await side().findByText("Gouda Heron");
    await waitFor(() => expect(forkedRow("Gouda Heron")).toBe(true));
    expect(forkedRow("Brie Otter")).toBe(false);
    const names = () => [...document.querySelectorAll("aside.sidebar .window-rows .row .label")].map((e) => e.textContent);
    expect(names().indexOf("Gouda Heron")).toBe(names().indexOf("Brie Otter") + 1);
    expect((side().getByText("Gouda Heron").closest(".fork-child") as HTMLElement).style.getPropertyValue("--depth")).toBe("1");
    fireEvent.click(side().getByText("Gouda Heron"));
    await following("devhost/t2");
    conversation("devhost/t2", [say("u1", "Find the slow query"), reply("a1", "It's the join on orders."), say("u3", "Try an index instead")]);
    await screen.findByText("Try an index instead", NOT_OUTLINE);
    expect((await shownDivider()).textContent).toMatch(/Forked from Brie Otter/);
    const order = [...document.querySelectorAll(".forked-from, .msg-row")].map((e) => e.classList.contains("forked-from") ? "|" : e.textContent?.slice(0, 8));
    expect(order.indexOf("|")).toBe(2);
    // Its terminal gone (the record has it archived): its chat still says so.
    forkRuns = false;
    handlers.terminals = () => ({ terminals: [helperTerm(1, KEY1, "Brie Otter")] });
    act(() => { emit("terminals", handlers.terminals({})); });
    await waitFor(() => expect(side().queryByText("Gouda Heron")).toBeNull());
    expect(divider()?.textContent).toMatch(/Forked from Brie Otter/);
    // Its parent opens where it runs.
    fireEvent.click(within(divider() as HTMLElement).getByRole("button", { name: "Brie Otter" }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem("target") ?? "null")).toMatchObject({ address: "devhost/t1" }));
    expect(callsOf("resume")).toEqual([]);
  });

  it("while Sheepy acts, a parent that isn't running is named and resumed as the record has it, not as today's store does", async () => {
    localStorage.removeItem("target");
    serveForks({ parentOpen: false, helperSaysFork: false });
    // Today's store remembers the parent from before it was renamed and moved.
    handlers.store_sessions = () => [{ session: P1, machine: "devhost", agent: "claude", address: "devhost/t1", cwd: "/srv/old", title: "Old name",
      group: "Old", state: "closed", why: "closed in Sheepy", holder: "H1", seen: Date.now(), changed: Date.now() }];
    actingWith(() => [inRecord(P1, "Brie Otter", ARCHIVED), inRecord(F1, "Gouda Heron", { address: "devhost/t2", forked_from: P1, forked_at: "a1" })]);
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devhost/t2");
    conversation("devhost/t2", [say("u1", "Find the slow query"), reply("a1", "It's the join on orders.")]);
    const shown = await shownDivider();
    expect(shown.textContent).toMatch(/Forked from Brie Otter/);
    fireEvent.click(within(shown).getByRole("button", { name: "Brie Otter" }));
    await waitFor(() => expect(callsOf("resume")).toEqual([{ machine: "devhost", project: "/srv/shop", session: P1, title: "Brie Otter", agent: "claude" }]));
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "devhost/t5", group: "Shop" }]));
  });

  it("today's store answers while Sheepy only watches, the record alone while it acts (before its first answer too), and new links are kept in the store either way", async () => {
    // Under the parent: a fork only today's store links (F1), one only the
    // record links (F2), and one made here whose helper still says it's a
    // fork (F3), which today's store doesn't have yet.
    const F2 = "00000000-0000-4000-8000-000000000022", F3 = "00000000-0000-4000-8000-000000000023";
    const KEY3 = "cccc3333cccc", KEY4 = "dddd4444dddd";
    const log = (id: string) => `/h/.claude/projects/-srv-shop/${id}.jsonl`;
    const serve = () => {
      serveForks({ helperSaysFork: false });
      handlers.terminals = () => ({ terminals: [helperTerm(1, KEY1, "Brie Otter"), helperTerm(2, KEY2, "Gouda Heron"),
        helperTerm(3, KEY3, "Feta Lynx"), helperTerm(4, KEY4, "Asiago Wren")] });
      const states = handlers.agent_states({});
      handlers.agent_states = () => [...states,
        { key: KEY3, state: "idle", session: F2, log: log(F2), version: HELPER_VERSION, title: "Feta Lynx" },
        { key: KEY4, state: "idle", session: F3, fork: P1, fork_at: "a1", log: log(F3), version: HELPER_VERSION, title: "Asiago Wren" }];
      handlers.store_forks = () => [{ session: F1, machine: "devhost", parent: P1, at: "a1", agent: "claude", cwd: "/srv/shop", title: "Brie Otter" }];
    };
    const sessions = [inRecord(P1, "Brie Otter", { address: "devhost/t1" }), inRecord(F1, "Gouda Heron", { address: "devhost/t2" }),
      inRecord(F2, "Feta Lynx", { address: "devhost/t3", forked_from: P1, forked_at: "a1" }),
      inRecord(F3, "Asiago Wren", { address: "devhost/t4", forked_from: P1, forked_at: "a1" })];
    const kept = [{ fork: { session: F3, machine: "devhost", parent: P1, at: "a1", agent: "claude", cwd: "/srv/shop", title: "Brie Otter" } }];

    // Watching: today's store, as before. The record's answer is in once
    // devhost shows "checking…", and its link isn't read.
    localStorage.removeItem("target");
    serve();
    handlers.sessions_acting = () => false;
    handlers.sessions_state = () => ({ acting: false, machines: [{ machine: "devhost", reach: { now: "checking" } }], sessions });
    render(<App />);
    await side().findByText("Asiago Wren");
    await waitFor(() => expect(forkedRow("Gouda Heron")).toBe(true));
    await waitFor(() => expect(side().getByText("checking…")).toBeTruthy());
    expect(forkedRow("Asiago Wren")).toBe(true);
    expect(forkedRow("Feta Lynx")).toBe(false);
    await waitFor(() => expect(callsOf("store_fork")).toEqual(kept));

    // Acting: nothing but what helpers say until the record answers, then the record's links alone.
    cleanup();
    reset();
    localStorage.removeItem("target");
    serve();
    const state = { acting: true, machines: [], sessions };
    let answer: (s: typeof state) => void = () => {};
    handlers.sessions_acting = () => true;
    handlers.sessions_state = () => new Promise((r) => { answer = r; });
    render(<App />);
    await side().findByText("Asiago Wren");
    await waitFor(() => expect(forkedRow("Asiago Wren")).toBe(true));
    expect(forkedRow("Gouda Heron")).toBe(false);
    expect(forkedRow("Feta Lynx")).toBe(false);
    handlers.sessions_state = () => state;
    await act(async () => { answer(state); });
    await waitFor(() => expect(forkedRow("Feta Lynx")).toBe(true));
    expect(forkedRow("Gouda Heron")).toBe(false);
    expect(forkedRow("Asiago Wren")).toBe(true);
    await waitFor(() => expect(callsOf("store_fork")).toEqual(kept));
  });
});

describe("a fork's name", () => {
  afterEach(() => vi.restoreAllMocks());
  it("is a random one of its own, not its parent's, and not one a session has", async () => {
    localStorage.removeItem("target");
    serveForks();
    // The first random pick is taken (the fork's own name); the next isn't.
    const picks = [0, 0, 0.5, 0.5];
    vi.spyOn(Math, "random").mockImplementation(() => picks.shift() ?? 0.25);
    const states = handlers.agent_states;
    handlers.agent_states = () => states({}).map((s: any) => (s.key === KEY2 ? { ...s, title: "Asiago Aardvark" } : s));
    handlers.terminals = () => ({ terminals: [helperTerm(1, KEY1, "Brie Otter"), helperTerm(2, KEY2, "Asiago Aardvark")] });
    handlers.fork_session = () => "devhost/t9";
    render(<App />);
    fireEvent.click(await side().findByText("Asiago Aardvark"));
    await following("devhost/t2");
    conversation("devhost/t2", [{ type: "custom-title", customTitle: "Brie Otter" } as any, say("u1", "Find the slow query"), reply("a1", "It's the join on orders.")]);
    await screen.findByText("It's the join on orders.");
    fireEvent.click(screen.getByRole("button", { name: "Fork this session" }));
    await waitFor(() => expect(callsOf("fork_session")).toHaveLength(1));
    const name = callsOf("fork_session")[0].title;
    expect(name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    expect(name).not.toBe("Asiago Aardvark");
    expect(name).not.toMatch(/Brie|Otter|fork/i);
  });
});
