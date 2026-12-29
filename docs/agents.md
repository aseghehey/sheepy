# The agents, and how to add one

Sheepy runs Claude Code, Codex and Kiro. The rest of Sheepy doesn't know
which one it's looking at: it asks "can it do this?" and "do this", and each
agent answers in its own files. Adding one is writing those answers.

An agent has four parts, because it's met in four places:

| Part | Runs | What it says |
|---|---|---|
| `src/lib/agents.json` | read by both sides | what's plain data: its name, its program, how to quit, resume and install it, and what it can do (`features`) |
| `src-tauri/src/agent/<agent>.rs` | in the app | its flags, which log is whose, how to tell its process is busy (`trait Behaviour`) |
| `src-tauri/src/agents/<agent>/run.py` and `find.py` | on the agent's machine | how to talk to it in Sheepy's chat (`Runner`), and how to find its sessions (`Finder`) |
| `src/lib/agents/<agent>/` | in the window | how to read its log (`log.js`), its slash commands, its settings if Sheepy edits them |

## The pattern

The two Python base classes are template methods: the base has the steps
every agent goes through, in order, and calls the ones that differ.

- **`Runner`** (`sheepy_agent.py`) starts the program, reads what it says,
  takes what the person sends, keeps the questions it's waiting on, and
  writes the state and events the window reads. An agent says how to start
  it (`argv`), greet it (`connect`), hear it (`heard`), answer it (`reply`),
  and how each of the person's commands goes to it (`do_send`,
  `do_interrupt`, …).
  - `RpcRunner` adds JSON-RPC: Codex's is one.
  - `AcpRunner` (`agents/acp/run.py`) adds the
    [Agent Client Protocol](https://agentclientprotocol.com). Kiro's is one,
    and holds only what Kiro adds to the protocol. Another agent that speaks
    ACP starts from here too.
- **`Finder`** (`agents.py`) answers: does this command line run it, which
  of its sessions run here, which log does this process write, what has it
  kept, which models does it offer.
- **`Transcript`** (`src/lib/parse.js`) builds the conversation shown; an
  agent's log reader (`log.js`) feeds it, line by line.

Everywhere else an agent is chosen by its name from a table, not by
inheritance: `Agent` in Rust, `READERS` in `src/lib/logs.js`, `RUNNERS` and
`FINDERS` at the end of each Python script.

The Python is one script for each job, joined from its files as Sheepy is
built (`HELPER` in `agentd.rs`, `AGENTS_PY` in `logs.rs`) and sent to the
machine as text, so nothing has to be installed there. It runs on Python 3.7
with nothing but its standard library. The files share one set of names: an
agent's own start with its name (`kiro_leases`).

## Adding an agent

Sheepy can take an agent on only if it writes each conversation to a log
file Sheepy can read (on the agent's machine, as it goes), and names the
conversation in it: the chat, the sidebar, restart and fork all read that
log, never the agent's screen.

1. Describe it in `src/lib/agents.json`, with every feature false. It then
   has no model or effort menu: an agent gets one by listing its models
   (`asksForModels`, its finder's `models`: CONTRIBUTING.md, *Models*). How the
   chat reads it while it works is said there too, never by its name: it
   says a step still runs every 30 s (`beatsDuringSteps`), it compacts near
   its window without saying where (`compactsNearWindow`), it takes a
   message sent mid-turn at its next step (`takesMidTurn`), or its helper
   can put one into the turn that runs (`steersTurn`). With none, a message
   sent while it works waits for its turn to end. Give it its
   `badge`: the small badge right after each of its sessions' titles, in
   the sidebar (Sheepy's sessions and those outside Sheepy) and in Archived,
   that says which agent it is (`src/lib/rowBadges/agent.ts`, a row badge:
   see [CONTRIBUTING.md](../CONTRIBUTING.md)). `icon` names its logo in
   `src/components/icons.tsx`, drawn with `logo("<id>", …)` twice: in its
   own colours, and in one, the agent's tone. The agents' logos are their
   owners' trademarks, used only to show which agent a session runs; the
   SVGs come from [Lobe Icons](https://github.com/lobehub/lobe-icons) (MIT,
   see [THIRD_PARTY_NOTICES](../THIRD_PARTY_NOTICES)). Claude
   Code's is its own mark, the pixel figure its terminal greets you with,
   not Claude's spark. Add a new agent's the same way, from its owner's
   published logo or Lobe Icons, with its source in THIRD_PARTY_NOTICES.
   The badge is that logo alone on a small rounded tile of its tone, its
   name on hover and to assistive tech.
   `hue` is its colour, `{ "light": "#rrggbb", "dark": "#rrggbb" }`, or
   `null` for the theme's own text colour. Its tone
   (`--badge-agent-<id>-fg`, `-bg`, `-border`) is made from that hue and
   each theme's colours (`src/lib/agentTones.js`), and the tests check it
   reads, the mono logo 3:1 on its tint over every row it's on, in every
   theme: pick a hue that passes in all of them. `logo.outer` lists the
   logo's own colours where it meets that tint (a tile's colour, or the
   mark's), and `logo.colourOn` the themes (`"light"`, `"dark"`, a colour
   theme's id) where it's drawn in them: just those where they read 3:1,
   which the tests check both ways. In the rest it's in the tone. A logo
   that is a tile itself (`logo.tile`: Kiro's purple one, Codex's white one)
   is never in its colours, so no square sits in the badge's square: its
   glyph alone, in the tone.
2. Add it to `enum Agent` (`agent.rs`) and write `agent/<agent>.rs`. Its
   `conversation_of` tells its logs from the others' (which log is whose,
   by its path), and `Agent::of_log` asks every agent in `Agent::ALL`, so
   it needs no list of its own; `agent.rs`'s tests want a sample log path
   of it (`a_log_of`).
3. Teach `lib.rs`'s look for what runs a conversation about it (see below):
   its evidence in `RESUMERS`, how `copies_in` tells which of its processes
   runs the conversation (each agent is named there, and clippy refuses a
   `_`), and, if its command line resumes a conversation in words
   `resumes` doesn't know yet, those words.
4. Write its `Runner` and `Finder`, and add them to `RUNNERS`, `FINDERS`,
   `HELPER` and `AGENTS_PY`.
5. Write its log reader and its slash commands' registry
   (`agents/<agent>/slash.js`, one entry a command: CONTRIBUTING *Slash
   commands*), and add them to `logs.js` and `slash.js`; its settings, if
   Sheepy edits them, to `agentSettings.js`.
6. Give `test/agent-contract.test.js` a short log of it, and run the tests.
   The contract tests (that file, `agent.rs`, `test/agents.test.js`,
   `test/agent-runners.test.js`) ask the same of every agent, and name what
   a new one lacks.
7. Turn on each feature as it works.

The look for what runs a conversation (`RESUMERS` in `lib.rs`) is one shell
script for all of them, since it has to read a machine's processes once. An
agent whose processes don't name their conversation on the command line adds
its evidence there: Claude Code its session records, Codex its locks, Kiro
its leases. On macOS every program the look starts costs 10 ms or more, so
there it reads one `ps` listing with a few programs for all of it, and never
starts one for each process: an agent's evidence is read by the look's own
awk and the shell's builtins (Kiro's: `kiro_chains` and `kiro_chain`). Its
program's names go in the look's `agentish` too, as `agent_of` knows them.
And an agent whose own processes include a script a JavaScript runtime runs
(Kiro's engine) names it (`own_scripts`): ending it, Sheepy waits for those
as for the agent, and never ends them outright.

## Kiro

- Sessions of both of Kiro's engines are read:
  - **v3** (`kiro-cli chat --v3`, the default from kiro-cli 3) keeps a
    session in `~/.kiro/sessions/<workspace>/sess_<id>/`.
  - **v2** (`kiro-cli chat --v2`, the default before kiro-cli 3) keeps one
    as `~/.kiro/sessions/cli/<id>.json`, plus `<id>.jsonl`, its log. Its id
    is a bare UUID. A session with an empty log has had no message yet, so
    it isn't listed.
- A running v3 session is found by its **lease**
  (`~/.kiro/session-leases/<id>.lease`), which names the engine that holds
  it. A lease outlives a crash, so it counts only while that engine runs
  under the parent it names. Sheepy lists the ones Kiro's own terminal
  screen holds; sessions other programs run through Kiro are left to them.
- A running v2 session is found by its **lock**
  (`~/.kiro/sessions/cli/<id>.lock`, `{"pid": …}`). The pid is the engine,
  `kiro-cli acp --agent-engine=v2`, which runs under Kiro's terminal screen
  (`kiro-cli chat`, through a `bun` process). A lock left behind by a crash
  counts only while its pid is a Kiro started before the lock was written,
  so a reused pid isn't taken for it. As with a lease, Sheepy lists the
  ones Kiro's own screen holds.
- A session goes on with the engine that keeps it. A v2 session resumes
  with `kiro-cli chat --v2 --resume-id <id>`, and Sheepy's chat runs it with
  `kiro-cli acp --agent-engine v2`. New sessions in the chat, and forks,
  are v3's. A new session in a terminal is whatever `kiro-cli chat` starts.
- What a v2 session can't do, and Sheepy says so rather than trying:
  - **Fork.** Its engine has no fork, so Fork is dimmed with the reason,
    and the app and the helper refuse one too.
  - **Rename.** Its engine names a session itself and has no way to rename
    one, so the chat's title isn't editable and says why.
  - **Waiting.** Its log doesn't show that a turn is stopped at a question,
    so a session waiting on one shows as working.
  - **Other programs' sessions.** Its saved files don't say which program
    opened them, so its saved list has every v2 session with a message,
    including ones an editor opened.
- In Sheepy's chat, a v2 session's model is set with `session/set_model` and
  its effort with its `/effort` command. Its MCP servers come from its
  `/mcp` command each time one starts or fails.
- Its models, and the one it starts with, are what
  `kiro-cli chat --list-models` says.
- Kiro takes one message at a time over ACP: what's sent meanwhile waits in
  Sheepy, and shows as queued.
- `kiro-cli chat -a` (run every tool without asking) isn't kept with the
  session, so a move from a terminal to Sheepy's chat, and a restart,
  carry it over. A move back to a terminal doesn't: Kiro asks there until
  told not to.
- A session open in another program's Kiro (an editor's) isn't opened a
  second time: Sheepy says where it's open.
- In the chat, Sheepy lists its MCP servers but can't reconnect them.
