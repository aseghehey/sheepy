//! The reconciler acting (act.rs): each plan carried out against hands
//! that play herdr-core's terminals, the re-read before each step, the
//! journal, and an action left part way finished by the next Sheepy.

use super::*;
use crate::sessions::record::tests::archived;
use crate::sessions::view::{HELPER_LABEL, Picture, sessions};

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

pub(crate) const NOW: i64 = 1_000_000_000;

/// Hands that keep terminals as herdr-core would, write down what they're
/// asked, and fail a call when told to (`fail`).
#[derive(Default)]
pub(crate) struct Fake {
    pub terminals: RefCell<BTreeMap<String, Value>>,
    pub helpers: RefCell<view::Helpers>,
    pub calls: RefCell<Vec<String>>,
    /// The errors the next calls named so answer with ("end vps/t1",
    /// "start", …), first one first.
    pub fail: RefCell<HashMap<String, Vec<String>>>,
    /// Calls named so are answered, then the terminal changes as given
    /// (an answer that arrives after something else happened).
    pub after: RefCell<HashMap<String, Value>>,
    /// The conversations that run outside Sheepy (another terminal's).
    pub outside: RefCell<std::collections::HashSet<String>>,
    made: Cell<u32>,
}

impl Fake {
    pub fn calls(&self) -> Vec<String> {
        self.calls.borrow().clone()
    }

    pub fn fail(&self, call: &str, error: &str) {
        self.fail
            .borrow_mut()
            .entry(call.into())
            .or_default()
            .push(error.into());
    }

    pub fn add(&self, t: Value) {
        let at = t["address"].as_str().unwrap().to_string();
        self.terminals.borrow_mut().insert(at, t);
    }

    pub fn terminal(&self, address: &str) -> Option<Value> {
        self.terminals.borrow().get(address).cloned()
    }

    pub fn picture(&self) -> Picture {
        let mut p = Picture::default();
        let ts: Vec<Value> = self.terminals.borrow().values().cloned().collect();
        p.apply(&json!({"seq": 1, "terminals": ts}));
        p
    }

    /// The call, written down: Err when it's to fail.
    fn call(&self, what: String) -> std::result::Result<(), String> {
        self.calls.borrow_mut().push(what.clone());
        let mut fail = self.fail.borrow_mut();
        match fail.get_mut(&what) {
            Some(v) if !v.is_empty() => Err(v.remove(0)),
            _ => Ok(()),
        }
    }

    /// What happens meanwhile, once `what` was answered.
    fn meanwhile(&self, what: &str) {
        if let Some(change) = self.after.borrow_mut().remove(what) {
            let at = change["address"].as_str().unwrap().to_string();
            let mut ts = self.terminals.borrow_mut();
            match change.get("removed") {
                Some(_) => {
                    ts.remove(&at);
                }
                None => {
                    let t = ts.entry(at).or_insert(json!({}));
                    for (k, v) in change.as_object().unwrap() {
                        t[k] = v.clone();
                    }
                }
            }
        }
    }

    /// A terminal's address on `machine` no other has had: with its number.
    fn new_address(&self, machine: &str) -> (u32, String) {
        let n = self.made.get() + 1;
        self.made.set(n);
        let address = match machine {
            "" => format!("n{n}"),
            m => format!("{m}/n{n}"),
        };
        (n, address)
    }

    fn runs(&self, machine: &str, conversation: &str) -> Option<String> {
        self.terminals
            .borrow()
            .values()
            .filter(|t| t["state"] == "live")
            .filter(|t| view::machine_of(t["address"].as_str().unwrap_or("")) == machine)
            .find(|t| conversation_in(t).as_deref() == Some(conversation))
            .and_then(|t| t["address"].as_str().map(String::from))
    }
}

impl Hands for Fake {
    async fn get(&self, address: &str) -> std::result::Result<Option<Value>, String> {
        let what = format!("get {address}");
        self.call(what.clone())?;
        let t = self.terminal(address);
        self.meanwhile(&what);
        Ok(t)
    }

    async fn label(
        &self,
        address: &str,
        pairs: &[(String, String)],
    ) -> std::result::Result<(), String> {
        self.call(format!("label {address}"))?;
        let mut ts = self.terminals.borrow_mut();
        let t = ts.get_mut(address).ok_or("not_found")?;
        // As herdr-core does: an empty value removes the label
        // (terminals.rs:375-389).
        for (k, v) in pairs {
            match t["labels"].as_object_mut() {
                Some(labels) if v.is_empty() => {
                    labels.remove(k);
                }
                _ => t["labels"][k] = json!(v),
            }
        }
        Ok(())
    }

    async fn end(&self, address: &str) -> std::result::Result<(), String> {
        self.call(format!("end {address}"))?;
        if let Some(t) = self.terminals.borrow_mut().get_mut(address)
            && t["state"] == "live"
        {
            t["state"] = json!("finished");
            t["reason"] = json!("killed");
            t["finished_ms"] = json!(NOW);
            t["keep"] = json!(false);
        }
        Ok(())
    }

    async fn remove(&self, address: &str) -> std::result::Result<(), String> {
        self.call(format!("remove {address}"))?;
        let mut ts = self.terminals.borrow_mut();
        match ts.get(address) {
            Some(t) if t["state"] == "live" => Err(format!("{address} is still running")),
            _ => {
                ts.remove(address);
                Ok(())
            }
        }
    }

    async fn start(&self, c: &Conversation) -> std::result::Result<String, String> {
        self.call("start".into())?;
        if let Some(at) = self.runs(&c.machine, &c.agent_session_id) {
            return Err(format!("It's open in Sheepy already ({at})."));
        }
        if self.outside.borrow().contains(&c.agent_session_id) {
            return Err("Another copy of it runs there already, as process 4242.".into());
        }
        let (n, address) = self.new_address(&c.machine);
        let mut labels = json!({
            HELPER_LABEL: format!("k{n}"),
            view::AGENT_LABEL: c.agent,
            CONVERSATION_LABEL: c.agent_session_id,
        });
        if let Some(t) = &c.title {
            labels[view::TITLE_LABEL] = json!(t);
        }
        self.add(json!({
            "address": address, "argv": ["python3"], "cwd": c.cwd, "state": "live",
            "created_ms": NOW + i64::from(n), "keep": true, "pid": 7, "labels": labels,
            "status": {"state": "idle"}, "agent": "python3",
        }));
        Ok(address)
    }

    async fn start_in_terminal(&self, c: &Conversation) -> std::result::Result<String, String> {
        self.call("start in a terminal".into())?;
        let (n, address) = self.new_address(&c.machine);
        self.add(json!({
            "address": address, "argv": ["claude", "--resume", c.agent_session_id],
            "cwd": c.cwd, "state": "live", "created_ms": NOW + i64::from(n), "keep": true,
            "pid": 8, "labels": {CONVERSATION_LABEL: c.agent_session_id},
            "status": {"state": "idle"}, "agent": c.agent,
        }));
        Ok(address)
    }

    async fn runs(&self, c: &Conversation) -> std::result::Result<Runs, String> {
        self.call("runs".into())?;
        Ok(if self.runs(&c.machine, &c.agent_session_id).is_some() {
            Runs::InSheepy
        } else if self.outside.borrow().contains(&c.agent_session_id) {
            Runs::Outside
        } else {
            Runs::Nowhere
        })
    }

    async fn helper(&self, machine: &str, key: &str) -> std::result::Result<Option<Value>, String> {
        self.call(format!("helper {key}"))?;
        Ok(self
            .helpers
            .borrow()
            .get(&(machine.to_string(), key.to_string()))
            .cloned())
    }

    async fn move_helper(&self, s: &Session) -> std::result::Result<String, String> {
        let at = s.address.clone().unwrap_or_default();
        self.call(format!("move {at}"))?;
        self.end(&at).await?;
        let c = Conversation::of(s).ok_or("no conversation")?;
        self.start(&c).await
    }
}

/// Terminal `address` of conversation `asid` (None: not labelled yet), a
/// helper's, live or finished for `reason`.
pub(crate) fn chat(address: &str, asid: Option<&str>, reason: Option<&str>) -> Value {
    let mut labels = json!({
        HELPER_LABEL: format!("h-{}", address.replace('/', "-")),
        view::AGENT_LABEL: "claude",
        view::TITLE_LABEL: "Fix the build",
    });
    if let Some(a) = asid {
        labels[CONVERSATION_LABEL] = json!(a);
    }
    let live = reason.is_none();
    json!({
        "address": address, "argv": ["python3", "-I", "-c", "…"], "cwd": "/srv/shop",
        "created_ms": 100, "state": if live { "live" } else { "finished" }, "keep": true,
        "labels": labels, "pid": if live { json!(42) } else { Value::Null },
        "reason": reason, "exit_code": if live { Value::Null } else { json!(1) },
        "finished_ms": if live { Value::Null } else { json!(NOW - 60_000) },
        "foreground": if live {
            json!({"pid": 42, "name": "python3", "argv": ["python3", "-I", "-c", "…"], "cwd": "/srv/shop"})
        } else {
            Value::Null
        },
        "status": {"state": "idle"},
    })
}

pub(crate) struct World {
    pub r: Record,
    pub state: Acting,
    pub told: Vec<Notice>,
    pub hands: Fake,
    pub now: i64,
}

impl World {
    pub fn new() -> World {
        World {
            r: Record::in_memory("test").unwrap(),
            state: Acting::default(),
            told: vec![],
            hands: Fake::default(),
            now: NOW,
        }
    }

    pub fn sessions(&self) -> Vec<Session> {
        let archive = self.r.archived().unwrap();
        let forks = self.r.forks().unwrap();
        sessions(
            &self.hands.picture(),
            &self.hands.helpers.borrow(),
            &archive,
            &forks,
        )
    }

    /// One pass on `machine` with `plans`, made from herdr-core's picture
    /// as it is now.
    pub async fn act(&mut self, machine: &str, plans: &[Plan]) -> Done {
        let picture = self.hands.picture();
        self.act_from(machine, plans, &picture).await
    }

    /// One pass on `machine` with `plans`, made from `picture` (what
    /// herdr-core said before it changed).
    pub async fn act_from(&mut self, machine: &str, plans: &[Plan], picture: &Picture) -> Done {
        let helpers = self.hands.helpers.borrow().clone();
        let now = self.now;
        let mut told = vec![];
        let d = act(
            &mut self.r,
            machine,
            plans,
            picture,
            &helpers,
            &self.hands,
            &mut self.state,
            &move || now,
            &mut |n| told.push(n),
        )
        .await
        .unwrap();
        self.told.extend(told);
        d
    }

    /// Decides on `machine` as the reconciler would, then acts.
    pub async fn pass(&mut self, machine: &str) -> (Vec<Plan>, Done) {
        let ss = self.sessions();
        let archive = self.r.archived().unwrap();
        let forks = self.r.forks().unwrap();
        let actions = self.r.actions().unwrap();
        let retries = super::super::watch::retries(&self.r, machine).unwrap();
        let known = decide::Known {
            archive: &archive,
            forks: &forks,
            actions: &actions,
            retries: &retries,
            helper_version: 8,
        };
        let m = decide::MachineNow {
            name: machine.into(),
            state: "connected".into(),
            since: Some(self.now - 60_000),
            helpers_at: Some(self.now - 1_000),
            ..Default::default()
        };
        let plans = decide::decide(
            &m,
            &ss,
            &self.hands.picture(),
            &self.hands.helpers.borrow(),
            &known,
            self.now,
        );
        let d = self.act(machine, &plans).await;
        (plans, d)
    }

    pub fn events(&self, what: &str) -> Vec<super::super::record::Event> {
        self.r.events(None, Some(what), 100).unwrap()
    }
}

/// An action written by a Sheepy that's gone (`pid` no process has).
pub(crate) fn left_part_way(
    r: &mut Record,
    kind: &str,
    address: &str,
    c: &Conversation,
    more: Value,
) -> i64 {
    let gone = Owner {
        pid: u32::MAX,
        since: 1,
    };
    let mut d = detail(gone, Some(address), Some(100), Some(c));
    d.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    let id = r
        .action_begin(
            Some(&c.agent_session_id),
            &c.machine,
            kind,
            &d,
            By::Reconciler,
            NOW - 5_000,
        )
        .unwrap()
        .unwrap();
    r.action_step(id, "started").unwrap();
    id
}

pub(crate) fn conversation(machine: &str, asid: &str) -> Conversation {
    Conversation {
        machine: machine.into(),
        agent: "claude".into(),
        agent_session_id: asid.into(),
        cwd: "/srv/shop".into(),
        title: Some("Fix the build".into()),
        grp: None,
    }
}

#[test]
fn backoff_grows_then_stays_hourly() {
    assert_eq!(backoff_ms(1), 2 * 60_000);
    assert_eq!(backoff_ms(2), 5 * 60_000);
    assert_eq!(backoff_ms(3), 15 * 60_000);
    assert_eq!(backoff_ms(4), 30 * 60_000);
    assert_eq!(backoff_ms(9), 60 * 60_000);
    assert!(busy("16 execs are running already"));
    assert!(!busy("not_found"));
}

#[test]
fn acting_needs_asking_and_never_in_tests() {
    assert!(enabled(Some("1")));
    assert!(!enabled(Some("0")));
    assert!(!enabled(None));
    assert!(!acting());
}

/// A Sheepy's pid used again by a later process (after the Mac restarted,
/// any program may get it) isn't that Sheepy: its actions were left part
/// way, so they're finished, and the person's close isn't refused as
/// "busy" for good. A process that began before the owner acted may be it.
#[test]
fn an_action_whose_sheepys_pid_runs_a_later_process_was_left() {
    // ps, which tells each process's age, sees the test's own processes.
    let _home = crate::hc::fake::Home::new();
    let mut later = crate::hc::fake::command("sleep").arg("30").spawn().unwrap();
    let pid = later.id();
    let mut r = Record::in_memory("t").unwrap();
    let mut action = |since: i64, c: &str| {
        let d = detail(
            Owner { pid, since },
            Some("vps/t5"),
            Some(1),
            Some(&conversation("vps", c)),
        );
        let id = r
            .action_begin(Some(c), "vps", CLOSE, &d, By::Person, NOW)
            .unwrap()
            .unwrap();
        r.actions()
            .unwrap()
            .into_iter()
            .find(|a| a.id == id)
            .unwrap()
    };
    let now = crate::sessions::record::now_ms();
    assert!(
        left(&action(now - 3_600_000, "c1")),
        "its owner acted an hour before this process began"
    );
    assert!(
        !left(&action(now + 60_000, "c2")),
        "this process began before its owner acted: it may be it"
    );
    let _ = later.kill();
    let _ = later.wait();
}

#[test]
fn ps_etime_reads_as_seconds() {
    for (t, s) in [
        ("00:07", Some(7)),
        ("01:02:03", Some(3723)),
        ("2-01:02:03", Some(2 * 86400 + 3723)),
        ("", None),
        ("x:1", None),
        ("1:2:3:4", None),
    ] {
        assert_eq!(super::etime_secs(t), s, "{t}");
    }
}

#[test]
fn an_action_is_left_part_way_only_when_its_sheepy_is_gone() {
    let mut r = Record::in_memory("t").unwrap();
    let c = conversation("vps", "c1");
    let id = left_part_way(&mut r, STOP_COPY, "vps/t2", &c, json!({}));
    let a = r
        .actions()
        .unwrap()
        .into_iter()
        .find(|a| a.id == id)
        .unwrap();
    assert!(left(&a), "its pid runs nothing");
    assert!(due(&a, NOW));
    let mine = detail(
        Owner::me(),
        Some("vps/t3"),
        Some(1),
        Some(&conversation("vps", "c2")),
    );
    let id = r
        .action_begin(Some("c2"), "vps", CLOSE, &mine, By::Person, NOW)
        .unwrap()
        .unwrap();
    let a = r
        .actions()
        .unwrap()
        .into_iter()
        .find(|a| a.id == id)
        .unwrap();
    assert!(!left(&a), "this Sheepy runs it");
    // This pid before: a Sheepy that ran with it once, since gone.
    let before = Owner {
        pid: std::process::id(),
        since: Owner::me().since - 1,
    };
    let old = detail(
        before,
        Some("vps/t4"),
        Some(1),
        Some(&conversation("vps", "c3")),
    );
    let id = r
        .action_begin(Some("c3"), "vps", CLOSE, &old, By::Person, NOW)
        .unwrap()
        .unwrap();
    let a = r
        .actions()
        .unwrap()
        .into_iter()
        .find(|a| a.id == id)
        .unwrap();
    assert!(left(&a));
    // One that waits is due once its time came, whoever wrote it.
    r.action_failed(id, "no", NOW + 10, false, NOW).unwrap();
    let a = r
        .actions()
        .unwrap()
        .into_iter()
        .find(|a| a.id == id)
        .unwrap();
    assert!(!due(&a, NOW));
    assert!(due(&a, NOW + 10));
}

#[test]
fn alive_tells_a_running_process() {
    assert!(alive(std::process::id()));
    assert!(!alive(u32::MAX));
    assert!(!alive(0));
}

#[test]
fn a_conversation_is_named_by_its_title_else_its_folder() {
    let mut c = conversation("vps", "c1");
    assert_eq!(c.named().as_deref(), Some("Fix the build"));
    assert_eq!(called(Some(&c)), "“Fix the build”");
    c.title = Some("  ".into());
    assert_eq!(c.named().as_deref(), Some("shop"));
    c.cwd = "/".into();
    assert_eq!(c.named(), None);
    // "a session" isn't a name: never in quotes, a capital where it begins.
    assert_eq!(called(Some(&c)), "a session");
    assert_eq!(called(None), "a session");
    assert_eq!(what_it_does(CLOSE, &called(None)), "close a session");
    assert_eq!(
        ended_notice(&c, "its agent quit").text,
        "A session ended on vps (its agent quit). Sheepy no longer runs it."
    );
    c.title = Some("shop fixes".into());
    assert_eq!(
        ended_notice(&c, "its agent quit").text,
        "“shop fixes” ended on vps (its agent quit). Sheepy no longer runs it."
    );
    assert_eq!(sentence("no route to host"), "No route to host.");
    assert_eq!(sentence("Done!"), "Done!");
    assert_eq!(sentence(""), ".");
}

#[tokio::test]
async fn a_label_goes_on_the_terminal_it_was_planned_for() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", None, None));
    let plan = Plan::Label {
        address: "vps/t1".into(),
        created_ms: Some(100),
        conversation: "c1".into(),
        before: None,
    };
    w.act("vps", std::slice::from_ref(&plan)).await;
    assert_eq!(
        w.hands.terminal("vps/t1").unwrap()["labels"][CONVERSATION_LABEL],
        "c1"
    );
    assert_eq!(w.events("labelled").len(), 1);
    // Held: nothing more about it for a while.
    w.act("vps", std::slice::from_ref(&plan)).await;
    assert_eq!(
        w.hands
            .calls()
            .iter()
            .filter(|c| c.starts_with("label"))
            .count(),
        1
    );
}

/// A terminal Sheepy started before today's label has the old one: it
/// gets today's, and the old one goes, so one label says.
#[tokio::test]
async fn an_old_label_gives_way_to_today_s() {
    let mut w = World::new();
    let mut t = chat("vps/t1", None, None);
    t["labels"][view::OLD_CONVERSATION_LABEL] = json!("c1");
    w.hands.add(t);
    let (plans, _) = w.pass("vps").await;
    assert!(
        matches!(&plans[..], [Plan::Label { conversation, before: None, .. }] if conversation == "c1"),
        "{plans:?}"
    );
    let labels = &w.hands.terminal("vps/t1").unwrap()["labels"];
    assert_eq!(labels[CONVERSATION_LABEL], "c1");
    assert!(labels[view::OLD_CONVERSATION_LABEL].is_null(), "{labels}");
    // Labelled: nothing more to do.
    w.now += HOLD_MS + 1;
    assert!(w.pass("vps").await.0.is_empty());
}

#[tokio::test]
async fn a_label_isnt_put_on_a_terminal_that_changed_since() {
    for (why, change) in [
        (
            "another terminal at that address",
            json!({"created_ms": 999}),
        ),
        (
            "it finished",
            json!({"state": "finished", "reason": "exited"}),
        ),
        (
            "labelled meanwhile",
            json!({"labels": {CONVERSATION_LABEL: "c0"}}),
        ),
    ] {
        let mut w = World::new();
        let mut t = chat("vps/t1", None, None);
        for (k, v) in change.as_object().unwrap() {
            t[k] = v.clone();
        }
        w.hands.add(t);
        let plan = Plan::Label {
            address: "vps/t1".into(),
            created_ms: Some(100),
            conversation: "c1".into(),
            before: None,
        };
        w.act("vps", &[plan]).await;
        assert!(
            !w.hands.calls().iter().any(|c| c.starts_with("label")),
            "{why}: {:?}",
            w.hands.calls()
        );
    }
    // herdr-core not answering: nothing done, nothing broken.
    let mut w = World::new();
    w.hands.add(chat("vps/t1", None, None));
    w.hands.fail("get vps/t1", "no route to host");
    let plan = Plan::Label {
        address: "vps/t1".into(),
        created_ms: Some(100),
        conversation: "c1".into(),
        before: None,
    };
    w.act("vps", &[plan]).await;
    assert!(w.hands.terminal("vps/t1").unwrap()["labels"][CONVERSATION_LABEL].is_null());
}

#[tokio::test]
async fn a_fork_link_is_written_once_from_the_terminal_read_again() {
    let mut w = World::new();
    let mut t = chat("vps/t1", Some("child"), None);
    t["labels"][view::FORKED_FROM_LABEL] = json!("parent");
    w.hands.add(t);
    let plan = Plan::Fork {
        address: "vps/t1".into(),
        fork: decide::ForkOf {
            machine: "vps".into(),
            agent: "claude".into(),
            child: "child".into(),
            parent: "parent".into(),
            at: Some("m3".into()),
        },
    };
    w.act("vps", std::slice::from_ref(&plan)).await;
    let forks = w.r.forks().unwrap();
    assert_eq!(forks.len(), 1);
    assert_eq!(forks[0].parent, "parent");
    assert_eq!(forks[0].at.as_deref(), Some("m3"));
    // Its label changed meanwhile: not written.
    let mut w = World::new();
    let mut t = chat("vps/t1", Some("child"), None);
    t["labels"][view::FORKED_FROM_LABEL] = json!("other");
    w.hands.add(t);
    w.act("vps", &[plan]).await;
    assert!(w.r.forks().unwrap().is_empty());
}

/// A fork's terminal of Sheepy's without its link's labels (started again
/// from the archive, or before Sheepy labelled forks) gets the record's
/// link mirrored, read again first; one that has a label, or isn't
/// Sheepy's, or changed meanwhile, is left as it is.
#[tokio::test]
async fn a_forks_link_is_mirrored_on_its_terminal_from_the_record() {
    let link = |w: &mut World| {
        w.r.fork_put(
            &Fork {
                machine: "vps".into(),
                agent: "claude".into(),
                agent_session_id: "child".into(),
                parent: "parent".into(),
                at: Some("m3".into()),
                made: 1,
            },
            By::Reconciler,
            1,
        )
        .unwrap();
    };
    let mut w = World::new();
    link(&mut w);
    w.hands.add(chat("vps/t1", Some("child"), None));
    let (plans, _) = w.pass("vps").await;
    assert!(
        matches!(&plans[..], [Plan::LabelFork { parent, at: Some(at), .. }] if parent == "parent" && at == "m3"),
        "{plans:?}"
    );
    let labels = &w.hands.terminal("vps/t1").unwrap()["labels"];
    assert_eq!(
        (
            &labels[view::FORKED_FROM_LABEL],
            &labels[view::FORKED_AT_LABEL]
        ),
        (&json!("parent"), &json!("m3"))
    );
    assert_eq!(w.events("labelled_fork").len(), 1);
    w.now += HOLD_MS + 1;
    assert!(w.pass("vps").await.0.is_empty(), "mirrored: nothing more");
    // A label of another parent is the check's to show, never rewritten.
    let mut w = World::new();
    link(&mut w);
    let mut t = chat("vps/t1", Some("child"), None);
    t["labels"][view::FORKED_FROM_LABEL] = json!("other");
    w.hands.add(t);
    let (plans, _) = w.pass("vps").await;
    assert!(
        !plans.iter().any(|p| matches!(p, Plan::LabelFork { .. })),
        "{plans:?}"
    );
    // Not Sheepy's terminal (the person's own agent in herdr-core): left alone.
    let mut w = World::new();
    link(&mut w);
    let mut t = chat("vps/t1", None, None);
    t["labels"] = json!({});
    t["argv"] = json!(["claude", "--resume", "child"]);
    t["agent"] = json!("claude");
    w.hands.add(t);
    assert!(w.pass("vps").await.0.is_empty());
    // Labelled meanwhile: not written over.
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("child"), None));
    let mut t = chat("vps/t1", Some("child"), None);
    t["labels"][view::FORKED_FROM_LABEL] = json!("parent2");
    let before = w.hands.picture();
    w.hands.add(t);
    let plan = Plan::LabelFork {
        address: "vps/t1".into(),
        created_ms: Some(100),
        parent: "parent".into(),
        at: None,
    };
    w.act_from("vps", &[plan], &before).await;
    assert_eq!(
        w.hands.terminal("vps/t1").unwrap()["labels"][view::FORKED_FROM_LABEL],
        "parent2"
    );
}

#[tokio::test]
async fn a_final_end_is_archived_and_told_once_with_resume() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("killed")));
    let (plans, _) = w.pass("vps").await;
    assert!(
        matches!(plans[..], [Plan::Archive { stop: false, .. }]),
        "{plans:?}"
    );
    let a = w.r.archived().unwrap();
    assert_eq!(a.len(), 1);
    assert!(!a[0].closed);
    assert_eq!(w.told.len(), 1);
    assert!(w.told[0].resume);
    assert_eq!(
        w.told[0].text,
        "“Fix the build” ended on vps (it was stopped outside Sheepy). Sheepy no longer runs it."
    );
    assert!(!w.told[0].text.contains("c1"), "no id shown");
    // What its Resume starts again: the conversation, in its folder.
    assert_eq!(
        w.told[0].conversation,
        Some(Conversation {
            machine: "vps".into(),
            agent: "claude".into(),
            agent_session_id: "c1".into(),
            cwd: "/srv/shop".into(),
            title: Some("Fix the build".into()),
            grp: None,
        })
    );
    // The next pass: told already.
    w.now += HOLD_MS + 1;
    let (plans, _) = w.pass("vps").await;
    assert!(plans.is_empty(), "{plans:?}");
    assert_eq!(w.told.len(), 1);
}

#[tokio::test]
async fn an_end_isnt_archived_when_it_runs_again_by_then() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("exited")));
    let plan = Plan::Archive {
        address: "vps/t1".into(),
        created_ms: Some(100),
        why: "its agent quit".into(),
        stop: false,
    };
    // herdr-core started it again in place before the action ran.
    w.hands.terminals.borrow_mut().get_mut("vps/t1").unwrap()["state"] = json!("live");
    w.act("vps", &[plan]).await;
    assert!(w.r.archived().unwrap().is_empty());
    assert!(w.told.is_empty());
}

/// An end whose conversation the person resumed meanwhile, in a terminal
/// the picture doesn't have yet: it runs, so nothing is archived and
/// nobody is told it ended.
#[tokio::test]
async fn an_end_resumed_elsewhere_before_the_picture_shows_it_isnt_told() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("exited")));
    let before = w.hands.picture();
    // The person's Resume: a new terminal on the same conversation, not
    // in the picture the plan came from.
    w.hands.add(chat("vps/t2", Some("c1"), None));
    let plan = Plan::Archive {
        address: "vps/t1".into(),
        created_ms: Some(100),
        why: "its agent quit".into(),
        stop: false,
    };
    w.act_from("vps", &[plan], &before).await;
    assert!(w.r.archived().unwrap().is_empty(), "it runs: not archived");
    assert!(w.told.is_empty(), "nobody is told it ended");
}

/// A helper herdr-core put a shell in place of (as it does for one killed
/// by a signal) failed: its shell is read again and ended, and it's
/// started again on its conversation (decision 11), nothing archived or
/// told.
#[tokio::test]
async fn a_helper_back_as_a_shell_is_ended_and_started_again() {
    let mut w = World::new();
    w.hands.add(view::tests::back_as_a_shell(chat(
        "vps/t1",
        Some("c1"),
        None,
    )));
    let (plans, d) = w.pass("vps").await;
    assert!(
        matches!(plans[..], [Plan::Retry { stop: true, .. }]),
        "{plans:?}"
    );
    assert_eq!(d.acted, 1);
    assert_eq!(
        w.hands.calls(),
        ["get vps/t1", "end vps/t1", "start"],
        "read again, ended, then started again"
    );
    assert_eq!(w.hands.runs("vps", "c1").as_deref(), Some("vps/n1"));
    assert_eq!(w.events("retried").len(), 1, "counted toward the limit");
    assert!(w.r.archived().unwrap().is_empty());
    assert!(w.r.actions().unwrap().is_empty());
    assert!(w.told.is_empty());
}

/// A retry whose start found herdr-core busy ("execs are running
/// already") started nothing: it isn't one of the tries (decision 20),
/// though the shell Sheepy ended first is still known for its own.
#[tokio::test]
async fn a_retry_herdr_core_was_too_busy_for_isnt_counted() {
    let mut w = World::new();
    w.hands.add(view::tests::back_as_a_shell(chat(
        "vps/t1",
        Some("c1"),
        None,
    )));
    w.hands.fail("start", "16 execs are running already");
    let (plans, d) = w.pass("vps").await;
    assert!(
        matches!(plans[..], [Plan::Retry { stop: true, .. }]),
        "{plans:?}"
    );
    assert_eq!(d.acted, 0);
    let tries = crate::sessions::watch::retries(&w.r, "vps").unwrap();
    let c1 = &tries["c1"];
    assert_eq!(c1.len(), 1);
    assert!(!c1[0].counted, "busy: not a try");
    assert_eq!(
        c1[0].ended,
        Some(("vps/t1".into(), Some(100))),
        "its shell, Sheepy's end"
    );
}

/// A helper back as a shell whose start fails once its shell was ended:
/// that end, Sheepy's own (`killed`), is the helper's still. The next pass
/// starts it again; its retries spent, it's archived, told and removed in
/// the helper's words, never "it was stopped outside Sheepy".
#[tokio::test]
async fn a_helper_back_as_a_shell_whose_start_fails_is_retried_then_told_in_its_words() {
    let mut w = World::new();
    w.hands.add(view::tests::back_as_a_shell(chat(
        "vps/t1",
        Some("c1"),
        None,
    )));
    w.hands.fail("start", "python3: not found");
    w.hands.fail("start", "python3: not found");
    let (plans, _) = w.pass("vps").await;
    assert!(
        matches!(
            plans[..],
            [Plan::Retry {
                attempt: 0,
                stop: true,
                ..
            }]
        ),
        "{plans:?}"
    );
    assert_eq!(
        w.hands.terminal("vps/t1").unwrap()["reason"],
        "killed",
        "its shell ended by Sheepy"
    );
    // 30 s after that end (and past the hold), started again.
    w.now += 31_000;
    let (plans, _) = w.pass("vps").await;
    assert!(
        matches!(
            plans[..],
            [Plan::Retry {
                attempt: 1,
                stop: true,
                ..
            }]
        ),
        "{plans:?}"
    );
    w.now += 31_000;
    let (plans, d) = w.pass("vps").await;
    assert!(
        matches!(&plans[..], [Plan::Archive { stop: true, why, .. }] if why == SPENT),
        "{plans:?}"
    );
    assert_eq!(d.acted, 1);
    assert_eq!(w.r.archived().unwrap()[0].why, SPENT);
    assert_eq!(w.told.len(), 1, "told once, at the end");
    assert!(w.hands.terminal("vps/t1").is_none(), "removed");
    assert_eq!(w.events("retried").len(), 2);
}

/// Its retries spent (decide.rs), a helper back as a shell is ended,
/// archived, told and removed.
#[tokio::test]
async fn a_helper_back_as_a_shell_after_its_retries_is_ended_archived_and_removed() {
    let mut w = World::new();
    w.hands.add(view::tests::back_as_a_shell(chat(
        "vps/t1",
        Some("c1"),
        None,
    )));
    let d = w.act("vps", &[spent("vps/t1")]).await;
    assert_eq!(d.acted, 1);
    assert_eq!(
        w.hands.calls(),
        ["get vps/t1", "end vps/t1", "remove vps/t1"],
        "read again, ended, then removed"
    );
    assert!(w.hands.terminal("vps/t1").is_none());
    let a = w.r.archived().unwrap();
    assert_eq!(a[0].why, SPENT);
    assert!(w.r.actions().unwrap().is_empty());
    assert_eq!(w.told.len(), 1);
}

/// What decide plans for a helper back as a shell once its retries are
/// spent.
const SPENT: &str = "its helper stopped and didn't come back; it was started again 2 times";

fn spent(address: &str) -> Plan {
    Plan::Archive {
        address: address.into(),
        created_ms: Some(100),
        why: SPENT.into(),
        stop: true,
    }
}

/// A shell the person has started something in since the plan was made
/// isn't ended: neither to start the helper again nor to archive it.
#[tokio::test]
async fn a_shell_that_runs_something_now_is_left_as_it_is() {
    for plan in [
        Plan::Retry {
            address: "vps/t1".into(),
            created_ms: Some(100),
            attempt: 0,
            stop: true,
        },
        spent("vps/t1"),
    ] {
        let mut w = World::new();
        w.hands.add(view::tests::back_as_a_shell(chat(
            "vps/t1",
            Some("c1"),
            None,
        )));
        let before = w.hands.picture();
        w.hands.terminals.borrow_mut().get_mut("vps/t1").unwrap()["foreground"] =
            json!({"pid": 77, "name": "vim", "argv": ["vim", "notes"], "cwd": "/srv/shop"});
        let d = w
            .act_from("vps", std::slice::from_ref(&plan), &before)
            .await;
        assert_eq!(d.dropped, 1, "{plan:?}");
        assert_eq!(w.hands.calls(), ["get vps/t1"], "{plan:?}");
        assert!(w.r.archived().unwrap().is_empty(), "{plan:?}");
        assert!(w.hands.terminal("vps/t1").is_some(), "{plan:?}");
    }
}

/// A retry of a helper back as a shell left part way (Sheepy ended before
/// it ended the shell): finished, the shell goes first, then it starts.
#[tokio::test]
async fn a_retry_of_a_shell_left_part_way_ends_it_then_starts() {
    let mut w = World::new();
    w.hands.add(view::tests::back_as_a_shell(chat(
        "vps/t1",
        Some("c1"),
        None,
    )));
    let c = conversation("vps", "c1");
    let gone = Owner {
        pid: u32::MAX,
        since: 1,
    };
    let mut d = detail(gone, Some("vps/t1"), Some(100), Some(&c));
    d["stop"] = json!(true);
    w.r.action_begin(Some("c1"), "vps", RETRY, &d, By::Reconciler, NOW)
        .unwrap();
    let done = w.act("vps", &[]).await;
    assert_eq!(done.acted, 1);
    assert_eq!(w.hands.calls(), ["get vps/t1", "end vps/t1", "start"]);
    assert_eq!(w.hands.runs("vps", "c1").as_deref(), Some("vps/n1"));
    assert!(w.r.actions().unwrap().is_empty());
}

#[tokio::test]
async fn a_failed_end_waits_and_is_told_once_per_error() {
    let mut w = World::new();
    w.hands.add(view::tests::back_as_a_shell(chat(
        "vps/t1",
        Some("c1"),
        None,
    )));
    w.hands.fail("end vps/t1", "permission denied");
    let d = w.act("vps", &[spent("vps/t1")]).await;
    assert_eq!(d.waiting, 1);
    let a = w.r.actions().unwrap();
    assert_eq!(a[0].state, "waiting");
    assert_eq!(a[0].attempts, 1);
    assert_eq!(a[0].retry_at, Some(NOW + backoff_ms(1)));
    assert!(
        w.r.archived().unwrap().is_empty(),
        "not archived while it runs"
    );
    assert_eq!(w.told.len(), 1);
    assert!(w.told[0].failed);
    assert!(
        w.told[0]
            .text
            .starts_with("Couldn't end “Fix the build” on vps: Permission denied.")
    );
    // Not due yet: nothing.
    w.now += 60_000;
    w.pass("vps").await;
    assert_eq!(
        w.hands
            .calls()
            .iter()
            .filter(|c| *c == "end vps/t1")
            .count(),
        1
    );
    // Due: done.
    w.now = NOW + backoff_ms(1);
    let (_, d) = w.pass("vps").await;
    assert_eq!(d.acted, 1);
    assert!(w.r.actions().unwrap().is_empty());
    assert_eq!(w.r.archived().unwrap().len(), 1);
}

#[tokio::test]
async fn a_busy_machine_only_waits() {
    let mut w = World::new();
    w.hands.add(view::tests::back_as_a_shell(chat(
        "vps/t1",
        Some("c1"),
        None,
    )));
    w.hands.fail("end vps/t1", "16 execs are running already");
    let (_, d) = w.pass("vps").await;
    assert_eq!(d.waiting, 1);
    let a = w.r.actions().unwrap();
    assert_eq!(a[0].attempts, 0, "not a failure");
    assert_eq!(a[0].retry_at, Some(NOW + WAIT_MS));
    assert!(w.told.is_empty());
}

#[tokio::test]
async fn a_failed_helper_is_started_again_and_counted() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("exited")));
    let plan = Plan::Retry {
        address: "vps/t1".into(),
        created_ms: Some(100),
        attempt: 0,
        stop: false,
    };
    let d = w.act("vps", &[plan]).await;
    assert_eq!(d.acted, 1);
    assert_eq!(w.hands.runs("vps", "c1").as_deref(), Some("vps/n1"));
    let tried = w.events("retried");
    assert_eq!(tried.len(), 1);
    assert_eq!(tried[0].session.as_deref(), Some("c1"));
    assert!(w.r.actions().unwrap().is_empty());
}

#[tokio::test]
async fn a_retry_that_doesnt_start_is_counted_and_dropped() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("exited")));
    w.hands.fail("start", "claude isn't installed on vps");
    let plan = Plan::Retry {
        address: "vps/t1".into(),
        created_ms: Some(100),
        attempt: 0,
        stop: false,
    };
    let d = w.act("vps", &[plan]).await;
    assert_eq!(d.dropped, 1);
    assert_eq!(w.events("retried").len(), 1, "counted toward the limit");
    assert!(w.r.actions().unwrap().is_empty());
}

#[tokio::test]
async fn a_retry_finds_it_running_already_and_starts_nothing() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("exited")));
    // Planned from this; meanwhile it started again elsewhere on vps.
    let before = w.hands.picture();
    let mut t2 = chat("vps/t2", Some("c1"), None);
    t2["created_ms"] = json!(200);
    w.hands.add(t2);
    let plan = Plan::Retry {
        address: "vps/t1".into(),
        created_ms: Some(100),
        attempt: 0,
        stop: false,
    };
    let d = w.act_from("vps", &[plan], &before).await;
    assert_eq!(d.acted, 1);
    assert_eq!(w.hands.terminals.borrow().len(), 2, "no third copy");
}

#[tokio::test]
async fn a_retry_of_a_terminal_that_changed_is_dropped() {
    let mut w = World::new();
    let mut t = chat("vps/t1", Some("c1"), Some("exited"));
    t["created_ms"] = json!(555);
    w.hands.add(t);
    let plan = Plan::Retry {
        address: "vps/t1".into(),
        created_ms: Some(100),
        attempt: 0,
        stop: false,
    };
    let d = w.act("vps", &[plan]).await;
    assert_eq!(d.dropped, 1);
    assert!(!w.hands.calls().contains(&"start".to_string()));
}

#[tokio::test]
async fn running_again_it_leaves_the_archive_and_its_old_terminal_goes() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("exited")));
    let mut t2 = chat("vps/t2", Some("c1"), None);
    t2["created_ms"] = json!(200);
    w.hands.add(t2);
    let mut a = archived("c1", false);
    a.machine = "vps".into();
    w.r.archive_put(&a, By::Reconciler, NOW).unwrap();
    let (plans, _) = w.pass("vps").await;
    assert!(
        matches!(plans[..], [Plan::Tidy { archived: true, .. }]),
        "{plans:?}"
    );
    assert!(w.r.archived().unwrap().is_empty());
    assert!(w.hands.terminal("vps/t1").is_none());
    assert!(w.hands.terminal("vps/t2").is_some());
}

#[tokio::test]
async fn a_tidy_waits_when_it_no_longer_runs() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("exited")));
    let mut a = archived("c1", false);
    a.machine = "vps".into();
    w.r.archive_put(&a, By::Reconciler, NOW).unwrap();
    let plan = Plan::Tidy {
        machine: "vps".into(),
        agent: "claude".into(),
        conversation: "c1".into(),
        live: "vps/t2".into(),
        archived: true,
        finished: vec!["vps/t1".into()],
    };
    // vps/t2 ended before the tidy ran.
    w.act("vps", &[plan]).await;
    assert_eq!(w.r.archived().unwrap().len(), 1);
    assert!(w.hands.terminal("vps/t1").is_some());
}

#[tokio::test]
async fn a_second_copy_sheepy_started_is_stopped_and_the_first_stays() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), None));
    let mut t2 = chat("vps/t2", Some("c1"), None);
    t2["created_ms"] = json!(200);
    w.hands.add(t2);
    let (plans, d) = w.pass("vps").await;
    assert!(
        matches!(&plans[..], [Plan::StopCopy { address, keep, .. }] if address == "vps/t2" && keep == "vps/t1"),
        "{plans:?}"
    );
    assert_eq!(d.acted, 1);
    assert_eq!(w.hands.terminal("vps/t1").unwrap()["state"], "live");
    assert!(w.hands.terminal("vps/t2").is_none());
    assert_eq!(w.told.len(), 1);
    assert_eq!(
        w.told[0].text,
        "Stopped a second copy of “Fix the build” on vps: one copy runs."
    );
}

#[tokio::test]
async fn a_second_copy_isnt_stopped_when_the_first_ended_meanwhile() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), None));
    let mut t2 = chat("vps/t2", Some("c1"), None);
    t2["created_ms"] = json!(200);
    w.hands.add(t2);
    let plan = Plan::StopCopy {
        address: "vps/t2".into(),
        created_ms: Some(200),
        keep: "vps/t1".into(),
    };
    w.hands.terminals.borrow_mut().get_mut("vps/t1").unwrap()["state"] = json!("finished");
    let d = w.act("vps", &[plan]).await;
    assert_eq!(d.dropped, 1);
    assert_eq!(w.hands.terminal("vps/t2").unwrap()["state"], "live");
}

#[tokio::test]
async fn an_idle_session_moves_to_the_current_helper_only_while_idle() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), None));
    let key = ("vps".to_string(), "h-vps-t1".to_string());
    w.hands.helpers.borrow_mut().insert(
        key.clone(),
        json!({"state": "idle", "version": 7, "session": "c1"}),
    );
    let (plans, d) = w.pass("vps").await;
    assert!(matches!(plans[..], [Plan::MoveHelper { .. }]), "{plans:?}");
    assert_eq!(d.acted, 1);
    assert_eq!(w.hands.runs("vps", "c1").as_deref(), Some("vps/n1"));
    // Working by the time it's read again: not moved.
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), None));
    w.hands.helpers.borrow_mut().insert(
        key,
        json!({"state": "working", "version": 7, "session": "c1"}),
    );
    let plan = Plan::MoveHelper {
        address: "vps/t1".into(),
        created_ms: Some(100),
    };
    let d = w.act("vps", &[plan]).await;
    assert_eq!(d.dropped, 1);
    assert_eq!(w.hands.terminal("vps/t1").unwrap()["state"], "live");
}

#[tokio::test]
async fn at_most_per_pass_actions_a_pass() {
    let mut w = World::new();
    let mut plans = vec![];
    for i in 0..6 {
        let at = format!("vps/t{i}");
        w.hands.add(chat(&at, None, None));
        plans.push(Plan::Label {
            address: at,
            created_ms: Some(100),
            conversation: format!("c{i}"),
            before: None,
        });
    }
    w.act("vps", &plans).await;
    assert_eq!(
        w.hands
            .calls()
            .iter()
            .filter(|c| c.starts_with("label"))
            .count(),
        PER_PASS
    );
}

#[tokio::test]
async fn a_close_left_part_way_is_finished() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), None));
    let c = conversation("vps", "c1");
    left_part_way(&mut w.r, CLOSE, "vps/t1", &c, json!({}));
    let d = w.act("vps", &[]).await;
    assert_eq!(d.acted, 1);
    assert!(w.hands.terminal("vps/t1").is_none());
    let a = w.r.archived().unwrap();
    assert!(a[0].closed);
    assert!(w.r.actions().unwrap().is_empty());
}

#[tokio::test]
async fn a_move_left_part_way_starts_it_again_unless_it_runs() {
    // The old copy stopped, the new one never started: it starts.
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("killed")));
    let c = conversation("vps", "c1");
    left_part_way(&mut w.r, MOVE_HELPER, "vps/t1", &c, json!({}));
    w.act("vps", &[]).await;
    assert_eq!(w.hands.runs("vps", "c1").as_deref(), Some("vps/n1"));
    // The new one started: nothing more.
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("killed")));
    w.hands.add(chat("vps/t5", Some("c1"), None));
    left_part_way(&mut w.r, MOVE_HELPER, "vps/t1", &c, json!({}));
    let d = w.act("vps", &[]).await;
    assert_eq!(d.acted, 1);
    assert_eq!(w.hands.terminals.borrow().len(), 2);
    // The old one never stopped: left for the next plan, once idle.
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), None));
    left_part_way(&mut w.r, MOVE_HELPER, "vps/t1", &c, json!({}));
    let d = w.act("vps", &[]).await;
    assert_eq!(d.dropped, 1);
    assert!(!w.hands.calls().contains(&"start".to_string()));
}

#[tokio::test]
async fn a_reopen_left_part_way_starts_and_leaves_the_archive() {
    let mut w = World::new();
    let c = conversation("vps", "c1");
    w.r.archive_put(&c.archived(true, "closed in Sheepy", 5), By::Person, NOW)
        .unwrap();
    let gone = Owner {
        pid: u32::MAX,
        since: 1,
    };
    w.r.action_begin(
        Some("c1"),
        "vps",
        REOPEN,
        &detail(gone, None, None, Some(&c)),
        By::Person,
        NOW,
    )
    .unwrap();
    w.act("vps", &[]).await;
    assert!(w.hands.runs("vps", "c1").is_some());
    assert!(w.r.archived().unwrap().is_empty());
}

/// A person's action they were told Sheepy can't tell the end of
/// (`UNSURE`), waiting in the journal: herdr-core's answer decides it.
pub(crate) fn unsure(r: &mut Record, kind: &str, address: Option<&str>, c: &Conversation) {
    let id = r
        .action_begin(
            Some(&c.agent_session_id),
            &c.machine,
            kind,
            &detail(Owner::me(), address, Some(100), Some(c)),
            By::Person,
            NOW,
        )
        .unwrap()
        .unwrap();
    r.action_step(id, UNSURE).unwrap();
    r.action_failed(id, "lost the line to vps during the call", NOW, false, NOW)
        .unwrap();
}

/// A close whose kill went unanswered: its terminal ended (the kill was
/// done), so it's closed; it still runs, so the close didn't happen and
/// it's left as it is, nothing killed behind the person's back.
#[tokio::test]
async fn an_unsure_close_is_what_herdr_core_says_it_is() {
    let c = conversation("vps", "c1");
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), Some("killed")));
    unsure(&mut w.r, CLOSE, Some("vps/t1"), &c);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.acted, 1);
    assert!(w.r.archived().unwrap()[0].closed);
    assert!(w.hands.terminal("vps/t1").is_none());
    assert!(w.r.actions().unwrap().is_empty());

    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), None));
    unsure(&mut w.r, CLOSE, Some("vps/t1"), &c);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.dropped, 1);
    assert_eq!(w.hands.terminal("vps/t1").unwrap()["state"], "live");
    assert!(!w.hands.calls().iter().any(|c| c.starts_with("end")));
    assert!(w.r.archived().unwrap().is_empty());
    assert!(w.r.actions().unwrap().is_empty());
}

/// A close finished from the journal once its address is another
/// terminal's (a finished one, of another conversation): closed, and that
/// other terminal left as it is.
#[tokio::test]
async fn a_close_finished_later_never_removes_another_terminal() {
    let c = conversation("vps", "c1");
    let mut w = World::new();
    let mut other = chat("vps/t1", Some("c9"), Some("exited"));
    other["created_ms"] = json!(300);
    w.hands.add(other);
    unsure(&mut w.r, CLOSE, Some("vps/t1"), &c);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.acted, 1);
    assert!(w.r.archived().unwrap()[0].closed);
    assert!(
        w.hands.terminal("vps/t1").is_some(),
        "the other conversation's terminal is still there: {:?}",
        w.hands.calls()
    );
}

/// A reopen whose start went unanswered: it runs, so it was reopened (out
/// of the archive); it doesn't, so nothing is started and it stays closed.
#[tokio::test]
async fn an_unsure_reopen_is_what_herdr_core_says_it_is() {
    let c = conversation("vps", "c1");
    let mut w = World::new();
    w.r.archive_put(&c.archived(true, "closed in Sheepy", 5), By::Person, NOW)
        .unwrap();
    w.hands.add(chat("vps/t3", Some("c1"), None));
    unsure(&mut w.r, REOPEN, None, &c);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.acted, 1);
    assert!(w.r.archived().unwrap().is_empty());
    assert!(!w.hands.calls().contains(&"start".to_string()));

    let mut w = World::new();
    w.r.archive_put(&c.archived(true, "closed in Sheepy", 5), By::Person, NOW)
        .unwrap();
    unsure(&mut w.r, REOPEN, None, &c);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.dropped, 1);
    assert!(w.hands.runs("vps", "c1").is_none(), "nothing started");
    assert!(w.r.archived().unwrap()[0].closed);
    assert!(w.r.actions().unwrap().is_empty());

    // Unanswered again: it waits.
    let mut w = World::new();
    unsure(&mut w.r, REOPEN, None, &c);
    w.hands.fail("runs", "vps is unreachable");
    let d = w.act("vps", &[]).await;
    assert_eq!(d.waiting, 1);
    assert_eq!(w.r.actions().unwrap().len(), 1);
}

/// A reopen left part way whose conversation runs already (the start it
/// made went through): reopened, so it's out of the archive.
#[tokio::test]
async fn a_reopen_left_part_way_that_runs_already_leaves_the_archive() {
    let mut w = World::new();
    let c = conversation("vps", "c1");
    w.r.archive_put(&c.archived(true, "closed in Sheepy", 5), By::Person, NOW)
        .unwrap();
    w.hands.add(chat("vps/t3", Some("c1"), None));
    let gone = Owner {
        pid: u32::MAX,
        since: 1,
    };
    w.r.action_begin(
        Some("c1"),
        "vps",
        REOPEN,
        &detail(gone, None, None, Some(&c)),
        By::Person,
        NOW,
    )
    .unwrap();
    let d = w.act("vps", &[]).await;
    assert_eq!(d.acted, 1);
    assert!(w.r.archived().unwrap().is_empty());
    assert_eq!(w.hands.terminals.borrow().len(), 1, "nothing else started");
}

/// A move to the chat its Sheepy left part way (decision 7): the copy it
/// moved from still running there, nothing more is done (never moved
/// unasked); ended, the conversation goes on here; open in Sheepy already,
/// it's done.
#[tokio::test]
async fn a_move_to_chat_left_part_way_goes_on_only_once_the_copy_there_ended() {
    let gone = Owner {
        pid: u32::MAX,
        since: 1,
    };
    let c = conversation("vps", "c1");
    let left = |w: &mut World| {
        w.r.action_begin(
            Some("c1"),
            "vps",
            TAKE_OVER,
            &detail(gone, None, None, Some(&c)),
            By::Person,
            NOW,
        )
        .unwrap();
    };

    let mut w = World::new();
    w.hands.outside.borrow_mut().insert("c1".into());
    left(&mut w);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.dropped, 1, "it still runs there");
    assert!(!w.hands.calls().contains(&"start".to_string()));
    assert!(w.r.actions().unwrap().is_empty());

    let mut w = World::new();
    left(&mut w);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.acted, 1, "it ended there: on here");
    assert!(w.hands.runs("vps", "c1").is_some());

    let mut w = World::new();
    w.hands.add(chat("vps/t3", Some("c1"), None));
    left(&mut w);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.acted, 1, "the move went through");
    assert!(!w.hands.calls().contains(&"start".to_string()));
    assert_eq!(w.hands.terminals.borrow().len(), 1, "nothing else started");
}

/// A move to a terminal its Sheepy left part way, the chat stopped: the
/// conversation goes on in a terminal of its own, never in the chat; one
/// that runs already (its terminal started) is done, nothing more started;
/// one that runs outside Sheepy is left to it; a start that fails is tried
/// again, the person told what it does in its words.
#[tokio::test]
async fn a_move_to_a_terminal_left_part_way_goes_on_in_a_terminal() {
    let gone = Owner {
        pid: u32::MAX,
        since: 1,
    };
    let c = conversation("vps", "c1");
    let left = |w: &mut World| {
        w.r.action_begin(
            Some("c1"),
            "vps",
            TO_TERMINAL,
            &detail(gone, None, None, Some(&c)),
            By::Person,
            NOW,
        )
        .unwrap();
    };
    let starts = |w: &World| {
        w.hands
            .calls()
            .into_iter()
            .filter(|c| c.starts_with("start"))
            .collect::<Vec<_>>()
    };

    let mut w = World::new();
    left(&mut w);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.acted, 1, "on in a terminal");
    assert_eq!(starts(&w), ["start in a terminal"], "never in the chat");
    let at = w.hands.runs("vps", "c1").expect("it runs");
    assert_eq!(w.hands.terminal(&at).unwrap()["argv"][0], "claude");
    assert!(w.r.actions().unwrap().is_empty());
    let acted = w.r.events(Some("c1"), Some("acted"), 5).unwrap();
    assert_eq!(acted[0].by, "person", "the person's move, finished");

    let mut w = World::new();
    w.hands.add(chat("vps/t3", Some("c1"), None));
    left(&mut w);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.acted, 1, "the move went through");
    assert_eq!(starts(&w), Vec::<String>::new());
    assert_eq!(w.hands.terminals.borrow().len(), 1, "nothing else started");

    let mut w = World::new();
    w.hands.outside.borrow_mut().insert("c1".into());
    left(&mut w);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.dropped, 1, "it runs outside Sheepy");
    assert_eq!(starts(&w), Vec::<String>::new());
    assert!(w.r.actions().unwrap().is_empty());

    let mut w = World::new();
    w.hands
        .fail("start in a terminal", "Claude Code isn't installed on vps");
    left(&mut w);
    let d = w.act("vps", &[]).await;
    assert_eq!(d.waiting, 1, "tried again");
    assert_eq!(w.r.actions().unwrap()[0].kind, TO_TERMINAL);
    assert_eq!(
        w.told.iter().map(|n| n.text.as_str()).collect::<Vec<_>>(),
        [
            "Couldn't move “Fix the build” to a terminal on vps: Claude Code isn't installed on \
             vps. Sheepy tries again in 2 minutes."
        ]
    );
}

#[tokio::test]
async fn another_machines_actions_are_left_to_its_own_pass() {
    let mut w = World::new();
    w.hands.add(chat("devdesk/t1", Some("c1"), None));
    let c = conversation("devdesk", "c1");
    left_part_way(&mut w.r, CLOSE, "devdesk/t1", &c, json!({}));
    let d = w.act("vps", &[]).await;
    assert_eq!(d, Done::default());
    assert!(w.hands.calls().is_empty());
}

#[tokio::test]
async fn an_action_of_a_running_sheepy_is_left_to_it() {
    let mut w = World::new();
    w.hands.add(chat("vps/t1", Some("c1"), None));
    let c = conversation("vps", "c1");
    w.r.action_begin(
        Some("c1"),
        "vps",
        CLOSE,
        &detail(Owner::me(), Some("vps/t1"), Some(100), Some(&c)),
        By::Person,
        NOW,
    )
    .unwrap();
    let d = w.act("vps", &[]).await;
    assert_eq!(d, Done::default());
    assert_eq!(w.hands.terminal("vps/t1").unwrap()["state"], "live");
}

/// A refusal as a helper nothing shows holds it (`unseen_error`).
fn held_unseen() -> String {
    format!(
        "{}: chat helper k1 on vps has it, with no terminal of its own",
        crate::HELD_UNSEEN
    )
}

/// A reopen whose start a hidden helper refused: nothing shows the
/// session, so it isn't reopened; the archive row and the action stay,
/// tried again once that helper is ended.
#[tokio::test]
async fn a_reopen_a_hidden_helper_refused_waits_and_leaves_the_archive_row() {
    let mut w = World::new();
    let c = conversation("vps", "c1");
    w.r.archive_put(&c.archived(true, "closed in Sheepy", 5), By::Person, NOW)
        .unwrap();
    let gone = Owner {
        pid: u32::MAX,
        since: 1,
    };
    w.r.action_begin(
        Some("c1"),
        "vps",
        REOPEN,
        &detail(gone, None, None, Some(&c)),
        By::Person,
        NOW,
    )
    .unwrap();
    w.hands.fail("start", &held_unseen());
    let d = w.act("vps", &[]).await;
    assert_eq!((d.acted, d.waiting), (0, 1));
    assert_eq!(w.r.archived().unwrap().len(), 1, "still in the archive");
    assert_eq!(w.r.actions().unwrap().len(), 1, "tried again later");
    assert!(w.hands.terminals.borrow().is_empty(), "nothing started");
}

/// A retry whose start a hidden helper refused: not done (nothing shows
/// it) and not one of the tries, so it waits rather than run out.
#[tokio::test]
async fn a_retry_a_hidden_helper_refused_waits_and_isnt_counted() {
    let mut w = World::new();
    w.hands.add(view::tests::back_as_a_shell(chat(
        "vps/t1",
        Some("c1"),
        None,
    )));
    w.hands.fail("start", &held_unseen());
    let (_, d) = w.pass("vps").await;
    assert_eq!((d.acted, d.waiting), (0, 1));
    let tries = crate::sessions::watch::retries(&w.r, "vps").unwrap();
    assert!(!tries["c1"][0].counted, "held: not a try");
    assert_eq!(w.r.actions().unwrap().len(), 1, "tried again later");
}
