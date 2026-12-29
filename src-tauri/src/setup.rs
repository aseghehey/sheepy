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

/// Runs the installer at $1 once all of it is downloaded, else says so,
/// naming it, and ends with curl's exit code. `curl … | sh` ended with sh's
/// code, 0 for the nothing a failed download gives it, and could run the
/// start of one cut short.
const RUN_INSTALLER: &str = r#"s=$(curl -fsSL "$1") || { c=$?; echo "couldn't download $1" >&2; exit "$c"; }
printf '%s\n' "$s" | sh"#;

/// How long Sheepy waits for an installer before saying it's taking long.
/// The installer itself still runs to its end, and asking again waits for
/// it and tells how it went (`hc::installer_output`).
const INSTALLER_LIMIT: Duration = Duration::from_secs(300);

/// Where a download comes from: `url`. In tests, the fake home's
/// `downloads/<in_tests>` (`hc::fake::download`), so no test reaches the
/// internet or runs a real installer.
#[cfg(not(test))]
fn download(url: &'static str, _in_tests: &str) -> String {
    url.to_string()
}

#[cfg(test)]
fn download(_url: &'static str, in_tests: &str) -> String {
    hc::fake::download(in_tests)
}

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
    let installer = download(HERDR_CORE_INSTALLER, "herdr-core-install.sh");
    let out = hc::installer_output(
        "herdr-core installer",
        hc::local_command("sh")
            .args(["-c", RUN_INSTALLER, "sh", &installer])
            .stdin(std::process::Stdio::null()),
        INSTALLER_LIMIT,
    )
    .await
    .map_err(|e| format!("couldn't run the herdr-core installer: {e}"))?
    .ok_or(
        "the herdr-core installer is taking longer than 5 minutes. It's still finishing \
         in the background: try again to see how it went.",
    )?;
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
    start_core().await?;
    log::info!("installed herdr-core");
    Ok("herdr-core is installed and running".into())
}

/// Starts herdr-core's core, unless one runs: fine when `server start`
/// says so, or, when it fails, when `server status` finds one running.
async fn start_core() -> Result<(), String> {
    let start = hc::run(&["server", "start"]).await?;
    if start.code != 0 {
        let st = hc::run(&["server", "status"]).await?;
        if st.code != 0 {
            return Err(format!(
                "herdr-core installed, but its core didn't start: {}",
                core_said(&start.stderr)
            ));
        }
    }
    Ok(())
}

/// What herdr-core said on stderr without --json, in one line: its
/// `error: <message>` and `hint: <hint>` lines as `<message>; <hint>`
/// (herdr-core's cli.rs `fail`); anything else as it is.
fn core_said(stderr: &str) -> String {
    let line = |label: &str| {
        stderr
            .lines()
            .find_map(|l| l.strip_prefix(label))
            .map(|s| s.trim().to_string())
    };
    match line("error: ") {
        Some(message) => hc::CoreError {
            kind: String::new(),
            message,
            hint: line("hint: ").unwrap_or_default(),
        }
        .words(),
        None => stderr.trim().to_string(),
    }
}

/// Installs encontra on `on` (None: your computer). On a machine that can't
/// reach GitHub, the Linux build is downloaded here, checked, and sent over.
pub async fn install_encontra(on: Option<&str>) -> Result<String, String> {
    let place = on.unwrap_or("your computer");
    let releases = download(ENCONTRA_RELEASES, "encontra");
    let out = hc::sh(on, ENCONTRA_INSTALL, &[&releases], 180).await?;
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
    // Removed whenever this ends, a dropped call included.
    let dir = hc::PrivateDir::new("sheepy-encontra")
        .map_err(|e| format!("couldn't make a folder to download encontra into: {e}"))?;
    let fetch = r#"set -u
d=$2
curl -fsSL "$1/encontra-x86_64-unknown-linux-musl.tar.gz" -o "$d/e.tgz" && curl -fsSL "$1/encontra-x86_64-unknown-linux-musl.tar.gz.sha256" -o "$d/e.sha" || exit 6
want=$(awk '{print $1}' "$d/e.sha"); have=$(shasum -a 256 < "$d/e.tgz" | awk '{print $1}')
[ -n "$want" ] && [ "$want" = "$have" ] || exit 5
tar -xzf "$d/e.tgz" -C "$d" encontra"#;
    let dir_s = dir.to_string_lossy().to_string();
    let releases = download(ENCONTRA_RELEASES, "encontra");
    let got = hc::sh(None, fetch, &[&releases, &dir_s], 180).await?;
    if got.code != 0 {
        return Err(format!(
            "couldn't download encontra for {machine} here either ({})",
            got.code
        ));
    }
    let bytes = std::fs::read(dir.join("encontra")).map_err(|e| e.to_string())?;
    let write = r#"mkdir -p "$HOME/.local/bin" && cat > "$HOME/.local/bin/encontra.new" && chmod 755 "$HOME/.local/bin/encontra.new" && mv -f "$HOME/.local/bin/encontra.new" "$HOME/.local/bin/encontra""#;
    let code = hc::exec_with_input(machine, &["sh", "-c", write], &bytes, 180).await?;
    if code == 0 {
        log::info!("sent encontra to {machine}");
        Ok(format!("encontra is installed on {machine}"))
    } else {
        Err(format!("couldn't write encontra on {machine}"))
    }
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
        // A fake release, where the fake home's downloads are: a tarball
        // whose published checksum doesn't match.
        let home = hc::fake::Home::new();
        let dir = home.join("downloads/encontra");
        std::fs::create_dir_all(&dir).unwrap();
        let target = if cfg!(target_os = "macos") {
            "aarch64-apple-darwin"
        } else {
            "x86_64-unknown-linux-musl"
        };
        std::fs::write(dir.join("encontra"), "#!/bin/sh\necho fake\n").unwrap();
        let tgz = dir.join(format!("encontra-{target}.tar.gz"));
        let made = hc::fake::command("tar")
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
        assert_eq!(
            install_encontra(None).await.unwrap_err(),
            "couldn't install encontra on your computer: the encontra download is damaged (checksum mismatch)"
        );
        assert!(!home.join(".local/bin/encontra").exists());

        // With the right checksum it installs.
        let sum = hc::fake::command("shasum")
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
        assert_eq!(
            install_encontra(None).await.unwrap(),
            "encontra is installed on your computer"
        );
        assert_eq!(
            std::fs::read_to_string(home.join(".local/bin/encontra")).unwrap(),
            "#!/bin/sh\necho fake\n"
        );
    }

    /// Every download is a file in the fake home: herdr-core's installer
    /// can't be the real one, and runs, when a test gives one, in the fake
    /// home; the core is then started through the stand-in.
    #[tokio::test]
    async fn no_test_downloads_or_runs_a_real_installer() {
        let home = hc::fake::Home::new();
        let h = home.display();
        assert_eq!(
            [
                download(HERDR_CORE_INSTALLER, "herdr-core-install.sh"),
                download(ENCONTRA_RELEASES, "encontra"),
                download(RELEASES_API, "sheepy-latest.json"),
                download(INSTALLER, "sheepy-install.sh"),
            ],
            [
                format!("file://{h}/downloads/herdr-core-install.sh"),
                format!("file://{h}/downloads/encontra"),
                format!("file://{h}/downloads/sheepy-latest.json"),
                format!("file://{h}/downloads/sheepy-install.sh"),
            ]
        );
        assert_eq!(
            install_herdr_core().await,
            Err(format!(
                "herdr-core didn't install: couldn't download file://{h}/downloads/herdr-core-install.sh"
            )),
            "nothing to download"
        );
        home.write(
            "downloads/herdr-core-install.sh",
            r#"echo "installing in $HOME" > "$HOME/installed""#,
        );
        let herdr = hc::fake::Herdr::new(RUNNING);
        assert_eq!(
            install_herdr_core().await.unwrap(),
            "herdr-core is installed and running"
        );
        assert_eq!(
            std::fs::read_to_string(home.join("installed")).unwrap(),
            format!("installing in {h}\n")
        );
        assert_eq!(herdr.calls(), [["server", "start"]]);
        assert_eq!(
            latest_release().await.unwrap_err(),
            "couldn't reach GitHub",
            "no release file: no GitHub"
        );
    }

    /// Sending encontra to two machines at once, neither of which can
    /// download it: each send fetches into a folder of its own, so neither
    /// removes the other's download halfway through.
    #[tokio::test]
    async fn encontra_sent_to_two_machines_at_once_reaches_both() {
        use hc::fake::answer::Exec;
        let home = hc::fake::Home::new();
        let release = home.join("downloads/encontra");
        let program = "#!/bin/sh\necho sent\n";
        home.write("downloads/encontra/encontra", program);
        let tgz = release.join("encontra-x86_64-unknown-linux-musl.tar.gz");
        let made = hc::fake::command("tar")
            .arg("-czf")
            .arg(&tgz)
            .arg("-C")
            .arg(&release)
            .arg("encontra")
            .status()
            .unwrap();
        assert!(made.success());
        let sum = hc::fake::command("shasum")
            .args(["-a", "256"])
            .arg(&tgz)
            .output()
            .unwrap();
        let mut sha = tgz.into_os_string();
        sha.push(".sha256");
        std::fs::write(sha, sum.stdout).unwrap();
        // The machine can't download it (6); writing what it's sent works.
        // Sending to "first" notes the download folders there are; sending
        // to "slow" says it was reached, then never ends.
        let tmp = home.join(".tmp");
        let sent = Exec::exited(0, "", "").raw().script();
        let herdr = hc::fake::Herdr::new(&format!(
            r#"case "$2 $4" in
  "--json "*) {cant} ;;
  "-i first") ls -d {tmp}/sheepy-encontra-* > "$HERDR_STAND_IN/seen"; {sent} ;;
  "-i slow") : > "$HERDR_STAND_IN/reached"; exec sleep 3600 ;;
  *) {sent} ;;
esac"#,
            cant = Exec::exited(6, "couldn't download encontra\n", "")
                .answer()
                .script(),
            tmp = hc::fake::quote(tmp.to_str().unwrap()),
        ));
        let downloads = || {
            std::fs::read_dir(&tmp)
                .unwrap()
                .filter(|e| {
                    let name = e.as_ref().unwrap().file_name();
                    name.to_string_lossy().starts_with("sheepy-encontra-")
                })
                .count()
        };
        // Into a private folder of its own in the fake home's temporary
        // folder, gone after.
        assert_eq!(
            install_encontra(Some("first")).await.as_deref(),
            Ok("encontra is installed on first")
        );
        let seen = std::fs::read_to_string(herdr.dir().join("seen")).unwrap();
        let seen: Vec<&str> = seen.lines().collect();
        assert_eq!(seen.len(), 1, "{seen:?}");
        assert!(seen[0].starts_with(tmp.to_str().unwrap()), "{seen:?}");
        assert_eq!(downloads(), 0);
        // Gone too when Sheepy stops waiting halfway: given up on once the
        // send has begun, with its download folder still there.
        let reached = herdr.dir().join("reached");
        let mut slow = Box::pin(install_encontra(Some("slow")));
        tokio::select! {
            ended = &mut slow => panic!("the send ended: {ended:?}"),
            () = async {
                while !reached.exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            } => {}
        }
        assert_eq!(downloads(), 1, "while it's sent");
        drop(slow);
        assert_eq!(downloads(), 0, "a call given up on");
        for _ in 0..40 {
            let (a, b) = tokio::join!(install_encontra(Some("a")), install_encontra(Some("b")));
            assert_eq!(
                (a.as_deref(), b.as_deref()),
                (
                    Ok("encontra is installed on a"),
                    Ok("encontra is installed on b")
                )
            );
        }
        let calls = herdr.calls();
        assert_eq!(calls.len(), 164);
        let sent: Vec<usize> = (0..calls.len()).filter(|&i| calls[i][1] == "-i").collect();
        assert_eq!(sent.len(), 82);
        assert!(
            sent.iter()
                .all(|&i| herdr.stdin(i).as_deref() == Some(program.as_bytes()))
        );
    }

    #[tokio::test]
    async fn a_missing_download_says_so() {
        let home = hc::fake::Home::new();
        let out = install_encontra(None).await.unwrap_err();
        let target = if cfg!(target_os = "macos") {
            "aarch64-apple-darwin"
        } else {
            "x86_64-unknown-linux-musl"
        };
        // Sheepy's words, curl's exit code (37: couldn't read the file) and
        // the file; curl's own wording differs between versions ("Couldn't
        // open file", "Could not open file").
        let file = format!(
            "{}/downloads/encontra/encontra-{target}.tar.gz",
            home.display()
        );
        assert!(
            out.starts_with("couldn't install encontra on your computer: curl: (37) ")
                && out.ends_with(&file),
            "{out}"
        );
    }

    use hc::fake::answer::{Exec, Kind};
    use hc::fake::{Herdr, Home};
    use std::path::Path;

    /// The builds of encontra a release has, as its releases name them.
    const TARGETS: [&str; 2] = ["aarch64-apple-darwin", "x86_64-unknown-linux-musl"];

    /// encontra's release in the fake home's downloads (`download(..,
    /// "encontra")`): `program` as each build, and its published checksum,
    /// a wrong one unless `checked`.
    fn release(home: &Home, program: &str, checked: bool) {
        let dir = home.join("downloads/encontra");
        let build = hc::fake::Folder::new();
        build.write("encontra", program);
        std::fs::create_dir_all(&dir).unwrap();
        for t in TARGETS {
            let tgz = dir.join(format!("encontra-{t}.tar.gz"));
            let made = hc::fake::command("tar")
                .arg("-czf")
                .arg(&tgz)
                .arg("-C")
                .arg(build.path())
                .arg("encontra")
                .status()
                .unwrap();
            assert!(made.success());
            let sum = hc::fake::command("shasum")
                .args(["-a", "256"])
                .arg(&tgz)
                .output()
                .unwrap();
            assert!(sum.status.success());
            let sum = String::from_utf8_lossy(&sum.stdout);
            let sum = sum.split_whitespace().next().unwrap();
            let published = if checked { sum } else { "0000" };
            std::fs::write(
                dir.join(format!("encontra-{t}.tar.gz.sha256")),
                format!("{published}  encontra-{t}.tar.gz\n"),
            )
            .unwrap();
        }
    }

    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    /// The call herdr-core gets to run `script` on vps, `args` as its $1…
    fn on_vps(timeout: u64, script: &str, args: &[&str]) -> Vec<String> {
        let t = timeout.to_string();
        let mut argv = vec!["exec", "--json", "--on", "vps", "--timeout", &t, "--"];
        argv.extend(["sh", "-c", script, "sh"]);
        argv.extend(args);
        argv.into_iter().map(String::from).collect()
    }

    const ENCONTRA: &str = "#!/bin/sh\necho 'encontra 9.9'\n";

    /// The system's words for a folder that isn't there (ENOENT), as Rust
    /// gives them: Sheepy's messages quote them, and they're the OS's.
    fn not_there() -> String {
        std::io::Error::from_raw_os_error(libc::ENOENT).to_string()
    }

    #[tokio::test]
    async fn the_status_says_what_this_computer_has() {
        let home = Home::new();
        let none = json!({
            "herdr_core": { "installed": false, "version": null },
            "encontra": { "installed": false, "path": null },
            "claude": null,
            "codex": null,
            "arch": std::env::consts::ARCH,
        });
        assert_eq!(status().await, none, "no herdr-core, nothing installed");

        // clap's `--version`: `hc <version>` (herdr-core's cli.rs,
        // `#[command(name = "hc", version)]`).
        let herdr = Herdr::new(r#"[ "$*" = --version ] && echo 'hc 0.1.23'"#);
        let encontra = home.join(".local/bin/encontra");
        std::fs::create_dir_all(encontra.parent().unwrap()).unwrap();
        hc::fake::write_program(&encontra, ENCONTRA);
        let claude = home.join("bin/claude");
        std::fs::create_dir_all(claude.parent().unwrap()).unwrap();
        hc::fake::write_program(&claude, "#!/bin/sh\n");
        assert_eq!(
            status().await,
            json!({
                "herdr_core": { "installed": true, "version": "hc 0.1.23" },
                "encontra": { "installed": true, "path": encontra },
                "claude": claude,
                "codex": null,
                "arch": std::env::consts::ARCH,
            })
        );
        assert_eq!(herdr.calls(), [["--version"]]);
        drop(herdr);

        // A herdr-core that says no version isn't one that works.
        let _herdr = Herdr::new("exit 0");
        assert_eq!(status().await["herdr_core"], none["herdr_core"]);
    }

    /// What `server start` and `server status` print without --json once
    /// they reach a core: a line on stdout, exit 0 (herdr-core's
    /// crates/herdr-core/src/cli.rs:619-636; `start` reaches a running core
    /// or starts one, client.rs:85-99).
    const RUNNING: &str = "echo 'core devdesk (6975a1b2) running, pid 14807, up 3s'";

    /// An error of herdr-core's without --json, as a line of sh: `error:
    /// <message>` and, when there is one, `hint: <hint>` on stderr
    /// (cli.rs:264-271, `fail`), and the kind's exit code (rpc.rs:55-69).
    fn says(kind: Kind, message: &str, hint: &str) -> String {
        let mut said = format!("error: {message}\n");
        if !hint.is_empty() {
            said.push_str(&format!("hint: {hint}\n"));
        }
        format!(
            "printf '%s' {} >&2; exit {}",
            hc::fake::quote(&said),
            kind.exit_code()
        )
    }

    /// The hint of herdr-core's `unavailable` errors (client.rs:68-70),
    /// which it gives when it can't start a core or reach one. A core that
    /// listens where this shell doesn't look has its own (client.rs:163-173).
    const CORE_LOG: &str = "check the core log in the state directory";

    const INSTALLER_FILE: &str = "downloads/herdr-core-install.sh";

    #[tokio::test]
    async fn herdr_core_is_installed_then_its_core_started() {
        let home = Home::new();
        home.write(INSTALLER_FILE, r#"echo "installed into $HOME/.local/bin""#);
        let herdr = Herdr::new(&format!(
            r#"case "$*" in "server start") {RUNNING} ;; *) exit 2 ;; esac"#
        ));
        assert_eq!(
            install_herdr_core().await,
            Ok("herdr-core is installed and running".to_string())
        );
        assert_eq!(herdr.calls(), [["server", "start"]]);
    }

    #[tokio::test]
    async fn a_core_that_wont_start_is_fine_when_one_is_running() {
        let home = Home::new();
        home.write(INSTALLER_FILE, "true");
        // A first start slower than herdr-core waits for (15 s:
        // client.rs:141, :267, :286-287), up by the time status asks.
        let herdr = Herdr::new(&format!(
            r#"case "$*" in "server start") {} ;; "server status") {RUNNING} ;; esac"#,
            says(
                Kind::Unavailable,
                "core did not start within 15 s",
                CORE_LOG
            )
        ));
        assert_eq!(
            install_herdr_core().await,
            Ok("herdr-core is installed and running".to_string())
        );
        assert_eq!(herdr.calls(), [["server", "start"], ["server", "status"]]);
    }

    #[tokio::test]
    async fn a_core_that_wont_start_says_why() {
        let home = Home::new();
        home.write(INSTALLER_FILE, "true");
        // Starting it fails (client.rs:140), and so does status, which on
        // Unix tries to start one too (platform/unix.rs:97) and here gives up
        // waiting (client.rs:141, :287): start's words say why.
        let herdr = Herdr::new(&format!(
            r#"case "$*" in "server start") {} ;; "server status") {} ;; esac"#,
            says(
                Kind::Unavailable,
                "cannot start core: Permission denied (os error 13)",
                CORE_LOG,
            ),
            says(
                Kind::Unavailable,
                "core did not start within 15 s",
                CORE_LOG
            )
        ));
        assert_eq!(
            install_herdr_core().await,
            Err(format!(
                "herdr-core installed, but its core didn't start: cannot start core: \
                 Permission denied (os error 13); {CORE_LOG}"
            ))
        );
        assert_eq!(herdr.calls(), [["server", "start"], ["server", "status"]]);
    }

    #[test]
    fn herdr_cores_words_are_said_in_one_line() {
        assert_eq!(
            core_said("error: core did not start within 15 s\nhint: check it\n"),
            "core did not start within 15 s; check it"
        );
        assert_eq!(core_said("error: no hint here\n"), "no hint here");
        // Not herdr-core's shape (it was killed, say): as it is.
        assert_eq!(core_said("  Killed\n"), "Killed");
    }

    #[tokio::test]
    async fn an_installer_that_fails_says_its_last_words() {
        let home = Home::new();
        let herdr = Herdr::new("exit 0");
        home.write(
            INSTALLER_FILE,
            "echo downloading; echo 'checksum mismatch' >&2; echo; exit 1",
        );
        assert_eq!(
            install_herdr_core().await,
            Err("herdr-core didn't install: checksum mismatch".to_string())
        );
        home.write(INSTALLER_FILE, "exit 1");
        assert_eq!(
            install_herdr_core().await,
            Err("herdr-core didn't install: it failed".to_string())
        );
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new(), "no core started");
        drop(herdr);
        // It ran, and said it was done, but left no herdr-core.
        home.write(INSTALLER_FILE, "echo done");
        assert_eq!(
            install_herdr_core().await,
            Err("herdr-core didn't install: done".to_string())
        );
        // No folder for its output: it can't be run at all.
        std::fs::remove_dir(home.join(".tmp")).unwrap();
        assert_eq!(
            install_herdr_core().await,
            Err(format!(
                "couldn't run the herdr-core installer: {}",
                not_there()
            ))
        );
    }

    #[tokio::test]
    async fn encontra_is_installed_on_a_machine_once_and_found_there_after() {
        let home = Home::new();
        release(&home, ENCONTRA, true);
        let herdr = Herdr::machine("");
        assert_eq!(find_encontra(Some("vps")).await, None);
        assert_eq!(
            ensure_encontra(Some("vps")).await,
            Ok(Some("encontra is installed on vps".to_string()))
        );
        let installed = herdr.home().join(".local/bin/encontra");
        assert_eq!(std::fs::read_to_string(&installed).unwrap(), ENCONTRA);
        assert_eq!(mode(&installed), 0o755);
        assert_eq!(
            find_encontra(Some("vps")).await,
            Some(installed.display().to_string())
        );
        assert_eq!(
            ensure_encontra(Some("vps")).await,
            Ok(None),
            "already there: nothing done"
        );
        let find = on_vps(20, ENCONTRA_FIND, &[]);
        let releases = hc::fake::download("encontra");
        let install = on_vps(180, ENCONTRA_INSTALL, &[&releases]);
        assert_eq!(
            herdr.calls(),
            [find.clone(), find.clone(), install, find.clone(), find]
        );
        assert!(!home.join(".local/bin/encontra").exists(), "not here");
    }

    #[tokio::test]
    async fn encontra_is_installed_here_when_it_isnt_there() {
        let home = Home::new();
        release(&home, ENCONTRA, true);
        assert_eq!(
            ensure_encontra(None).await,
            Ok(Some("encontra is installed on your computer".to_string()))
        );
        let installed = home.join(".local/bin/encontra");
        assert_eq!(std::fs::read_to_string(&installed).unwrap(), ENCONTRA);
        assert_eq!(
            find_encontra(None).await,
            Some(installed.display().to_string())
        );
        assert_eq!(ensure_encontra(None).await, Ok(None));
    }

    #[tokio::test]
    async fn a_damaged_download_isnt_installed_on_a_machine() {
        let home = Home::new();
        release(&home, ENCONTRA, false);
        let herdr = Herdr::machine("");
        assert_eq!(
            install_encontra(Some("vps")).await,
            Err(
                "couldn't install encontra on vps: the encontra download is damaged (checksum \
                 mismatch)"
                    .to_string()
            )
        );
        assert!(!herdr.home().join(".local/bin/encontra").exists());
        assert_eq!(herdr.calls().len(), 1, "nothing is sent instead");
    }

    /// A machine that can't download encontra (ENCONTRA_INSTALL's exit 6)
    /// and answers `exec -i` with `sent`.
    fn cant_download(sent: &Exec) -> Herdr {
        Herdr::new(&format!(
            r#"case "$2" in --json) {} ;; *) {} ;; esac"#,
            Exec::exited(6, "couldn't download encontra\n", "")
                .answer()
                .script(),
            sent.raw().script()
        ))
    }

    #[tokio::test]
    async fn encontra_sent_to_a_machine_is_what_was_checked_here() {
        let home = Home::new();
        let herdr = cant_download(&Exec::exited(0, "", ""));
        // Nothing to download here either.
        assert_eq!(
            install_encontra(Some("vps")).await,
            Err("couldn't download encontra for vps here either (6)".to_string())
        );
        release(&home, ENCONTRA, false);
        assert_eq!(
            install_encontra(Some("vps")).await,
            Err("couldn't download encontra for vps here either (5)".to_string())
        );
        assert_eq!(herdr.calls().len(), 2, "nothing damaged is sent");
        release(&home, ENCONTRA, true);
        assert_eq!(
            install_encontra(Some("vps")).await,
            Ok("encontra is installed on vps".to_string())
        );
        let write = r#"mkdir -p "$HOME/.local/bin" && cat > "$HOME/.local/bin/encontra.new" && chmod 755 "$HOME/.local/bin/encontra.new" && mv -f "$HOME/.local/bin/encontra.new" "$HOME/.local/bin/encontra""#;
        let calls = herdr.calls();
        assert_eq!(
            calls[3],
            [
                "exec",
                "-i",
                "--on",
                "vps",
                "--timeout",
                "180",
                "--",
                "sh",
                "-c",
                write
            ]
        );
        assert_eq!(calls.len(), 4);
        assert_eq!(herdr.stdin(3).as_deref(), Some(ENCONTRA.as_bytes()));
        assert_eq!(
            std::fs::read_dir(home.join(".tmp")).unwrap().count(),
            0,
            "what was fetched here is cleared away"
        );
    }

    #[tokio::test]
    async fn encontra_that_cant_be_written_or_fetched_here_says_so() {
        let home = Home::new();
        release(&home, ENCONTRA, true);
        // exec -i ends with the program's own exit code.
        let _herdr = cant_download(&Exec::exited(1, "", "mkdir: Permission denied\n"));
        assert_eq!(
            install_encontra(Some("vps")).await,
            Err("couldn't write encontra on vps".to_string())
        );
        std::fs::remove_dir(home.join(".tmp")).unwrap();
        assert_eq!(
            install_encontra(Some("vps")).await,
            Err(format!(
                "couldn't make a folder to download encontra into: {}",
                not_there()
            ))
        );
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
    let api = download(RELEASES_API, "sheepy-latest.json");
    let run = hc::output_local(
        hc::local_command("curl")
            .args([
                "-fsSL",
                "-H",
                "Accept: application/vnd.github+json",
                "-A",
                "Sheepy",
                &api,
            ])
            .stdin(std::process::Stdio::null()),
    );
    let out = tokio::time::timeout(hc::patience(Duration::from_secs(20)), run)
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
    install_update_of(&exe).await
}

/// `install_update` for the Sheepy whose program is `exe`.
async fn install_update_of(exe: &std::path::Path) -> Result<String, String> {
    let dir = app_folder(exe)
        .ok_or("this isn't an installed Sheepy (a development build updates from its source)")?;
    let installer = download(INSTALLER, "sheepy-install.sh");
    let out = hc::installer_output(
        "update",
        hc::local_command("sh")
            .args(["-c", RUN_INSTALLER, "sh", &installer])
            .env("SHEEPY_NO_OPEN", "1")
            .env("SHEEPY_APPS", &dir)
            .stdin(std::process::Stdio::null()),
        INSTALLER_LIMIT,
    )
    .await?
    .ok_or(
        "the update is taking longer than 5 minutes. It's still finishing in the \
         background: try again to see how it went.",
    )?;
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

    #[tokio::test]
    async fn the_latest_release_is_read_from_githubs_answer() {
        let home = hc::fake::Home::new();
        let answer = |text: &str| home.write("downloads/sheepy-latest.json", text);
        // GitHub's latest release (docs.github.com/en/rest/releases/releases
        // #get-the-latest-release), with the fields Sheepy reads and others.
        answer(
            r#"{"tag_name": "v0.3.1", "name": "v0.3.1", "draft": false, "body": "  ## What's new\n- Faster\n  "}"#,
        );
        assert_eq!(
            latest_release().await,
            Ok((
                "v0.3.1".to_string(),
                Some("## What's new\n- Faster".to_string())
            ))
        );
        for body in [r#""  ""#, "null"] {
            answer(&format!(r#"{{"tag_name": "v0.3.2", "body": {body}}}"#));
            assert_eq!(
                latest_release().await,
                Ok(("v0.3.2".to_string(), None)),
                "{body}: no notes"
            );
        }
        answer(r#"{"name": "draft"}"#);
        assert_eq!(latest_release().await, Err("no release yet".to_string()));
        answer("<html>rate limited</html>");
        assert_eq!(
            latest_release().await,
            Err("GitHub answered something unexpected".to_string())
        );
    }

    /// Sheepy installed in `apps`, as its program's path.
    fn installed_in(apps: &std::path::Path) -> std::path::PathBuf {
        apps.join("Sheepy.app/Contents/MacOS/sheepy")
    }

    const UPDATE_INSTALLER: &str = "downloads/sheepy-install.sh";

    #[tokio::test]
    async fn an_update_runs_the_installer_into_the_apps_folder_without_opening_it() {
        let home = hc::fake::Home::new();
        let apps = hc::fake::Folder::new();
        home.write(
            UPDATE_INSTALLER,
            r#"printf '%s|%s|%s' "$SHEEPY_NO_OPEN" "$SHEEPY_APPS" "$HOME" > "$SHEEPY_APPS/ran""#,
        );
        assert_eq!(
            install_update_of(&installed_in(&apps)).await,
            Ok("updated".to_string())
        );
        assert_eq!(
            std::fs::read_to_string(apps.join("ran")).unwrap(),
            format!("1|{}|{}", apps.display(), home.display())
        );
        // install.sh's own words when it fails (its fail(), on stderr),
        // after curl's (install.sh's `curl … || fail …`): the last are said.
        home.write(
            UPDATE_INSTALLER,
            r#"echo downloading; echo 'curl: (22) The requested URL returned error: 404' >&2; echo "Sheepy wasn't installed: the download is damaged (checksum mismatch); try again." >&2; echo >&2; exit 1"#,
        );
        assert_eq!(
            install_update_of(&installed_in(&apps)).await,
            Err(
                "Sheepy wasn't installed: the download is damaged (checksum mismatch); try again."
                    .to_string()
            )
        );
        home.write(UPDATE_INSTALLER, "echo 'only on stdout'; exit 3");
        assert_eq!(
            install_update_of(&installed_in(&apps)).await,
            Err("the update failed".to_string())
        );
    }

    #[tokio::test]
    async fn a_development_build_runs_no_installer() {
        let home = hc::fake::Home::new();
        home.write(UPDATE_INSTALLER, r#": > "$HOME/ran""#);
        let dev = "this isn't an installed Sheepy (a development build updates from its source)";
        assert_eq!(
            install_update_of(std::path::Path::new(
                "/w/sheepy/src-tauri/target/debug/sheepy"
            ))
            .await,
            Err(dev.to_string())
        );
        // This test's own program is no Sheepy.app either.
        assert_eq!(install_update().await, Err(dev.to_string()));
        assert!(!home.join("ran").exists());
    }

    /// An installer that couldn't be downloaded (no network, GitHub down)
    /// is no update: that's said, naming it, and nothing ran.
    #[tokio::test]
    async fn an_update_that_cant_be_downloaded_says_so() {
        let home = hc::fake::Home::new();
        let apps = hc::fake::Folder::new();
        assert_eq!(
            install_update_of(&installed_in(&apps)).await,
            Err(format!(
                "couldn't download file://{}/{UPDATE_INSTALLER}",
                home.display()
            ))
        );
        assert_eq!(std::fs::read_dir(apps.path()).unwrap().count(), 0);
    }
}

/// `start_core` against a real herdr-core (scripts/real-update.sh): in a
/// home of its own with herdr-core installed and no core running, it
/// starts one; again, with one running, it's fine and the same core runs.
/// Ignored: run by that script.
#[cfg(test)]
mod real_setup {
    use crate::hc::{self, fake::Herdr};

    async fn core() -> Option<(String, u64)> {
        let out = hc::run(&["server", "status", "--json"]).await.ok()?;
        let v: serde_json::Value = serde_json::from_str(out.stdout.trim()).ok()?;
        Some((v["core"]["id"].as_str()?.to_string(), v["pid"].as_u64()?))
    }

    #[tokio::test]
    #[ignore]
    async fn real_setup_starts_the_core_it_installed() {
        let hc = std::env::var("SHEEPY_REAL_FRESH_HC")
            .expect("SHEEPY_REAL_FRESH_HC: run by scripts/real-update.sh");
        let _herdr = Herdr::real(&hc);
        // Nothing asked of D's herdr-core before: on macOS `server status`
        // would start a core itself (herdr-core's platform
        // status_may_start_core).
        assert_eq!(super::start_core().await, Ok(()));
        let started = core().await.expect("a core runs");
        println!("started: {started:?}");
        assert_eq!(super::start_core().await, Ok(()));
        assert_eq!(core().await, Some(started), "the same core");
        let stop = hc::run(&["server", "stop"]).await.unwrap();
        assert_eq!(stop.code, 0, "{stop:?}");
    }
}
