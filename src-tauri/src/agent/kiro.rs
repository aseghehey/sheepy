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
/// Its options followed by a value (`kiro-cli --help`, `kiro-cli chat --help`).
const TAKES_VALUE: [&str; 8] = [
    "--repo",
    "--resume-id",
    "--agent",
    "--model",
    "--effort",
    "--trust-tools",
    "--agent-engine",
    "--mode",
];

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
/// like (its quotes are escaped). Its newest log: a folder reached by two
/// paths has two folders here.
///
/// A v2 session's log has messages only: the person's (`Prompt`), its own
/// (`AssistantMessage`) and its tools' results (`ToolResults`), a line's
/// kind its second key. A last one of the person's, of results, or its own
/// with a tool call in it is a turn that goes on, unless one ended since:
/// Kiro writes the session's own file as each turn ends (stopped, refused,
/// failed: those write no reply), and while none runs it has no
/// `user_turn_start_request`. Whether it waits for the person to answer a
/// question can't be told from its files: it's working then.
const DOING: &str = r#"case $1 in
sess_*)
  f=$(ls -t "$HOME"/.kiro/sessions/*/"$1"/messages.jsonl 2>/dev/null | sed -n 1p)
  [ -n "$f" ] || exit 0
  grep -o -E '"payload":\{"type":"(turn_start|turn_end|pending_interaction|interaction_resolved)"' "$f" |
    sed -n '$s/.*:"\(.*\)"/\1/p' | sed -n 's/^turn_start$/busy/p; s/^interaction_resolved$/busy/p; s/^pending_interaction$/waiting/p' ;;
*)
  f=$HOME/.kiro/sessions/cli/$1.jsonl
  j=$HOME/.kiro/sessions/cli/$1.json
  [ -s "$f" ] || exit 0
  last=$(tail -n 1 "$f")
  case $last in
  '{"version":"'*'","kind":"AssistantMessage",'*'"kind":"toolUse"'*) ;;
  '{"version":"'*'","kind":"Prompt",'* | '{"version":"'*'","kind":"ToolResults",'*) ;;
  *) exit 0 ;;
  esac
  if [ -n "$(find "$j" -newer "$f" 2>/dev/null)" ] && grep -q '"user_turn_start_request": *null' "$j"; then
    exit 0
  fi
  echo busy ;;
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
/// It asks the look's own `still_under`, which passes on the lines `<id>
/// <pid> <parent>` whose process runs under that parent, `parent_of <pid>`,
/// `words_of <pid>`, its command line's words with \037 after each, as each
/// system tells them, and `younger <pid> <file>`, whether that process
/// started after the file was last written (false when it can't be told).
/// The leases and locks are read by a grep each, which goes on past one let
/// go of meanwhile (/dev/null: it names each line's file, were there one
/// only).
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
"#
    };
}
pub(crate) use kiro_leases;

impl Behaviour for Kiro {
    fn start_flags(&self) -> Vec<String> {
        vec![CHAT.into()]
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
    /// with begins: that may say `-a` too. An option it isn't known to take
    /// a value for ends them as well: then its chat asks, the safe side.
    fn trusts_all(&self, args: &[&str]) -> bool {
        let mut in_chat = false;
        // Its options come after its own name, which isn't the first word
        // when it's a script: its interpreter is (`/bin/sh …/kiro-cli chat`).
        let is_its_name = |a: &&&str| matches!(super::file_name(a), "kiro-cli" | "kiro-cli-chat");
        let mut options = args.iter().skip_while(|a| !is_its_name(a)).skip(1);
        while let Some(&option) = options.next() {
            let short = option.starts_with('-') && !option.starts_with("--");
            if option == "--trust-all-tools" || (short && option.contains('a')) {
                return true;
            }
            if !option.starts_with('-') {
                if in_chat || option != CHAT {
                    return false;
                }
                in_chat = true;
            }
            if TAKES_VALUE.contains(&option) {
                options.next();
            }
        }
        false
    }
}
