//! What the error page offers to copy: enough to understand a start that failed, in plain
//! text, for a person to read before sending it to anyone.

use std::path::Path;

use crate::{log_tail, Error};

const TAIL: u64 = 6 * 1024;

/// The sentence the error page shows for an error, as a key of the texts in `ui/ui.js`.
pub fn cause(error: &Error) -> &'static str {
    match error {
        Error::Missing { .. } => "missing",
        Error::AlreadyRunning => "running",
        Error::Io { source, .. } => match source.kind() {
            std::io::ErrorKind::PermissionDenied => "denied",
            std::io::ErrorKind::StorageFull => "full",
            _ => "files",
        },
        Error::Host(_) => "host",
        Error::Server(_) => "server",
    }
}

/// Version, system, the error and the end of both logs. The user's own folder is written `~`,
/// so that the text does not carry their name.
pub fn details(version: &str, error: &str, state_dir: Option<&Path>, home: Option<&Path>) -> String {
    let mut out = format!("ghostdev {version}\n{} {}\n\n{}\n", std::env::consts::OS, std::env::consts::ARCH, error.trim_end());
    if let Some(dir) = state_dir {
        out.push_str(&format!("\nstate: {}\n", dir.display()));
        for name in ["host.log", "server.log"] {
            let tail = log_tail(&dir.join("logs").join(name), TAIL);
            out.push_str(&format!("\n--- {name}\n{}\n", if tail.trim().is_empty() { "(empty)" } else { tail.trim_end() }));
        }
    }
    match home.and_then(Path::to_str).filter(|home| home.len() > 3) {
        // Logs written as JSON have every backslash twice.
        Some(home) => out.replace(&home.replace('\\', "\\\\"), "~").replace(home, "~"),
        None => out,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;

    #[test]
    fn each_error_has_a_cause() {
        let io = |kind: io::ErrorKind| Error::Io { context: "x".into(), source: kind.into() };
        assert_eq!(cause(&Error::Missing { what: "node", path: "/x".into() }), "missing");
        assert_eq!(cause(&io(io::ErrorKind::PermissionDenied)), "denied");
        assert_eq!(cause(&io(io::ErrorKind::StorageFull)), "full");
        assert_eq!(cause(&io(io::ErrorKind::NotFound)), "files");
        assert_eq!(cause(&Error::Host("x".into())), "host");
        assert_eq!(cause(&Error::Server("x".into())), "server");
    }

    #[test]
    fn details_have_the_logs_and_not_the_users_folder() {
        let home = std::env::temp_dir().join(format!("gd-sup-report-{}", std::process::id()));
        let state = home.join(".ghostdev");
        std::fs::create_dir_all(state.join("logs")).unwrap();
        std::fs::write(state.join("logs/server.log"), format!("cannot read {}\n", home.join("x").display())).unwrap();
        let text = details("1.2.3", "server: it stopped\n", Some(&state), Some(&home));
        std::fs::remove_dir_all(&home).unwrap();
        assert!(text.starts_with("ghostdev 1.2.3\n"), "{text}");
        assert!(text.contains("server: it stopped\n"));
        assert!(text.contains("--- host.log\n(empty)"));
        assert!(text.contains("cannot read ~"), "{text}");
        assert!(!text.contains(home.to_str().unwrap()), "{text}");
    }

    #[test]
    fn a_windows_folder_is_hidden_in_json_too() {
        let text = details("1", r#"at C:\Users\ana\x and "C:\\Users\\ana\\y""#, None, Some(Path::new(r"C:\Users\ana")));
        assert!(text.contains(r#"at ~\x and "~\\y""#), "{text}");
    }
}
