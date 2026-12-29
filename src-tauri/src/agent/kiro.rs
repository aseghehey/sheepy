//! Kiro (kiro-cli), with either of its engines. Its v3 engine keeps a
//! session in ~/.kiro/sessions/<folder's hash>/<id>/: session.json, and
//! messages.jsonl once it has a message; the process that runs one holds its
//! lease, ~/.kiro/session-leases/<id>.lease. Its v2 engine (kiro-cli 2's
//! own, and its default there) keeps one as ~/.kiro/sessions/cli/<id>.json
//! and <id>.jsonl, its log, empty until its first message; the process that
//! runs one holds <id>.lock beside them. A v3 session's id is `sess_` and a
//! UUID, a v2 one's the UUID alone: which engine a session is is told by its
//! id (`v2`).

use super::{Behaviour, an_id, model_name};

pub(super) struct Kiro;

const LOG: &str = "messages.jsonl";
/// What a v2 session can't do that a v3 one can: the window says the same
/// (src/lib/agents/kiro/engine.js), and so does the chat's helper.
const V2_FORKS: &str = "Kiro's v2 engine can't fork a session: only a session of its v3 \
                        engine (kiro-cli chat --v3) can be forked.";
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// The command that opens its terminal screen. `kiro-cli` alone does too,
/// but takes no model, effort or `-a`.
const CHAT: &str = "chat";
/// Its long options followed by a value, and those that take none
/// (`kiro-cli --help`, `kiro-cli chat --help`, kiro-cli 2.36): any other
/// may take one, so what comes after it can't be told.
const TAKES_VALUE: [&str; 13] = [
    "--repo",
    "--resume-id",
    "--agent",
    "--model",
    "--effort",
    "--trust-tools",
    "--agent-engine",
    "--mode",
    "--format",
    "--output-format",
    "--delete-session",
    "--session-source",
    "--wrap",
];
const TAKES_NONE: [&str; 19] = [
    "--resume",
    "--resume-picker",
    "--sessions",
    "--trust-all-tools",
    "--no-interactive",
    "--trust-workspace",
    "--list-sessions",
    "--all-cwds",
    "--list-models",
    "--require-mcp-startup",
    "--tui",
    "--legacy-ui",
    "--classic",
    "--v2",
    "--v3",
    "--cloud",
    "--verbose",
    "--help",
    "--version",
];
/// Its short options: those followed by a value, which is the rest of the
/// word when there's any (`-fjson`), and those that take none.
const SHORT_VALUE: [char; 3] = ['f', 'd', 'w'];
const SHORT_NONE: [char; 6] = ['a', 'r', 'l', 'v', 'h', 'V'];

/// Whether `id` is a session of Kiro's v2 engine: a UUID, where a v3 one's
/// has `sess_` before it.
pub(super) fn v2(id: &str) -> bool {
    let parts: Vec<&str> = id.split('-').collect();
    parts.iter().map(|p| p.len()).eq([8, 4, 4, 4, 12])
        && parts
            .iter()
            .all(|p| p.chars().all(|c| c.is_ascii_hexdigit()))
}

/// What conversation $1 is doing.
///
/// A v3 session's: by the last of the lines of its log that say a turn
/// started, one ended, a question was asked or answered. A line's own type
/// is the first key of its payload, which text inside a message can't look
/// like (its quotes are escaped). Only the line's own payload, the first:
/// one in a tool call's arguments, as JSON, comes after it, and says
/// nothing of the turn. Its newest log: a folder reached by two paths has
/// two folders here.
///
/// A v2 session's log has messages only: the person's (`Prompt`), its own
/// (`AssistantMessage`), its tools' results (`ToolResults`) and others
/// (`Compaction`), a line's kind its second key, read where the line
/// begins: what's inside a message, a tool call's arguments or a result,
/// is never taken for the line's own. Its own last, with no tool call, is a
/// turn over; any other last line, none yet, or one cut short is a turn that
/// goes on, unless one ended since: Kiro writes the session's own file as
/// each turn ends (stopped, refused, failed: those write no reply), and
/// while none runs it has no `user_turn_start_request` (its
/// `session_state.conversation_metadata`'s, at that indent in the pretty
/// JSON Kiro writes: not one in a value deeper in it). What it can't tell
/// counts as working: Move to chat ends only an idle copy. Whether it
/// waits for the person to answer a question can't be told from its files:
/// it's working then. With neither file, it fails: nothing tells.
const DOING: &str = r#"case $1 in
sess_*)
  f=$(ls -t "$HOME"/.kiro/sessions/*/"$1"/messages.jsonl 2>/dev/null | sed -n 1p)
  [ -n "$f" ] || exit 0
  awk '{
    i = index($0, "\"payload\":{\"type\":\""); if (!i) next
    t = substr($0, i + 19); sub(/".*/, "", t)
    if (t == "turn_start" || t == "interaction_resolved") last = "busy"
    else if (t == "pending_interaction") last = "waiting"
    else if (t == "turn_end") last = ""
  } END { if (last != "") print last }' "$f" ;;
*)
  f=$HOME/.kiro/sessions/cli/$1.jsonl
  j=$HOME/.kiro/sessions/cli/$1.json
  if [ ! -e "$f" ] && [ ! -e "$j" ]; then
    echo "Kiro keeps no file for session $1" >&2
    exit 1
  fi
  if [ -s "$f" ]; then
    last=$(tail -n 1 "$f")
    kind=$(printf '%s\n' "$last" | sed -n '1s/^{"version":"[^"]*","kind":"\([A-Za-z]*\)",.*/\1/p')
    if [ "$kind" = AssistantMessage ]; then
      case $last in *'"kind":"toolUse"'*) ;; *) exit 0 ;; esac
    fi
    [ -n "$(find "$j" -newer "$f" 2>/dev/null)" ] || { echo busy; exit 0; }
  fi
  awk '/^    "conversation_metadata": \{/ { m = 1; next }
    m && /^    \}/ { m = 0 }
    m && /^      "user_turn_start_request": null,?$/ { idle = 1 }
    END { exit !idle }' "$j" 2>/dev/null || echo busy ;;
esac"#;

/// For the look for what runs a conversation (lib.rs `RESUMERS`): a shell
/// function that prints `K <pid> <id>` for each Kiro process of a session,
/// by what its engine holds.
///
/// A v3 engine holds a lease, which names it (`pid`) and the program that
/// started it (`parentPid`). It outlives a crash, and its pids may be other
/// programs' by then: it counts while that process still runs under that
/// parent. A v2 engine (`kiro-cli acp`, which `kiro-cli chat`'s screen
/// starts, as an editor may) holds a lock, which names it alone (`pid`). It
/// outlives a crash too: it counts while a Kiro runs as that pid that didn't
/// start after the lock was written.
///
/// The Kiro processes of a session are the `kiro-cli`s from its engine up
/// (a v3 engine is node's): the one the person started, and any it starts in
/// turn. Another session's engine above them (Kiro runs commands, which may
/// be another Kiro) is where they end. With no `kiro-cli` there, another
/// program runs the engine itself (an editor): `E <engine's pid> <id>`.
///
/// On Linux it asks the look's own `still_under`, which passes on the lines
/// `<id> <pid> <parent>` whose process runs under that parent, `parent_of
/// <pid>`, `words_of <pid>`, its command line's words with \037 after each,
/// as /proc tells them, and `younger <pid> <file>`, whether that process
/// started after the file was last written (false when it can't be told).
/// The leases and locks are read by a grep each, which goes on past one let
/// go of meanwhile (/dev/null: it names each line's file, were there one
/// only).
///
/// On macOS, where each program started costs 10 ms or more, the look reads
/// one `ps` listing with a few programs for all of it, never programs for
/// each process (lib.rs `RESUMERS`): the leases and locks are read, and the
/// processes above each engine listed, by the awk that reads that listing
/// (`kiro_chains`), and `kiro_chain` tells the same lines from those with
/// the shell's builtins alone, one line at a time.
macro_rules! kiro_leases {
    () => {
        r#"kiro_leases() {
  us=$(printf '\037')
  grep '"pid"' /dev/null "$HOME"/.kiro/session-leases/*.lease 2>/dev/null | awk '{
    id = $0; sub(/\.lease:.*/, "", id); sub(/.*\//, "", id); engine = parent = ""
    if (match($0, /"pid": *[0-9]+/)) { engine = substr($0, RSTART, RLENGTH); sub(/.*[: ]/, "", engine) }
    if (match($0, /"parentPid": *[0-9]+/)) { parent = substr($0, RSTART, RLENGTH); sub(/.*[: ]/, "", parent) }
    if (id ~ /^[0-9A-Za-z_-]+$/ && engine != "" && parent != "") print id, engine, parent
  }' | still_under | while read -r id engine parent; do
    kiro_of "$id" "$engine" "$parent"
  done
  grep '"pid"' /dev/null "$HOME"/.kiro/sessions/cli/*.lock 2>/dev/null | awk '{
    id = $0; sub(/\.lock:.*/, "", id); sub(/.*\//, "", id); engine = ""
    if (match($0, /"pid": *[0-9]+/)) { engine = substr($0, RSTART, RLENGTH); sub(/.*[: ]/, "", engine) }
    if (id ~ /^[0-9A-Za-z_-]+$/ && engine != "") print id, engine
  }' | while read -r id engine; do
    name=$(words_of "$engine"); name=${name%%"$us"*}
    case ${name##*/} in kiro-cli|kiro-cli-chat) ;; *) continue ;; esac
    younger "$engine" "$HOME/.kiro/sessions/cli/$id.lock" && continue
    kiro_of "$id" "$engine" "$engine"
  done
}
# The Kiro processes of session $1, whose engine is $2, from $3 up.
kiro_of() {
  p=$3 steps=0 ours=
  while [ -n "$p" ] && [ "$p" -gt 1 ] && [ $steps -lt 32 ]; do
    words=$(words_of "$p")
    name=${words%%"$us"*}
    case ${name##*/} in
    node) case $words in */acp-server.js"$us"*|*/acp-server.js) break ;; esac ;;
    kiro-cli|kiro-cli-chat)
      # A v2 engine above: another session's. Its command is its first
      # word after its program's (macOS's ps leaves an empty one between).
      what=${words#*"$us"}; what=${what#"$us"}
      if [ "$p" != "$3" ]; then case $what in acp"$us"*|acp) break ;; esac; fi
      ours=1; printf 'K %s %s\n' "$p" "$1" ;;
    esac
    p=$(parent_of "$p"); steps=$((steps + 1))
  done
  [ -n "$ours" ] || printf 'E %s %s\n' "$2" "$1"
}
# macOS: line $1 of those `kiro_chains` printed, `k <id> <engine>` for a
# lease, `v <id> <engine>` for a v2 lock, `a <pid> <uid> <acp> <how>` for
# each process from its engine up; none once all are read. Adds its `K`
# and `E` lines, as `kiro_leases` tells them, to $leases. True for a Kiro
# process of this conversation ($sid), to be read too: `$kp`, of account
# `$ku`, its program `$prog`, as the look's `prog_of` finds it from
# `<how>`. A lock's first process is its engine: one that isn't a kiro-cli
# is another program with that number, nobody's session.
kiro_chain() {
  case ${1-} in
  'a '*)
    [ -z "$k_past" ] || return 1
    l=${1#a }; kp=${l%% *}; l=${l#* }; ku=${l%% *}; l=${l#* }; acp=${l%% *}
    prog_of "${l#* }"
    if [ -n "$k_lock" ]; then
      k_lock=
      case ${prog##*/} in kiro-cli|kiro-cli-chat) ;; *) k_past=1 k_ours=1; return 1 ;; esac
    fi
    case ${prog##*/} in
    node) [ "$acp" = 0 ] || k_past=1; return 1 ;;
    kiro-cli|kiro-cli-chat)
      # A v2 engine above: another session's.
      [ "$acp" != 2 ] || { k_past=1; return 1; }
      k_ours=1; leases="${leases}K $kp $k_id
"
      [ "$k_id" = "$sid" ] ;;
    *) return 1 ;;
    esac ;;
  *)
    [ -z "${k_id-}" ] || [ -n "$k_ours" ] || leases="${leases}E $k_engine $k_id
"
    k_id= k_engine= k_ours= k_past= k_lock=
    case ${1-} in
    'k '*) l=${1#k }; k_id=${l%% *}; k_engine=${l#* } ;;
    'v '*) l=${1#v }; k_id=${l%% *}; k_engine=${l#* }; k_lock=1 ;;
    esac
    return 1 ;;
  esac
}
"#
    };
}
pub(crate) use kiro_leases;

/// For the awk of the look on macOS that reads its one `ps` listing (lib.rs
/// `RESUMERS`), with `line[<pid>]` each process's line of it (its age,
/// etime, its fourth word), `up[<pid>]` its parent, `args(<line>)` its
/// command line, `how(<args>)` how to find its program, `name(<word>)` a
/// program's name and `now` the time after the listing: an awk function
/// that reads Kiro's leases (the files named in $LEASES, a line each) and
/// v2 locks (in $LOCKS, `<mtime> <file>` a line), as `kiro_leases` does,
/// with no program started for them. For each lease that counts (its
/// engine runs under the parent it names), `k <id> <engine>`, then `a <pid>
/// <uid> <acp> <how>` for each process above the engine, the parent first,
/// at most 32. For each lock that counts (its engine runs as a kiro-cli
/// that didn't start more than 2 s after the lock was last written, or
/// whose start can't be told), `v <id> <engine>`, then the same from the
/// engine itself up. `<acp>`: 1 for Kiro's v3 engine (node running
/// acp-server.js), 2 for a v2 one (`kiro-cli acp`) above the first, where
/// the chain ends; else 0. Which of them are kiro-cli is the shell's to
/// tell (`kiro_chain`): a program's path may hold spaces, and only a file's
/// test says where it ends.
macro_rules! kiro_chains {
    () => {
        r#"
    function kiro_chains(   n, lf, i, f, id, l, engine, parent, at, age, fl) {
      n = split(ENVIRON["LEASES"], lf, "\n")
      for (i = 1; i <= n; i++) {
        f = lf[i]; id = f; sub(/.*\//, "", id); sub(/\.lease$/, "", id)
        if (f == "" || id !~ /^[0-9A-Za-z_-]+$/) continue
        while ((getline l < f) > 0) {
          if (!index(l, "\"pid\"")) continue
          engine = parent = ""
          if (match(l, /"pid": *[0-9]+/)) { engine = substr(l, RSTART, RLENGTH); sub(/.*[: ]/, "", engine) }
          if (match(l, /"parentPid": *[0-9]+/)) { parent = substr(l, RSTART, RLENGTH); sub(/.*[: ]/, "", parent) }
          if (engine == "" || parent == "" || !(engine in up) || up[engine] != parent) continue
          print "k", id, engine
          kiro_up(parent)
        }
        close(f)
      }
      n = split(ENVIRON["LOCKS"], lf, "\n")
      for (i = 1; i <= n; i++) {
        if (!match(lf[i], /^[0-9]+ \/.*\.lock$/)) continue
        at = lf[i] + 0; f = lf[i]; sub(/^[0-9]+ /, "", f)
        id = f; sub(/.*\//, "", id); sub(/\.lock$/, "", id)
        if (id !~ /^[0-9A-Za-z_-]+$/) continue
        engine = ""
        while ((getline l < f) > 0)
          if (match(l, /"pid": *[0-9]+/)) { engine = substr(l, RSTART, RLENGTH); sub(/.*[: ]/, "", engine) }
        close(f)
        if (engine == "" || !(engine in line) || !kiro_word(args(line[engine]))) continue
        split(line[engine], fl, " "); age = kiro_secs(fl[4])
        if (age >= 0 && now ~ /^[0-9]+$/ && now - age > at + 2) continue
        print "v", id, engine
        kiro_up(engine)
      }
    }
    # The `a` lines of the processes from $1 up.
    function kiro_up(p,   steps, a, m, w, j, acp, fl) {
      for (steps = 0; p + 0 > 1 && steps < 32 && (p in line); p = up[p]) {
        a = args(line[p]); m = split(a, w, " "); acp = 0
        for (j = 1; j <= m; j++) if (w[j] ~ /\/acp-server\.js$/) acp = 1
        if (steps && (j = kiro_word(a)) && w[j + 1] == "acp") acp = 2
        split(line[p], fl, " ")
        print "a", p, fl[3], acp, how(a)
        steps++
      }
    }
    # Which word of command line $1 is the first kiro-cli; 0 for none.
    function kiro_word(a,   m, w, j) {
      m = split(a, w, " ")
      for (j = 1; j <= m; j++) if (name(w[j]) == "kiro-cli" || name(w[j]) == "kiro-cli-chat") return j
      return 0
    }
    # An age as ps tells it, [[dd-]hh:]mm:ss, in seconds; -1 for none.
    function kiro_secs(t,   n, f, s) {
      if (t !~ /^([0-9]+-)?([0-9]+:)?[0-9]+:[0-9]+$/) return -1
      n = split(t, f, /[-:]/)
      s = f[n] + 60 * f[n - 1]
      if (n > 2) s += 3600 * f[n - 2]
      if (n > 3) s += 86400 * f[n - 3]
      return s
    }
"#
    };
}
pub(crate) use kiro_chains;

impl Behaviour for Kiro {
    fn start_flags(&self) -> Vec<String> {
        vec![CHAT.into()]
    }

    /// Its engine, which holds the session's lease and writes its log: node
    /// running acp-server.js below kiro-cli-chat (`kiro_leases`).
    fn own_scripts(&self) -> &'static [&'static str] {
        &["acp-server.js"]
    }

    fn settings_flags(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let mut flags = vec![];
        if let Some(m) = model {
            flags.extend(["--model".into(), model_name(m, "._:/-")?.into()]);
        }
        if let Some(e) = effort {
            if !EFFORTS.contains(&e) {
                return Err(format!("not a Kiro effort level: {e}"));
            }
            flags.extend(["--effort".into(), e.into()]);
        }
        Ok(flags)
    }

    /// `<id>/messages.jsonl` (v3), `sessions/cli/<id>.jsonl` (v2).
    fn conversation_of(&self, path: &str) -> Option<String> {
        let mut parts = path.rsplit('/');
        let (file, folder) = (parts.next()?, parts.next()?);
        if file == LOG && folder.starts_with("sess_") {
            return an_id(folder);
        }
        let id = file.strip_suffix(".jsonl")?;
        (folder == "cli" && parts.next()? == "sessions" && v2(id)).then(|| an_id(id))?
    }

    /// A v2 session goes on with its own engine: kiro-cli 3 starts its v3
    /// one unless told.
    fn engine_flags(&self, session: &str) -> Vec<String> {
        if v2(session) {
            vec!["--v2".into()]
        } else {
            vec![]
        }
    }

    fn cant_fork(&self, session: &str) -> Option<&'static str> {
        v2(session).then_some(V2_FORKS)
    }

    fn doing(&self) -> Option<&'static str> {
        Some(DOING)
    }

    fn trust_flags(&self) -> Vec<String> {
        vec!["--trust-all-tools".into()]
    }

    /// By its options alone, which end where the message it was started
    /// with begins (its first word after `chat`, or after `--`): that may
    /// say `-a` too. An option it isn't known to take, or a value given to
    /// one that takes none, ends them as well: what follows may be either a
    /// value or an option, and then its chat asks, the safe side.
    fn trusts_all(&self, args: &[&str]) -> bool {
        let mut in_chat = false;
        // Its options come after its own name, which isn't the first word
        // when it's a script: its interpreter is (`/bin/sh …/kiro-cli chat`).
        let is_its_name = |a: &&&str| matches!(super::file_name(a), "kiro-cli" | "kiro-cli-chat");
        let mut options = args.iter().skip_while(|a| !is_its_name(a)).skip(1);
        while let Some(&option) = options.next() {
            if let Some(long) = option.strip_prefix("--") {
                if long.is_empty() {
                    return false;
                }
                let (name, value) = match option.split_once('=') {
                    Some((name, _)) => (name, true),
                    None => (option, false),
                };
                if name == "--trust-all-tools" && !value {
                    return true;
                }
                if TAKES_VALUE.contains(&name) {
                    if !value {
                        options.next();
                    }
                } else if value || !TAKES_NONE.contains(&name) {
                    return false;
                }
            } else if let Some(short) = option.strip_prefix('-').filter(|s| !s.is_empty()) {
                // Every letter is known before `a` counts: one it isn't known
                // to take may take a value (`-xa`, `-ax`: `a` may be x's), so
                // its chat asks. After one that takes a value, the rest of the
                // word is that value (`-fa`), or else the next word is.
                let mut all = false;
                for (at, c) in short.char_indices() {
                    if c == 'a' {
                        all = true;
                    } else if SHORT_VALUE.contains(&c) {
                        if at + 1 == short.len() {
                            options.next();
                        }
                        break;
                    } else if !SHORT_NONE.contains(&c) {
                        return false;
                    }
                }
                if all {
                    return true;
                }
            } else if in_chat || option != CHAT {
                return false;
            } else {
                in_chat = true;
            }
        }
        false
    }
}
