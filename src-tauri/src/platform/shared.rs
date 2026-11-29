//! Pure helpers shared by the Windows and Linux backends (no OS calls).

/// Max raw image bytes in an artwork data URL (base64 adds a third → ≈ 200 KB of JSON).
pub const ARTWORK_MAX_BYTES: usize = 150 * 1024;

/// `scheme` from `scheme:rest`, if it is a syntactically valid URL scheme.
pub fn scheme_of(url: &str) -> Option<&str> {
    let (scheme, _) = url.split_once(':')?;
    let mut chars = scheme.chars();
    let first_ok = chars.next().is_some_and(|c| c.is_ascii_alphabetic());
    (first_ok && chars.all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))).then_some(scheme)
}

pub fn sniff_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else {
        None
    }
}

pub fn base64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// Stable short id of an artwork data URL (FNV-1a 64, hex), so `media://state` events can
/// skip artwork the listeners already have.
pub fn artwork_key(url: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in url.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// `data:` URL for png/jpeg bytes within [`ARTWORK_MAX_BYTES`]; `None` otherwise.
pub fn artwork_data_url(bytes: &[u8]) -> Option<String> {
    let mime = sniff_mime(bytes)?;
    (bytes.len() <= ARTWORK_MAX_BYTES).then(|| format!("data:{mime};base64,{}", base64(bytes)))
}

// ── Launcher targets (pure rules; the OS modules add the file-system checks) ──────────────

use std::path::Path;

use super::LaunchError;

/// Longest URL a shortcut may hold.
pub const MAX_URL_LEN: usize = 2048;

/// A Launcher URL: exactly `http` or `https` with a host (so `javascript:`, `file:`,
/// `ms-settings:`, `data:` … are refused). Returns the parsed, normalised form; surrounding
/// whitespace is ignored.
pub fn parse_web_url(raw: &str) -> std::result::Result<url::Url, LaunchError> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > MAX_URL_LEN {
        return Err(LaunchError::InvalidUrl);
    }
    let parsed = url::Url::parse(raw).map_err(|_| LaunchError::InvalidUrl)?;
    // Exactly `scheme://host`: the parser alone also accepts `http:example.com`,
    // `http:/x` and `http:///x` (and turns backslashes into slashes), which no one means.
    let rest = raw.get(parsed.scheme().len() + 1..).unwrap_or_default();
    let authority_follows = rest.starts_with("//") && !rest[2..].starts_with(['/', '\\']);
    let web = matches!(parsed.scheme(), "http" | "https") && authority_follows;
    // No `user:password@host`: credentials in a link are a phishing trick and would be sent
    // to the host.
    let no_userinfo = parsed.username().is_empty() && parsed.password().is_none();
    if web && no_userinfo && parsed.host_str().is_some_and(|h| !h.is_empty()) {
        Ok(parsed)
    } else {
        Err(LaunchError::InvalidUrl)
    }
}

/// Targets that are absolute paths and nothing else: no NUL, never relative.
pub fn absolute_path(target: &str) -> std::result::Result<&Path, LaunchError> {
    let target = target.trim();
    let path = Path::new(target);
    if target.is_empty() || target.contains('\0') || !path.is_absolute() {
        return Err(LaunchError::NotFound);
    }
    Ok(path)
}

/// A UNC / device / WebDAV path: starts with two separators (`\\server\share`, `\\?\C:\`,
/// `\\.\pipe`, `\\host@SSL\x`, `//host/x`). Local files only: opening one of these can leak
/// credentials or run remote content. Applies to `app`, `file` and `folder` targets.
pub fn is_network_path(target: &str) -> bool {
    let mut chars = target.trim().chars();
    matches!(
        (chars.next(), chars.next()),
        (Some('\\' | '/'), Some('\\' | '/'))
    )
}

/// `X:\…` or `X:/…`: the only absolute shape a Windows target may have.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn is_drive_path(path: &str) -> bool {
    matches!(path.as_bytes(), [d, b':', b'\\' | b'/', ..] if d.is_ascii_alphabetic())
}

/// The drive path inside a verbatim path (`\\?\C:\x` gives `C:\x`). `None` for every other
/// verbatim form (`\\?\UNC\…`, `\\?\Volume{…}`, `\\?\GLOBALROOT\…`).
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn strip_verbatim_drive(path: &str) -> Option<&str> {
    let rest = path.strip_prefix(r"\\?\")?;
    is_drive_path(rest).then_some(rest)
}

/// Lower-case extension the way Windows resolves it: trailing dots and spaces are ignored
/// (`a.bat.` is `a.bat`). Works on any OS so the Windows rules are testable everywhere.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn windows_extension(path: &Path) -> Option<String> {
    let name = path.to_str()?.rsplit(['\\', '/']).next()?;
    let name = name.trim_end_matches(['.', ' ']);
    let (_, ext) = name.rsplit_once('.')?;
    Some(ext.to_ascii_lowercase())
}

/// An NTFS alternate data stream or device syntax (`a.txt:evil.exe`): anything but the
/// drive letter's colon.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn has_stream_marker(path: &str) -> bool {
    let rest = match path.as_bytes() {
        [d, b':', ..] if d.is_ascii_alphabetic() => &path[2..],
        _ => path,
    };
    rest.contains(':')
}

/// The only extensions a `file` shortcut may open (case-insensitive), the same on Windows
/// and Linux: documents, images, audio and video that open in a viewer or player.
///
/// Deliberately NOT here:
/// - `svg`, `html`, `htm`, `xhtml`, `mht`: open in a browser and can run script;
/// - `xml` (and `xsl`, `xaml`, `manifest`): often associated with script hosts or installers;
/// - archives (`zip`, `7z`, `rar`, `iso`, ...): extraction or mounting leads to executables;
/// - legacy Office (`doc`, `xls`, `ppt`) and `rtf`: can carry VBA or exploitable OLE objects;
/// - macro formats (`docm`, `xlsm`, `pptm`, `dotm`, ...) and every executable, script,
///   shortcut, installer or settings type.
///
/// A file whose type is not listed fails with `blocked-type`.
#[rustfmt::skip]
pub const FILE_ALLOWLIST: &[&str] = &[
    // documents and text
    "pdf", "txt", "md", "csv", "log", "json", "docx", "xlsx", "pptx",
    "odt", "ods", "odp", "odg", "epub",
    // images
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "heic",
    // audio
    "mp3", "wav", "flac", "ogg", "m4a", "aac",
    // video
    "mp4", "m4v", "mkv", "webm", "mov", "avi",
];

/// Whether `ext` (without the dot) is on [`FILE_ALLOWLIST`].
pub fn file_extension_allowed(ext: &str) -> bool {
    FILE_ALLOWLIST.iter().any(|a| ext.eq_ignore_ascii_case(a))
}

/// Windows rule for `file`: allowlisted extension and no alternate data stream. Pass the
/// canonical path.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn is_blocked_file(path: &Path) -> bool {
    match (path.to_str(), windows_extension(path)) {
        (Some(s), Some(ext)) => has_stream_marker(s) || !file_extension_allowed(&ext),
        _ => true,
    }
}

/// Linux rule for `file`: allowlisted extension and no execute bit in `mode` (the file's
/// Unix permission bits; 0 where unknown). Pass the canonical path.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn is_blocked_unix_file(path: &Path, mode: u32) -> bool {
    mode & 0o111 != 0
        || !path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(file_extension_allowed)
}

/// `^[A-Za-z0-9._-]+\.desktop$` and not starting with `-` (so it can never read as a flag).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn valid_desktop_id(id: &str) -> bool {
    let Some(stem) = id.strip_suffix(".desktop") else {
        return false;
    };
    !id.starts_with('-')
        && !stem.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_urls_are_http_and_https_only() {
        for ok in [
            "https://example.com",
            "http://example.com/a?b=c#d",
            "  HTTPS://Example.com:8443/x  ",
            "http://192.168.1.2:3000",
            "https://[::1]/",
        ] {
            assert!(parse_web_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "   ",
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "file:///C:/Windows/System32/calc.exe",
            "ms-settings:sound",
            "ms-msdt:/id",
            "data:text/html,x",
            "vbscript:x",
            "ftp://example.com",
            "kotilo://open",
            "mailto:a@b.c",
            "example.com",
            "//example.com",
            "https://",
            "http:///path",
            "https://user@example.com",
            "https://user:pass@example.com/",
            "https://:pass@example.com",
            "https://example.com@evil.test",
            "http://a:b@192.168.1.1/",
            "http:/example.com",
            "https:example.com",
            r"http:\example.com",
            r"https://\example.com",
            r"\\server\share",
            r"C:\Windows\notepad.exe",
        ] {
            assert_eq!(parse_web_url(bad), Err(LaunchError::InvalidUrl), "{bad}");
        }
        let long = format!("https://example.com/{}", "a".repeat(MAX_URL_LEN));
        assert_eq!(parse_web_url(&long), Err(LaunchError::InvalidUrl));
        // A backslash trick still ends up with the real host before it.
        assert_eq!(
            parse_web_url(r"https://example.com\@evil.test/")
                .unwrap()
                .host_str(),
            Some("example.com")
        );
    }

    #[test]
    fn paths_must_be_absolute() {
        assert!(absolute_path("").is_err());
        assert!(absolute_path("notepad.exe").is_err());
        assert!(absolute_path(r"..\x").is_err());
        assert!(absolute_path("./x").is_err());
        assert!(absolute_path("a\0b").is_err());
        #[cfg(windows)]
        {
            assert!(absolute_path(r"C:\Windows\notepad.exe").is_ok());
            assert!(absolute_path("C:notepad.exe").is_err());
            assert!(absolute_path(r"\notepad.exe").is_err());
        }
        #[cfg(unix)]
        assert!(absolute_path("/usr/bin/x").is_ok());
    }

    #[test]
    fn network_and_device_paths() {
        for p in [
            r"\\server\share\a.pdf",
            r"\\?\C:\a.pdf",
            r"\\?\UNC\server\share\a.pdf",
            r"\\.\pipe\x",
            r"\\host@SSL\DavWWWRoot\a.pdf",
            r"\\host@SSL@443\x",
            "//server/share/a.pdf",
            r"\/server\a",
            r"/\server\a",
            r"  \\server\a",
        ] {
            assert!(is_network_path(p), "{p}");
        }
        for p in [
            r"C:\a.pdf",
            "C:/a.pdf",
            "/home/u/a.pdf",
            r"\a.pdf",
            "/a",
            "",
            "a",
        ] {
            assert!(!is_network_path(p), "{p}");
        }
        assert!(is_drive_path(r"C:\x"));
        assert!(is_drive_path("z:/x"));
        for p in [r"C:x", r"\\?\C:\x", r"\x", "/x", "", "C:", r"1:\x"] {
            assert!(!is_drive_path(p), "{p}");
        }
        assert_eq!(strip_verbatim_drive(r"\\?\C:\Users\a"), Some(r"C:\Users\a"));
        assert_eq!(strip_verbatim_drive(r"\\?\UNC\srv\share\a"), None);
        assert_eq!(strip_verbatim_drive(r"\\?\Volume{1234}\a"), None);
        assert_eq!(strip_verbatim_drive(r"\\?\GLOBALROOT\Device\x"), None);
        assert_eq!(strip_verbatim_drive(r"C:\a"), None);
    }

    #[test]
    fn file_allowlist_is_documents_and_media_only() {
        for ext in FILE_ALLOWLIST {
            assert!(!ext.is_empty() && !ext.starts_with('.'));
            assert_eq!(*ext, ext.to_ascii_lowercase());
        }
        for banned in [
            "svg",
            "html",
            "htm",
            "xhtml",
            "mht",
            "xml",
            "zip",
            "7z",
            "rar",
            "iso",
            "docm",
            "xlsm",
            "pptm",
            "dotm",
            "exe",
            "bat",
            "cmd",
            "ps1",
            "lnk",
            "url",
            "js",
            "jar",
            "msi",
            "scr",
            "hta",
            "reg",
            "sh",
            "desktop",
            "appimage",
            "py",
            "dll",
            "com",
            "vbs",
            "cpl",
            "chm",
            "jnlp",
            "appx",
            "msix",
            "inf",
            "settingcontent-ms",
        ] {
            assert!(!file_extension_allowed(banned), "{banned}");
        }
        assert!(file_extension_allowed("PDF"));
        assert_eq!(FILE_ALLOWLIST.len(), 35);
    }

    #[test]
    fn windows_file_rules() {
        let blocked = |p: &str| is_blocked_file(Path::new(p));
        for p in [
            r"C:\x\a.pdf",
            r"C:\x\A.PDF",
            r"C:\x\notes.TXT",
            r"C:\x\report.docx",
            r"C:\x\photo.JPG",
            r"C:\x\v1.2\a.mp4",
        ] {
            assert!(!blocked(p), "{p}");
        }
        for p in [
            r"C:\x\a.exe",
            r"C:\x\a.bat",
            r"C:\x\a.lnk",
            r"C:\x\a.svg",
            r"C:\x\a.html",
            r"C:\x\a.zip",
            r"C:\x\a.docm",
            r"C:\x\README",
            r"C:\x\a.pdf.exe",
            r"C:\x\a.exe.txt.bat",
            // Windows ignores trailing dots / spaces.
            r"C:\x\a.bat.",
            r"C:\x\a.bat ",
            r"C:\x\a.lnk. .",
            // Alternate data streams and device syntax.
            r"C:\x\a.pdf:evil.exe",
            r"C:\x\a.txt:Zone.Identifier",
            r"\\?\C:\x\a.txt",
            r"C:\x\a.txt::$DATA",
        ] {
            assert!(blocked(p), "{p}");
        }
        assert_eq!(windows_extension(Path::new(r"C:\v1.2\README")), None);
    }

    #[test]
    fn unix_file_rules() {
        let blocked = |p: &str, mode: u32| is_blocked_unix_file(Path::new(p), mode);
        for p in [
            "/h/a.pdf",
            "/h/A.PDF",
            "/h/notes.txt",
            "/h/pic.JPeG",
            "/h/x.mkv",
        ] {
            assert!(!blocked(p, 0o644), "{p}");
        }
        for p in [
            "/h/a.desktop",
            "/h/a.sh",
            "/h/a.AppImage",
            "/h/a.bin",
            "/h/a.bat",
            "/h/a.jar",
            "/h/a.svg",
            "/h/a.zip",
            "/h/README",
            "/h/a.pdf.sh",
        ] {
            assert!(blocked(p, 0o644), "{p}");
        }
        assert!(blocked("/h/a.pdf", 0o755), "execute bit");
        assert!(blocked("/h/a.pdf", 0o100), "owner execute bit");
        assert!(blocked("/h/a.pdf", 0o641), "other execute bit");
    }

    #[test]
    fn desktop_ids() {
        for ok in [
            "firefox.desktop",
            "org.gnome.Nautilus.desktop",
            "my_app-2.desktop",
            "..desktop",
        ] {
            assert!(valid_desktop_id(ok), "{ok}");
        }
        for bad in [
            "",
            ".desktop",
            "firefox",
            "firefox.desktop ",
            "-x.desktop",
            "--version.desktop",
            "a/b.desktop",
            "../a.desktop",
            "a b.desktop",
            "a;b.desktop",
            "a\nb.desktop",
            "é.desktop",
            "a.desktop.sh",
            "/usr/share/applications/a.desktop",
        ] {
            assert!(!valid_desktop_id(bad), "{bad}");
        }
    }

    #[test]
    fn scheme_parsing() {
        assert_eq!(scheme_of("kotilo://open"), Some("kotilo"));
        assert_eq!(scheme_of("ms-settings:sound"), Some("ms-settings"));
        assert_eq!(scheme_of("no scheme"), None);
        assert_eq!(scheme_of("1abc://x"), None);
        assert_eq!(scheme_of("://x"), None);
        assert_eq!(scheme_of("-x://y"), None, "never looks like a CLI flag");
    }

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn artwork_is_capped_and_typed() {
        let mut png = vec![0x89, b'P', b'N', b'G'];
        png.resize(1000, 0);
        let url = artwork_data_url(&png).unwrap();
        assert!(url.starts_with("data:image/png;base64,iVBOR"));
        let mut jpeg = vec![0xFF, 0xD8, 0xFF];
        jpeg.resize(ARTWORK_MAX_BYTES, 1);
        let url = artwork_data_url(&jpeg).unwrap();
        assert!(url.starts_with("data:image/jpeg;base64,"));
        assert!(url.len() <= 205 * 1024, "data URL stays ≈ 200 KB");
        jpeg.push(0);
        assert_eq!(artwork_data_url(&jpeg), None, "over the cap");
        assert_eq!(artwork_data_url(b"GIF89a"), None, "unknown type");
    }

    #[test]
    fn artwork_key_is_stable_and_distinct() {
        assert_eq!(artwork_key(""), "cbf29ce484222325");
        assert_eq!(
            artwork_key("a"),
            "af63dc4c8601ec8c",
            "FNV-1a 64 test vector"
        );
        assert_eq!(artwork_key("data:x"), artwork_key("data:x"));
        assert_ne!(artwork_key("data:x"), artwork_key("data:y"));
    }
}
