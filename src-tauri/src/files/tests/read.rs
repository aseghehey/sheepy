//! files.rs's tests: reading a file for the viewer, on this computer and
//! on another machine through herdr-core.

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
    let on = Some("devhost");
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
        "There's no file at /srv/shop/GONE.md on devhost"
    );
    assert_eq!(
        from_read("/srv/shop\nnotfile\n", on, false).unwrap_err(),
        "/srv/shop on devhost isn't a file"
    );
    assert_eq!(
        from_read("/root/x.md\nunreadable\n", on, false).unwrap_err(),
        "Sheepy can't read /root/x.md on devhost"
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
    let big =
        |size: u64| from_read(&format!("/srv/a.log\n{size} 1\nbig\n"), None, false).unwrap_err();
    let limit = "too big to show here (the limit is 4 MB)";
    assert_eq!(big(500), format!("a.log is 500 bytes: {limit}"));
    assert_eq!(big(5_300), format!("a.log is 5.3 KB: {limit}"));
    assert_eq!(big(52_400), format!("a.log is 52 KB: {limit}"));
    assert_eq!(big(5_300_000), format!("a.log is 5.3 MB: {limit}"));
    assert_eq!(
        from_read("/srv/a.log\n7 1\nsomething else\n", Some("devhost"), false).unwrap_err(),
        "couldn't read /srv/a.log on devhost: an unexpected answer"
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
        let _herdr = crate::hc::fake::Herdr::answering(&crate::hc::fake::answer::Answer::error(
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
