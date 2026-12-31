//! `ghostdev-host exec [--keep] -- <program> <arguments>`: runs one program to its end and
//! takes everything it started down with it.
//!
//! The server needs this on Windows. A process there has no group, and walking from parent to
//! child stops at the first one that has ended: a shell that leaves `sleep 60 &` behind and
//! exits cannot be asked for it any more. A Job Object knows its processes whoever started
//! them, so the program runs in one.
//!
//! - Standard input, output and error are the program's own, not copied through this process.
//! - The exit status is the program's. 127: there is no such program; 126: it could not be
//!   started; 2: wrong arguments.
//! - When the program ends, what it left running is ended too. With `--keep` that is left
//!   alone, for programs that start helpers meant to stay (git and its file system monitor).
//! - When this process is stopped, everything ends, with `--keep` as well. On Windows that holds
//!   however it is stopped. On Unix it holds for SIGTERM, SIGINT and SIGHUP, passed on with
//!   three seconds to finish; SIGKILL cannot be answered, and a process that made a group or
//!   session of its own is out of reach.
//!
//! On Unix the server does not use it: it starts its commands as group leaders itself.

use std::ffi::OsString;

/// What to run. On Windows only the first word of `command` is not used from here: see `tail`.
#[derive(Debug, PartialEq)]
pub struct Request {
    keep: bool,
    command: Vec<OsString>,
}

/// Reads what follows `exec`. The `--` is required: a program may be called `--keep`.
pub fn parse(args: impl Iterator<Item = OsString>) -> Result<Request, String> {
    let mut args = args;
    let mut keep = false;
    loop {
        match args.next() {
            Some(arg) if arg == "--" => break,
            Some(arg) if arg == "--keep" => keep = true,
            Some(arg) => return Err(format!("exec: unknown argument {} (the program goes after --)", arg.to_string_lossy())),
            None => return Err("exec: the program goes after --".into()),
        }
    }
    let command: Vec<OsString> = args.collect();
    match command.first() {
        Some(program) if !program.is_empty() => Ok(Request { keep, command }),
        _ => Err("exec: no program given".into()),
    }
}

/// Runs the program and returns the status to exit with.
pub fn run(request: Request) -> i32 {
    system::run(request)
}

fn not_started(program: &std::ffi::OsStr, e: &std::io::Error) -> i32 {
    eprintln!("ghostdev-host: exec: {}: {e}", program.to_string_lossy());
    if e.kind() == std::io::ErrorKind::NotFound {
        127
    } else {
        126
    }
}

/// The first word of a Windows command line and what follows it, by the rule for a program's
/// name: quotes group and are dropped, a backslash is a backslash.
#[cfg(any(windows, test))]
fn word(line: &[u16]) -> (Vec<u16>, &[u16]) {
    let blank = |c: &u16| *c == u16::from(b' ') || *c == u16::from(b'\t');
    let mut quoted = false;
    let mut name = Vec::new();
    let mut end = line.len();
    for (at, c) in line.iter().enumerate() {
        if *c == u16::from(b'"') {
            quoted = !quoted;
        } else if blank(c) && !quoted {
            end = at;
            break;
        } else {
            name.push(*c);
        }
    }
    let rest = &line[end..];
    (name, &rest[rest.iter().take_while(|c| blank(c)).count()..])
}

/// What follows the first `--` of a Windows command line, exactly as it was written. Programs
/// read their command line each in their own way (cmd.exe most of all), so taking it apart and
/// quoting it again would change what some of them see.
#[cfg(any(windows, test))]
fn tail(line: &[u16]) -> Option<&[u16]> {
    let mut rest = line;
    while !rest.is_empty() {
        let (name, after) = word(rest);
        rest = after;
        if name == [u16::from(b'-'); 2] {
            return Some(rest);
        }
    }
    None
}

#[cfg(unix)]
mod system {
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::Command;
    use std::time::Duration;

    use rustix::io::Errno;
    use rustix::process::{kill_process_group, waitid, Pid, Signal, WaitId, WaitIdOptions};
    use tokio::signal::unix::{signal, SignalKind};

    use super::{not_started, Request};

    /// How long the program has to finish after the signal that stops it.
    const GRACE: Duration = Duration::from_secs(3);

    pub fn run(request: Request) -> i32 {
        let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => runtime,
            Err(e) => {
                eprintln!("ghostdev-host: exec: {e}");
                return 126;
            }
        };
        runtime.block_on(supervise(request))
    }

    /// Returns when the program has ended, without reaping it: until then its number, which is
    /// also the group's, cannot be given to another process.
    fn wait_ended(pid: Pid) {
        while let Err(Errno::INTR) = waitid(WaitId::Pid(pid), WaitIdOptions::EXITED | WaitIdOptions::NOWAIT) {}
    }

    async fn supervise(Request { keep, command }: Request) -> i32 {
        // Before the program starts: a signal in between would leave it running.
        let signals = (signal(SignalKind::terminate()), signal(SignalKind::interrupt()), signal(SignalKind::hangup()));
        let (Ok(mut term), Ok(mut int), Ok(mut hup)) = signals else {
            eprintln!("ghostdev-host: exec: cannot listen for signals");
            return 126;
        };
        let mut child = match Command::new(&command[0]).args(&command[1..]).process_group(0).spawn() {
            Ok(child) => child,
            Err(e) => return not_started(&command[0], &e),
        };
        let group = Pid::from_child(&child);
        let mut ended = tokio::task::spawn_blocking(move || wait_ended(group));
        let stopped = tokio::select! {
            _ = &mut ended => None,
            _ = term.recv() => Some(Signal::TERM),
            _ = int.recv() => Some(Signal::INT),
            _ = hup.recv() => Some(Signal::HUP),
        };
        if let Some(sig) = stopped {
            let _ = kill_process_group(group, sig);
            let _ = tokio::time::timeout(GRACE, &mut ended).await;
        }
        if stopped.is_some() || !keep {
            let _ = kill_process_group(group, Signal::KILL);
        }
        let status = child.wait();
        match (stopped, status) {
            (Some(sig), _) => 128 + sig.as_raw(),
            (None, Ok(status)) => status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
            (None, Err(_)) => 126,
        }
    }
}

/// This process puts itself in the job and then starts the program, which is born in it: there
/// is no moment in which a child could escape, as there would be with a program assigned after
/// its start. The only handle to the job is this process's, so the end of this process, however
/// it comes, is the end of the job.
#[cfg(windows)]
mod system {
    use std::ffi::OsString;
    use std::io;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::{AsRawHandle, OwnedHandle};
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    use windows_sys::Win32::System::Environment::GetCommandLineW;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    use super::{not_started, tail, word, Request};
    use crate::tree::create_job;

    fn command_line() -> Vec<u16> {
        // SAFETY: the call takes nothing and returns this process's command line, a
        // NUL-terminated string that stays where it is as long as the process lives. It is read
        // up to that NUL and copied.
        unsafe {
            let start = GetCommandLineW();
            let len = (0..).take_while(|at| *start.add(*at) != 0).count();
            std::slice::from_raw_parts(start, len).to_vec()
        }
    }

    fn enter_job() -> io::Result<OwnedHandle> {
        let job = create_job()?;
        // SAFETY: the job handle is open with all access; the other is the constant that means
        // this process, which needs no closing.
        if unsafe { AssignProcessToJobObject(job.as_raw_handle(), GetCurrentProcess()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    /// Takes kill-on-close off the job, so that what is left in it outlives this process.
    fn release(job: &OwnedHandle) {
        let limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        // SAFETY: `limits` is the structure this information class takes, alive for the call,
        // passed with its own size.
        unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of_val(&limits) as u32,
            )
        };
    }

    pub fn run(Request { keep, command }: Request) -> i32 {
        let line = command_line();
        let (program, arguments) = word(tail(&line).unwrap_or_default());
        let program = if program.is_empty() { command[0].clone() } else { OsString::from_wide(&program) };
        // Only a system that does not let jobs nest refuses: the program is then better run
        // without one than not at all.
        let job = enter_job().map_err(|e| eprintln!("ghostdev-host: exec: no job object, processes may be left behind: {e}")).ok();
        let mut child = Command::new(&program);
        if !arguments.is_empty() {
            child.raw_arg(OsString::from_wide(arguments));
        }
        let code = match child.status() {
            Ok(status) => status.code().unwrap_or(1),
            Err(e) => not_started(&program, &e),
        };
        match &job {
            Some(job) if keep => release(job),
            Some(job) => {
                // This process is in the job as well, and ends here with the program's status.
                // SAFETY: the job handle is open, with all access.
                unsafe { TerminateJobObject(job.as_raw_handle(), code as u32) };
            }
            None => {}
        }
        code
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(args: &[&str]) -> Result<Request, String> {
        parse(args.iter().map(OsString::from))
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn text(line: &[u16]) -> String {
        String::from_utf16(line).unwrap()
    }

    #[test]
    fn arguments() {
        let request = |keep, command: &[&str]| Request { keep, command: command.iter().map(OsString::from).collect() };
        assert_eq!(parsed(&["--", "git", "--version"]).unwrap(), request(false, &["git", "--version"]));
        assert_eq!(parsed(&["--keep", "--", "--keep", "--", ""]).unwrap(), request(true, &["--keep", "--", ""]));
        for wrong in [&[][..], &["--"], &["--", ""], &["--keep"], &["git"], &["--other", "--", "git"]] {
            assert!(parsed(wrong).is_err(), "{wrong:?}");
        }
    }

    #[test]
    fn the_rest_of_a_command_line_is_not_touched() {
        let rest = |line: &str| tail(&wide(line)).map(text);
        assert_eq!(rest(r#""C:\a -- b\ghostdev-host.exe" exec -- git log -- "a b""#).unwrap(), r#"git log -- "a b""#);
        assert_eq!(
            rest(r#"host exec --keep  --   "C:\x y\cmd.exe" /d /s /c "echo "a  b" & dir""#).unwrap(),
            r#""C:\x y\cmd.exe" /d /s /c "echo "a  b" & dir""#
        );
        assert_eq!(rest("host exec --").unwrap(), "");
        assert_eq!(rest("host exec git"), None);
    }

    #[test]
    fn the_program_is_the_first_word() {
        let split = |line: &str| {
            let line = wide(line);
            let (name, rest) = word(&line);
            (text(&name), text(rest))
        };
        assert_eq!(split(r#""C:\x y\cmd.exe" /c "dir ""#), (r"C:\x y\cmd.exe".into(), r#"/c "dir ""#.into()));
        assert_eq!(split(r#"C:\dir\ "" a"#), (r"C:\dir\".into(), r#""" a"#.into()));
        assert_eq!(split("git"), ("git".into(), String::new()));
    }
}
