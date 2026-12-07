import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
// Every rule's selectors and body.
const all = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1].split(",").map((x) => x.trim().split(/\s+/).pop()), body: m[2] }));
const bodyOf = (name) => all.filter((r) => r.sel.includes(name)).map((r) => r.body).join(";");

test("the conversation is zoomed as a whole, never row by row: the list measures what it draws", () => {
  assert.doesNotMatch(bodyOf(".entry"), /zoom/, "no zoom on a row");
  assert.match(bodyOf(".conversation"), /zoom:\s*var\(--zoom\)/);
});

test("nothing in the conversation paints over the message box", () => {
  assert.match(bodyOf(".conversation"), /overflow:\s*hidden/);
  assert.match(bodyOf(".composer-wrap"), /z-index:\s*\d/);
});
