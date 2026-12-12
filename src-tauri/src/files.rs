//! Files an agent points to, read for the viewer beside the conversation:
//! on this computer straight from the disk, on another machine through
//! herdr-core (the path passed as an argument, never written into the
//! script). Regular files only, at most MAX bytes, and text (UTF-8 without
//! NUL bytes) unless an image's bytes are asked for. A file that hasn't
//! changed since the window last read it (same size and modification time)
//! isn't sent again, so it can be looked at every few seconds.

use crate::hc;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::time::UNIX_EPOCH;

/// The largest file shown.
pub const MAX: u64 = 4_000_000;

/// What the window has of a file already: its size and modification time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct Known {
    pub size: u64,
    pub mtime: i64,
}

/// A file as read: its full path, size, modification time (milliseconds
/// since 1970) and its text, or `data` (base64) when its bytes were asked
/// for. Neither when it hasn't changed since `Known`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileRead {
    pub path: String,
    pub size: u64,
    pub mtime: i64,
    pub text: Option<String>,
    pub data: Option<String>,
}

/// A path from the home folder ("~", "~/…") as a full one; a full path as it
/// is. Anything else (a relative path, "~someone/…") can't be read.
pub fn expand(path: &str, home: Option<&str>) -> Result<String, String> {
    let path = path.trim_end_matches('\n');
    if path.starts_with('/') {
        return Ok(path.to_string());
    }
    let rest = if path == "~" {
        ""
    } else if let Some(rest) = path.strip_prefix("~/") {
        rest
    } else {
        return Err(format!("{path} isn't a full path"));
    };
    let home = home
        .filter(|h| !h.is_empty())
        .ok_or("no home folder to find ~ in")?;
    let home = home.trim_end_matches('/');
    Ok(if rest.is_empty() {
        home.to_string()
    } else {
        format!("{home}/{rest}")
    })
}

/// A size as a person reads it, as the window writes it.
fn size_text(n: u64) -> String {
    if n < 1000 {
        format!("{n} bytes")
    } else if n < 10_000 {
        format!("{:.1} KB", n as f64 / 1000.0)
    } else if n < 1_000_000 {
        format!("{:.0} KB", n as f64 / 1000.0)
    } else {
        format!("{:.1} MB", n as f64 / 1_000_000.0)
    }
}

fn name_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn too_big(path: &str, size: u64) -> String {
    format!(
        "{} is {}: too big to show here (the limit is {} MB)",
        name_of(path),
        size_text(size),
        MAX / 1_000_000
    )
}

fn where_(on: Option<&str>) -> String {
    on.map(|m| format!(" on {m}")).unwrap_or_default()
}

/// A file's bytes as text: UTF-8 (a byte-order mark left out) without NUL
/// bytes, which only a binary file has.
pub fn as_text(bytes: Vec<u8>) -> Option<String> {
    if bytes.contains(&0) {
        return None;
    }
    let s = String::from_utf8(bytes).ok()?;
    Some(s.strip_prefix('\u{feff}').map(str::to_string).unwrap_or(s))
}

/// What's sent back for a file's bytes: its text, or the bytes as base64.
fn finish(
    path: String,
    size: u64,
    mtime: i64,
    bytes: Vec<u8>,
    binary: bool,
) -> Result<FileRead, String> {
    if bytes.len() as u64 > MAX {
        return Err(too_big(&path, bytes.len() as u64));
    }
    let (text, data) = if binary {
        (
            None,
            Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
        )
    } else {
        let text = as_text(bytes).ok_or_else(|| format!("{} isn't a text file", name_of(&path)))?;
        (Some(text), None)
    };
    Ok(FileRead {
        path,
        size,
        mtime,
        text,
        data,
    })
}

/// Reads a file on this computer.
pub async fn read_here(path: &str, known: Option<Known>, binary: bool) -> Result<FileRead, String> {
    let full = expand(path, std::env::var("HOME").ok().as_deref())?;
    let meta = match tokio::fs::metadata(&full).await {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("There's no file at {full}"));
        }
        Err(e) => return Err(format!("Sheepy can't read {full}: {e}")),
    };
    if !meta.is_file() {
        return Err(format!("{full} isn't a file"));
    }
    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    if known == Some(Known { size, mtime }) {
        return Ok(FileRead {
            path: full,
            size,
            mtime,
            text: None,
            data: None,
        });
    }
    if size > MAX {
        return Err(too_big(&full, size));
    }
    let bytes = tokio::fs::read(&full)
        .await
        .map_err(|e| format!("Sheepy can't read {full}: {e}"))?;
    finish(full, size, mtime, bytes, binary)
}

/// Reads $1 on a machine: its full path on the first line, then what it is
/// (missing, notfile, unreadable), else its size and modification time
/// (seconds), then "same" when that's $2, "big" when it's over $3 bytes,
/// or "bytes" and the file as base64. GNU's stat, else the BSDs' (a Mac).
const READ: &str = r#"f=$1
case $f in "~") f=$HOME ;; "~/"*) f="$HOME/${f#"~/"}" ;; esac
printf '%s\n' "$f"
if [ ! -e "$f" ]; then echo missing; exit 0; fi
if [ ! -f "$f" ]; then echo notfile; exit 0; fi
if [ ! -r "$f" ]; then echo unreadable; exit 0; fi
s=$(stat -c '%s %Y' "$f" 2>/dev/null || stat -f '%z %m' "$f" 2>/dev/null) || { echo unreadable; exit 0; }
echo "$s"
if [ "$s" = "$2" ]; then echo same; exit 0; fi
if [ "${s%% *}" -gt "$3" ]; then echo big; exit 0; fi
echo bytes
base64 < "$f""#;

/// What READ printed, as a file read (or the problem, said plainly).
pub fn from_read(out: &str, on: Option<&str>, binary: bool) -> Result<FileRead, String> {
    let mut lines = out.splitn(4, '\n');
    let path = lines.next().unwrap_or("").to_string();
    let at = where_(on);
    let stat = match lines.next().unwrap_or("") {
        "missing" => return Err(format!("There's no file at {path}{at}")),
        "notfile" => return Err(format!("{path}{at} isn't a file")),
        "unreadable" => return Err(format!("Sheepy can't read {path}{at}")),
        s => s,
    };
    let mut nums = stat.split_whitespace().map(str::parse::<i64>);
    let (Some(Ok(size)), Some(Ok(secs))) = (nums.next(), nums.next()) else {
        return Err(format!("couldn't read {path}{at}: an unexpected answer"));
    };
    let size = size.max(0) as u64;
    let mtime = secs * 1000;
    match lines.next().unwrap_or("") {
        "same" => Ok(FileRead {
            path,
            size,
            mtime,
            text: None,
            data: None,
        }),
        "big" => Err(too_big(&path, size)),
        "bytes" => {
            let b64: String = lines
                .next()
                .unwrap_or("")
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect();
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("couldn't read {path}{at}: {e}"))?;
            finish(path, size, mtime, bytes, binary)
        }
        _ => Err(format!("couldn't read {path}{at}: an unexpected answer")),
    }
}

/// Reads a file through a shell on `on` (None: this computer's, which the
/// tests use to check the script).
async fn read_there(
    on: Option<&str>,
    path: &str,
    known: Option<Known>,
    binary: bool,
) -> Result<FileRead, String> {
    if !(path.starts_with('/') || path == "~" || path.starts_with("~/")) {
        return Err(format!("{path} isn't a full path"));
    }
    // The machine's stat has whole seconds.
    let known = known
        .map(|k| format!("{} {}", k.size, k.mtime.div_euclid(1000)))
        .unwrap_or_default();
    let max = MAX.to_string();
    let out = hc::sh(on, READ, &[path, &known, &max], 30)
        .await
        .map_err(|e| match on {
            Some(m) => format!("Couldn't reach {m}: {e}"),
            None => e,
        })?;
    if out.code != 0 {
        return Err(format!(
            "couldn't read {path}{}: {}",
            where_(on),
            out.stderr.trim()
        ));
    }
    from_read(&out.stdout, on, binary)
}

/// Reads a file on `machine` (None: this computer).
pub async fn read(
    machine: Option<&str>,
    path: &str,
    known: Option<Known>,
    binary: bool,
) -> Result<FileRead, String> {
    match machine {
        None => read_here(path, known, binary).await,
        Some(m) => read_there(Some(m), path, known, binary).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh folder for one test.
    fn folder(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("sheepy-files-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn home_paths_are_expanded_and_relative_ones_refused() {
        let home = Some("/home/me");
        assert_eq!(expand("~", home).unwrap(), "/home/me");
        assert_eq!(expand("~/a/PLAN.md", home).unwrap(), "/home/me/a/PLAN.md");
        assert_eq!(
            expand("~/a.md", Some("/home/me/")).unwrap(),
            "/home/me/a.md"
        );
        assert_eq!(
            expand("/srv/shop/PLAN.md", None).unwrap(),
            "/srv/shop/PLAN.md"
        );
        assert!(
            expand("docs/plan.md", home)
                .unwrap_err()
                .contains("full path")
        );
        assert!(
            expand("~someone/a.md", home)
                .unwrap_err()
                .contains("full path")
        );
        assert!(expand("~/a.md", None).is_err());
    }

    #[test]
    fn text_is_utf8_without_nul_bytes() {
        assert_eq!(as_text(b"# Plan\n".to_vec()).as_deref(), Some("# Plan\n"));
        assert_eq!(
            as_text("\u{feff}caf\u{e9}".as_bytes().to_vec()).as_deref(),
            Some("caf\u{e9}")
        );
        assert_eq!(as_text(vec![0xff, 0xfe, 0x41]), None);
        assert_eq!(as_text(b"a\0b".to_vec()), None);
        assert_eq!(as_text(Vec::new()).as_deref(), Some(""));
    }

    #[tokio::test]
    async fn a_file_here_is_read_with_its_size_and_time() {
        let dir = folder("here");
        let f = dir.join("PLAN.md");
        std::fs::write(&f, "# Plan\n\n- [ ] ship\n").unwrap();
        let path = f.to_str().unwrap();
        let r = read(None, path, None, false).await.unwrap();
        assert_eq!(r.path, path);
        assert_eq!(r.size, 19);
        assert!(r.mtime > 1_600_000_000_000, "{}", r.mtime);
        assert_eq!(r.text.as_deref(), Some("# Plan\n\n- [ ] ship\n"));
        assert_eq!(r.data, None);

        // Unchanged: nothing sent again. Changed: the new text.
        let known = Known {
            size: r.size,
            mtime: r.mtime,
        };
        let same = read(None, path, Some(known), false).await.unwrap();
        assert_eq!((same.text, same.size), (None, 19));
        std::fs::write(&f, "# Plan, again\n").unwrap();
        let changed = read(None, path, Some(known), false).await.unwrap();
        assert_eq!(changed.text.as_deref(), Some("# Plan, again\n"));

        // Its bytes, for an image.
        let bytes = read(None, path, None, true).await.unwrap();
        assert_eq!(bytes.text, None);
        assert_eq!(bytes.data.as_deref(), Some("IyBQbGFuLCBhZ2Fpbgo="));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn what_cant_be_shown_here_is_said() {
        let dir = folder("problems");
        let d = dir.to_str().unwrap().to_string();
        let missing = read(None, &format!("{d}/GONE.md"), None, false)
            .await
            .unwrap_err();
        assert!(missing.starts_with("There's no file at"), "{missing}");
        let folder_err = read(None, &d, None, false).await.unwrap_err();
        assert!(folder_err.ends_with("isn't a file"), "{folder_err}");
        std::fs::write(dir.join("logo.md"), [0x89, b'P', b'N', b'G', 0, 1]).unwrap();
        let binary = read(None, &format!("{d}/logo.md"), None, false)
            .await
            .unwrap_err();
        assert_eq!(binary, "logo.md isn't a text file");
        std::fs::write(dir.join("big.log"), vec![b'a'; MAX as usize + 1]).unwrap();
        let big = read(None, &format!("{d}/big.log"), None, false)
            .await
            .unwrap_err();
        assert_eq!(
            big,
            "big.log is 4.0 MB: too big to show here (the limit is 4 MB)"
        );
        let relative = read(None, "docs/plan.md", None, false).await.unwrap_err();
        assert!(relative.contains("full path"), "{relative}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn the_script_for_another_machine_reads_the_same() {
        // READ, run by this computer's shell: what another machine would answer.
        let dir = folder("script");
        let f = dir.join("notes.txt");
        std::fs::write(&f, "first line\nsecond line\n".repeat(40)).unwrap();
        let path = f.to_str().unwrap();
        let r = read_there(None, path, None, false).await.unwrap();
        assert_eq!(r.path, path);
        assert_eq!(r.size, 920);
        assert_eq!(
            r.text.as_deref(),
            Some("first line\nsecond line\n".repeat(40).as_str())
        );
        assert_eq!(r.mtime % 1000, 0, "whole seconds");
        let known = Known {
            size: r.size,
            mtime: r.mtime + 400,
        };
        let same = read_there(None, path, Some(known), false).await.unwrap();
        assert_eq!(same.text, None, "unchanged, to the second");

        let d = dir.to_str().unwrap();
        assert!(
            read_there(None, &format!("{d}/GONE.md"), None, false)
                .await
                .unwrap_err()
                .starts_with("There's no file at")
        );
        assert!(
            read_there(None, d, None, false)
                .await
                .unwrap_err()
                .ends_with("isn't a file")
        );
        std::fs::write(dir.join("bad.md"), [0xc3, 0x28]).unwrap();
        assert_eq!(
            read_there(None, &format!("{d}/bad.md"), None, false)
                .await
                .unwrap_err(),
            "bad.md isn't a text file"
        );
        assert!(
            read_there(None, "docs/plan.md", None, false)
                .await
                .unwrap_err()
                .contains("full path")
        );
        // The path is an argument: quotes and $(…) in it are only its name.
        let odd = dir.join("it's $(echo no).md");
        std::fs::write(&odd, "fine").unwrap();
        let r = read_there(None, odd.to_str().unwrap(), None, false)
            .await
            .unwrap();
        assert_eq!(r.text.as_deref(), Some("fine"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_machines_answer_is_read() {
        let on = Some("devdesk");
        let r = from_read(
            "/srv/shop/PLAN.md\n7 1700000000\nbytes\nIyBQbGFu\nCg==\n",
            on,
            false,
        )
        .unwrap();
        assert_eq!(
            r,
            FileRead {
                path: "/srv/shop/PLAN.md".into(),
                size: 7,
                mtime: 1_700_000_000_000,
                text: Some("# Plan\n".into()),
                data: None
            }
        );
        let same = from_read("/srv/shop/PLAN.md\n7 1700000000\nsame\n", on, false).unwrap();
        assert_eq!((same.text, same.mtime), (None, 1_700_000_000_000));
        assert_eq!(
            from_read("/srv/shop/GONE.md\nmissing\n", on, false).unwrap_err(),
            "There's no file at /srv/shop/GONE.md on devdesk"
        );
        assert_eq!(
            from_read("/srv/shop\nnotfile\n", on, false).unwrap_err(),
            "/srv/shop on devdesk isn't a file"
        );
        assert_eq!(
            from_read("/root/x.md\nunreadable\n", on, false).unwrap_err(),
            "Sheepy can't read /root/x.md on devdesk"
        );
        assert_eq!(
            from_read("/srv/huge.log\n9000000 1700000000\nbig\n", on, false).unwrap_err(),
            "huge.log is 9.0 MB: too big to show here (the limit is 4 MB)"
        );
        assert!(from_read("", on, false).is_err());
        assert!(from_read("/a.md\n7 x\nbytes\n", on, false).is_err());
        assert!(from_read("/a.md\n7 1\nbytes\n!!!\n", on, false).is_err());
        let img = from_read("/a.png\n3 1\nbytes\nAAEC\n", on, true).unwrap();
        assert_eq!(img.data.as_deref(), Some("AAEC"));
    }
}
