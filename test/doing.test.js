// What a busy agent is doing, as the chat says it (src/lib/doing.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NO_DOING, readDoing, stepText, fullText, clock, currentStep, quietness, contextLevel, tokens, runningTasks, taskState, taskText, waitingWhy,
  CLAUDE_HEARTBEAT_MS, QUIET_IN_STEP_MS, QUIET_MS, STREAM_IDLE_MS, CODEX_COMPACTS_AT,
} from "../src/lib/doing.js";

const step = (tool, what, since = 0, more = {}) => ({ id: `${tool}-${since}`, tool, what, since, now: null, ...more });
const doing = (steps = [], heard = 0, tasks = []) => ({ ...NO_DOING, steps, tasks, heard });

test("a doing event as the chat keeps it; anything else leaves what it had", () => {
  const prev = doing([step("Bash", "x")], 3);
  assert.equal(readDoing(prev, null), prev);
  assert.equal(readDoing(prev, { t: "status" }), prev);
  assert.deepEqual(readDoing(prev, { t: "doing", steps: [null, "x", step("Read", "/a/b.js")], tasks: "no", context: 5, heard: 8, at: 9 }),
    { steps: [step("Read", "/a/b.js")], tasks: [], context: null, heard: 8, at: 9 }, "only what's well formed");
  assert.equal(readDoing(prev, { t: "doing" }).heard, 3, "no word of when it last heard: as it was");
  assert.equal(readDoing(undefined, { t: "doing" }).heard, null);
});

test("a step, in words: what the person would call it", () => {
  assert.equal(stepText(step("Bash", "Run the tests")), "Run the tests", "Bash's own description");
  assert.equal(stepText(step("Bash", "  ")), "Running a command", "a blank one isn't one");
  assert.equal(stepText(step("Agent", "Check the types")), "Sub-agent: Check the types");
  assert.equal(stepText(step("Task", null)), "A sub-agent");
  assert.equal(stepText(step("Read", "/srv/shop/src/parse.js")), "Reading parse.js");
  assert.equal(stepText(step("Read", null)), "Reading");
  assert.equal(stepText(step("Edit", "/srv/a.js, /srv/b/c.ts")), "Editing a.js, c.ts", "Codex's change to several files");
  assert.equal(stepText(step("Write", "/srv/new.md")), "Writing new.md");
  assert.equal(stepText(step("Grep", "TODO")), "Searching for TODO");
  assert.equal(stepText(step("Glob", "**/*.ts")), "Finding **/*.ts");
  assert.equal(stepText(step("WebFetch", "https://example.com/a/b")), "Fetching example.com");
  assert.equal(stepText(step("WebFetch", "not a url")), "Fetching not a url");
  assert.equal(stepText(step("WebSearch", "tauri updater")), "Searching the web for tauri updater");
  assert.equal(stepText(step("Compact", null)), "Compacting the conversation");
  assert.equal(stepText(step("Sleep", null)), "Waiting");
  assert.equal(stepText(step("TodoWrite", null)), "Updating its to-do list");
  assert.equal(stepText(step("Skill", "pdf")), "Using pdf");
  assert.equal(stepText(step("mcp__github__search_issues", "x")), "search_issues (github)", "an MCP tool: the tool, from its server");
  assert.equal(stepText(step("LSP", "hover")), "LSP: hover", "a tool it doesn't know: its name");
  assert.equal(stepText(step("LSP", null)), "LSP");
  assert.equal(stepText(null), "Working");
  assert.equal(fullText(step("Agent", "Check the types", 0, { now: "Running tsc" })), "Sub-agent: Check the types (Running tsc)");
  assert.equal(fullText(step("Read", "/a.js")), "Reading a.js");
});

test("how long, as a clock", () => {
  assert.equal(clock(0), "0s");
  assert.equal(clock(-5000), "0s", "a clock that's ahead: not before it started");
  assert.equal(clock(NaN), "0s");
  assert.equal(clock(59_999), "59s");
  assert.equal(clock(60_000), "1:00");
  assert.equal(clock(125_000), "2:05");
  assert.equal(clock(3_723_000), "1:02:03");
});

test("the step shown is the latest of those that run", () => {
  assert.equal(currentStep(null), null);
  assert.equal(currentStep(doing()), null);
  assert.equal(currentStep(doing([step("Bash", "a", 1), step("Read", "b", 2)])).what, "b");
});

test("quiet, and whether it's longer than a working agent would be (each limit at its edge)", () => {
  assert.equal(QUIET_IN_STEP_MS, 3 * CLAUDE_HEARTBEAT_MS);
  assert.equal(QUIET_MS, 2 * STREAM_IDLE_MS);
  assert.equal(quietness(null, 10), null);
  assert.equal(quietness({ ...NO_DOING }, 10), null, "nothing heard yet: nothing to say");
  const bash = doing([step("Bash", "make test")], 1000);
  assert.deepEqual(quietness(bash, 1000 + QUIET_IN_STEP_MS), { for: QUIET_IN_STEP_MS, stuck: false }, "Claude Code beats every 30 s while Bash runs: three missed is the limit");
  assert.equal(quietness(bash, 1001 + QUIET_IN_STEP_MS).stuck, true);
  assert.equal(quietness(bash, 1001 + QUIET_IN_STEP_MS, "codex").stuck, false, "Codex doesn't beat: its stream's watchdog");
  assert.equal(quietness(bash, 1001 + QUIET_MS, "codex").stuck, true);
  const reading = doing([step("Bash", "a"), step("Read", "b")], 0);
  assert.equal(quietness(reading, QUIET_IN_STEP_MS + 1).stuck, false, "a step it doesn't beat for runs beside: only the stream's limit");
  assert.equal(quietness(doing([], 0), QUIET_MS).stuck, false, "thinking or writing");
  assert.equal(quietness(doing([], 0), QUIET_MS + 1).stuck, true);
  assert.equal(quietness(doing([], 500), 100).for, 0, "heard after now (another machine's clock): not quiet");
});

test("how full a context is, and how near where it compacts", () => {
  assert.equal(contextLevel(null), null);
  assert.equal(contextLevel({ used: null }), null);
  // Told only as a share (Kiro's log): no tokens, no point where it compacts.
  assert.deepEqual(contextLevel({ percent: 41.7 }, "kiro"), { used: null, max: null, threshold: null, pct: 42, level: "ok" });
  assert.equal(contextLevel({ percent: 97 }, "kiro").level, "high");
  assert.equal(contextLevel({ percent: 100 }, "kiro").level, "full");
  // As recorded with Claude Code 2.1.358: a 400k window, compacting at 367k, so a 33k buffer.
  const claude = (used) => contextLevel({ used, max: 400000, threshold: 367000 });
  assert.deepEqual(claude(19391), { used: 19391, max: 400000, threshold: 367000, pct: 5, level: "ok" });
  assert.equal(claude(333999).level, "ok");
  assert.equal(claude(334000).level, "high", "within one buffer of compacting");
  assert.equal(claude(366999).level, "high");
  assert.equal(claude(367000).level, "full", "where it compacts");
  assert.equal(contextLevel({ used: 500000, max: 400000, threshold: 367000 }).pct, 100, "never past all of it");
  // It doesn't compact on its own: full only once the window is.
  assert.deepEqual(contextLevel({ used: 390000, max: 400000, threshold: null }), { used: 390000, max: 400000, threshold: null, pct: 98, level: "ok" });
  assert.equal(contextLevel({ used: 400000, max: 400000, threshold: null }).level, "full");
  // Codex: its window only; it compacts at 90/95 of it.
  assert.equal(CODEX_COMPACTS_AT, 90 / 95);
  const codex = contextLevel({ used: 100000, max: 258400 }, "codex");
  assert.equal(codex.threshold, 244800);
  assert.equal(codex.pct, 39);
  assert.equal(contextLevel({ used: 244800, max: 258400 }, "codex").level, "full");
  assert.equal(contextLevel({ used: 231200, max: 258400 }, "codex").level, "high");
  assert.equal(contextLevel({ used: 100000, max: 258400 }).threshold, null, "Claude without its own numbers: no guess");
  // A transcript's numbers: its window, no threshold.
  assert.deepEqual(contextLevel({ used: 50000, window: 200000 }), { used: 50000, max: 200000, threshold: null, pct: 25, level: "ok" });
  assert.deepEqual(contextLevel({ used: 60 }), { used: 60, max: null, threshold: null, pct: null, level: "ok" }, "no window known: tokens only");
  assert.equal(contextLevel({ used: 10, max: 0 }).max, null);
  assert.equal(contextLevel({ used: 10, max: 100, threshold: 100 }).level, "ok", "a threshold at the window's end: as if none");
});

test("tokens, short", () => {
  assert.equal(tokens(undefined), "?");
  assert.equal(tokens(999), "999");
  assert.equal(tokens(1000), "1.0k");
  assert.equal(tokens(19391), "19.4k");
  assert.equal(tokens(367000), "367k");
  assert.equal(tokens(1_000_000), "1.0M");
  assert.equal(tokens(12_000_000), "12M");
});

test("background tasks: which still run, each one's state with its time, its name", () => {
  const tasks = [
    { id: "a", kind: "command", what: "Run the tests", state: "running", since: 0 },
    { id: "b", kind: "agent", what: "  ", state: "done", since: 0, ended: 40_000 },
    { id: "c", kind: "command", state: "failed", since: 1000, ended: 4000 },
    { id: "d", kind: "command", state: "stopped" },
  ];
  assert.deepEqual(runningTasks({ tasks }).map((t) => t.id), ["a"]);
  assert.deepEqual(runningTasks(null), []);
  assert.deepEqual(tasks.map((t) => taskState(t, 65_000)), ["running 1:05", "done in 40s", "failed after 3s", "stopped"]);
  assert.equal(taskState({ state: "running" }, 5), "running");
  assert.equal(taskState({ state: "done" }, 5), "done");
  assert.equal(taskState({ state: "failed" }, 5), "failed");
  assert.deepEqual(tasks.map(taskText), ["Run the tests", "A sub-agent", "A command", "A command"]);
});

test("why a message waits, and whether Send now can send it at once", () => {
  const bash = doing([step("Bash", "Run the tests", 0)], 0);
  assert.deepEqual(waitingWhy(bash, 65_000, "claude", "Claude"), {
    text: "Claude is busy running “Run the tests” (1:05); your message goes in when that step ends.", now: true, stuck: false,
    how: "Send now: stop “Run the tests” so Claude reads your message at once",
  });
  // Thinking or writing: Claude Code takes it at its next step, nothing to stop.
  assert.deepEqual(waitingWhy(doing([], 0), 5000, "claude", "Claude"), { text: "Claude is busy; your message goes in at its next step.", now: false, stuck: false });
  assert.deepEqual(waitingWhy(null, 5000, "claude", "Claude"), { text: "Claude is busy; your message goes in at its next step.", now: false, stuck: false });
  // Codex's helper holds them for the turn's end; Send now steers them in.
  assert.deepEqual(waitingWhy(bash, 8000, "codex", "Codex"), {
    text: "Codex is busy running “Run the tests” (8s); your message goes when its turn ends.", now: true, stuck: false,
    how: "Send now: into the turn that runs, taken at its next step",
  });
  assert.equal(waitingWhy(doing(), 0, "codex", "Codex").text, "Codex is busy; your message goes when its turn ends.");
  // Silent for longer than it would be: say so.
  const stuck = waitingWhy(bash, QUIET_IN_STEP_MS + 1, "claude", "Claude");
  assert.deepEqual(stuck, { text: "Claude has said nothing for 1:30: it may be stuck. Your message goes when it's ready, or stop it.", now: false, stuck: true });
  assert.equal(waitingWhy(bash, QUIET_IN_STEP_MS + 1, "codex", "Codex").stuck, false, "Codex's limit is its stream's");
});

// Each agent is told by its features, never its name: a new agent's
// quietness, context and Send now follow from agents.json alone.
import { readFileSync } from "node:fs";
import { AGENT_IDS, can } from "../src/lib/agents.js";

test("what an agent's quietness, context and Send now are follows from its features, not its name", () => {
  for (const id of AGENT_IDS) {
    // A long Bash step, quiet for longer than three heartbeats but less than the stream's watchdog.
    const quiet = quietness(doing([step("Bash", "make", 0)], 0), QUIET_IN_STEP_MS + 1, id);
    assert.equal(quiet.stuck, can(id, "beatsDuringSteps"), `${id}: stuck after three missed heartbeats`);
    const ctx = contextLevel({ used: 10, max: 950 }, id);
    assert.equal(ctx.threshold, can(id, "compactsNearWindow") ? Math.floor(950 * CODEX_COMPACTS_AT) : null, `${id}: where it compacts`);
    const why = waitingWhy(doing([], 0), 1, id, "It");
    assert.equal(why.now, can(id, "steersTurn"), `${id}: Send now with no step running`);
    const during = waitingWhy(doing([step("Bash", "make", 0)], 0), 1, id, "It");
    assert.equal(during.now, can(id, "steersTurn") || can(id, "takesMidTurn"), `${id}: Send now while a step runs`);
    const ends = !can(id, "steersTurn") && !can(id, "takesMidTurn");
    assert.equal(/goes when its turn ends/.test(during.text), ends || can(id, "steersTurn"), `${id}: ${during.text}`);
  }
  for (const file of ["src/lib/doing.js", "src/components/Chat.tsx", "src/lib/badges.ts", "src/lib/badges/activity.ts", "src/lib/badges/context.ts"]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(text, /agent\s*===\s*"(claude|codex|kiro)"/, `${file} asks which agent, not what it can do`);
  }
});
