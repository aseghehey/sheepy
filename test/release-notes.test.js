import { test } from "node:test";
import assert from "node:assert/strict";
import { releaseSection, bullets, composeNotes, withoutRepeats, herdrCoreLine } from "../scripts/release-notes.mjs";

const BODY = `## What
Lots of detail for reviewers.

## Release notes
- Slash commands work: **/model**, /effort and /status show their menus.
- Type \`/\` for the agent's commands.
  Even nested lines stay.

## Verified
Tests.`;

test("a pull request's release notes section, without the rest of its description", () => {
  assert.equal(releaseSection(BODY), "- Slash commands work: **/model**, /effort and /status show their menus.\n- Type `/` for the agent's commands.\n  Even nested lines stay.");
  assert.equal(releaseSection("## Release Notes:\n\nThemes!\n"), "Themes!");
  assert.equal(releaseSection("### release notes\n<!-- hidden -->\nA fix."), "A fix.");
  assert.equal(releaseSection("## What\nno notes"), null);
  assert.equal(releaseSection("## Release notes\n\n## Next"), null);
  assert.equal(releaseSection(null), null);
});

test("a section as bullets: its own, or its first paragraph", () => {
  assert.deepEqual(bullets(releaseSection(BODY)), [
    "- Slash commands work: **/model**, /effort and /status show their menus.",
    "- Type `/` for the agent's commands.\n  Even nested lines stay.",
  ]);
  assert.deepEqual(bullets("Themes, many of them.\nOn two lines.\n\nMore later."), ["- Themes, many of them. On two lines."]);
});

test("the notes: what's new from each pull request, its title without notes, the list, the changelog, no mentions", () => {
  const notes = composeNotes([
    { number: 12, title: "Slash commands", body: BODY },
    { number: 13, title: "A clearer sidebar", body: "## What\nno section, thanks @someone" },
  ], { repo: "o/sheepy", prev: "v0.2.2", tag: "v0.2.3" });
  assert.equal(notes, [
    "## What's new", "",
    "- Slash commands work: **/model**, /effort and /status show their menus.",
    "- Type `/` for the agent's commands.\n  Even nested lines stay.",
    "- A clearer sidebar", "",
    "**Pull requests**: #12, #13", "",
    "**Full changelog**: https://github.com/o/sheepy/compare/v0.2.2...v0.2.3",
  ].join("\n") + "\n");
  assert.doesNotMatch(composeNotes([{ number: 1, title: "Thanks @someone", body: "" }], { repo: "o/s", prev: "", tag: "v1" }), /@someone/);
  assert.match(composeNotes([], { repo: "o/s", prev: "v1", tag: "v2" }), /Small fixes and improvements/);
});

test("a pull request another one repeats (same branch, the other into main) is left out", () => {
  const pr = (number, head, base) => ({ number, head: { ref: head }, base: { ref: base } });
  const prs = [pr(25, "closed-stays-closed", "main"), pr(28, "session-store", "closed-stays-closed"), pr(30, "viewer", "main"), pr(31, "session-store", "main")];
  assert.deepEqual(withoutRepeats(prs).map((p) => p.number), [25, 30, 31]);
  // Stacked and merged in order: its parent brought it to main, its notes are its own.
  assert.deepEqual(withoutRepeats([pr(40, "a", "main"), pr(41, "b", "a")]).map((p) => p.number), [40, 41]);
  // A branch used again for a second pull request into main: both kept.
  assert.deepEqual(withoutRepeats([pr(50, "fix", "main"), pr(51, "fix", "main")]).map((p) => p.number), [50, 51]);
  assert.deepEqual(withoutRepeats([pr(60, "x", "develop"), { number: 61 }], "develop").map((p) => p.number), [60, 61]);
  assert.deepEqual(withoutRepeats([]), []);
});

test("the notes say which herdr-core the release brings, when it's a release", () => {
  const notes = composeNotes([{ number: 3, title: "Faster start", body: "" }], { repo: "o/s", prev: "v1", tag: "v2", herdrCore: "0.1.23" });
  assert.ok(notes.includes(`- Faster start\n${herdrCoreLine("0.1.23")}\n`), notes);
  assert.match(herdrCoreLine("0.1.23"), /herdr-core up to 0\.1\.23/);
  for (const herdrCore of ["", "latest", "0.1", undefined]) {
    assert.doesNotMatch(composeNotes([], { repo: "o/s", prev: "", tag: "v1", herdrCore }), /herdr-core/, String(herdrCore));
  }
});
