import { test } from "node:test";
import assert from "node:assert/strict";
import { toolLabel, toolNames } from "../src/lib/tools.js";

test("an MCP tool reads as its own name; other tools as they are", () => {
  assert.equal(toolLabel("mcp__github__create_issue"), "create_issue");
  assert.equal(toolLabel("mcp__enterprise-asana-mcp__asana___UpdateTask"), "UpdateTask");
  assert.equal(toolLabel("mcp__builder-mcp__CodeReviewReadActions"), "CodeReviewReadActions");
  assert.equal(toolLabel("mcp__solo"), "solo");
  assert.equal(toolLabel("Bash"), "Bash");
  assert.equal(toolLabel(undefined), "");
});

test("a group's tools: each once, in order", () => {
  assert.equal(toolNames([{ name: "Bash" }, { name: "mcp__a__x" }, { name: "Bash" }, { name: "mcp__b__x" }]), "Bash, x");
  assert.equal(toolNames([]), "");
});
