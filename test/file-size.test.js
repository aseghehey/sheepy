// AGENTS.md's size rule, checked: no code file in the repository is longer
// than BUDGET lines, except the ones listed in OVER_BUDGET, which were
// longer when the rule came in. That list only shrinks: a file split to fit
// is taken off it (the test says so), and none is added
// (docs/design/modularity-plan.md says how each one comes off).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Lines a code file may have, tests included. On main when the rule came in
 * (b33ca42), the 90th percentile of the repository's 311 code files was 744
 * lines; 800 is that rounded up to the next hundred, and 284 of them fit.
 */
const BUDGET = 800;

/** What counts as code: the window's, the Rust side's, the helper's, the tools', their tests, the styles. */
const CODE = /\.(rs|ts|tsx|js|jsx|mjs|cjs|py|sh|css)$/;

/** The files longer than BUDGET when the rule came in, with their lines then. Never add one. */
const OVER_BUDGET = [
  "src-tauri/src/agentd.rs", // 2743
  "src-tauri/src/agents/codex/run.py", // 854
  "src-tauri/src/core_update.rs", // 1670
  "src-tauri/src/files.rs", // 2597
  "src-tauri/src/hc.rs", // 1201
  "src-tauri/src/hc/fake.rs", // 3674
  "src-tauri/src/lib.rs", // 17185
  "src-tauri/src/logs.rs", // 2066
  "src-tauri/src/notify.rs", // 936
  "src-tauri/src/pty.rs", // 1289
  "src-tauri/src/sessions/act.rs", // 1144
  "src-tauri/src/sessions/act/tests.rs", // 1735
  "src-tauri/src/sessions/decide.rs", // 1002
  "src-tauri/src/sessions/record.rs", // 2028
  "src-tauri/src/sessions/scenarios.rs", // 1295
  "src-tauri/src/sessions/view.rs", // 1285
  "src-tauri/src/sessions/watch.rs", // 2247
  "src-tauri/src/setup.rs", // 1122
  "src-tauri/src/sheepy_agent.py", // 1496
  "src-tauri/src/store.rs", // 933
  "src-tauri/src/tests_bring_in.rs", // 4013
  "src/App.tsx", // 971
  "src/components/Chat.tsx", // 1143
  "src/styles.css", // 1341
  "test/agents.test.js", // 1833
  "test/helper-chat.test.js", // 1258
  "test/helper-kiro.test.js", // 810 (on b7b31af; split once composer-badges, which grows it, lands)
  "test/helper-signals.test.js", // 2321
];

const root = fileURLToPath(new URL("..", import.meta.url));

/** The repository's code files, as `git ls-files` lists them (tracked, and new ones not ignored), links left out. */
function codeFiles() {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" });
  assert.equal(listed.status, 0, `git ls-files failed: ${listed.stderr}`);
  return [...new Set(listed.stdout.split("\0"))].filter((path) => CODE.test(path) && isFile(path));
}

/** Whether `path` is a file on disk (not one deleted but still listed, and not a link). */
function isFile(path) {
  try {
    return lstatSync(`${root}/${path}`).isFile();
  } catch {
    return false;
  }
}

/** Lines in `path`, as `wc -l` counts them, plus a last line with no newline. */
function linesOf(path) {
  const text = readFileSync(`${root}/${path}`, "utf8");
  return text.split("\n").length - (text.endsWith("\n") || text === "" ? 1 : 0);
}

const sizes = new Map(codeFiles().map((path) => [path, linesOf(path)]));

test(`no code file is longer than ${BUDGET} lines, unless it was when the rule came in`, () => {
  const over = [...sizes].filter(([path, lines]) => lines > BUDGET && !OVER_BUDGET.includes(path));
  assert.deepEqual(
    over.map(([path, lines]) => `${path}: ${lines} lines`),
    [],
    `split these by what they do (AGENTS.md, "Size"); don't add them to OVER_BUDGET`,
  );
});

test("the files over the budget are still there and still over it, or they come off the list", () => {
  const done = OVER_BUDGET.filter((path) => !((sizes.get(path) ?? 0) > BUDGET));
  assert.deepEqual(done, [], "these fit now (or are gone): take them off OVER_BUDGET in test/file-size.test.js");
  assert.deepEqual(OVER_BUDGET, [...OVER_BUDGET].sort(), "OVER_BUDGET is in order");
});
