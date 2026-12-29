use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use crate::{Error, Result};

/// Where the four things the shell starts or serves are on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    /// The Node runtime: bundled `node.exe`, or `node` from PATH in a checkout.
    pub node: PathBuf,
    /// `server/index.js`.
    pub server_entry: PathBuf,
    /// The interface, `web/`, given to the server as `GHOSTDEV_WEB_ROOT`.
    pub web_root: PathBuf,
    /// The `ghostdev-host` binary.
    pub host_bin: PathBuf,
}

fn exe_name(base: &str) -> String {
    format!("{base}{}", std::env::consts::EXE_SUFFIX)
}

impl Layout {
    /// The installed application. Tauri puts `externalBin` sidecars next to the main
    /// executable with the target triple removed, and `resources` under the resource
    /// directory with the names `tauri.conf.json` maps them to (`server/`, `web/`).
    pub fn bundled(exe_dir: &Path, resource_dir: &Path) -> Self {
        Layout {
            node: exe_dir.join(exe_name("node")),
            server_entry: resource_dir.join("server").join("index.js"),
            web_root: resource_dir.join("web"),
            host_bin: exe_dir.join(exe_name("ghostdev-host")),
        }
    }

    /// A checkout: `server/` and `web/` in the repository root, the host in the cargo
    /// target directory the running executable is in, `node` from PATH.
    pub fn checkout(repo_root: &Path, exe_dir: &Path, path_var: Option<&OsStr>) -> Self {
        Layout {
            node: find_in_path("node", path_var).unwrap_or_else(|| PathBuf::from(exe_name("node"))),
            server_entry: repo_root.join("server").join("index.js"),
            web_root: repo_root.join("web"),
            host_bin: exe_dir.join(exe_name("ghostdev-host")),
        }
    }

    /// The bundled layout when it is complete; otherwise the checkout above `exe_dir`
    /// (`cargo tauri dev`, `cargo run`). The error names the first bundled file missing.
    pub fn resolve(exe_dir: &Path, resource_dir: &Path, path_var: Option<&OsStr>) -> Result<Self> {
        let bundled = Self::bundled(exe_dir, resource_dir);
        let missing = match bundled.check() {
            Ok(()) => return Ok(bundled),
            Err(error) => error,
        };
        for dir in exe_dir.ancestors() {
            if dir.join("server").join("index.js").is_file() && dir.join("web").join("index.html").is_file() {
                let checkout = Self::checkout(dir, exe_dir, path_var);
                checkout.check()?;
                return Ok(checkout);
            }
        }
        Err(missing)
    }

    /// Every path exists and is of the right kind.
    pub fn check(&self) -> Result<()> {
        let files = [("node runtime", &self.node), ("server entry point", &self.server_entry), ("session host binary", &self.host_bin)];
        for (what, path) in files {
            if !path.is_file() {
                return Err(Error::Missing { what, path: path.clone() });
            }
        }
        if !self.web_root.join("index.html").is_file() {
            return Err(Error::Missing { what: "web interface", path: self.web_root.clone() });
        }
        Ok(())
    }
}

/// `name` (with the platform's executable suffix) in the directories of a PATH value.
pub fn find_in_path(name: &str, path_var: Option<&OsStr>) -> Option<PathBuf> {
    let file = exe_name(name);
    std::env::split_paths(path_var?)
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| dir.join(&file))
        .find(|candidate| candidate.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gd-sup-paths-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"").unwrap();
    }

    #[test]
    fn bundled_layout_resolves_when_complete() {
        let root = scratch("bundled");
        let (exe, res) = (root.join("app"), root.join("app").join("resources"));
        for path in
            [exe.join(exe_name("node")), exe.join(exe_name("ghostdev-host")), res.join("server/index.js"), res.join("web/index.html")]
        {
            touch(&path);
        }
        let layout = Layout::resolve(&exe, &res, None).unwrap();
        assert_eq!(layout, Layout::bundled(&exe, &res));
        assert_eq!(layout.web_root, res.join("web"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn falls_back_to_the_checkout_above_the_executable() {
        let root = scratch("checkout");
        let exe = root.join("desktop/target/debug");
        let bin = root.join("bin");
        for path in
            [root.join("server/index.js"), root.join("web/index.html"), exe.join(exe_name("ghostdev-host")), bin.join(exe_name("node"))]
        {
            touch(&path);
        }
        let path_var = std::env::join_paths([root.join("empty"), bin.clone()]).unwrap();
        let layout = Layout::resolve(&exe, &exe, Some(&path_var)).unwrap();
        assert_eq!(layout.node, bin.join(exe_name("node")));
        assert_eq!(layout.server_entry, root.join("server/index.js"));
        assert_eq!(layout.host_bin, exe.join(exe_name("ghostdev-host")));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn says_what_is_missing() {
        let root = scratch("missing");
        let error = Layout::resolve(&root, &root, None).unwrap_err();
        assert!(matches!(error, Error::Missing { what: "node runtime", .. }), "{error}");
        // A checkout without the host binary names the binary, not node.
        let exe = root.join("desktop/target/debug");
        let bin = root.join("bin");
        for path in [root.join("server/index.js"), root.join("web/index.html"), bin.join(exe_name("node"))] {
            touch(&path);
        }
        let error = Layout::resolve(&exe, &exe, Some(bin.as_os_str())).unwrap_err();
        assert!(matches!(error, Error::Missing { what: "session host binary", .. }), "{error}");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn find_in_path_skips_missing_and_empty_entries() {
        assert_eq!(find_in_path("node", None), None);
        assert_eq!(find_in_path("surely-not-a-program-xyz", std::env::var_os("PATH").as_deref()), None);
    }
}
