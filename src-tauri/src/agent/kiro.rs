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

/// What conversation $1 is doing, by the last of the lines of its log that
/// say: a turn started, one ended, a question asked or answered. A line's
/// own type is the first key of its payload, which text inside a message
/// can't look like (its quotes are escaped). Its newest log: a folder reached
/// by two paths has two folders here.
const DOING: &str = r#"f=$(ls -t "$HOME"/.kiro/sessions/*/"$1"/messages.jsonl 2>/dev/null | sed -n 1p)
[ -n "$f" ] || exit 0
grep -o -E '"payload":\{"type":"(turn_start|turn_end|pending_interaction|interaction_resolved)"' "$f" |
  sed -n '$s/.*:"\(.*\)"/\1/p' | sed -n 's/^turn_start$/busy/p; s/^interaction_resolved$/busy/p; s/^pending_interaction$/waiting/p'"#;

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
/// It asks the look's own `still_under`, which passes on the lines `<id>
/// <pid> <parent>` whose process runs under that parent, `parent_of <pid>`,
/// and `words_of <pid>`, its command line's words with \037 after each, as
/// each system tells them. The leases are read by one grep, which goes on
/// past one let go of meanwhile (/dev/null: it names each line's file, were
/// there one lease only).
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
