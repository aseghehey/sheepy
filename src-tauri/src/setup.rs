//! Getting a machine ready for Sheepy, with as little as possible asked of
//! the person: herdr-core (which runs the terminals) from its official
//! installer, and encontra (search, and reading long logs) from its GitHub
//! release, checksum-checked, into ~/.local/bin. Nothing needs admin rights.
//! Claude Code and Codex are only looked for: each needs its own sign-in.

use crate::hc;
use serde_json::{Value, json};
use std::time::Duration;

/// herdr-core's official installer (Apache-2.0; checks its download's
/// checksum, installs into ~/.local/bin, starts no core on a fresh install).
const HERDR_CORE_INSTALLER: &str = "https://releases.herdr.dev/core/install.sh";

/// encontra's latest release on GitHub.
const ENCONTRA_RELEASES: &str = "https://github.com/aseghehey/encontra/releases/latest/download";

/// Installs encontra on the machine it runs on: $1 is the release base URL.
/// Picks the build for this OS and CPU, checks it against its published
/// checksum, and swaps it into ~/.local/bin in one step. Exit 0: installed;
/// 5: checksum mismatch; 6: couldn't download (no network to GitHub, say);
/// 7: no build for this machine.
const ENCONTRA_INSTALL: &str = r#"set -u
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) t=aarch64-apple-darwin ;;
  Linux-x86_64) t=x86_64-unknown-linux-musl ;;
  *) echo "no encontra build for $(uname -s) $(uname -m)"; exit 7 ;;
esac
d=$(mktemp -d) || exit 6
trap 'rm -rf "$d"' EXIT
curl -fsSL "$1/encontra-$t.tar.gz" -o "$d/e.tgz" && curl -fsSL "$1/encontra-$t.tar.gz.sha256" -o "$d/e.sha" || { echo "couldn't download encontra"; exit 6; }
want=$(awk '{print $1}' "$d/e.sha")
if command -v sha256sum >/dev/null 2>&1; then have=$(sha256sum < "$d/e.tgz" | awk '{print $1}'); else have=$(shasum -a 256 < "$d/e.tgz" | awk '{print $1}'); fi
[ -n "$want" ] && [ "$want" = "$have" ] || { echo "the encontra download is damaged (checksum mismatch)"; exit 5; }
tar -xzf "$d/e.tgz" -C "$d" encontra || { echo "couldn't unpack encontra"; exit 5; }
mkdir -p "$HOME/.local/bin" && chmod 755 "$d/encontra" && mv -f "$d/encontra" "$HOME/.local/bin/encontra" || exit 1
echo "installed $HOME/.local/bin/encontra""#;

/// Whether encontra runs on a machine: its path, or nothing.
const ENCONTRA_FIND: &str = r#"for s in "$HOME/.local/bin/encontra" "$(command -v encontra 2>/dev/null)"; do
  [ -n "$s" ] && [ -x "$s" ] && "$s" stats >/dev/null 2>&1 && { echo "$s"; exit 0; }
  [ -n "$s" ] && [ -x "$s" ] && { echo "$s"; exit 0; }
done
exit 1"#;

/// What your computer has of what Sheepy needs.
pub async fn status() -> Value {
    let core = hc::bin();
    let core_ok = core.exists();
    let version = if core_ok {
        hc::run(&["--version"])
            .await
            .ok()
            .map(|o| o.stdout.trim().to_string())
            .filter(|v| !v.is_empty())
    } else {
        None
    };
    let encontra = find_encontra(None).await;
    let claude = crate::find_program(None, "claude").await;
    let codex = crate::find_program(None, "codex").await;
    json!({
        "herdr_core": { "installed": core_ok && version.is_some(), "version": version },
        "encontra": { "installed": encontra.is_some(), "path": encontra },
        "claude": claude,
        "codex": codex,
        "arch": std::env::consts::ARCH,
    })
}

/// Where encontra is on `on`, if it's there.
pub async fn find_encontra(on: Option<&str>) -> Option<String> {
    let out = hc::sh(on, ENCONTRA_FIND, &[], 20).await.ok()?;
    let path = out.stdout.lines().next()?.trim().to_string();
    (out.code == 0 && !path.is_empty()).then_some(path)
}

/// Runs herdr-core's official installer, then starts the core.
pub async fn install_herdr_core() -> Result<String, String> {
    let script = format!("curl -fsSL {HERDR_CORE_INSTALLER} | sh");
    let run = tokio::process::Command::new("sh")
        .args(["-c", &script])
        .stdin(std::process::Stdio::null())
        .output();
    let out = tokio::time::timeout(Duration::from_secs(300), run)
        .await
        .map_err(|_| "the herdr-core installer took longer than 5 minutes".to_string())?
        .map_err(|e| format!("couldn't run the herdr-core installer: {e}"))?;
    let said = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    if !out.status.success() || !hc::bin().exists() {
        let last = said
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("it failed")
            .trim();
        return Err(format!("herdr-core didn't install: {last}"));
    }
    // A fresh install starts no core; Sheepy needs one running.
    let start = hc::run(&["server", "start"]).await?;
    if start.code != 0 {
        let st = hc::run(&["server", "status"]).await?;
        if st.code != 0 {
            return Err(format!(
                "herdr-core installed, but its core didn't start: {}",
                start.stderr.trim()
            ));
        }
    }
    log::info!("installed herdr-core");
    Ok("herdr-core is installed and running".into())
}

/// Installs encontra on `on` (None: your computer). On a machine that can't
/// reach GitHub, the Linux build is downloaded here, checked, and sent over.
pub async fn install_encontra(on: Option<&str>) -> Result<String, String> {
    let place = on.unwrap_or("your computer");
    let out = hc::sh(on, ENCONTRA_INSTALL, &[ENCONTRA_RELEASES], 180).await?;
    match out.code {
        0 => {
            log::info!("installed encontra on {place}");
            Ok(format!("encontra is installed on {place}"))
        }
        6 if on.is_some() => push_encontra(on.unwrap()).await,
        _ => Err(format!(
            "couldn't install encontra on {place}: {}",
            last_line(&out)
        )),
    }
}

/// encontra for a machine that can't download it: fetched and checked here,
/// then written there through herdr-core (its stdin), into ~/.local/bin.
async fn push_encontra(machine: &str) -> Result<String, String> {
    let dir = std::env::temp_dir().join(format!("sheepy-encontra-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    let fetch = r#"set -u
d=$2
curl -fsSL "$1/encontra-x86_64-unknown-linux-musl.tar.gz" -o "$d/e.tgz" && curl -fsSL "$1/encontra-x86_64-unknown-linux-musl.tar.gz.sha256" -o "$d/e.sha" || exit 6
want=$(awk '{print $1}' "$d/e.sha"); have=$(shasum -a 256 < "$d/e.tgz" | awk '{print $1}')
[ -n "$want" ] && [ "$want" = "$have" ] || exit 5
tar -xzf "$d/e.tgz" -C "$d" encontra"#;
    let dir_s = dir.to_string_lossy().to_string();
    let got = hc::sh(None, fetch, &[ENCONTRA_RELEASES, &dir_s], 180).await?;
    let result = if got.code != 0 {
        Err(format!(
            "couldn't download encontra for {machine} here either ({})",
            got.code
        ))
    } else {
        let bytes = std::fs::read(dir.join("encontra")).map_err(|e| e.to_string())?;
        let write = r#"mkdir -p "$HOME/.local/bin" && cat > "$HOME/.local/bin/encontra.new" && chmod 755 "$HOME/.local/bin/encontra.new" && mv -f "$HOME/.local/bin/encontra.new" "$HOME/.local/bin/encontra""#;
        let code = hc::exec_with_input(machine, &["sh", "-c", write], &bytes, 180).await?;
        if code == 0 {
            log::info!("sent encontra to {machine}");
            Ok(format!("encontra is installed on {machine}"))
        } else {
            Err(format!("couldn't write encontra on {machine}"))
        }
    };
    let _ = std::fs::remove_dir_all(&dir);
    result
}

/// encontra on `on`, installed if it isn't there: what was done, if anything.
pub async fn ensure_encontra(on: Option<&str>) -> Result<Option<String>, String> {
    if find_encontra(on).await.is_some() {
        return Ok(None);
    }
    install_encontra(on).await.map(Some)
}

fn last_line(out: &hc::Out) -> String {
    let text = format!("{}\n{}", out.stdout, out.stderr);
    text.lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("it failed")
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_install_script_refuses_a_damaged_download() {
        // A fake release: a tarball whose published checksum doesn't match.
        let dir = std::env::temp_dir().join(format!("sheepy-setup-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = if cfg!(target_os = "macos") {
            "aarch64-apple-darwin"
        } else {
            "x86_64-unknown-linux-musl"
        };
        std::fs::write(dir.join("encontra"), "#!/bin/sh\necho fake\n").unwrap();
        let tgz = dir.join(format!("encontra-{target}.tar.gz"));
        let made = std::process::Command::new("tar")
            .args([
                "-czf",
                tgz.to_str().unwrap(),
                "-C",
                dir.to_str().unwrap(),
                "encontra",
            ])
            .status()
            .unwrap();
        assert!(made.success());
        std::fs::write(
            dir.join(format!("encontra-{target}.tar.gz.sha256")),
            "0000  x\n",
        )
        .unwrap();
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let url = format!("file://{}", dir.display());
        let script = format!("HOME='{}'; export HOME; {ENCONTRA_INSTALL}", home.display());
        let out = hc::sh(None, &script, &[&url], 30).await.unwrap();
        assert_eq!(out.code, 5, "{} {}", out.stdout, out.stderr);
        assert!(!home.join(".local/bin/encontra").exists());

        // With the right checksum it installs.
        let sum = std::process::Command::new("shasum")
            .args(["-a", "256", tgz.to_str().unwrap()])
            .output()
            .unwrap();
        let sum = String::from_utf8_lossy(&sum.stdout)
            .split_whitespace()
            .next()
            .unwrap()
            .to_string();
        std::fs::write(
            dir.join(format!("encontra-{target}.tar.gz.sha256")),
            format!("{sum}  x\n"),
        )
        .unwrap();
        let out = hc::sh(None, &script, &[&url], 30).await.unwrap();
        assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
        assert!(home.join(".local/bin/encontra").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_missing_download_says_so() {
        let dir = std::env::temp_dir().join(format!("sheepy-setup-none-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("home")).unwrap();
        let script = format!(
            "HOME='{}'; export HOME; {ENCONTRA_INSTALL}",
            dir.join("home").display()
        );
        let out = hc::sh(
            None,
            &script,
            &[&format!("file://{}/nothing", dir.display())],
            30,
        )
        .await
        .unwrap();
        assert_eq!(out.code, 6);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Sheepy's releases, for knowing when there's a newer one.
const RELEASES_API: &str = "https://api.github.com/repos/aseghehey/sheepy/releases/latest";
/// The installer the README gives, which also updates.
const INSTALLER: &str = "https://raw.githubusercontent.com/aseghehey/sheepy/main/install.sh";

/// Whether `latest` (a release tag, "v0.2.0") is newer than `current`
/// ("0.1.0"): numbers compared part by part; anything unreadable isn't.
pub fn newer(latest: &str, current: &str) -> bool {
    let parts = |v: &str| -> Option<Vec<u64>> {
        v.trim()
            .trim_start_matches('v')
            .split(['.', '-'])
            .take(3)
            .map(|p| p.parse().ok())
            .collect()
    };
    match (parts(latest), parts(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

/// The latest release's tag and its notes, from GitHub (no account needed).
pub async fn latest_release() -> Result<(String, Option<String>), String> {
    let run = tokio::process::Command::new("curl")
        .args([
            "-fsSL",
            "-H",
            "Accept: application/vnd.github+json",
            "-A",
            "Sheepy",
            RELEASES_API,
        ])
        .stdin(std::process::Stdio::null())
        .output();
    let out = tokio::time::timeout(Duration::from_secs(20), run)
        .await
        .map_err(|_| "GitHub didn't answer".to_string())?
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err("couldn't reach GitHub".into());
    }
    let v: Value = serde_json::from_slice(&out.stdout)
        .map_err(|_| "GitHub answered something unexpected".to_string())?;
    let tag = v
        .get("tag_name")
        .and_then(Value::as_str)
        .map(String::from)
        .ok_or("no release yet".to_string())?;
    let notes = v
        .get("body")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(String::from);
    Ok((tag, notes))
}

/// The folder the running Sheepy.app is in, when it's an installed app
/// (…/Sheepy.app/Contents/MacOS/sheepy), not a development build.
pub fn app_folder(exe: &std::path::Path) -> Option<std::path::PathBuf> {
    let bundle = exe.parent()?.parent()?.parent()?;
    (bundle.file_name()? == "Sheepy.app")
        .then(|| bundle.parent().map(std::path::Path::to_path_buf))?
}

/// Installs the latest release over this one, with the same installer
/// (checksum-checked, swapped in whole), without opening it: the caller
/// restarts into it.
pub async fn install_update() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = app_folder(&exe)
        .ok_or("this isn't an installed Sheepy (a development build updates from its source)")?;
    let script = format!("curl -fsSL {INSTALLER} | sh");
    let run = tokio::process::Command::new("sh")
        .args(["-c", &script])
        .env("SHEEPY_NO_OPEN", "1")
        .env("SHEEPY_APPS", &dir)
        .stdin(std::process::Stdio::null())
        .output();
    let out = tokio::time::timeout(Duration::from_secs(300), run)
        .await
        .map_err(|_| "the update took longer than 5 minutes".to_string())?
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let said = String::from_utf8_lossy(&out.stderr);
        return Err(said
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("the update failed")
            .trim()
            .to_string());
    }
    log::info!("updated Sheepy in {}", dir.display());
    Ok("updated".into())
}

#[cfg(test)]
mod update_tests {
    use super::*;

    #[test]
    fn which_release_is_newer() {
        assert!(newer("v0.2.0", "0.1.0"));
        assert!(newer("v0.10.0", "0.9.3"), "numbers, not text");
        assert!(newer("v1.0.0", "0.99.99"));
        assert!(!newer("v0.1.0", "0.1.0"));
        assert!(!newer("v0.1.0", "0.2.0"));
        assert!(!newer("nightly", "0.1.0"), "unreadable: not newer");
        assert!(!newer("v0.2.0", "dev"));
    }

    #[test]
    fn only_an_installed_app_updates_itself() {
        let installed = std::path::Path::new("/Applications/Sheepy.app/Contents/MacOS/sheepy");
        assert_eq!(
            app_folder(installed),
            Some(std::path::PathBuf::from("/Applications"))
        );
        let mine = std::path::Path::new("/Users/me/Applications/Sheepy.app/Contents/MacOS/sheepy");
        assert_eq!(
            app_folder(mine),
            Some(std::path::PathBuf::from("/Users/me/Applications"))
        );
        assert_eq!(
            app_folder(std::path::Path::new(
                "/w/sheepy/src-tauri/target/debug/sheepy"
            )),
            None
        );
        assert_eq!(
            app_folder(std::path::Path::new(
                "/Applications/Sheepy Dev.app/Contents/MacOS/sheepy"
            )),
            None
        );
    }
}
