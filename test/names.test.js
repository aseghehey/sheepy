import { test } from "node:test";
import assert from "node:assert/strict";
import { randomName, CHEESES, ANIMALS } from "../src/lib/names.js";

test("a name is a cheese and an animal", () => {
  const name = randomName([], () => 0);
  assert.equal(name, `${CHEESES[0]} ${ANIMALS[0]}`);
  const [cheese, animal] = randomName().split(" ");
  assert.ok(CHEESES.includes(cheese) && ANIMALS.includes(animal));
});

test("never a name in use (any case), even when the pick keeps repeating", () => {
  let n = 0;
  const seq = [0, 0, 0, 0, 0.99, 0.99];
  const rand = () => seq[n++ % seq.length];
  const taken = [`${CHEESES[0]} ${ANIMALS[0]}`.toUpperCase()];
  const got = randomName(taken, rand);
  assert.notEqual(got.toLowerCase(), taken[0].toLowerCase());
});

const all = CHEESES.flatMap((c) => ANIMALS.map((a) => `${c} ${a}`));

test("most pairs taken: a free one is still found", () => {
  const free = all[1234];
  assert.equal(randomName(all.filter((n) => n !== free)), free);
});

test("every pair taken: a number makes it new", () => {
  assert.equal(randomName([...all, `${all[0]} 2`], () => 0), `${all[0]} 3`);
});

test("plenty of names, each list without repeats", () => {
  assert.equal(new Set(CHEESES).size, CHEESES.length);
  assert.equal(new Set(ANIMALS).size, ANIMALS.length);
  assert.ok(CHEESES.length * ANIMALS.length >= 3000);
  for (const w of [...CHEESES, ...ANIMALS]) assert.match(w, /^[A-Z][a-z]+$/, `${w}: one plain word`);
});
