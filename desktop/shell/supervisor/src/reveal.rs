//! "Show in folder": the system's file manager with a file selected. The page never names a
//! path. It gets a ticket from the server, which checks that the file is in an allowed
//! folder, and the shell asks the server which path the ticket stands for
//! (`GET /api/local/reveal`, server/lib/reveal.js).

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use crate::appimage::restore_env;
use crate::net::http_get;

const TIMEOUT: Duration = Duration::from_secs(5);
/// Longer than any path, in JSON.
const MAX_ANSWER: usize = 256 * 1024;

/// The systems a file manager is known for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum System {
    Windows,
    Mac,
    /// Every other one: the folder is opened, as no option selects a file everywhere.
    Desktop,
}

const HERE: System = if cfg!(windows) {
    System::Windows
} else if cfg!(target_os = "macos") {
    System::Mac
} else {
    System::Desktop
};

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

/// The path the server on `port` gave `ticket` out for. A ticket works once.
pub fn path_of(port: u16, ticket: &str) -> io::Result<PathBuf> {
    if ticket.len() != 48 || !ticket.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid("not a ticket"));
    }
    let (status, body) = http_get(port, &format!("/api/local/reveal?ticket={ticket}"), TIMEOUT, MAX_ANSWER)?;
    if status != 200 {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, format!("the server refused the ticket ({status})")));
    }
    let answer: serde_json::Value = serde_json::from_slice(&body)?;
    answer["path"].as_str().map(PathBuf::from).ok_or_else(|| invalid("no path in the answer"))
}

/// The program and its arguments that show `path`, no shell involved. On Windows the one
/// argument is the rest of the command line as it stands: explorer.exe reads that by rules of
/// its own, where `/select,` stays outside of the quotes around the path.
fn command(system: System, path: &str, folder: &str) -> (String, Vec<String>) {
    match system {
        System::Windows => {
            let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
            (format!(r"{root}\explorer.exe"), vec![format!("/select,\"{path}\"")])
        }
        System::Mac => ("/usr/bin/open".into(), vec!["-R".into(), path.into()]),
        System::Desktop => ("xdg-open".into(), vec![folder.into()]),
    }
}

#[cfg(windows)]
fn with_args(program: &mut Command, args: &[String]) {
    use std::os::windows::process::CommandExt;
    for arg in args {
        program.raw_arg(arg);
    }
}

#[cfg(not(windows))]
fn with_args(program: &mut Command, args: &[String]) {
    program.args(args);
}

/// `true` for a path that is one argument whoever reads it: absolute, and without a quote
/// (on Windows, where no file name has one) or a control character.
fn plain(system: System, path: &str) -> bool {
    !path.contains(char::is_control) && !(system == System::Windows && path.contains('"'))
}

/// Open the folder `path` in the system's file manager.
pub fn open_folder(path: &Path) -> io::Result<()> {
    let text = path.to_str().ok_or_else(|| invalid("the path is not text"))?;
    if !path.is_absolute() || !plain(HERE, text) || !path.is_dir() {
        return Err(invalid("not a folder that can be opened"));
    }
    let (program, args) = match HERE {
        // Without `/select,` the quoted path is the folder to open.
        System::Windows => (command(HERE, text, text).0, vec![format!("\"{text}\"")]),
        System::Mac => ("/usr/bin/open".into(), vec![text.into()]),
        System::Desktop => command(HERE, text, text),
    };
    run(program, &args)
}

/// Show `path` in the system's file manager. Returns at once; whether a window came up is
/// not known (explorer.exe exits with 1 when all went well).
pub fn show(path: &Path) -> io::Result<()> {
    let text = path.to_str().ok_or_else(|| invalid("the path is not text"))?;
    if !path.is_absolute() || !plain(HERE, text) {
        return Err(invalid("not a path that can be shown"));
    }
    path.symlink_metadata()?; // still there
    let folder = path.parent().and_then(Path::to_str).unwrap_or(text);
    let (program, args) = command(HERE, text, folder);
    run(program, &args)
}

fn run(program: String, args: &[String]) -> io::Result<()> {
    let mut program = Command::new(program);
    restore_env(&mut program);
    with_args(&mut program, args);
    let mut child = program.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_system_has_its_own_command() {
        let (program, args) = command(System::Windows, r"C:\my files\a, b.txt", r"C:\my files");
        assert!(program.ends_with(r"\explorer.exe"), "{program}");
        assert_eq!(args, ["/select,\"C:\\my files\\a, b.txt\""]);
        assert_eq!(command(System::Mac, "/w/a b.txt", "/w"), ("/usr/bin/open".into(), vec!["-R".into(), "/w/a b.txt".into()]));
        assert_eq!(command(System::Desktop, "/w/a b.txt", "/w"), ("xdg-open".into(), vec!["/w".into()]));
    }

    #[test]
    fn what_could_split_the_command_line_is_refused() {
        assert!(plain(System::Windows, r"\\nas\w\it's $x & %y%.txt"));
        assert!(!plain(System::Windows, "C:\\a\" /e,\"C:\\b"));
        assert!(!plain(System::Desktop, "/w/a\nb"));
        assert!(plain(System::Desktop, "/w/a\"b"));
        assert!(show(Path::new("relative.txt")).is_err());
        assert!(show(Path::new("--help")).is_err());
        assert!(show(&std::env::temp_dir().join("gd-no-such-file")).is_err());
        assert!(open_folder(&std::env::temp_dir().join("gd-no-such-folder")).is_err());
        assert!(open_folder(Path::new(".")).is_err());
    }

    #[test]
    fn only_a_ticket_is_asked_about() {
        // Nothing listens on the port: these never get as far as asking.
        for ticket in ["", "abc", "../../x", &"g".repeat(48), &"a".repeat(49), &format!("{}&x=1", "a".repeat(44))] {
            assert_eq!(path_of(1, ticket).unwrap_err().kind(), io::ErrorKind::InvalidInput, "{ticket}");
        }
    }
}
