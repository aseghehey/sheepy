//! files.rs's tests: finding the files a conversation names (`locate`),
//! in the folders it looks through.

use super::*;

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
