// Runs before every window test: Tauri's modules answered by ui-test/tauri.ts,
// and the browser bits jsdom doesn't have.
import { afterEach, vi } from "vitest";
import { cleanup, configure } from "@testing-library/react";
import { reset } from "./tauri";

// findBy… and waitFor give up after this long. Testing Library's 1 s is
// shorter than a render takes on a loaded machine or under coverage, which
// failed tests that were right; a passing wait returns as soon as it passes.
configure({ asyncUtilTimeout: 5000 });

vi.mock("@tauri-apps/api/core", async () => {
  const t = await import("./tauri");
  return { invoke: t.invoke };
});
vi.mock("@tauri-apps/api/event", async () => {
  const t = await import("./tauri");
  return { listen: t.listen };
});
vi.mock("@tauri-apps/plugin-log", () => ({ error: async () => {}, warn: async () => {}, info: async () => {} }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: async () => {}, revealItemInDir: async () => {} }));
// Notifications and the window's own calls (the dock's badge, a bounce, focus),
// kept in globalThis.__notify for tests to look at; onAction's listener in __notify.click.
const notifyLog = () => ((globalThis as any).__notify ??= { sent: [], window: [], click: null, granted: true });
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: async () => notifyLog().granted, requestPermission: async () => (notifyLog().granted ? "granted" : "denied"),
  sendNotification: (n: any) => { notifyLog().sent.push(n); },
  onAction: async (fn: any) => { notifyLog().click = fn; return { unregister: async () => {} }; },
}));
vi.mock("@tauri-apps/api/window", () => ({
  UserAttentionType: { Critical: 1, Informational: 2 },
  getCurrentWindow: () => new Proxy({}, { get: (_t, name: string) => async (...args: any[]) => { notifyLog().window.push([name, ...args]); } }),
}));

// The message list is virtualized, and jsdom has no layout to measure: a
// plain list stands in, drawing every message.
vi.mock("react-virtuoso", async () => {
  const React = await import("react");
  const Virtuoso = React.forwardRef(function Virtuoso(props: any, ref: any) {
    React.useImperativeHandle(ref, () => ({ scrollToIndex(to: any) { ((globalThis as any).__scrolledTo ??= []).push(to); }, scrollTo() {}, scrollBy() {} }));
    const { data = [], itemContent, components = {}, className, context } = props;
    const { Header, Footer } = components;
    // What it was last given, for tests of how the list is set up.
    (globalThis as any).__virtuoso = props;
    // Its scroller, given to whoever asks, as the real one does.
    return React.createElement("div", { className, "data-virtuoso-scroller": true, ref: props.scrollerRef },
      Header ? React.createElement(Header, { context }) : null,
      data.map((item: any, i: number) => React.createElement("div", { key: i }, itemContent(i, item))),
      Footer ? React.createElement(Footer, { context }) : null);
  });
  return { Virtuoso };
});

Element.prototype.scrollIntoView = function () {};
class NoResize { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver ??= NoResize;
(globalThis as any).matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

afterEach(async () => {
  cleanup();
  reset();
  // Where files were found is kept a while; each test looks afresh.
  (await import("../src/components/Markdown")).forgetFiles?.();
  // Each session's note about a draft in its terminal is kept while Sheepy runs: each test starts with none.
  ((await import("../src/components/draftMirror")) as { forgetNotes?: () => void }).forgetNotes?.();
  // Each agent's models are asked again in each test, as after Sheepy starts.
  (await import("../src/lib/offers")).forgetModels();
  (globalThis as any).__scrolledTo = [];
  (globalThis as any).__notify = { sent: [], window: [], click: null, granted: true };
  localStorage.clear();
});

// xterm.js draws on a canvas jsdom lacks: a stand-in that records what's
// written and lets a test type (ui-test/terminal.test.tsx).
vi.mock("@xterm/xterm", () => {
  class Terminal {
    static last: any = null;
    cols = 80; rows = 24; written: string[] = []; typed: ((d: string) => void) | null = null;
    constructor() { (Terminal as any).last = this; (globalThis as any).__term = this; }
    loadAddon() {} open() {} focus() {} dispose() {}
    write(d: any) { this.written.push(typeof d === "string" ? d : new TextDecoder().decode(d)); }
    onData(fn: (d: string) => void) { this.typed = fn; return { dispose() {} }; }
  }
  return { Terminal };
});
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} disconnect() {} };
