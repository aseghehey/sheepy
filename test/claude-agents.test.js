// Claude Code's agents (`claude --agent <name>`), as agents.py lists them for
// the new-session palette (src-tauri/src/agents.py `claude-agents`), run as
// Sheepy runs it, against homes and folders made here: yours, the folder's
// and those above it, enabled plugins'; each name once, as Claude Code
// would choose between two; odd frontmatter read as Claude Code reads it;
// and every file passed over said, with why. What Claude Code itself does
// was tried in a home of its own (agents.py says what it found).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, chmodSync, symlinkSync, readdirSync, lstatSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { pythonArgs } from "./python.js";
import { PATIENCE_ENV, PATIENT } from "./patience.js";
import { scratch } from "./scratch.js";

const AGENTS = new URL("../src-tauri/src/agents.py", import.meta.url).pathname;

/** `files` ({ relative path: text }) written under `root`. */
function write(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}
const agent = (name, description, more = "") => `---\n${name === null ? "" : `name: ${name}\n`}${description === null ? "" : `description: ${description}\n`}${more}---\nYou are ${name}.\n`;

/** A home, and a work folder outside it, both new. */
function place() {
  const root = realpathSync(scratch("sheepy-agents-list-"));
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(home);
  mkdirSync(work);
  return { root, home, work };
}

/** agents.py's listing for a session in `folder`, with `home` as the home folder. */
function list(home, folder) {
  const r = spawnSync("python3", pythonArgs(AGENTS, ["claude-agents", folder]), { encoding: "utf8", timeout: PATIENT, cwd: home, env: { ...process.env, HOME: home, ...PATIENCE_ENV } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
const names = (got) => got.agents.map((a) => a.name);
const byName = (got, name) => got.agents.find((a) => a.name === name);
const why = (got, path) => got.skipped.find((s) => s.path === path)?.why;

test("no agents anywhere: none, nothing passed over", () => {
  const { home, work } = place();
  assert.deepEqual(list(home, work), { agents: [], skipped: [], partial: false });
  assert.deepEqual(list(home, join(work, "not-there-yet")), { agents: [], skipped: [], partial: false }, "a folder that isn't there yet");
});

test("frontmatter as Claude Code writes it: quoted, folded, kept, on the next line, in any order, CRLF and a BOM", () => {
  const { home, work } = place();
  write(home, {
    ".claude/agents/plain.md": agent("reviewer", "Reviews a change before it goes in # not part of it"),
    ".claude/agents/single.md": "---\nname: 'oncall'\ndescription: 'It''s the one on call'\n---\n",
    ".claude/agents/double.md": "---\nname: \"writer\"\ndescription: \"Writes \\\"docs\\\" in caf\\u00e9s\"\n---\n",
    ".claude/agents/folded.md": "---\nname: folded\ndescription: >\n  Reads the logs\n  and says what broke\n---\n",
    ".claude/agents/kept.md": "---\nname: kept\ndescription: |-\n  First line\n  second line\n---\n",
    ".claude/agents/below.md": "---\nname: below\ndescription:\n  On the line below,\n  over two\n---\n",
    ".claude/agents/order.md": "---\nmodel: sonnet\ntools:\n  - Read\n  - Bash\nname: tester\nskills: [a, b]\ndescription: Runs the tests\n---\n",
    ".claude/agents/crlf.md": "---\r\nname: crlf\r\ndescription: Written on Windows\r\n---\r\nbody\r\n",
    ".claude/agents/bom.md": "\ufeff---\nname: bom\ndescription: Starts with a BOM\n...\nbody\n",
    ".claude/agents/hash.md": "---\nname: hash\ndescription: C# and F# # not this\n---\n",
  });
  const got = list(home, work);
  assert.deepEqual(got.skipped, []);
  const description = (n) => byName(got, n)?.description;
  assert.equal(description("reviewer"), "Reviews a change before it goes in");
  assert.equal(description("oncall"), "It's the one on call");
  assert.equal(description("writer"), "Writes \"docs\" in cafés");
  assert.equal(description("folded"), "Reads the logs and says what broke");
  assert.equal(description("kept"), "First line second line", "its lines kept, then made one for the picker");
  assert.equal(description("below"), "On the line below, over two");
  assert.equal(description("tester"), "Runs the tests");
  assert.equal(description("crlf"), "Written on Windows");
  assert.equal(description("bom"), "Starts with a BOM");
  assert.equal(description("hash"), "C# and F#");
  assert.deepEqual(byName(got, "reviewer"), { name: "reviewer", description: "Reviews a change before it goes in", source: "user", plugin: null, path: join(home, ".claude/agents/plain.md") });
  assert.deepEqual(names(got), ["below", "bom", "crlf", "folded", "hash", "kept", "oncall", "reviewer", "tester", "writer"], "by name");
});

test("a file that isn't an agent is passed over, saying why: no frontmatter, one that doesn't end, no name, no description, a name Sheepy can't pass on", () => {
  const { home, work } = place();
  write(home, {
    ".claude/agents/none.md": "Just a prompt.\n",
    ".claude/agents/open.md": "---\nname: open\ndescription: never ends\n",
    ".claude/agents/nameless.md": agent(null, "Has no name"),
    ".claude/agents/quiet.md": agent("quiet", null),
    ".claude/agents/spaced.md": agent("Quoted Name", "A name with a space"),
    ".claude/agents/slash.md": agent("team/reviewer", "A name with a slash"),
    ".claude/agents/dash.md": agent("--help", "A name like an option"),
    ".claude/agents/yaml.md": agent("[broken", "Not YAML"),
    ".claude/agents/listed.md": "---\nname:\n  - a\ndescription: d\n---\n",
    ".claude/agents/notes.txt": agent("notes", "Not markdown"),
    ".claude/agents/.hidden.md": agent("hidden", "Hidden"),
    ".claude/agents/good.md": agent("good", "The one agent here"),
  });
  const got = list(home, work);
  assert.deepEqual(names(got), ["good"]);
  const at = (f) => why(got, join(home, ".claude/agents", f));
  assert.equal(at("none.md"), "has no frontmatter");
  assert.equal(at("open.md"), "has no frontmatter");
  assert.equal(at("nameless.md"), "has no name");
  assert.equal(at("listed.md"), "has no name");
  assert.equal(at("quiet.md"), "has no description", "Claude Code passes over one of yours without a description too");
  assert.equal(at("spaced.md"), "its name (Quoted Name) isn't one Sheepy starts");
  assert.equal(at("slash.md"), "its name (team/reviewer) isn't one Sheepy starts");
  assert.equal(at("dash.md"), "its name (--help) isn't one Sheepy starts");
  assert.equal(at("yaml.md"), "its name ([broken) isn't one Sheepy starts");
  assert.equal(got.skipped.length, 9, "not the .txt or the hidden file: they're not agents' files at all");
});

test("one name, two places: the folder's goes before yours, the nearer folder's before one above it, and of two files in one place the later", () => {
  const { home, work } = place();
  const deep = join(work, "shop", "api");
  mkdirSync(deep, { recursive: true });
  write(home, {
    ".claude/agents/oncall.md": agent("oncall", "Yours"),
    ".claude/agents/a-twin.md": agent("twin", "The first file"),
    ".claude/agents/b-twin.md": agent("twin", "The second file"),
    ".claude/agents/team/nested.md": agent("nested", "In a folder of yours"),
  });
  write(work, {
    ".claude/agents/oncall.md": agent("oncall", "The work folder's"),
    ".claude/agents/reviewer.md": agent("reviewer", "The work folder's reviewer"),
    "shop/.claude/agents/oncall.md": agent("oncall", "The shop's"),
  });
  const got = list(home, deep);
  assert.deepEqual(got.agents.map((a) => [a.name, a.description, a.source]), [
    ["oncall", "The shop's", "project"],
    ["reviewer", "The work folder's reviewer", "project"],
    ["nested", "In a folder of yours", "user"],
    ["twin", "The second file", "user"],
  ], "the folder's first, then yours; a subfolder of yours isn't part of the name");
  assert.equal(why(got, join(work, ".claude/agents/oncall.md")), "the project's agent of the same name counts");
  assert.equal(why(got, join(home, ".claude/agents/oncall.md")), "the project's agent of the same name counts");
  assert.equal(why(got, join(home, ".claude/agents/a-twin.md")), `another file, ${join(home, ".claude/agents/b-twin.md")}, names the same agent`);
  assert.deepEqual(names(list(home, home)), ["nested", "oncall", "twin"], "in the home folder, its .claude is yours, not a project's");
  assert.deepEqual(names(list(home, "~")), ["nested", "oncall", "twin"], "~ is the home folder there");
});

/** A plugin `name` at `dir` (its plugin.json name `own`, when given) with `files` in it. */
function plugin(dir, files, own) {
  write(dir, own === undefined ? files : { ".claude-plugin/plugin.json": JSON.stringify({ name: own, version: "1.0" }), ...files });
}

test("plugins: only enabled ones, each from where Claude Code runs it, named by the plugin, its folders and the agent", () => {
  const { root, home, work } = place();
  const cache = join(home, ".claude/plugins/cache");
  const market = join(root, "market");
  plugin(join(cache, "hub/shop/1.0"), {
    "agents/oncall.md": agent("oncall", "Answers pages"),
    "agents/bare.md": "No frontmatter: named by its file.\n",
    "agents/unnamed.md": agent(null, "Named by its file"),
    "agents/quiet.md": agent("quiet", null),
    "agents/team/deep.md": agent("deep", "In a folder"),
  }, "shop");
  plugin(join(cache, "hub/off/1.0"), { "agents/x.md": agent("x", "Disabled") }, "off");
  plugin(join(cache, "hub/later/1.0"), { "agents/x.md": agent("x", "Not enabled at all") }, "later");
  plugin(join(cache, "hub/unnamed/2.0"), { "agents/helper.md": agent("helper", "Its plugin.json has no name") });
  // A marketplace that's a folder: its plugins run from there, not their copies.
  write(market, { ".claude-plugin/marketplace.json": JSON.stringify({ name: "local", plugins: [{ name: "tools", source: "./tools" }] }) });
  plugin(join(market, "tools"), { "agents/fixer.md": agent("fixer", "From the marketplace's folder") }, "tools");
  plugin(join(cache, "local/tools/0.1"), { "agents/stale.md": agent("stale", "Its copy, which Claude Code doesn't run") }, "tools");
  const installs = (key, path) => [key, [{ scope: "user", installPath: path, version: "1" }]];
  write(home, {
    ".claude/plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: Object.fromEntries([
      installs("shop@hub", join(cache, "hub/shop/1.0")),
      installs("off@hub", join(cache, "hub/off/1.0")),
      installs("later@hub", join(cache, "hub/later/1.0")),
      installs("unnamed@hub", join(cache, "hub/unnamed/2.0")),
      installs("tools@local", join(cache, "local/tools/0.1")),
      installs("gone@hub", join(cache, "hub/gone/1.0")),
    ]) }),
    ".claude/plugins/known_marketplaces.json": JSON.stringify({
      hub: { source: { source: "github", repo: "example/hub" }, installLocation: join(home, ".claude/plugins/marketplaces/hub") },
      local: { source: { source: "directory", path: market }, installLocation: market },
    }),
    ".claude/settings.json": JSON.stringify({ enabledPlugins: { "shop@hub": true, "off@hub": false, "unnamed@hub": true, "tools@local": true, "gone@hub": true, "odd@hub": "yes" } }),
  });
  const got = list(home, work);
  assert.deepEqual(got.agents.map((a) => [a.name, a.description, a.plugin]), [
    ["shop:bare", "", "shop"],
    ["shop:oncall", "Answers pages", "shop"],
    ["shop:quiet", "", "shop"],
    ["shop:team:deep", "In a folder", "shop"],
    ["shop:unnamed", "Named by its file", "shop"],
    ["tools:fixer", "From the marketplace's folder", "tools"],
    ["unnamed:helper", "Its plugin.json has no name", "unnamed"],
  ], "a disabled plugin, one not enabled, one not there and a copy Claude Code doesn't run aren't listed");
  assert.ok(got.agents.every((a) => a.source === "plugin"));

  // The folder's own settings, after yours: it turns one on, and one off.
  write(work, { ".claude/settings.json": JSON.stringify({ enabledPlugins: { "off@hub": true } }), ".claude/settings.local.json": JSON.stringify({ enabledPlugins: { "shop@hub": false } }) });
  assert.deepEqual(names(list(home, work)), ["off:x", "tools:fixer", "unnamed:helper"]);
});

test("unreadable files and folders are passed over, saying so; the rest are listed", { skip: process.getuid?.() === 0 && "root reads every file" }, (t) => {
  const { home, work } = place();
  write(home, {
    ".claude/agents/locked.md": agent("locked", "Can't be read"),
    ".claude/agents/shut/inside.md": agent("inside", "In a folder that can't be read"),
    ".claude/agents/open.md": agent("open", "Can be read"),
  });
  chmodSync(join(home, ".claude/agents/locked.md"), 0o000);
  chmodSync(join(home, ".claude/agents/shut"), 0o000);
  t.after(() => {
    chmodSync(join(home, ".claude/agents/locked.md"), 0o600);
    chmodSync(join(home, ".claude/agents/shut"), 0o700);
  });
  const got = list(home, work);
  assert.deepEqual(names(got), ["open"]);
  assert.match(why(got, join(home, ".claude/agents/locked.md")), /^can't be read \(Permission denied\)$/);
  assert.match(why(got, join(home, ".claude/agents/shut")), /^can't be read \(Permission denied\)$/);
});

test("symbolic links are followed, a broken one is passed over, and a loop is looked into once", () => {
  const { root, home, work } = place();
  write(root, { "elsewhere/linked.md": agent("linked", "Through a link to a file"), "elsewhere/team/through.md": agent("through", "Through a link to a folder") });
  write(home, { ".claude/agents/own.md": agent("own", "Its own file") });
  const agents = join(home, ".claude/agents");
  symlinkSync(join(root, "elsewhere/linked.md"), join(agents, "linked.md"));
  symlinkSync(join(root, "elsewhere/team"), join(agents, "team"));
  symlinkSync(join(root, "nowhere.md"), join(agents, "broken.md"));
  symlinkSync(agents, join(agents, "loop"));
  const got = list(home, work);
  assert.deepEqual(names(got), ["linked", "own", "through"]);
  assert.match(why(got, join(agents, "broken.md")), /^can't be read \(No such file or directory\)$/);
  assert.equal(got.skipped.length, 1);
  assert.equal(got.partial, false);
});

test("many files: the look stops at its bound, saying it's partial", () => {
  const { home, work } = place();
  const files = {};
  for (let i = 0; i < 401; i++) files[`.claude/agents/a${String(i).padStart(3, "0")}.md`] = agent(`a${String(i).padStart(3, "0")}`, "One of many");
  write(home, files);
  const got = list(home, work);
  assert.equal(got.agents.length, 400);
  assert.equal(got.partial, true);
});

test("the look reads only: nothing is written, made or changed in the home or the folder", () => {
  const { root, home, work } = place();
  write(home, { ".claude/agents/reviewer.md": agent("reviewer", "Reviews"), ".claude/settings.json": "{}" });
  write(work, { ".claude/agents/oncall.md": agent("oncall", "Answers") });
  const snapshot = () => {
    const out = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir).sort()) {
        const p = join(dir, name);
        const s = lstatSync(p);
        out.push([p.slice(root.length), s.size, s.mtimeMs, s.mode]);
        if (s.isDirectory()) walk(p);
      }
    };
    walk(root);
    return out;
  };
  const before = snapshot();
  assert.deepEqual(names(list(home, work)), ["oncall", "reviewer"]);
  assert.deepEqual(snapshot(), before);
});
