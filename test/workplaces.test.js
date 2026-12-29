import { test } from "node:test";
import assert from "node:assert/strict";
import { placesOf, addPlaces, searchOrder, MOST_PLACES } from "../src/lib/workplaces.js";
import { logReader } from "../src/lib/logs.js";

test("the folders a command moves to, in order", () => {
  assert.deepEqual(placesOf({ command: "cd /srv/review/src/Shop && sed -n 60,175p crates/api/src/lib.rs" }), ["/srv/review/src/Shop"]);
  assert.deepEqual(placesOf({ command: "cd /srv/a; cd b && pushd ../c >/dev/null; ls" }), ["/srv/a", "/srv/a/b", "/srv/a/c"]);
  assert.deepEqual(placesOf({ command: 'cd "/srv/my shop" && ls' }), ["/srv/my shop"]);
  assert.deepEqual(placesOf({ command: "cd '/srv/x' && (cd /srv/y && make)" }), ["/srv/x", "/srv/y"]);
  assert.deepEqual(placesOf({ command: "cd ~/code/shop/ && ls" }), ["~/code/shop"]);
  // git -C looks in a folder without moving the shell.
  assert.deepEqual(placesOf({ command: "git -C /srv/shop log -1 && cd sub" }), ["/srv/shop"]);
});

test("moves it can't place are left out", () => {
  // Relative with nothing before it; variables, patterns, the previous
  // folder, the whole disk and the home folder.
  for (const command of ["cd src && ls", "cd $REPO && ls", "cd /srv/*/x", "cd `pwd`/x", "cd - && ls", "cd / && ls", "cd ~ && ls", "cd", "echo abcd /srv/x", "./mycd /srv/x"]) {
    assert.deepEqual(placesOf({ command }), [], command);
  }
});

test("the folders of files read or changed by their full path", () => {
  assert.deepEqual(placesOf({ file_path: "/srv/review/src/Shop/crates/api/src/lib.rs" }), ["/srv/review/src/Shop/crates/api/src"]);
  assert.deepEqual(placesOf({ notebook_path: "~/n/a.ipynb" }), ["~/n"]);
  assert.deepEqual(placesOf({ pattern: "fn main", path: "/srv/shop/crates" }), ["/srv/shop/crates"]);
  assert.deepEqual(placesOf({ file_path: "src/lib.rs" }), []);
  assert.deepEqual(placesOf({ file_path: "/top.md" }), []);
  assert.deepEqual(placesOf(null), []);
  assert.deepEqual(placesOf(7), []);
});

test("Codex's commands, their folders and its patches", () => {
  // Arguments as JSON text, a command as a list, from its working folder.
  assert.deepEqual(placesOf(JSON.stringify({ command: ["bash", "-lc", "cd sub && ls"], workdir: "/srv/shop" })), ["/srv/shop", "/srv/shop/sub"]);
  assert.deepEqual(placesOf({ cmd: "cargo test", workdir: "/srv/shop/" }), ["/srv/shop"]);
  const patch = "*** Begin Patch\n*** Update File: /srv/shop/src/a.rs\n@@\n-x\n+y\n*** Add File: /srv/other/b.md\n+hi\n*** Update File: rel/c.rs\n*** End Patch";
  assert.deepEqual(placesOf(patch), ["/srv/shop/src", "/srv/other"]);
  assert.deepEqual(placesOf({ input: patch }), ["/srv/shop/src", "/srv/other"]);
  assert.deepEqual(placesOf("not json, not a patch"), []);
});

test("a conversation remembers each folder once, the latest last, only so many", () => {
  assert.deepEqual(addPlaces(["/a", "/b"], ["/a"]), ["/b", "/a"]);
  assert.deepEqual(addPlaces(["/a"], ["/b", "/b"]), ["/a", "/b"]);
  const same = ["/a"];
  assert.equal(addPlaces(same, []), same);
  const many = Array.from({ length: MOST_PLACES + 5 }, (_, i) => `/d${i}`);
  const kept = addPlaces([], many);
  assert.equal(kept.length, MOST_PLACES);
  assert.equal(kept.at(-1), `/d${MOST_PLACES + 4}`);
  assert.equal(kept[0], "/d5");
});

test("where to look: the latest folders first, the session's own last", () => {
  assert.deepEqual(searchOrder(["/old", "/srv/dms", "/new"], "/srv/dms/"), ["/new", "/old", "/srv/dms"]);
  assert.deepEqual(searchOrder([], "/srv/dms"), ["/srv/dms"]);
  assert.deepEqual(searchOrder(["/a"], ""), ["/a"]);
  assert.deepEqual(searchOrder(["/a"], "/"), ["/a"]);
  assert.deepEqual(searchOrder(null, null), []);
});

test("a Claude Code transcript collects the folders its agent worked in", () => {
  const t = logReader("claude");
  const use = (id, name, input) => t.feed(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } }));
  use("1", "Bash", { command: "cd /srv/review/src/Shop && git log -1" });
  use("2", "Read", { file_path: "/srv/notes/plan.md" });
  use("3", "Bash", { command: "cd /srv/review/src/Shop/crates && ls" });
  use("4", "Bash", { command: "cd /srv/review/src/Shop && grep -rn x ." });
  assert.deepEqual(t.places, ["/srv/notes", "/srv/review/src/Shop/crates", "/srv/review/src/Shop"]);
});

test("so does a Codex one", () => {
  const t = logReader("codex");
  t.feed(JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "cd /srv/review && ls", workdir: "/srv/shop" }) } }));
  t.feed(JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: "*** Begin Patch\n*** Update File: /srv/lib/x.rs\n*** End Patch" } }));
  assert.deepEqual(t.places, ["/srv/shop", "/srv/review", "/srv/lib"]);
});
