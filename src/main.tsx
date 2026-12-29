import React from "react";
import ReactDOM from "react-dom/client";
import { ErrorBoundary } from "./components/ErrorBoundary";
import App from "./App";
import "./styles.css";
import "./styles/menu.css";
import { parseView } from "./lib/view.js";
import { themeCss } from "./lib/themes.js";
import { agentToneCss } from "./lib/agentTones.js";
import { error as logError } from "@tauri-apps/plugin-log";

// The window's own errors go to the log file too (Show logs in ⌘K).
window.addEventListener("error", (e) => { logError(`window: ${e.message} at ${e.filename}:${e.lineno}`).catch(() => {}); });
window.addEventListener("unhandledrejection", (e) => { logError(`window: unhandled ${String(e.reason?.stack ?? e.reason)}`).catch(() => {}); });

// Light, dark, or as the Mac is set, or a colour theme: before the first
// frame, so it doesn't flash. The themes' colours come from lib/themes.js,
// and each agent's badge's from its hue in agents.json (lib/agentTones.js).
const themes = document.createElement("style");
themes.id = "sheepy-themes";
themes.textContent = `${themeCss()}\n${agentToneCss()}`;
document.head.appendChild(themes);
document.documentElement.dataset.theme = parseView(localStorage.getItem("view")).theme;

// Development only: draw the window to a PNG when Sheepy's Rust side asks
// (see watch_snapshot_requests), for checking changes without a screen capture.
if (import.meta.env.DEV) {
  Promise.all([import("@tauri-apps/api/event"), import("@tauri-apps/api/core"), import("html-to-image")]).then(([ev, core, h2i]) => {
    // A shortcut pressed from outside ("ctrl+cmd+s", "cmd+k", "escape").
    ev.listen<string>("dev-key", (e) => {
      const parts = e.payload.toLowerCase().split("+");
      const key = parts.pop() ?? "";
      const has = (m: string) => parts.includes(m);
      (document.activeElement ?? window).dispatchEvent(new KeyboardEvent("keydown", { key: key.length === 1 ? key : key[0].toUpperCase() + key.slice(1), bubbles: true,
        ctrlKey: has("ctrl"), metaKey: has("cmd"), shiftKey: has("shift"), altKey: has("alt") }));
    });
    ev.listen("snapshot", async () => {
      let data: string;
      // Scrolled lists are drawn from their top: shown where they're scrolled
      // to, by moving their content up instead, for the picture.
      const moved = [...document.querySelectorAll<HTMLElement>("[data-virtuoso-scroller], .sidebar-list")].map((el) => {
        const top = el.scrollTop;
        const inner = el.firstElementChild as HTMLElement | null;
        if (!top || !inner) return null;
        const before = inner.style.transform;
        inner.style.transform = `translateY(${-top}px)`;
        el.scrollTop = 0;
        return () => { inner.style.transform = before; el.scrollTop = top; };
      });
      try {
        data = await h2i.toPng(document.body, { pixelRatio: 1, backgroundColor: getComputedStyle(document.documentElement).getPropertyValue("--bg") || "#fff" });
      } catch (e) {
        console.warn("SNAPSHOT failed", String((e as any)?.message ?? e), (e as any)?.target?.src ?? "");
        return;
      } finally {
        moved.forEach((undo) => undo?.());
      }
      await core.invoke("save_snapshot", { data });
      const entries = [...document.querySelectorAll(".entry")];
      console.warn("SNAPSHOT entries", entries.length, JSON.stringify(entries.slice(0, 3).map((e) => [e.getBoundingClientRect().top, e.getBoundingClientRect().height, (e as HTMLElement).innerText.slice(0, 80)])),
        "scroller", JSON.stringify([...document.querySelectorAll("[data-virtuoso-scroller]")].map((e) => [e.scrollTop, e.scrollHeight, e.clientHeight])));
    });
  });
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary label="window">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
