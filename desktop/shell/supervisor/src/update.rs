//! A newer version of the application, once the server has fetched it
//! (`server/modules/desktop.js`): what is in `<state>/updates/ready.json`, whether it may be
//! installed, and what became of it. This is the check that counts. The server fetched and
//! checked the package too, but it is a program that serves pages; here the signature is
//! compared with the keys compiled into this very copy, right before its bytes are handed to the
//! installer, and they are not read from disk again after that.
//!
//! No key, no installation: a build made from a `publisher.json` without `updates.keys`
//! refuses everything.

use std::fs;
use std::io::Read;
use std::path::Path;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use serde::Deserialize;
use serde_json::{json, Value};

const PUBLISHER: &str = include_str!("../../../../server/data/publisher.json");
const MAX_READY: u64 = 64 * 1024;
/// The same as in `server/modules/desktop/download.js`.
const MAX_PACKAGE: u64 = 600 * 1024 * 1024;

/// Why a version is not installed: a code the interface has texts for (`upd_*` in
/// `web/js/i18n/update.js`), and what the system said.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub code: &'static str,
    pub detail: String,
}

fn failure(code: &'static str, detail: impl Into<String>) -> Failure {
    Failure { code, detail: detail.into() }
}

/// The public keys this copy accepts updates from, as `cargo tauri signer generate` writes them.
pub fn keys() -> Vec<String> {
    let facts: Value = serde_json::from_str(PUBLISHER).unwrap_or(Value::Null);
    let keys = facts["updates"]["keys"].as_array().cloned().unwrap_or_default();
    keys.iter().filter_map(|key| key.as_str().map(str::to_owned)).collect()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadyFile {
    version: String,
    file: String,
    #[serde(default)]
    on_quit: bool,
    manifest: Value,
}

/// A package that was fetched. Nothing of it is trusted yet.
#[derive(Debug)]
pub struct Ready {
    pub version: String,
    /// The user chose to have it installed when ghostdev is closed.
    pub on_quit: bool,
    file: std::path::PathBuf,
    manifest: Value,
}

/// A package whose signature is right: what the updater plugin needs to install it.
pub struct Verified {
    pub version: String,
    /// The static manifest of Tauri's updater, with the one platform.
    pub manifest: Value,
    /// The key that signed it.
    pub key: String,
    pub bytes: Vec<u8>,
}

/// The version that waits to be installed over `current`; `None` when there is none.
pub fn ready(state_dir: &Path, current: &str) -> Option<Ready> {
    let folder = state_dir.join("updates");
    let path = folder.join("ready.json");
    if fs::metadata(&path).ok()?.len() > MAX_READY {
        return None;
    }
    let ready: ReadyFile = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
    let newer = Version::parse(&ready.version).ok()? > Version::parse(current).ok()?;
    // A name in that folder and nothing that leads out of it, a link included.
    let plain = ready.file.starts_with("ghostdev-")
        && !ready.file.contains("..")
        && ready.file.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'));
    let file = folder.join(&ready.file);
    let there = plain && fs::symlink_metadata(&file).is_ok_and(|meta| meta.is_file());
    let named = ready.manifest["version"].as_str() == Some(ready.version.as_str());
    (newer && there && named).then_some(Ready { version: ready.version, on_quit: ready.on_quit, file, manifest: ready.manifest })
}

impl Ready {
    /// Read the package and check that one of `keys` signed it as this version.
    pub fn verify(self, keys: &[String]) -> Result<Verified, Failure> {
        if keys.is_empty() {
            return Err(failure("desktopUpdate.noKey", "this copy has no public key to check updates with"));
        }
        let wrong = |why: &str| failure("desktopUpdate.signature", why);
        let platforms = self.manifest["platforms"].as_object().filter(|p| p.len() == 1).ok_or_else(|| wrong("no single platform"))?;
        let signature = platforms.values().next().and_then(|p| p["signature"].as_str()).ok_or_else(|| wrong("no signature"))?;
        let signature = decoded(signature).and_then(|text| Signature::decode(&text).ok()).ok_or_else(|| wrong("not a signature"))?;

        let unread = |e: std::io::Error| failure("desktopUpdate.write", e.to_string());
        let mut bytes = Vec::new();
        fs::File::open(&self.file).map_err(unread)?.take(MAX_PACKAGE + 1).read_to_end(&mut bytes).map_err(unread)?;
        if bytes.len() as u64 > MAX_PACKAGE {
            return Err(failure("desktopUpdate.size", "the package is larger than any may be"));
        }
        let signed_by = |key: &&String| {
            let key = decoded(key).and_then(|text| PublicKey::decode(&text).ok());
            key.is_some_and(|key| key.verify(&bytes, &signature, false).is_ok())
        };
        let key = keys.iter().find(signed_by).cloned().ok_or_else(|| wrong("no key of this copy signed it"))?;
        // Only now: the comment is covered by the signature that was just checked. Without it an
        // old, signed package could be handed out under a new number.
        let version = signature.trusted_comment().split('\t').find_map(|field| field.strip_prefix("version:"));
        if version != Some(self.version.as_str()) {
            return Err(wrong("it was signed as another version"));
        }
        Ok(Verified { version: self.version, manifest: self.manifest, key, bytes })
    }
}

fn decoded(text: &str) -> Option<String> {
    String::from_utf8(STANDARD.decode(text.trim()).ok()?).ok()
}

/// Leave word for the server that runs next (`settle()` in `server/modules/desktop.js`):
/// `version` is being installed by the application whose server is `server`, or it failed.
/// `asked`: the user is waiting for the window to come back.
pub fn note_attempt(state_dir: &Path, version: &str, server: Option<u32>, asked: bool, failed: Option<&Failure>) {
    let mut note = json!({ "version": version, "server": server, "asked": asked });
    if let Some(failed) = failed {
        note["error"] = failed.code.into();
        note["detail"] = failed.detail.clone().into();
    }
    let folder = state_dir.join("updates");
    let _ = fs::create_dir_all(&folder).and_then(|()| fs::write(folder.join("attempt.json"), note.to_string()));
}

/// Whether this start is the end of an update to `current` that the user is waiting for: then
/// the window is shown, also when the application had been started in the background.
pub fn just_installed(state_dir: &Path, current: &str) -> bool {
    let note = fs::read(state_dir.join("updates").join("attempt.json")).ok();
    let note: Value = note.and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or(Value::Null);
    note["version"] == current && note["asked"] == true
}

/// The installer moves the programs of sessions that go on out of its way, since Windows does
/// not let it replace them while they run (`installer/hooks.nsh`): `node.replaced-123.exe`.
/// Those that ended meanwhile are deleted; the others stay until a later start.
pub fn remove_replaced(program_dir: &Path) {
    for entry in fs::read_dir(program_dir).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if replaced(&name) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn replaced(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("ghostdev-host").or_else(|| name.strip_prefix("node")) else { return false };
    let number = rest.strip_prefix(".replaced-").and_then(|rest| rest.strip_suffix(".exe"));
    number.is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    /// Made by `server/test/helpers/update-site.js`: what the server accepts, this accepts.
    fn fixture(name: &str) -> String {
        let all: Value = serde_json::from_str(include_str!("../tests/fixtures/update.json")).unwrap();
        all[name].as_str().unwrap().to_owned()
    }

    /// A folder of its own for every call: the tests run side by side, and two of them use the
    /// same signatures.
    fn state(signature: &str, change: impl Fn(&mut Value)) -> PathBuf {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!("gd-sup-update-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("updates")).unwrap();
        fs::write(dir.join("updates/ghostdev-0.2.0.AppImage"), fixture("content")).unwrap();
        let platform = json!({ "url": "https://example.com/x", "signature": fixture(signature) });
        let mut ready = json!({ "version": "0.2.0", "file": "ghostdev-0.2.0.AppImage", "onQuit": true,
            "manifest": { "version": "0.2.0", "platforms": { "linux-x86_64-appimage": platform } } });
        change(&mut ready);
        fs::write(dir.join("updates/ready.json"), ready.to_string()).unwrap();
        dir
    }

    fn verified(signature: &str, keys: &[String]) -> Result<Verified, &'static str> {
        let dir = state(signature, |_| {});
        let result = ready(&dir, "0.1.0").unwrap().verify(keys).map_err(|failure| failure.code);
        fs::remove_dir_all(dir).unwrap();
        result
    }

    #[test]
    fn a_package_signed_by_either_key_as_its_version_is_accepted() {
        let keys = [fixture("key"), fixture("spare")];
        let good = verified("signed", &keys).unwrap();
        assert_eq!((good.version.as_str(), &good.key), ("0.2.0", &keys[0]));
        assert_eq!(good.bytes, fixture("content").as_bytes());
        assert_eq!(verified("signedBySpare", &keys).unwrap().key, keys[1]);
    }

    #[test]
    fn everything_else_is_refused() {
        let keys = [fixture("key")];
        for signature in ["signedBySpare", "stranger", "signedAsOlder", "withoutVersion", "key"] {
            assert_eq!(verified(signature, &keys).err(), Some("desktopUpdate.signature"), "{signature}");
        }
        assert_eq!(verified("signed", &[]).err(), Some("desktopUpdate.noKey"));
        let dir = state("signed", |_| {});
        fs::write(dir.join("updates/ghostdev-0.2.0.AppImage"), "something else").unwrap();
        assert_eq!(ready(&dir, "0.1.0").unwrap().verify(&keys).err().unwrap().code, "desktopUpdate.signature");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_a_newer_version_in_its_folder_is_ready() {
        let dir = state("signed", |_| {});
        assert!(ready(&dir, "0.2.0-preview.3").is_some_and(|r| r.on_quit));
        assert!(ready(&dir, "0.2.0").is_none() && ready(&dir, "0.3.0-preview.1").is_none(), "never back");
        fs::remove_dir_all(dir).unwrap();
        for file in ["../ghostdev-0.2.0.AppImage", "ghostdev-/../../x", "/bin/sh", "ghostdev-none"] {
            let dir = state("signed", |ready| ready["file"] = file.into());
            assert!(ready(&dir, "0.1.0").is_none(), "{file}");
            fs::remove_dir_all(dir).unwrap();
        }
        let dir = state("signed", |ready| ready["manifest"]["version"] = "0.9.0".into());
        assert!(ready(&dir, "0.1.0").is_none());
        fs::remove_dir_all(dir).unwrap();
        assert!(ready(Path::new("/nowhere"), "0.1.0").is_none());
    }

    #[test]
    fn an_attempt_is_told_to_the_next_start() {
        let dir = state("signed", |_| {});
        assert!(!just_installed(&dir, "0.2.0"));
        note_attempt(&dir, "0.2.0", Some(7), true, None);
        assert!(just_installed(&dir, "0.2.0") && !just_installed(&dir, "0.1.0"));
        note_attempt(&dir, "0.2.0", Some(7), true, Some(&failure("desktopUpdate.notInstalled", "x")));
        let note: Value = serde_json::from_slice(&fs::read(dir.join("updates/attempt.json")).unwrap()).unwrap();
        assert_eq!(note, json!({ "version": "0.2.0", "server": 7, "asked": true, "error": "desktopUpdate.notInstalled", "detail": "x" }));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_keys_of_this_build_are_readable() {
        for key in keys() {
            assert!(decoded(&key).is_some_and(|text| PublicKey::decode(&text).is_ok()), "{key}");
        }
    }

    #[test]
    fn only_what_the_installer_moved_away_is_deleted() {
        for name in ["node.replaced-12.exe", "ghostdev-host.replaced-998877.exe"] {
            assert!(replaced(name), "{name}");
        }
        for name in [
            "node.exe",
            "ghostdev-host.exe",
            "node.replaced-.exe",
            "node.replaced-1.exe.txt",
            "other.replaced-1.exe",
            "node.replaced-a.exe",
        ] {
            assert!(!replaced(name), "{name}");
        }
    }
}
