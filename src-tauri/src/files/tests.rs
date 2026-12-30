//! files.rs's tests, by topic in tests/, and what they share: files put
//! in a fake home, and WHERE run by each shell here, under a watch of the
//! looks it makes.

use super::*;

mod home;
mod limits;
mod locate;
mod read;
mod walk;

/// A file at `rel` under `dir`, with its folders.
fn put(dir: &std::path::Path, rel: &str) -> String {
    let f = dir.join(rel);
    std::fs::create_dir_all(f.parent().unwrap()).unwrap();
    std::fs::write(&f, "x").unwrap();
    f.to_string_lossy().into_owned()
}

/// `path` with its links resolved, for comparing a file found with the
/// one put there (macOS's temporary folder is under a link).
fn real(path: &str) -> std::path::PathBuf {
    std::fs::canonicalize(path).unwrap()
}

fn strings(list: &[&str]) -> Vec<String> {
    list.iter().map(|p| p.to_string()).collect()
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
