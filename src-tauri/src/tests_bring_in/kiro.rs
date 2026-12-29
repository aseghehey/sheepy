//! Kiro's sessions brought into Sheepy: the stand-in, its logs and leases,
//! and what a test of them shares. How a running one is found
//! (`kiro/found.rs`) and moved (`kiro/moved.rs`); kiro-cli 2's v2 engine,
//! found and moved, in `kiro/v2.rs`.

use super::*;

/// How a running v1 Kiro is found: its lease, its command line, its log's end.
mod found;
/// A v1 Kiro moved into Sheepy's chat and back, and one that quits late.
mod moved;
/// Kiro's v2 engine (kiro-cli 2's own): found by its lock, and moved.
mod v2;

/// The session the stand-in has.
const KID: &str = "sess_00000000-0000-4000-8000-000000000019";

/// Kiro: `acp` is Sheepy's chat (the Agent Client Protocol: initialize,
/// session/load of a session whose log is under ~/.kiro/sessions, else its
/// error); anything else, a terminal.
pub(super) const KIRO: &str = r#"
def log_of(sid):
    return glob.glob(os.path.join(home, ".kiro/sessions/*/%s/messages.jsonl" % sid)) + \
        [p for p in glob.glob(os.path.join(home, ".kiro/sessions/cli/%s.jsonl" % sid)) if os.path.getsize(p)]
if args[:1] != ["acp"]:
    terminal("Kiro (stand-in)" + (" resumed %s" % args[args.index("--resume-id") + 1] if "--resume-id" in args else ""))
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m or "method" not in m:
        continue
    if m["method"] == "session/load" and not log_of(m["params"]["sessionId"]):
        out({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32603, "message": "Session not found"}})
    else:
        out({"jsonrpc": "2.0", "id": m["id"], "result": {}})
"#;

const FOLDER: &str = ".kiro/sessions/9f86d081884c7d65";

/// Session `id`'s log in `home`, its lines' payload types `types`.
fn log(home: &Path, id: &str, types: &[&str]) {
    let folder = home.join(FOLDER).join(id);
    std::fs::create_dir_all(&folder).unwrap();
    let lines: String = types
        .iter()
        .map(|t| format!("{{\"id\":\"1\",\"timestamp\":1,\"payload\":{{\"type\":\"{t}\"}}}}\n"))
        .collect();
    std::fs::write(folder.join("messages.jsonl"), lines).unwrap();
}

/// The lease of session `id` in `home`: its engine is process `engine`,
/// started by `parent`.
fn lease(home: &Path, id: &str, engine: u64, parent: u64) {
    let leases = home.join(".kiro/session-leases");
    std::fs::create_dir_all(&leases).unwrap();
    let text = format!(
        "{{\"sessionId\":\"{id}\",\"pid\":{engine},\"parentPid\":{parent},\"clientName\":\"kiro-cli\"}}"
    );
    std::fs::write(leases.join(format!("{id}.lease")), text).unwrap();
}

const ENGINE: &str = "/opt/kiro/node /opt/kiro/acp-server.js";

/// Kiro as a wrapper starts it, at `pid` under `above`: the kiro-cli the
/// person ran with `args`, the wrapper, the real kiro-cli, its screen, and
/// its engine (`pid` + 4).
fn chain(pid: u64, above: u64, args: &str) -> Vec<(u64, u64, String)> {
    vec![
        (pid, above, format!("kiro-cli {args}")),
        (pid + 1, pid, format!("wrapper --client kiro-cli {args}")),
        (pid + 2, pid + 1, format!("/opt/kiro/kiro-cli {args}")),
        (pid + 3, pid + 2, "/opt/kiro/bun tui.js".into()),
        (pid + 4, pid + 3, ENGINE.into()),
    ]
}

fn runs_these(home: &Path, all: &[(u64, u64, String)]) {
    let list: Vec<fake::Process> = all
        .iter()
        .map(|(pid, ppid, args)| fake::Process::new(fake::my_uid(), *pid, *ppid, args))
        .collect();
    fake::processes(home, &list);
}

/// The look for what runs session `KID`, leaving out `except`, on both systems:
/// they answer the same.
fn copies(home: &Path, except: &[u64]) -> Copies {
    let [linux, macos] = ["Linux", "Darwin"].map(|os| {
        fake::runs_on(home, os);
        let named: Vec<String> = except.iter().map(u64::to_string).collect();
        let out = fake::command("sh")
            .args([
                "-c",
                RESUMERS,
                "sh",
                KID,
                if except.is_empty() { "" } else { "tree" },
                &named.join(" "),
            ])
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(0), "{os}: {out:?}");
        copies_in(&String::from_utf8_lossy(&out.stdout), KID, except)
    });
    assert_eq!(linux.found, macos.found);
    assert_eq!(linux.left_out, macos.left_out);
    let pids = |c: &Copies| {
        c.held
            .iter()
            .map(|h| (h.pid, h.trusts_all))
            .collect::<Vec<_>>()
    };
    assert_eq!(pids(&linux), pids(&macos));
    linux
}

fn found(home: &Path) -> Option<u64> {
    copies(home, &[]).found.map(|f| match f {
        Elsewhere::Process(pid) => pid,
        other => panic!("{other:?}"),
    })
}
