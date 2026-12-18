import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { VITEST_COVERAGE_FILES } from "./scripts/window-files.mjs";

// The window's tests (ui-test/): its screens drawn in jsdom, with Tauri
// answered by ui-test/tauri.ts. The plain-logic tests in test/ run with
// node --test.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["ui-test/**/*.test.tsx"],
    setupFiles: ["ui-test/setup.ts"],
    // Room for several of setup.ts's 5 s waits in one test.
    testTimeout: 20000,
    // For `npm run coverage`: the lines of the window's code (every JS or TS
    // file outside the folders scripts/window-files.mjs names) these tests
    // run, which scripts/coverage.mjs adds to the logic tests' and holds to a floor.
    coverage: { provider: "v8", ...VITEST_COVERAGE_FILES, reporter: ["json"], reportsDirectory: "coverage/ui" },
  },
});
