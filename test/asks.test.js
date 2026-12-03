import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePrompt } from "../src/lib/prompt.js";
import { askOnScreen, describeAsk, promptNotes } from "../src/lib/asks.js";

// A prompt Claude Code shows even with permissions skipped, as the terminal had it.
const SCREEN = readFileSync(new URL("./fixtures/permission-unsure.txt", import.meta.url), "utf8");
const COMMAND = 'cd /tmp/w/out && for spec in a:1,2 b:3; do f=${spec%%:*}; for l in ${${spec#*:}//,/ }; do echo "$f $l"; done; done';
const bash = (command, description = "Loop over specs and print each file/line pair") => ({ tool: "Bash", input: { command, description } });

test("finds the request the prompt is about, the newest that matches", () => {
  const q = parsePrompt(SCREEN);
  assert.deepEqual(q.options, ["Yes", "No"]);
  const other = bash("ls -la");
  const it = bash(COMMAND);
  assert.equal(askOnScreen([it, other], q), it);
  assert.equal(askOnScreen([other], q), null);
  assert.equal(askOnScreen([], q), null);
  assert.equal(askOnScreen(null, q), null);
  assert.equal(askOnScreen([it], null), null);
});

test("the command is shown exactly, with what else the prompt says", () => {
  const q = parsePrompt(SCREEN);
  const req = bash(COMMAND);
  assert.deepEqual(describeAsk(req), { title: "Run a command", code: COMMAND, note: "Loop over specs and print each file/line pair" });
  assert.deepEqual(promptNotes(q, req), [
    "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal. Read the command, and don't go ahead if you can't tell what it does.",
    "⚠ Claude Code will automatically block this request in 2:00, to avoid holding up an unattended session",
    "Do you want to proceed?",
  ]);
});

test("matches a command the terminal wrapped mid-word, inside a frame", () => {
  const long = `mkdir -p /tmp/arv && cd /work/src && for f in service2013/activity/InternalOperations servicev2/activity/common/AbstractOperations; do git show origin/mainline:src/$f.java > /tmp/arv/$(basename $f).java; done`;
  const wrapped = long.match(/.{1,37}/g).map((l) => ` │ ${l}`);
  const screen = ["─".repeat(40), " Bash command", ...wrapped, " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " Esc to cancel"].join("\n");
  const q = parsePrompt(screen);
  const req = bash(long, "");
  assert.equal(askOnScreen([req], q), req);
  assert.deepEqual(promptNotes(q, req), ["Do you want to proceed?"]);
});

test("a file request matches on the file's name, as the prompt may show it relative", () => {
  const screen = ["─".repeat(40), " Create file", " notes/todo.md", " Do you want to create todo.md?", " ❯ 1. Yes", "   2. No", " Esc to cancel"].join("\n");
  const q = parsePrompt(screen);
  const req = { tool: "Write", input: { file_path: "/srv/shop/notes/todo.md", content: "x" } };
  assert.equal(askOnScreen([req], q), req);
  assert.deepEqual(describeAsk(req), { title: "Write a file", code: "/srv/shop/notes/todo.md", note: "" });
});

test("other tools are described by their input and never matched by it", () => {
  const req = { tool: "mcp__github__get_issue", input: { number: 7 } };
  assert.equal(describeAsk(req).title, "mcp__github__get_issue");
  assert.match(describeAsk(req).code, /"number": 7/);
  assert.equal(askOnScreen([req], parsePrompt(SCREEN)), null);
  assert.deepEqual(describeAsk(null), { title: "", code: "{}", note: "" });
});

test("a Codex approval matches the command waiting in its log, which the terminal wrapped and lost a space of", () => {
  const q = parsePrompt(readFileSync(new URL("./fixtures/codex-approval.txt", import.meta.url), "utf8"));
  const cmd = 'mkdir -p /tmp/sheepy-codex-test/out && cd /tmp/sheepy-codex-test/out && for spec in InternalOperations:1192,1287 AbstractOperations:1252; do f=${spec%%:*}; for l in $(echo "${spec#*:}" | tr , " "); do echo "$f line $l" >> "$f.txt"; done; done && ls';
  const req = { tool: "Bash", input: { command: cmd } };
  assert.equal(askOnScreen([req], q), req);
  assert.deepEqual(promptNotes(q, req), [
    "Would you like to run the following command?",
    "Environment: local",
    "Reason: Allow this exact command to create and append files under /tmp/sheepy-codex-test/out, then list the directory?",
  ]);
});
