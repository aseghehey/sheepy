// How much of the code the tests run, by line, and the floor CI holds each
// part to. `npm run coverage` runs the screen tests with vitest's coverage
// (coverage/ui), then this: the logic tests with Node's own V8 coverage, and
// with coverage.py for the helper's Python they start, then the report.
//   - The window (src/): a line counts as tested when either suite ran it.
//   - The helper (src-tauri/src/*.py), run by the logic tests. Measured when
//     `python3 -m coverage` is there, which CI requires.
// The Rust side is measured in CI's rust job (cargo llvm-cov).
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import astV8ToIstanbul from "ast-v8-to-istanbul";
import { parseAstAsync } from "vitest/node";

/** The least share of lines the tests must run, in percent, for each part. */
export const FLOORS = { window: 80, helper: 50 };

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src") + "/";
const OUT = join(ROOT, "coverage");

/**
 * The lines of one file's Istanbul coverage that hold a statement, each
 * with how often its most-run statement ran: Map(line → count).
 */
export function linesOf({ statementMap, s }) {
  const lines = new Map();
  for (const [id, { start }] of Object.entries(statementMap)) {
    lines.set(start.line, Math.max(lines.get(start.line) ?? 0, s[id] ?? 0));
  }
  return lines;
}

/** Adds one Istanbul coverage map ({ file: coverage }) into `into` (Map(file → lines)). */
export function addCoverage(into, coverage) {
  for (const [file, data] of Object.entries(coverage)) {
    const lines = into.get(file) ?? new Map();
    for (const [line, count] of linesOf(data)) lines.set(line, Math.max(lines.get(line) ?? 0, count));
    into.set(file, lines);
  }
  return into;
}

/** Each file's { file, tested, total } lines, as coverage.py's JSON report counts them. */
export function pythonFiles(report) {
  return Object.entries(report.files).map(([file, { summary }]) => ({ file, tested: summary.covered_lines, total: summary.num_statements }));
}

/** The window's files as { file, tested, total } lines, from addCoverage's map. */
export function windowFiles(files) {
  return [...files].map(([file, lines]) => ({ file, tested: [...lines.values()].filter((count) => count > 0).length, total: lines.size }));
}

/** Rows (worst first, with each one's percent) and the total of { file, tested, total } counts. */
export function summary(counts) {
  const percent = (tested, total) => (total ? (100 * tested) / total : 100);
  const rows = counts.map((c) => ({ ...c, percent: percent(c.tested, c.total) }));
  rows.sort((a, b) => a.percent - b.percent || b.total - a.total);
  const tested = rows.reduce((n, r) => n + r.tested, 0);
  const total = rows.reduce((n, r) => n + r.total, 0);
  return { rows, tested, total, percent: percent(tested, total) };
}

/** The logic tests' V8 coverage of src/, as Istanbul coverage maps. */
async function logicCoverage(dir) {
  const maps = [];
  for (const name of readdirSync(dir)) {
    const { result } = JSON.parse(readFileSync(join(dir, name), "utf8"));
    for (const script of result) {
      if (!script.url.startsWith("file://")) continue;
      const file = fileURLToPath(script.url);
      if (!file.startsWith(SRC)) continue;
      const code = readFileSync(file, "utf8");
      maps.push(await astV8ToIstanbul({ code, ast: parseAstAsync(code), coverage: script }));
    }
  }
  return maps;
}

/** What a python3 the logic tests start needs to measure itself, or null without coverage.py. */
function pythonMeasuring(dir) {
  if (spawnSync("python3", ["-m", "coverage", "--version"], { stdio: "ignore" }).status !== 0) return null;
  const site = join(dir, "site");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "sitecustomize.py"), "import coverage\ncoverage.process_startup()\n");
  const rc = join(dir, "coveragerc");
  writeFileSync(rc, `[run]\nparallel = True\ndata_file = ${join(dir, ".coverage")}\nsource = ${join(ROOT, "src-tauri/src")}\nsigterm = True\n`);
  return { rc, env: { PYTHONPATH: [site, process.env.PYTHONPATH].filter(Boolean).join(":"), COVERAGE_PROCESS_START: rc, PYTHONDONTWRITEBYTECODE: "1" } };
}

/** coverage.py's JSON report of what the logic tests' python3 ran. */
function pythonReport({ rc }, dir) {
  const run = (...args) => {
    const done = spawnSync("python3", ["-m", "coverage", ...args, `--rcfile=${rc}`], { cwd: dir, stdio: "inherit" });
    if (done.status !== 0) throw new Error(`python3 -m coverage ${args[0]} failed`);
  };
  run("combine", "--quiet");
  run("json", "--quiet", "-o", join(dir, "coverage.json"));
  return JSON.parse(readFileSync(join(dir, "coverage.json"), "utf8"));
}

function print(part, { rows, tested, total, percent }) {
  console.log(`\n${part}:`);
  for (const r of rows) console.log(`${r.percent.toFixed(1).padStart(6)}%  ${String(r.tested).padStart(5)}/${String(r.total).padEnd(5)} ${relative(ROOT, r.file)}`);
  console.log(`${part} lines tested: ${percent.toFixed(2)}% (${tested} of ${total}); the floor is ${FLOORS[part]}%.`);
  return percent >= FLOORS[part];
}

async function main() {
  const logic = join(OUT, "logic");
  const python = join(OUT, "python");
  rmSync(logic, { recursive: true, force: true });
  rmSync(python, { recursive: true, force: true });
  const measuring = pythonMeasuring(python);
  if (!measuring && process.env.CI) throw new Error("coverage.py is missing: CI measures the helper's Python with it");
  const tests = readdirSync(join(ROOT, "test")).filter((f) => f.endsWith(".test.js")).map((f) => join("test", f));
  const ran = spawnSync(process.execPath, ["--test", ...tests], { cwd: ROOT, stdio: "inherit", env: { ...process.env, NODE_V8_COVERAGE: logic, ...measuring?.env } });
  if (ran.status !== 0) throw new Error("the logic tests failed");

  const files = addCoverage(new Map(), JSON.parse(readFileSync(join(OUT, "ui/coverage-final.json"), "utf8")));
  for (const map of await logicCoverage(logic)) addCoverage(files, map);
  let ok = print("window", summary(windowFiles(files)));
  if (measuring) ok = print("helper", summary(pythonFiles(pythonReport(measuring, python)))) && ok;
  else console.log("\nhelper: not measured here (no coverage.py: pip install coverage)");
  if (!ok) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
