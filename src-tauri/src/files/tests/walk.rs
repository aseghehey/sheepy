//! files.rs's tests: WHERE's walk, each path resolved before it's looked
//! at, links and repositories followed, and the automounted folders,
//! folders it can't go through and looks that fail left alone.

use super::*;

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
