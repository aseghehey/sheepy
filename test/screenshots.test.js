// The README's screenshots (scripts/screenshots): the window builds with
// Tauri stood in by mock-tauri.ts, so `npm run screenshots` works.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build, resolveConfig } from "vite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG = fileURLToPath(new URL("../scripts/screenshots/vite.config.ts", import.meta.url));

test("the screenshots' window builds: everything it takes from Tauri is stood in", async () => {
  const warnings = [];
  const out = await build({
    configFile: CONFIG,
    logLevel: "silent",
    build: { write: false, rolldownOptions: { onwarn: (w) => warnings.push(w.code) } },
  });
  const files = (Array.isArray(out) ? out : [out]).flatMap((o) => o.output.map((f) => f.fileName));
  assert.ok(files.some((f) => f.endsWith(".js")), `built: ${files.join(", ")}`);
  assert.deepEqual(warnings.filter((code) => code === "MISSING_EXPORT"), [], "no name the window imports is missing from the stand-in");
});

test("every Tauri module the window imports is stood in: none would reach for Tauri in Chrome", async () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const code = readdirSync(src, { recursive: true }).filter((f) => /\.(tsx?|jsx?)$/.test(f)).map((f) => readFileSync(join(src, f), "utf8"));
  const imported = new Set(code.flatMap((text) => [...text.matchAll(/from "(@tauri-apps\/[^"]+)"/g)].map((m) => m[1])));
  const config = await resolveConfig({ configFile: CONFIG, logLevel: "silent" }, "build");
  const mocked = new Set(config.resolve.alias.filter((a) => a.replacement.endsWith("mock-tauri.ts")).map((a) => a.find));
  assert.ok(imported.has("@tauri-apps/api/window"), "the notifications' window calls are among them");
  assert.deepEqual([...imported].filter((m) => !mocked.has(m)), []);
});
