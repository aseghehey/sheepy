// ⌘⇧F: searching sessions on every machine, and Archived.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Palette } from "../src/components/Palette";
import { handlers, callsOf } from "./tauri";

const session = (id: string, name: string) => ({
  session: id, project: "/srv/shop", title: name, name: null, first: name, first_ts: 1, last_ts: Date.now() - 60000,
  messages: 4, file: `/home/me/.claude/projects/-srv-shop/${id}.jsonl`, size: 100, live: null,
});

function serve(byMachine: Record<string, (args: string[]) => any>) {
  handlers.search = ({ machine, args }: any) => {
    const h = byMachine[machine ?? ""];
    if (!h) throw "no such machine";
    return h(args);
  };
}

describe("searching sessions", () => {
  it("lists archived sessions, and says a machine that needs a login isn't included", async () => {
    serve({ "": () => ({ sessions: [session("s1", "Fix checkout")], total: 1 }) });
    render(<Palette open tab="archived" onClose={() => {}} machines={[null]}
      known={[{ name: "devhost", state: "needs_login" }]} terminals={[]} onOpen={() => {}} />);
    expect(await screen.findByText("Fix checkout")).toBeTruthy();
    expect(screen.getByText(/devhost needs a login: refresh your credentials/)).toBeTruthy();
  });

  it("says which machine's answer failed instead of showing nothing", async () => {
    serve({
      "": () => ({ sessions: [session("s1", "Fix checkout")], total: 1 }),
      vps: () => { throw "sh took longer than 60s"; },
    });
    render(<Palette open tab="archived" onClose={() => {}} machines={[null, "vps"]}
      known={[{ name: "vps", state: "connected" }]} terminals={[]} onOpen={() => {}} />);
    expect(await screen.findByText("vps: sh took longer than 60s. Its sessions aren't included.")).toBeTruthy();
    expect(screen.getByText("Fix checkout")).toBeTruthy();
  });

  it("drops the note once that machine answers again", async () => {
    let down = true;
    serve({
      "": () => ({ sessions: [], total: 0 }),
      vps: (args) => {
        if (down) throw "lost the line to vps during the call";
        return args[0] === "query" ? { mode: "exact", total: 0, sessions: [] } : { sessions: [], total: 0 };
      },
    });
    render(<Palette open tab="search" onClose={() => {}} machines={[null, "vps"]} known={[]} terminals={[]} onOpen={() => {}} />);
    expect(await screen.findByText(/vps: lost the line/)).toBeTruthy();
    down = false;
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "checkout" } });
    await waitFor(() => expect(screen.queryByText(/vps: lost the line/)).toBeNull());
  });
});

describe("Codex's tasks with the sessions that aren't running", () => {
  const task = (id: string, name: string | null, extra: any = {}) => ({
    agent: "codex", session: id, name, first: "do it", project: "/home/me/work/verifier", last_ts: Date.now() - 120000,
    file: `/home/me/.codex/sessions/2026/12/03/rollout-x-${id}.jsonl`, live: null, ...extra,
  });

  it("are listed by Codex's names, apart from running ones, and resume as Codex", async () => {
    serve({ "": () => ({ sessions: [session("s1", "Fix checkout")], total: 1 }) });
    handlers.saved_sessions = ({ agent }: any) => agent !== "codex" ? { sessions: [] } : ({ sessions: [
      task("01a2-run", "Run Rust tests on arm64"),
      task("01a2-live", "Get verifier working", { live: { pid: 4242, ancestors: [] } }),
    ] });
    handlers.resume = () => "t9";
    const onOpen = (t: any) => opened.push(t);
    const opened: any[] = [];
    render(<Palette open tab="archived" onClose={() => {}} machines={[null]} known={[]} terminals={[]} onOpen={onOpen} />);
    expect(await screen.findByText("Run Rust tests on arm64")).toBeTruthy();
    expect(screen.getByText("Fix checkout")).toBeTruthy();
    expect(screen.queryByText("Get verifier working")).toBeNull();
    const row = screen.getByText("Run Rust tests on arm64").closest(".result") as HTMLElement;
    expect(row.querySelector(".chip")!.textContent).toBe("Codex");
    expect(row.textContent).not.toMatch(/Rename/);
    fireEvent.click(row.querySelector("button.link") as HTMLElement);
    await waitFor(() => expect(callsOf("resume")[0]).toEqual({ machine: null, project: "/home/me/work/verifier", session: "01a2-run", title: "Run Rust tests on arm64", agent: "codex" }));
    await waitFor(() => expect(opened[0]).toMatchObject({ kind: "session", address: "t9" }));
  });

  it("are listed even when encontra can't answer, and a machine without Codex just has none", async () => {
    serve({ "": () => { throw "encontra isn't installed"; }, vps: () => ({ sessions: [session("s2", "Tune cache")], total: 1 }) });
    handlers.saved_sessions = ({ machine, agent }: any) => { if (machine || agent !== "codex") throw "no codex"; return { sessions: [task("01a2-x", "Investigate build failure")] }; };
    render(<Palette open tab="archived" onClose={() => {}} machines={[null, "vps"]} known={[]} terminals={[]} onOpen={() => {}} />);
    expect(await screen.findByText("Investigate build failure")).toBeTruthy();
    expect(screen.getByText("Tune cache")).toBeTruthy();
  });
});

describe("reconnecting a machine that needs a login", () => {
  it("reconnects from the search note and says so", async () => {
    serve({ "": () => ({ sessions: [], total: 0 }) });
    handlers.machine_login = ({ machine }: any) => `${machine} is connected again`;
    render(<Palette open tab="archived" onClose={() => {}} machines={[null]}
      known={[{ name: "devhost", state: "needs_login" }]} terminals={[]} onOpen={() => {}} />);
    fireEvent.click(await screen.findByText("Reconnect"));
    expect(await screen.findByText("devhost is connected again")).toBeTruthy();
  });

  it("says what's still needed when it can't", async () => {
    serve({ "": () => ({ sessions: [], total: 0 }) });
    handlers.machine_login = () => { throw "devhost is still asking for a login: run `herdr-core machine login devhost` in a terminal"; };
    render(<Palette open tab="archived" onClose={() => {}} machines={[null]}
      known={[{ name: "devhost", state: "needs_login" }]} terminals={[]} onOpen={() => {}} />);
    fireEvent.click(await screen.findByText("Reconnect"));
    expect(await screen.findByText(/still asking for a login/)).toBeTruthy();
  });

  it("is offered in the sidebar too, only for a machine that needs a login", async () => {
    const { default: App } = await import("../src/App");
    handlers.terminals = () => ({ terminals: [] });
    handlers.machines = () => ({ machines: [{ name: "devhost", state: "needs_login" }, { name: "vps", state: "unreachable" }] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.machine_login = () => "devhost is connected again";
    render(<App />);
    // Said under each machine's name in the sidebar.
    expect(await screen.findByText(/Needs a login: refresh your credentials/)).toBeTruthy();
    expect(screen.getByText("Out of reach (unreachable)")).toBeTruthy();
    expect(screen.getAllByText("Reconnect").length).toBe(1);
    fireEvent.click(screen.getByText("Reconnect"));
    expect(await screen.findByText("devhost is connected again")).toBeTruthy();
  });
});
