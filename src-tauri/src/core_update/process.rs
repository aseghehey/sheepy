//! An update's own process, as a later Sheepy sees it: herdr-core's
//! `update` or `machine update`, which this computer runs, outlives a
//! Sheepy that stopped (decision 28). A pid alone isn't the process: one
//! given out again later is another's, so a process is its pid and its
//! start, as STOP in lib.rs tells them apart: /proc/<pid>/stat's field 22
//! on Linux, ps's `lstart` elsewhere (macOS, no /proc).

use std::path::Path;

/// A process: its pid and when it started.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Process {
    pub pid: u32,
    /// Its start, in one word (ps's spaces as `_`).
    pub start: String,
}

/// What's seen of a pid now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Seen {
    /// A process runs as it, started at this (`Process::start`).
    Runs(String),
    /// None does (or one that ended, not yet reaped).
    Gone,
    /// It can't be told: why.
    Unknown(String),
}

/// What's seen of `pid` on this computer now.
pub async fn seen(pid: u32) -> Seen {
    if cfg!(target_os = "linux") {
        seen_in_proc(Path::new("/proc"), pid)
    } else {
        seen_by_ps(Path::new("/bin/ps"), pid).await
    }
}

/// Whether `p` still runs: its pid, with its start. Anything else (gone,
/// another start: its pid given out again, or it can't be told) is no.
pub async fn still_runs(p: &Process) -> bool {
    still(&seen(p.pid).await, p)
}

/// `still_runs`, of what was `seen`.
pub fn still(seen: &Seen, p: &Process) -> bool {
    matches!(seen, Seen::Runs(start) if *start == p.start)
}

/// `seen` from a /proc (`proc`): its stat's state (Z: ended, not reaped)
/// and field 22, its start in clock ticks since boot.
pub fn seen_in_proc(proc: &Path, pid: u32) -> Seen {
    if !proc.join("self/stat").is_file() {
        return Seen::Unknown(format!("{} can't be read", proc.display()));
    }
    let stat = match std::fs::read_to_string(proc.join(pid.to_string()).join("stat")) {
        Ok(s) => s,
        Err(_) if !proc.join(pid.to_string()).exists() => return Seen::Gone,
        Err(e) => return Seen::Unknown(format!("process {pid} can't be read: {e}")),
    };
    // The name (field 2, in brackets) may hold spaces and brackets.
    let Some((_, fields)) = stat.rsplit_once(") ") else {
        return Seen::Unknown(format!("process {pid}'s stat says something unexpected"));
    };
    let fields: Vec<&str> = fields.split_whitespace().collect();
    match (fields.first(), fields.get(19)) {
        (Some(&"Z"), _) => Seen::Gone,
        (Some(_), Some(start)) if start.chars().all(|c| c.is_ascii_digit()) => {
            Seen::Runs(start.to_string())
        }
        _ => Seen::Unknown(format!("process {pid}'s stat says something unexpected")),
    }
}

/// `seen` from ps (`ps`): its state (Z: ended, not reaped) and `lstart`.
/// One it lists nothing for is gone only once it's seen to list this
/// process: a ps that lists nothing can't tell.
pub async fn seen_by_ps(ps: &Path, pid: u32) -> Seen {
    let listed = |pid: u32| async move {
        crate::hc::local_command(ps)
            .args(["-o", "stat=", "-o", "lstart=", "-p", &pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .output()
            .await
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    };
    let words = match listed(pid).await {
        Ok(w) => w,
        Err(e) => return Seen::Unknown(format!("ps can't be run: {e}")),
    };
    let mut parts = words.split_whitespace();
    match parts.next() {
        Some(state) if state.starts_with('Z') => Seen::Gone,
        Some(_) => {
            let start: Vec<&str> = parts.collect();
            match start.is_empty() {
                true => Seen::Unknown(format!("ps gave no start for process {pid}")),
                false => Seen::Runs(start.join("_")),
            }
        }
        None => match listed(std::process::id()).await {
            Ok(me) if !me.is_empty() => Seen::Gone,
            _ => Seen::Unknown("ps can't list processes".into()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A /proc of a test's own: `stats`, by pid; and `self` (a readable
    /// /proc has it) unless `readable` is false.
    fn proc_of(stats: &[(u32, &str)], readable: bool) -> crate::hc::fake::Folder {
        let f = crate::hc::fake::Folder::new();
        if readable {
            f.write("self/stat", "1 (sh) S 0");
        }
        for (pid, stat) in stats {
            f.write(&format!("{pid}/stat"), stat);
        }
        f
    }

    /// A stat line whose state is `state` and start (field 22) `start`,
    /// with a name that has spaces and a bracket.
    fn stat(pid: u32, state: &str, start: &str) -> String {
        let between = "1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0";
        format!("{pid} (hc update) x) {state} {between} {start} 1000 1")
    }

    #[test]
    fn proc_tells_a_process_by_its_start_and_fails_open() {
        let p = proc_of(
            &[
                (10, &stat(10, "S", "4242")),
                (11, &stat(11, "Z", "4243")),
                (12, "12 (odd"),
            ],
            true,
        );
        assert_eq!(seen_in_proc(p.path(), 10), Seen::Runs("4242".into()));
        assert_eq!(seen_in_proc(p.path(), 11), Seen::Gone, "ended, unreaped");
        assert_eq!(seen_in_proc(p.path(), 13), Seen::Gone, "none");
        assert!(matches!(seen_in_proc(p.path(), 12), Seen::Unknown(_)));
        // A /proc that can't be read tells nothing: never "gone".
        let hidden = proc_of(&[(10, &stat(10, "S", "4242"))], false);
        assert!(matches!(seen_in_proc(hidden.path(), 10), Seen::Unknown(_)));
        // The same pid with another start: another process.
        let me = Process {
            pid: 10,
            start: "4241".into(),
        };
        assert!(
            !still(&seen_in_proc(p.path(), 10), &me),
            "a pid given again"
        );
        assert!(still(
            &seen_in_proc(p.path(), 10),
            &Process {
                start: "4242".into(),
                ..me
            }
        ));
    }

    /// A stand-in for ps: what it prints for `-p <pid>`, by pid (nothing
    /// for any other), and whether it lists anything at all.
    fn ps_of(
        dir: &crate::hc::fake::Folder,
        listed: &[(u32, &str)],
        works: bool,
    ) -> std::path::PathBuf {
        let arms: String = listed
            .iter()
            .map(|(pid, line)| format!("  {pid}) echo '{line}' ;;\n"))
            .collect();
        let body = match works {
            true => format!(
                "#!/bin/sh\neval \"p=\\${{$#}}\"\ncase \"$p\" in\n{arms}  {}) echo 'S Sat Dec 27 01:00:00 2026' ;;\n  *) exit 1 ;;\nesac\n",
                std::process::id()
            ),
            false => "#!/bin/sh\nexit 1\n".to_string(),
        };
        let path = dir.write("ps", &body);
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[tokio::test]
    async fn ps_tells_a_process_by_its_start_and_fails_open() {
        let dir = crate::hc::fake::Folder::new();
        let ps = ps_of(
            &dir,
            &[
                (10, "Ss   Sat Dec 27 01:22:33 2026"),
                (11, "Z+ Sat Dec 27 01:22:34 2026"),
                (12, "S"),
            ],
            true,
        );
        assert_eq!(
            seen_by_ps(&ps, 10).await,
            Seen::Runs("Sat_Dec_27_01:22:33_2026".into())
        );
        assert_eq!(seen_by_ps(&ps, 11).await, Seen::Gone, "ended, unreaped");
        assert_eq!(
            seen_by_ps(&ps, 13).await,
            Seen::Gone,
            "ps lists others, not it"
        );
        assert!(
            matches!(seen_by_ps(&ps, 12).await, Seen::Unknown(_)),
            "no start"
        );
        // A ps that lists nothing, or none at all: it can't be told.
        let broken = ps_of(&crate::hc::fake::Folder::new(), &[], false);
        assert!(matches!(seen_by_ps(&broken, 10).await, Seen::Unknown(_)));
        let none = dir.path().join("no-ps");
        assert!(matches!(seen_by_ps(&none, 10).await, Seen::Unknown(_)));
    }

    /// This computer's own: this process runs, with the same start each
    /// time; one that ended is gone.
    #[tokio::test]
    async fn this_computers_processes_are_told_apart() {
        let me = std::process::id();
        let Seen::Runs(start) = seen(me).await else {
            panic!("this process: {:?}", seen(me).await)
        };
        let p = Process { pid: me, start };
        assert!(still_runs(&p).await);
        let mut child = crate::hc::fake::command("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert_eq!(seen(pid).await, Seen::Gone);
        assert!(
            !still_runs(&Process {
                pid: me,
                start: "another".into()
            })
            .await
        );
    }
}
