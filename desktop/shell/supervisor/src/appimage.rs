//! What an AppImage does to its environment must not reach what the user starts from it.
//!
//! The AppImage's launcher points `LD_LIBRARY_PATH`, `PATH`, `GTK_PATH` and a dozen more at the
//! libraries bundled for the window, under the folder it is mounted on (`APPDIR`). A shell, an
//! agent, git or the user's browser started with those would load the wrong libraries, so
//! every program this crate starts gets the environment from before the launcher.

use std::ffi::{OsStr, OsString};
use std::process::Command;

/// Set by the runtime or its launcher to values that name no folder. The user's own value, if
/// there was one, is gone by the time this process starts.
const ADDED: [&str; 7] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "GTK_THEME", "GDK_BACKEND", "PYTHONDONTWRITEBYTECODE"];

/// What to change in `env`, the environment of a process inside an AppImage mounted on its
/// `APPDIR`: `Some` is a new value, `None` removes the variable. Nothing without `APPDIR`.
fn changes(env: &[(OsString, OsString)]) -> Vec<(OsString, Option<OsString>)> {
    let Some(appdir) = env.iter().find(|(name, _)| name == "APPDIR").and_then(|(_, v)| v.to_str()).filter(|v| v.starts_with('/')) else {
        return Vec::new();
    };
    let appdir = appdir.trim_end_matches('/');
    if appdir.is_empty() {
        return Vec::new();
    }
    // The launcher writes some of them with a doubled slash after the folder.
    let ours = |entry: &str| entry.strip_prefix(appdir).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
    let mut out = Vec::new();
    for (name, value) in env {
        if ADDED.iter().any(|added| name == OsStr::new(added)) {
            out.push((name.clone(), None));
            continue;
        }
        let Some(value) = value.to_str().filter(|value| value.split(':').any(ours)) else { continue };
        // An empty entry is what is left of a variable that was not set before.
        let kept: Vec<&str> = value.split(':').filter(|entry| !entry.is_empty() && !ours(entry)).collect();
        out.push((name.clone(), (!kept.is_empty()).then(|| kept.join(":").into())));
    }
    out
}

/// Give `command` the user's environment instead of the AppImage's. Does nothing elsewhere.
pub(crate) fn restore_env(command: &mut Command) {
    if !cfg!(target_os = "linux") {
        return;
    }
    let env: Vec<_> = std::env::vars_os().collect();
    for (name, value) in changes(&env) {
        match value {
            Some(value) => command.env(name, value),
            None => command.env_remove(name),
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect()
    }

    #[test]
    fn the_folders_of_the_appimage_go_and_the_users_stay() {
        let got = changes(&env(&[
            ("APPDIR", "/tmp/.mount_ghostXY"),
            ("APPIMAGE", "/home/u/ghostdev.AppImage"),
            ("GTK_THEME", "Adwaita"),
            ("PATH", "/tmp/.mount_ghostXY/usr/bin/:/tmp/.mount_ghostXY//usr/sbin:/usr/local/bin:/usr/bin"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_ghostXY/usr/lib/:/tmp/.mount_ghostXY/lib64/:"),
            ("GTK_EXE_PREFIX", "/tmp/.mount_ghostXY"),
            ("XDG_DATA_DIRS", "/tmp/.mount_ghostXY/usr/share:/usr/share"),
            ("NEIGHBOUR", "/tmp/.mount_ghostXYZ/bin"),
            ("HOME", "/home/u"),
        ]));
        let value = |name: &str| got.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_ref().map(|v| v.to_str().unwrap()));
        assert_eq!(value("PATH"), Some(Some("/usr/local/bin:/usr/bin")));
        assert_eq!(value("XDG_DATA_DIRS"), Some(Some("/usr/share")));
        for gone in ["APPDIR", "APPIMAGE", "GTK_THEME", "LD_LIBRARY_PATH", "GTK_EXE_PREFIX"] {
            assert_eq!(value(gone), Some(None), "{gone}");
        }
        assert_eq!((value("HOME"), value("NEIGHBOUR")), (None, None));
    }

    #[test]
    fn without_an_appimage_nothing_changes() {
        assert!(changes(&env(&[("PATH", "/usr/bin"), ("GTK_THEME", "Adwaita")])).is_empty());
        assert!(changes(&env(&[("APPDIR", "/"), ("PATH", "/usr/bin")])).is_empty());
        assert!(changes(&env(&[("APPDIR", ""), ("PATH", "/usr/bin")])).is_empty());
    }
}
