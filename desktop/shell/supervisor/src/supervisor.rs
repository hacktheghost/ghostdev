use std::path::{Path, PathBuf};
use std::process::Child;
use std::thread::sleep;
use std::time::{Duration, Instant};

use ghostdev_proto::PROTOCOL;

use crate::children::{spawn_host, spawn_server};
use crate::control::{read_host_json, HostClient, HostInfo};
use crate::net::is_free;
use crate::state::{ensure_state_dir, enter_key, log_tail, InstanceLock};
use crate::{free_port, http_status, Backoff, Error, Layout, QuitMode, Result};

#[derive(Debug, Clone)]
pub struct Timeouts {
    /// For `host.json` to appear after the host is started.
    pub host_ready: Duration,
    /// For `/api/healthz` to answer 200 after the server is started.
    pub server_ready: Duration,
    /// For a child to exit after it was asked to, before it is killed.
    pub stop_grace: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Timeouts { host_ready: Duration::from_secs(10), server_ready: Duration::from_secs(15), stop_grace: Duration::from_secs(5) }
    }
}

#[derive(Debug, Clone)]
pub struct Config {
    pub layout: Layout,
    pub state_dir: PathBuf,
    /// Home directory given to the children instead of the user's. For tests.
    pub home: Option<PathBuf>,
    /// `GHOSTDEV_FILES_ROOT`; `None` leaves the server's default, the user's home.
    pub files_root: Option<PathBuf>,
    /// A fixed port; `None` takes the one of the last time, or a free one when that is in use.
    pub port: Option<u16>,
    /// The host's `--idle-exit`. Not 0 as in the dev script: a host left behind by
    /// "keep agents running" must go away by itself once its last session ends.
    pub host_idle_exit: u64,
    /// `GHOSTDEV_SHOW_PUBLIC_IP`. Off, as in the dev script: no request leaves the machine.
    pub show_public_ip: bool,
    /// `GHOSTDEV_PUSH`. Off, as in the dev script: the shell has native notifications.
    pub push: bool,
    /// The application's version, for the server's update check. `None`, as in most tests: no check.
    pub app_version: Option<String>,
    /// Which download a newer version would be: a key of the update manifest (docs/desktop-updates.md).
    pub package: &'static str,
    pub timeouts: Timeouts,
}

impl Config {
    pub fn new(layout: Layout, state_dir: PathBuf) -> Self {
        Config {
            layout,
            state_dir,
            home: None,
            files_root: None,
            port: None,
            host_idle_exit: 600,
            show_public_ip: false,
            push: false,
            app_version: None,
            package: "",
            timeouts: Timeouts::default(),
        }
    }
}

/// Whether this supervisor started the host or found one left running.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostOrigin {
    Started,
    Adopted,
}

/// How far `Supervisor::start_with` is: what it is about to wait for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Host,
    Server,
}

/// What `poll` saw. The shell reloads its window on `ServerRestarted` (the access
/// cookie died with the old server process) and shows the error page on `GaveUp`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    ServerExited { code: Option<i32> },
    ServerRestarted { url: String },
    HostExited,
    HostRestarted,
    GaveUp { what: &'static str, error: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShutdownReport {
    /// The server exited by itself after its stdin closed (it was not killed).
    pub server_clean: bool,
    /// The host is gone.
    pub host_stopped: bool,
    /// Sessions left running in the host; `None` when it could not be asked.
    pub sessions_left: Option<usize>,
}

/// Restart bookkeeping of one child.
#[derive(Debug)]
struct Restart {
    what: &'static str,
    backoff: Backoff,
    started: Instant,
    retry_at: Option<Instant>,
    gave_up: bool,
}

impl Restart {
    fn new(what: &'static str) -> Self {
        Restart { what, backoff: Backoff::default(), started: Instant::now(), retry_at: None, gave_up: false }
    }

    fn up(&mut self) {
        self.started = Instant::now();
        self.retry_at = None;
    }

    /// The child died, or a restart failed: schedule the next try or give up.
    fn down(&mut self, error: String, events: &mut Vec<Event>) {
        self.backoff.ran_for(self.started.elapsed());
        match self.backoff.next_delay() {
            Some(delay) => self.retry_at = Some(Instant::now() + delay),
            None => {
                self.retry_at = None;
                self.gave_up = true;
                events.push(Event::GaveUp { what: self.what, error });
            }
        }
        // A failed restart must not look like a long run at the next failure.
        self.started = Instant::now();
    }

    fn due(&self) -> bool {
        self.retry_at.is_some_and(|at| Instant::now() >= at)
    }
}

/// In the state directory: where the server listened the last time.
const PORT_FILE: &str = "desktop-port";
const POLL_STEP: Duration = Duration::from_millis(20);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(2);
/// How often a host this process did not start is asked whether it is still there.
const PROBE_EVERY: Duration = Duration::from_secs(2);

fn wait_exit(child: &mut Child, timeout: Duration) -> Option<std::process::ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if Instant::now() < deadline => sleep(POLL_STEP),
            _ => return None,
        }
    }
}

fn kill(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// The running stack: one host, one server, and the lock that says so.
pub struct Supervisor {
    cfg: Config,
    _lock: InstanceLock,
    host: Option<Child>,
    host_info: HostInfo,
    host_origin: HostOrigin,
    host_restart: Restart,
    host_probed: Instant,
    server: Option<Child>,
    server_restart: Restart,
    port: u16,
    enter_key: String,
}

impl Supervisor {
    /// What `scripts/dev-host-stack.sh` does: check the files, make the state directory,
    /// start the host and wait for `host.json`, start the server and wait for
    /// `/api/healthz`. Plus: refuse a second instance, and adopt a host that a previous
    /// run left alive. On failure nothing this call started is left running.
    pub fn start(cfg: Config) -> Result<Self> {
        Self::start_with(cfg, |_| {})
    }

    /// `start`, telling `on_step` what is being started, for a window that shows it.
    pub fn start_with(cfg: Config, on_step: impl Fn(Step)) -> Result<Self> {
        cfg.layout.check()?;
        ensure_state_dir(&cfg.state_dir)?;
        let lock = InstanceLock::acquire(&cfg.state_dir)?;
        if let Some(dir) = cfg.layout.host_bin.parent() {
            crate::update::remove_replaced(dir);
        }
        on_step(Step::Host);
        let (mut host, host_info, host_origin) = start_host(&cfg)?;
        on_step(Step::Server);
        match start_server(&cfg) {
            Ok((server, port, key)) => Ok(Supervisor {
                cfg,
                _lock: lock,
                host,
                host_info,
                host_origin,
                host_restart: Restart::new("session host"),
                host_probed: Instant::now(),
                server: Some(server),
                server_restart: Restart::new("server"),
                port,
                enter_key: key,
            }),
            Err(error) => {
                // A host found running has sessions that are not ours to end.
                if let Some(child) = host.as_mut() {
                    kill(child);
                }
                Err(error)
            }
        }
    }

    /// `http://127.0.0.1:<port>`.
    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// The address the window loads: it trades the one-time key for the access cookie.
    /// Good once per start of the server; `Event::ServerRestarted` carries the next one.
    pub fn url(&self) -> String {
        format!("{}/api/local/enter?k={}", self.origin(), self.enter_key)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn host_origin(&self) -> HostOrigin {
        self.host_origin
    }

    pub fn host_pid(&self) -> u32 {
        self.host_info.pid
    }

    pub fn server_pid(&self) -> Option<u32> {
        self.server.as_ref().map(Child::id)
    }

    pub fn state_dir(&self) -> &Path {
        &self.cfg.state_dir
    }

    /// The end of `logs/server.log`, for the error page.
    pub fn server_log_tail(&self) -> String {
        log_tail(&self.cfg.state_dir.join("logs").join("server.log"), 8192)
    }

    /// Sessions alive in the host: what Quit asks about (`QuitPolicy::decide`).
    pub fn live_sessions(&self) -> Result<usize> {
        HostClient::connect(&self.host_info, CONTROL_TIMEOUT)?.sessions()
    }

    /// Look at both children once and restart what is due. Call it every few hundred
    /// milliseconds from one thread; a restart blocks for as long as the child takes
    /// to become ready (at most the timeouts of `Config`).
    pub fn poll(&mut self) -> Vec<Event> {
        let mut events = Vec::new();
        self.poll_host(&mut events);
        self.poll_server(&mut events);
        events
    }

    fn host_alive(&mut self) -> bool {
        if let Some(child) = self.host.as_mut() {
            return matches!(child.try_wait(), Ok(None));
        }
        if self.host_probed.elapsed() < PROBE_EVERY {
            return true;
        }
        self.host_probed = Instant::now();
        HostClient::connect(&self.host_info, CONTROL_TIMEOUT).is_ok()
    }

    fn poll_host(&mut self, events: &mut Vec<Event>) {
        if self.host_restart.gave_up {
            return;
        }
        if self.host_restart.retry_at.is_none() {
            if !self.host_alive() {
                self.host = None;
                events.push(Event::HostExited);
                self.host_restart.down("the session host exited".into(), events);
            }
            return;
        }
        if !self.host_restart.due() {
            return;
        }
        // The server is not restarted: its host driver reads host.json again when
        // its connection drops (docs/configuration.md, GHOSTDEV_HOST_TOKEN_FILE).
        match start_host(&self.cfg) {
            Ok((child, info, origin)) => {
                (self.host, self.host_info, self.host_origin) = (child, info, origin);
                self.host_probed = Instant::now();
                self.host_restart.up();
                events.push(Event::HostRestarted);
            }
            Err(error) => self.host_restart.down(error.to_string(), events),
        }
    }

    fn poll_server(&mut self, events: &mut Vec<Event>) {
        if self.server_restart.gave_up {
            return;
        }
        if let Some(child) = self.server.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                self.server = None;
                events.push(Event::ServerExited { code: status.code() });
                self.server_restart.down(format!("the server exited ({status})"), events);
            }
            return;
        }
        if !self.server_restart.due() {
            return;
        }
        match start_server(&self.cfg) {
            Ok((child, port, key)) => {
                (self.server, self.port, self.enter_key) = (Some(child), port, key);
                self.server_restart.up();
                events.push(Event::ServerRestarted { url: self.url() });
            }
            Err(error) => self.server_restart.down(error.to_string(), events),
        }
    }

    /// Stop in order: the server first, so that nothing talks to the host while it
    /// goes; then the host, or not, as `mode` says. The instance lock goes last.
    pub fn shutdown(mut self, mode: QuitMode) -> ShutdownReport {
        let grace = self.cfg.timeouts.stop_grace;
        let mut server_clean = true;
        if let Some(mut child) = self.server.take() {
            drop(child.stdin.take()); // GHOSTDEV_STOP_ON_STDIN
            if wait_exit(&mut child, grace).is_none() {
                server_clean = false;
                kill(&mut child);
            }
        }

        let mut client = HostClient::connect(&self.host_info, CONTROL_TIMEOUT).ok();
        let mut report = ShutdownReport { server_clean, host_stopped: client.is_none(), sessions_left: None };
        match mode {
            QuitMode::KeepAgents => {
                report.sessions_left = client.as_mut().and_then(|c| c.sessions().ok());
                // Dropping the handle leaves the process alone.
                self.host = None;
            }
            QuitMode::StopAll => {
                let asked = client.as_mut().is_some_and(|c| c.shutdown(true).is_ok());
                drop(client);
                report.host_stopped = match self.host.take() {
                    Some(mut child) => {
                        if !asked || wait_exit(&mut child, grace).is_none() {
                            kill(&mut child);
                        }
                        true
                    }
                    // An adopted host is not a child: it is gone when host.json is.
                    None => {
                        let deadline = Instant::now() + grace;
                        let path = self.cfg.state_dir.join("host.json");
                        while asked && path.exists() && Instant::now() < deadline {
                            sleep(POLL_STEP);
                        }
                        !path.exists()
                    }
                };
                report.sessions_left = report.host_stopped.then_some(0);
            }
        }
        report
    }
}

impl Drop for Supervisor {
    /// Reached without `shutdown` only when the shell unwinds. The server would stop by
    /// itself when its stdin closes; killing it here just does not wait for that.
    /// The host is left alone, as in `QuitMode::KeepAgents`: sessions survive a crash.
    fn drop(&mut self) {
        if let Some(child) = self.server.as_mut() {
            kill(child);
        }
    }
}

/// A host of a version that speaks another protocol, left by an update: nothing of this version
/// can use its sessions, and it would keep the new host from starting. The user was told before
/// updating that they end (`sessions` of `GET /desktop/update`); the server offers to resume them.
fn end_foreign_host(cfg: &Config) {
    let Ok(info) = read_host_json(&cfg.state_dir) else { return };
    if info.protocol == PROTOCOL {
        return;
    }
    let Ok(mut client) = HostClient::connect_as(&info, info.protocol, CONTROL_TIMEOUT) else { return };
    let _ = client.shutdown(true);
    let deadline = Instant::now() + cfg.timeouts.stop_grace;
    while cfg.state_dir.join("host.json").exists() && Instant::now() < deadline {
        sleep(POLL_STEP);
    }
}

/// Adopt the host `host.json` points at when it answers `hello`; otherwise start one
/// and wait until the `host.json` it writes (its pid in it) is there and it answers.
fn start_host(cfg: &Config) -> Result<(Option<Child>, HostInfo, HostOrigin)> {
    let adopt = || read_host_json(&cfg.state_dir).ok().filter(|info| HostClient::connect(info, CONTROL_TIMEOUT).is_ok());
    if let Some(info) = adopt() {
        return Ok((None, info, HostOrigin::Adopted));
    }
    end_foreign_host(cfg);
    let mut child = spawn_host(cfg)?;
    let deadline = Instant::now() + cfg.timeouts.host_ready;
    let log = || log_tail(&cfg.state_dir.join("logs").join("host.log"), 2048);
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            // Exit status 3: another host answers on the socket. It won the race.
            if status.code() == Some(3) {
                if let Some(info) = adopt() {
                    return Ok((None, info, HostOrigin::Adopted));
                }
            }
            return Err(Error::Host(format!("exited before it was ready ({status})\n{}", log())));
        }
        if let Some(info) = read_host_json(&cfg.state_dir).ok().filter(|info| info.pid == child.id()) {
            if HostClient::connect(&info, CONTROL_TIMEOUT).is_ok() {
                return Ok((Some(child), info, HostOrigin::Started));
            }
        }
        if Instant::now() >= deadline {
            kill(&mut child);
            return Err(Error::Host(format!("timed out waiting for host.json\n{}", log())));
        }
        sleep(POLL_STEP);
    }
}

/// The port of the last time, while nobody else has it: sessions that went on without the window,
/// as during an update, were told the server's address when they started and report there.
fn last_port(cfg: &Config) -> Option<u16> {
    let text = std::fs::read_to_string(cfg.state_dir.join(PORT_FILE)).ok()?;
    text.trim().parse().ok().filter(|port| *port >= 1024 && is_free(*port))
}

/// Start the server on a free port with a fresh enter key and wait for `/api/healthz`.
/// A free port can be taken between the choice and the bind: with no fixed port, a
/// server that exits early is tried again on another port, three times in all.
fn start_server(cfg: &Config) -> Result<(Child, u16, String)> {
    let tries = if cfg.port.is_some() { 1 } else { 3 };
    let mut last = Error::Server("not started".into());
    for attempt in 0..tries {
        let port = match cfg.port.or_else(|| last_port(cfg).filter(|_| attempt == 0)) {
            Some(port) => port,
            None => free_port().map_err(|e| Error::io("cannot find a free loopback port", e))?,
        };
        let key = enter_key().map_err(|e| Error::io("cannot generate the enter key", e))?;
        let mut child = spawn_server(cfg, port, &key)?;
        let deadline = Instant::now() + cfg.timeouts.server_ready;
        let log = || log_tail(&cfg.state_dir.join("logs").join("server.log"), 2048);
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                last = Error::Server(format!("exited before it was healthy ({status})\n{}", log()));
                break;
            }
            if matches!(http_status(port, "/api/healthz", Duration::from_millis(500)), Ok(200)) {
                let _ = std::fs::write(cfg.state_dir.join(PORT_FILE), port.to_string());
                return Ok((child, port, key));
            }
            if Instant::now() >= deadline {
                kill(&mut child);
                return Err(Error::Server(format!("timed out waiting for /api/healthz on port {port}\n{}", log())));
            }
            sleep(POLL_STEP);
        }
    }
    Err(last)
}
