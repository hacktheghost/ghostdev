use std::ffi::OsString;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use crate::{Error, Result};

/// `GHOSTDEV_STATE_DIR`, else the state directory the server would pick itself, `.ghostdev` in
/// the user's home (`docs/configuration.md`). The host's `host.json` and socket, the logs and
/// the instance lock live there too.
///
/// On Linux it is a directory of the application's own, `$XDG_DATA_HOME/ghostdev-desktop`:
/// there `~/.ghostdev` belongs to a server install (tmux, nginx), which may run on the same
/// machine, and two servers must not write one state directory.
pub fn default_state_dir(var: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    if let Some(dir) = var("GHOSTDEV_STATE_DIR").filter(|dir| !dir.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    if cfg!(target_os = "linux") {
        // The specification: a relative path here is to be ignored.
        let data = var("XDG_DATA_HOME").map(PathBuf::from).filter(|dir| dir.is_absolute());
        let home = var("HOME").filter(|home| !home.is_empty()).map(|home| PathBuf::from(home).join(".local/share"));
        return data.or(home).map(|dir| dir.join("ghostdev-desktop"));
    }
    let home = if cfg!(windows) { var("USERPROFILE") } else { var("HOME") };
    home.filter(|home| !home.is_empty()).map(|home| PathBuf::from(home).join(".ghostdev"))
}

/// Create the state directory and `logs/` in it. On Unix a directory this call creates
/// is 0700, as `mkdir -m 0700` in the dev script; an existing one is left as it is.
/// On Windows the profile directory's ACL is what protects it.
pub fn ensure_state_dir(dir: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    for path in [dir.to_path_buf(), dir.join("logs")] {
        builder.create(&path).map_err(|e| Error::io(format!("cannot create {}", path.display()), e))?;
    }
    Ok(())
}

/// The one-time key for `GET /api/local/enter?k=`: 32 random bytes as base64url
/// without padding (43 characters), as `docs/configuration.md` asks.
pub fn enter_key() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(base64url(&bytes))
}

fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().fold(0u32, |n, b| (n << 8) | u32::from(*b)) << (8 * (3 - chunk.len()));
        for i in 0..=chunk.len() {
            out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// The single-instance guard of the supervisor: an exclusive lock on `app.lock` in the
/// state directory, held for as long as the value lives. The operating system drops it
/// when the process dies, so there is no stale lock to clean. The Tauri single-instance
/// plugin is the other half: it hands the second start's arguments to the first.
#[derive(Debug)]
pub struct InstanceLock {
    _file: File,
}

impl InstanceLock {
    pub fn acquire(state_dir: &Path) -> Result<Self> {
        let path = state_dir.join("app.lock");
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)
            .map_err(|e| Error::io(format!("cannot open {}", path.display()), e))?;
        match file.try_lock() {
            Ok(()) => Ok(InstanceLock { _file: file }),
            Err(TryLockError::WouldBlock) => Err(Error::AlreadyRunning),
            Err(TryLockError::Error(e)) => Err(Error::io(format!("cannot lock {}", path.display()), e)),
        }
    }
}

/// The last `max_bytes` of a log file, for the error page. Empty when there is none.
pub fn log_tail(path: &Path, max_bytes: u64) -> String {
    let read = || -> io::Result<String> {
        let mut file = File::open(path)?;
        let len = file.metadata()?.len();
        file.seek(SeekFrom::Start(len.saturating_sub(max_bytes)))?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    };
    read().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gd-sup-state-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn base64url_matches_known_vectors() {
        // RFC 4648 section 10, without padding, plus the two url-safe characters.
        for (input, expected) in
            [("", ""), ("f", "Zg"), ("fo", "Zm8"), ("foo", "Zm9v"), ("foob", "Zm9vYg"), ("fooba", "Zm9vYmE"), ("foobar", "Zm9vYmFy")]
        {
            assert_eq!(base64url(input.as_bytes()), expected);
        }
        assert_eq!(base64url(&[0xfb, 0xff, 0xfe]), "-__-");
    }

    #[test]
    fn enter_keys_are_43_url_safe_characters_and_differ() {
        let (a, b) = (enter_key().unwrap(), enter_key().unwrap());
        assert_eq!(a.len(), 43);
        assert!(a.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'));
        assert_ne!(a, b);
    }

    #[test]
    fn state_dir_is_created_private_with_logs() {
        let root = scratch("create");
        let dir = root.join("nested").join("state");
        ensure_state_dir(&dir).unwrap();
        ensure_state_dir(&dir).unwrap();
        assert!(dir.join("logs").is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn default_state_dir_prefers_the_variable() {
        let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |key: &str| pairs.iter().find(|(k, _)| *k == key).map(|(_, v)| OsString::from(v))
        };
        assert_eq!(
            default_state_dir(env(&[("GHOSTDEV_STATE_DIR", "/s"), ("HOME", "/h"), ("USERPROFILE", "/h")])),
            Some(PathBuf::from("/s"))
        );
        assert_eq!(
            default_state_dir(env(&[("GHOSTDEV_STATE_DIR", ""), ("HOME", "/h"), ("USERPROFILE", "/h")])),
            Some(PathBuf::from("/h").join(if cfg!(target_os = "linux") { ".local/share/ghostdev-desktop" } else { ".ghostdev" }))
        );
        #[cfg(target_os = "linux")]
        {
            assert_eq!(default_state_dir(env(&[("XDG_DATA_HOME", "/d"), ("HOME", "/h")])), Some(PathBuf::from("/d/ghostdev-desktop")));
            let relative = default_state_dir(env(&[("XDG_DATA_HOME", "d"), ("HOME", "/h")]));
            assert_eq!(relative, Some(PathBuf::from("/h/.local/share/ghostdev-desktop")));
        }
        assert_eq!(default_state_dir(|key: &str| (key != home).then(|| OsString::from(""))), None);
    }

    #[test]
    fn second_lock_is_refused_until_the_first_is_dropped() {
        let dir = scratch("lock");
        ensure_state_dir(&dir).unwrap();
        let first = InstanceLock::acquire(&dir).unwrap();
        assert!(matches!(InstanceLock::acquire(&dir), Err(Error::AlreadyRunning)));
        drop(first);
        InstanceLock::acquire(&dir).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn log_tail_returns_the_end() {
        let dir = scratch("tail");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("x.log");
        fs::write(&path, "0123456789").unwrap();
        assert_eq!(log_tail(&path, 4), "6789");
        assert_eq!(log_tail(&path, 100), "0123456789");
        assert_eq!(log_tail(&dir.join("none.log"), 4), "");
        fs::remove_dir_all(dir).unwrap();
    }
}
