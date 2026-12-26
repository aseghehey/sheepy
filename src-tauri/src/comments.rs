//! Comments on a file in the viewer: each document's are one append-only
//! JSONL file in ~/.sheepy/comments/ on the document's machine, outside
//! any repository, shared with the agent (which appends its replies by
//! hand). Sheepy appends the person's lines here, and only ever there: the
//! file's name is checked to be a hash and nothing else (no folders, no
//! "..", no other name), what's written is whole JSON objects, one per
//! line, added to the end, and a symbolic link in the file's place is
//! refused. On another machine the name and the lines are arguments to a
//! fixed script, never written into it. The window reads the file back
//! with read_file, as it reads the document.

use crate::hc;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

/// The folder, from the home folder.
pub const DIR: &str = ".sheepy/comments";

/// The most written at once: a few comments, never a file's worth (and
/// well under what one argument to another machine's shell can be).
pub const MAX: usize = 64_000;

/// A comments file's name: 16 lowercase hex digits (the document's path
/// hashed, lib/comments.js commentsName) and ".jsonl". Anything else is
/// refused, which keeps every write inside the folder.
pub fn valid_name(name: &str) -> bool {
    let Some(hash) = name.strip_suffix(".jsonl") else {
        return false;
    };
    hash.len() == 16
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The lines to append: each record as one line of JSON (a line break in
/// a comment is written as \n inside its string, so a record is always one
/// line). Records must be JSON objects; nothing, or too much, is refused.
pub fn lines_of(records: &[Value]) -> Result<String, String> {
    if records.is_empty() {
        return Err("nothing to add".into());
    }
    let mut out = String::new();
    for r in records {
        let obj: &Map<String, Value> = r.as_object().ok_or("a comment has to be a JSON object")?;
        let line = serde_json::to_string(obj).map_err(|e| e.to_string())?;
        out.push_str(&line);
        out.push('\n');
    }
    if out.len() > MAX {
        return Err(format!(
            "too much to add at once ({} KB; the limit is {} KB)",
            out.len() / 1000,
            MAX / 1000
        ));
    }
    Ok(out)
}

/// Appends `lines` to `name` in `home`/.sheepy/comments, making the folder
/// if it's not there (readable only by its owner, as the file is); the
/// file's full path.
pub fn append_here(home: &Path, name: &str, lines: &str) -> Result<PathBuf, String> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    if !valid_name(name) {
        return Err(format!("{name} isn't a comments file's name"));
    }
    let dir = home.join(crate::hc::local_in_dir(DIR).as_ref());
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(|e| format!("Sheepy can't make {}: {e}", dir.display()))?;
    let file = dir.join(name);
    // A link in the file's place could point anywhere: not followed.
    if let Ok(meta) = std::fs::symlink_metadata(&file)
        && !meta.file_type().is_file()
    {
        return Err(format!("{} isn't a plain file", file.display()));
    }
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(&file)
        .map_err(|e| format!("Sheepy can't write {}: {e}", file.display()))?;
    f.write_all(lines.as_bytes())
        .map_err(|e| format!("Sheepy can't write {}: {e}", file.display()))?;
    Ok(file)
}

/// The same on another machine: $1 the file's name (already checked),
/// $2 the lines. Prints the file's full path.
pub const APPEND: &str = r#"umask 077
d="$HOME/.sheepy/comments"
mkdir -p "$d" || exit 3
f="$d/$1"
if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then echo "$f isn't a plain file" >&2; exit 4; fi
printf '%s' "$2" >> "$f" || exit 5
printf '%s\n' "$f""#;

/// Appends `records` to the comments file `name` on `machine` (None: this
/// computer); the file's full path there.
pub async fn append(
    machine: Option<&str>,
    name: &str,
    records: &[Value],
) -> Result<String, String> {
    if !valid_name(name) {
        return Err(format!("{name} isn't a comments file's name"));
    }
    let lines = lines_of(records)?;
    match machine {
        None => {
            let home = hc::home().ok_or("no home folder")?;
            let name = name.to_string();
            tokio::task::spawn_blocking(move || append_here(&home, &name, &lines))
                .await
                .map_err(|e| e.to_string())?
                .map(|p| p.display().to_string())
        }
        Some(m) => {
            let out = hc::sh(Some(m), APPEND, &[name, &lines], 30)
                .await
                .map_err(|e| format!("Couldn't reach {m}: {e}"))?;
            if out.code != 0 {
                let why = out.stderr.trim();
                return Err(format!(
                    "couldn't save the comment on {m}: {}",
                    if why.is_empty() {
                        "the shell failed"
                    } else {
                        why
                    }
                ));
            }
            Ok(out.stdout.trim().to_string())
        }
    }
}

/// The person's name, as macOS has it for their account (`id -F`: the
/// full name), or None when there isn't one.
pub async fn user_name() -> Option<String> {
    let out = hc::output_local(
        hc::local_command("id")
            .arg("-F")
            .stdin(std::process::Stdio::null()),
    )
    .await
    .ok()?;
    if !out.status.success() {
        return None;
    }
    full_name(&out.stdout)
}

/// What `id -F` printed, as a name: one that's there, at most 80 characters.
fn full_name(printed: &[u8]) -> Option<String> {
    let name = String::from_utf8_lossy(printed).trim().to_string();
    (!name.is_empty() && name.chars().count() <= 80).then_some(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hc::fake::Herdr;
    use crate::hc::fake::answer::{Answer, Exec, Kind};
    use serde_json::json;

    #[test]
    fn only_a_hashed_name_is_a_comments_file() {
        assert!(valid_name("0123456789abcdef.jsonl"));
        for bad in [
            "",
            ".jsonl",
            "0123456789abcdef",
            "0123456789abcdef.json",
            "0123456789ABCDEF.jsonl",
            "0123456789abcde.jsonl",
            "0123456789abcdef0.jsonl",
            "../../.ssh/authorized_keys",
            "../0123456789abcdef.jsonl",
            "0123456789abcdef.jsonl/..",
            "/etc/0123456789abcdef.jsonl",
            "0123456789abcdeg.jsonl",
            "0123456789abcdef.jsonl\n",
            "01234567 9abcdef.jsonl",
            "0123456789abcdef.jsonl.jsonl",
        ] {
            assert!(!valid_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn records_are_whole_objects_one_per_line() {
        let lines = lines_of(&[
            json!({"t": "thread", "id": "c1", "quote": "two\nlines"}),
            json!({"t": "comment", "thread": "c1", "text": "a \"quoted\" word\n\nand more"}),
        ])
        .unwrap();
        let split: Vec<&str> = lines.split_terminator('\n').collect();
        assert_eq!(split.len(), 2, "{lines}");
        assert!(lines.ends_with('\n'));
        let back: Value = serde_json::from_str(split[1]).unwrap();
        assert_eq!(back["text"], "a \"quoted\" word\n\nand more");
        assert!(lines_of(&[]).is_err());
        assert!(lines_of(&[json!("just text")]).is_err());
        assert!(lines_of(&[json!([1, 2])]).is_err());
        assert!(lines_of(&[json!({"text": "x".repeat(MAX)})]).is_err());
    }

    #[test]
    fn lines_are_appended_inside_the_folder_only() {
        let home = crate::hc::fake::Folder::new();
        let name = "00000000000000aa.jsonl";
        let path = append_here(&home, name, "{\"a\":1}\n").unwrap();
        assert_eq!(path, home.join(".sheepy/comments").join(name));
        append_here(&home, name, "{\"a\":2}\n").unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "{\"a\":1}\n{\"a\":2}\n",
            "appended, never replaced"
        );
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "only its owner reads it: {mode:o}");
        assert!(append_here(&home, "../escape.jsonl", "{}\n").is_err());
        assert!(!home.join(".sheepy/escape.jsonl").exists());

        // A link in a comments file's place isn't followed.
        let target = home.join("elsewhere.txt");
        std::fs::write(&target, "keep\n").unwrap();
        let link = "00000000000000bb.jsonl";
        std::os::unix::fs::symlink(&target, home.join(".sheepy/comments").join(link)).unwrap();
        assert!(
            append_here(&home, link, "{}\n")
                .unwrap_err()
                .contains("isn't a plain file")
        );
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "keep\n");
    }

    #[test]
    fn a_folder_that_cant_be_made_is_said() {
        let home = crate::hc::fake::Folder::new();
        let file = home.join("file");
        std::fs::write(&file, "").unwrap();
        assert_eq!(
            append_here(&file, "00000000000000aa.jsonl", "{}\n").unwrap_err(),
            format!(
                "Sheepy can't make {}/.sheepy/comments: {}",
                file.display(),
                std::io::Error::from_raw_os_error(libc::ENOTDIR)
            )
        );
    }

    #[tokio::test]
    async fn a_bad_name_or_record_is_refused_before_anything_runs() {
        let home = crate::hc::fake::Home::new();
        let one = [json!({"text": "hi"})];
        for m in [None, Some("devdesk")] {
            assert!(append(m, "../x.jsonl", &one).await.is_err());
            assert!(append(m, "0123456789abcdef.jsonl", &[]).await.is_err());
        }
        assert!(!home.join(".sheepy").exists());
    }

    #[tokio::test]
    async fn comments_here_go_to_the_home_folder() {
        let home = crate::hc::fake::Home::new();
        let name = "0123456789abcdef.jsonl";
        let records = [
            json!({"t": "thread", "id": "c1"}),
            json!({"t": "comment", "text": "hi"}),
        ];
        let path = append(None, name, &records).await.unwrap();
        let file = home.join(".sheepy/comments").join(name);
        assert_eq!(path, file.to_str().unwrap());
        let lines = "{\"id\":\"c1\",\"t\":\"thread\"}\n{\"t\":\"comment\",\"text\":\"hi\"}\n";
        assert_eq!(std::fs::read_to_string(&file).unwrap(), lines);
        append(None, name, &[json!({"a": 2})]).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            format!("{lines}{{\"a\":2}}\n")
        );
    }

    #[tokio::test]
    async fn comments_on_another_machine_are_appended_there() {
        let herdr = Herdr::machine("");
        let home = herdr.home();
        let name = "00000000000000ff.jsonl";
        let records = [json!({"text": "it's \"$(x)\""})];
        let path = append(Some("vps"), name, &records).await.unwrap();
        assert_eq!(path, format!("{}/.sheepy/comments/{name}", home.display()));
        let lines = "{\"text\":\"it's \\\"$(x)\\\"\"}\n";
        assert_eq!(std::fs::read_to_string(&path).unwrap(), lines);
        // The name and the lines are arguments, the script as it is.
        assert_eq!(
            herdr.calls(),
            [[
                "exec",
                "--json",
                "--on",
                "vps",
                "--timeout",
                "30",
                "--",
                "sh",
                "-c",
                APPEND,
                "sh",
                name,
                lines
            ]]
        );

        let link = "000000000000aaaa.jsonl";
        std::os::unix::fs::symlink(
            home.join("elsewhere"),
            home.join(".sheepy/comments").join(link),
        )
        .unwrap();
        assert_eq!(
            append(Some("vps"), link, &records).await.unwrap_err(),
            format!(
                "couldn't save the comment on vps: {}/.sheepy/comments/{link} isn't a plain file",
                home.display()
            )
        );
        assert!(!home.join("elsewhere").exists());
    }

    #[tokio::test]
    async fn a_machine_that_cant_take_the_comment_says_why() {
        let one = [json!({"text": "hi"})];
        let name = "0123456789abcdef.jsonl";
        {
            // The shell there failing without a word (APPEND's own exit 5).
            let _herdr = Herdr::answering(&Exec::exited(5, "", "").answer());
            assert_eq!(
                append(Some("vps"), name, &one).await.unwrap_err(),
                "couldn't save the comment on vps: the shell failed"
            );
        }
        {
            let _herdr = Herdr::answering(&Answer::error(
                Kind::MachineUnknown,
                "unknown machine \"vps\"",
                "no machines yet: hc machine add <ssh-target>",
            ));
            assert_eq!(
                append(Some("vps"), name, &one).await.unwrap_err(),
                "Couldn't reach vps: unknown machine \"vps\"; no machines yet: hc machine add \
                 <ssh-target>"
            );
        }
    }

    #[tokio::test]
    async fn the_persons_name_is_macoss_full_name_for_the_account() {
        let _home = crate::hc::fake::Home::new();
        let name = user_name().await;
        if cfg!(target_os = "macos") {
            // The account's own name, from the directory, not the home.
            let id = crate::hc::fake::command("id").arg("-F").output().unwrap();
            assert_eq!(name, full_name(&id.stdout));
        } else {
            assert_eq!(name, None, "GNU id has no -F: no name");
        }
    }

    #[test]
    fn a_full_name_is_one_thats_there_and_not_too_long() {
        assert_eq!(full_name(b"Ana Lima\n").as_deref(), Some("Ana Lima"));
        assert_eq!(full_name("Zoë Ó\n".as_bytes()).as_deref(), Some("Zoë Ó"));
        assert_eq!(full_name(b"  \n"), None);
        assert_eq!(
            full_name("é".repeat(80).as_bytes()).map(|n| n.chars().count()),
            Some(80)
        );
        assert_eq!(full_name("é".repeat(81).as_bytes()), None);
    }

    /// APPEND, run by this computer's shell in the fake home: what another
    /// machine would do.
    fn run_script(name: &str, lines: &str) -> std::process::Output {
        crate::hc::fake::command("sh")
            .args(["-c", APPEND, "sh", name, lines])
            .output()
            .unwrap()
    }

    #[test]
    fn the_script_for_another_machine_appends_the_same() {
        let home = crate::hc::fake::Home::new();
        let name = "00000000000000cc.jsonl";
        // Quotes, $(…) and backticks in a comment are only its words.
        let odd = "{\"text\":\"it's $(touch pwned) `id` \\\"x\\\"\"}\n";
        let out = run_script(name, odd);
        assert!(out.status.success(), "{out:?}");
        let path = home.join(".sheepy/comments").join(name);
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            path.to_str().unwrap()
        );
        run_script(name, "{\"a\":2}\n");
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            format!("{odd}{{\"a\":2}}\n")
        );
        assert!(!home.join("pwned").exists());
        assert!(!std::path::Path::new("pwned").exists());

        let target = home.join("elsewhere.txt");
        std::fs::write(&target, "keep\n").unwrap();
        let link = "00000000000000dd.jsonl";
        std::os::unix::fs::symlink(&target, home.join(".sheepy/comments").join(link)).unwrap();
        let out = run_script(link, "{}\n");
        assert_eq!(out.status.code(), Some(4));
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "keep\n");
    }
}
