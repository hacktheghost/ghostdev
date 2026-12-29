//! `Pty` on `portable-pty` 0.9.

use std::ffi::OsString;
use std::io::{self, Read, Write};

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize, SlavePty};

use super::{Child, Command, Pty};

struct PortablePty {
    master: Box<dyn MasterPty + Send>,
    // Kept open for the life of the session: on Unix the master reports end of file as soon
    // as the last descriptor of the other side closes, which would end the reader between
    // two stages.
    slave: Box<dyn SlavePty + Send>,
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 }
}

fn err(e: impl std::fmt::Display) -> io::Error {
    io::Error::other(e.to_string())
}

pub fn open(cols: u16, rows: u16) -> io::Result<Box<dyn Pty>> {
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(err)?;
    Ok(Box::new(PortablePty { master: pair.master, slave: pair.slave }))
}

/// The argv that runs `argv` with `stdin` as its standard input.
///
/// `portable-pty` always connects the three standard streams to the terminal. On Unix a
/// `/bin/sh` in between opens the file and replaces itself with the command (`exec`), so the
/// pid, the controlling terminal and the exit status are the command's. Arguments travel as
/// positional parameters and are never parsed by the shell.
#[cfg(unix)]
fn with_stdin(argv: Vec<String>, stdin: &std::path::Path) -> io::Result<Vec<OsString>> {
    let mut out: Vec<OsString> = vec!["/bin/sh".into(), "-c".into(), "exec \"$@\" < \"$0\"".into(), stdin.into()];
    out.extend(argv.into_iter().map(OsString::from));
    Ok(out)
}

/// Not on Windows: it takes an own `CreateProcessW` call (a file handle as standard input in
/// `STARTUPINFOEX` next to the pseudo-console attribute), which `portable-pty` does not
/// offer. The launch fails with a clear message instead of silently reading from the
/// terminal; the server has to deliver the prompt another way there (docs/desktop-plan.md,
/// section 7).
#[cfg(not(unix))]
fn with_stdin(_argv: Vec<String>, _stdin: &std::path::Path) -> io::Result<Vec<OsString>> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "standard input from a file is not implemented on this platform"))
}

impl Pty for PortablePty {
    fn spawn(&mut self, cmd: &Command) -> io::Result<Box<dyn Child>> {
        if cmd.argv.is_empty() || cmd.argv[0].is_empty() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "empty command"));
        }
        // A verbatim command line needs the same own CreateProcessW call as `with_stdin`:
        // `portable-pty` quotes every argument, and cmd.exe does not read quotes that way.
        if cmd.verbatim && cfg!(windows) {
            return Err(io::Error::new(io::ErrorKind::Unsupported, "verbatim command lines are not implemented on this platform"));
        }
        let argv = match &cmd.stdin {
            Some(file) => with_stdin(cmd.argv.clone(), file)?,
            None => cmd.argv.iter().map(OsString::from).collect(),
        };
        let mut builder = CommandBuilder::from_argv(argv);
        builder.env_clear();
        for (name, value) in &cmd.env {
            builder.env(name, value);
        }
        if !cmd.cwd.as_os_str().is_empty() {
            builder.cwd(&cmd.cwd);
        }
        let child = self.slave.spawn_command(builder).map_err(err)?;
        let pid = child.process_id().ok_or_else(|| err("the child has no process id"))?;
        Ok(Box::new(PortableChild { child, pid }))
    }

    fn reader(&mut self) -> io::Result<Box<dyn Read + Send>> {
        self.master.try_clone_reader().map_err(err)
    }

    fn writer(&mut self) -> io::Result<Box<dyn Write + Send>> {
        self.master.take_writer().map_err(err)
    }

    fn resize(&mut self, cols: u16, rows: u16) -> io::Result<()> {
        self.master.resize(size(cols, rows)).map_err(err)
    }
}

const STATUS_CONTROL_C_EXIT: u32 = 0xC000_013A;

struct PortableChild {
    child: Box<dyn portable_pty::Child + Send + Sync>,
    pid: u32,
}

impl Child for PortableChild {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn try_wait(&mut self) -> io::Result<Option<i32>> {
        Ok(self.child.try_wait()?.map(|status| {
            // portable-pty keeps the name of a signal, not its number.
            match status.signal() {
                Some("Hangup") => 129,
                Some("Interrupt") => 130,
                Some("Quit") => 131,
                Some("Killed") => 137,
                Some("Terminated") => 143,
                Some(_) => 128,
                // What Windows gives a console program ended by Ctrl+C: 130, as on Unix.
                None if cfg!(windows) && status.exit_code() == STATUS_CONTROL_C_EXIT => 130,
                None => status.exit_code() as i32,
            }
        }))
    }

    fn kill(&mut self) -> io::Result<()> {
        self.child.kill()
    }
}
