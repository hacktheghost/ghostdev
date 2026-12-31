//! `ghostdev-host exec` as the server uses it: the real binary, with a program that leaves
//! processes behind. The scripts print the number of the process they leave, and the tests read
//! that one line instead of the whole output: a process that was kept holds the pipe open.

mod common;

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::time::Instant;

use common::{alive, LIMIT};

fn exec(flags: &[&str], command: &[&str]) -> Command {
    let mut host = Command::new(env!("CARGO_BIN_EXE_ghostdev-host"));
    host.arg("exec").args(flags).arg("--").args(command).stdin(Stdio::null()).stdout(Stdio::piped());
    host
}

/// Leaves a process that runs for minutes, prints its number and exits with 7, or stays.
#[cfg(unix)]
fn leaves(stays: bool) -> Vec<String> {
    let end = if stays { "sleep 301" } else { "exit 7" };
    // Through a shell that is gone at once: nobody could find the way from parent to child.
    ["sh", "-c", &format!("sh -c 'sleep 300 & echo $!'; {end}")].map(String::from).to_vec()
}

#[cfg(windows)]
fn leaves(stays: bool) -> Vec<String> {
    let end = if stays { "Start-Sleep 600" } else { "exit 7" };
    let script = format!("$p = Start-Process ping.exe -ArgumentList '-n 600 127.0.0.1' -NoNewWindow -PassThru -RedirectStandardOutput ([IO.Path]::GetTempFileName()); [Console]::Out.WriteLine('pid ' + $p.Id); {end}");
    ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", &script].map(String::from).to_vec()
}

fn start(flags: &[&str], stays: bool) -> (Child, u64) {
    let command = leaves(stays);
    let mut child = exec(flags, &command.iter().map(String::as_str).collect::<Vec<_>>()).spawn().unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let pid = line.trim().trim_start_matches("pid ").parse().unwrap_or_else(|_| panic!("not a process number: {line:?}"));
    (child, pid)
}

fn gone(pid: u64) {
    let end = Instant::now() + LIMIT;
    while alive(pid) {
        assert!(Instant::now() < end, "process {pid} is still there");
        std::thread::sleep(std::time::Duration::from_millis(30));
    }
}

fn end(pid: u64) {
    #[cfg(unix)]
    let ended = Command::new("kill").args(["-9", &pid.to_string()]).status();
    #[cfg(windows)]
    let ended = Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).status();
    assert!(ended.unwrap().success(), "process {pid} could not be ended");
}

#[test]
fn what_the_program_leaves_ends_with_it() {
    let (mut child, pid) = start(&[], false);
    assert_eq!(child.wait().unwrap().code(), Some(7));
    gone(pid);
}

#[test]
fn keep_leaves_it_running() {
    let (mut child, pid) = start(&["--keep"], false);
    assert_eq!(child.wait().unwrap().code(), Some(7));
    std::thread::sleep(std::time::Duration::from_millis(500));
    assert!(alive(pid), "process {pid} should have been left alone");
    end(pid);
}

/// On Windows the way the server does it, which gives the process no chance to do anything
/// itself; on Unix with the signal it answers.
fn stop(child: &mut Child) {
    #[cfg(windows)]
    child.kill().unwrap();
    #[cfg(unix)]
    assert!(Command::new("kill").arg(child.id().to_string()).status().unwrap().success());
}

/// Stopping `exec` ends all of it, in both modes.
#[test]
fn stopping_it_takes_everything_down() {
    for flags in [&[][..], &["--keep"]] {
        let (mut child, pid) = start(flags, true);
        assert!(alive(pid));
        stop(&mut child);
        let status = child.wait().unwrap();
        #[cfg(unix)]
        assert_eq!(status.code(), Some(128 + 15));
        #[cfg(windows)]
        assert!(!status.success());
        gone(pid);
    }
}

/// `taskkill /T /F`, which is what ends a tree the server did not start through `exec`.
#[cfg(windows)]
#[test]
fn windows_taskkill_takes_everything_down() {
    let (mut child, pid) = start(&[], true);
    let killed = Command::new("taskkill").args(["/PID", &child.id().to_string(), "/T", "/F"]).status().unwrap();
    assert!(killed.success());
    child.wait().unwrap();
    gone(pid);
}

#[test]
fn input_output_and_status_are_the_programs() {
    let command: &[&str] = if cfg!(windows) { &["findstr.exe", "o"] } else { &["grep", "o"] };
    let mut child = exec(&[], command).stdin(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(b"one\nthree\ntwo\n").unwrap();
    let mut out = String::new();
    child.stdout.take().unwrap().read_to_string(&mut out).unwrap();
    assert_eq!(out.lines().collect::<Vec<_>>(), ["one", "two"]);
    assert_eq!(child.wait().unwrap().code(), Some(0));

    let command: &[&str] = if cfg!(windows) {
        &["cmd.exe", "/d", "/c", "echo out& echo err>&2& exit 41"]
    } else {
        &["sh", "-c", "echo out; echo err >&2; exit 41"]
    };
    let done = exec(&[], command).stderr(Stdio::piped()).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&done.stdout).trim(), "out");
    assert_eq!(String::from_utf8_lossy(&done.stderr).trim(), "err");
    assert_eq!(done.status.code(), Some(41));
}

/// Output arrives while the program runs, not at its end.
#[test]
fn output_streams() {
    let (mut child, pid) = start(&[], true); // reads a line of a program that stays
    assert!(child.try_wait().unwrap().is_none());
    stop(&mut child);
    child.wait().unwrap();
    gone(pid);
}

#[test]
fn a_missing_program_and_wrong_arguments() {
    let missing = exec(&[], &["ghostdev-no-such-program"]).stderr(Stdio::piped()).output().unwrap();
    assert_eq!(missing.status.code(), Some(127));
    assert!(String::from_utf8_lossy(&missing.stderr).contains("ghostdev-no-such-program"));
    let wrong = exec(&["--other"], &["git"]).stderr(Stdio::piped()).output().unwrap();
    assert_eq!(wrong.status.code(), Some(2));
}

#[cfg(unix)]
#[test]
fn arguments_arrive_unchanged_and_a_signal_is_a_status() {
    let done = exec(&[], &["printf", "[%s]", "a b", "", "\"q\"", "--", "--version"]).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&done.stdout), "[a b][][\"q\"][--][--version]");
    assert_eq!(exec(&[], &["sh", "-c", "kill -9 $$"]).status().unwrap().code(), Some(128 + 9));
}

/// cmd.exe reads its command line by rules of its own: it has to get it as it was written. And
/// a status has 32 bits there.
#[cfg(windows)]
#[test]
fn windows_command_line_and_status_arrive_unchanged() {
    use std::os::windows::process::CommandExt;
    let run = |line: &str| {
        let mut host = Command::new(env!("CARGO_BIN_EXE_ghostdev-host"));
        host.raw_arg(format!("exec -- cmd.exe {line}")).stdin(Stdio::null()).output().unwrap()
    };
    let done = run(r#"/d /s /c "echo "a  b" \"c\" ^& & exit 3""#);
    assert_eq!(String::from_utf8_lossy(&done.stdout).trim(), r#""a  b" \"c\" &"#);
    assert_eq!(done.status.code(), Some(3));
    assert_eq!(run("/d /c exit -1073741510").status.code(), Some(-1073741510));
}
