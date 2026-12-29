# Contributing to Sheepy

Thanks for helping. This page covers building Sheepy, testing a change,
opening a pull request and how it's put together. How the code is written
(where things go, sizes, tests, errors, each language's rules) is in
[AGENTS.md](AGENTS.md), which coding agents read too. For what Sheepy does,
see the [README](README.md) and the [guide](docs/usage.md).

## Set up

You need an Apple silicon Mac with Node 22.13 or later, Rust (stable) and Xcode's
command line tools. You also need herdr-core (`~/.local/bin/herdr-core`) and,
for live logs and search, [encontra](https://github.com/aseghehey/encontra)
(`~/.local/bin/encontra`). Sheepy installs both itself on first launch.

There are two builds. They install side by side, and each keeps its own settings:

```sh
npm install
npm run app:dev      # "Sheepy Dev": reloads as you edit, and may break while you work
npm run app:stable   # "Sheepy" in /Applications, built from what's committed
```

The stable build is made from a committed revision in a temporary clean
checkout, so uncommitted work can't end up in it. That's HEAD by default,
or a tag, branch or commit: `npm run app:stable -- <ref>`. Use it day to day,
and update it once a change is committed and works in Sheepy Dev.

## Tests

```sh
npm run check        # everything CI runs, in order
npm run typecheck    # TypeScript, the app and its tests
npm run test:logic   # plain logic (test/): transcripts, questions, sessions, paths, models, unread, setup, install.sh
npm run test:ui      # the screens (ui-test/), drawn in jsdom with Tauri stood in
cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

The screen tests answer the app's Tauri commands from `ui-test/tauri.ts`, so
they draw the real window (sidebar, conversation parts, palettes) without
herdr-core or a machine to reach.

The Rust tests never reach your home folder, your shell or herdr-core: each
test makes a fake home and a stand-in for herdr-core as it needs them
(`src-tauri/src/hc/fake.rs` says how). That holds for the library's own
unit tests only, so add Rust tests there, not in `src-tauri/tests/`. The few
that check how Sheepy reads Linux's `/proc` itself run on Linux only; the rest
run on a Mac too.

CI (`.github/workflows/ci.yml`) runs all of it on every pull request and
push to `main`; a failure blocks the merge.

CI also holds each part to at least 90% of its lines run by the tests, and
fails below it. The three parts are:

- the window: every JS or TS file in the repository, except those in
  `test/`, `ui-test/`, `scripts/`, `src-tauri/`, `.github/`, `public/`,
  `node_modules/` and build output, and the tools' config at the top
  (`*.config.js`, `.ts`, `.mjs`, `.cjs`) (`scripts/window-files.mjs`);
- the helper's Python: every `.py` file under `src-tauri/src`;
- the Rust side: every `.rs` file under `src-tauri/src`, except test-only
  ones (a file its parent declares under `#[cfg(test)]`).

Every file counts, so a file no test loads counts as 0%. Check a change's
tests with:

```sh
npm run coverage   # the screen and logic tests, then the share of lines of the window's code and of the helper's Python they run
cd src-tauri && cargo llvm-cov --locked --no-default-ignore-filename-regex --lcov --output-path target/rust.lcov && cd .. && node scripts/rust-coverage.mjs src-tauri/target/rust.lcov
```

The floors are in `scripts/coverage.mjs`. The helper's Python is measured
when `python3 -m coverage` is there (`pip install coverage==7.13.5`, the
version CI uses). coverage.py's own exclusions, such as `# pragma: no
cover`, are switched off, so every line counts. The Rust side needs
cargo-llvm-cov (`cargo install cargo-llvm-cov@0.9.4`), and counts only
production lines: those in inline `#[cfg(test)]` modules are left out. A
`.rs` file the measured build didn't compile, such as one under
`#![cfg(target_os = "macos")]`, counts as 0 of the lines in its functions,
and the script names it. A file of only types and consts counts nothing.
CI's Rust job pins the toolchain (`ci.yml`), because rustc decides which
lines get counted; bump it on purpose. Test what changed, so the share
doesn't drop.

Code that hides from the measurement fails the check, naming its file and
line:

- in the window, a coverage-ignore hint (`v8 ignore`, `c8 ignore`,
  `istanbul ignore`, `node:coverage ignore`), even one split over lines.
  A comment that only mentions one fails too: reword it, e.g. `v8-ignore`;
- in the window, `import.meta.vitest`, `_ts_decorate` and vite's generated
  `__vite_ssr_` and `__vite__cjsImport` names, whose code vitest's coverage
  skips;
- in Rust, `coverage(off)`, and production code under a `cfg` that CI's
  build (Linux, debug, with and without `test`) doesn't compile, such as
  `target_os = "macos"`, `windows`, `not(debug_assertions)` or
  `feature = "..."`. `unix`, `target_os = "linux"`, `test`, `not(test)`
  and `debug_assertions` are fine, and so are `any`, `all` and `not` of
  them. A `cfg!(...)` expression is fine too, since both branches
  compile. Code that CI can't compile needs a coverage job that compiles
  it;
- in Rust, a `path` attribute on a module (also inside `cfg_attr`): the
  script finds a test-only module's file by its name.

Code the measurement can't count fails too, named:

- in the window, a `sourceMappingURL` comment (also in the helper's
  Python), and a `.map` file in the repository: the coverage tools remap
  code through source maps;
- in the window, code its production build ships that isn't counted as the
  window's: a module imported from `scripts/`, `test/`, `src-tauri/` or
  outside the repository (by the app or by a Web Worker), a worker
  (`?worker`, `?sharedworker`) of such a script, one inlined (`?inline`,
  `?url&inline`), or one loaded as an asset (`?url`,
  `new URL("...", import.meta.url)`), a file git doesn't list (a
  gitignored generated file, a submodule's), or a plugin's virtual module.
  `coverage.mjs` runs `vite build` without writing, and reads which
  modules it loaded, which files the assets it emits come from, and what
  it copies from `public/`. `?raw` imports, assets that aren't scripts,
  styles (`?inline` of CSS too), images and the bundler's own helpers are
  fine;
- a script in `public/`, which the build copies as it is: third-party code
  comes in as an npm dependency (import it, or import it with `?url`), and
  the project's own goes in `src/`, with tests;
- an inline `<script>` with code, module or classic, or an `on...=` event
  handler, in any page the build ships (`index.html`, `public/*.html`) or
  Rust embeds: load the code from a JS or TS file instead. Comments and
  data scripts (`application/json`, `application/ld+json`, `importmap`)
  are fine;
- a symbolic link to code (a JS, TS, Python or Rust file), to a folder
  with code in it, or that loops, in the window's folders or under
  `src-tauri/src`. A link to a doc, an image or a folder of them, such as
  `CLAUDE.md -> AGENTS.md`, is fine;
- code Tauri bundles into the app as a resource or sidecar
  (`bundle.resources` or `bundle.externalBin` in any
  `src-tauri/tauri*.conf.json`, such as `tauri.macos.conf.json`, which a
  Mac build merges in): a code file, or a folder or glob with code in it,
  as a resource; as a sidecar, a program Tauri bundles for it
  (`<path>-<target triple>`, with or without `.exe`) that is a script (a
  code extension or a `#!` line) or that git doesn't list, such as one the
  build makes. A prebuilt binary, and a build script beside it, are fine.
  Embed such code with `include_str!` where a part counts it instead. A
  Tauri config in another format (`Tauri.toml`, `Tauri.macos.toml`,
  `.json5`) fails, since the check reads JSON only;
- in Rust, another crate (a `path` or `workspace` key or a `[workspace]`
  table in any `Cargo.toml`; a `[lib]` or `[[bin]]` path inside
  `src-tauri/src` is fine, and its out-of-line test modules are test-only,
  as `src/bin/*.rs` files' are) or any `.rs` file outside
  `src-tauri/src` other than `src-tauri/build.rs`, and any file llvm-cov
  measured outside `src-tauri/src`'s files (such as an `include!` from
  elsewhere, or `build.rs` output), other than those under `$CARGO_HOME`
  (by default `~/.cargo`) and the toolchain's. The script asks the `rustc`
  on `PATH` where the toolchain is, so run it with the one that built the
  lcov file;
- in Rust, `include_str!` or `include_bytes!` of a `.py` file outside
  `src-tauri/src`, which coverage.py doesn't measure, of a JS or TS file
  that isn't one of the window's counted files, or of an HTML file with
  inline script code. Keep such a script in `src/` and include it from
  there, so it counts as the window's.

The repository's files are the ones `git ls-files` lists: tracked files,
and new ones git doesn't ignore. Ignored files, a nested repository or
worktree inside the checkout, anything in a `node_modules` (a linked one
too) and cargo's home (when `CARGO_HOME` is inside the checkout) don't
count. `cargo vendor` isn't supported: vendored crates are other crates.

Known limits, left to code review: a macro that builds the `cfg`
attribute (such as `#[$name(target_os = "macos")]` with `cfg` passed in);
module declarations arranged to make a production file look test-only
(a stray `mod.rs` under `#[cfg(test)]`, or the same module declared under
both `cfg(test)` and `cfg(not(test))`); an inner `#![cfg(test)]` file,
which counts as production; escaped forms of the names vitest skips
(`import.meta/**/.vitest`, `\u0076itest`); a quoted `"path" =` key in a
`Cargo.toml`, or a `[patch]` in `.cargo/config.toml`; a page's script
written in markup the scan misreads, or run from a `javascript:` URL; a
Tauri resource the build makes (missing from the checkout, so its contents
can't be read), an HTML page bundled as a resource (not scanned for inline
scripts), and `bundle.macOS.files` (not read); and code squeezed onto
fewer lines (a `macro_rules!` body, one-line JS or
Python), since the share is by line.

## Pull requests

- **One change per pull request**, with its tests ([AGENTS.md](AGENTS.md)
  says which). Run `npm run check` before you push.
- **Write a Release notes section** in the pull request's description, a
  bullet or two for people who use Sheepy. It goes into the release's notes
  and into Sheepy's "What's new". A pull request without one is listed by
  its title. Say so when there's nothing for them (docs, tests, tools).

  ```md
  ## Release notes
  - Slash commands work: /model, /effort and /status show their menus here.
  ```

  Below it, **What and why** (the problem, and what changed) and **Tests**
  (what checks it, and that each new test fails without the change).
- **Commits** say what changed in the subject, with its area when that
  helps (`Reconciler: a session a hidden helper holds waits, not done`),
  and a body with what, why, how it was verified, and what it touches.
- **Every comment in a review is answered** in its thread: fixed, or why
  not.
- **If the window looks different**, update the screenshots (see below).

## Badges above the message box: add a provider

The slim row above the message box (`src/components/badges/BadgeRow.tsx`)
shows badges: what the agent is doing now, and whatever else a chat should
show at a glance. Each kind of badge comes from a **provider**: a file in
`src/lib/badges/` whose default export is a pure function from the chat's
view (`ChatView` in `src/lib/badges.ts`: its agent, model, effort, state,
activity, usage, what its helper says it's doing, the time) to a list of `BadgeSpec`s. Adding a kind is adding that
file, nothing else: the providers are found by their files, run in name
order, and their badges sorted by `order` (`ORDER` in `badges.ts`: who it is,
then what it's doing, then its context). A provider that throws gives no
badges and leaves the others be.

```ts
// src/lib/badges/effort.ts
import { ORDER, type BadgeSpec, type ChatView } from "../badges";

export default function effort(view: ChatView): BadgeSpec[] {
  return view.effort ? [{ id: "effort", tone: "neutral", label: view.effort, order: ORDER.who + 2 }] : [];
}
```

- `tone` names the badge's colours: `--badge-<tone>-fg`, `-bg` and `-border`
  in `styles.css` (neutral, accent, warn and danger are there, made from the
  theme's colours so they follow every theme). A new tone sets its three the
  same way; a tone without them is drawn as neutral.
- `icon` is the name of an icon in `src/components/icons.tsx`
  (`"TerminalIcon"`); when the row is short of room, a badge with an icon can
  show it alone, with its label in the tooltip.
- `priority`, 0 to 100 (default 50), says what gives way when the row is short
  of room, apart from where a badge sits (`order`): higher keeps its full form
  longer. Lowest first, the row shrinks badges to their icons, then folds them
  into a "+N" button that lists them (on hover, or pressed), then truncates
  labels with an ellipsis (the whole label in the tooltip). Equal priorities
  give way in the reverse of `order`. A `danger` badge is never folded. As set
  now: activity 90, context 80 at warn or danger and 25 else, background 40
  while a task runs and 10 once all are done. The fitting is a pure function,
  `fitBadges` in `src/lib/badgeFit.ts`, tested on its own; a label is never
  wider than 24em, and nothing in the row clips (it's fitted instead).
- `action` makes it a button; the chat's `onAction` is told the action's name,
  the spec and the badge's element (for one folded into "+N", that button), to
  anchor a popover to: `BadgePopover` (`src/components/badges/`) floats above
  it (below when there's no room), closes on Escape and a press outside, and
  takes the focus and gives it back. Each badge's root has `data-badge-id`.
  Anything a badge opens goes in one, never into the dock (it would push the
  message box): the background tasks' list does. A popover is never taller
  than `popoverMaxHeight`, the least of 40% of the chat's height, 24rem and
  the room beside its badge (`POPOVER_ROOM`). It's a column: mark the part
  that should scroll (a list) `.popover-scroll`, and only it scrolls, its
  heading and buttons staying in view; with nothing marked the whole card
  scrolls. The model picker in the dock is held the same way
  (`useCapHeight`). It places itself again when its own size changes (content that loads
  after it opens), its badge's or the chat's, batched to a frame. It fades and
  slides in a few pixels; give it `open={false}` rather than unmounting it to
  have it fade out too. With reduced motion it does neither. `badgeAnchor`
  finds where a badge is now (itself, or the "+N" it's folded into), to follow
  it as the row refits.
- `<Badge size="sm">` is the same badge smaller, for tags in a list (the
  sidebar's rows): the same tones and behaviour.
- `busy` draws a spinner (a dot with reduced motion), and what busy badges say
  is told to screen readers as it changes.

The model's badge and the agent of its own it runs as are providers too
(`model.ts`, `runs-as.ts`). Which agent runs a session isn't a badge here:
the sidebar's row badge says it (below).

Test a provider as a function, and the row in `ui-test/badges.test.tsx`
(its fitting in `ui-test/badge-fit.test.tsx`; the model and agent-name
badges in `ui-test/composer-badges.test.tsx`).
What the agent is doing comes from its helper's `doing` events, read and
worded in `src/lib/doing.js`; the chat draws the row through
`src/components/Busy.tsx`, which ticks its clocks once a second.

## Badges after a session's title: add a row badge

A session's row in the sidebar (and in Archived) has small badges right
after its title: which agent it is, that it's a fork, that it's a shell
Sheepy left. They're made the same way as the badges above the message box:
each kind comes from a **provider**, a file in `src/lib/rowBadges/` whose
default export is a pure function from what's known of the row (`RowView`
in `src/lib/rowBadges.ts`: its agent, whether it's a fork, a shell, being
closed) to a list of `RowBadgeSpec`s. Adding a kind is adding that file
(and, if it needs data a row doesn't pass yet, a field in `RowView` and
where the rows are drawn: `Sidebar.tsx`, `Palette.tsx`). The providers are
found by their files; their badges are sorted by `order` (`ROW_ORDER`: who
it is, then what it is).

```ts
// src/lib/rowBadges/pinned.ts
import { ROW_ORDER, type RowBadgeSpec, type RowView } from "../rowBadges";

export default function pinned(row: RowView): RowBadgeSpec[] {
  return row.pinned ? [{ id: "pinned", tone: "neutral", icon: "PinIcon", label: "Pinned", title: "Kept at the top", order: ROW_ORDER.what + 2, priority: 45 }] : [];
}
```

- Every row badge is icon-only and one size (`components/RowBadges.tsx`
  draws each as the shared `Badge`, `size="sm"` and compact, which
  styles.css's `.row-badge > .badge` makes a 16 px rounded tile): `icon` is
  required, `label` is what it says on hover and to assistive tech (tests
  find it by that name: `getByRole("img", { name: "Pinned" })`), and
  `title` adds more on hover.
- `tone` is a badge tone, as above (an agent's is `agent-<id>`).
- `priority`, 0–100, is how long it stays as the sidebar narrows: in a
  sidebar 250 px wide or less, those below `NARROW_KEEPS` (50) hide. The
  agent's (80) stays; the fork's (40) and the shell's (30) hide.
- A row badge is never a button: the row is one.

Test a provider as a function and the drawn badges in
`ui-test/row-badges.test.tsx`; the contrast of every tone's icon on the
rows it's on, in every theme, is checked in `ui-test/composer-badges.test.tsx`.

## Slash commands: one registry per agent

Each agent's commands are one list, `src/lib/agents/<agent>/slash.js`: an
entry per command with its `name`, `help` (a few words), `args` (`<x>` it
needs, `[x]` it may take), `aliases`, `group` (Session, Context, Project) and
`chat`, how it runs in Sheepy's chat. Adding a command is adding its entry.
`src/lib/slash.js` says what each field means and does the rest:
`commandsFor` (what the menu offers), `slashMenu` (what matches what's typed,
best first), `commandNamed` (what was typed).

- **In a terminal** every command is typed into the agent, which draws its
  own menu (QuestionCard shows it). One the agent's terminal lacks has
  `terminal: false`.
- **In Sheepy's chat** a command runs by its `chat` (`CHAT_RUNS`): `agent`
  (the default) goes to the agent; `pick` opens Sheepy's model or effort
  picker when given nothing (the same one the model's badge opens), and
  sets what it's given; `status`, `mcp` and `settings` are Sheepy's cards
  and Agent settings; `switch` (Claude Code's /agent, Sheepy's own) opens
  the list to switch to another of its agents, or switches to the one
  named; `menu` (/help) is the menu itself; `terminal` isn't
  offered, and typed says it works only in the agent's terminal and how to
  move there; `off` (a terminal's look) isn't offered. The commands the
  agent's helper lists (Claude Code's skills) are offered too, under "More".
- The menu (`components/SlashMenu.tsx`) is a `Menu` floating above the
  message box in a `BadgePopover`; the box keeps the focus and its keys
  (`useMenuNav`): ↑ and ↓, Enter runs (fills in one that needs more), Tab
  fills in, Esc hides it.

Test a registry's shape in `test/agent-contract.test.js` and `test/slash.test.js`,
the menu in `ui-test/slash.test.tsx`, and each kind in the chat in
`ui-test/slash-chat.test.tsx`.

## Models: one source for every list

Every list of models in the window (the picker `/model` opens, the model's
badge, New session, Agent settings) comes from one function, `modelsFor(agent,
machine)` in `src/lib/offers.ts` (the logic is `createModelSource` in
`src/lib/modelSource.js`, tested in `test/model-source.test.js`). A component
takes it through `useOffers(agent, machine, current)`
(`src/components/ModelMenu.tsx`): `{ models, effortsOf(model), asking, error,
standard }`, the last list known at once and the current one when it comes,
with the session's own model (`current`) among the choices. Nothing else asks
`core.agentModels`, and Sheepy keeps no list of an agent's models itself.

- **Where a list comes from:** the agent, on its machine (`agents.py offers
  <agent> <program>`, each `Finder.models`): Claude Code's answer to its
  stream-json `initialize` (what its `/model` lists, the models its settings
  add too, each with its efforts), `codex debug models`, and `kiro-cli chat
  --list-models --format json`. Each answer has a stamp of the agent's
  `--version`.
- **When it's asked again:** a list changes with the agent's version (an
  update brings new models) and with its settings or account, which Sheepy
  can't watch. So the first time a list is wanted after Sheepy starts, it's
  asked whole; after that, each time it's wanted, once a minute at most
  (`RECHECK_MS`), only the version is checked (`offers` given the stamp
  answers `{ same: true }` while it's still that, in a fraction of a second),
  and the whole list asked again once it changed.
- **Fail open:** the last list each agent gave on each machine is kept
  (localStorage, `models:<agent>:<machine>`). It shows at once, and stays when
  the agent can't be asked, with `error` saying why; the session's own model
  is always a choice, and `/model <id>` takes any id typed.
- **The current one and the default:** a session's log names the model an
  alias stands for (`claude-sonnet-5-6` for `sonnet`); `modelIn` finds it by
  either, a named model before the list's `default`, and that's the one
  marked. A menu with its own "default" choice (Agent settings, New session)
  lists `namedModels`: without the list's `default`, which would show twice
  and, picked, write `"default"` where its own leaves the setting unset.

An agent lists its models by having `asksForModels` in `agents.json` and a
`models` in its finder; test it with its program's real output, made generic,
in `test/fixtures/models/` (`test/agents.test.js`).

## Menus: one dropdown for every list of choices

Every list you pick from (the slash menu, the model picker, the agent
picker, the status cards) is `Menu` from `src/components/Menu.tsx`, moved by
`useMenuNav` from `src/components/useMenuNav.ts`, so they all look and work alike.
Don't build another.

- `<Menu label header? footer? listProps?>` is a column: a small, quiet
  `.menu-header`, the `.menu-list` (a `listbox` named `label`, the only part
  that scrolls) and a `.menu-footer` for controls that stay in view (an
  effort segment). `<MenuSection title>` groups rows under a title.
- `<MenuItem detail? hint? icon? selected? disabled? onPick>` is one row: its
  words, then a quieter `detail` ("Opus  1M context"; it's cut short first
  when the row is narrow), then a `hint` at the end, or a check when it's
  `selected` (the current choice, `aria-selected`). Its name is its words and
  detail joined by a comma ("Opus, 1M context"); the hint describes it.
- `useMenuNav({ count, onPick, onClose?, onTab?, labelOf?, disabled?, initial?, holdsFocus? })`
  gives the `active` row and `onKeyDown`: ↑ and ↓ round the list, Home and
  End, Enter picks, Escape closes (an empty menu too), Tab completes when
  `onTab` is given (else it moves the focus on), and with `labelOf` typing
  jumps to a row. Rows `disabled(i)` says are off are passed over by the
  keys and the pointer, and never picked. Spread
  `itemProps(i)` on each row (the pointer over a row makes it active) and
  `listProps` on the menu. With `holdsFocus` the list takes the focus and its
  keys. Without, another control keeps the focus (the message box, its caret
  staying put): call `onKeyDown` from its handler (it says whether it took
  the key; Home, End and typing stay the box's) and spread `ownerProps` on
  it for `aria-activedescendant`. The
  active row is kept scrolled into view.
- To float, put it in a `BadgePopover`: by a badge, or by the message box
  with `focus={false}`. It shrinks to the popover's height.
- Its size and colours are the `--menu-*` tokens in `src/styles/menu.css`: 26px rows
  (a macOS menu row is 22 to 24pt, plus room for 12.5px text and a hint),
  240 to 280px wide, at most 320px tall. The active row and the quiet text
  are made from the theme's own colours so they read (4.5:1) in every theme;
  `ui-test/menu.test.tsx` measures them, with `ui-test/cssColours.ts`.

## Screenshots

The README's screenshots are of the real window, filled with made-up
sessions (`scripts/screenshots/demo.tsx`) and drawn in headless Chrome:

```sh
npm run screenshots           # all of them, into docs/screenshots/
npm run screenshots -- chat   # only the ones whose name starts with "chat"
```

This needs Google Chrome (or set `CHROME=/path/to/chrome`). To add a
screenshot, add a scene to `SCENES` in `demo.tsx` and an entry to `SHOTS` in
`shoot.mjs`. To see a scene in your browser, run
`npx vite --config scripts/screenshots/vite.config.ts` and open
`http://127.0.0.1:1430/?scene=chat&theme=dark`.

## How it works

Sheepy is a [Tauri](https://tauri.app) app. A Rust side (`src-tauri/`) drives
herdr-core, and a React window (`src/`) draws the chat in macOS's own WebKit.

- **Sessions** come from `herdr-core events --json`, which sends every
  terminal (its program, status, labels) whenever anything changes. A
  session's group is its `sheepy.group` label.
- **Each agent** (Claude Code, Codex, Kiro) is a set of answers to the same
  questions, in files of its own: [docs/agents.md](docs/agents.md) has the
  pattern, and how to add one.
- **A Claude Code session's log** is found from its process
  (`~/.claude/sessions/<pid>.json` names the session; its log is
  `~/.claude/projects/*/<session>.jsonl`), on whichever machine it runs.
- **A Codex session's log** (`~/.codex/sessions/…/rollout-*.jsonl`) has no
  process id in it, so `src-tauri/src/agents.py` finds it on that machine: a
  resumed session's id from its command line, else the log in the process's
  folder that began when the process did. The same script (with each agent's
  `agents/<agent>/find.py`) lists the models an agent offers (see *Models*
  above) and discovers sessions running outside Sheepy.
- **A Kiro session's log** (`~/.kiro/sessions/…/<session>/messages.jsonl`)
  is found by the lease its process holds (`~/.kiro/session-leases`).
- **Following a log** uses encontra on that machine: the end of the log
  first, then `follow --wait`, which returns as soon as new lines are written
  (a plain `tail` every two seconds without encontra, and for Codex).
- **The agent's environment**: a chat session's agent starts with what
  your own shell sets (`$SHELL -i -l`, or the account's login shell when
  `$SHELL` is unset, as for a Sheepy started by launchd), so what `~/.zshrc` or `~/.bashrc`
  puts on PATH (node from a version manager, say) is there for it and for
  the MCP servers it starts, as in a terminal. What the shell changed is
  kept for each folder for an hour, so the shell doesn't run at every
  start. It's kept in a temporary folder of yours that the system clears
  (`$TMPDIR/sheepy-shell-env.json` on a Mac, `$XDG_RUNTIME_DIR` on
  Linux), readable by you only, since startup files may export tokens;
  where there's no such folder, nothing is kept. The shell runs again
  for another `$SHELL` or PATH, or as soon as a startup file changes
  (`~/.zshrc` and the like, `/etc/paths.d`); a change in a file those
  read shows within the hour, or at once if you delete the kept file. A
  shell that fails isn't kept. Two variables aren't
  taken from it: `ANTHROPIC_API_KEY`, which chat mode (`claude -p`) would
  always bill where a terminal asks first, and `CLAUDE_CONFIG_DIR`, which
  would put the chat's log where Sheepy doesn't look.
- **Sub-agents** are the `agent-<id>.jsonl` logs beside a session, with the
  `.meta.json` Claude Code writes for each. Each Task call in the
  conversation links to its own.
- **Model and effort** come from each session's latest reply (Claude Code's
  `requestedModel` and `effort`; Codex's turn context).
- **Sending** types into the agent's terminal (`herdr-core send`); questions
  and permission menus are answered with its keys (`herdr-core keys`).
- **Setup** (`src-tauri/src/setup.rs`) installs herdr-core with its official
  installer and encontra from its release, checksum-checked, into
  `~/.local/bin`, on your computer and on each machine as Sheepy first reaches it.
- **Comments** on a file are one append-only JSONL file per document on
  its machine, `~/.sheepy/comments/<hash of its path>.jsonl`, outside any
  repository. Sheepy appends your lines (`src-tauri/src/comments.rs`, which
  writes nowhere else); the agent appends its replies by hand, so lines are
  read forgivingly (`src/lib/comments.js`). Threads find their text again by
  their quote and the text around it (`src/lib/anchor.js`).
- **The window can call only Sheepy's own commands**, each by name (see
  *A Rust command* in [AGENTS.md](AGENTS.md#one-way-to-do-each-thing)).

## Releasing

Releases go out only when asked: **Run workflow** on the Release workflow
in the Actions tab. Nothing is released on a schedule; `main` is released
once it's been used for a while as a build of its own. If `main` has
changed since the latest release, it's built for Apple silicon
and published, zipped with its checksum, as the next version: the latest
release's patch plus one, or the `version` in `src-tauri/tauri.conf.json`
when that's newer (bump it there for a minor or major release). `install.sh`
installs it and the app's updater offers it. The workflow has no tag trigger,
and a run started on a branch other than `main` stops before it builds.
GitHub runs the workflow file of the commit or branch a run starts from,
so a `v*` tag pushed on a commit from before 2026-12-18 (when the tag
trigger was removed, cb6b491), or **Run workflow** on a branch not updated
from `main` since then, can still release: don't do either. Anyone with write access can also publish or replace a release on
purpose; nothing in the workflow can stop that.

Every release's notes (`scripts/release-notes.mjs`) start with what's new,
taken from the **Release notes** section of each pull request merged since
the previous release. The pull requests and the full changelog follow.
