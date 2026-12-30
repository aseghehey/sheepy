import { test } from "node:test";
import assert from "node:assert/strict";
import { placeholder, waitingNote, isNarrow, NARROW_CHAT_PX } from "../src/lib/placeholder.js";
import { AGENT_IDS, agentNamed } from "../src/lib/agents.js";

test("the message box's words are short: whom it's to, a quiet … while the agent works, or the question to answer", () => {
  assert.equal(placeholder({ agentName: "Claude" }), "Message Claude");
  assert.equal(placeholder({ agentName: "Codex" }), "Message Codex");
  assert.equal(placeholder({ agentName: "Claude", working: true }), "…");
  assert.equal(placeholder({ blocked: true }), "Answer above, or type your own");
  assert.equal(placeholder({ blocked: true, working: true }), "Answer above, or type your own", "a question comes first");
  assert.equal(placeholder(), "Message Claude");
  // Every agent, every state: never longer than the shortest box holds (30 characters).
  for (const agentName of AGENT_IDS.flatMap((id) => [agentNamed(id).short, agentNamed(id).label])) {
    for (const state of [{}, { working: true }, { blocked: true }]) {
      const p = placeholder({ agentName, ...state });
      assert.ok(p.length <= 30, `${agentName} ${JSON.stringify(state)}: ${p}`);
    }
    assert.equal(waitingNote(agentName), `${agentName} is working: a message waits until it's ready.`);
  }
});

test("narrow: below the width, not when it isn't known (0: not laid out yet)", () => {
  assert.equal(isNarrow(NARROW_CHAT_PX - 1), true);
  assert.equal(isNarrow(NARROW_CHAT_PX), false);
  assert.equal(isNarrow(1200), false);
  assert.equal(isNarrow(0), false);
  assert.equal(isNarrow(NaN), false);
  assert.equal(isNarrow(undefined), false);
});
