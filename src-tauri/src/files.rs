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
/// - The home folder, then each full path and folder, is first resolved a
///   part at a time from the root (`resolve`): a part that is a link is
///   read and its target walked in its place. One that leads into /net or
///   /Network (any case: the automounter would reach the host named next,
///   so nothing in them is looked at) or /proc (whose links lead
///   anywhere), through a link that can't be read, or past the walk's
///   bounds, isn't checked. The bounds: MOST_PATH_BYTES resolved, at most
///   MOST_PARTS parts added by a link, 40 links for one path (as Linux
///   allows) and 400 in all. The parts a path shares with the one before
///   (locate sorts them) aren't walked again.
/// - A full path is looked at where it resolves to.
/// - A relative one is looked for under the folders and their repositories
///   (the nearest folder up with a .git in it), each from itself, so its
///   depth limit counts from it as FIND_WRITTEN's does. A folder inside
///   another is left out of the outer one's look, so each file is gone
///   through once. A folder whose real path has a control character (a
///   newline would split the list of folders), or that can't be gone
///   through (not a folder, not one this account may read, or below one it
///   may not go through), isn't gone through; one plainly not there has
///   nothing to find. A repository's .git may be a link, walked as any
///   path; one the walk refuses leaves the paths unchecked.
/// - The walk answers what is there itself: nothing below a part that
///   isn't a folder is looked at, and a part that is neither plainly there
///   nor plainly not there (a look failed) leaves the path unchecked.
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
LC_ALL=C
export LC_ALL
nl='
'
x() { case $1 in "~") printf '%s' "$HOME" ;; "~/"*) printf '%s' "$HOME/${1#"~/"}" ;; *) printf '%s' "$1" ;; esac; }
# $1 resolved into $res, or false (see the comment above WHERE); $got
# then says what is there: dir (a folder), other (there, not a folder) or
# none (plainly not there). The walk of the path before is kept: its Kth
# part as written in wpK, and where it led, the links followed by then and
# what was there in wsK, wlK and wgK, for the first $walked parts. $hops
# counts the links followed in the whole look.
hops=0 walked=0
resolve() {
  ifs=$IFS; IFS=/; set -- $1; IFS=$ifs
  res='' links=0 k=0 same=1 left=$# got=dir
  while :; do
    case $res in /[Nn][Ee][Tt] | /[Nn][Ee][Tt][Ww][Oo][Rr][Kk] | /proc) return 1 ;; esac
    # A part as written gone through, its links too: where it led. (Tests
    # are in arithmetic and case: the walk runs a part at a time.)
    case $(($# == left && walked < k)) in 1) eval "ws$k=\$res wl$k=\$links wg$k=\$got"; walked=$k ;; esac
    case $# in 0) break ;; esac
    # Below what isn't a folder nothing is there, and nothing more is
    # looked at.
    if [ "$got" != dir ]; then
      got=none
      break
    fi
    part=$1
    shift
    if [ "$(($# < left))" = 1 ]; then
      left=$#
      case $part in '' | .) continue ;; esac
      k=$((k + 1))
      if [ -n "$same" ] && [ "$k" -le "$walked" ] && eval "[ \"\$wp$k\" = \"\$part\" ]"; then
        eval "res=\$ws$k links=\$wl$k got=\$wg$k"
        continue
      fi
      same='' walked=$((k - 1))
      eval "wp$k=\$part"
    fi
    case $part in
      '' | .) continue ;;
      ..) res=${res%/*}; continue ;;
    esac
    if [ -L "$res/$part" ]; then
      links=$((links + 1)) hops=$((hops + 1))
      [ "$links" -le 40 ] && [ "$hops" -le 400 ] || return 1
      to=$(readlink "$res/$part" && echo .) || return 1
      to=${to%"$nl."}
      case $to in '' | *[[:cntrl:]]*) return 1 ;; /*) res='' ;; esac
      before=$#
      IFS=/; set -- $to "$@"; IFS=$ifs
      [ "$(($# - before))" -le 64 ] || return 1
    else
      up=${res:-/}
      res=$res/$part
      [ "${#res}" -lt 1024 ] || return 1
      [ -d "$res" ] || what || return 1
    fi
  done
  res=${res:-/}
}
# What $res is, as it isn't a folder: $got, or false when that isn't
# plain. There and not a folder, asked again; or not there, in a folder
# this account may go through, by the error itself (ls -d doesn't follow
# a link, so a link lstat missed is there to it). A look that failed (an
# unreadable folder above, a disk error) is neither.
what() {
  if [ -e "$res" ]; then
    [ -d "$res" ] && return 1
    got=other
  else
    [ -x "$up" ] || return 1
    case $(ls -d -- "$res" 2>&1) in *'No such file or directory') got=none ;; *) return 1 ;; esac
  fi
}
# The home folder first, while no links have been followed.
home=''
[ -n "$HOME" ] && resolve "$HOME" && home=$res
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
  if [ "$got" = other ] && [ -f "$res" ]; then printf '%s\t%s\n' "$p" "$f"; else printf '%s\t\n' "$p"; fi
done
[ -n "$wanted" ] && [ -n "$places" ] || exit 0
too_much() { [ "$1" = / ] || case $home/ in "$1"/*) true ;; *) false ;; esac; }
IFS=$nl
dirs=''
all=1
for r in $places; do
  r=$(x "$r")
  resolve "$r" || { all=''; continue; }
  r=$res
  # One plainly gone has nothing; one that can't be gone through might.
  case $got in none) continue ;; other) all=''; continue ;; esac
  [ -r "$r" ] && [ -x "$r" ] || { all=''; continue; }
  case $r in *[[:cntrl:]]*) all=''; continue ;; esac
  if too_much "$r"; then all=''; continue; fi
  # Its repository: the nearest folder up with a .git there, which a link
  # may be, resolved as any path. One that can't be told leaves the
  # paths unchecked.
  top=$r
  while [ -n "$top" ]; do
    if [ -L "$top/.git" ]; then
      resolve "$top/.git" || { all=''; top=''; break; }
      [ "$got" = none ] || break
    elif [ -e "$top/.git" ]; then
      break
    fi
    top=${top%/*}
  done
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
/// can't be looked for, one the automounter serves (`mounted`), with a
/// `..` part (`climbs`) or `too_long`, a relative one with no places, or a
/// relative one not found when a place was left out (it is one of those,
/// or WHERE left it out).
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
        .partition(|p| mounted(p) || climbs(p) || too_long(p));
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
    // In order, so paths that start alike come together and WHERE walks
    // what they share once.
    looked_for.sort_unstable();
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

/// The longest path looked at unasked, in bytes, written or resolved
/// (WHERE's `resolve` keeps to it too): under a Mac's PATH_MAX, 1,024 with
/// the NUL that ends it. A file link is far shorter, and the walk's work
/// grows with a path's length.
const MOST_PATH_BYTES: usize = 1023;

/// The most parts a path looked at unasked may have, and the most a link
/// on the way may add (WHERE): each is a look on the machine.
const MOST_PARTS: usize = 64;

/// Whether `path` is longer than a file link would be (MOST_PATH_BYTES,
/// MOST_PARTS), so it's not looked at.
fn too_long(path: &str) -> bool {
    path.len() > MOST_PATH_BYTES
        || path.split('/').filter(|part| !part.is_empty()).count() > MOST_PARTS
}

/// `path` as WHERE looks for it, if it can: a full path as it is (not one
/// the automounter serves, or one that climbs: the text names it, no one
/// clicked); a relative one (when there are places to look in) as
/// find_written takes it.
fn as_looked_for(path: &str, has_places: bool) -> Option<&str> {
    if too_long(path) {
        return None;
    }
    if path.starts_with('/') || path.starts_with('~') {
        return (place_ok(path) && !mounted(path) && !climbs(path)).then_some(path);
    }
    let written = path.strip_prefix("./").unwrap_or(path);
    (has_places && written_ok(written)).then_some(written)
}

#[cfg(test)]
mod tests;
