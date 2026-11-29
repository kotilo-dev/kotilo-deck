//! Custom URL schemes (`kotilo://`): `xdg-mime` lookup, then a detached `xdg-open`; also
//! folders (`open_path`).
//!
//! For custom schemes the lookup comes first so a missing handler is an error rather than a
//! desktop "choose an application" dialog. `http`/`https` skip it: every desktop has a
//! browser, and inside Flatpak (flatpak-xdg-utils ships `xdg-open` via the portal but no
//! `xdg-mime`) or on minimal desktops the lookup fails even though `xdg-open` works.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use super::cmd;
use crate::platform::shared::{self, scheme_of};
use crate::platform::{LaunchError, LaunchKind, PlatformError, Result};

fn refuse(e: LaunchError) -> PlatformError {
    PlatformError::Launch(e)
}

/// XDG application directories, most specific first: `$XDG_DATA_HOME` (default
/// `~/.local/share`) then `$XDG_DATA_DIRS` (default `/usr/local/share:/usr/share`), each
/// plus `applications`. Relative entries are ignored, as the spec says.
pub fn application_dirs(
    data_home: Option<&str>,
    home: Option<&str>,
    data_dirs: Option<&str>,
) -> Vec<PathBuf> {
    let home_share = data_home
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.map(|h| Path::new(h).join(".local/share")));
    let system = data_dirs
        .filter(|d| !d.is_empty())
        .unwrap_or("/usr/local/share:/usr/share");
    home_share
        .into_iter()
        .chain(system.split(':').map(PathBuf::from))
        .filter(|d| d.has_root())
        .map(|d| d.join("applications"))
        .collect()
}

fn env_application_dirs() -> Vec<PathBuf> {
    let var = |k: &str| std::env::var(k).ok();
    application_dirs(
        var("XDG_DATA_HOME").as_deref(),
        var("HOME").as_deref(),
        var("XDG_DATA_DIRS").as_deref(),
    )
}

/// The `.desktop` file of `id` in the first of `dirs` that has it.
pub fn find_desktop_file(id: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    if !shared::valid_desktop_id(id) {
        return None;
    }
    dirs.iter().map(|d| d.join(id)).find(|p| p.is_file())
}

/// Unix permission bits (0 where the platform has none, i.e. the Windows test build).
fn mode_of(meta: &std::fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode()
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        0
    }
}

/// Validates a `folder` or `file` target and returns its canonical path (symlinks resolved),
/// which is what gets opened. The extension and execute bit are judged on the resolved
/// target, so a link named `a.pdf` that points at a script is refused.
fn check_path(kind: LaunchKind, target: &str) -> Result<PathBuf> {
    let target = target.trim();
    if shared::is_network_path(target) {
        return Err(refuse(LaunchError::BlockedPath));
    }
    let path = shared::absolute_path(target).map_err(refuse)?;
    let canonical = std::fs::canonicalize(path).map_err(|_| refuse(LaunchError::NotFound))?;
    let meta = std::fs::metadata(&canonical).map_err(|_| refuse(LaunchError::NotFound))?;
    match kind {
        LaunchKind::Folder if meta.is_dir() => {}
        LaunchKind::File if meta.is_file() => {
            if shared::is_blocked_unix_file(&canonical, mode_of(&meta)) {
                return Err(refuse(LaunchError::BlockedType));
            }
        }
        LaunchKind::File => return Err(refuse(LaunchError::NotFound)),
        _ => return Err(refuse(LaunchError::NotFound)),
    }
    Ok(canonical)
}

/// `app` targets are desktop ids (`org.gnome.Calculator.desktop`), never paths.
fn check_app(id: &str, dirs: &[PathBuf]) -> Result<PathBuf> {
    find_desktop_file(id.trim(), dirs).ok_or_else(|| refuse(LaunchError::NotFound))
}

/// Validates a Launcher target without starting it (see `Platform::check_launch`).
pub fn check_launch(kind: LaunchKind, target: &str) -> Result<()> {
    match kind {
        LaunchKind::Url => shared::parse_web_url(target).map(|_| ()).map_err(refuse),
        LaunchKind::App => check_app(target, &env_application_dirs()).map(|_| ()),
        LaunchKind::Folder | LaunchKind::File => check_path(kind, target).map(|_| ()),
    }
}

/// Validates and starts a Launcher target: no shell, no arguments. Nothing here logs the
/// target; callers only get the stable error code.
pub fn launch(kind: LaunchKind, target: &str) -> Result<()> {
    let started = match kind {
        LaunchKind::Url => {
            let url = shared::parse_web_url(target).map_err(refuse)?;
            // Normalised and always starting with "http", so never an option.
            xdg_open(OsStr::new(url.as_str()))
        }
        LaunchKind::Folder | LaunchKind::File => {
            let path = check_path(kind, target)?;
            // Absolute, so it starts with `/` and is never an option.
            xdg_open(path.as_os_str())
        }
        LaunchKind::App => {
            let file = check_app(target, &env_application_dirs())?;
            launch_desktop_file(&file)
        }
    };
    started.map_err(|_| refuse(LaunchError::Failed))
}

/// `gtk-launch <id without .desktop>`, falling back to `gio launch <path>`.
fn launch_desktop_file(file: &Path) -> Result<()> {
    let id = file
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_suffix(".desktop"))
        .ok_or_else(|| PlatformError::Os("not a desktop file".into()))?;
    // `valid_desktop_id` forbids a leading `-`, so the id is never an option.
    // `gio` is only a fallback for "gtk-launch cannot be run at all". Once gtk-launch has
    // started, its outcome is final: retrying after a non-zero exit could start the app twice.
    if let Some(gtk) = cmd::which("gtk-launch") {
        if let Ok(child) = spawn_helper(&gtk, &[OsStr::new(id)]) {
            return wait_started(child);
        }
    }
    let gio = cmd::which("gio")
        .ok_or_else(|| PlatformError::Os("neither gtk-launch nor gio is installed".into()))?;
    let child = spawn_helper(&gio, &[OsStr::new("launch"), file.as_os_str()])
        .map_err(|e| PlatformError::Os(format!("cannot start helper: {e}")))?;
    wait_started(child)
}

/// How long a launcher helper may take to report failure before it counts as started.
const START_GRACE: Duration = Duration::from_secs(3);

/// Spawns `program args…` with no stdio, in its own process group. `Err` means the program
/// could not be run at all (nothing started).
fn spawn_helper(program: &Path, args: &[&OsStr]) -> std::io::Result<std::process::Child> {
    let mut c = cmd::command(program);
    c.args(args).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    c.spawn()
}

/// Waits for a spawned helper. Fails when it exits non-zero within [`START_GRACE`]; a helper
/// still running after that (a launched app that stayed attached) counts as started and is
/// reaped in the background.
fn wait_started(mut child: std::process::Child) -> Result<()> {
    let deadline = Instant::now() + START_GRACE;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => return Err(PlatformError::Os("helper failed".into())),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                let _ = std::thread::Builder::new()
                    .name("launch-reaper".into())
                    .spawn(move || {
                        let _ = child.wait();
                    });
                return Ok(());
            }
            Err(e) => return Err(PlatformError::Os(format!("helper wait failed: {e}"))),
        }
    }
}

/// `xdg-mime query default` output → the handler's `.desktop` id, if any.
pub fn handler_from(out: &str) -> Option<&str> {
    out.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .filter(|l| l.ends_with(".desktop"))
}

fn handler(xdg_mime: &Path, scheme: &str) -> Option<String> {
    let mime = format!("x-scheme-handler/{scheme}");
    let out = cmd::run(xdg_mime, ["query", "default", mime.as_str()]).ok()?;
    handler_from(&out).map(str::to_string)
}

/// Whether `scheme` needs a registered handler before `xdg-open` (custom schemes do; web
/// links go straight to `xdg-open`).
pub fn needs_handler_check(scheme: &str) -> bool {
    !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
}

pub fn open_url_scheme(url: &str) -> Result<()> {
    let scheme = scheme_of(url).ok_or_else(|| PlatformError::Os("not a URL".into()))?;
    if !needs_handler_check(scheme) {
        // The URL starts with a letter (`scheme_of`), so it can never be parsed as an option.
        return xdg_open(std::ffi::OsStr::new(url));
    }
    let not_registered =
        || PlatformError::Os(format!("no app is registered for {scheme}:// links"));
    let xdg_mime = cmd::which("xdg-mime").ok_or_else(not_registered)?;
    if handler(&xdg_mime, scheme).is_none() {
        return Err(not_registered());
    }
    // The URL starts with a letter (`scheme_of`), so it can never be parsed as an option.
    xdg_open(std::ffi::OsStr::new(url))
}

/// Opens a local folder in the file manager (`xdg-open <dir>`).
pub fn open_path(path: &Path) -> Result<()> {
    if !path.is_absolute() {
        // Absolute paths start with `/`, so they can never be parsed as an option.
        return Err(PlatformError::Os("path must be absolute".into()));
    }
    xdg_open(path.as_os_str())
}

/// Spawns `xdg-open <target>` detached and reaps it in the background.
fn xdg_open(target: &std::ffi::OsStr) -> Result<()> {
    let xdg_open = cmd::which("xdg-open")
        .ok_or_else(|| PlatformError::Os("xdg-open is not installed".into()))?;
    let mut c = cmd::command(&xdg_open);
    c.arg(target).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Own process group: the opened app does not get our terminal's signals.
        c.process_group(0);
    }
    let mut child = c
        .spawn()
        .map_err(|e| PlatformError::Os(format!("cannot open: {e}")))?;
    // Detached: reap it in the background so no zombie is left behind.
    let _ = std::thread::Builder::new()
        .name("xdg-open-reaper".into())
        .spawn(move || {
            let _ = child.wait();
        });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xdg_mime_output() {
        assert_eq!(handler_from("kotilo.desktop\n"), Some("kotilo.desktop"));
        assert_eq!(
            handler_from("\n  org.kotilo.Desktop.desktop  \n"),
            Some("org.kotilo.Desktop.desktop")
        );
        assert_eq!(handler_from(""), None, "no handler → never open a picker");
        assert_eq!(handler_from("\n"), None);
        assert_eq!(handler_from("xdg-mime: unknown mode"), None);
    }

    #[test]
    fn web_links_skip_the_handler_check() {
        assert!(!needs_handler_check("http"));
        assert!(!needs_handler_check("https"));
        assert!(!needs_handler_check("HTTPS"));
        assert!(needs_handler_check("kotilo"));
        assert!(needs_handler_check("httpx"));
        assert!(needs_handler_check("mailto"));
    }

    fn refused(r: Result<impl std::fmt::Debug>) -> &'static str {
        match r {
            Err(PlatformError::Launch(e)) => e.code(),
            other => panic!("expected a launch refusal, got {other:?}"),
        }
    }

    #[test]
    fn application_dirs_follow_the_xdg_spec() {
        let d = |a, b, c| application_dirs(a, b, c);
        assert_eq!(
            d(None, Some("/home/u"), None),
            [
                PathBuf::from("/home/u/.local/share/applications"),
                PathBuf::from("/usr/local/share/applications"),
                PathBuf::from("/usr/share/applications"),
            ]
        );
        assert_eq!(
            d(
                Some("/data"),
                Some("/home/u"),
                Some("/opt/share:rel/share:/usr/share")
            ),
            [
                PathBuf::from("/data/applications"),
                PathBuf::from("/opt/share/applications"),
                PathBuf::from("/usr/share/applications"),
            ],
            "relative entries are dropped"
        );
        assert_eq!(d(Some(""), Some("/h"), Some("")).len(), 3, "empty = unset");
        assert_eq!(d(None, None, None).len(), 2, "no HOME: system dirs only");
    }

    #[test]
    fn apps_are_desktop_ids_found_in_the_xdg_dirs() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("calc.desktop"), "[Desktop Entry]").unwrap();
        std::fs::create_dir(dir.path().join("fake.desktop")).unwrap();
        let dirs = vec![
            PathBuf::from("/nonexistent/applications"),
            dir.path().into(),
        ];
        assert_eq!(
            check_app("calc.desktop", &dirs).unwrap(),
            dir.path().join("calc.desktop")
        );
        assert!(check_app("  calc.desktop ", &dirs).is_ok());
        for bad in [
            "missing.desktop",
            "fake.desktop",
            "calc",
            "-calc.desktop",
            "../calc.desktop",
            "calc.desktop.sh",
            "",
        ] {
            assert_eq!(refused(check_app(bad, &dirs)), "not-found", "{bad}");
        }
        let abs = dir.path().join("calc.desktop");
        assert_eq!(
            refused(check_app(&abs.to_string_lossy(), &dirs)),
            "not-found",
            "paths are not desktop ids"
        );
    }

    #[test]
    fn files_and_folders_are_validated() {
        let dir = tempfile::tempdir().unwrap();
        let touch = |name: &str| {
            let p = dir.path().join(name);
            std::fs::write(&p, b"x").unwrap();
            p.to_string_lossy().into_owned()
        };
        let (pdf, sh, appimage, desktop) = (
            touch("a.pdf"),
            touch("a.sh"),
            touch("A.AppImage"),
            touch("a.desktop"),
        );
        let dir_s = dir.path().to_string_lossy().into_owned();
        assert!(check_launch(LaunchKind::File, &pdf).is_ok());
        for blocked in [&sh, &appimage, &desktop] {
            assert_eq!(
                refused(check_launch(LaunchKind::File, blocked)),
                "blocked-type"
            );
        }
        assert_eq!(refused(check_launch(LaunchKind::File, &dir_s)), "not-found");
        assert_eq!(
            refused(check_launch(LaunchKind::File, "a.pdf")),
            "not-found"
        );
        assert_eq!(
            refused(check_launch(
                LaunchKind::File,
                &format!("{dir_s}/missing.pdf")
            )),
            "not-found"
        );
        assert!(check_launch(LaunchKind::Folder, &dir_s).is_ok());
        assert_eq!(refused(check_launch(LaunchKind::Folder, &pdf)), "not-found");
        assert_eq!(refused(check_launch(LaunchKind::Folder, "")), "not-found");
        assert_eq!(refused(check_launch(LaunchKind::Folder, ".")), "not-found");
        assert_eq!(
            refused(launch(LaunchKind::Url, "javascript:alert(1)")),
            "invalid-url"
        );
        assert_eq!(refused(launch(LaunchKind::File, &sh)), "blocked-type");
    }

    #[test]
    #[cfg(unix)]
    fn execute_bit_blocks_any_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("notes.txt");
        std::fs::write(&p, b"x").unwrap();
        let target = p.to_string_lossy().into_owned();
        assert!(check_launch(LaunchKind::File, &target).is_ok());
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            refused(check_launch(LaunchKind::File, &target)),
            "blocked-type"
        );
        // A symlink is judged by what it points at.
        let link = dir.path().join("link.txt");
        std::os::unix::fs::symlink(&p, &link).unwrap();
        assert_eq!(
            refused(check_launch(LaunchKind::File, &link.to_string_lossy())),
            "blocked-type"
        );
    }

    #[test]
    #[cfg(unix)]
    fn symlinks_are_judged_by_their_target_and_the_canonical_path_is_opened() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().canonicalize().unwrap();
        let mk = |name: &str| {
            let p = real.join(name);
            std::fs::write(&p, b"x").unwrap();
            p
        };
        let (jar, sh, pdf) = (mk("x.jar"), mk("x.sh"), mk("real.pdf"));
        let link = |to: &Path, name: &str| {
            let l = real.join(name);
            symlink(to, &l).unwrap();
            l.to_string_lossy().into_owned()
        };
        for (to, name) in [(&jar, "a.pdf"), (&sh, "b.pdf")] {
            let l = link(to, name);
            assert_eq!(
                refused(check_launch(LaunchKind::File, &l)),
                "blocked-type",
                "{name}"
            );
        }
        let ok = link(&pdf, "c.pdf");
        assert_eq!(check_path(LaunchKind::File, &ok).unwrap(), pdf);
        // A folder link resolves to the folder itself.
        let sub = real.join("sub");
        std::fs::create_dir(&sub).unwrap();
        let dir_link = link(&sub, "dirlink");
        assert_eq!(check_path(LaunchKind::Folder, &dir_link).unwrap(), sub);
        // A dangling link is simply not found.
        let dangling = link(&real.join("nothing.pdf"), "d.pdf");
        assert_eq!(
            refused(check_launch(LaunchKind::File, &dangling)),
            "not-found"
        );
    }

    #[test]
    fn network_paths_are_blocked_for_files_and_folders() {
        for kind in [LaunchKind::File, LaunchKind::Folder] {
            for p in ["//server/share/a.pdf", r"\\server\share\a.pdf", "//?/x"] {
                assert_eq!(refused(check_launch(kind, p)), "blocked-path", "{p}");
                assert_eq!(refused(launch(kind, p)), "blocked-path", "{p}");
            }
        }
    }

    #[test]
    fn invalid_url_is_an_error() {
        assert!(matches!(
            open_url_scheme("not a url"),
            Err(PlatformError::Os(_))
        ));
    }
}
