use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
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

fn brew() -> Command {
    let mut c = Command::new(brew_bin());
    c.env("HOMEBREW_NO_ENV_HINTS", "1")
        .env("HOMEBREW_NO_AUTO_UPDATE", "1")
        .env("HOMEBREW_NO_ANALYTICS", "1");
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

/// Bring Terminal forward and run `script` in a new window (for anything that needs a password).
fn in_terminal(script: &str) -> Result<(), String> {
    Command::new("osascript")
        .args(["-e", r#"tell application "Terminal" to activate"#, "-e"])
        .arg(format!(r#"tell application "Terminal" to do script "{script}""#))
        .status()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Run a brew subcommand, streaming each output line to the webview as it arrives.
/// Returns a job id the frontend filters events by. This is the live-install hero.
#[tauri::command]
pub fn brew_run(app: AppHandle, args: Vec<String>) -> u64 {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    if !allowed(&args) {
        let _ = app.emit("brew-output", LineEvt { id, text: format!("blocked: brew {}", args.join(" ")) });
        let _ = app.emit("brew-done", DoneEvt { id, success: false });
        return id;
    }
    std::thread::spawn(move || {
        let mut child = match brew()
            .args(&args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let _ = app.emit("brew-output", LineEvt { id, text: format!("could not start brew: {e}") });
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

/// Whether Homebrew is installed (Apple-Silicon path, or anything named `brew` on PATH).
#[tauri::command]
pub fn brew_exists() -> bool {
    brew_bin() == BREW_PATH
        || Command::new("brew").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
}

/// Open Terminal and run the official Homebrew installer (interactive — the user enters
/// their password and follows the prompts there; it also pulls in Xcode Command Line Tools).
#[tauri::command]
pub fn install_homebrew() -> Result<(), String> {
    in_terminal(r#"/bin/bash -c \"$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\""#)
}

/// Re-run a brew command in a Terminal window — for casks that need an admin password
/// (e.g. a root-owned .app brew can't replace without sudo). Same allowlist as brew_run,
/// plus a strict charset check so nothing can escape the AppleScript string.
#[tauri::command]
pub fn brew_in_terminal(args: Vec<String>) -> Result<(), String> {
    let safe = |a: &String| a.chars().all(|c| c.is_ascii_alphanumeric() || "@._+-".contains(c));
    if !allowed(&args) || !args.iter().all(safe) {
        return Err(format!("blocked: brew {}", args.join(" ")));
    }
    in_terminal(&format!("{} {}", brew_bin(), args.join(" ")))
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
#[tauri::command]
pub fn brew_query(args: Vec<String>) -> Result<String, String> {
    if !allowed(&args) {
        return Err(format!("blocked: brew {}", args.join(" ")));
    }
    let out = brew().args(&args).output().map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    // `brew outdated` etc. can exit non-zero yet still print useful stdout.
    if out.status.success() || !stdout.trim().is_empty() {
        Ok(stdout)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).into_owned())
    }
}
