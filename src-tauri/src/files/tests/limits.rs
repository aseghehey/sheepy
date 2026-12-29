//! files.rs's tests: what WHERE's walk is held to, the looks per path,
//! the links followed and the lengths of paths.

use super::*;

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
