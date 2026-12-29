//! files.rs's tests: the home folder, spelled with two slashes, a home
//! that is a repository, and paths taken from it.

use super::*;

#[test]
fn a_home_spelled_with_two_slashes_is_still_the_home_whatever_the_shell() {
    let home = crate::hc::fake::Home::new();
    put(&home, "proj/docs/x.md");
    let at = real(&home.to_string_lossy()).to_string_lossy().into_owned();
    for shell in shells() {
        for home in [at.clone(), format!("/{at}")] {
            for place in [
                format!("/{at}"),
                format!("/{at}/."),
                format!("//{at}/proj/.."),
            ] {
                // Too much to go through: nothing searched, nothing missing.
                let out = where_by(
                    shell,
                    std::path::Path::new(&home),
                    std::slice::from_ref(&place),
                    &strings(&["docs/x.md", "docs/gone.md"]),
                )
                .unwrap();
                assert_eq!(out, "", "{shell} HOME={home} {place}");
            }
        }
    }
}

#[tokio::test]
async fn the_disk_isnt_searched_but_a_home_that_is_a_repository_isnt_the_repository() {
    let home = crate::hc::fake::Home::new();
    let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
    // A dotfiles repository in the home folder.
    std::fs::create_dir_all(home.join(".git")).unwrap();
    put(&home, "proj/docs/plan.md");
    put(&home, "elsewhere/docs/other.md");
    let wanted = strings(&["docs/plan.md", "docs/other.md"]);
    let found = locate(None, &[s(&home.join("proj"))], &wanted)
        .await
        .unwrap();
    // The folder is searched, not the home it's in: what isn't in the
    // folder is checked and missing.
    assert_eq!(found["docs/plan.md"].len(), 1);
    assert_eq!(found["docs/other.md"], Vec::<String>::new());
    // The whole disk as a folder: nothing it should hold is checked.
    let found = locate(None, &strings(&["/"]), &wanted).await.unwrap();
    assert!(found.is_empty(), "{found:?}");
}

#[tokio::test]
async fn home_folder_paths_and_folders_are_taken_from_the_home() {
    let home = crate::hc::fake::Home::new();
    let notes = put(&home, "proj/NOTES.md");
    let plan = put(&home, "proj/docs/plan.md");
    let found = locate(
        None,
        &strings(&["~/proj"]),
        &strings(&["~/proj/NOTES.md", "~/proj/GONE.md", "docs/plan.md"]),
    )
    .await
    .unwrap();
    assert_eq!(found["~/proj/NOTES.md"], vec![notes]);
    assert_eq!(found["~/proj/GONE.md"], Vec::<String>::new());
    assert_eq!(found["docs/plan.md"].len(), 1);
    assert_eq!(real(&found["docs/plan.md"][0]), real(&plan));
    // The home itself is too much to go through.
    let found = locate(None, &strings(&["~"]), &strings(&["docs/plan.md"]))
        .await
        .unwrap();
    assert!(found.is_empty(), "{found:?}");
}
