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
    let out = hc::sh_read(on, READ, &[path, &known, &max], 30)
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
    let out = hc::sh_read(on, FIND_WRITTEN, &args, 30).await?;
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
    let out = hc::sh_read(on, WHERE, &args, LOCATE_SECS).await?;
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

    /// `script` run by `shell` itself, past locate's own checks, with `env`
    /// besides the harness's: what it prints, or None when there's no such
    /// shell here.
    fn run_where(
        shell: &str,
        script: &str,
        env: &[(&str, &str)],
        places: &[String],
        paths: &[String],
    ) -> Option<String> {
        run_script(shell, script, env, places, paths).map(|(out, _)| out)
    }

    /// How long a script may run in a test before it's taken as hung: far
    /// longer than any takes, even on a busy machine measuring coverage.
    const HANG_SECS: u64 = 60;

    /// As run_where, with what it says on stderr too. A script still going
    /// after HANG_SECS fails the test rather than hangs it.
    fn run_script(
        shell: &str,
        script: &str,
        env: &[(&str, &str)],
        places: &[String],
        paths: &[String],
    ) -> Option<(String, String)> {
        let mut run = crate::hc::fake::command(shell)
            .arg("-c")
            .arg(script)
            .arg("sh")
            .arg(places.len().to_string())
            .args(places)
            .args(paths)
            .envs(env.iter().copied())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .ok()?;
        // Read as it comes, so a full pipe doesn't hold the script up.
        let read = |mut from: Box<dyn std::io::Read + Send>| {
            std::thread::spawn(move || {
                let mut text = String::new();
                from.read_to_string(&mut text).unwrap();
                text
            })
        };
        let out = read(Box::new(run.stdout.take().unwrap()));
        let err = read(Box::new(run.stderr.take().unwrap()));
        let until = std::time::Instant::now() + std::time::Duration::from_secs(HANG_SECS);
        let status = loop {
            if let Some(status) = run.try_wait().unwrap() {
                break status;
            }
            if std::time::Instant::now() > until {
                run.kill().unwrap();
                panic!("{shell}: still going after {HANG_SECS}s");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        };
        let err = err.join().unwrap();
        assert!(status.success(), "{shell}: {err}");
        Some((out.join().unwrap(), err))
    }

    /// WHERE run by `shell` with HOME `home`, as run_where.
    fn where_by(
        shell: &str,
        home: &std::path::Path,
        places: &[String],
        paths: &[String],
    ) -> Option<String> {
        run_where(
            shell,
            WHERE,
            &[("HOME", &home.to_string_lossy())],
            places,
            paths,
        )
    }

    /// The case in WHERE's walk that refuses the folders the automounter
    /// serves, as resolved.
    const REFUSED: &str = "case $res in /[Nn][Ee][Tt] | /[Nn][Ee][Tt][Ww][Oo][Rr][Kk] | /proc)";

    /// WHERE refusing, besides those, the same folders in $STANDIN: a test's
    /// stand-ins, so that links a test plants lead only there and no test
    /// can make the machine look in the real /net or /Network.
    fn where_with_stand_ins() -> String {
        assert_eq!(WHERE.matches(REFUSED).count(), 1);
        WHERE.replace(
            REFUSED,
            r#"case $res in /[Nn][Ee][Tt] | /[Nn][Ee][Tt][Ww][Oo][Rr][Kk] | /proc | "$STANDIN"/[Nn][Ee][Tt] | "$STANDIN"/[Nn][Ee][Tt][Ww][Oo][Rr][Kk] | "$STANDIN"/proc)"#,
        )
    }

    /// WHERE with stand-ins in `dir` (as resolved), HOME `home`, as
    /// run_where.
    fn where_standing_in(
        shell: &str,
        dir: &str,
        home: &str,
        places: &[String],
        paths: &[String],
    ) -> String {
        run_where(
            shell,
            &where_with_stand_ins(),
            &[("HOME", home), ("STANDIN", dir)],
            places,
            paths,
        )
        .unwrap()
    }

    /// Put before WHERE run by bash: each look at a file it makes is logged
    /// to $CALLS, and only looks the watch knows are made at all.
    /// - The tools WHERE runs (readlink, find, ls, awk, sed) are found first,
    ///   then PATH leads nowhere: any other program can't be run, and the
    ///   shell says so.
    /// - `[` and `test` are read as POSIX reads them, by how many
    ///   arguments they have, negations too; a form the watch doesn't know
    ///   is logged UNKNOWN and not made. `cd` and the tools have each
    ///   argument looked at.
    /// - A look at /net or /Network, or in a folder named net, Network or
    ///   proc (any case: the real ones and the stand-ins), is logged and
    ///   not made, so a walk gone wrong can't reach them either.
    /// - The first $FAULTS file tests of $FAULT fail, as a disk error would.
    ///
    /// What the shell itself might open (a redirect, `[[ ]]`, `.`) can't be
    /// watched: `looks_only_as_watched` checks WHERE has none.
    const WATCHED: &str = r#"for _t in readlink find ls awk sed; do
  _p=$(command -v "$_t") || exit 9
  eval "_$_t=\$_p"
done
PATH=/nowhere
_faults=0
looked() {
  for _a in "$@"; do
    case $_a in /*) ;; *) continue ;; esac
    case $_a in
      */[Nn][Ee][Tt]/?* | */[Nn][Ee][Tt][Ww][Oo][Rr][Kk]/?* | */[Pp][Rr][Oo][Cc]/?*)
        printf 'INSIDE %s %s\n' "$_c" "$_a" >> "$CALLS"; return 0 ;;
      */[Nn][Ee][Tt] | */[Nn][Ee][Tt][Ww][Oo][Rr][Kk]) printf 'AT %s %s\n' "$_c" "$_a" >> "$CALLS"; return 0 ;;
      /*) printf 'LOOK %s %s\n' "$_c" "$_a" >> "$CALLS" ;;
    esac
  done
  return 1
}
# Whether a test with these arguments may be made, its files looked at.
form() {
  case $# in
    0 | 1) return 0 ;;
    2)
      case $1 in
        -[nz] | '!') return 0 ;;
        -[bcdefghkLprsSuwxOGN]) looked "$2" && return 1; return 0 ;;
      esac ;;
    3)
      case $2 in
        = | != | -eq | -ne | -lt | -le | -gt | -ge) return 0 ;;
        -ef | -nt | -ot) looked "$1" "$3" && return 1; return 0 ;;
      esac
      case $1 in '!') form "$2" "$3"; return ;; esac ;;
  esac
  printf 'UNKNOWN %s %s\n' "$_c" "$*" >> "$CALLS"
  return 1
}
# Whether this file test is one made to fail.
faulty() {
  case $#:$2 in "2:$FAULT") ;; *) return 1 ;; esac
  case $1 in -[bcdefghkLprsSuwxOGN]) ;; *) return 1 ;; esac
  case $((_faults < ${FAULTS:-0})) in 1) ;; *) return 1 ;; esac
  _faults=$((_faults + 1))
  printf 'FAULT %s %s\n' "$1" "$2" >> "$CALLS"
}
[() {
  _c='['
  case ${!#} in ']') ;; *) printf 'UNKNOWN [ %s\n' "$*" >> "$CALLS"; return 2 ;; esac
  set -- "${@:1:$#-1}"
  form "$@" || return 1
  faulty "$@" && return 1
  builtin test "$@"
}
test() { _c=test; form "$@" || return 1; faulty "$@" && return 1; builtin test "$@"; }
cd() { _c=cd; looked "$@" && return 1; builtin cd "$@"; }
readlink() { _c=readlink; looked "$@" && return 1; "$_readlink" "$@"; }
find() { _c=find; looked "$@" && return 1; "$_find" "$@"; }
ls() { _c=ls; looked "$@" && return 1; "$_ls" "$@"; }
awk() { _c=awk; looked "$@" && return 1; "$_awk" "$@"; }
sed() { _c=sed; looked "$@" && return 1; "$_sed" "$@"; }
"#;

    /// `script` as the shell reads it, less what it can't open a file
    /// with: comment lines, single-quoted text and arithmetic.
    fn bare(script: &str) -> String {
        let code: String = script
            .lines()
            .filter(|line| !line.trim_start().starts_with('#'))
            .map(|line| format!("{line}\n"))
            .collect();
        let mut unquoted = String::new();
        let mut quoted = false;
        for c in code.chars() {
            if c == '\'' {
                quoted = !quoted;
            } else if !quoted {
                unquoted.push(c);
            }
        }
        assert!(!quoted, "an unclosed quote");
        let mut bare = String::new();
        let mut rest = unquoted.as_str();
        while let Some(at) = rest.find("$((") {
            bare.push_str(&rest[..at]);
            let end = rest[at..].find("))").expect("unclosed arithmetic");
            rest = &rest[at + end + 2..];
        }
        bare.push_str(rest);
        bare
    }

    /// Whether `script` opens files only through what WATCHED sees: no
    /// redirect but to /dev/null or stderr to stdout, no `[[ ]]`, no
    /// program run past the functions (`command`, `builtin`, `exec`, a
    /// path), no file read in awk.
    fn looks_only_as_watched(script: &str) -> Result<(), String> {
        let bare = bare(script).replace("2>/dev/null", "").replace("2>&1", "");
        for form in [
            "<", ">", "[[ ", "command ", "builtin ", "exec ", ". /", "/bin/",
        ] {
            if bare.contains(form) {
                return Err(form.to_string());
            }
        }
        for form in ["getline", "system", "close("] {
            if script.contains(form) {
                return Err(form.to_string());
            }
        }
        Ok(())
    }

    #[test]
    fn the_watch_sees_every_kind_of_look_and_makes_none_it_doesnt_know() {
        let dir = crate::hc::fake::Home::new();
        let calls = dir.join("calls");
        let watched = |script: &str| {
            std::fs::write(&calls, "").unwrap();
            let (out, err) = run_script(
                "bash",
                &format!("{WATCHED}{script}"),
                &[("CALLS", &calls.to_string_lossy())],
                &[],
                &[],
            )
            .unwrap();
            (out, err, std::fs::read_to_string(&calls).unwrap())
        };
        // Looks inside, the negated ones too (the forms WHERE had in
        // 64be813: `[ ! -d ]`, `[ ! -r ]`, `[ ! -x ]`, `[ ! -e ]`), aren't
        // made. A root that isn't there stands in for /net and /Network:
        // the watch matches a folder of that name anywhere, and a watch
        // gone wrong then makes the automounter look up nothing.
        let (out, _, seen) = watched(
            "[ -e /proc/self/root ] || [ ! -d /proc/self/root ] || [ ! -r /proc/self/root ] || \
             [ ! -x /proc/self/root ] || [ ! -e /proc/self/root/.git ] || test ! -d /proc/self/root || \
             test -L /no-such-root/net/host || readlink /no-such-root/net/host || ls -d /no-such-root/Network/x || echo refused",
        );
        assert_eq!(out, "refused\n");
        assert_eq!(
            seen,
            [
                "INSIDE [ /proc/self/root",
                "INSIDE [ /proc/self/root",
                "INSIDE [ /proc/self/root",
                "INSIDE [ /proc/self/root",
                "INSIDE [ /proc/self/root/.git",
                "INSIDE test /proc/self/root",
                "INSIDE test /no-such-root/net/host",
                "INSIDE readlink /no-such-root/net/host",
                "INSIDE ls /no-such-root/Network/x",
                ""
            ]
            .join("\n")
        );
        // A form it doesn't know isn't made; a program it doesn't know
        // can't be run.
        let (out, err, seen) =
            watched("[ -e /tmp -a -d /tmp ] || test -e; [ -e /tmp; cat /etc/hostname || echo none");
        assert_eq!(out, "none\n");
        assert!(err.contains("cat"), "{err}");
        assert_eq!(seen, "UNKNOWN [ -e /tmp -a -d /tmp\nUNKNOWN [ -e /tmp\n");
        // What the shell would open itself isn't in WHERE; it would be seen.
        assert_eq!(looks_only_as_watched(WHERE), Ok(()));
        for opens in [
            ": < \"$f\"",
            "[[ -e $f ]]",
            "command [ -e \"$f\" ]",
            "printf x > \"$f\"",
            "awk '{ getline x < f }'",
        ] {
            assert!(looks_only_as_watched(opens).is_err(), "{opens}");
        }
        // A file test made to fail fails, the first times only.
        std::fs::write(&calls, "").unwrap();
        let (out, _) = run_script(
            "bash",
            &format!("{WATCHED}[ -d /tmp ] || echo failed; [ -d /tmp ] && echo then"),
            &[
                ("CALLS", &calls.to_string_lossy()),
                ("FAULT", "/tmp"),
                ("FAULTS", "1"),
            ],
            &[],
            &[],
        )
        .unwrap();
        assert_eq!(out, "failed\nthen\n");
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

    /// `dir`'s path as resolved, links followed.
    fn resolved(dir: &std::path::Path) -> String {
        real(&dir.to_string_lossy()).to_string_lossy().into_owned()
    }

    /// The lines of `out`, sorted.
    fn sorted_lines(out: &str) -> Vec<String> {
        let mut lines: Vec<String> = out.lines().map(str::to_string).collect();
        lines.sort();
        lines
    }

    #[test]
    fn the_script_resolves_each_path_before_looking_and_never_into_the_automounted_folders() {
        let dir = crate::hc::fake::Home::new();
        let d = resolved(&dir);
        let link = |name: &str, to: &str| std::os::unix::fs::symlink(to, dir.join(name)).unwrap();
        let real = put(&dir, "real/docs/plan.md");
        // The stand-ins, with what a look inside would find.
        for stand_in in ["net/attacker.example", "NET/host", "Network/Servers"] {
            put(&dir, &format!("{stand_in}/x.md"));
        }
        // Planted links into them, straight or through others; a relative
        // link with `..`; one to the root; a loop; and chains of 40 and 41
        // links.
        link("to-net", &format!("{d}/net/attacker.example"));
        link("to-NET", &format!("/{d}//NET"));
        link("to-here", &d);
        link("hop", "to-here");
        link("up", "../");
        link("to-root", "/");
        link("loop", "loop");
        // A link adds at most 64 parts.
        link("wide", &"./".repeat(65));
        link("narrow", &"./".repeat(64));
        for (name, length) in [("forty", 40), ("forty-one", 41)] {
            for i in 0..length {
                let to = if i + 1 == length {
                    format!("{d}/real")
                } else {
                    format!("{name}{}", i + 1)
                };
                link(&format!("{name}{i}"), &to);
            }
        }
        let base = dir.file_name().unwrap().to_string_lossy().into_owned();
        let paths = [
            format!("{d}/to-net/x.md"),
            format!("{d}/to-NET/host/x.md"),
            format!("{d}/to-here/net/attacker.example/x.md"),
            format!("{d}/hop/NETWORK/Servers/x.md"),
            format!("{d}/up/{base}/Network/Servers/x.md"),
            format!("/{d}//net/attacker.example/x.md"),
            format!("{d}/./Net/attacker.example/x.md"),
            format!("/proc/self/root{d}/real/docs/plan.md"),
            format!("{d}/to-root/proc/self/root{d}/real/docs/plan.md"),
            format!("{d}/loop/x.md"),
            format!("{d}/forty-one0/docs/plan.md"),
            format!("{d}/wide/real/docs/plan.md"),
            // These are looked at, as they resolve.
            format!("{d}/narrow/real/docs/plan.md"),
            format!("{d}/forty0/docs/plan.md"),
            format!("{d}/up/{base}/real/docs/plan.md"),
            format!("{d}/to-root{d}/real/docs/plan.md"),
            format!("{d}/real/docs/gone.md"),
        ];
        let checked = &paths[12..];
        let mut want: Vec<String> = checked
            .iter()
            .map(|p| {
                if p.ends_with("gone.md") {
                    format!("{p}\t")
                } else {
                    format!("{p}\t{p}")
                }
            })
            .collect();
        want.sort();
        for shell in shells() {
            let out = where_standing_in(shell, &d, &d, &[], &paths);
            assert_eq!(sorted_lines(&out), want, "{shell}");
            // The file a link chain leads to is the one there.
            assert!(std::path::Path::new(&real).exists());
            // As folders to look in: none of the refused ones is gone into,
            // so a relative path not found stays unchecked.
            for place in [&paths[0], &paths[2], &paths[7], &paths[9], &paths[10]] {
                let place = place
                    .trim_end_matches("/x.md")
                    .trim_end_matches("/docs/plan.md")
                    .to_string();
                let out = where_standing_in(
                    shell,
                    &d,
                    &d,
                    &[place.clone(), format!("{d}/real")],
                    &strings(&["docs/plan.md", "docs/gone.md"]),
                );
                assert_eq!(
                    out,
                    format!("docs/plan.md\t{d}/real/docs/plan.md\n"),
                    "{shell} {place}"
                );
            }
        }
    }

    /// WHERE with stand-ins in `dir`, run by bash under WATCHED with HOME
    /// `dir`/home and `env` besides: what it prints, and the looks it made.
    /// It runs nothing the watch doesn't know.
    fn watched_where(
        dir: &str,
        env: &[(&str, &str)],
        places: &[String],
        paths: &[String],
    ) -> (String, String) {
        let calls = format!("{dir}/calls");
        std::fs::write(&calls, "").unwrap();
        let home = format!("{dir}/home");
        let mut all = vec![("HOME", home.as_str()), ("STANDIN", dir), ("CALLS", &calls)];
        all.extend(env);
        let (out, err) = run_script(
            "bash",
            &format!("{WATCHED}{}", where_with_stand_ins()),
            &all,
            places,
            paths,
        )
        .unwrap();
        let seen = std::fs::read_to_string(&calls).unwrap();
        assert_eq!(err, "", "{seen}");
        assert!(
            !seen.contains("UNKNOWN") && !seen.contains("INSIDE"),
            "{seen}"
        );
        (out, seen)
    }

    #[test]
    fn no_look_lands_in_the_automounted_folders_or_their_stand_ins() {
        let dir = crate::hc::fake::Home::new();
        let d = resolved(&dir);
        let bash = |places: &[String], paths: &[String]| watched_where(&d, &[], places, paths);
        let link = |name: &str, to: &str| std::os::unix::fs::symlink(to, dir.join(name)).unwrap();
        std::fs::create_dir_all(dir.join("home")).unwrap();
        let plan = put(&dir, "real/docs/plan.md");
        put(&dir, "work/other/docs/x.md");
        std::fs::create_dir_all(dir.join("work/sub")).unwrap();
        for stand_in in [
            "net/attacker.example",
            "NET",
            "Network/Servers",
            "net/host/repo/docs",
            "proc/self",
        ] {
            put(&dir, &format!("{stand_in}/x.md"));
        }
        link("to-net", &format!("{d}/net/attacker.example"));
        link("to-NET", &format!("{d}//NET"));
        link("via", "to-net");
        link("to-proc", &format!("{d}/proc/self"));
        link("to-here", &d);
        // A repository whose .git is a link into one: no repository.
        link("work/.git", &format!("{d}/net/host/repo"));
        let mut paths = vec![
            // Planted links to the stand-ins.
            format!("{d}/to-net/x.md"),
            format!("{d}/to-NET/x.md"),
            format!("{d}/via/x.md"),
            format!("{d}/to-proc/x.md"),
            format!("{d}/to-here/Network/Servers/x.md"),
            format!("{d}//net/host/repo/docs/x.md"),
            // The real ones, as written only: nothing is planted there.
            "/net/attacker.example/x.md".to_string(),
            "//NET/x.md".to_string(),
            "/./Net/x.md".to_string(),
            "/Network/Servers/x.md".to_string(),
            "/proc/self/root/net/x.md".to_string(),
            format!("/proc/self/root{d}/real/docs/plan.md"),
            // Looked at.
            plan.clone(),
            "docs/x.md".to_string(),
            "docs/plan.md".to_string(),
        ];
        paths.sort();
        let places = [
            format!("{d}/to-net"),
            format!("{d}/via"),
            format!("{d}/work/sub"),
            format!("/proc/self/root{d}/real"),
            "/net/host".to_string(),
            "/Network/Servers".to_string(),
            format!("{d}/real"),
        ];
        let (out, seen) = bash(&places, &paths);
        // Only the file looked at is found; the refused folders, and the
        // .git link into a stand-in, leave the relative paths not found
        // unchecked.
        assert_eq!(
            sorted_lines(&out),
            [format!("{plan}\t{plan}"), format!("docs/plan.md\t{plan}"),],
            "{seen}"
        );
        assert!(!seen.contains("INSIDE"), "{seen}");
        assert!(seen.contains(&format!("LOOK [ {plan}")), "{seen}");
    }

    #[test]
    fn a_repository_whose_git_is_a_link_is_the_repository_it_leads_to() {
        let dir = crate::hc::fake::Home::new();
        let d = resolved(&dir);
        put(&dir, "work/other/docs/x.md");
        put(&dir, "net/host/repo/x.md");
        std::fs::create_dir_all(dir.join("work/sub")).unwrap();
        std::fs::create_dir_all(dir.join("git/work.git")).unwrap();
        let git = dir.join("work/.git");
        let found = format!("docs/x.md\t{d}/work/other/docs/x.md\n");
        let cases: [(&str, &dyn Fn(), String); 5] = [
            // Into a stand-in: refused, so unchecked, never missing.
            (
                "into net",
                &|| std::os::unix::fs::symlink(format!("{d}/net/host/repo"), &git).unwrap(),
                String::new(),
            ),
            // To a git folder elsewhere, as Google's repo tool lays them out.
            (
                "to a folder",
                &|| std::os::unix::fs::symlink("../git/work.git", &git).unwrap(),
                found.clone(),
            ),
            // To nothing: no repository.
            (
                "to nothing",
                &|| std::os::unix::fs::symlink(format!("{d}/git/none.git"), &git).unwrap(),
                "docs/x.md\t\n".to_string(),
            ),
            // A file, as in a worktree or a submodule, or a folder.
            (
                "a file",
                &|| std::fs::write(&git, "gitdir: ../git/work.git\n").unwrap(),
                found.clone(),
            ),
            (
                "a folder",
                &|| std::fs::create_dir(&git).unwrap(),
                found.clone(),
            ),
        ];
        for (name, make, want) in cases {
            make();
            for shell in shells() {
                let out = where_standing_in(
                    shell,
                    &d,
                    &format!("{d}/home"),
                    &[format!("{d}/work/sub")],
                    &strings(&["docs/x.md"]),
                );
                assert_eq!(out, want, "{shell} {name}");
            }
            if git.is_dir() && !git.is_symlink() {
                std::fs::remove_dir(&git).unwrap();
            } else {
                std::fs::remove_file(&git).unwrap();
            }
        }
    }

    #[test]
    fn a_folder_below_one_this_account_cant_go_through_leaves_the_paths_unchecked() {
        let dir = crate::hc::fake::Home::new();
        // Root goes through any folder, so it can't be locked out of one.
        if crate::hc::fake::command("id")
            .arg("-u")
            .output()
            .unwrap()
            .stdout
            == b"0\n"
        {
            return;
        }
        use std::os::unix::fs::PermissionsExt;
        let d = resolved(&dir);
        put(&dir, "shop/docs/plan.md");
        put(&dir, "locked/sub/docs/gone.md");
        let locked = dir.join("locked");
        for mode in [0o600, 0o000] {
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(mode)).unwrap();
            for shell in shells() {
                let out = where_standing_in(
                    shell,
                    &d,
                    &format!("{d}/home"),
                    &[format!("{d}/locked/sub"), format!("{d}/shop")],
                    &strings(&["docs/plan.md", "docs/gone.md"]),
                );
                assert_eq!(
                    out,
                    format!("docs/plan.md\t{d}/shop/docs/plan.md\n"),
                    "{shell} {mode:o}"
                );
                // As a full path: unchecked too.
                let gone = format!("{d}/locked/sub/docs/gone.md");
                let out = where_standing_in(shell, &d, &d, &[], std::slice::from_ref(&gone));
                assert_eq!(out, "", "{shell} {mode:o}");
            }
        }
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[test]
    fn a_look_that_fails_leaves_the_path_unchecked_and_nothing_past_it_is_looked_at() {
        let dir = crate::hc::fake::Home::new();
        let d = resolved(&dir);
        std::fs::create_dir_all(dir.join("home")).unwrap();
        put(&dir, "proc/self/x.md");
        put(&dir, "proc/self/docs/y.md");
        std::fs::create_dir_all(dir.join("a")).unwrap();
        std::os::unix::fs::symlink(format!("{d}/proc/self"), dir.join("a/to-proc")).unwrap();
        let a = format!("{d}/a");
        let full = format!("{a}/to-proc/x.md");
        for faults in ["2", "99"] {
            let fault = [("FAULT", a.as_str()), ("FAULTS", faults)];
            // The folder the link is in fails its first looks (a disk
            // error): neither the file through it nor the folders through it
            // are looked at, and none is drawn missing.
            let (out, seen) = watched_where(&d, &fault, &[], std::slice::from_ref(&full));
            assert_eq!(out, "", "{faults}: {seen}");
            assert!(seen.contains("FAULT"), "{seen}");
            assert!(!seen.contains(&format!("{a}/to-proc/")), "{seen}");
            for place in [format!("{a}/to-proc/docs"), format!("{a}/to-proc")] {
                let (out, seen) = watched_where(
                    &d,
                    &fault,
                    std::slice::from_ref(&place),
                    &strings(&["y.md", "docs/y.md"]),
                );
                assert_eq!(out, "", "{faults} {place}: {seen}");
            }
        }
        // With no fault, the link is walked and refused.
        let (out, _) = watched_where(&d, &[], &[], std::slice::from_ref(&full));
        assert_eq!(out, "");
        // A part that is plainly a file, or plainly not there, is missing
        // whatever is written after it, and that isn't looked at.
        put(&dir, "a/file.md");
        let (out, seen) = watched_where(
            &d,
            &[],
            &[],
            &[
                format!("{a}/file.md/to-proc/x.md"),
                format!("{a}/none/to-proc/x.md"),
            ],
        );
        assert_eq!(
            sorted_lines(&out),
            [
                format!("{a}/file.md/to-proc/x.md\t"),
                format!("{a}/none/to-proc/x.md\t")
            ]
        );
        assert!(!seen.contains("/to-proc"), "{seen}");
    }

    /// The most looks at files WHERE may make for a path of a kilobyte that
    /// isn't there.
    const MOST_LOOKS_PER_PATH: usize = 10;

    /// `count` paths in `dir` of about 1,000 bytes each, made of `part`
    /// after a first part of their own.
    fn long_paths(dir: &str, count: usize, part: &str) -> Vec<String> {
        (0..count)
            .map(|i| {
                let mut path = format!("{dir}/{i:03}");
                while path.len() < 1000 - part.len() - 1 {
                    path.push('/');
                    path.push_str(part);
                }
                path.push_str("/x.md");
                assert!(path.len() < 1024, "{path}");
                path
            })
            .collect()
    }

    #[test]
    fn two_hundred_paths_of_a_kilobyte_cost_a_few_looks_each_whatever_their_parts() {
        let dir = crate::hc::fake::Home::new();
        let d = resolved(&dir);
        std::fs::create_dir_all(dir.join("home")).unwrap();
        // Under 64 parts, as locate lets through, and of 500 (it doesn't).
        for part in ["aaaaaaaaaaaaaaa", "a"] {
            let paths = long_paths(&d, MOST_PATHS, part);
            for shell in shells() {
                let out = where_standing_in(shell, &d, &d, &[], &paths);
                assert_eq!(out.lines().count(), MOST_PATHS, "{shell}");
                assert!(out.lines().all(|l| l.ends_with('\t')), "{shell}");
            }
            // The work, counted as the looks at files the script makes: a
            // few for each path, past the folder they're all in, however many
            // parts follow (a walk of each part would make 60 or 500).
            let (out, seen) = watched_where(&d, &[], &[], &paths);
            assert_eq!(out.lines().count(), MOST_PATHS);
            let looks = seen.lines().count();
            assert!(
                looks <= MOST_LOOKS_PER_PATH * MOST_PATHS,
                "{part}: {looks} looks"
            );
        }
    }

    #[test]
    fn the_links_followed_in_one_look_are_bounded_and_the_rest_left_unchecked() {
        let dir = crate::hc::fake::Home::new();
        let d = resolved(&dir);
        // The home folder through a link (1), then 200 paths through links,
        // none shared: 10 each, but 9 for the 40th and 1 for the 41st. The
        // 400 links reach the first 40.
        let home = format!("{d}/home");
        put(&dir, "home/y.md");
        std::os::unix::fs::symlink(&home, dir.join("to-home")).unwrap();
        let paths: Vec<String> = (0..MOST_PATHS)
            .map(|i| {
                std::os::unix::fs::symlink(".", dir.join(format!("s{i:03}"))).unwrap();
                put(&dir, &format!("x{i:03}.md"));
                let links = match i {
                    39 => 9,
                    40 => 1,
                    _ => 10,
                };
                format!("{d}{}/x{i:03}.md", format!("/s{i:03}").repeat(links))
            })
            .collect();
        for shell in shells() {
            // The home folder, walked first, is still too much to go through.
            let out = where_standing_in(
                shell,
                &d,
                &format!("{d}/to-home"),
                std::slice::from_ref(&home),
                &[paths.clone(), strings(&["y.md"])].concat(),
            );
            let want: Vec<String> = paths[..40].iter().map(|p| format!("{p}\t{p}")).collect();
            assert_eq!(sorted_lines(&out), want, "{shell}");
        }
    }

    #[tokio::test]
    async fn the_start_paths_share_is_walked_once_in_whatever_order_they_come() {
        let dir = crate::hc::fake::Home::new();
        let d = resolved(&dir);
        // Two chains of 30 links to the same folder, and 100 files there
        // asked through each, one through the one, then through the other.
        for chain in ["a", "b"] {
            for i in 0..30 {
                let to = if i == 29 {
                    "files".to_string()
                } else {
                    format!("{chain}{}", i + 1)
                };
                std::os::unix::fs::symlink(&to, dir.join(format!("{chain}{i}"))).unwrap();
            }
        }
        let mut paths = vec![];
        for i in 0..MOST_PATHS / 2 {
            put(&dir, &format!("files/f{i:03}.md"));
            paths.push(format!("{d}/a0/f{i:03}.md"));
            paths.push(format!("{d}/b0/f{i:03}.md"));
        }
        let found = locate(None, &[], &paths).await.unwrap();
        assert_eq!(found.len(), MOST_PATHS);
        for path in &paths {
            assert_eq!(found[path], std::slice::from_ref(path), "{path}");
        }
    }

    #[tokio::test]
    async fn a_path_too_long_to_be_a_link_or_a_folder_isnt_looked_at() {
        let dir = crate::hc::fake::Home::new();
        let d = resolved(&dir);
        // Of parts a folder may have (at most 255 bytes).
        let at = |length: usize| {
            let mut path = d.clone();
            while length - path.len() - 5 > 201 {
                path.push_str(&format!("/{}", "a".repeat(99)));
            }
            path.push_str(&format!("/{}/x.md", "a".repeat(length - path.len() - 6)));
            assert_eq!(path.len(), length);
            path
        };
        let parts = |count: usize| format!("{d}{}/x.md", "/a".repeat(count - d.split('/').count()));
        let (fits, long) = (at(1023), at(1024));
        let (few, many) = (parts(64), parts(65));
        assert_eq!(few.split('/').count() - 1, 64);
        let found = locate(
            None,
            &[],
            &[fits.clone(), long.clone(), few.clone(), many.clone()],
        )
        .await
        .unwrap();
        assert_eq!(found.get(&fits), Some(&vec![]));
        assert_eq!(found.get(&few), Some(&vec![]));
        assert!(
            !found.contains_key(&long) && !found.contains_key(&many),
            "{found:?}"
        );
        // Written through a link to the root, so it resolves shorter: still
        // the length as written.
        std::os::unix::fs::symlink("/", dir.join("to-root")).unwrap();
        let through = |length: usize| {
            let start = format!("{d}/to-root{d}/real");
            let mut left = length - start.len() - 5;
            let mut path = start;
            while left > 201 {
                path.push_str(&format!("/{}", "b".repeat(99)));
                left -= 100;
            }
            path.push_str(&format!("/{}/x.md", "c".repeat(left - 1)));
            assert_eq!(path.len(), length);
            let resolved = path.replacen(&format!("{d}/to-root"), "", 1);
            put(std::path::Path::new("/"), &resolved);
            (path, resolved)
        };
        let ((fits, there), (long, _)) = (through(1023), through(1024));
        let found = locate(None, &[], &[fits.clone(), long.clone()])
            .await
            .unwrap();
        assert_eq!(found.get(&fits), Some(&vec![fits.clone()]), "{there}");
        assert!(!found.contains_key(&long), "{found:?}");
        // As a folder: left out, so the relative paths not found elsewhere
        // stay unchecked; and a relative path of 65 parts isn't looked for.
        put(&dir, "shop/docs/plan.md");
        let deep = "a/".repeat(64) + "x.md";
        for place in [
            at(1029).trim_end_matches("/x.md").to_string(),
            many.trim_end_matches("/x.md").to_string() + "/a",
        ] {
            let found = locate(
                None,
                &[place, format!("{d}/shop")],
                &strings(&["docs/plan.md", "docs/gone.md", &deep]),
            )
            .await
            .unwrap();
            assert_eq!(found["docs/plan.md"], [format!("{d}/shop/docs/plan.md")]);
            assert!(
                !found.contains_key("docs/gone.md") && !found.contains_key(&deep),
                "{found:?}"
            );
        }
    }

    #[test]
    fn a_file_reached_through_links_past_the_path_limit_is_left_unchecked() {
        let dir = crate::hc::fake::Home::new();
        let d = resolved(&dir);
        // A folder whose real path is 1,500 bytes, reached by a short link.
        let deep = format!("{d}/{}", vec!["d".repeat(200); 7].join("/"));
        put(std::path::Path::new(&deep), "x.md");
        std::os::unix::fs::symlink(&deep, dir.join("short")).unwrap();
        // And a file whose real path is past the system's limit (4,096 on
        // Linux), reached through two links: made a folder at a time, each
        // from the one before.
        let built = crate::hc::fake::command("python3")
            .arg("-c")
            .arg(
                r#"import os, sys
d, name = sys.argv[1], "d" * 200
os.mkdir(d + "/long")
at = os.open(d + "/long", os.O_RDONLY)
for i in range(25):
    os.mkdir(name, dir_fd=at)
    at = os.open(name, os.O_RDONLY, dir_fd=at)
    if i == 14:
        os.symlink(d + "/long/" + "/".join([name] * 15), d + "/l1")
        os.symlink("/".join([name] * 10), "l2", dir_fd=at)
os.close(os.open("x.md", os.O_WRONLY | os.O_CREAT, 0o644, dir_fd=at))"#,
            )
            .arg(&d)
            .status()
            .unwrap();
        assert!(built.success());
        for shell in shells() {
            let out = where_standing_in(
                shell,
                &d,
                &d,
                &[],
                &[format!("{d}/short/x.md"), format!("{d}/l1/l2/x.md")],
            );
            assert_eq!(out, "", "{shell}");
            // As folders: left out.
            let out = where_standing_in(
                shell,
                &d,
                &format!("{d}/home"),
                &[format!("{d}/short")],
                &strings(&["x.md", "gone.md"]),
            );
            assert_eq!(out, "", "{shell}");
        }
    }

    #[test]
    fn a_folder_that_cant_be_gone_through_leaves_the_paths_unchecked_one_gone_doesnt() {
        let dir = crate::hc::fake::Home::new();
        let d = resolved(&dir);
        put(&dir, "shop/docs/plan.md");
        let file = put(&dir, "a-file");
        let locked = dir.join("locked");
        std::fs::create_dir(&locked).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        // Root goes through any folder, so it can't be locked out of one.
        let lockable = std::fs::read_dir(&locked).is_err();
        let home = format!("{d}/home");
        let mut places = vec![file];
        // One that can be gone into but not read: its files can't be found.
        let unreadable = dir.join("unreadable");
        put(&unreadable, "docs/gone.md");
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o300)).unwrap();
        if lockable {
            places.push(resolved(&locked));
            places.push(format!("{d}/unreadable"));
        }
        for shell in shells() {
            for place in &places {
                let out = where_standing_in(
                    shell,
                    &d,
                    &home,
                    &[place.clone(), format!("{d}/shop")],
                    &strings(&["docs/plan.md", "docs/gone.md"]),
                );
                assert_eq!(
                    out,
                    format!("docs/plan.md\t{d}/shop/docs/plan.md\n"),
                    "{shell} {place}"
                );
            }
            let out = where_standing_in(
                shell,
                &d,
                &home,
                &[format!("{d}/gone"), format!("{d}/shop")],
                &strings(&["docs/gone.md"]),
            );
            assert_eq!(out, "docs/gone.md\t\n", "{shell}");
        }
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o700)).unwrap();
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
