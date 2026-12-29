// AGENTS.md: the window calls Rust only through src/lib/core.ts, its one
// door. Checked here: no other file of the window's code imports Tauri's
// `invoke` module (@tauri-apps/api/core), statically or dynamically.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** The one file allowed to import it. */
const DOOR = "src/lib/core.ts";

/** An import of @tauri-apps/api/core, by `from`, `import(…)` or a bare `import`. */
const IMPORTS_IT = /(?:from|import)\s*\(?\s*["']@tauri-apps\/api\/core["']/;

/** Every JS or TS file under `dir`, as a path from the repository's root. */
function codeIn(dir) {
  return readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(ts|tsx|js|jsx|mjs)$/.test(e.name))
    .map((e) => relative(root, join(e.parentPath, e.name)));
}

test("only src/lib/core.ts imports @tauri-apps/api/core", () => {
  const files = codeIn("src");
  assert.ok(files.includes(DOOR), `${DOOR} is where it was`);
  const others = files.filter((f) => f !== DOOR && IMPORTS_IT.test(readFileSync(join(root, f), "utf8")));
  assert.deepEqual(others, [], "call Rust through src/lib/core.ts (AGENTS.md)");
});

test("the check sees each way of importing it", () => {
  for (const line of [
    'import { invoke } from "@tauri-apps/api/core";',
    "import * as t from '@tauri-apps/api/core';",
    'const core = await import("@tauri-apps/api/core");',
    'import "@tauri-apps/api/core";',
  ]) assert.match(line, IMPORTS_IT, line);
  assert.doesNotMatch('import { listen } from "@tauri-apps/api/event";', IMPORTS_IT);
});
