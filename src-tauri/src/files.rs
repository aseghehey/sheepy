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
    let home = hc::home();
    let full = expand(path, home.as_deref().and_then(std::path::Path::to_str))?;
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

/// Looks for $1 (a relative path, as an agent wrote it) under each folder
/// after it, in order, then under the repository the folder is in (git's
/// top folder): the first folder with files whose path ends with it prints
/// them, one per line, at most 20. Version control, dependency and build
/// folders are skipped, and so are the whole disk and the home folder (too
/// much to go through); each folder is looked through once.
const FIND_WRITTEN: &str = r#"w=$1; shift
seen='
'
for r in "$@"; do
  case $r in "~") r=$HOME ;; "~/"*) r="$HOME/${r#"~/"}" ;; esac
  [ -d "$r" ] || continue
  top=$(git -C "$r" rev-parse --show-toplevel 2>/dev/null)
  for d in "$r" "$top"; do
    [ -n "$d" ] && [ -d "$d" ] || continue
    if [ "$d" = / ] || [ "$d" = "$HOME" ]; then continue; fi
    case $seen in *"
$d
"*) continue ;; esac
    seen="$seen$d
"
    hits=$(find "$d" -maxdepth 12 \( -name .git -o -name node_modules -o -name target -o -name .venv \) -prune -o -type f -path "*/$w" -print 2>/dev/null | head -n 20)
    if [ -n "$hits" ]; then printf '%s\n' "$hits"; exit 0; fi
  done
done
exit 0"#;

/// The most folders looked through for one file.
pub const MOST_PLACES: usize = 32;

/// Whether `written` can be looked for: a relative path (not from "/" or
/// "~", no ".." in it), with nothing a file name pattern would read as a
/// wildcard.
pub fn written_ok(written: &str) -> bool {
    !written.is_empty()
        && written.len() <= 1024
        && !written.starts_with('/')
        && !written.starts_with('~')
        && !written.starts_with('-')
        && !written.contains(['*', '?', '[', ']', '\\', '\n', '\0'])
        && !written.split('/').any(|p| p == ".." || p.is_empty())
}

/// Whether `place` is a folder to look in: a full path (from "/" or "~").
pub fn place_ok(place: &str) -> bool {
    (place.starts_with('/') || place == "~" || place.starts_with("~/"))
        && place.len() <= 4096
        && !place.contains(['\n', '\0'])
}

/// The full paths of the files whose path ends with `written`, in the first
/// of `places` (or its repository) that has any, on `on` (None: this
/// computer). Paths that can't be looked through are left out; none found
/// is an empty list.
pub async fn find_written(
    on: Option<&str>,
    places: &[String],
    written: &str,
) -> Result<Vec<String>, String> {
    let written = written.strip_prefix("./").unwrap_or(written);
    if !written_ok(written) {
        return Err(format!("Sheepy can't look for {written}"));
    }
    let mut args = vec![written];
    args.extend(
        places
            .iter()
            .map(String::as_str)
            .filter(|p| place_ok(p))
            .take(MOST_PLACES),
    );
    if args.len() == 1 {
        return Ok(vec![]);
    }
    let out = hc::sh(on, FIND_WRITTEN, &args, 30).await?;
    let mut found: Vec<String> = Vec::new();
    for line in out.stdout.lines() {
        if line.starts_with('/') && !found.iter().any(|f| f == line) {
            found.push(line.to_string());
        }
    }
    Ok(found)
}

/// Where each of the paths after the folders is, for the links in an
/// agent's message: $1 is the session's folder, $2 how many folders follow
/// (where the agent worked, the most recent first). A full path is there
/// when it's a file; a relative one when it's a file in the session's
/// folder, else it's looked for in the folders as FIND_WRITTEN does, one
/// look through each folder for all of them. Prints "path<TAB>file" for
/// each file found.
const WHERE: &str = r#"x() { case $1 in "~") printf '%s' "$HOME" ;; "~/"*) printf '%s' "$HOME/${1#"~/"}" ;; *) printf '%s' "$1" ;; esac; }
base=$(x "$1"); n=$2; shift 2
places=''
while [ "$n" -gt 0 ]; do places="$places$1
"; shift; n=$((n - 1)); done
want=''
for p in "$@"; do
  case $p in
    /*|"~"|"~/"*) f=$(x "$p"); [ -f "$f" ] && printf '%s\t%s\n' "$p" "$f" ;;
    *) if [ -n "$base" ] && [ -f "$base/$p" ]; then printf '%s\t%s\n' "$p" "$base/$p"; else want="$want$p
"; fi ;;
  esac
done
[ -n "$want" ] && [ -n "$places" ] || exit 0
seen='
'
printf '%s' "$places" | while IFS= read -r r; do
  r=$(x "$r")
  [ -d "$r" ] || continue
  top=$(git -C "$r" rev-parse --show-toplevel 2>/dev/null)
  for d in "$r" "$top"; do
    [ -n "$want" ] || exit 0
    [ -n "$d" ] && [ -d "$d" ] || continue
    if [ "$d" = / ] || [ "$d" = "$HOME" ]; then continue; fi
    case $seen in *"
$d
"*) continue ;; esac
    seen="$seen$d
"
    set --
    old=$IFS; IFS='
'
    for w in $want; do set -- "$@" -o -path "*/$w"; done
    IFS=$old
    shift
    hits=$(find "$d" -maxdepth 12 \( -name .git -o -name node_modules -o -name target -o -name .venv \) -prune -o -type f \( "$@" \) -print 2>/dev/null | head -n 400)
    [ -n "$hits" ] || continue
    left=''
    old=$IFS; IFS='
'
    for w in $want; do
      m=$(printf '%s\n' "$hits" | awk -v w="$w" 'length($0) > length(w) && substr($0, length($0) - length(w)) == "/" w { print w "\t" $0 }' | head -n 20)
      if [ -n "$m" ]; then printf '%s\n' "$m"; else left="$left$w
"; fi
    done
    IFS=$old
    want=$left
  done
done
exit 0"#;

/// The most paths checked at once.
pub const MOST_PATHS: usize = 200;

/// Where the files `paths` name are on `on` (None: this computer): for each
/// one found, the files it is (one, or several for a relative path found in
/// more than one place). A full path is looked at as it is; a relative one
/// in `base` (the session's folder), else in `places` (find_written). Paths
/// that aren't found, or can't be looked for, are left out.
pub async fn locate(
    on: Option<&str>,
    base: &str,
    places: &[String],
    paths: &[String],
) -> Result<std::collections::HashMap<String, Vec<String>>, String> {
    let base = if place_ok(base) { base } else { "" };
    let places: Vec<&str> = places
        .iter()
        .map(String::as_str)
        .filter(|p| place_ok(p))
        .take(MOST_PLACES)
        .collect();
    let paths: Vec<&str> = paths
        .iter()
        .map(String::as_str)
        .filter(|p| place_ok(p) || written_ok(p))
        .take(MOST_PATHS)
        .collect();
    let mut found = std::collections::HashMap::<String, Vec<String>>::new();
    if paths.is_empty() {
        return Ok(found);
    }
    let n = places.len().to_string();
    let mut args = vec![base, n.as_str()];
    args.extend(places.iter().copied());
    args.extend(paths.iter().copied());
    let out = hc::sh(on, WHERE, &args, 30).await?;
    for line in out.stdout.lines() {
        let Some((path, file)) = line.split_once('\t') else {
            continue;
        };
        if !paths.contains(&path) || !file.starts_with('/') {
            continue;
        }
        let files = found.entry(path.to_string()).or_default();
        if !files.iter().any(|f| f == file) {
            files.push(file.to_string());
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let dir = crate::hc::fake::Folder::new();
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
    }

    #[tokio::test]
    async fn what_cant_be_shown_here_is_said() {
        let dir = crate::hc::fake::Folder::new();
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
    }

    #[tokio::test]
    async fn the_script_for_another_machine_reads_the_same() {
        // READ, run by this computer's shell: what another machine would answer.
        let dir = crate::hc::fake::Home::new();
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

    #[test]
    fn sizes_too_big_to_show_are_said_as_a_person_reads_them() {
        let big = |size: u64| {
            from_read(&format!("/srv/a.log\n{size} 1\nbig\n"), None, false).unwrap_err()
        };
        let limit = "too big to show here (the limit is 4 MB)";
        assert_eq!(big(500), format!("a.log is 500 bytes: {limit}"));
        assert_eq!(big(5_300), format!("a.log is 5.3 KB: {limit}"));
        assert_eq!(big(52_400), format!("a.log is 52 KB: {limit}"));
        assert_eq!(big(5_300_000), format!("a.log is 5.3 MB: {limit}"));
        assert_eq!(
            from_read("/srv/a.log\n7 1\nsomething else\n", Some("devdesk"), false).unwrap_err(),
            "couldn't read /srv/a.log on devdesk: an unexpected answer"
        );
    }

    #[test]
    fn a_machines_file_bigger_than_it_said_isnt_shown() {
        use base64::Engine as _;
        let bytes = vec![b'a'; MAX as usize + 1];
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        assert_eq!(
            from_read(
                &format!("/srv/a.log\n9 1\nbytes\n{b64}\n"),
                Some("vps"),
                false
            )
            .unwrap_err(),
            "a.log is 4.0 MB: too big to show here (the limit is 4 MB)",
            "what was read counts, not the size it gave"
        );
    }

    #[tokio::test]
    async fn a_file_on_another_machine_is_read_there() {
        let herdr = crate::hc::fake::Herdr::machine("");
        let home = herdr.home();
        std::fs::create_dir_all(home.join("shop")).unwrap();
        std::fs::write(home.join("shop/PLAN.md"), "# Plan\n").unwrap();
        let r = read(Some("vps"), "~/shop/PLAN.md", None, false)
            .await
            .unwrap();
        let path = format!("{}/shop/PLAN.md", home.display());
        let mtime = std::fs::metadata(&path)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
            * 1000;
        assert_eq!(
            r,
            FileRead {
                path: path.clone(),
                size: 7,
                mtime,
                text: Some("# Plan\n".into()),
                data: None
            }
        );
        assert_eq!(
            read(Some("vps"), "~/shop/GONE.md", None, false)
                .await
                .unwrap_err(),
            format!("There's no file at {}/shop/GONE.md on vps", home.display())
        );
        // Each call's arguments, its script's lines and all.
        let call = |path: &str| {
            [
                "exec",
                "--json",
                "--on",
                "vps",
                "--timeout",
                "30",
                "--",
                "sh",
                "-c",
                READ,
                "sh",
                path,
                "",
                "4000000",
            ]
            .map(String::from)
        };
        assert_eq!(
            herdr.calls(),
            [call("~/shop/PLAN.md"), call("~/shop/GONE.md")]
        );
    }

    #[tokio::test]
    async fn a_machine_that_cant_be_reached_or_read_is_said() {
        {
            // The shell there failing (its own exit code and words).
            let _herdr = crate::hc::fake::Herdr::answering(
                &crate::hc::fake::answer::Exec::exited(2, "", "sh: 1: cannot fork\n").answer(),
            );
            assert_eq!(
                read(Some("vps"), "/srv/PLAN.md", None, false)
                    .await
                    .unwrap_err(),
                "couldn't read /srv/PLAN.md on vps: sh: 1: cannot fork"
            );
        }
        {
            let _herdr =
                crate::hc::fake::Herdr::answering(&crate::hc::fake::answer::Answer::error(
                    crate::hc::fake::answer::Kind::MachineUnknown,
                    "unknown machine \"vps\"",
                    "no machines yet: hc machine add <ssh-target>",
                ));
            assert_eq!(
                read(Some("vps"), "/srv/PLAN.md", None, false)
                    .await
                    .unwrap_err(),
                "Couldn't reach vps: unknown machine \"vps\"; no machines yet: hc machine add \
                 <ssh-target>"
            );
        }
    }

    #[tokio::test]
    async fn a_path_through_a_file_here_cant_be_read() {
        let dir = crate::hc::fake::Folder::new();
        let inside = format!("{}/x.md", dir.write("PLAN.md", "x").display());
        assert_eq!(
            read(None, &inside, None, false).await.unwrap_err(),
            format!(
                "Sheepy can't read {inside}: {}",
                std::io::Error::from_raw_os_error(libc::ENOTDIR)
            )
        );
    }

    #[test]
    fn only_a_relative_path_without_wildcards_is_looked_for() {
        assert!(written_ok("configuration/mod.rs"));
        assert!(written_ok("crates/api/src/configuration/mod.rs"));
        assert!(written_ok("NOTES.md"));
        for bad in [
            "",
            "/etc/passwd",
            "~/a.md",
            "-name",
            "../secret.md",
            "a/../b.md",
            "a//b.md",
            "src/*.rs",
            "a?.md",
            "[ab].md",
            "a\\b.md",
            "a\nb.md",
        ] {
            assert!(!written_ok(bad), "{bad:?}");
        }
        assert!(!written_ok(&"a/".repeat(600)));
        assert!(place_ok("/srv/shop") && place_ok("~") && place_ok("~/code"));
        assert!(!place_ok("srv/shop") && !place_ok("~me/x") && !place_ok("/a\nb"));
    }

    /// A file at `rel` under `dir`, with its folders.
    fn put(dir: &std::path::Path, rel: &str) -> String {
        let f = dir.join(rel);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, "x").unwrap();
        f.to_string_lossy().into_owned()
    }

    #[tokio::test]
    async fn a_written_path_is_found_in_the_first_folder_that_has_it() {
        let dir = crate::hc::fake::Home::new();
        let session = dir.join("session");
        let review = dir.join("review/src/Shop");
        let older = dir.join("older");
        std::fs::create_dir_all(&session).unwrap();
        let want = put(&review, "crates/api/src/configuration/mod.rs");
        let other = put(&older, "configuration/mod.rs");
        put(&review, "node_modules/x/configuration/mod.rs");
        put(&review, "target/debug/configuration/mod.rs");
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let places = [s(&dir.join("gone")), s(&session), s(&review), s(&older)];
        // The first folder that has it wins, past ones that don't (or
        // aren't there); dependencies and builds aren't looked in.
        assert_eq!(
            find_written(None, &places, "configuration/mod.rs")
                .await
                .unwrap(),
            vec![want.clone()]
        );
        assert_eq!(
            find_written(None, &places, "./api/src/configuration/mod.rs")
                .await
                .unwrap(),
            vec![want]
        );
        // A name the folders share only at a folder's edge isn't a match.
        assert!(
            find_written(None, &places, "tion/mod.rs")
                .await
                .unwrap()
                .is_empty()
        );
        // Several in one folder: all of them, for the person to pick.
        put(&older, "b/configuration/mod.rs");
        let mut both = find_written(None, &places[3..], "configuration/mod.rs")
            .await
            .unwrap();
        both.sort();
        assert_eq!(both.len(), 2);
        assert!(both.contains(&other));
        assert!(
            find_written(None, &places, "nowhere/mod.rs")
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            find_written(None, &[], "configuration/mod.rs")
                .await
                .unwrap()
                .is_empty()
        );
        assert!(find_written(None, &places, "../mod.rs").await.is_err());
    }

    #[tokio::test]
    async fn a_folder_inside_a_repository_looks_through_the_whole_repository() {
        let dir = crate::hc::fake::Home::new();
        let repo = dir.join("Shop");
        let deep = repo.join("crates/workflow/src/handlers");
        std::fs::create_dir_all(&deep).unwrap();
        let ok = crate::hc::fake::command("git")
            .args(["init", "-q"])
            .current_dir(&repo)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            eprintln!("git isn't here; skipped");
            return;
        }
        let want = put(&repo, "crates/api/src/configuration/mod.rs");
        let places = [deep.to_string_lossy().into_owned()];
        let found = find_written(None, &places, "configuration/mod.rs")
            .await
            .unwrap();
        // git's top folder can be written through a link (macOS's /var is
        // /private/var): the same file either way.
        assert_eq!(found.len(), 1);
        assert_eq!(
            std::fs::canonicalize(&found[0]).unwrap(),
            std::fs::canonicalize(&want).unwrap()
        );
    }

    #[tokio::test]
    async fn each_link_is_looked_up_at_once() {
        let dir = folder("where");
        let session = dir.join("session");
        let review = dir.join("review/Shop");
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let notes = put(&session, "NOTES.md");
        let full = put(&dir, "abs/PLAN.md");
        let api = put(&review, "crates/api/src/configuration/mod.rs");
        let a = put(&review, "a/util.rs");
        let b = put(&review, "b/util.rs");
        put(&review, "node_modules/x/gone.rs");
        let places = [s(&dir.join("missing")), s(&review)];
        let paths: Vec<String> = [
            "NOTES.md",
            full.as_str(),
            "configuration/mod.rs",
            "util.rs",
            "gone.rs",
            "nowhere/x.rs",
            "/nowhere/at/all.md",
            "../escape.md",
            "src/*.rs",
        ]
        .iter()
        .map(|p| p.to_string())
        .collect();
        let found = locate(None, &s(&session), &places, &paths).await.unwrap();
        assert_eq!(found["NOTES.md"], vec![notes]);
        assert_eq!(found[full.as_str()], vec![full.clone()]);
        assert_eq!(found["configuration/mod.rs"], vec![api]);
        let mut both = found["util.rs"].clone();
        both.sort();
        assert_eq!(both, vec![a, b]);
        // Not found, in dependencies only, or not a path to look for: left out.
        for gone in [
            "gone.rs",
            "nowhere/x.rs",
            "/nowhere/at/all.md",
            "../escape.md",
            "src/*.rs",
        ] {
            assert!(!found.contains_key(gone), "{gone}");
        }
        assert_eq!(found.len(), 4);
        // No folders the agent worked in: only the session's folder and full paths.
        let found = locate(None, &s(&session), &[], &paths).await.unwrap();
        assert_eq!(found.len(), 2);
        assert!(
            locate(None, &s(&session), &places, &[])
                .await
                .unwrap()
                .is_empty()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
