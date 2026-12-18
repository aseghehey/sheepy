// The window drawn with made-up sessions, for the README's screenshots
// (scripts/screenshots/shoot.sh). Tauri is stood in by mock-tauri.ts.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const mock = here("./mock-tauri.ts");

export default defineConfig({
  root: here("."),
  plugins: [react()],
  resolve: {
    alias: ["@tauri-apps/api/core", "@tauri-apps/api/event", "@tauri-apps/api/window", "@tauri-apps/plugin-log", "@tauri-apps/plugin-opener", "@tauri-apps/plugin-notification"]
      .map((find) => ({ find, replacement: mock })),
  },
  server: { port: 1430, strictPort: true, host: "127.0.0.1", fs: { allow: [here("../..")] } },
});
