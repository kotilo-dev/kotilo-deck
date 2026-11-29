//! Custom URL schemes (`kotilo://`): registry lookup + `ShellExecuteW`.
//!
//! The lookup comes first so a missing handler is an error rather than Windows'
//! "How do you want to open this?" / Store prompt.

use std::path::PathBuf;
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Foundation::{ERROR_SUCCESS, HWND};
use windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CLASSES_ROOT, KEY_READ,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

use crate::platform::shared::{self, scheme_of};
use crate::platform::{LaunchError, LaunchKind, PlatformError, Result};

/// True when `HKCR\<scheme>` exists and carries the `URL Protocol` marker value
/// (covers per-user `HKCU\Software\Classes` registrations too, HKCR merges them).
fn scheme_registered(scheme: &str) -> bool {
    let name = HSTRING::from(scheme);
    let mut key = HKEY::default();
    // SAFETY: `name` outlives the call; `key` is a valid out pointer and is closed below.
    unsafe {
        if RegOpenKeyExW(HKEY_CLASSES_ROOT, &name, Some(0), KEY_READ, &mut key) != ERROR_SUCCESS {
            return false;
        }
        let found =
            RegQueryValueExW(key, w!("URL Protocol"), None, None, None, None) == ERROR_SUCCESS;
        let _ = RegCloseKey(key);
        found
    }
}

pub fn open_url_scheme(url: &str) -> Result<()> {
    let scheme = scheme_of(url).ok_or_else(|| PlatformError::Os("not a URL".into()))?;
    if !scheme_registered(scheme) {
        return Err(PlatformError::Os(format!(
            "no app is registered for {scheme}:// links"
        )));
    }
    shell_open(HSTRING::from(url), "link")
}

/// Phase 4: opens a local folder in Explorer.
pub fn open_path(path: &std::path::Path) -> Result<()> {
    if !path.is_dir() {
        return Err(PlatformError::Os("folder does not exist".into()));
    }
    shell_open(HSTRING::from(path.as_os_str()), "folder")
}

fn refuse(e: LaunchError) -> PlatformError {
    PlatformError::Launch(e)
}
/// The canonical, plain drive path (`C:\Users\x\a.pdf`) of an `app` / `file` / `folder`
/// target. Network and device paths are `blocked-path` before the disk is touched, and again
/// after resolving: 8.3 short names, junctions and symlinks are followed, so a link that
/// leads to a UNC share or a device fails too. Mapped drive letters are accepted as such,
/// unless Windows resolves them to their UNC path.
fn resolve(kind: LaunchKind, target: &str) -> Result<PathBuf> {
    let target = target.trim();
    if shared::is_network_path(target) {
        return Err(refuse(LaunchError::BlockedPath));
    }
    let path = shared::absolute_path(target).map_err(refuse)?;
    if !shared::is_drive_path(target) {
        return Err(refuse(LaunchError::BlockedPath));
    }
    // Type first for files: a stream path (`a.pdf:evil.exe`) may not "exist" yet still run.
    if kind == LaunchKind::File && shared::is_blocked_file(path) {
        return Err(refuse(LaunchError::BlockedType));
    }
    let canonical = std::fs::canonicalize(path).map_err(|_| refuse(LaunchError::NotFound))?;
    let text = canonical
        .to_str()
        .ok_or_else(|| refuse(LaunchError::BlockedPath))?;
    // `\\?\C:\x` becomes `C:\x`; any other verbatim form (UNC, volume GUID, device) is out.
    let plain = match shared::strip_verbatim_drive(text) {
        Some(p) => p,
        None if shared::is_drive_path(text) => text,
        None => return Err(refuse(LaunchError::BlockedPath)),
    };
    Ok(PathBuf::from(plain))
}

/// The resolved path of a validated `app` / `file` / `folder` target (see [`resolve`]).
fn check_path(kind: LaunchKind, target: &str) -> Result<PathBuf> {
    if kind == LaunchKind::Url {
        return Err(refuse(LaunchError::InvalidUrl));
    }
    let path = resolve(kind, target)?;
    match kind {
        LaunchKind::Folder => {
            if !path.is_dir() {
                return Err(refuse(LaunchError::NotFound));
            }
        }
        LaunchKind::App => {
            if !path.is_file() {
                return Err(refuse(LaunchError::NotFound));
            }
            // Judged on what the target resolves to (a link named a.exe to a .bat fails).
            let exe = path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("exe"));
            if !exe || shared::has_stream_marker(path.to_str().unwrap_or(":")) {
                return Err(refuse(LaunchError::BlockedType));
            }
        }
        LaunchKind::File => {
            // Judged on what the target resolves to (a link named a.pdf to a .bat fails).
            if shared::is_blocked_file(&path) {
                return Err(refuse(LaunchError::BlockedType));
            }
            if !path.is_file() {
                return Err(refuse(LaunchError::NotFound));
            }
        }
        LaunchKind::Url => unreachable!("handled above"),
    }
    Ok(path)
}

/// Validates a Launcher target without starting it (see `Platform::check_launch`).
pub fn check_launch(kind: LaunchKind, target: &str) -> Result<()> {
    match kind {
        LaunchKind::Url => shared::parse_web_url(target).map(|_| ()).map_err(refuse),
        _ => check_path(kind, target).map(|_| ()),
    }
}

/// Validates and starts a Launcher target. No shell, no arguments; apps start with their
/// own folder as the working directory. What starts is the canonical path that was checked.
/// Nothing here logs the target.
pub fn launch(kind: LaunchKind, target: &str) -> Result<()> {
    let started = match kind {
        LaunchKind::Url => {
            let url = shared::parse_web_url(target).map_err(refuse)?;
            // The normalised form: exactly what was validated, ASCII only.
            shell_exec(HSTRING::from(url.as_str()), None, "link")
        }
        LaunchKind::Folder | LaunchKind::File => {
            let path = check_path(kind, target)?;
            shell_exec(HSTRING::from(path.as_os_str()), None, kind.as_str())
        }
        LaunchKind::App => {
            let path = check_path(kind, target)?;
            let dir = path.parent().map(|d| HSTRING::from(d.as_os_str()));
            shell_exec(HSTRING::from(path.as_os_str()), dir, "app")
        }
    };
    // The OS error text could name the file; callers only get the stable code.
    started.map_err(|_| refuse(LaunchError::Failed))
}

/// `ShellExecuteW("open", target)`. `what` names the target in error messages.
fn shell_open(url: HSTRING, what: &'static str) -> Result<()> {
    shell_exec(url, None, what)
}

/// `ShellExecuteW("open", file, no parameters, dir)`.
fn shell_exec(url: HSTRING, dir: Option<HSTRING>, what: &'static str) -> Result<()> {
    // ShellExecute wants an STA with OLE1 DDE off; use a throwaway thread so no runtime
    // thread's COM apartment is touched.
    std::thread::Builder::new()
        .name("shell-execute".into())
        .spawn(move || {
            let dir_ptr = dir.as_ref().map_or(PCWSTR::null(), |d| PCWSTR(d.as_ptr()));
            // SAFETY: COM init/uninit are paired on this thread; `url` and `dir` outlive
            // ShellExecuteW.
            unsafe {
                let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
                let r = ShellExecuteW(None::<HWND>, w!("open"), &url, None, dir_ptr, SW_SHOWNORMAL);
                if com.is_ok() {
                    CoUninitialize();
                }
                // > 32 means success (documented HINSTANCE pseudo-error codes).
                if r.0 as isize > 32 {
                    Ok(())
                } else {
                    Err(PlatformError::Os(format!(
                        "cannot open the {what} (code {})",
                        r.0 as isize
                    )))
                }
            }
        })
        .map_err(|e| PlatformError::Os(format!("cannot start shell thread: {e}")))?
        .join()
        .map_err(|_| PlatformError::Os("shell thread panicked".into()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unregistered_scheme_is_an_error_not_a_prompt() {
        assert!(!scheme_registered("kotilo-deck-test-unregistered-scheme"));
        assert!(open_url_scheme("kotilo-deck-test-unregistered-scheme://x").is_err());
    }

    #[test]
    fn open_path_rejects_missing_folder() {
        // The success path opens an Explorer window, so it is not exercised here.
        let dir = tempfile::tempdir().unwrap();
        assert!(open_path(&dir.path().join("missing")).is_err());
    }

    fn refused(r: Result<impl std::fmt::Debug>) -> &'static str {
        match r {
            Err(PlatformError::Launch(e)) => e.code(),
            other => panic!("expected a launch refusal, got {other:?}"),
        }
    }

    fn touch(dir: &std::path::Path, name: &str) -> String {
        let p = dir.join(name);
        std::fs::write(&p, b"x").unwrap();
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn launch_targets_are_validated_before_anything_starts() {
        let dir = tempfile::tempdir().unwrap();
        let check = |kind, target: &str| check_path(kind, target).map(|_| ());
        let exe = touch(dir.path(), "tool.exe");
        let upper = touch(dir.path(), "TOOL2.EXE");
        let pdf = touch(dir.path(), "doc.pdf");
        let upper_pdf = touch(dir.path(), "DOC2.PDF");
        let txt_exe = touch(dir.path(), "note.exe.txt");
        let blocked: Vec<String> = [
            "run.bat", "RUN2.BAT", "link.lnk", "s.ps1", "x.cmd", "p.svg", "p.html", "a.zip",
            "m.docm", "x.jar", "README",
        ]
        .iter()
        .map(|n| touch(dir.path(), n))
        .collect();
        let dir_s = dir.path().to_string_lossy().into_owned();

        // app: an existing local .exe only (any case)
        assert!(check(LaunchKind::App, &exe).is_ok());
        assert!(check(LaunchKind::App, &upper).is_ok());
        assert_eq!(refused(check(LaunchKind::App, &pdf)), "blocked-type");
        assert_eq!(refused(check(LaunchKind::App, &blocked[0])), "blocked-type");
        assert_eq!(refused(check(LaunchKind::App, &txt_exe)), "blocked-type");
        assert_eq!(refused(check(LaunchKind::App, &dir_s)), "not-found");
        assert_eq!(refused(check(LaunchKind::App, "tool.exe")), "not-found");
        assert_eq!(refused(check(LaunchKind::App, r"..\tool.exe")), "not-found");
        assert_eq!(
            refused(check(LaunchKind::App, &format!("{dir_s}\\missing.exe"))),
            "not-found"
        );

        // file: allowlisted document/media types only
        assert!(check(LaunchKind::File, &pdf).is_ok());
        assert!(
            check(LaunchKind::File, &txt_exe).is_ok(),
            "only the last extension counts"
        );
        assert!(check(LaunchKind::File, &upper_pdf).is_ok());
        for b in blocked.iter().chain([&exe, &upper]) {
            assert_eq!(refused(check(LaunchKind::File, b)), "blocked-type", "{b}");
        }
        assert_eq!(refused(check(LaunchKind::File, &dir_s)), "blocked-type");
        assert_eq!(refused(check(LaunchKind::File, "doc.pdf")), "not-found");
        assert_eq!(
            refused(check(LaunchKind::File, &format!("{dir_s}\\missing.pdf"))),
            "not-found"
        );
        assert_eq!(
            refused(check(LaunchKind::File, &format!("{pdf}:evil.exe"))),
            "blocked-type"
        );

        // folder: an existing absolute directory
        assert!(check(LaunchKind::Folder, &dir_s).is_ok());
        assert_eq!(refused(check(LaunchKind::Folder, &pdf)), "not-found");
        assert_eq!(refused(check(LaunchKind::Folder, ".")), "not-found");
        assert_eq!(refused(check(LaunchKind::Folder, "")), "not-found");

        // url never goes through the path rules
        assert_eq!(
            refused(check(LaunchKind::Url, "https://x.test")),
            "invalid-url"
        );
    }

    #[test]
    fn network_and_device_paths_are_blocked_for_every_path_kind() {
        for kind in [LaunchKind::App, LaunchKind::File, LaunchKind::Folder] {
            for p in [
                r"\\server\share\a.pdf",
                r"\\?\C:\Windows\notepad.exe",
                r"\\?\UNC\server\share\a.pdf",
                r"\\.\pipe\x",
                r"\\localhost@SSL\DavWWWRoot\a.pdf",
                r"\\localhost\C$\Windows",
                "//server/share/a.pdf",
                r"\\?\GLOBALROOT\Device\x",
            ] {
                assert_eq!(refused(check_path(kind, p)), "blocked-path", "{kind:?} {p}");
                assert_eq!(refused(launch(kind, p)), "blocked-path", "{kind:?} {p}");
            }
        }
    }

    #[test]
    fn resolve_returns_a_plain_drive_path() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = touch(dir.path(), "doc.pdf");
        let resolved = resolve(LaunchKind::File, &pdf).unwrap();
        let s = resolved.to_str().unwrap();
        assert!(shared::is_drive_path(s), "{s}");
        assert!(!s.starts_with(r"\\"), "{s}");
        assert!(resolved.is_file());
        // 8.3 aliases and `..` segments resolve to the same long path.
        let dotted = format!(
            "{}\\.\\..\\{}\\doc.pdf",
            dir.path().display(),
            dir.path().file_name().unwrap().to_string_lossy()
        );
        assert_eq!(resolve(LaunchKind::File, &dotted).unwrap(), resolved);
    }

    /// A link is judged by what it points at. Creating a symlink needs developer mode or
    /// elevation, so this skips quietly where Windows refuses.
    #[test]
    fn links_are_judged_by_their_target() {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let dir = tempfile::tempdir().unwrap();
        let bat = touch(dir.path(), "x.bat");
        let jar = touch(dir.path(), "x.jar");
        let exe = touch(dir.path(), "real.exe");
        let pdf = touch(dir.path(), "real.pdf");
        let link = |target: &str, name: &str| {
            let l = dir.path().join(name);
            symlink_file(target, &l)
                .ok()
                .map(|()| l.to_string_lossy().into_owned())
        };
        let (Some(a), Some(b)) = (link(&bat, "a.pdf"), link(&jar, "b.pdf")) else {
            eprintln!("symlinks are not permitted here; skipping");
            return;
        };
        assert_eq!(refused(check_path(LaunchKind::File, &a)), "blocked-type");
        assert_eq!(refused(check_path(LaunchKind::File, &b)), "blocked-type");
        let good = link(&pdf, "c.pdf").unwrap();
        assert!(check_path(LaunchKind::File, &good).is_ok());
        let as_app = link(&bat, "d.exe").unwrap();
        assert_eq!(
            refused(check_path(LaunchKind::App, &as_app)),
            "blocked-type"
        );
        let app_ok = link(&exe, "e.exe").unwrap();
        let resolved = check_path(LaunchKind::App, &app_ok).unwrap();
        assert!(
            resolved.ends_with("real.exe"),
            "the canonical target is launched"
        );
        // A directory link to a UNC path is refused after resolving.
        let unc = dir.path().join("unc");
        if symlink_dir(r"\\localhost\C$", &unc).is_ok() {
            assert_eq!(
                refused(check_path(LaunchKind::Folder, &unc.to_string_lossy())),
                "blocked-path"
            );
        }
    }

    /// Junctions need no privilege: the canonical (real) path is what gets opened.
    #[test]
    fn junctions_resolve_to_their_target() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        std::fs::create_dir(&real).unwrap();
        touch(&real, "doc.pdf");
        let junction = dir.path().join("junction");
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&real)
            .output()
            .is_ok_and(|o| o.status.success());
        if !made {
            eprintln!("cannot create a junction here; skipping");
            return;
        }
        let via = junction.join("doc.pdf");
        let resolved = check_path(LaunchKind::File, &via.to_string_lossy()).unwrap();
        let real_canonical = resolve(LaunchKind::Folder, &real.to_string_lossy()).unwrap();
        assert_eq!(resolved, real_canonical.join("doc.pdf"));
        let folder = check_path(LaunchKind::Folder, &junction.to_string_lossy()).unwrap();
        assert_eq!(folder, real_canonical);
    }

    #[test]
    fn check_launch_and_launch_refuse_bad_urls_without_starting_anything() {
        assert!(check_launch(LaunchKind::Url, "https://example.com").is_ok());
        for bad in [
            "javascript:alert(1)",
            "file:///C:/Windows/System32/cmd.exe",
            "ms-settings:sound",
            "ftp://x.test",
            "https://user:pw@example.com",
            "not a url",
        ] {
            assert_eq!(refused(check_launch(LaunchKind::Url, bad)), "invalid-url");
            assert_eq!(refused(launch(LaunchKind::Url, bad)), "invalid-url");
        }
        assert_eq!(
            refused(launch(LaunchKind::File, r"C:\definitely\missing\a.txt")),
            "not-found"
        );
        assert_eq!(
            refused(launch(LaunchKind::App, r"C:\Windows\System32\cmd.bat")),
            "not-found"
        );
    }
}
