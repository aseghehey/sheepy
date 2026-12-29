import { test } from "node:test";
import assert from "node:assert/strict";
import { slashMatches, isSlash, slashOf } from "../src/lib/slash.js";

test("suggests the agent's commands while a name is typed after /", () => {
  assert.deepEqual(slashMatches("claude", "/").map((c) => c.name), slashOf("claude").map((c) => c.name));
  assert.deepEqual(slashMatches("claude", "/mo").map((c) => c.name), ["model", "memory"]);
  assert.deepEqual(slashMatches("claude", "/st").map((c) => c.name), ["status", "cost", "output-style"]);
  assert.deepEqual(slashMatches("codex", "/per").map((c) => c.name), ["permissions"]);
  assert.ok(!slashMatches("codex", "/").some((c) => c.name === "effort"), "Codex has no /effort");
});

test("suggests nothing once there's a space, or for a message", () => {
  assert.deepEqual(slashMatches("claude", "/model "), []);
  assert.deepEqual(slashMatches("claude", "fix /model"), []);
  assert.deepEqual(slashMatches("claude", ""), []);
  assert.deepEqual(slashMatches("claude", "/zzz"), []);
});

test("tells a slash command from a message", () => {
  assert.equal(isSlash("/effort"), true);
  assert.equal(isSlash("  /model sonnet"), true);
  assert.equal(isSlash("/my-skill:run do it"), true);
  assert.equal(isSlash("/tmp/x is the folder"), false);
  assert.equal(isSlash("see /model"), false);
  assert.equal(isSlash("/"), false);
});

import { unfinishedSlash } from "../src/lib/slash.js";
test("half a command isn't sent: the agent would complete it to one of its own", () => {
  assert.match(unfinishedSlash("claude", "/"), /Type a command's name/);
  assert.match(unfinishedSlash("claude", "/con"), /“\/con” isn't a whole command/);
  assert.match(unfinishedSlash("claude", "/effor high"), /“\/effor”/);
  assert.match(unfinishedSlash("codex", "/perm"), /“\/perm”/);
  assert.equal(unfinishedSlash("claude", "/config"), null);
  assert.equal(unfinishedSlash("claude", "/effort high"), null);
  assert.equal(unfinishedSlash("claude", "/my-skill do it"), null, "a name it doesn't list goes as typed");
  assert.equal(unfinishedSlash("claude", "/tmp/x is the folder"), null, "a path isn't a command");
  assert.equal(unfinishedSlash("claude", "fix it"), null);
});

import { withMcp, inChatOf } from "../src/lib/slash.js";
test("in the chat, /mcp is Sheepy's: added to the agent's own commands, once", () => {
  const own = [{ name: "compact", help: "x" }, { name: "mcp", help: "theirs" }];
  const got = withMcp(own);
  assert.deepEqual(got.map((c) => c.name), ["compact", "mcp"]);
  assert.equal(got.find((c) => c.name === "mcp").help, "Show its MCP servers and reconnect them");
  assert.deepEqual(withMcp([{ name: "compact", help: "x" }]).map((c) => c.name), ["compact", "mcp"]);
  assert.equal(withMcp(null), null);
  assert.equal(withMcp(own, "kiro").at(-1).help, "Show its MCP servers", "it can't reconnect them");
  assert.ok(inChatOf("codex").some((c) => c.name === "mcp"));
});

test("the command with the very name typed comes first, before longer ones starting the same", () => {
  const list = [{ name: "mcp__github__review", help: "" }, { name: "mcp-tools", help: "" }, { name: "mcp", help: "" }];
  assert.deepEqual(slashMatches("claude", "/mcp", list).map((c) => c.name), ["mcp", "mcp__github__review", "mcp-tools"]);
  assert.deepEqual(slashMatches("claude", "/mc", list).map((c) => c.name), ["mcp__github__review", "mcp-tools", "mcp"]);
});
