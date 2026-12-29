//! The pseudo-terminal behind a trait, so that the rest of the host never names a platform.
//! One implementation today, [`portable`], on `portable-pty` (openpty on Unix, ConPTY on
//! Windows). A Windows implementation on the `windows` crate can replace it later.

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
