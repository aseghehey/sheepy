//! The observer against a herdr-core stand-in: what it asks, what it
//! doesn't, and what it makes of the answers, for the ways Dec 18 went wrong
//! and those the design names (docs/design/sessions.md, "Testing").

use super::observe::{self, MachineFacts};
use super::record::{EndKind, Record};
use crate::hc::fake::{
    self, Herdr,
    answer::{Answer, Exec, Kind},
};
use serde_json::{Value, json};
use std::path::Path;

/// A stand-in answering from files a test (re)writes in its `work` folder:
/// `<name>.sh`, each an answer's script. `exec` on a machine is told by
/// what it runs: holders (`server status`) or helpers (`.sheepy/agents`).
/// `<name>.busy`, a count: that many answers are herdr-core's "16 execs are
/// running already" first.
const SCRIPT: &str = r#"d="$HERDR_STAND_IN/work"
answer() {
  if [ -f "$d/$1.busy" ] && [ "$(cat "$d/$1.busy")" -gt 0 ]; then
    echo $(( $(cat "$d/$1.busy") - 1 )) > "$d/$1.busy"
    sh "$d/busy.sh"; exit
  fi
  if [ -f "$d/$1.sh" ]; then sh "$d/$1.sh"; else sh "$d/missing.sh" "$1"; fi
  exit
}
case "$1" in
  machine) answer machines ;;
  server) answer status ;;
  ls) if [ "$3" = "--on" ]; then answer "ls-$4"; else answer ls; fi ;;
  get) answer "get-$(printf '%s' "$2" | tr / _)" ;;
  exec)
    case "$*" in
      *"server status"*) answer "status-$4" ;;
      *".sheepy/agents"*) answer "helpers-$4" ;;
    esac ;;
esac
answer unknown
"#;

struct Stand {
    herdr: Herdr,
}

impl Stand {
    fn new() -> Stand {
        let s = Stand {
            herdr: Herdr::new(SCRIPT),
        };
        s.put(
            "busy",
            &Answer::error(
                Kind::Unavailable,
                "16 execs are running already",
                "try again when one is done",
            ),
        );
        s.put("missing", &crate::answers::not_found("t0"));
        s.put("machines", &Answer::ok(&json!({"machines": []})));
        s
    }

    fn work(&self) -> std::path::PathBuf {
        self.herdr.dir().join("work")
    }

    fn put(&self, name: &str, a: &Answer) {
        std::fs::write(self.work().join(format!("{name}.sh")), a.script()).unwrap();
    }

    fn ok(&self, name: &str, v: Value) {
        self.put(name, &Answer::ok(&v));
    }

    fn exec(&self, name: &str, stdout: &str) {
        self.put(name, &Exec::exited(0, stdout, "").answer());
    }

    fn busy(&self, name: &str, times: u32) {
        std::fs::write(self.work().join(format!("{name}.busy")), times.to_string()).unwrap();
    }

    fn calls(&self, starting: &[&str]) -> usize {
        self.herdr
            .calls()
            .iter()
            .filter(|c| c.iter().zip(starting).all(|(a, b)| a == b) && c.len() >= starting.len())
            .count()
    }

    /// This computer's holders.
    fn holders(&self, all: &[&str], current: Option<&str>) {
        let holders: Vec<Value> = all
            .iter()
            .map(|h| json!({"instance": h, "current": Some(*h) == current}))
            .collect();
        let holder = current
            .map(|c| json!({"instance": c, "current": true}))
            .unwrap_or(Value::Null);
        self.ok("status", json!({"holder": holder, "holders": holders}));
    }

    /// This computer's terminals: each (id, what runs) a live claude
    /// resuming `asid`.
    fn terminals(&self, list: &[(&str, &str)]) {
        let summary: Vec<Value> =
            list.iter().map(|(t, _)| json!({"address": t, "state": "live", "agent": "claude-code", "cwd": "/srv/shop"})).collect();
        self.ok("ls", json!({"terminals": summary}));
        for (t, asid) in list {
            self.ok(&format!("get-{t}"), plain(t, asid));
        }
    }
}

fn plain(address: &str, asid: &str) -> Value {
    json!({
        "address": address, "state": "live", "cwd": "/srv/shop", "labels": {},
        "argv": ["claude", "--resume", asid],
        "foreground": {"argv": ["claude", "--resume", asid], "cwd": "/srv/shop", "name": "claude"},
        "status": {"app": "claude-code", "state": "idle"}
    })
}

fn helper_terminal(address: &str, key: &str) -> Value {
    json!({
        "address": address, "state": "live", "cwd": "/srv/shop",
        "labels": {"sheepy.helper": key, "sheepy.agent": "claude", "sheepy.group": "WIP"},
        "argv": ["python3", "-I", "-c", "..."], "foreground": {"argv": ["python3"], "name": "python3"},
        "status": {"state": "idle"}
    })
}

fn by_name<'a>(facts: &'a [MachineFacts], name: &str) -> &'a MachineFacts {
    facts
        .iter()
        .find(|m| m.name == name)
        .unwrap_or_else(|| panic!("no facts of {name:?}"))
}

fn ids(m: &MachineFacts) -> Vec<&str> {
    m.terminals.iter().map(|t| t.terminal_id.as_str()).collect()
}

fn write_state(home: &Path, key: &str, state: &Value) {
    let dir = home.join(".sheepy/agents").join(key);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("state"), state.to_string()).unwrap();
}

const KEY1: &str = "0123456789abcdef";
const KEY2: &str = "fedcba9876543210";
const A1: &str = "aaaa1111-0000-4000-8000-000000000001";
const B2: &str = "bbbb2222-0000-4000-8000-000000000002";
const C3: &str = "cccc3333-0000-4000-8000-000000000003";

/// Everything read, from this computer and a machine; a shell's terminal
/// and a machine out of reach not asked; a terminal gone since the list
/// passed over; a plain agent with no conversation to tell it by said; a
/// machine's helpers and holders read through its 16 execs, tried again
/// while they're all taken.
#[tokio::test]
async fn this_computer_and_a_machine_are_read_and_only_read() {
    let home = fake::Home::new();
    let s = Stand::new();
    s.ok("machines", json!({"machines": [{"name": "vps", "state": "connected"}, {"name": "far", "state": "unreachable"}]}));
    s.holders(&["h1", "h2"], Some("h2"));
    s.ok(
        "ls",
        json!({"terminals": [
            {"address": "t1", "state": "live", "agent": "python3"},
            {"address": "t2", "state": "live", "agent": "zsh"},
            {"address": "t3", "state": "live", "agent": "claude-code"},
            {"address": "t4", "state": "live", "agent": "claude-code"},
            {"address": "t5", "state": "live", "agent": "claude-code"},
            {"address": "t6", "state": "exited", "agent": "claude-code"},
            {"address": "vps/t7", "state": "live", "agent": "python3"}
        ]}),
    );
    s.ok("get-t1", helper_terminal("t1", KEY1));
    write_state(
        home.path(),
        KEY1,
        &json!({"session": A1, "state": "idle", "version": 7, "agent": "claude"}),
    );
    s.ok("get-t3", plain("t3", B2));
    s.ok("get-t4", json!({"address": "t4", "state": "live", "labels": {}, "argv": ["claude"], "foreground": {"name": "claude"}}));
    s.put("get-t5", &crate::answers::not_found("t5"));
    s.ok(
        "ls-vps",
        json!({"terminals": [{"address": "vps/t7", "state": "live", "agent": "python3"}]}),
    );
    s.ok("get-vps_t7", helper_terminal("vps/t7", KEY2));
    s.exec(
        "helpers-vps",
        &format!(
            "{KEY2}\t{}\n",
            json!({"session": C3, "state": "working", "version": 6})
        ),
    );
    s.exec(
        "status-vps",
        &json!({"holder": {"instance": "v1"}, "holders": [{"instance": "v1"}]}).to_string(),
    );
    s.busy("status-vps", 2);

    let facts = observe::gather_all().await;
    assert_eq!(
        facts.iter().map(|m| m.name.as_str()).collect::<Vec<_>>(),
        ["", "far", "vps"]
    );
    let here = by_name(&facts, "");
    assert_eq!(
        (ids(here), here.untold.clone(), here.listed),
        (vec!["t1", "t3"], vec!["t4".to_string()], true),
        "{here:?}"
    );
    assert_eq!(
        (here.holders.clone(), here.current_holder.as_deref()),
        (Some(vec!["h1".into(), "h2".into()]), Some("h2"))
    );
    let t1 = &here.terminals[0];
    assert_eq!(
        (
            t1.agent_session_id.as_deref(),
            t1.helper_version,
            t1.grp.as_deref()
        ),
        (Some(A1), Some(7), Some("WIP"))
    );
    let vps = by_name(&facts, "vps");
    assert_eq!(
        (ids(vps), vps.holders.clone(), vps.errors.clone()),
        (vec!["t7"], Some(vec!["v1".into()]), vec![]),
        "{vps:?}"
    );
    assert_eq!(vps.terminals[0].status.as_deref(), Some("working"));
    assert_eq!(
        s.calls(&["exec"]),
        4,
        "the holders asked three times (twice busy), the helpers once"
    );
    let far = by_name(&facts, "far");
    assert!(!far.listed && far.terminals.is_empty());
    // What was asked: lists, records, states. Nothing that changes anything.
    for c in s.herdr.calls() {
        assert!(
            ["machine", "server", "ls", "get", "exec"].contains(&c[0].as_str()),
            "{c:?}"
        );
        assert!(
            !c.contains(&"far".to_string()),
            "a machine out of reach was asked: {c:?}"
        );
        assert!(
            !c.contains(&"t2".to_string()) && !c.contains(&"t6".to_string()),
            "a shell's or an ended terminal's record was asked: {c:?}"
        );
    }

    let mut r = Record::in_memory("t").unwrap();
    let done = observe::apply(&mut r, &facts, 0).unwrap();
    assert_eq!((done.adopted, done.started), (3, 3));
    assert_eq!(
        r.machines()
            .unwrap()
            .iter()
            .map(|m| (m.name.as_str(), m.state.as_str()))
            .collect::<Vec<_>>(),
        [
            ("", "connected"),
            ("far", "unreachable"),
            ("vps", "connected")
        ]
    );
}

/// herdr-core updated: the holder from before keeps its terminals, none is
/// current, then the first new terminal starts a new one. What ended
/// meanwhile quit (its holder still runs); what goes with the old holder
/// was lost. Dec 18 called all of them lost.
#[tokio::test]
async fn an_update_tells_quit_from_lost() {
    let _home = fake::Home::new();
    let s = Stand::new();
    let mut r = Record::in_memory("t").unwrap();
    let mut pass = async |at: i64| {
        let facts = observe::gather_all().await;
        observe::apply(&mut r, &facts, at).unwrap();
    };
    s.holders(&["old"], Some("old"));
    s.terminals(&[("t1", A1), ("t2", B2)]);
    pass(0).await;
    s.holders(&["old"], None);
    pass(40_000).await;
    s.holders(&["old", "new"], Some("new"));
    s.terminals(&[("t1", A1), ("t3", C3)]);
    pass(80_000).await;
    pass(120_000).await;
    s.holders(&["new"], Some("new"));
    s.terminals(&[("t3", C3)]);
    pass(160_000).await;
    pass(200_000).await;
    let sessions = r.sessions().unwrap();
    let asid = |id: &str| {
        sessions
            .iter()
            .find(|x| x.id == id)
            .unwrap()
            .agent_session_id
            .clone()
            .unwrap()
    };
    let mut ends: Vec<(String, Option<EndKind>)> = r
        .runs()
        .unwrap()
        .into_iter()
        .map(|x| (asid(&x.session_id), x.end_kind))
        .collect();
    ends.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        ends,
        [
            (A1.into(), Some(EndKind::Lost)),
            (B2.into(), Some(EndKind::Quit)),
            (C3.into(), None)
        ]
    );
}

/// herdr-core not answering at all: this computer's facts say so, and no
/// run is ended for not being listed.
#[tokio::test]
async fn herdr_core_not_answering_ends_nothing() {
    let _home = fake::Home::new();
    let s = Stand::new();
    s.holders(&["h1"], Some("h1"));
    s.terminals(&[("t1", A1)]);
    let mut r = Record::in_memory("t").unwrap();
    observe::apply(&mut r, &observe::gather_all().await, 0).unwrap();
    let down = Answer::error(Kind::Unavailable, "herdr-core isn't running", "");
    for name in ["machines", "status", "ls"] {
        s.put(name, &down);
    }
    let facts = observe::gather_all().await;
    let here = by_name(&facts, "");
    assert_eq!(
        (here.state.as_str(), here.listed),
        ("unreachable", false),
        "{here:?}"
    );
    observe::apply(&mut r, &facts, 100_000).unwrap();
    assert_eq!(r.runs().unwrap()[0].ended, None);
}

/// A terminal whose record didn't come (not "no terminal": another error):
/// the list isn't whole, so the runs it didn't see aren't ended.
#[tokio::test]
async fn a_record_that_didnt_come_leaves_the_list_partial() {
    let _home = fake::Home::new();
    let s = Stand::new();
    s.holders(&["h1"], Some("h1"));
    s.terminals(&[("t1", A1), ("t2", B2)]);
    let mut r = Record::in_memory("t").unwrap();
    observe::apply(&mut r, &observe::gather_all().await, 0).unwrap();
    s.put(
        "get-t2",
        &Answer::error(Kind::Internal, "the screen couldn't be read", ""),
    );
    s.ok(
        "status",
        json!({"holder": {"instance": "h2"}, "holders": [{"instance": "h2"}]}),
    );
    let facts = observe::gather_all().await;
    assert!(!by_name(&facts, "").listed);
    observe::apply(&mut r, &facts, 100_000).unwrap();
    assert!(
        r.runs().unwrap().iter().all(|x| x.ended.is_none()),
        "{:?}",
        r.runs().unwrap()
    );
}

/// Against a real herdr-core and machine (scripts/real-machine.sh sets it
/// up: `vps` runs a stand-in agent resuming SHEEPY_REAL_ID in
/// SHEEPY_REAL_AT): the observer finds it there, through the real list,
/// holders and records, and asks nothing that changes anything.
#[tokio::test]
#[ignore]
async fn real_machine_observed() {
    let (Ok(hc), Ok(id), Ok(at)) = (
        std::env::var("SHEEPY_REAL_HC"),
        std::env::var("SHEEPY_REAL_ID"),
        std::env::var("SHEEPY_REAL_AT"),
    ) else {
        panic!("SHEEPY_REAL_HC, SHEEPY_REAL_ID, SHEEPY_REAL_AT");
    };
    let _home = fake::Home::new();
    let herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
    let facts = observe::gather_all().await;
    println!("{facts:#?}");
    let here = by_name(&facts, "");
    assert_eq!(
        (here.state.as_str(), here.listed),
        ("connected", true),
        "{here:?}"
    );
    // No terminal here: no holder yet (one starts with the first).
    assert_eq!(
        (here.holders.clone(), here.current_holder.clone()),
        (Some(vec![]), None),
        "{here:?}"
    );
    let vps = by_name(&facts, "vps");
    assert_eq!(
        (vps.state.as_str(), vps.listed, vps.errors.clone()),
        ("connected", true, vec![]),
        "{vps:?}"
    );
    assert!(
        vps.holders.as_ref().is_some_and(|h| !h.is_empty()),
        "{vps:?}"
    );
    let local = at.rsplit('/').next().unwrap();
    assert_eq!(vps.terminals.len(), 1, "{vps:?}");
    let t = &vps.terminals[0];
    assert_eq!(
        (
            t.terminal_id.as_str(),
            t.agent_session_id.as_deref(),
            t.agent.as_deref(),
            t.sheepys
        ),
        (local, Some(id.as_str()), Some("claude"), true)
    );
    for c in herdr.calls() {
        assert!(
            ["machine", "server", "ls", "get", "exec"].contains(&c[0].as_str()),
            "{c:?}"
        );
        if c[0] == "server" {
            assert_eq!(c[1], "status", "{c:?}");
        }
    }
    let mut r = Record::in_memory("t").unwrap();
    let done = observe::apply(&mut r, &facts, super::record::now_ms()).unwrap();
    assert_eq!((done.adopted, done.started), (1, 1));
    let s = r.find("claude", "vps", &id).unwrap().expect("adopted");
    assert_eq!(r.runs().unwrap()[0].session_id, s.id);
}

/// Against a real herdr-core and machine (scripts/real-update.sh sets them
/// up, both at SHEEPY_REAL_FROM, a stand-in agent running on each): the
/// reconciler's update (core_update.rs) brings this computer, then the
/// machine, to SHEEPY_REAL_TO; both agents keep running in their terminals,
/// as the same processes; and the record's observer, once each machine has
/// settled, ends no run and would start nothing again.
#[tokio::test]
#[ignore]
async fn real_update_here_then_the_machine_its_agents_kept() {
    let var =
        |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k}: run by scripts/real-update.sh"));
    let (hc, from, to) = (
        var("SHEEPY_REAL_HC"),
        var("SHEEPY_REAL_FROM"),
        var("SHEEPY_REAL_TO"),
    );
    let (here_at, there_at) = (var("SHEEPY_REAL_HERE"), var("SHEEPY_REAL_THERE"));
    let (here_id, there_id) = (var("SHEEPY_REAL_HERE_ID"), var("SHEEPY_REAL_THERE_ID"));
    let _home = fake::Home::new();
    let _herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
    assert_eq!(crate::core_update::wanted(), to, "herdr-core.json");
    let front = async |at: &str| {
        let got = crate::hc::run(&["get", at, "--json"]).await.unwrap();
        let t: serde_json::Value = serde_json::from_str(got.stdout.trim()).unwrap();
        (
            t["state"].as_str().map(String::from),
            t["foreground"]["pid"].as_u64(),
        )
    };
    let before = (front(&here_at).await, front(&there_at).await);
    println!("before: {before:?}");
    assert!(before.0.1.is_some() && before.1.1.is_some(), "{before:?}");
    // The record before: both sessions, each with a live run.
    let mut r = Record::in_memory("t").unwrap();
    let t0 = super::record::now_ms();
    observe::apply(&mut r, &observe::gather_all().await, t0).unwrap();
    let live = |r: &Record| {
        let mut l: Vec<(String, String)> = r
            .runs()
            .unwrap()
            .into_iter()
            .filter(|x| x.ended.is_none())
            .map(|x| (x.machine, x.terminal_id.unwrap_or_default()))
            .collect();
        l.sort();
        l
    };
    let local = |at: &str| at.rsplit('/').next().unwrap().to_string();
    let want_live = vec![
        ("".to_string(), local(&here_at)),
        ("vps".to_string(), local(&there_at)),
    ];
    assert_eq!(live(&r), want_live);
    assert!(r.find("claude", "", &here_id).unwrap().is_some());
    assert!(r.find("claude", "vps", &there_id).unwrap().is_some());

    let mut queue = crate::core_update::Queue::default();
    let steps = crate::core_update::bring_up(&to, &mut queue).await;
    println!("{steps:#?}");
    let step = |on: Option<&str>| crate::core_update::Step {
        on: on.map(String::from),
        from: from.clone(),
        to: Some(to.clone()),
        error: None,
    };
    assert_eq!(steps, [step(None), step(Some("vps"))]);
    assert!(!queue.pending());
    // Up to date: a second look does nothing.
    assert_eq!(crate::core_update::bring_up(&to, &mut queue).await, []);

    // The agents: the same processes, still running in their terminals.
    let after = (front(&here_at).await, front(&there_at).await);
    println!("after: {after:?}");
    assert_eq!(after, before, "the agents kept running");

    // The observer: nothing ended while the machines settle, nor after.
    // (The reconciler unsettles every machine as the update starts.)
    r.unsettle(None, super::record::now_ms()).unwrap();
    for wait in [0, 31_000] {
        let now = super::record::now_ms() + wait;
        let facts = observe::gather_all().await;
        for m in &facts {
            assert!(m.listed && m.errors.is_empty(), "{m:?}");
        }
        observe::apply(&mut r, &facts, now).unwrap();
        assert_eq!(live(&r), want_live, "{:?}", r.runs().unwrap());
        let plans = super::decide::decide(
            &r.sessions().unwrap(),
            &r.runs().unwrap(),
            &r.machines().unwrap(),
            &r.actions().unwrap(),
            7,
            now,
        );
        assert!(plans.is_empty(), "{plans:?}");
    }
    let machines = crate::hc::run(&["machine", "ls", "--json"]).await.unwrap();
    assert!(
        machines.stdout.contains(&format!("\"version\":\"{to}\"")),
        "{}",
        machines.stdout
    );
}
