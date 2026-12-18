// Which files are the window's code, for both suites' coverage (vitest.config.ts
// and scripts/coverage.mjs): every JS or TS file in the repository except
// those in the folders below and the top-level config files. So code in a
// new folder counts without anyone listing it.

const EXTENSIONS = ["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"];
/** Folders that hold no source: dependencies, git's own, and build and test output. */
const NOT_SOURCE_FOLDERS = ["node_modules", ".git", "dist", "dist-ssr", "coverage", "src-tauri/target", "src-tauri/gen"];
/**
 * Other folders that aren't the window: its tests, the tools, the Rust side,
 * the GitHub workflows' scripts, and public/, whose files the build copies
 * as they are (a script there fails in scripts/coverage.mjs).
 */
const NOT_WINDOW_FOLDERS = ["test", "ui-test", "scripts", "src-tauri", ".github", "public"];
/** The tools' config files at the top of the repository (vite.config.ts, eslint.config.js...) end in .config. and one of these. */
const CONFIG_EXTENSIONS = ["js", "ts", "mjs", "cjs"];

/** Whether `path` (relative to the repository, with /) is `folder` or inside it. */
export const isIn = (path, folder) => path === folder || path.startsWith(`${folder}/`);

/** Whether the folder at `path` (relative to the repository, with /) holds no source: build output, dependencies. */
function isNotSourceFolder(path) {
  return NOT_SOURCE_FOLDERS.some((folder) => isIn(path, folder)) || path.split("/").includes("node_modules");
}

/** Whether the folder at `path` (relative to the repository, with /) can't hold the window's code. */
export function isNotWindowFolder(path) {
  return isNotSourceFolder(path) || NOT_WINDOW_FOLDERS.some((folder) => isIn(path, folder));
}

/** Whether `path` names a JS or TS file, counted or not. */
export const isScript = (path) => EXTENSIONS.some((extension) => path.endsWith(`.${extension}`));

/** Whether `path` (relative to the repository) is a tool's config file at the top of the repository. */
const isConfigFile = (path) => !path.includes("/") && CONFIG_EXTENSIONS.some((extension) => path.endsWith(`.config.${extension}`));

/** Whether the file at `path` (relative to the repository, with /) is the window's code. */
export function isWindowFile(path) {
  const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return isScript(path) && !isNotWindowFolder(folder) && !isConfigFile(path);
}

/** vitest's coverage.include and coverage.exclude: the same files as isWindowFile. */
export const VITEST_COVERAGE_FILES = {
  include: [`**/*.{${EXTENSIONS.join(",")}}`],
  exclude: [...NOT_SOURCE_FOLDERS, ...NOT_WINDOW_FOLDERS].map((folder) => `${folder}/**`).concat("**/node_modules/**", `*.config.{${CONFIG_EXTENSIONS.join(",")}}`),
};
