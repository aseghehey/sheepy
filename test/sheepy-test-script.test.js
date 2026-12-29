// scripts/sheepy-test.sh: it reaches a machine only when it's told which,
// SHEEPY_TEST_MACHINE (none when set empty), and there's no default to fall
// back on. Run in a temporary home, so nothing of Sheepy Test's is touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = new URL("../scripts/sheepy-test.sh", import.meta.url).pathname;

/** sheepy-test.sh run with `args` and `env` besides PATH and a home of its own. */
function run(t, args, env = {}) {
  const home = mkdtempSync(join(tmpdir(), "sheepy-test-script-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ran = spawnSync("sh", [SCRIPT, ...args], { env: { PATH: "/usr/bin:/bin", HOME: home, ...env }, encoding: "utf8" });
  return { ...ran, home };
}

// `check` only: were the check gone, it reads a file in the temporary home
// and fails, where `setup`, `status` or `teardown` would reach a machine or
// quit a running Sheepy Test.
test("without SHEEPY_TEST_MACHINE it stops at once and says how to set it, having done nothing", (t) => {
  const { status, stdout, stderr, home } = run(t, ["check"]);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /^sheepy-test: SHEEPY_TEST_MACHINE isn't set: .*SHEEPY_TEST_MACHINE=devhost.*SHEEPY_TEST_MACHINE=\)\n$/);
  assert.equal(existsSync(join(home, ".sheepy-test")), false);
});

test("set, even to nothing (this computer alone), it goes on; with no command it shows its help either way", (t) => {
  const none = run(t, ["no-such-command"], { SHEEPY_TEST_MACHINE: "" });
  assert.equal(none.status, 2);
  assert.match(none.stdout, /SHEEPY_TEST_MACHINE/);
  assert.equal(none.stderr, "");
  const help = run(t, []);
  assert.equal(help.status, 2);
  assert.match(help.stdout, /sh scripts\/sheepy-test.sh setup/);
});
