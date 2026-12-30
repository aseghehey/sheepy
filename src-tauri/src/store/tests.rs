//! store.rs's tests: sessions' records and events, forks, pruning, the
//! store on disk or missing, and timings.

use super::*;

fn fork(session: &str, parent: &str) -> Fork {
    Fork {
        session: session.into(),
        machine: Some("devhost".into()),
        parent: parent.into(),
        at: Some("a1".into()),
        agent: Some("claude".into()),
        cwd: Some("/srv/shop".into()),
        title: Some("Brie Otter".into()),
        made: 0,
    }
}

#[test]
fn a_fork_names_its_parent_and_keeps_what_was_first_known() {
    let c = mem();
    add_fork(&c, &fork("f1", "p1"), 10).unwrap();
    let mut again = fork("f1", "p2");
    again.title = None;
    add_fork(&c, &again, 20).unwrap();
    let mut local = fork("f2", "f1");
    local.machine = None;
    local.at = None;
    add_fork(&c, &local, 30).unwrap();
    let got = forks(&c).unwrap();
    assert_eq!(got.len(), 2);
    assert_eq!(got[0].parent, "p1", "a session is forked once");
    assert_eq!(got[0].title.as_deref(), Some("Brie Otter"));
    assert_eq!(got[0].made, 10);
    assert_eq!(got[1].machine, None, "this computer is no machine");
    assert_eq!(got[1].at, None, "a fork of all of it");
}

#[test]
fn a_fork_needs_its_session_and_another_parent() {
    let c = mem();
    assert!(add_fork(&c, &fork("", "p1"), 1).is_err());
    assert!(add_fork(&c, &fork("f1", " "), 1).is_err());
    assert!(add_fork(&c, &fork("f1", "f1"), 1).is_err());
    assert!(forks(&c).unwrap().is_empty());
}

#[test]
fn forks_outlive_pruning() {
    let c = mem();
    add_fork(&c, &fork("f1", "p1"), 1).unwrap();
    prune(&c, i64::MAX, i64::MAX).unwrap();
    assert_eq!(forks(&c).unwrap().len(), 1);
}

fn rec(session: &str, state: &str) -> Record {
    Record {
        session: session.into(),
        machine: Some("devhost".into()),
        agent: Some("claude".into()),
        address: Some("devhost/t1".into()),
        cwd: Some("/srv/shop".into()),
        title: Some("Brie Otter".into()),
        group: None,
        state: state.into(),
        why: None,
        holder: Some("h1".into()),
        seen: 10,
        changed: 0,
    }
}

fn mem() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    init(&c).unwrap();
    c
}

#[test]
fn records_come_back_as_written_and_a_change_of_state_is_an_event() {
    let mut c = mem();
    apply(
        &mut c,
        &[Change {
            record: rec("s1", "open"),
            from: None,
        }],
        100,
    )
    .unwrap();
    let mut later = rec("s1", "open");
    later.address = Some("devhost/t9".into());
    apply(
        &mut c,
        &[Change {
            record: later,
            from: Some("open".into()),
        }],
        200,
    )
    .unwrap();
    let mut gone = rec("s1", "quit");
    gone.address = Some("devhost/t9".into());
    gone.why = Some("ended while herdr-core kept running".into());
    apply(
        &mut c,
        &[Change {
            record: gone,
            from: Some("open".into()),
        }],
        300,
    )
    .unwrap();
    let got = load(&c).unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].state, "quit");
    assert_eq!(got[0].address.as_deref(), Some("devhost/t9"));
    assert_eq!(got[0].changed, 300, "when its state last changed");
    let ev = events(&c, Some("s1"), 10).unwrap();
    assert_eq!(ev.len(), 2, "the address change isn't a change of state");
    assert_eq!(
        (ev[0].from.as_deref(), ev[0].to.as_str()),
        (Some("open"), "quit")
    );
    assert_eq!(
        ev[0].why.as_deref(),
        Some("ended while herdr-core kept running")
    );
    assert_eq!((ev[1].from.as_deref(), ev[1].to.as_str()), (None, "open"));
}

#[test]
fn this_computer_is_no_machine() {
    let mut c = mem();
    let mut r = rec("s1", "open");
    r.machine = None;
    apply(
        &mut c,
        &[Change {
            record: r,
            from: None,
        }],
        1,
    )
    .unwrap();
    assert_eq!(load(&c).unwrap()[0].machine, None);
    assert_eq!(events(&c, None, 5).unwrap()[0].machine, None);
}

#[test]
fn nothing_is_written_when_one_change_is_wrong() {
    let mut c = mem();
    let bad = [
        Change {
            record: rec("s1", "open"),
            from: None,
        },
        Change {
            record: rec("s2", "vanished"),
            from: None,
        },
    ];
    assert!(apply(&mut c, &bad, 1).is_err());
    assert!(load(&c).unwrap().is_empty());
    assert!(
        apply(
            &mut c,
            &[Change {
                record: rec(" ", "open"),
                from: None
            }],
            1
        )
        .is_err()
    );
}

#[test]
fn old_ended_sessions_are_pruned_but_never_open_ones() {
    let mut c = mem();
    apply(
        &mut c,
        &[
            Change {
                record: rec("old-quit", "quit"),
                from: None,
            },
            Change {
                record: rec("old-open", "open"),
                from: None,
            },
            Change {
                record: rec("new-lost", "lost"),
                from: None,
            },
        ],
        50,
    )
    .unwrap();
    c.execute(
        "UPDATE sessions SET changed = 5, seen = 5 WHERE session <> 'new-lost'",
        [],
    )
    .unwrap();
    assert_eq!(prune(&c, 20, 0).unwrap(), 1);
    let left: Vec<String> = load(&c).unwrap().into_iter().map(|r| r.session).collect();
    assert_eq!(left, vec!["old-open".to_string(), "new-lost".to_string()]);
    prune(&c, 0, 1000).unwrap();
    assert!(events(&c, None, 10).unwrap().is_empty(), "old events go");
}

#[test]
fn a_store_on_disk_keeps_what_was_written() {
    let dir = crate::hc::fake::Folder::new();
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.db");
    let _ = std::fs::remove_file(&path);
    {
        let mut c = open(&path).unwrap();
        apply(
            &mut c,
            &[Change {
                record: rec("s1", "lost"),
                from: None,
            }],
            1,
        )
        .unwrap();
    }
    let c = open(&path).unwrap();
    assert_eq!(load(&c).unwrap()[0].state, "lost");
}

fn in_memory() -> Store {
    Store(Mutex::new(Some(mem())))
}

/// The database's name in a development build (the tests' kind).
const DEV_DB: &str = "sheepy-dev.db";

#[test]
fn the_store_is_kept_in_the_homes_sheepy_folder_and_found_again() {
    let home = crate::hc::fake::Home::new();
    let store = Store::open_default();
    store
        .apply(
            &[Change {
                record: rec("s1", "open"),
                from: None,
            }],
            100,
        )
        .unwrap();
    let names: Vec<String> = std::fs::read_dir(home.join(".sheepy"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".db"))
        .collect();
    assert_eq!(names, [DEV_DB]);
    drop(store);
    let again = Store::open_default();
    let mut want = rec("s1", "open");
    want.changed = 100;
    assert_eq!(again.sessions(200).unwrap(), vec![want]);
}

#[test]
fn without_a_store_nothing_is_remembered_and_each_call_says_so() {
    let home = crate::hc::fake::Folder::new();
    // A home that's a file, and a database that's a folder: no store.
    std::fs::write(home.join("file"), "").unwrap();
    std::fs::create_dir_all(home.join("db/.sheepy").join(DEV_DB)).unwrap();
    for store in [
        Store::open_in(None),
        Store::open_in(Some(&home.join("file"))),
        Store::open_in(Some(&home.join("db"))),
    ] {
        assert!(store.0.lock().unwrap().is_none());
        let no = "the session store couldn't be opened".to_string();
        assert_eq!(store.sessions(1), Err(no.clone()));
        assert_eq!(store.apply(&[], 1), Err(no.clone()));
        assert_eq!(store.events(None, None), Err(no.clone()));
        assert_eq!(store.forks(), Err(no.clone()));
        assert_eq!(store.add_fork(&fork("f1", "p1"), 1), Err(no.clone()));
        assert_eq!(store.timings(1), Err(no));
        // A timing is only lost.
        keep_timing(&store, &timing("new", None, 1, 5, true));
    }
}

#[test]
fn a_store_whose_lock_was_poisoned_is_unavailable() {
    let store = in_memory();
    std::thread::scope(|s| {
        let _ = s
            .spawn(|| {
                let _held = store.0.lock().unwrap();
                panic!("a panic while holding the store");
            })
            .join();
    });
    assert_eq!(
        store.forks(),
        Err("the session store is unavailable".to_string())
    );
}

#[test]
fn listing_sessions_forgets_the_old_ended_ones_first() {
    let store = in_memory();
    let now = 100 * DAY_MS;
    let mut old = rec("old-quit", "quit");
    old.seen = now - 15 * DAY_MS;
    old.changed = now - 15 * DAY_MS;
    let mut recent = rec("recent-quit", "quit");
    recent.seen = now - 13 * DAY_MS;
    recent.changed = now - 13 * DAY_MS;
    let mut running = rec("old-open", "open");
    running.seen = now - 20 * DAY_MS;
    running.changed = now - 20 * DAY_MS;
    let changes: Vec<Change> = [old, recent.clone(), running.clone()]
        .into_iter()
        .map(|record| Change { record, from: None })
        .collect();
    store.apply(&changes, now - 40 * DAY_MS).unwrap();
    // Ordered by when their state last changed.
    assert_eq!(store.sessions(now).unwrap(), vec![running, recent]);
    assert_eq!(
        store.events(None, None).unwrap(),
        Vec::<Event>::new(),
        "events older than a month go"
    );
}

#[test]
fn events_forks_and_timings_through_the_store() {
    let store = in_memory();
    for (n, state) in ["open", "quit", "lost"].into_iter().enumerate() {
        store
            .apply(
                &[Change {
                    record: rec("s1", state),
                    from: None,
                }],
                10 + n as i64,
            )
            .unwrap();
    }
    let event = |at: i64, from: Option<&str>, to: &str| Event {
        at,
        session: "s1".into(),
        machine: Some("devhost".into()),
        from: from.map(String::from),
        to: to.into(),
        why: None,
    };
    assert_eq!(
        store.events(Some("s1"), None).unwrap(),
        vec![
            event(12, Some("quit"), "lost"),
            event(11, Some("open"), "quit"),
            event(10, None, "open")
        ]
    );
    assert_eq!(
        store.events(None, Some(1)).unwrap(),
        vec![event(12, Some("quit"), "lost")]
    );
    assert_eq!(store.events(Some("s2"), None).unwrap(), vec![]);

    store.add_fork(&fork("f1", "s1"), 77).unwrap();
    let mut made = fork("f1", "s1");
    made.made = 77;
    assert_eq!(store.forks().unwrap(), vec![made]);

    let now = 100 * DAY_MS;
    keep_timing(&store, &timing("new", None, now - 31 * DAY_MS, 9000, true));
    keep_timing(&store, &timing("new", None, now - 1000, 3000, true));
    keep_timing(&store, &timing("new", None, now - 500, 20000, false));
    assert_eq!(
        store.timings(now).unwrap(),
        vec![Summary {
            kind: "new".into(),
            machine: None,
            count: 2,
            failed: 1,
            p50: 3000,
            p90: 3000,
            max: 3000,
            last: now - 500,
            steps: vec![("start".into(), 100), ("ready".into(), 2900)],
        }],
        "the last month's, the older one left out"
    );
}

fn timing(kind: &str, machine: Option<&str>, at: i64, ms: u64, ok: bool) -> Timing {
    Timing {
        at,
        kind: kind.into(),
        machine: machine.map(String::from),
        ms,
        steps: vec![
            ("start".into(), 100),
            ("ready".into(), ms.saturating_sub(100)),
        ],
        ok,
    }
}

#[test]
fn timings_are_kept_with_their_steps_and_read_back_since_a_time() {
    let c = mem();
    add_timing(&c, &timing("new", None, 10, 3000, true)).unwrap();
    add_timing(&c, &timing("new", Some("devhost"), 20, 1600, true)).unwrap();
    add_timing(&c, &timing("fork", None, 30, 20000, false)).unwrap();
    let all = timings(&c, 0).unwrap();
    assert_eq!(all.len(), 3);
    assert_eq!(all[0].machine, None, "this computer: no machine");
    assert_eq!(all[1].machine.as_deref(), Some("devhost"));
    assert_eq!(
        all[0].steps,
        vec![("start".to_string(), 100), ("ready".to_string(), 2900)]
    );
    assert!(!all[2].ok);
    let later: Vec<i64> = timings(&c, 20).unwrap().iter().map(|t| t.at).collect();
    assert_eq!(later, vec![20, 30]);
}

#[test]
fn a_timing_of_no_known_kind_is_refused() {
    let c = mem();
    assert!(add_timing(&c, &timing("teleport", None, 1, 5, true)).is_err());
    assert!(add_timing(&c, &timing("", None, 1, 5, true)).is_err());
    assert!(timings(&c, 0).unwrap().is_empty());
}

#[test]
fn steps_that_dont_read_are_none_and_old_timings_go_with_old_events() {
    let c = mem();
    c.execute(
            "INSERT INTO timings (at, kind, machine, ms, steps, ok) VALUES (5, 'open', '', 40, 'not json', 1)",
            [],
        )
        .unwrap();
    add_timing(&c, &timing("open", None, 2000, 40, true)).unwrap();
    assert!(timings(&c, 0).unwrap()[0].steps.is_empty());
    prune(&c, 0, 1000).unwrap();
    let left: Vec<i64> = timings(&c, 0).unwrap().iter().map(|t| t.at).collect();
    assert_eq!(left, vec![2000]);
}
