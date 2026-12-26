//! The agents' own settings files, on any machine Sheepy reaches: Claude
//! Code's ~/.claude/settings.json and Codex's ~/.codex/config.toml. Read as
//! text; written only after checking they still parse (a broken config would
//! stop the agent from starting), with a backup beside the file, and swapped
//! in whole.

use crate::hc;
use serde_json::{Value, json};

/// The file for an agent, from the home folder.
fn file_of(agent: &str) -> Result<&'static str, String> {
    match agent {
        "claude" => Ok(".claude/settings.json"),
        "codex" => Ok(".codex/config.toml"),
        other => Err(format!("Sheepy doesn't edit {other}'s settings")),
    }
}

/// Whether `text` is a valid settings file for `agent`: an error to show if not.
pub fn check(agent: &str, text: &str) -> Result<(), String> {
    match agent {
        "claude" => {
            if text.trim().is_empty() {
                return Ok(());
            }
            match serde_json::from_str::<Value>(text) {
                Ok(Value::Object(_)) => Ok(()),
                Ok(_) => Err("settings.json has to be a JSON object ({ … })".into()),
                Err(e) => Err(format!("not valid JSON: {e}")),
            }
        }
        "codex" => text.parse::<toml::Table>().map(|_| ()).map_err(|e| {
            format!(
                "not valid TOML: {}",
                e.to_string().lines().next().unwrap_or("").trim()
            )
        }),
        other => Err(format!("Sheepy doesn't edit {other}'s settings")),
    }
}

/// Prints $1 (from home) in full, "yes" and the file, or "no" when it isn't there.
const READ: &str = r#"f="$HOME/$1"; printf '%s\n' "$f"; if [ -f "$f" ]; then echo yes; cat "$f"; else echo no; fi"#;

/// Reads the file: { path, text, exists }.
pub async fn read(machine: Option<&str>, agent: &str) -> Result<Value, String> {
    let rel = file_of(agent)?;
    let out = hc::sh_read(machine, READ, &[rel], 30).await?;
    if out.code != 0 {
        return Err(out.stderr.trim().to_string());
    }
    let mut lines = out.stdout.splitn(3, '\n');
    let path = lines.next().unwrap_or("").to_string();
    let exists = lines.next() == Some("yes");
    let text = lines.next().unwrap_or("").to_string();
    Ok(json!({ "path": path, "text": text, "exists": exists }))
}

/// Writes $1 (from home) with the new text, from $2 (here) or stdin
/// (another machine), and prints $1's path. A link (a dotfiles setup) stays
/// a link: the file it leads to is written, and one that leads to a folder
/// is refused. The old text is kept beside $1 as <file>.sheepy-backup and
/// the new one is swapped in whole, each with the old file's mode less
/// writing by others (`stat -L`: the file's, not a link's 777), and only
/// its owner's for a new one. Both are written to a file `mktemp` makes new
/// (0600) in the folder they go to, then moved over the name: never through
/// a name someone else could have made first (a link leads to a shared
/// folder), and a read-only backup is replaced, not written into. A folder
/// that can't be made is said in Sheepy's words, naming it: mkdir's own
/// differ between systems, and some name nothing. GNU's stat first: its
/// `-f` is the file system's status, which prints and fails, while the
/// BSDs' `-c` prints nothing.
const WRITE: &str = r#"umask 077
o="$HOME/$1"; f=$o; n=0
while [ -L "$f" ] && [ "$n" -lt 40 ]; do
  l=$(readlink "$f") || exit 1
  case $l in /*) f=$l ;; *) f=$(dirname "$f")/$l ;; esac
  n=$((n + 1))
done
[ -d "$f" ] && { echo "$f is a folder, not a file" >&2; exit 1; }
d=$(dirname "$f")
mkdir -p "$d" 2>/dev/null || { echo "can't make the folder $d" >&2; exit 1; }
t=; b=
trap 'rm -f "$t" "$b"' EXIT
m=
if [ -f "$f" ]; then
  m=$(stat -L -c %a "$f" 2>/dev/null || stat -L -f %Lp "$f")
  b=$(mktemp "$o.sheepy-XXXXXX" 2>/dev/null) && cp "$f" "$b" 2>/dev/null &&
    chmod "$m" "$b" && chmod go-w "$b" && mv -f "$b" "$o.sheepy-backup" ||
    { echo "can't keep a backup of $f" >&2; exit 1; }
  b=
fi
t=$(mktemp "$f.sheepy-XXXXXX" 2>/dev/null) || { echo "can't make a new file beside $f" >&2; exit 1; }
if [ "$#" -ge 2 ]; then printf '%s' "$2" > "$t"; else cat > "$t"; fi || exit 1
if [ -n "$m" ]; then chmod "$m" "$t"; fi
chmod go-w "$t" && mv -f "$t" "$f" && t= && echo "$o""#;

/// Writes the file after checking it, keeping the old one as
/// <file>.sheepy-backup (the last one only).
pub async fn write(machine: Option<&str>, agent: &str, text: &str) -> Result<String, String> {
    check(agent, text)?;
    let rel = file_of(agent)?;
    let script = WRITE;
    let written = match machine {
        None => {
            let out = hc::sh(None, script, &[rel, text], 30).await?;
            if out.code != 0 {
                return Err(format!("couldn't save it: {}", out.stderr.trim()));
            }
            out.stdout.trim().to_string()
        }
        Some(m) => {
            let code =
                hc::exec_with_input(m, &["sh", "-c", script, "sh", rel], text.as_bytes(), 30)
                    .await?;
            if code != 0 {
                return Err(format!("couldn't save it on {m}"));
            }
            format!("~/{rel}")
        }
    };
    log::info!(
        "saved {agent} settings on {}: {written}",
        machine.unwrap_or("this computer")
    );
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hc::fake;
    use crate::hc::fake::answer::{Answer, Exec, Kind};
    use std::os::unix::fs::PermissionsExt;

    /// The call herdr-core gets for `script` on vps (`exec` and `-i` or
    /// `--json`), with `rel` as its $1.
    fn call(mode: &str, script: &str, rel: &str) -> Vec<String> {
        let mut argv = vec!["exec", mode, "--on", "vps", "--timeout", "30", "--"];
        argv.extend(["sh", "-c", script, "sh", rel]);
        argv.into_iter().map(String::from).collect()
    }

    #[tokio::test]
    async fn settings_on_another_machine_are_read_there() {
        let herdr = fake::Herdr::machine("");
        let home = herdr.home();
        let path = format!("{}/.claude/settings.json", home.display());
        assert_eq!(
            read(Some("vps"), "claude").await.unwrap(),
            json!({ "path": path, "text": "", "exists": false })
        );
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let text = "{\n  \"model\": \"opus\"\n}\n";
        std::fs::write(home.join(".claude/settings.json"), text).unwrap();
        assert_eq!(
            read(Some("vps"), "claude").await.unwrap(),
            json!({ "path": path, "text": text, "exists": true })
        );
        let read_it = call("--json", READ, ".claude/settings.json");
        assert_eq!(herdr.calls(), [read_it.clone(), read_it]);
        assert_eq!(
            read(Some("vps"), "kiro").await.unwrap_err(),
            "Sheepy doesn't edit kiro's settings"
        );
        assert_eq!(herdr.calls().len(), 2, "nothing runs for another agent");
    }

    #[tokio::test]
    async fn settings_here_are_read_from_the_home_folder() {
        let home = fake::Home::new();
        let path = home.join(".codex/config.toml");
        assert_eq!(
            read(None, "codex").await.unwrap(),
            json!({ "path": path, "text": "", "exists": false })
        );
        home.write(".codex/config.toml", "model = \"a\"\n");
        assert_eq!(
            read(None, "codex").await.unwrap(),
            json!({ "path": path, "text": "model = \"a\"\n", "exists": true })
        );
    }

    #[tokio::test]
    async fn reading_says_why_it_couldnt() {
        {
            // The shell there failing, with its own exit code and words.
            let _herdr =
                fake::Herdr::answering(&Exec::exited(2, "", "sh: 1: cannot fork\n").answer());
            assert_eq!(
                read(Some("vps"), "codex").await.unwrap_err(),
                "sh: 1: cannot fork"
            );
        }
        {
            let _herdr = fake::Herdr::answering(&Answer::error(
                Kind::MachineUnknown,
                "unknown machine \"vps\"",
                "no machines yet: hc machine add <ssh-target>",
            ));
            assert_eq!(
                read(Some("vps"), "codex").await.unwrap_err(),
                "unknown machine \"vps\"; no machines yet: hc machine add <ssh-target>"
            );
        }
    }

    #[tokio::test]
    async fn saving_on_another_machine_keeps_a_backup_and_the_files_mode() {
        let herdr = fake::Herdr::machine("");
        let home = herdr.home();
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        let file = home.join(".codex/config.toml");
        std::fs::write(&file, "model = \"a\"\n").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            write(Some("vps"), "codex", "model = \"b\"\n")
                .await
                .unwrap(),
            "~/.codex/config.toml"
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "model = \"b\"\n");
        assert_eq!(
            std::fs::read_to_string(home.join(".codex/config.toml.sheepy-backup")).unwrap(),
            "model = \"a\"\n"
        );
        let mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "only its owner reads it, as before");
        assert!(!home.join(".codex/config.toml.sheepy-new").exists());
        // Not there yet: made, with its folder, and nothing to back up.
        assert_eq!(
            write(Some("vps"), "claude", "{}").await.unwrap(),
            "~/.claude/settings.json"
        );
        assert_eq!(
            std::fs::read_to_string(home.join(".claude/settings.json")).unwrap(),
            "{}"
        );
        assert!(!home.join(".claude/settings.json.sheepy-backup").exists());
        assert_eq!(
            herdr.calls(),
            [
                call("-i", WRITE, ".codex/config.toml"),
                call("-i", WRITE, ".claude/settings.json"),
            ]
        );
        assert_eq!(herdr.stdin(0).as_deref(), Some(&b"model = \"b\"\n"[..]));
        assert_eq!(herdr.stdin(1).as_deref(), Some(&b"{}"[..]));
    }

    #[tokio::test]
    async fn saving_what_fails_there_or_wouldnt_parse_says_so() {
        // exec -i ends with the program's own exit code (herdr-core exec
        // --help: "exactly what it wrote, and its exit code").
        let herdr = fake::Herdr::answering(&Exec::exited(1, "", "").raw());
        assert_eq!(
            write(Some("vps"), "claude", "{}").await.unwrap_err(),
            "couldn't save it on vps"
        );
        assert_eq!(
            write(Some("vps"), "claude", "[1]").await.unwrap_err(),
            "settings.json has to be a JSON object ({ … })"
        );
        assert_eq!(
            write(Some("vps"), "kiro", "{}").await.unwrap_err(),
            "Sheepy doesn't edit kiro's settings"
        );
        assert_eq!(
            herdr.calls(),
            [call("-i", WRITE, ".claude/settings.json")],
            "one call: only what parses is sent"
        );
    }

    #[test]
    fn settings_are_checked_before_saving() {
        assert!(
            check(
                "claude",
                r#"{"model": "opus", "permissions": {"defaultMode": "plan"}}"#
            )
            .is_ok()
        );
        assert!(check("claude", "").is_ok(), "an empty file is no settings");
        assert!(
            check("claude", r#"{"model": "opus",}"#)
                .unwrap_err()
                .starts_with("not valid JSON")
        );
        assert!(check("claude", "[1, 2]").unwrap_err().contains("object"));
        assert!(
            check(
                "codex",
                "model = \"openai.gpt-5.6-sol\"\n[model_providers.x]\nname = \"x\"\n"
            )
            .is_ok()
        );
        assert!(
            check("codex", "model = openai\n")
                .unwrap_err()
                .starts_with("not valid TOML")
        );
        assert!(check("kiro", "{}").is_err());
    }

    fn mode_of(path: &std::path::Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o7777
    }

    fn set_mode(path: &std::path::Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[tokio::test]
    async fn a_saved_file_is_never_looser_than_it_was_nor_writable_by_others() {
        let home = fake::Home::new();
        let codex = home.write(".codex/config.toml", "model = \"a\"\n");
        set_mode(&codex, 0o666);
        let claude = home.write(".claude/settings.json", "{}");
        set_mode(&claude, 0o640);
        write(None, "codex", "model = \"b\"\n").await.unwrap();
        write(None, "claude", "{\"a\": 1}").await.unwrap();
        assert_eq!(mode_of(&codex), 0o644, "no longer writable by others");
        assert_eq!(mode_of(&claude), 0o640, "as it was");
        // One that wasn't there: only its owner's.
        std::fs::remove_file(&codex).unwrap();
        write(None, "codex", "model = \"c\"\n").await.unwrap();
        assert_eq!(mode_of(&codex), 0o600);
    }

    #[tokio::test]
    async fn saving_through_a_link_writes_the_file_it_leads_to_with_its_mode() {
        let home = fake::Home::new();
        // A dotfiles setup: ~/.claude/settings.json links to the repository's
        // file (relatively), ~/.codex/config.toml to a link (absolutely)
        // that leads to another.
        let claude = home.write("dotfiles/claude.json", "{\"old\": 1}");
        set_mode(&claude, 0o600);
        let codex = home.write("dotfiles/codex.toml", "model = \"a\"\n");
        set_mode(&codex, 0o664);
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        let claude_link = home.join(".claude/settings.json");
        std::os::unix::fs::symlink("../dotfiles/claude.json", &claude_link).unwrap();
        std::os::unix::fs::symlink("codex.toml", home.join("dotfiles/codex-current")).unwrap();
        let codex_link = home.join(".codex/config.toml");
        std::os::unix::fs::symlink(home.join("dotfiles/codex-current"), &codex_link).unwrap();

        assert_eq!(
            write(None, "claude", "{\"new\": 2}").await.unwrap(),
            claude_link.to_str().unwrap()
        );
        assert_eq!(
            std::fs::read_link(&claude_link).unwrap(),
            std::path::Path::new("../dotfiles/claude.json"),
            "still the link"
        );
        assert_eq!(std::fs::read_to_string(&claude).unwrap(), "{\"new\": 2}");
        assert_eq!(mode_of(&claude), 0o600, "the file's mode, not the link's");
        // The backup is beside the link, not in the repository.
        assert_eq!(
            std::fs::read_to_string(home.join(".claude/settings.json.sheepy-backup")).unwrap(),
            "{\"old\": 1}"
        );

        write(None, "codex", "model = \"b\"\n").await.unwrap();
        assert_eq!(
            std::fs::read_link(&codex_link).unwrap(),
            home.join("dotfiles/codex-current")
        );
        assert_eq!(
            std::fs::read_link(home.join("dotfiles/codex-current")).unwrap(),
            std::path::Path::new("codex.toml")
        );
        assert_eq!(std::fs::read_to_string(&codex).unwrap(), "model = \"b\"\n");
        assert_eq!(mode_of(&codex), 0o644, "as it was, less others' writing");
        let mut left: Vec<String> = std::fs::read_dir(home.join("dotfiles"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(left, ["claude.json", "codex-current", "codex.toml"]);
    }

    #[tokio::test]
    async fn saving_on_another_machine_through_a_link_keeps_it() {
        let herdr = fake::Herdr::machine("");
        let home = herdr.home();
        std::fs::create_dir_all(home.join("dotfiles")).unwrap();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let file = home.join("dotfiles/claude.json");
        std::fs::write(&file, "{}").unwrap();
        set_mode(&file, 0o600);
        let link = home.join(".claude/settings.json");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert_eq!(
            write(Some("vps"), "claude", "{\"a\": 1}").await.unwrap(),
            "~/.claude/settings.json"
        );
        assert_eq!(std::fs::read_link(&link).unwrap(), file);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{\"a\": 1}");
        assert_eq!(mode_of(&file), 0o600);
        let backup = home.join(".claude/settings.json.sheepy-backup");
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), "{}");
        assert_eq!(mode_of(&backup), 0o600);
    }

    /// The names in `dir`, sorted.
    fn names_in(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    /// The new text is written to a file made new for it, never through a
    /// name someone could have made first beside the file (in a shared
    /// folder a link leads to, another account's file or link).
    #[tokio::test]
    async fn the_new_text_never_goes_through_a_name_made_before() {
        let home = fake::Home::new();
        let shared = home.join("shared");
        let file = home.write("shared/claude.json", "{}");
        set_mode(&file, 0o600);
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::os::unix::fs::symlink(&file, home.join(".claude/settings.json")).unwrap();
        // Planted where the old script wrote: a file anyone can read, and a
        // link to the person's shell startup file.
        let planted = home.write("shared/claude.json.sheepy-new", "planted");
        set_mode(&planted, 0o666);
        let profile = home.write(".profile", "export A=1\n");
        std::os::unix::fs::symlink(&profile, shared.join("claude.json.sheepy-tmp")).unwrap();
        write(None, "claude", "{\"env\": {\"TOKEN\": \"s3cret\"}}")
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "{\"env\": {\"TOKEN\": \"s3cret\"}}"
        );
        assert_eq!(std::fs::read_to_string(&planted).unwrap(), "planted");
        assert_eq!(std::fs::read_to_string(&profile).unwrap(), "export A=1\n");
        // Nothing left over, beside the file or beside the link.
        assert_eq!(
            names_in(&shared),
            [
                "claude.json",
                "claude.json.sheepy-new",
                "claude.json.sheepy-tmp"
            ]
        );
        assert_eq!(
            names_in(&home.join(".claude")),
            ["settings.json", "settings.json.sheepy-backup"]
        );
    }

    /// The new file is made beside the file it replaces, not beside the
    /// link: a dotfiles tool may keep the link's folder read-only. (Root
    /// writes any folder, so this tells only when not run as root, as CI
    /// isn't.)
    #[tokio::test]
    async fn a_link_in_a_folder_that_cant_be_written_is_saved_through() {
        let home = fake::Home::new();
        let links = home.join(".claude");
        std::fs::create_dir_all(home.join("dotfiles")).unwrap();
        std::fs::create_dir_all(&links).unwrap();
        std::os::unix::fs::symlink("../dotfiles/claude.json", links.join("settings.json")).unwrap();
        set_mode(&links, 0o500);
        let saved = write(None, "claude", "{}").await;
        set_mode(&links, 0o700);
        assert_eq!(
            saved.unwrap(),
            format!("{}/.claude/settings.json", home.display())
        );
        assert_eq!(
            std::fs::read_to_string(home.join("dotfiles/claude.json")).unwrap(),
            "{}"
        );
        assert_eq!(names_in(&links), ["settings.json"]);
        assert_eq!(names_in(&home.join("dotfiles")), ["claude.json"]);
    }

    #[tokio::test]
    async fn the_backup_is_never_writable_by_others_and_keeps_up() {
        let home = fake::Home::new();
        let file = home.write(".claude/settings.json", "{\"v\": 1}");
        set_mode(&file, 0o666);
        let backup = home.join(".claude/settings.json.sheepy-backup");
        write(None, "claude", "{\"v\": 2}").await.unwrap();
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), "{\"v\": 1}");
        assert_eq!(
            mode_of(&backup),
            0o644,
            "as the file was, less others' writing"
        );
        // A read-only file (kept so on purpose): its backup is read-only
        // too, and still the last text after each save.
        set_mode(&file, 0o400);
        write(None, "claude", "{\"v\": 3}").await.unwrap();
        assert_eq!(mode_of(&file), 0o400);
        assert_eq!(mode_of(&backup), 0o400);
        write(None, "claude", "{\"v\": 4}").await.unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{\"v\": 4}");
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), "{\"v\": 3}");
    }

    #[tokio::test]
    async fn a_settings_path_that_is_a_folder_isnt_saved_into() {
        let home = fake::Home::new();
        std::fs::create_dir_all(home.join(".claude/settings.json")).unwrap();
        assert_eq!(
            write(None, "claude", "{}").await.unwrap_err(),
            format!(
                "couldn't save it: {}/.claude/settings.json is a folder, not a file",
                home.display()
            )
        );
        assert!(names_in(&home.join(".claude/settings.json")).is_empty());
        // A link to a folder: the folder is named.
        std::fs::create_dir_all(home.join("dotfiles/codex-dir")).unwrap();
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::os::unix::fs::symlink("../dotfiles/codex-dir", home.join(".codex/config.toml"))
            .unwrap();
        assert_eq!(
            write(None, "codex", "model = \"a\"\n").await.unwrap_err(),
            format!(
                "couldn't save it: {}/.codex/../dotfiles/codex-dir is a folder, not a file",
                home.display()
            )
        );
        assert!(names_in(&home.join("dotfiles/codex-dir")).is_empty());
        assert_eq!(names_in(&home.join(".codex")), ["config.toml"]);
    }

    #[tokio::test]
    async fn saving_keeps_a_backup_and_refuses_what_wouldnt_parse() {
        let home = crate::hc::fake::Home::new();
        home.write(".codex/config.toml", "model = \"a\"\n");
        let saved = write(None, "codex", "model = \"b\"\n").await.unwrap();
        assert_eq!(saved, home.join(".codex/config.toml").to_str().unwrap());
        assert_eq!(
            std::fs::read_to_string(home.join(".codex/config.toml")).unwrap(),
            "model = \"b\"\n"
        );
        assert_eq!(
            std::fs::read_to_string(home.join(".codex/config.toml.sheepy-backup")).unwrap(),
            "model = \"a\"\n"
        );
        assert!(!home.join(".codex/config.toml.sheepy-new").exists());
        // What wouldn't parse never reaches the file.
        assert!(write(None, "codex", "model = \n").await.is_err());
        assert_eq!(
            std::fs::read_to_string(home.join(".codex/config.toml")).unwrap(),
            "model = \"b\"\n"
        );
    }

    #[tokio::test]
    async fn saving_here_where_its_folder_cant_be_made_says_why() {
        let home = fake::Home::new();
        home.write(".claude", "a file where the folder goes");
        assert_eq!(
            write(None, "claude", "{}").await.unwrap_err(),
            format!(
                "couldn't save it: can't make the folder {}/.claude",
                home.display()
            )
        );
        assert_eq!(
            std::fs::read_to_string(home.join(".claude")).unwrap(),
            "a file where the folder goes"
        );
    }
}
