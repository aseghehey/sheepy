//! Kiro (kiro-cli, its v3 engine). It keeps a session in
//! ~/.kiro/sessions/<folder's hash>/<id>/: session.json, and messages.jsonl
//! once it has a message. The process that runs one holds its lease,
//! ~/.kiro/session-leases/<id>.lease.

use super::{Behaviour, an_id, model_name};

pub(super) struct Kiro;

const LOG: &str = "messages.jsonl";
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// The command that opens its terminal screen. `kiro-cli` alone does too,
/// but takes no model, effort or `-a`.
const CHAT: &str = "chat";
/// Its options followed by a value (`kiro-cli --help`, `kiro-cli chat --help`).
const TAKES_VALUE: [&str; 6] = [
    "--repo",
    "--resume-id",
    "--agent",
    "--model",
    "--effort",
    "--trust-tools",
];

/// Its options that take no value (`kiro-cli --help`, `kiro-cli chat
/// --help`), besides `--trust-all-tools`; and its short ones, besides `-a`
/// (`--trust-all-tools`): `-r` (`--resume`).
const FLAGS: [&str; 3] = ["--v3", "--resume", "--no-interactive"];
const SHORT_FLAGS: &str = "r";

/// What conversation $1 is doing, by the last of the lines of its log that
/// say: a turn started, one ended, a question asked or answered. A line's
/// own type is the first key of its payload, which text inside a message
/// can't look like (its quotes are escaped). Only the line's own payload,
/// the first: one in a tool call's arguments, as JSON, comes after it, and
/// says nothing of the turn. Its newest log: a folder reached by two paths
/// has two folders here.
const DOING: &str = r#"f=$(ls -t "$HOME"/.kiro/sessions/*/"$1"/messages.jsonl 2>/dev/null | sed -n 1p)
[ -n "$f" ] || exit 0
awk '{
  i = index($0, "\"payload\":{\"type\":\""); if (!i) next
  t = substr($0, i + 19); sub(/".*/, "", t)
  if (t == "turn_start" || t == "interaction_resolved") last = "busy"
  else if (t == "pending_interaction") last = "waiting"
  else if (t == "turn_end") last = ""
} END { if (last != "") print last }' "$f""#;

/// For the look for what runs a conversation (lib.rs `RESUMERS`): a shell
/// function that prints `K <pid> <id>` for each Kiro process of a session,
/// by their leases. A lease names the engine that holds it (`pid`) and the
/// program that started the engine (`parentPid`). It outlives a crash, and
/// its pids may be other programs' by then: it counts while that process
/// still runs under that parent.
///
/// The Kiro processes of a session are the `kiro-cli`s above its engine: the
/// one the person started, and any it starts in turn. Another session's
/// engine above them (Kiro runs commands, which may be another Kiro) is
/// where they end. With no `kiro-cli` there, another program runs the engine
/// itself (an editor): `E <engine's pid> <id>`.
///
/// On Linux it asks the look's own `still_under`, which passes on the lines
/// `<id> <pid> <parent>` whose process runs under that parent, `parent_of
/// <pid>`, and `words_of <pid>`, its command line's words with \037 after
/// each, as /proc tells them. The leases are read by one grep, which goes
/// on past one let go of meanwhile (/dev/null: it names each line's file,
/// were there one lease only).
///
/// On macOS, where each program started costs 10 ms or more, the look reads
/// one `ps` listing with a few programs for all of it, never programs for
/// each process (lib.rs `RESUMERS`): the leases are read, and the processes
/// above each engine listed, by the awk that reads that listing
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
    p=$parent steps=0 ours=
    while [ -n "$p" ] && [ "$p" -gt 1 ] && [ $steps -lt 32 ]; do
      words=$(words_of "$p")
      name=${words%%"$us"*}
      case ${name##*/} in
      node) case $words in */acp-server.js"$us"*|*/acp-server.js) break ;; esac ;;
      kiro-cli|kiro-cli-chat) ours=1; printf 'K %s %s\n' "$p" "$id" ;;
      esac
      p=$(parent_of "$p"); steps=$((steps + 1))
    done
    [ -n "$ours" ] || printf 'E %s %s\n' "$engine" "$id"
  done
}
# macOS: line $1 of those `kiro_chains` printed, `k <id> <engine>` for a
# lease, `a <pid> <uid> <acp> <how>` for each process above its engine;
# none once all are read. Adds its `K` and `E` lines, as `kiro_leases`
# tells them, to $leases. True for a Kiro process of this conversation
# ($sid), to be read too: `$kp`, of account `$ku`, its program `$prog`, as
# the look's `prog_of` finds it from `<how>`.
kiro_chain() {
  case ${1-} in
  'a '*)
    [ -z "$k_past" ] || return 1
    l=${1#a }; kp=${l%% *}; l=${l#* }; ku=${l%% *}; l=${l#* }; acp=${l%% *}
    prog_of "${l#* }"
    case ${prog##*/} in
    node) [ "$acp" = 0 ] || k_past=1; return 1 ;;
    kiro-cli|kiro-cli-chat)
      k_ours=1; leases="${leases}K $kp $k_id
"
      [ "$k_id" = "$sid" ] ;;
    *) return 1 ;;
    esac ;;
  *)
    [ -z "${k_id-}" ] || [ -n "$k_ours" ] || leases="${leases}E $k_engine $k_id
"
    k_id= k_engine= k_ours= k_past=
    case ${1-} in 'k '*) l=${1#k }; k_id=${l%% *}; k_engine=${l#* } ;; esac
    return 1 ;;
  esac
}
"#
    };
}
pub(crate) use kiro_leases;

/// For the awk of the look on macOS that reads its one `ps` listing (lib.rs
/// `RESUMERS`), with `line[<pid>]` each process's line of it, `up[<pid>]`
/// its parent, `args(<line>)` its command line and `how(<args>)` how to
/// find its program: an awk function that reads Kiro's leases (the files
/// named in $LEASES, a line each), as `kiro_leases` does, with no program
/// started for them. For each that counts (its engine runs under the parent
/// it names), `k <id> <engine>`, then `a <pid> <uid> <acp> <how>` for each
/// process above the engine, the parent first, at most 32: `<acp>` 1 for
/// Kiro's engine (node running acp-server.js), where the chain ends, else
/// 0. Which of them are kiro-cli is the shell's to tell (`kiro_chain`): a
/// program's path may hold spaces, and only a file's test says where it
/// ends.
macro_rules! kiro_chains {
    () => {
        r#"
    function kiro_chains(   n, lf, i, f, id, l, engine, parent, p, steps, a, m, w, j, acp, fl) {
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
          steps = 0
          for (p = parent; p + 0 > 1 && steps < 32 && (p in line); p = up[p]) {
            a = args(line[p]); m = split(a, w, " "); acp = 0
            for (j = 1; j <= m; j++) if (w[j] ~ /\/acp-server\.js$/) acp = 1
            split(line[p], fl, " ")
            print "a", p, fl[3], acp, how(a)
            steps++
          }
        }
        close(f)
      }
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

    /// `<id>/messages.jsonl`.
    fn conversation_of(&self, path: &str) -> Option<String> {
        let mut parts = path.rsplit('/');
        let (file, id) = (parts.next()?, parts.next()?);
        (file == LOG && id.starts_with("sess_")).then(|| an_id(id))?
    }

    fn doing(&self) -> Option<&'static str> {
        Some(DOING)
    }

    fn trust_flags(&self) -> Vec<String> {
        vec!["--trust-all-tools".into()]
    }

    /// By its options alone, which end where the message it was started
    /// with begins: that may say `-a` too. They end as well at `--` (what
    /// follows is the message), and at an option it isn't known to take,
    /// which may take a value that looks like one: then its chat asks, the
    /// safe side.
    fn trusts_all(&self, args: &[&str]) -> bool {
        let mut in_chat = false;
        // Its options come after its own name, which isn't the first word
        // when it's a script: its interpreter is (`/bin/sh …/kiro-cli chat`).
        let is_its_name = |a: &&&str| matches!(super::file_name(a), "kiro-cli" | "kiro-cli-chat");
        let mut options = args.iter().skip_while(|a| !is_its_name(a)).skip(1);
        while let Some(&option) = options.next() {
            if option == "--" {
                return false;
            }
            if let Some(long) = option.strip_prefix("--") {
                let (name, inline) = match long.split_once('=') {
                    Some((name, _)) => (name, true),
                    None => (long, false),
                };
                let name = format!("--{name}");
                if name == "--trust-all-tools" {
                    return true;
                }
                if TAKES_VALUE.contains(&name.as_str()) {
                    if !inline {
                        options.next();
                    }
                } else if inline || !FLAGS.contains(&name.as_str()) {
                    return false;
                }
                continue;
            }
            if let Some(letters) = option.strip_prefix('-') {
                // A letter it isn't known to take first: one may take a value
                // (`-xa`: `a` may be x's), so its chat asks.
                if letters.is_empty()
                    || !letters.chars().all(|c| c == 'a' || SHORT_FLAGS.contains(c))
                {
                    return false;
                }
                if letters.contains('a') {
                    return true;
                }
                continue;
            }
            if in_chat || option != CHAT {
                return false;
            }
            in_chat = true;
        }
        false
    }
}
