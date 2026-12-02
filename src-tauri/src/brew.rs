use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter};

const BREW_PATH: &str = "/opt/homebrew/bin/brew";
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

// Defense-in-depth: only these brew subcommands may be invoked from the webview.
// Args are passed to Command without a shell, so there is no shell-injection vector;
// this simply bounds the blast radius if the frontend were ever compromised.
const ALLOWED: &[&str] = &[
    "install", "uninstall", "upgrade", "list", "outdated", "update", "cleanup", "--version", "--prefix",
];
fn allowed(args: &[String]) -> bool {
    args.first().map(|s| ALLOWED.contains(&s.as_str())).unwrap_or(false)
}

// ponytail: hardcode the Apple-Silicon brew path, fall back to PATH lookup (Intel / custom prefixes).
fn brew_bin() -> &'static str {
    if std::path::Path::new(BREW_PATH).exists() { BREW_PATH } else { "brew" }
}

/// SUDO_ASKPASS helper. Whenever brew or the Homebrew installer needs `sudo`, sudo runs this and
/// macOS shows its own password dialog. The password goes from that dialog straight to sudo, so
/// the app never sees or stores it. Written once per launch to the per-user temp dir, mode 0700.
fn askpass() -> Option<&'static PathBuf> {
    static PATH: OnceLock<Option<PathBuf>> = OnceLock::new();
    PATH.get_or_init(|| {
        // the bundled app icon on the dialog when running from the .app, a generic one in dev
        let icns = std::env::current_exe().ok()?.parent()?.parent()?.join("Resources/icon.icns");
        let icon = match icns.to_str() {
            Some(p) if icns.exists() && !p.contains(['\'', '"']) => format!("POSIX file \"{p}\""),
            _ => "caution".into(),
        };
        let path = std::env::temp_dir().join("brewstore-askpass");
        let _ = std::fs::remove_file(&path);
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o700).open(&path).ok()?;
        write!(
            f,
            r#"#!/bin/sh
exec /usr/bin/osascript -e 'activate' -e 'text returned of (display dialog "Homebrew needs your Mac password to finish." & return & return & "It goes straight to macOS. BrewStore never sees or stores it." with title "BrewStore" default answer "" with hidden answer with icon {icon} buttons {{"Cancel", "OK"}} default button "OK")'
"#
        )
        .ok()?;
        Some(path)
    })
    .as_ref()
}

fn with_askpass(mut c: Command) -> Command {
    if let Some(p) = askpass() {
        c.env("SUDO_ASKPASS", p);
    }
    c
}

fn brew() -> Command {
    let mut c = Command::new(brew_bin());
    c.env("HOMEBREW_NO_ENV_HINTS", "1")
        .env("HOMEBREW_NO_AUTO_UPDATE", "1")
        .env("HOMEBREW_NO_ANALYTICS", "1");
    with_askpass(c)
}

/// `brew <args>`. Cleanup only clears files: brew 7 also autoremoves unneeded dependency
/// formulae during `cleanup` by default, which would uninstall packages from a "clear cache" button.
fn brew_with(args: &[String]) -> Command {
    let mut c = brew();
    if args.first().is_some_and(|a| a == "cleanup") {
        c.env("HOMEBREW_NO_AUTOREMOVE", "1");
    }
    c.args(args);
    c
}

#[derive(Clone, serde::Serialize)]
struct LineEvt {
    id: u64,
    text: String,
}

#[derive(Clone, serde::Serialize)]
struct DoneEvt {
    id: u64,
    success: bool,
}

/// Spawn `cmd` on a thread and emit each stdout/stderr line as it arrives, then a done event.
/// Returns the job id the frontend filters events by.
fn stream(app: AppHandle, mut cmd: Command) -> u64 {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    std::thread::spawn(move || {
        let mut child = match cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = app.emit("brew-output", LineEvt { id, text: format!("could not start: {e}") });
                let _ = app.emit("brew-done", DoneEvt { id, success: false });
                return;
            }
        };
        let stdout = child.stdout.take().expect("stdout piped");
        let stderr = child.stderr.take().expect("stderr piped");
        let app_err = app.clone();
        let err_thread = std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let _ = app_err.emit("brew-output", LineEvt { id, text: line });
            }
        });
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = app.emit("brew-output", LineEvt { id, text: line });
        }
        let _ = err_thread.join();
        let success = child.wait().map(|s| s.success()).unwrap_or(false);
        let _ = app.emit("brew-done", DoneEvt { id, success });
    });
    id
}

/// Run a brew subcommand, streaming its output. This is the live-install hero.
#[tauri::command]
pub fn brew_run(app: AppHandle, args: Vec<String>) -> u64 {
    if !allowed(&args) {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let _ = app.emit("brew-output", LineEvt { id, text: format!("blocked: brew {}", args.join(" ")) });
        let _ = app.emit("brew-done", DoneEvt { id, success: false });
        return id;
    }
    stream(app, brew_with(&args))
}

/// Whether Homebrew is installed (Apple-Silicon path, or anything named `brew` on PATH).
#[tauri::command]
pub fn brew_exists() -> bool {
    brew_bin() == BREW_PATH
        || Command::new("brew").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
}

/// Run the official Homebrew installer inside the app, streamed like any brew job.
/// NONINTERACTIVE skips its "Press RETURN" prompt, SUDO_ASKPASS gives it the native password
/// dialog, and it installs the Xcode Command Line Tools itself (headless, via softwareupdate).
#[tauri::command]
pub fn install_homebrew(app: AppHandle) -> u64 {
    let mut c = Command::new("/bin/bash");
    c.args(["-c", r#"s="$(/usr/bin/curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" || exit 1; /bin/bash -c "$s""#])
        .env("NONINTERACTIVE", "1");
    stream(app, with_askpass(c))
}

/// App Management (macOS privacy) has no API to request or query it, so probe: create and delete
/// a hidden file in up to three apps this user owns. EPERM means macOS blocked it; macOS then shows
/// its own "prevented from modifying apps" notice and lists BrewStore under App Management.
/// None when there's no user-owned app to test against.
/// ponytail: heuristic; an app that was never opened may not be protected yet and read as allowed.
#[tauri::command]
pub fn app_management() -> Option<bool> {
    let uid = std::fs::metadata(std::env::var("HOME").ok()?).ok()?.uid();
    let own = std::env::current_exe().ok()?;
    let apps = std::fs::read_dir("/Applications").ok()?.flatten().map(|e| e.path()).filter(|p| {
        p.extension().is_some_and(|x| x == "app") && !own.starts_with(p) && p.metadata().is_ok_and(|m| m.uid() == uid)
    });
    let mut ok = false;
    for app in apps.take(3) {
        let probe = app.join(".brewstore-access-check");
        match std::fs::File::create(&probe) {
            Ok(_) => ok = std::fs::remove_file(&probe).is_ok() || ok,
            Err(e) if e.raw_os_error() == Some(1) => return Some(false),
            Err(_) => {}
        }
    }
    ok.then_some(true)
}

/// Open System Settings at Privacy & Security → App Management.
#[tauri::command]
pub fn open_app_management() {
    let _ = Command::new("/usr/bin/open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles")
        .status();
}

/// Names of .app bundles in /Applications — the pool the Adopt view matches against casks.
/// ponytail: /Applications only; ~/Applications is rare enough to skip.
#[tauri::command]
pub fn list_apps() -> Vec<String> {
    std::fs::read_dir("/Applications")
        .map(|rd| {
            rd.filter_map(|e| e.ok()?.file_name().into_string().ok())
                .filter_map(|n| n.strip_suffix(".app").map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Run a brew subcommand and return stdout (for list / outdated / info-style reads).
/// Async + spawn_blocking: a plain sync command runs on the main thread and freezes the window
/// for as long as brew takes (`outdated` and `cleanup -n` can take seconds).
#[tauri::command]
pub async fn brew_query(args: Vec<String>) -> Result<String, String> {
    if !allowed(&args) {
        return Err(format!("blocked: brew {}", args.join(" ")));
    }
    let out = tauri::async_runtime::spawn_blocking(move || brew_with(&args).output())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    // `brew outdated` etc. can exit non-zero yet still print useful stdout.
    if out.status.success() || !stdout.trim().is_empty() {
        Ok(stdout)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).into_owned())
    }
}
