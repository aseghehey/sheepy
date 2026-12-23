// How the tests run the helper's Python: as Sheepy runs it, isolated, with
// its source given to -c (`python3 -I -c <source> ...`: src-tauri/src/logs.rs;
// the helper itself after src-tauri/src/helper_boot.py, `python3 -I -c <boot>
// <parts> <source> ...`: agentd.rs), so a script that needs its own file
// (`__file__`, its folder on the import path, sys.argv[0]) fails here as it
// would there.
//
// Measuring coverage needs coverage.py loaded at start-up (PYTHONPATH and
// COVERAGE_PROCESS_START, which -I ignores) and the code to keep its file's
// name. Then the source is run the same way by a launcher: as `__main__`,
// without `__file__`, with sys.argv[0] "-c" and nothing on the import path
// from the folder it runs in, its source at hand as helper_boot.py leaves it.
import { readFileSync } from "node:fs";

const LAUNCH = `import sys
path = sys.argv.pop(1)
sys.argv[0] = "-c"
sys.path[:] = [p for p in sys.path if p not in ("", ".")]
source = open(path).read()
code = compile(source, path, "exec")
exec(code, {"__name__": "__main__", "__builtins__": __builtins__, "SOURCE": source})`;

const BOOT = new URL("../src-tauri/src/helper_boot.py", import.meta.url);

/** python3's arguments to run `file` with `args`, as Sheepy runs it. */
export function pythonArgs(file, args) {
  if (process.env.COVERAGE_PROCESS_START) return ["-c", LAUNCH, file, ...args];
  return ["-I", "-c", readFileSync(file, "utf8"), ...args];
}

/** python3's arguments to run the helper (`file`) with `args`, as Sheepy starts it. */
export function helperArgs(file, args) {
  if (process.env.COVERAGE_PROCESS_START) return ["-c", LAUNCH, file, ...args];
  // The source in one part (agentd.rs `source_parts`: how many, then each).
  return ["-I", "-c", readFileSync(BOOT, "utf8"), "1", readFileSync(file, "utf8"), ...args];
}
