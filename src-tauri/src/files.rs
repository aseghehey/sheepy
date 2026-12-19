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

/// Whether the files that paths name are there, for the links in an
/// agent's message. $1 is how many folders follow (where the agent worked);
/// then the folders, then the paths.
/// - Each full path and folder is first resolved a part at a time from the
///   root (`resolve`): a part that is a link is read and its target walked
///   in its place, at most 40. One that leads into /net or /Network (any
///   case: the automounter would reach the host named next, so nothing in
///   them is looked at) or /proc (whose links lead anywhere), or through a
///   link that can't be read, isn't checked.
/// - A full path is looked at where it resolves to.
/// - A relative one is looked for under the folders and their repositories
///   (the nearest folder up with a .git in it), each from itself, so its
///   depth limit counts from it as FIND_WRITTEN's does. A folder inside
///   another is left out of the outer one's look, so each file is gone
///   through once. A folder whose real path has a control character (a
///   newline would split the list of folders) isn't gone through.
///   FIND_WRITTEN's skips apply, and each path keeps its first 20 files,
///   as FIND_WRITTEN keeps for one.
/// - The whole disk, the home folder and the folders above it (compared as
///   resolved, links followed) are too much to go through. A folder of the
///   agent's among them isn't looked through, and then the relative paths
///   not found aren't said to be missing. A repository there is taken as
///   none.
///
/// For each path it checked it prints "path<TAB>file" for each file found,
/// or "path<TAB>" when there's none. A path it didn't check isn't printed.
const WHERE: &str = r#"set -f
nl='
'
x() { case $1 in "~") printf '%s' "$HOME" ;; "~/"*) printf '%s' "$HOME/${1#"~/"}" ;; *) printf '%s' "$1" ;; esac; }
# $1 resolved into $res, or false (see the comment above WHERE).
resolve() {
  todo=$1 res='' links=0
  while :; do
    case $res in /[Nn][Ee][Tt] | /[Nn][Ee][Tt][Ww][Oo][Rr][Kk] | /proc) return 1 ;; esac
    todo=${todo#"${todo%%[!/]*}"}
    [ -n "$todo" ] || break
    part=${todo%%/*}
    todo=${todo#"$part"}
    case $part in
      .) continue ;;
      ..) res=${res%/*}; continue ;;
    esac
    if [ -L "$res/$part" ]; then
      links=$((links + 1))
      [ "$links" -le 40 ] || return 1
      to=$(readlink "$res/$part" && echo .) || return 1
      to=${to%"$nl."}
      case $to in '' | *[[:cntrl:]]*) return 1 ;; /*) res='' ;; esac
      todo=$to/$todo
    else
      res=$res/$part
    fi
  done
  res=${res:-/}
}
n=$1; shift
places=''
while [ "$n" -gt 0 ]; do places="$places$1
"; shift; n=$((n - 1)); done
wanted=''
for p in "$@"; do
  case $p in
    "~") f=$HOME ;;
    "~/"*) f="$HOME/${p#"~/"}" ;;
    /*) f=$p ;;
    *) wanted="$wanted${wanted:+
}$p"; continue ;;
  esac
  resolve "$f" || continue
  if [ -f "$res" ]; then printf '%s\t%s\n' "$p" "$f"; else printf '%s\t\n' "$p"; fi
done
[ -n "$wanted" ] && [ -n "$places" ] || exit 0
# One slash in front, as bash's pwd -P may print two.
home=$([ -n "$HOME" ] && cd "$HOME" 2>/dev/null && pwd -P)
home=${home:+/${home#"${home%%[!/]*}"}}
too_much() { [ "$1" = / ] || case $home/ in "$1"/*) true ;; *) false ;; esac; }
IFS=$nl
dirs=''
all=1
for r in $places; do
  r=$(x "$r")
  resolve "$r" || { all=''; continue; }
  r=$(cd "$res" 2>/dev/null && pwd -P && echo .) || continue
  r=${r%"$nl."}
  case $r in *[[:cntrl:]]*) all=''; continue ;; esac
  if too_much "$r"; then all=''; continue; fi
  top=$r
  while [ -n "$top" ] && [ ! -e "$top/.git" ]; do top=${top%/*}; done
  if [ -n "$top" ] && too_much "$top"; then top=''; fi
  dirs="$dirs$r
$top
"
done
roots='
'
for d in $dirs; do
  case $roots in *"
$d
"*) continue ;; esac
  roots="$roots$d
"
done
set --
for w in $wanted; do set -- "$@" -o -path "*/$w"; done
shift
esc=$(printf '%s' "$roots" | sed 's/[][*?\\]/\\&/g')
for d in $roots; do
  inner=''
  rest=${esc#"$nl"}
  for i in $roots; do
    e=${rest%%"$nl"*}
    rest=${rest#"$e"}
    rest=${rest#"$nl"}
    case $i in "$d"/*) inner="$inner$nl-o$nl-path$nl$e" ;; esac
  done
  find "$d" -maxdepth 12 \( -name .git -o -name node_modules -o -name target -o -name .venv $inner \) -prune -o -type f \( "$@" \) -print 2>/dev/null
done | WANTED=$wanted awk -v most=20 -v all="$all" '
  BEGIN { n = split(ENVIRON["WANTED"], want, "\n") }
  {
    for (i = 1; i <= n; i++) {
      w = want[i]
      if (hits[i] >= most || length($0) <= length(w) || substr($0, length($0) - length(w)) != "/" w) continue
      print w "\t" $0
      if (++hits[i] == most && ++full == n) exit
    }
  }
  END { if (all) for (i = 1; i <= n; i++) if (!hits[i]) print want[i] "\t" }'"#;

/// The most paths checked at once (the window asks no more in one call).
pub const MOST_PATHS: usize = 200;

/// How long a look for the links in a message may take, in seconds. It runs
/// when messages are drawn, not on a click, so it has to stay cheap.
/// Measured in review, a look took 0.1 to 0.8 s in typical folders and
/// 4.3 s for 200 paths over 70,000 files. One that takes longer (a huge
/// folder) is ended, and its paths are left unchecked. A click's own search
/// (find_written) still has 30 s.
const LOCATE_SECS: u64 = 10;

/// Whether the files `paths` name are on `on` (None: this computer), for the
/// links in an agent's message: each path checked, with the files it is
/// (none: it isn't there). A full path is looked at as it is. A relative
/// one is looked for in `places` (where the agent worked), as find_written
/// does. A path that wasn't checked is left out: past MOST_PATHS, one that
/// can't be looked for, one the automounter serves (`mounted`) or with a
/// `..` part (`climbs`), a relative one with no places, or a relative one
/// not found when a place was too much to go through (WHERE), is one the
/// automounter serves or climbs.
pub async fn locate(
    on: Option<&str>,
    places: &[String],
    paths: &[String],
) -> Result<std::collections::HashMap<String, Vec<String>>, String> {
    let (skipped, places): (Vec<&str>, Vec<&str>) = places
        .iter()
        .map(String::as_str)
        .filter(|p| place_ok(p))
        .take(MOST_PLACES)
        .partition(|p| mounted(p) || climbs(p));
    // Each path as the script gets it, with the paths asked for ("./x" and
    // "x" are both "x").
    let mut asked_for = std::collections::HashMap::<&str, Vec<&str>>::new();
    let mut looked_for: Vec<&str> = Vec::new();
    for asked in paths.iter().map(String::as_str).take(MOST_PATHS) {
        let Some(looked) = as_looked_for(asked, !places.is_empty()) else {
            continue;
        };
        let asked_as = asked_for.entry(looked).or_default();
        if asked_as.is_empty() {
            looked_for.push(looked);
        }
        if !asked_as.contains(&asked) {
            asked_as.push(asked);
        }
    }
    let mut found = std::collections::HashMap::<String, Vec<String>>::new();
    if looked_for.is_empty() {
        return Ok(found);
    }
    let n = places.len().to_string();
    let mut args = vec![n.as_str()];
    args.extend(&places);
    args.extend(&looked_for);
    let out = hc::sh(on, WHERE, &args, LOCATE_SECS).await?;
    if out.code != 0 {
        return Err(format!(
            "couldn't look for files{}: {}",
            where_(on),
            out.stderr.trim()
        ));
    }
    for line in out.stdout.lines() {
        let Some((looked, file)) = line.split_once('\t') else {
            continue;
        };
        let Some(asked_as) = asked_for.get(looked) else {
            continue;
        };
        for asked in asked_as {
            let files = found.entry(asked.to_string()).or_default();
            if file.starts_with('/') && !files.iter().any(|f| f == file) {
                files.push(file.to_string());
            }
        }
    }
    // A folder left out could have had the relative ones not found.
    if !skipped.is_empty() {
        found.retain(|asked, files| !files.is_empty() || asked.starts_with(['/', '~']));
    }
    Ok(found)
}

/// The folders whose paths aren't looked at unasked: /net and /Network,
/// which the automounter serves on macOS (`/net -hosts` in
/// /etc/auto_master) and on Linux with autofs, so looking at a path in
/// them makes the machine reach the host the path names; and /proc, whose
/// links (/proc/self/root) lead anywhere, /net too. This is the first
/// look, at the path as written; WHERE looks again at the path as it
/// resolves, links followed, on the machine.
const MOUNTED: [&str; 3] = ["net", "Network", "proc"];

/// Whether `path` is in one of the MOUNTED folders as written, in any
/// case, as a Mac's disk doesn't tell `/NET` from `/net`. Neither the text
/// nor a tool call the person may have denied makes the machine reach a
/// host by naming it.
fn mounted(path: &str) -> bool {
    path.starts_with('/')
        && path
            .split('/')
            .find(|part| !part.is_empty() && *part != ".")
            .is_some_and(|top| MOUNTED.iter().any(|m| top.eq_ignore_ascii_case(m)))
}

/// Whether `path` has a `..` part: it may climb anywhere, the folders the
/// automounter serves too (`~/../../net/host`), so it's not looked at.
fn climbs(path: &str) -> bool {
    path.split('/').any(|part| part == "..")
}

/// `path` as WHERE looks for it, if it can: a full path as it is (not one
/// the automounter serves, or one that climbs: the text names it, no one
/// clicked); a relative one (when there are places to look in) as
/// find_written takes it.
fn as_looked_for(path: &str, has_places: bool) -> Option<&str> {
    if path.starts_with('/') || path.starts_with('~') {
        return (place_ok(path) && !mounted(path) && !climbs(path)).then_some(path);
    }
    let written = path.strip_prefix("./").unwrap_or(path);
    (has_places && written_ok(written)).then_some(written)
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

    /// `path` with its links resolved, for comparing a file found with the
    /// one put there (macOS's temporary folder is under a link).
    fn real(path: &str) -> std::path::PathBuf {
        std::fs::canonicalize(path).unwrap()
    }

    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|p| p.to_string()).collect()
    }

    #[tokio::test]
    async fn each_path_is_said_to_be_there_or_not_or_left_out_when_it_wasnt_checked() {
        let dir = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let review = dir.join("review/Shop");
        let full = put(&dir, "abs/PLAN.md");
        let route = put(&dir, "web/app/[id]/page.tsx");
        let api = put(&review, "crates/api/src/configuration/mod.rs");
        let a = put(&review, "a/util.rs");
        let b = put(&review, "b/util.rs");
        let plan = put(&review, "docs/plan.md");
        put(&review, "node_modules/x/gone.rs");
        let gone = format!("{}/abs/GONE.md", s(&dir));
        let places = [s(&dir.join("missing")), s(&review)];
        let paths = strings(&[
            &full,
            &route,
            &gone,
            "configuration/mod.rs",
            "./docs/plan.md",
            "util.rs",
            "gone.rs",
            "nowhere/x.rs",
            "../escape.md",
            "src/*.rs",
            "app/[id]/page.tsx",
        ]);
        let found = locate(None, &places, &paths).await.unwrap();
        // A full path is looked at where it is, whatever its characters.
        assert_eq!(found[&full], vec![full.clone()]);
        assert_eq!(found[&route], vec![route.clone()]);
        // A relative one is looked for in the folders ("./" as find_written
        // takes it), each file it is.
        assert_eq!(found["configuration/mod.rs"].len(), 1);
        assert_eq!(real(&found["configuration/mod.rs"][0]), real(&api));
        assert_eq!(found["./docs/plan.md"].len(), 1);
        assert_eq!(real(&found["./docs/plan.md"][0]), real(&plan));
        let mut both: Vec<_> = found["util.rs"].iter().map(|f| real(f)).collect();
        both.sort();
        assert_eq!(both, vec![real(&a), real(&b)]);
        // Checked and not there (dependencies aren't looked in): none.
        for none in [gone.as_str(), "gone.rs", "nowhere/x.rs"] {
            assert_eq!(found[none], Vec::<String>::new(), "{none}");
        }
        // Not a path that can be looked for: not checked, so left out.
        for unchecked in ["../escape.md", "src/*.rs", "app/[id]/page.tsx"] {
            assert!(!found.contains_key(unchecked), "{unchecked}");
        }
        assert_eq!(found.len(), 8);
        // No folders to look in: relative paths aren't checked.
        let found = locate(None, &[], &paths).await.unwrap();
        let mut checked: Vec<_> = found.keys().cloned().collect();
        checked.sort();
        let mut fulls = vec![full.clone(), route.clone(), gone.clone()];
        fulls.sort();
        assert_eq!(checked, fulls);
        assert!(locate(None, &places, &[]).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_name_with_many_files_doesnt_hide_another_ones() {
        let dir = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        // More files by each name than a look keeps for all of them together
        // before: whichever folder is gone through first, the other name's
        // files come after.
        for i in 0..450 {
            put(&dir, &format!("shop/a/{i}/README.md"));
            put(&dir, &format!("shop/b/{i}/NOTES.md"));
        }
        let places = [s(&dir.join("shop"))];
        let found = locate(None, &places, &strings(&["README.md", "NOTES.md"]))
            .await
            .unwrap();
        // Each name's own first 20, as find_written keeps for one.
        assert_eq!(found["README.md"].len(), 20);
        assert_eq!(found["NOTES.md"].len(), 20);
        assert!(found["NOTES.md"].iter().all(|f| f.ends_with("/NOTES.md")));
    }

    #[tokio::test]
    async fn past_the_most_paths_the_rest_arent_checked() {
        let dir = crate::hc::fake::Home::new();
        let paths: Vec<String> = (0..=MOST_PATHS)
            .map(|i| format!("{}/gone/{i}.md", dir.to_string_lossy()))
            .collect();
        let found = locate(None, &[], &paths).await.unwrap();
        assert_eq!(found.len(), MOST_PATHS);
        assert_eq!(found[&paths[MOST_PATHS - 1]], Vec::<String>::new());
        assert!(!found.contains_key(&paths[MOST_PATHS]));
    }

    #[tokio::test]
    async fn the_home_folder_and_those_above_it_arent_looked_through() {
        let home = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        put(&home, "proj/docs/plan.md");
        let full = put(&home, "proj/NOTES.md");
        // The home under another name (a link to it), and the folder it's in.
        let other = crate::hc::fake::Folder::new();
        let link = other.join("home");
        std::os::unix::fs::symlink(&*home, &link).unwrap();
        let above = home.parent().unwrap();
        let paths = strings(&["docs/plan.md", &full]);
        for place in [s(&home), s(&link), s(above)] {
            let found = locate(None, std::slice::from_ref(&place), &paths)
                .await
                .unwrap();
            // Not looked through, so not said to be missing either.
            assert!(!found.contains_key("docs/plan.md"), "{place}: {found:?}");
            assert_eq!(found[&full], vec![full.clone()], "{place}");
        }
        // Below the home, it is.
        let found = locate(None, &[s(&home.join("proj"))], &paths)
            .await
            .unwrap();
        assert_eq!(found["docs/plan.md"].len(), 1);
    }

    #[tokio::test]
    async fn a_folder_inside_a_repository_has_the_whole_repository_looked_through() {
        let dir = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let repo = dir.join("Shop");
        // A repository's folder: found by looking up for its .git, not by
        // asking git (which may not be there, or may point elsewhere).
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let deep = repo.join("crates/api");
        std::fs::create_dir_all(&deep).unwrap();
        let plan = put(&repo, "docs/plan.md");
        let wanted = strings(&["docs/plan.md"]);
        let found = locate(None, &[s(&deep)], &wanted).await.unwrap();
        assert_eq!(found["docs/plan.md"].len(), 1);
        assert_eq!(real(&found["docs/plan.md"][0]), real(&plan));
        // A folder and its repository both: each file once.
        let found = locate(None, &[s(&deep), s(&repo)], &wanted).await.unwrap();
        assert_eq!(found["docs/plan.md"].len(), 1);
    }

    #[tokio::test]
    async fn a_look_that_failed_is_an_error_not_nothing_found() {
        let _herdr = crate::hc::fake::Herdr::answering(
            &crate::hc::fake::answer::Exec::exited(2, "", "sh: 1: cannot fork\n").answer(),
        );
        let paths = strings(&["/srv/PLAN.md"]);
        assert_eq!(
            locate(Some("vps"), &[], &paths).await.unwrap_err(),
            "couldn't look for files on vps: sh: 1: cannot fork"
        );
    }

    #[tokio::test]
    async fn a_file_deep_below_the_repository_but_near_the_folder_is_found() {
        let dir = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        // 13 folders below the repository's top, 10 below the session's.
        let repo = dir.join("w/repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let api = repo.join("services/payments/api");
        let handler = put(
            &api,
            "src/main/java/com/amazon/payments/api/handlers/v2/Handler.java",
        );
        let wanted = strings(&["handlers/v2/Handler.java", "Handler.java"]);
        // The folder and its repository, and the folder and a folder above
        // it the agent also worked in: each searched from itself, each file
        // once.
        for places in [vec![s(&api)], vec![s(&dir.join("w")), s(&api)]] {
            let found = locate(None, &places, &wanted).await.unwrap();
            for w in &wanted {
                assert_eq!(found[w].len(), 1, "{places:?} {w}: {found:?}");
                assert_eq!(real(&found[w][0]), real(&handler));
            }
        }
    }

    #[tokio::test]
    async fn a_file_under_two_folders_is_gone_through_once_and_counts_once_toward_its_20() {
        let dir = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        // An inner folder's name as find's patterns would take it, too, and
        // the inner folder before the outer one or after it.
        for (n, (inner, inner_first)) in [
            ("b", true),
            ("b[1]*?", true),
            ("b", false),
            ("b[1]*?", false),
        ]
        .into_iter()
        .enumerate()
        {
            let shop = dir.join(format!("shop-{n}"));
            for i in 0..10 {
                put(&shop, &format!("a/{inner}/{i}/README.md"));
            }
            put(&shop, "a/own/README.md");
            for i in 0..9 {
                put(&shop, &format!("c/{i}/README.md"));
            }
            // a/b is left out of a's look: a/b's 10, a's own 1 and c's 9
            // make 20. Gone through twice, a/b's would fill the 20.
            let (inner, outer) = (s(&shop.join(format!("a/{inner}"))), s(&shop.join("a")));
            let mut places = if inner_first {
                vec![inner, outer]
            } else {
                vec![outer, inner]
            };
            places.push(s(&shop.join("c")));
            let found = locate(None, &places, &strings(&["README.md"]))
                .await
                .unwrap();
            let mut files: Vec<_> = found["README.md"].iter().map(|f| real(f)).collect();
            files.sort();
            files.dedup();
            assert_eq!(files.len(), 20, "{places:?}");
        }
    }

    #[tokio::test]
    async fn a_file_is_found_12_folders_below_a_folder_and_not_13() {
        let dir = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        put(&dir, "w/1/2/3/4/5/6/7/8/9/10/11/Near.md");
        put(&dir, "w/1/2/3/4/5/6/7/8/9/10/11/12/Far.md");
        let found = locate(None, &[s(&dir.join("w"))], &strings(&["Near.md", "Far.md"]))
            .await
            .unwrap();
        // As deep as find_written looks, and no deeper.
        assert_eq!(found["Near.md"].len(), 1, "{found:?}");
        assert_eq!(found["Far.md"], Vec::<String>::new());
    }

    #[tokio::test]
    async fn a_path_asked_two_ways_is_answered_both_ways() {
        let dir = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let plan = put(&dir, "shop/docs/plan.md");
        let found = locate(
            None,
            &[s(&dir.join("shop"))],
            &strings(&["./docs/plan.md", "docs/plan.md", "./gone.md", "gone.md"]),
        )
        .await
        .unwrap();
        for asked in ["./docs/plan.md", "docs/plan.md"] {
            assert_eq!(found[asked].len(), 1, "{asked}");
            assert_eq!(real(&found[asked][0]), real(&plan));
        }
        for asked in ["./gone.md", "gone.md"] {
            assert_eq!(found[asked], Vec::<String>::new(), "{asked}");
        }
    }

    #[tokio::test]
    async fn paths_the_automounter_serves_arent_looked_at() {
        let dir = crate::hc::fake::Home::new();
        let near = format!("{}/netx/a.md", dir.to_string_lossy());
        let paths = strings(&[
            "/net/attacker.example/x.md",
            "/Network/Servers/attacker.example/x.md",
            "/net",
            &near,
        ]);
        let found = locate(None, &[], &paths).await.unwrap();
        // Looking would have the machine reach the host the path names.
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[&near], Vec::<String>::new());
        // In any case, and however the path is spelled.
        let spelled = strings(&[
            "/NET/attacker.example/x.md",
            "//net/x.md",
            "/./network/x.md",
            "~/../../../net/attacker.example/x.md",
            "~/../../NET/x.md",
            "/srv/../net/x.md",
        ]);
        assert!(locate(None, &[], &spelled).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_folder_whose_real_path_has_a_control_character_isnt_gone_through() {
        let dir = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let plan = put(&dir, "shop/docs/plan.md");
        // Links in a cloned repository to folders named to split the list
        // of folders: find would take "-L" as an option, and the others as
        // folders to go through.
        let mut places = vec![];
        for (i, name) in ["x\n-L", "y\n/net/attacker.example", "z\tq", "w\n"]
            .iter()
            .enumerate()
        {
            let target = dir.join("clone").join(name);
            put(&target, "docs/gone.md");
            let link = dir.join("clone").join(format!("link{i}"));
            std::os::unix::fs::symlink(&target, &link).unwrap();
            places.push(s(&link));
        }
        places.push(s(&dir.join("shop")));
        let found = locate(
            None,
            &places,
            &strings(&["docs/plan.md", "docs/gone.md", "docs/none.md"]),
        )
        .await
        .unwrap();
        // What the other folder has is found; what isn't found might be in
        // a folder left out, so it's left unchecked.
        assert_eq!(found["docs/plan.md"].len(), 1, "{found:?}");
        assert_eq!(real(&found["docs/plan.md"][0]), real(&plan));
        assert!(!found.contains_key("docs/gone.md"), "{found:?}");
        assert!(!found.contains_key("docs/none.md"), "{found:?}");
        // Each alone, beside a folder that's looked through: what it holds
        // isn't drawn missing either.
        for link in &places[..places.len() - 1] {
            let found = locate(
                None,
                &[link.clone(), s(&dir.join("shop"))],
                &strings(&["docs/plan.md", "docs/gone.md"]),
            )
            .await
            .unwrap();
            assert_eq!(found["docs/plan.md"].len(), 1, "{link:?}: {found:?}");
            assert!(!found.contains_key("docs/gone.md"), "{link:?}: {found:?}");
            // Nor is a full path through it.
            let through = format!("{link}/docs/gone.md");
            let found = locate(None, &[], std::slice::from_ref(&through))
                .await
                .unwrap();
            assert!(!found.contains_key(&through), "{link:?}: {found:?}");
        }
    }

    /// WHERE run by `shell` itself, past locate's own checks, with HOME
    /// `home`: what it prints, or None when there's no such shell here. Like
    /// locate, it gives the script LOCATE_SECS, so a walk that never ends
    /// fails the test rather than hangs it.
    fn where_by(
        shell: &str,
        home: &std::path::Path,
        places: &[String],
        paths: &[String],
    ) -> Option<String> {
        let mut script = crate::hc::fake::command(shell)
            .arg("-c")
            .arg(WHERE)
            .arg("sh")
            .arg(places.len().to_string())
            .args(places)
            .args(paths)
            .env("HOME", home)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .ok()?;
        let until = std::time::Instant::now() + std::time::Duration::from_secs(LOCATE_SECS);
        while script.try_wait().unwrap().is_none() {
            if std::time::Instant::now() > until {
                script.kill().unwrap();
                panic!("{shell}: still going after {LOCATE_SECS}s");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let out = script.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "{shell}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// The shells WHERE may meet as `sh`, those here: at least sh and bash.
    fn shells() -> Vec<&'static str> {
        let here: Vec<_> = ["sh", "bash", "dash"]
            .into_iter()
            .filter(|shell| {
                crate::hc::fake::command(shell)
                    .arg("-c")
                    .arg(":")
                    .output()
                    .is_ok()
            })
            .collect();
        assert!(here.len() >= 2, "{here:?}");
        here
    }

    #[test]
    fn the_script_resolves_each_path_before_looking_and_never_into_the_automounted_folders() {
        let dir = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let link = |name: &str, to: &str| std::os::unix::fs::symlink(to, dir.join(name)).unwrap();
        let real = put(&dir, "real/docs/plan.md");
        // Planted links into them, straight or through others; a relative
        // link with `..`; a loop; and chains of 40 and 41 links.
        link("to-net", "/net/attacker.example");
        link("to-NET", "//NET");
        link("to-root", "/");
        link("hop", "to-root");
        link("up", "../");
        link("loop", "loop");
        for (name, length) in [("forty", 40), ("forty-one", 41)] {
            for i in 0..length {
                let to = if i + 1 == length {
                    s(&dir.join("real"))
                } else {
                    format!("{name}{}", i + 1)
                };
                link(&format!("{name}{i}"), &to);
            }
        }
        let d = s(&dir);
        let base = dir.file_name().unwrap().to_string_lossy().into_owned();
        let paths = [
            format!("{d}/to-net/x.md"),
            format!("{d}/to-NET/host/x.md"),
            format!("{d}/to-root/net/host/x.md"),
            format!("{d}/hop/NETWORK/x.md"),
            "//net/host/x.md".to_string(),
            "/./Net/host/x.md".to_string(),
            "/net".to_string(),
            "/proc/self/root/net/host/x.md".to_string(),
            format!("{d}/loop/x.md"),
            format!("{d}/forty-one0/docs/plan.md"),
            // These are looked at, as they resolve.
            format!("{d}/forty0/docs/plan.md"),
            format!("{d}/up/{base}/real/docs/plan.md"),
            format!(
                "{d}/to-root/{}/docs/plan.md",
                s(&dir.join("real")).trim_start_matches('/')
            ),
            format!("{d}/real/docs/gone.md"),
        ];
        let checked = |p: &str| {
            p.contains("/forty0/")
                || p.contains("/up/")
                || p.ends_with("gone.md")
                || (p.contains("/to-root/") && !p.contains("/net/"))
        };
        for shell in shells() {
            let out = where_by(shell, &dir, &[], &paths).unwrap();
            let lines: Vec<&str> = out.lines().collect();
            let mut want: Vec<String> = paths
                .iter()
                .filter(|p| checked(p))
                .map(|p| {
                    if p.ends_with("gone.md") {
                        format!("{p}\t")
                    } else {
                        format!("{p}\t{p}")
                    }
                })
                .collect();
            want.sort();
            let mut got: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
            got.sort();
            assert_eq!(got, want, "{shell}");
            // The file a link chain leads to is the one there.
            assert!(std::path::Path::new(&real).exists());
            // As folders to look in: none of the refused ones is gone into,
            // so a relative path not found stays unchecked.
            for place in [&paths[0], &paths[2], &paths[7], &paths[8], &paths[9]] {
                let place = place
                    .trim_end_matches("/x.md")
                    .trim_end_matches("/docs/plan.md")
                    .to_string();
                let out = where_by(
                    shell,
                    &dir,
                    &[place.clone(), s(&dir.join("real"))],
                    &strings(&["docs/plan.md", "docs/gone.md"]),
                )
                .unwrap();
                assert!(
                    out.contains("docs/plan.md\t") && !out.contains("docs/gone.md"),
                    "{shell} {place}: {out}"
                );
            }
        }
    }

    #[test]
    fn a_home_spelled_with_two_slashes_is_still_the_home_whatever_the_shell() {
        let home = crate::hc::fake::Home::new();
        put(&home, "proj/docs/x.md");
        let at = real(&home.to_string_lossy()).to_string_lossy().into_owned();
        for shell in shells() {
            for home in [at.clone(), format!("/{at}")] {
                for place in [
                    format!("/{at}"),
                    format!("/{at}/."),
                    format!("//{at}/proj/.."),
                ] {
                    // Too much to go through: nothing searched, nothing missing.
                    let out = where_by(
                        shell,
                        std::path::Path::new(&home),
                        std::slice::from_ref(&place),
                        &strings(&["docs/x.md", "docs/gone.md"]),
                    )
                    .unwrap();
                    assert_eq!(out, "", "{shell} HOME={home} {place}");
                }
            }
        }
    }

    #[tokio::test]
    async fn folders_the_automounter_serves_arent_gone_into() {
        let dir = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let plan = put(&dir, "shop/docs/plan.md");
        let wanted = strings(&["docs/plan.md", "docs/gone.md", &plan]);
        // As a tool call the person denied could name them.
        let mounted = [
            "/net/attacker.example/proj",
            "/NET/attacker.example",
            "/Network/Servers/x",
            "~/../../../net/attacker.example",
            "~/../../NET",
        ];
        let mut places = strings(&mounted);
        places.push(s(&dir.join("shop")));
        let found = locate(None, &places, &wanted).await.unwrap();
        // What's found is found; a relative path not found might be in a
        // folder left out, so it's left unchecked.
        assert_eq!(found["docs/plan.md"].len(), 1, "{found:?}");
        assert!(!found.contains_key("docs/gone.md"), "{found:?}");
        assert_eq!(found[&plan].len(), 1);
        // With only those: no relative path is checked.
        let found = locate(None, &strings(&mounted), &wanted).await.unwrap();
        assert_eq!(found.keys().collect::<Vec<_>>(), [&plan]);
        // Each way alone, with a folder that's looked through.
        for way in mounted {
            let found = locate(None, &[way.to_string(), s(&dir.join("shop"))], &wanted)
                .await
                .unwrap();
            assert!(!found.contains_key("docs/gone.md"), "{way}: {found:?}");
        }
    }

    #[tokio::test]
    async fn the_disk_isnt_searched_but_a_home_that_is_a_repository_isnt_the_repository() {
        let home = crate::hc::fake::Home::new();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        // A dotfiles repository in the home folder.
        std::fs::create_dir_all(home.join(".git")).unwrap();
        put(&home, "proj/docs/plan.md");
        put(&home, "elsewhere/docs/other.md");
        let wanted = strings(&["docs/plan.md", "docs/other.md"]);
        let found = locate(None, &[s(&home.join("proj"))], &wanted)
            .await
            .unwrap();
        // The folder is searched, not the home it's in: what isn't in the
        // folder is checked and missing.
        assert_eq!(found["docs/plan.md"].len(), 1);
        assert_eq!(found["docs/other.md"], Vec::<String>::new());
        // The whole disk as a folder: nothing it should hold is checked.
        let found = locate(None, &strings(&["/"]), &wanted).await.unwrap();
        assert!(found.is_empty(), "{found:?}");
    }

    #[tokio::test]
    async fn home_folder_paths_and_folders_are_taken_from_the_home() {
        let home = crate::hc::fake::Home::new();
        let notes = put(&home, "proj/NOTES.md");
        let plan = put(&home, "proj/docs/plan.md");
        let found = locate(
            None,
            &strings(&["~/proj"]),
            &strings(&["~/proj/NOTES.md", "~/proj/GONE.md", "docs/plan.md"]),
        )
        .await
        .unwrap();
        assert_eq!(found["~/proj/NOTES.md"], vec![notes]);
        assert_eq!(found["~/proj/GONE.md"], Vec::<String>::new());
        assert_eq!(found["docs/plan.md"].len(), 1);
        assert_eq!(real(&found["docs/plan.md"][0]), real(&plan));
        // The home itself is too much to go through.
        let found = locate(None, &strings(&["~"]), &strings(&["docs/plan.md"]))
            .await
            .unwrap();
        assert!(found.is_empty(), "{found:?}");
    }
}
