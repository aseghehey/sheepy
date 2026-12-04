import { test } from "node:test";
import assert from "node:assert/strict";
import { releaseSection, bullets, composeNotes } from "../scripts/release-notes.mjs";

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
