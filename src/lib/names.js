// Memorable names for new sessions: a cheese and an animal ("Manchego
// Axolotl"), so a session is easy to tell apart and to find again before
// it's about anything. Tested in test/names.test.js.

export const CHEESES = [
  "Asiago", "Banon", "Beaufort", "Brie", "Burrata", "Caciocavallo", "Camembert", "Cantal", "Cheddar", "Comte",
  "Cotija", "Edam", "Emmental", "Epoisses", "Feta", "Fontina", "Gjetost", "Gorgonzola", "Gouda", "Graviera",
  "Gruyere", "Halloumi", "Havarti", "Jarlsberg", "Kasseri", "Labneh", "Leerdammer", "Limburger", "Livarot", "Manchego",
  "Mascarpone", "Mimolette", "Mozzarella", "Munster", "Paneer", "Parmesan", "Pecorino", "Provolone", "Quark", "Raclette",
  "Reblochon", "Ricotta", "Roquefort", "Scamorza", "Stilton", "Taleggio", "Tilsit", "Tomme", "Vacherin", "Wensleydale",
];

export const ANIMALS = [
  "Aardvark", "Albatross", "Alpaca", "Armadillo", "Axolotl", "Badger", "Barracuda", "Beaver", "Bison", "Capybara",
  "Caracal", "Cassowary", "Chameleon", "Cheetah", "Chinchilla", "Cormorant", "Coyote", "Dingo", "Dugong", "Echidna",
  "Egret", "Falcon", "Fennec", "Flamingo", "Gazelle", "Gecko", "Gibbon", "Heron", "Hedgehog", "Ibex",
  "Ibis", "Jackal", "Jaguar", "Kakapo", "Kingfisher", "Kinkajou", "Koala", "Lemur", "Lynx", "Manatee",
  "Marmot", "Meerkat", "Mongoose", "Narwhal", "Ocelot", "Okapi", "Opossum", "Orca", "Otter", "Pangolin",
  "Pelican", "Penguin", "Platypus", "Puffin", "Quokka", "Quetzal", "Raccoon", "Salamander", "Serval", "Sloth",
  "Tapir", "Tarsier", "Toucan", "Vicuna", "Walrus", "Wallaby", "Wombat", "Yak", "Zebra", "Zorilla",
];

/**
 * A cheese and an animal, not one of `taken` (names in use, any case).
 * `rand`: a function like Math.random, for tests.
 */
export function randomName(taken = [], rand = Math.random) {
  const used = new Set([...taken].map((t) => String(t ?? "").trim().toLowerCase()));
  const pick = (list) => list[Math.floor(rand() * list.length) % list.length];
  for (let i = 0; i < 40; i += 1) {
    const name = `${pick(CHEESES)} ${pick(ANIMALS)}`;
    if (!used.has(name.toLowerCase())) return name;
  }
  // Most pairs taken: the first free one from a random start.
  const pairs = CHEESES.length * ANIMALS.length;
  const from = Math.floor(rand() * pairs) % pairs;
  for (let i = 0; i < pairs; i += 1) {
    const k = (from + i) % pairs;
    const name = `${CHEESES[Math.floor(k / ANIMALS.length)]} ${ANIMALS[k % ANIMALS.length]}`;
    if (!used.has(name.toLowerCase())) return name;
  }
  // Every pair taken: a number makes it new.
  const base = `${pick(CHEESES)} ${pick(ANIMALS)}`;
  for (let n = 2; ; n += 1) if (!used.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`;
}

/** How new sessions are named: a random name, or from the conversation. */
export const NAMINGS = [
  { id: "random", label: "A random name" },
  { id: "auto", label: "From the conversation" },
];
