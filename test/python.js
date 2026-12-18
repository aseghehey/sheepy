// How the tests run the helper's Python: as Sheepy runs it, isolated, with
// its source given to -c (`python3 -I -c <source> ...`: src-tauri/src/agentd.rs
// and logs.rs), so a script that needs its own file (`__file__`, its folder
// on the import path, sys.argv[0]) fails here as it would there.
//
// Measuring coverage needs coverage.py loaded at start-up (PYTHONPATH and
// COVERAGE_PROCESS_START, which -I ignores) and the code to keep its file's
// name. Then the source is run the same way by a launcher: as `__main__`,
// without `__file__`, with sys.argv[0] "-c" and nothing on the import path
// from the folder it runs in.
import { readFileSync } from "node:fs";

const LAUNCH = `import sys
path = sys.argv.pop(1)
sys.argv[0] = "-c"
sys.path[:] = [p for p in sys.path if p not in ("", ".")]
code = compile(open(path).read(), path, "exec")
exec(code, {"__name__": "__main__", "__builtins__": __builtins__})`;

/** python3's arguments to run `file` with `args`, as Sheepy runs it. */
export function pythonArgs(file, args) {
  if (process.env.COVERAGE_PROCESS_START) return ["-c", LAUNCH, file, ...args];
  return ["-I", "-c", readFileSync(file, "utf8"), ...args];
}
