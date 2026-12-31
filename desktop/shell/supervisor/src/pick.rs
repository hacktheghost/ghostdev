//! Where the system's folder dialog opens: the folder the page had in its field, when it is one.

use std::path::{Path, PathBuf};

/// `start` as a folder to open the dialog in. `None` leaves that to the system: for what is not
/// an absolute path of a folder, and on Windows for a network path, because looking at one signs
/// in to the machine it names.
pub fn start_folder(start: &str) -> Option<PathBuf> {
    let path = Path::new(start.trim());
    let network = cfg!(windows) && start.trim().replace('/', "\\").starts_with("\\\\");
    (path.is_absolute() && !network && path.is_dir()).then(|| path.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_folder_that_is_there() {
        let dir = std::env::temp_dir();
        let text = dir.to_str().unwrap();
        assert_eq!(start_folder(&format!(" {text} ")), Some(dir.clone()));
        let missing = dir.join("gd-no-such-folder");
        let file = std::env::current_exe().unwrap();
        for start in ["", "~", "code/app", "https://example.com/x.git", missing.to_str().unwrap(), file.to_str().unwrap()] {
            assert_eq!(start_folder(start), None, "{start}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn no_network_path_is_looked_at() {
        for start in [r"\\nas\share", "//nas/share", r"\\?\C:\"] {
            assert_eq!(start_folder(start), None, "{start}");
        }
    }
}
