//! The pseudo-terminal behind a trait, so that the rest of the host never names a platform.
//! One implementation today, [`portable`], on `portable-pty` (openpty on Unix, ConPTY on
//! Windows). A Windows implementation with its own `CreateProcessW` call can replace it
//! later; `stdin` from a file and `verbatim` need one.

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::path::PathBuf;

mod portable;

/// One command to run in a pseudo-terminal.
#[derive(Debug, Clone, Default)]
pub struct Command {
    pub argv: Vec<String>,
    /// Windows: `argv[1]` is a ready command line, passed without quoting (cmd.exe lines).
    /// Ignored on Unix.
    pub verbatim: bool,
    pub cwd: PathBuf,
    /// The complete environment: nothing is inherited from the host.
    pub env: BTreeMap<String, String>,
    /// A file that becomes the command's standard input instead of the terminal.
    pub stdin: Option<PathBuf>,
}

pub trait Pty: Send {
    /// Starts a command on the terminal. May be called again after a child has exited.
    fn spawn(&mut self, cmd: &Command) -> io::Result<Box<dyn Child>>;
    fn reader(&mut self) -> io::Result<Box<dyn Read + Send>>;
    /// Can be taken once.
    fn writer(&mut self) -> io::Result<Box<dyn Write + Send>>;
    fn resize(&mut self, cols: u16, rows: u16) -> io::Result<()>;
}

pub trait Child: Send {
    fn pid(&self) -> u32;
    /// The exit status once the child has ended; a child killed by a signal reports 128 + n
    /// for the usual signals, as a shell would.
    fn try_wait(&mut self) -> io::Result<Option<i32>>;
    // Part of the contract of the plan; sessions end through `ProcessTree::kill_all`.
    #[allow(dead_code)]
    fn kill(&mut self) -> io::Result<()>;
}

pub fn open(cols: u16, rows: u16) -> io::Result<Box<dyn Pty>> {
    portable::open(cols, rows)
}

/// `ESC [ 6 n`: where is the cursor?
const CURSOR_REQUEST: &[u8] = b"\x1b[6n";

/// Finds the cursor position requests in the output of a pseudo-terminal.
///
/// A Windows pseudo-console asks where the cursor is as soon as it is created
/// (`portable-pty` passes `PSEUDOCONSOLE_INHERIT_CURSOR`) and waits for the answer before
/// the first command runs. A session has no terminal attached at that moment, so the host
/// answers from its own screen model, and takes the request out of the output so that no
/// terminal attached later answers it a second time.
#[derive(Default)]
pub struct CursorRequests {
    /// The beginning of a request that the end of a read cut in two.
    held: Vec<u8>,
}

#[derive(Debug, PartialEq)]
pub enum Piece {
    Output(Vec<u8>),
    CursorRequest,
}

impl CursorRequests {
    /// The next bytes read, as output and requests in the order they came.
    pub fn split(&mut self, data: &[u8]) -> Vec<Piece> {
        let mut bytes = std::mem::take(&mut self.held);
        bytes.extend_from_slice(data);
        let mut pieces = Vec::new();
        let mut rest = bytes.as_slice();
        while let Some(at) = rest.windows(CURSOR_REQUEST.len()).position(|w| w == CURSOR_REQUEST) {
            if at > 0 {
                pieces.push(Piece::Output(rest[..at].to_vec()));
            }
            pieces.push(Piece::CursorRequest);
            rest = &rest[at + CURSOR_REQUEST.len()..];
        }
        let cut = (1..CURSOR_REQUEST.len()).rev().find(|n| rest.ends_with(&CURSOR_REQUEST[..*n])).unwrap_or(0);
        let (output, held) = rest.split_at(rest.len() - cut);
        if !output.is_empty() {
            pieces.push(Piece::Output(output.to_vec()));
        }
        self.held = held.to_vec();
        pieces
    }
}

#[cfg(test)]
mod requests {
    use super::*;

    fn out(text: &str) -> Piece {
        Piece::Output(text.as_bytes().to_vec())
    }

    #[test]
    fn cursor_requests_are_taken_out_of_the_output() {
        let mut requests = CursorRequests::default();
        assert_eq!(requests.split(b"plain \x1b[1mbold"), [out("plain \x1b[1mbold")]);
        assert_eq!(requests.split(b"\x1b[6n"), [Piece::CursorRequest]);
        assert_eq!(requests.split(b"a\x1b[6nb\x1b[6n"), [out("a"), Piece::CursorRequest, out("b"), Piece::CursorRequest]);
        assert!(requests.split(b"").is_empty());
    }

    #[test]
    fn a_request_cut_by_a_read_is_still_found() {
        for cut in 1..CURSOR_REQUEST.len() {
            let mut requests = CursorRequests::default();
            let (head, tail) = CURSOR_REQUEST.split_at(cut);
            assert_eq!(requests.split(&[b"x", head].concat()), [out("x")], "cut at {cut}");
            assert_eq!(requests.split(&[tail, b"y"].concat()), [Piece::CursorRequest, out("y")], "cut at {cut}");
        }
        // The beginning of something else is output, one read later.
        let mut requests = CursorRequests::default();
        assert!(requests.split(b"\x1b[").is_empty());
        assert_eq!(requests.split(b"2J"), [out("\x1b[2J")]);
    }
}

/// Helpers of the Windows tests of other modules.
#[cfg(all(test, windows))]
pub(crate) mod tests {
    use super::*;

    /// `cmd.exe /d /c <line>`. The line must not contain a double quote: it is quoted as an
    /// argument for a C program, which is not how cmd.exe reads its command line.
    pub(crate) fn cmd(line: &str) -> Command {
        assert!(!line.contains('"'));
        Command {
            argv: vec!["cmd.exe".into(), "/d".into(), "/c".into(), line.into()],
            cwd: std::env::temp_dir(),
            env: crate::stages::base_env(),
            ..Default::default()
        }
    }
}

#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    pub(crate) fn sh(script: &str) -> Command {
        let env = std::env::vars().filter(|(k, _)| k == "PATH" || k == "HOME").collect();
        Command { argv: vec!["sh".into(), "-c".into(), script.into()], cwd: std::env::temp_dir(), env, ..Default::default() }
    }

    pub(crate) fn wait(child: &mut dyn Child) -> i32 {
        let end = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(code) = child.try_wait().unwrap() {
                return code;
            }
            assert!(Instant::now() < end, "child did not exit");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Reads until `needle` shows up.
    pub(crate) fn read_until(reader: &mut dyn Read, needle: &str) -> String {
        let mut seen = String::new();
        let mut buf = [0u8; 4096];
        while !seen.contains(needle) {
            let n = reader.read(&mut buf).expect("read");
            assert!(n > 0, "end of output before {needle:?}: {seen:?}");
            seen.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        seen
    }

    #[test]
    fn two_commands_one_after_another_on_one_pty() {
        let mut pty = open(80, 24).unwrap();
        let mut reader = pty.reader().unwrap();
        let mut first = pty.spawn(&sh("echo one; exit 3")).unwrap();
        read_until(&mut *reader, "one");
        assert_eq!(wait(&mut *first), 3);
        let mut second = pty.spawn(&sh("echo two")).unwrap();
        read_until(&mut *reader, "two");
        assert_eq!(wait(&mut *second), 0);
    }

    #[test]
    fn input_size_and_environment_reach_the_child() {
        let mut pty = open(91, 17).unwrap();
        let mut reader = pty.reader().unwrap();
        let mut writer = pty.writer().unwrap();
        let mut cmd = sh("stty size; echo \"v=$GD_TEST\"; read line; echo \"got $line\"");
        cmd.env.insert("GD_TEST".into(), "x y".into());
        let mut child = pty.spawn(&cmd).unwrap();
        let out = read_until(&mut *reader, "v=x y");
        assert!(out.contains("17 91"), "{out:?}");
        writer.write_all(b"hello\r").unwrap();
        read_until(&mut *reader, "got hello");
        assert_eq!(wait(&mut *child), 0);
        pty.resize(100, 30).unwrap();
        let mut child = pty.spawn(&sh("stty size")).unwrap();
        read_until(&mut *reader, "30 100");
        wait(&mut *child);
    }

    #[test]
    fn stdin_can_be_a_file() {
        let file = std::env::temp_dir().join(format!("gd-pty-stdin-{}", std::process::id()));
        std::fs::write(&file, "from a file\n").unwrap();
        let mut pty = open(80, 24).unwrap();
        let mut reader = pty.reader().unwrap();
        let mut cmd = sh("read line; echo \"<$line>\"; test -t 1 && echo tty-out");
        cmd.stdin = Some(file.clone());
        let mut child = pty.spawn(&cmd).unwrap();
        let out = read_until(&mut *reader, "tty-out"); // one read may bring both lines
        assert!(out.contains("<from a file>"), "{out:?}");
        assert_eq!(wait(&mut *child), 0);
        std::fs::remove_file(file).unwrap();
    }

    #[test]
    fn a_missing_program_fails_to_spawn() {
        let mut pty = open(80, 24).unwrap();
        let mut cmd = sh("");
        cmd.argv = vec!["/nonexistent/gd-no-such-program".into()];
        assert!(pty.spawn(&cmd).is_err());
    }

    #[test]
    fn a_signal_becomes_a_shell_style_status() {
        let mut pty = open(80, 24).unwrap();
        let mut child = pty.spawn(&sh("kill -TERM $$")).unwrap();
        assert_eq!(wait(&mut *child), 143);
    }
}
