// The helper itself (src-tauri/src/sheepy_agent.py), run against a stand-in
// for Claude Code: a new session's name goes to Claude Code as --name and is
// the session's title from the start; a resumed one keeps its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;

// Writes its arguments to a file, answers initialize, then waits for input.
const FAKE = `#!/usr/bin/env python3
import json, sys
open(sys.argv[0] + ".args", "w").write(json.dumps(sys.argv[1:]))
for line in sys.stdin:
    m = json.loads(line)
    if m.get("type") == "control_request":
        print(json.dumps({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": {"commands": []}}}), flush=True)
`;

async function run(extra) {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-helper-"));
  const program = join(dir, "claude");
  writeFileSync(program, FAKE);
  chmodSync(program, 0o755);
  const folder = join(dir, "agent");
  const p = spawn("python3", [HELPER, folder, "claude", dir, program, ...extra], { stdio: "ignore" });
  const deadline = Date.now() + 5000;
  while (!existsSync(program + ".args") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  p.kill();
  const state = JSON.parse(readFileSync(join(folder, "state"), "utf8"));
  return { args: JSON.parse(readFileSync(program + ".args", "utf8")), state };
}

test("a new session's name: given to Claude Code, and its title from the start", async () => {
  const { args, state } = await run(["--name", "Brie Otter"]);
  const at = args.indexOf("--name");
  assert.ok(at > 0, "--name passed");
  assert.equal(args[at + 1], "Brie Otter");
  assert.equal(state.title, "Brie Otter");
});

test("a resumed session keeps the name in its log: no --name", async () => {
  const { args } = await run(["--resume", "0412402d-2239-43de-b2a4-2e360538da88", "--name", "Brie Otter"]);
  assert.ok(!args.includes("--name"));
  assert.ok(args.includes("--resume"));
});

test("no name: none given", async () => {
  const { args, state } = await run([]);
  assert.ok(!args.includes("--name"));
  assert.equal(state.title, null);
});
