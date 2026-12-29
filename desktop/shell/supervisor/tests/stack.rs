//! The supervisor against the real `ghostdev-host` binary and the real Node server.
//! Needs `cargo build -p ghostdev-host` (a plain `cargo test` in the workspace does it)
//! and `node` in PATH. Unix only: it signals processes with kill(1), and it runs the Node
//! server, which nobody has run on Windows with a host yet. `control.rs` next to this file is
//! the part that runs on Windows too: the control client against the real host.
#![cfg(unix)]

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread::sleep;
use std::time::{Duration, Instant};

use ghostdev_supervisor::{
    find_in_path, http_status, read_host_json, server_env, Config, Error, Event, HostClient, HostOrigin, Layout, QuitDecision, QuitMode,
    QuitPolicy, Supervisor,
};
use serde_json::json;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap()
}

fn layout() -> Layout {
    let target = repo_root().join("desktop/target/debug");
    let layout = Layout::checkout(&repo_root(), &target, std::env::var_os("PATH").as_deref());
    layout.check().expect("build the host first (cargo build -p ghostdev-host) and have node in PATH");
    layout
}

/// A throwaway state directory and home; whatever host is left in it dies with it.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("gd-sup-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("home")).unwrap();
        Scratch(dir)
    }
    fn state(&self) -> PathBuf {
        self.0.join("state")
    }
    fn config(&self) -> Config {
        let mut cfg = Config::new(layout(), self.state());
        cfg.home = Some(self.0.join("home"));
        cfg.files_root = Some(self.0.join("home"));
        cfg
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if let Ok(info) = read_host_json(&self.state()) {
            signal("-KILL", info.pid);
        }
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn signal(how: &str, pid: u32) -> bool {
    Command::new("kill").args([how, &pid.to_string()]).stderr(std::process::Stdio::null()).status().is_ok_and(|s| s.success())
}

fn alive(pid: u32) -> bool {
    signal("-0", pid)
}

fn until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        sleep(Duration::from_millis(50));
    }
}

/// Status line and headers of a GET.
fn get(port: u16, path: &str, cookie: Option<&str>) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let cookie = cookie.map(|c| format!("Cookie: {c}\r\n")).unwrap_or_default();
    write!(stream, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{cookie}Connection: close\r\n\r\n").unwrap();
    let mut text = String::new();
    let _ = stream.read_to_string(&mut text);
    let head = text.split("\r\n\r\n").next().unwrap_or("").to_string();
    let status = head.split(' ').nth(1).and_then(|code| code.parse().ok()).unwrap_or(0);
    (status, head)
}

fn healthy(port: u16) -> bool {
    matches!(http_status(port, "/api/healthz", Duration::from_secs(1)), Ok(200))
}

/// Poll until an event matching `want` arrives; every event seen is returned.
fn poll_until(sup: &mut Supervisor, what: &str, want: impl Fn(&Event) -> bool) -> Vec<Event> {
    let mut seen = Vec::new();
    until(what, || {
        seen.extend(sup.poll());
        seen.iter().any(&want)
    });
    seen
}

#[test]
fn starts_like_the_dev_script_and_stops_in_order() {
    let scratch = Scratch::new("start");
    let sup = Supervisor::start(scratch.config()).unwrap();
    let port = sup.port();
    assert_eq!(sup.host_origin(), HostOrigin::Started);
    assert!(healthy(port));
    assert_eq!(read_host_json(&scratch.state()).unwrap().pid, sup.host_pid());
    assert!(scratch.state().join("logs/server.log").is_file() && scratch.state().join("logs/host.log").is_file());

    // The window's address: the key buys the cookie once; without the cookie, nothing.
    let path = sup.url().strip_prefix(&sup.origin()).unwrap().to_string();
    assert!(path.starts_with("/api/local/enter?k=") && path.len() == "/api/local/enter?k=".len() + 43);
    assert_eq!(get(port, "/api/sessions", None).0, 401);
    let (status, head) = get(port, &path, None);
    assert_eq!(status, 302, "{head}");
    let cookie = head.lines().find_map(|line| line.strip_prefix("Set-Cookie: ")).unwrap().split(';').next().unwrap().to_string();
    assert_eq!(get(port, &path, None).0, 403);
    assert_eq!(get(port, "/api/sessions", Some(&cookie)).0, 200);
    assert_eq!(get(port, "/", Some(&cookie)).0, 200);

    // One instance per state directory.
    assert!(matches!(Supervisor::start(scratch.config()), Err(Error::AlreadyRunning)));

    assert_eq!(sup.live_sessions().unwrap(), 0);
    assert_eq!(QuitPolicy::default().decide(0), QuitDecision::Proceed(QuitMode::StopAll));
    let (host_pid, server_pid) = (sup.host_pid(), sup.server_pid().unwrap());
    let report = sup.shutdown(QuitMode::StopAll);
    assert!(report.server_clean, "the server had to be killed");
    assert!(report.host_stopped);
    assert_eq!(report.sessions_left, Some(0));
    assert!(!alive(server_pid) && !alive(host_pid));
    assert!(!scratch.state().join("host.json").exists(), "the host removes host.json on a clean exit");
    assert!(!healthy(port));
    // The lock went with the supervisor.
    Supervisor::start(scratch.config()).unwrap().shutdown(QuitMode::StopAll);
}

#[test]
fn restarts_the_server_with_a_new_key() {
    let scratch = Scratch::new("server");
    let mut sup = Supervisor::start(scratch.config()).unwrap();
    let (old_url, old_pid, host_pid) = (sup.url(), sup.server_pid().unwrap(), sup.host_pid());
    assert!(sup.poll().is_empty());

    assert!(signal("-KILL", old_pid));
    let events = poll_until(&mut sup, "the server to come back", |e| matches!(e, Event::ServerRestarted { .. }));
    assert!(matches!(events[0], Event::ServerExited { code: None }), "{events:?}");
    assert_eq!(events.last(), Some(&Event::ServerRestarted { url: sup.url() }));
    assert_ne!(sup.url(), old_url);
    assert_ne!(sup.server_pid().unwrap(), old_pid);
    assert_eq!(sup.host_pid(), host_pid, "the host is untouched");
    assert!(healthy(sup.port()));
    let path = sup.url().strip_prefix(&sup.origin()).unwrap().to_string();
    assert_eq!(get(sup.port(), &path, None).0, 302);
    assert!(sup.shutdown(QuitMode::StopAll).host_stopped);
}

#[test]
fn restarts_the_host_and_the_server_finds_it_again() {
    let scratch = Scratch::new("host");
    let mut sup = Supervisor::start(scratch.config()).unwrap();
    let (old_pid, server_pid) = (sup.host_pid(), sup.server_pid().unwrap());

    assert!(signal("-KILL", old_pid));
    let events = poll_until(&mut sup, "the host to come back", |e| *e == Event::HostRestarted);
    assert_eq!(events, [Event::HostExited, Event::HostRestarted]);
    assert_ne!(sup.host_pid(), old_pid);
    assert!(alive(sup.host_pid()));
    assert_eq!(sup.server_pid(), Some(server_pid), "the server is not restarted");
    assert_eq!(sup.live_sessions().unwrap(), 0);

    // The server's driver reconnects through the new host.json: a session created
    // through the API exists in the new host.
    let path = sup.url().strip_prefix(&sup.origin()).unwrap().to_string();
    let (_, head) = get(sup.port(), &path, None);
    let cookie = head.lines().find_map(|line| line.strip_prefix("Set-Cookie: ")).unwrap().split(';').next().unwrap().to_string();
    until("the server to reach the new host", || get(sup.port(), "/api/sessions", Some(&cookie)).0 == 200);
    let report = sup.shutdown(QuitMode::StopAll);
    assert!(report.server_clean && report.host_stopped);
}

#[test]
fn keep_agents_leaves_the_host_and_the_next_start_adopts_it() {
    let scratch = Scratch::new("keep");
    let sup = Supervisor::start(scratch.config()).unwrap();
    let info = read_host_json(&scratch.state()).unwrap();
    let home = scratch.0.join("home");
    let mut client = HostClient::connect(&info, Duration::from_secs(2)).unwrap();
    client.call("create", json!({ "name": "gd-keep", "argv": ["sleep", "300"], "cwd": home })).unwrap();
    drop(client);

    assert_eq!(sup.live_sessions().unwrap(), 1);
    assert_eq!(QuitPolicy::Ask.decide(1), QuitDecision::AskUser { sessions: 1 });
    let server_pid = sup.server_pid().unwrap();
    let report = sup.shutdown(QuitMode::KeepAgents);
    assert!(report.server_clean);
    assert!(!report.host_stopped);
    assert_eq!(report.sessions_left, Some(1));
    assert!(!alive(server_pid) && alive(info.pid));

    let sup = Supervisor::start(scratch.config()).unwrap();
    assert_eq!(sup.host_origin(), HostOrigin::Adopted);
    assert_eq!(sup.host_pid(), info.pid);
    assert_eq!(sup.live_sessions().unwrap(), 1);
    assert!(healthy(sup.port()));

    // Stop everything works on a host that is not our child.
    let report = sup.shutdown(QuitMode::StopAll);
    assert!(report.host_stopped);
    // Not `alive`: in this test the first supervisor lived in this very process, so the
    // dead host stays a zombie of ours and still takes signals.
    assert!(HostClient::connect(&info, Duration::from_secs(1)).is_err());
    assert!(!scratch.state().join("host.json").exists());
}

#[test]
fn a_server_that_cannot_start_leaves_nothing_running() {
    let scratch = Scratch::new("fail");
    let mut cfg = scratch.config();
    cfg.layout.node = find_in_path("false", std::env::var_os("PATH").as_deref()).expect("false(1)");
    let error = Supervisor::start(cfg).err().expect("start must fail");
    assert!(matches!(error, Error::Server(_)), "{error}");
    let host_pid = read_host_json(&scratch.state()).unwrap().pid;
    until("the host to be gone", || !alive(host_pid));
    // The stale host.json of the killed host does not stop the next start.
    let sup = Supervisor::start(scratch.config()).unwrap();
    assert_eq!(sup.host_origin(), HostOrigin::Started);
    assert_ne!(sup.host_pid(), host_pid);
    sup.shutdown(QuitMode::StopAll);
}

#[test]
fn a_missing_file_is_named_before_anything_starts() {
    let scratch = Scratch::new("missing");
    let mut cfg = scratch.config();
    cfg.layout.host_bin = scratch.0.join("no-such-host");
    let error = Supervisor::start(cfg).err().expect("start must fail");
    assert!(matches!(error, Error::Missing { what: "session host binary", .. }), "{error}");
    assert!(!scratch.state().exists(), "nothing was created");
}

#[test]
fn server_environment_is_the_dev_script_plus_stop_on_stdin() {
    let scratch = Scratch::new("env");
    let cfg = scratch.config();
    let env = server_env(&cfg, 4321, "KEY");
    let get = |name: &str| env.iter().find(|(k, _)| *k == name).map(|(_, v)| v.to_string_lossy().into_owned());
    assert_eq!(get("GHOSTDEV_TERMINAL").as_deref(), Some("host"));
    assert_eq!(get("GHOSTDEV_STATS_BIND").as_deref(), Some("127.0.0.1"));
    assert_eq!(get("GHOSTDEV_STATS_PORT").as_deref(), Some("4321"));
    assert_eq!(get("GHOSTDEV_ENTER_KEY").as_deref(), Some("KEY"));
    assert_eq!(get("GHOSTDEV_SHOW_PUBLIC_IP").as_deref(), Some("false"));
    assert_eq!(get("GHOSTDEV_PUSH").as_deref(), Some("false"));
    assert_eq!(get("GHOSTDEV_STOP_ON_STDIN").as_deref(), Some("1"));
    assert_eq!(get("GHOSTDEV_STATE_DIR"), Some(scratch.state().to_string_lossy().into_owned()));
    assert_eq!(get("GHOSTDEV_WEB_ROOT"), Some(repo_root().join("web").to_string_lossy().into_owned()));
    assert_eq!(get("GHOSTDEV_FILES_ROOT"), Some(scratch.0.join("home").to_string_lossy().into_owned()));
    // Every variable set here but the stop flag is one the script sets for the server.
    let script = fs::read_to_string(repo_root().join("scripts/dev-host-stack.sh")).unwrap();
    for (name, _) in &env {
        if *name != "GHOSTDEV_STOP_ON_STDIN" {
            assert!(script.contains(&format!("{name}=")), "{name} is not in the dev script");
        }
    }
    let unset: Vec<&str> = script
        .lines()
        .skip_while(|line| !line.starts_with("unset "))
        .take_while(|line| !line.trim().is_empty())
        .flat_map(|line| line.split_whitespace())
        .filter(|word| *word != "unset" && *word != "\\")
        .collect();
    assert_eq!(unset, ghostdev_supervisor::SCRUBBED_ENV, "SCRUBBED_ENV must follow the script's unset list");
}
