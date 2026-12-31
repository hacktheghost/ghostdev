//! The supervisor against the real `ghostdev-host` binary and the real Node server.
//! Needs `cargo build -p ghostdev-host` (a plain `cargo test` in the workspace does it),
//! `node` and `git` in PATH. Written for Unix and Windows: this is what the installed
//! application does at start, and the last test goes on to do what its window does (a
//! workspace, a shell, an agent with its hooks). On Windows it has run nowhere but in CI.
//! When a test fails, the end of the server's and the host's logs is printed.

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

use ghostdev_supervisor::{
    find_in_path, http_status, read_host_json, reveal, server_env, Config, Error, Event, HostClient, HostOrigin, Layout, QuitDecision,
    QuitMode, QuitPolicy, Supervisor,
};
use serde_json::{json, Value};

/// `canonicalize` on Windows answers `\\?\C:\...`, and node would get that as the path
/// of its script. The plain form names the same file.
fn plain(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|text| text.strip_prefix(r"\\?\")) {
        Some(rest) if !rest.starts_with(r"UNC\") => PathBuf::from(rest),
        _ => path,
    }
}

fn repo_root() -> PathBuf {
    plain(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap())
}

/// The checkout, or the files of an installed or unpacked application (CI, after the packages
/// are built): `GHOSTDEV_TEST_BUNDLE=<folder of the executables>:<resource folder>`.
fn layout() -> Layout {
    if let Some(bundle) = std::env::var_os("GHOSTDEV_TEST_BUNDLE") {
        let dirs: Vec<PathBuf> = std::env::split_paths(&bundle).collect();
        let layout = Layout::bundled(&dirs[0], &dirs[1]);
        layout.check().expect("GHOSTDEV_TEST_BUNDLE names a complete application");
        return layout;
    }
    let target = repo_root().join("desktop/target/debug");
    let layout = Layout::checkout(&repo_root(), &target, std::env::var_os("PATH").as_deref());
    layout.check().expect("build the host first (cargo build -p ghostdev-host) and have node in PATH");
    layout
}

/// The end of a log file, for a failed test.
fn tail(path: &Path) -> String {
    let text = fs::read_to_string(path).unwrap_or_else(|e| format!("(cannot read {}: {e})", path.display()));
    let from = text.len().saturating_sub(6000);
    text[text.ceil_char_boundary(from)..].to_string()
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
    fn home(&self) -> PathBuf {
        self.0.join("home")
    }
    fn config(&self) -> Config {
        let mut cfg = Config::new(layout(), self.state());
        cfg.home = Some(self.home());
        cfg.files_root = Some(self.home());
        // The application's own limits are 10 and 15 seconds. A first start on a CI machine
        // (a cold disk, a virus scanner reading every file) is no measure of them.
        cfg.timeouts.host_ready = Duration::from_secs(30);
        cfg.timeouts.server_ready = Duration::from_secs(45);
        cfg
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if std::thread::panicking() {
            for name in ["server.log", "host.log"] {
                eprintln!("---- end of {name} ----\n{}\n----", tail(&self.state().join("logs").join(name)));
            }
        }
        if let Ok(info) = read_host_json(&self.state()) {
            kill_hard(info.pid);
        }
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// End a process at once, as a crash would.
#[cfg(unix)]
fn kill_hard(pid: u32) -> bool {
    Command::new("kill").args(["-KILL", &pid.to_string()]).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

#[cfg(unix)]
fn alive(pid: u32) -> bool {
    Command::new("kill").args(["-0", &pid.to_string()]).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

#[cfg(windows)]
fn kill_hard(pid: u32) -> bool {
    Command::new("taskkill")
        .args(["/F", "/PID", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// tasklist prints the line of the process, its id in quotes, or a sentence that says
/// nothing matches.
#[cfg(windows)]
fn alive(pid: u32) -> bool {
    let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"]).output().expect("tasklist");
    String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
}

/// A command that stays for a few minutes without a terminal.
fn idle_argv() -> Value {
    if cfg!(windows) {
        json!(["ping", "-n", "300", "127.0.0.1"])
    } else {
        json!(["sleep", "300"])
    }
}

fn until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(30);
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

/// One request, answered whole: (status, body). HTTP/1.0, so that the body is not chunked.
fn call(port: u16, method: &str, path: &str, cookie: &str, body: Option<&Value>) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    let payload = body.map(Value::to_string).unwrap_or_default();
    let mut request = format!("{method} {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nCookie: {cookie}\r\n");
    if body.is_some() {
        request += &format!("Content-Type: application/json\r\nX-Ghostdev: 1\r\nContent-Length: {}\r\n", payload.len());
    }
    stream.write_all(format!("{request}\r\n{payload}").as_bytes()).unwrap();
    let mut bytes = Vec::new();
    let _ = stream.read_to_end(&mut bytes);
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head.split(' ').nth(1).and_then(|code| code.parse().ok()).unwrap_or(0);
    (status, body.to_string())
}

/// The API as the application's window uses it: through the gateway, with the access cookie.
struct Api {
    port: u16,
    cookie: String,
}

impl Api {
    /// Trade the supervisor's one-time key for the cookie, as the window's first request does.
    fn enter(sup: &Supervisor) -> Api {
        let path = sup.url().strip_prefix(&sup.origin()).unwrap().to_string();
        let (status, head) = get(sup.port(), &path, None);
        assert_eq!(status, 302, "{head}");
        let cookie = head.lines().find_map(|line| line.strip_prefix("Set-Cookie: ")).unwrap().split(';').next().unwrap().to_string();
        Api { port: sup.port(), cookie }
    }

    fn get(&self, path: &str) -> Value {
        let (status, body) = call(self.port, "GET", path, &self.cookie, None);
        assert_eq!(status, 200, "GET {path}: {body}");
        serde_json::from_str(&body).unwrap_or_else(|e| panic!("GET {path}: {e}: {body}"))
    }

    fn try_post(&self, path: &str, body: Value) -> (u16, Value) {
        let (status, text) = call(self.port, "POST", path, &self.cookie, Some(&body));
        (status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }

    fn post(&self, path: &str, body: Value) -> Value {
        let (status, answer) = self.try_post(path, body);
        assert_eq!(status, 200, "POST {path}: {answer}");
        answer
    }

    /// Wait for a workspace to be ready and return it; a failed creation says why.
    fn ready(&self, id: &str) -> Value {
        let mut found = Value::Null;
        until(&format!("workspace {id} to be ready"), || {
            let list = self.get("/api/workspaces");
            found = list.as_array().unwrap().iter().find(|w| w["id"] == id).cloned().unwrap_or(Value::Null);
            assert_ne!(found["status"], "error", "the workspace failed: {found}");
            found["status"] == "ready"
        });
        found
    }

    fn session(&self, name: &str) -> Value {
        let list = self.get("/api/sessions");
        list.as_array().unwrap().iter().find(|s| s["name"] == name).cloned().unwrap_or(Value::Null)
    }

    fn screen(&self, session: &str) -> String {
        self.get(&format!("/api/sessions/peek?s={session}&lines=60"))["text"].as_str().unwrap_or("").to_string()
    }

    /// Wait for `text` on the screen of a session; on a timeout the screen is in the message.
    fn shows(&self, session: &str, text: &str) {
        let deadline = Instant::now() + Duration::from_secs(40);
        loop {
            let screen = self.screen(session);
            if screen.contains(text) {
                return;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {text:?} in {session}; its screen:\n{screen}\n(end of screen)");
            sleep(Duration::from_millis(100));
        }
    }

    fn send(&self, session: &str, text: &str) {
        self.post("/api/sessions/send", json!({ "s": session, "text": text, "enter": true }));
    }
}

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .current_dir(dir)
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"])
        .args(args)
        .output()
        .expect("git in PATH");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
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

    // "Show in folder": the page gets a ticket, and the shell the path, once.
    let file = scratch.home().join("a b.txt");
    fs::write(&file, "").unwrap();
    let api = Api { port, cookie: cookie.clone() };
    let ticket = api.post("/api/fs/reveal", json!({ "path": "a b.txt" }))["ticket"].as_str().unwrap().to_string();
    assert_eq!(plain(reveal::path_of(port, &ticket).unwrap()), plain(file.canonicalize().unwrap()));
    assert!(reveal::path_of(port, &ticket).is_err(), "a ticket works once");
    assert_ne!(api.try_post("/api/fs/reveal", json!({ "path": "no-such.txt" })).0, 200);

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

    assert!(kill_hard(old_pid));
    let events = poll_until(&mut sup, "the server to come back", |e| matches!(e, Event::ServerRestarted { .. }));
    // Killed by a signal there is no exit code; a process Windows terminates has one.
    assert!(matches!(events[0], Event::ServerExited { code } if cfg!(windows) || code.is_none()), "{events:?}");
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

    assert!(kill_hard(old_pid));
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
    let home = scratch.home();
    let mut client = HostClient::connect(&info, Duration::from_secs(2)).unwrap();
    client.call("create", json!({ "name": "gd-keep", "argv": idle_argv(), "cwd": home })).unwrap();
    drop(client);

    assert_eq!(sup.live_sessions().unwrap(), 1);
    assert_eq!(QuitPolicy::Ask.decide(1), QuitDecision::AskUser { sessions: 1 });
    let (server_pid, port) = (sup.server_pid().unwrap(), sup.port());
    let report = sup.shutdown(QuitMode::KeepAgents);
    assert!(report.server_clean);
    assert!(!report.host_stopped);
    assert_eq!(report.sessions_left, Some(1));
    assert!(!alive(server_pid) && alive(info.pid));

    let sup = Supervisor::start(scratch.config()).unwrap();
    assert_eq!(sup.host_origin(), HostOrigin::Adopted);
    assert_eq!(sup.host_pid(), info.pid);
    assert_eq!(sup.live_sessions().unwrap(), 1);
    assert_eq!(sup.port(), port, "where the hooks of the session that went on report");
    assert!(healthy(sup.port()));

    // Stop everything works on a host that is not our child.
    let report = sup.shutdown(QuitMode::StopAll);
    assert!(report.host_stopped);
    // Not `alive`: in this test the first supervisor lived in this very process, so the
    // dead host stays a zombie of ours and still takes signals.
    assert!(HostClient::connect(&info, Duration::from_secs(1)).is_err());
    assert!(!scratch.state().join("host.json").exists());
}

/// After an update whose session host speaks another protocol: the old one is asked to stop, in
/// its own protocol, and the new one takes its place. The old one is a stand-in here.
#[cfg(unix)]
#[test]
fn a_host_of_another_protocol_is_replaced() {
    let scratch = Scratch::new("foreign");
    let state = scratch.state();
    fs::create_dir_all(&state).unwrap();
    let endpoint = state.join("old.sock");
    let listener = std::os::unix::net::UnixListener::bind(&endpoint).unwrap();
    let info = json!({ "pid": 1, "endpoint": endpoint, "token": "t", "protocol": 99, "version": "9.0.0" });
    fs::write(state.join("host.json"), info.to_string()).unwrap();
    let written = state.join("host.json");
    let old = std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            loop {
                let mut len = [0u8; 4];
                if stream.read_exact(&mut len).is_err() {
                    break;
                }
                let mut body = vec![0u8; u32::from_le_bytes(len) as usize];
                stream.read_exact(&mut body).unwrap();
                let request: Value = serde_json::from_slice(&body).unwrap();
                let refused = request["m"] == "hello" && request["p"]["protocol"] != 99;
                let answer = if refused {
                    json!({ "id": request["id"], "ok": false, "e": { "code": "protocol", "message": "another protocol" } })
                } else {
                    json!({ "id": request["id"], "ok": true, "r": { "stopping": true } })
                };
                let answer = serde_json::to_vec(&answer).unwrap();
                stream.write_all(&(answer.len() as u32).to_le_bytes()).unwrap();
                stream.write_all(&answer).unwrap();
                if request["m"] == "shutdown" {
                    fs::remove_file(&written).unwrap();
                    return request["p"]["force"] == true;
                }
            }
        }
        false
    });
    let sup = Supervisor::start(scratch.config()).unwrap();
    assert!(old.join().unwrap(), "it was told to end its sessions");
    assert_eq!(sup.host_origin(), HostOrigin::Started);
    assert!(sup.shutdown(QuitMode::StopAll).host_stopped);
}

#[test]
fn a_server_that_cannot_start_leaves_nothing_running() {
    let scratch = Scratch::new("fail");
    let mut cfg = scratch.config();
    // Something that is not node and exits at once with an error: false(1), and on Windows
    // the host itself, which refuses the script's path as an argument.
    cfg.layout.node = if cfg!(windows) {
        cfg.layout.host_bin.clone()
    } else {
        find_in_path("false", std::env::var_os("PATH").as_deref()).expect("false(1)")
    };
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
    assert_eq!(get("GHOSTDEV_HOST_BIN"), Some(cfg.layout.host_bin.to_string_lossy().into_owned()));
    assert_eq!(get("GHOSTDEV_STATE_DIR"), Some(scratch.state().to_string_lossy().into_owned()));
    assert_eq!(get("GHOSTDEV_WEB_ROOT"), Some(cfg.layout.web_root.to_string_lossy().into_owned()));
    assert_eq!(get("GHOSTDEV_FILES_ROOT"), Some(scratch.home().to_string_lossy().into_owned()));
    assert_eq!(get("GHOSTDEV_DESKTOP_VERSION"), None, "only the application has a version to update");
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

/// What the window does after the start, through the same gateway: a workspace on a plain
/// folder with the user's shell, a project and a worktree workspace with an agent that
/// reports through Claude Code's hooks, a prompt given as an argument, and closing a session.
/// The agent is the tests' stand-in (`server/test/fake-agent.js`), started by the session host
/// like any agent; it runs the hook and status line commands of its settings file through
/// the system's shell, as Claude Code does.
#[test]
fn a_workspace_a_shell_and_an_agent_with_its_hooks_through_the_api() {
    let scratch = Scratch::new("work");
    let home = scratch.home();
    let (folder, repo) = (home.join("plain"), home.join("demo"));
    fs::create_dir_all(&folder).unwrap();
    fs::create_dir_all(&repo).unwrap();
    fs::write(repo.join("README.md"), "# demo\n").unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-q", "-m", "initial"]);

    let started = Instant::now();
    let sup = Supervisor::start(scratch.config()).unwrap();
    eprintln!("[stack] host and server ready after {} ms", started.elapsed().as_millis());
    let api = Api::enter(&sup);
    assert_eq!(api.get("/api/healthz")["ok"], true);
    assert_eq!(api.get("/api/sessions"), json!([]));
    assert_eq!(api.get("/api/stats")["tmuxSocket"], Value::Null, "the backend is the session host");

    // A folder, and the shell new terminals get: PowerShell on Windows, the login shell elsewhere.
    let made = api.post("/api/workspaces/create", json!({ "kind": "dir", "path": folder, "agent": "shell" }));
    let plain = api.ready(made["id"].as_str().unwrap());
    let shell = plain["sessions"][0].as_str().expect("a session in the workspace").to_string();
    // The typed line does not have the text that is waited for: only its result does.
    api.send(&shell, if cfg!(windows) { "echo \"gd-$(40+2)\"" } else { "echo gd-$((40+2))" });
    api.shows(&shell, "gd-42");
    // The ghostdev command in a terminal, through the launcher of bin/win. Not asked on Unix:
    // there the host's shell is a login shell whose profile decides what PATH is.
    if cfg!(windows) {
        api.send(&shell, "ghostdev status");
        api.shows(&shell, &format!("workspace {}", plain["id"].as_str().unwrap()));
    }

    // An agent that is told about its hooks, as Claude Code is, in a worktree of a project.
    let node = scratch.config().layout.node;
    let fake = repo_root().join("server").join("test").join("fake-agent.js");
    api.post(
        "/api/agents/save",
        json!({ "id": "claudish", "name": "Claudish", "command": node, "args": [fake, "--agent"], "detect": "claude-hooks" }),
    );
    let project = api.post("/api/projects/add", json!({ "path": repo }));
    let made = api.post("/api/workspaces/create", json!({ "projectId": project["id"], "name": "smoke", "agent": "claudish" }));
    let work = api.ready(made["id"].as_str().unwrap());
    assert_eq!(work["branch"], "smoke");
    let agent = work["sessions"][0].as_str().expect("a session in the workspace").to_string();
    api.shows(&agent, "fake agent ready");
    // No turn has run, so no http hook has been sent: what the server knows of this session it
    // knows from the two commands, ghostdev-hook (SessionStart) and ghostdev-statusline.
    let mut seen = Value::Null;
    until("the hook command and the status line command to reach the server", || {
        seen = api.session(&agent);
        seen["source"] == "hooks" && seen["state"] == "input" && !seen["usage"].is_null()
    });
    assert_eq!(seen["workspaceId"], work["id"], "{seen}");
    // A turn: typed into the agent, reported by its http hooks.
    api.send(&agent, "hello");
    api.shows(&agent, "done.");

    // A prompt as an argument, with what a command line could trip over.
    let prompt = "say \"hi\" & 100% of <it> | now!";
    let second = api.post("/api/workspaces/terminal", json!({ "id": work["id"], "agent": "claudish", "prompt": prompt }));
    let second = second["session"].as_str().unwrap().to_string();
    api.shows(&second, &format!("> {prompt}"));
    api.shows(&second, "done.");

    // Closing a session.
    api.post("/api/sessions/kill", json!({ "s": second }));
    until("the closed session to leave the list", || api.session(&second).is_null());
    assert!(!api.session(&agent).is_null() && !api.session(&shell).is_null());

    let report = sup.shutdown(QuitMode::StopAll);
    assert!(report.server_clean, "the server had to be killed");
    assert!(report.host_stopped);
}

/// An agent installed by npm is a batch file on Windows. The host starts it, its arguments
/// arrive, and a prompt cmd.exe would read as a command is refused before anything starts.
#[cfg(windows)]
#[test]
fn a_batch_file_agent_starts_and_an_unsafe_prompt_is_refused() {
    let scratch = Scratch::new("batch");
    let home = scratch.home();
    let folder = home.join("plain");
    fs::create_dir_all(&folder).unwrap();
    let node = scratch.config().layout.node;
    let fake = repo_root().join("server").join("test").join("fake-agent.js");
    let batch = home.join("agent.cmd");
    fs::write(&batch, format!("@\"{}\" \"{}\" --agent %*\r\n", node.display(), fake.display())).unwrap();

    let sup = Supervisor::start(scratch.config()).unwrap();
    let api = Api::enter(&sup);
    api.post("/api/agents/save", json!({ "id": "batch", "name": "Batch", "command": batch }));
    let made = api.post("/api/workspaces/create", json!({ "kind": "dir", "path": folder, "agent": "batch", "prompt": "two words" }));
    let work = api.ready(made["id"].as_str().unwrap());
    let session = work["sessions"][0].as_str().expect("a session in the workspace").to_string();
    api.shows(&session, "> two words");
    api.shows(&session, "done.");

    let (status, answer) = api.try_post("/api/workspaces/terminal", json!({ "id": work["id"], "agent": "batch", "prompt": "a&b" }));
    assert_eq!((status, answer["code"].as_str()), (400, Some("agent.batchArgument")), "{answer}");
    assert!(sup.shutdown(QuitMode::StopAll).host_stopped);
}
