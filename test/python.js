// How the tests run the helper's Python: as Sheepy runs it, isolated, with
// its source given to -c (`python3 -I -c <source> ...`: src-tauri/src/logs.rs;
// the helper itself after src-tauri/src/helper_boot.py, `python3 -I -c <boot>
// <parts> <source> ...`: agentd.rs), so a script that needs its own file
// (`__file__`, its folder on the import path, sys.argv[0]) fails here as it
// would there.
//
// Each script is one program joined from several files (a shared one, and one
// for each agent), in the order Rust's `concat!` joins them, which is read
// from there. HELPER and AGENTS are files that run those parts one by one,
// each compiled under its own file's name, for the tests that load a script
// or run it as a file: a traceback and coverage.py then name the part.
//
// Measuring coverage needs coverage.py loaded at start-up (PYTHONPATH and
// COVERAGE_PROCESS_START, which -I ignores) and the code to keep its file's
// name. Then the parts are run the same way by a launcher: as `__main__`,
// without `__file__`, with sys.argv[0] "-c" and nothing on the import path
// from the folder it runs in, their source at hand as helper_boot.py leaves it.
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { scratch } from "./scratch.js";

const SRC = new URL("../src-tauri/src/", import.meta.url);

/** The files Rust joins into constant `name` of `rustFile`: their paths, in order. */
function partsOf(rustFile, name) {
  const joined = new RegExp(`const ${name}: &str = concat!\\(([^;]*)\\);`).exec(readFileSync(new URL(rustFile, SRC), "utf8"));
  if (!joined) throw new Error(`no ${name} joined with concat! in ${rustFile}`);
  return [...joined[1].matchAll(/include_str!\("([^"]+)"\)/g)].map(([, file]) => new URL(file, SRC).pathname);
}

/** A script Rust joins from `parts`: `file` runs them one by one, `source` is them joined. */
function script(parts) {
  const source = parts.map((part) => readFileSync(part, "utf8")).join("");
  const file = join(scratch("sheepy-python-"), basename(parts[0]));
  writeFileSync(file, `for part in ${JSON.stringify(parts)}:\n    exec(compile(open(part).read(), part, "exec"), globals())\n`);
  return { file, source, parts };
}

const SCRIPTS = [script(partsOf("agentd.rs", "HELPER")), script(partsOf("logs.rs", "AGENTS_PY"))];
/** The helper and the discovery script, as files to run or load. */
export const [HELPER, AGENTS] = SCRIPTS.map(({ file }) => file);
/** The helper's whole source, as Sheepy sends it. */
export const HELPER_SOURCE = SCRIPTS[0].source;
/** The helper's files, in order. */
export const HELPER_PARTS = SCRIPTS[0].parts;

const LAUNCH = `import json, sys
parts = json.loads(sys.argv.pop(1))
sys.argv[0] = "-c"
sys.path[:] = [p for p in sys.path if p not in ("", ".")]
names = {"__name__": "__main__", "__builtins__": __builtins__, "SOURCE": "".join(open(part).read() for part in parts)}
for part in parts:
    exec(compile(open(part).read(), part, "exec"), names)`;

const BOOT = new URL("helper_boot.py", SRC);

const scriptOf = (file) => SCRIPTS.find((s) => s.file === file);
const measured = (file, args) => ["-c", LAUNCH, JSON.stringify(scriptOf(file).parts), ...args];

/** python3's arguments to run `file` (AGENTS) with `args`, as Sheepy runs it. */
export function pythonArgs(file, args) {
  if (process.env.COVERAGE_PROCESS_START) return measured(file, args);
  return ["-I", "-c", scriptOf(file).source, ...args];
}

/** python3's arguments to run the helper (`file`) with `args`, as Sheepy starts it. */
export function helperArgs(file, args) {
  if (process.env.COVERAGE_PROCESS_START) return measured(file, args);
  // The source in parts (agentd.rs `source_parts`: how many, then each).
  const { source } = scriptOf(file);
  const pieces = [];
  for (let i = 0; i < source.length; i += PIECE) pieces.push(source.slice(i, i + PIECE));
  return ["-I", "-c", readFileSync(BOOT, "utf8"), String(pieces.length), ...pieces, ...args];
}
/** Well under Linux's most for one argument (128 KiB), whatever its characters take. */
const PIECE = 40000;
