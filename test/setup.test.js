import { test } from "node:test";
import assert from "node:assert/strict";
import { setupNeeds } from "../src/lib/setup.js";

const mac = (over = {}) => ({ herdr_core: { installed: true, version: "hc 0.1.21" }, encontra: { installed: true, path: "/h/.local/bin/encontra" }, agents: { claude: "/h/bin/claude", codex: null, kiro: null }, arch: "aarch64", ...over });

test("a Mac with everything is ready and doesn't show setup", () => {
  assert.deepEqual(setupNeeds(mac()), { install: [], ready: true, unsupported: false, show: false });
});

test("a fresh Mac: herdr-core first, then encontra; setup shows by itself", () => {
  const n = setupNeeds(mac({ herdr_core: { installed: false, version: null }, encontra: { installed: false, path: null } }));
  assert.deepEqual(n.install, ["herdr-core", "encontra"]);
  assert.equal(n.ready, false);
  assert.equal(n.show, true);
});

test("encontra alone missing is installed, but doesn't hold Sheepy up", () => {
  const n = setupNeeds(mac({ encontra: { installed: false, path: null } }));
  assert.deepEqual(n.install, ["encontra"]);
  assert.equal(n.ready, true);
  assert.equal(n.show, false);
});

test("no agent at all: setup shows and Sheepy isn't ready; any one of them is enough", () => {
  assert.equal(setupNeeds(mac({ agents: { claude: null } })).show, true);
  assert.equal(setupNeeds(mac({ agents: { claude: null } })).ready, false);
  assert.equal(setupNeeds(mac({ agents: { claude: null, codex: "/h/bin/codex" } })).ready, true);
  assert.equal(setupNeeds(mac({ agents: { kiro: "/h/bin/kiro-cli" } })).ready, true);
});

test("an Intel Mac is told the helpers are for Apple silicon; nothing known yet is nothing to do", () => {
  assert.equal(setupNeeds(mac({ arch: "x86_64" })).unsupported, true);
  assert.deepEqual(setupNeeds(null), { install: [], ready: false, unsupported: false, show: false });
});
