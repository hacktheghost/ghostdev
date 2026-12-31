//! The state directory, the access token and `host.json`.
//!
//! Access to the control channel has two layers. Unix: the socket is owner-only (0600, in a
//! directory the host creates 0700), and the first message must carry a random token that
//! only `host.json` (0600) holds. Windows: the pipe can be opened by the host's user alone
//! (`ipc::Listener`), and the token is in a `host.json` that has no mode of its own: it has
//! the access list of the directory it is created in. The state directory is under the
//! user's profile (`%USERPROFILE%\.ghostdev` unless the caller chose another), which
//! Windows opens to that user, SYSTEM and the administrators only; a state directory put
//! somewhere others can read gives the token away, and then the pipe's own protection is
//! what is left.

use std::fs;
use std::io::{self, Write};
use std::path::Path;

use serde::Serialize;

/// `bytes` random bytes as lowercase hexadecimal.
pub fn random_hex(bytes: usize) -> io::Result<String> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

/// Compares two secrets in time that depends only on their lengths.
pub fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Creates the state directory for the owner only. One that already exists is used as it is;
/// when others can enter it a warning is printed, since the socket and `host.json` are still
/// protected by their own mode. On Windows the directory gets the access list of its parent,
/// and nothing is checked: see the top of this file.
pub fn prepare_state_dir(dir: &Path) -> io::Result<()> {
    if dir.is_dir() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if fs::metadata(dir)?.permissions().mode() & 0o077 != 0 {
                eprintln!("ghostdev-host: warning: {} is accessible to other users", dir.display());
            }
        }
        return Ok(());
    }
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// What a client needs to find and enter the host: `<state dir>/host.json`.
#[derive(Debug, Serialize)]
pub struct HostFile {
    pub pid: u32,
    /// Path of the socket, or name of the pipe.
    pub endpoint: String,
    pub token: String,
    pub protocol: u32,
    pub version: String,
}

pub const HOST_FILE: &str = "host.json";

/// Writes `host.json` for the owner only, through a temporary file and a rename, so that a
/// reader never sees half of it.
pub fn write_host_file(dir: &Path, file: &HostFile) -> io::Result<()> {
    let tmp = dir.join(format!("{HOST_FILE}.{}.tmp", file.pid));
    let _ = fs::remove_file(&tmp);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.open(&tmp)?;
    out.write_all(serde_json::to_string(file)?.as_bytes())?;
    out.write_all(b"\n")?;
    drop(out);
    replace(&tmp, &dir.join(HOST_FILE))
}

/// Renames `from` over `to`. On Windows the rename is refused while another process has
/// `to` open without sharing it for deletion, which a reader does for a moment: tried again
/// a few times before giving up.
pub fn replace(from: &Path, to: &Path) -> io::Result<()> {
    let tries = if cfg!(windows) { 10 } else { 1 };
    let mut result = fs::rename(from, to);
    for _ in 1..tries {
        if result.is_ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
        result = fs::rename(from, to);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_random_hex() {
        let (a, b) = (random_hex(32).unwrap(), random_hex(32).unwrap());
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn comparison() {
        assert!(same("abc", "abc"));
        assert!(!same("abc", "abd"));
        assert!(!same("abc", "ab"));
        assert!(!same("", "a"));
        assert!(same("", ""));
    }

    #[test]
    fn host_file_is_written_whole_and_replaced() {
        let dir = std::env::temp_dir().join(format!("gd-auth-file-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        prepare_state_dir(&dir).unwrap();
        let endpoint = r"\\.\pipe\ghostdev-host-0123456789abcdef";
        for token in ["first", "second"] {
            let file = HostFile { pid: 7, endpoint: endpoint.into(), token: token.into(), protocol: 1, version: "0.1.0".into() };
            write_host_file(&dir, &file).unwrap();
            let value: serde_json::Value = serde_json::from_str(&fs::read_to_string(dir.join(HOST_FILE)).unwrap()).unwrap();
            assert_eq!((value["endpoint"].as_str(), value["token"].as_str()), (Some(endpoint), Some(token)));
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn directory_and_file_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("gd-auth-{}", std::process::id())).join("state");
        let _ = fs::remove_dir_all(&dir);
        prepare_state_dir(&dir).unwrap();
        prepare_state_dir(&dir).unwrap();
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        let file = HostFile { pid: 7, endpoint: "/x/host.sock".into(), token: "t".into(), protocol: 1, version: "0.1.0".into() };
        write_host_file(&dir, &file).unwrap();
        write_host_file(&dir, &file).unwrap();
        let path = dir.join(HOST_FILE);
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let value: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(value, serde_json::json!({"pid": 7, "endpoint": "/x/host.sock", "token": "t", "protocol": 1, "version": "0.1.0"}));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir.parent().unwrap()).unwrap();
    }
}
