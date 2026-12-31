//! The sessions of this host and the methods of the control protocol (ADR section 5.3).
//! Nothing here knows about workspaces, agents or git: that is the server's business.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use ghostdev_proto::{m, ErrorBody, ErrorCode, Event, PROTOCOL};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::sync::{broadcast, Notify};

use crate::keys;
use crate::pty::Command;
use crate::session::{Session, Spec, Work, DEFAULT_SIZE};
use crate::stages::{self, Plan};
use crate::ticket::{self, Tickets};

type Reply = Result<Value, ErrorBody>;

fn err(code: ErrorCode, message: impl Into<String>) -> ErrorBody {
    ErrorBody::new(code, message)
}

fn not_found() -> ErrorBody {
    err(ErrorCode::NotFound, "no such session")
}

fn params<T: DeserializeOwned>(p: Value) -> Result<T, ErrorBody> {
    let p = if p.is_null() { json!({}) } else { p };
    serde_json::from_value(p).map_err(|e| err(ErrorCode::BadRequest, format!("invalid parameters: {e}")))
}

fn reply<T: serde::Serialize>(value: T) -> Reply {
    serde_json::to_value(value).map_err(|e| err(ErrorCode::Internal, e.to_string()))
}

/// `SESS_RE` of `server/lib/tmux.js`: `^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$`.
pub fn valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=41).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn checked(name: &str) -> Result<&str, ErrorBody> {
    if valid_name(name) {
        Ok(name)
    } else {
        Err(err(ErrorCode::BadName, "invalid session name"))
    }
}

/// Text limits of `send` and `type`, the same the server applies.
const MAX_TEXT: usize = 4096;
const MAX_KEYS: usize = 64;

pub struct Host {
    pub token: String,
    pub ws_port: u16,
    pub tickets: Tickets,
    pub defaults: Mutex<m::SetDefaults>,
    /// Control connections that said hello, and terminal clients: the host is idle at zero.
    pub connections: AtomicUsize,
    pub terminals: AtomicUsize,
    /// Notified by `shutdown`.
    pub stop: Notify,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    next_pane: AtomicU64,
    events: broadcast::Sender<Event>,
}

impl Host {
    pub fn new(token: String, ws_port: u16) -> Arc<Host> {
        Arc::new(Host {
            token,
            ws_port,
            tickets: Tickets::default(),
            defaults: Mutex::new(m::SetDefaults::default()),
            connections: AtomicUsize::new(0),
            terminals: AtomicUsize::new(0),
            stop: Notify::new(),
            sessions: Mutex::new(HashMap::new()),
            next_pane: AtomicU64::new(1),
            events: broadcast::channel(256).0,
        })
    }

    fn sessions(&self) -> MutexGuard<'_, HashMap<String, Arc<Session>>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.events.subscribe()
    }

    pub fn emit(&self, ev: &str, p: Value) {
        let _ = self.events.send(Event { ev: ev.to_string(), p });
    }

    pub fn changed(&self) {
        self.emit("changed", json!({}));
    }

    pub fn get(&self, name: &str) -> Option<Arc<Session>> {
        self.sessions().get(name).cloned()
    }

    fn by_pane(&self, pane: &str) -> Option<Arc<Session>> {
        self.sessions().values().find(|s| s.pane == pane).cloned()
    }

    fn all(&self) -> Vec<Arc<Session>> {
        let mut all: Vec<_> = self.sessions().values().cloned().collect();
        all.sort_by_key(|s| s.pane[1..].parse::<u64>().unwrap_or(0));
        all
    }

    pub fn busy(&self) -> bool {
        !self.sessions().is_empty() || self.connections.load(Ordering::SeqCst) > 0 || self.terminals.load(Ordering::SeqCst) > 0
    }

    /// Starts a session. Blocking (it opens a terminal and starts a process): call it from
    /// `spawn_blocking`. The name stays reserved while the session starts.
    pub fn create(self: &Arc<Self>, name: &str, work: Work, size: (u16, u16)) -> Result<Arc<Session>, ErrorBody> {
        checked(name)?;
        let mut sessions = self.sessions();
        if sessions.contains_key(name) {
            return Err(err(ErrorCode::Exists, "session already exists"));
        }
        let pane = format!("%{}", self.next_pane.fetch_add(1, Ordering::SeqCst));
        let host = Arc::downgrade(self);
        let spec = Spec { name: name.to_string(), pane, cols: size.0, rows: size.1, work };
        let session = Session::start(spec, move |session, code| {
            let Some(host) = host.upgrade() else { return };
            // The name is read under the lock `rename` holds. Only this very session counts:
            // one whose command never started was never listed, and says nothing.
            let mut sessions = host.sessions();
            let name = session.name();
            if !sessions.get(&name).is_some_and(|s| Arc::ptr_eq(s, session)) {
                return;
            }
            sessions.remove(&name);
            drop(sessions);
            host.emit("exit", json!(m::Exit { name, pane: session.pane.clone(), code }));
            host.changed();
        })
        .map_err(|e| err(ErrorCode::SpawnFailed, e.to_string()))?;
        sessions.insert(name.to_string(), session.clone());
        drop(sessions);
        self.changed();
        Ok(session)
    }

    /// The session a terminal client asked for by name, created with the default shell when
    /// it does not exist. Blocking, like [`Host::create`].
    pub fn open_shell(self: &Arc<Self>, name: &str, shell: Option<&str>) -> Result<Arc<Session>, ErrorBody> {
        if let Some(session) = self.get(name) {
            return Ok(session);
        }
        let defaults = self.defaults.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let mut env = stages::base_env();
        let chosen = shell.and_then(|id| defaults.shells.get(id)).filter(|s| !s.argv.is_empty());
        let argv = match chosen {
            Some(spec) => {
                stages::merge(&mut env, spec.env.clone());
                spec.argv.clone()
            }
            None if !defaults.shell_argv.is_empty() => {
                stages::merge(&mut env, defaults.shell_env.clone());
                defaults.shell_argv.clone()
            }
            None => stages::default_shell(&env),
        };
        let cwd = defaults.cwd.map(PathBuf::from).filter(|d| d.is_dir()).unwrap_or_else(|| stages::home(&env));
        let cmd = Command { argv, cwd, env, ..Default::default() };
        match self.create(name, Work::Command(cmd), DEFAULT_SIZE) {
            // Two clients asked for the same new session at once.
            Err(e) if e.code == ErrorCode::Exists => self.get(name).ok_or(e),
            other => other,
        }
    }

    /// Ends every session. Blocking.
    pub fn kill_all(&self) {
        for session in self.all() {
            session.kill();
        }
    }

    /// One request of the control protocol, after `hello`.
    pub async fn call(self: &Arc<Self>, method: &str, p: Value) -> Reply {
        match method {
            "hello" => reply(self.hello()),
            "list" => {
                let host = self.clone();
                let sessions = blocking(move || host.all().iter().map(|s| s.info()).collect()).await?;
                reply(m::ListResult { sessions })
            }
            "has" => {
                let p: m::Name = params(p)?;
                reply(m::HasResult { exists: self.get(checked(&p.name)?).is_some() })
            }
            "create" => {
                let p: m::Create = params(p)?;
                checked(&p.name)?;
                if p.argv.is_empty() || p.argv[0].is_empty() {
                    return Err(err(ErrorCode::BadRequest, "argv is empty"));
                }
                let mut env = stages::base_env();
                stages::merge(&mut env, p.env);
                let cmd = Command { argv: p.argv, cwd: PathBuf::from(p.cwd), env, ..Default::default() };
                let size = (p.cols.unwrap_or(DEFAULT_SIZE.0), p.rows.unwrap_or(DEFAULT_SIZE.1));
                let host = self.clone();
                let session = blocking(move || host.create(&p.name, Work::Command(cmd), size)).await??;
                reply(m::PaneResult { pane: session.pane.clone() })
            }
            "launch" => {
                let p: m::Launch = params(p)?;
                checked(&p.name)?;
                let mut env = stages::base_env();
                stages::merge(&mut env, p.env);
                let (shell, shell_env) = {
                    let defaults = self.defaults.lock().unwrap_or_else(|e| e.into_inner());
                    if defaults.shell_argv.is_empty() {
                        (stages::default_shell(&env), stages::Env::new())
                    } else {
                        (defaults.shell_argv.clone(), defaults.shell_env.clone())
                    }
                };
                let host = self.clone();
                let session = blocking(move || {
                    let plan = Plan::load(Path::new(&p.dir), env, Path::new(&p.cwd), shell, shell_env);
                    host.create(&p.name, Work::Launch(Box::new(plan)), DEFAULT_SIZE)
                })
                .await??;
                reply(m::PaneResult { pane: session.pane.clone() })
            }
            "capture" => {
                let p: m::Capture = params(p)?;
                let mut screens = BTreeMap::new();
                for pane in p.panes {
                    if let Some(session) = self.by_pane(&pane) {
                        screens.insert(pane, session.capture(p.styled));
                    }
                }
                reply(m::CaptureResult { screens })
            }
            "peek" => {
                let p: m::Peek = params(p)?;
                let session = self.get(checked(&p.name)?).ok_or_else(not_found)?;
                let lines = p.lines.filter(|n| *n > 0).unwrap_or(40).min(200) as usize;
                reply(m::PeekResult { text: session.tail(lines) })
            }
            "send" => {
                let p: m::Send = params(p)?;
                self.send(p).await?;
                Ok(json!({}))
            }
            "type" => {
                let p: m::Type = params(p)?;
                check_text(&p.text)?;
                let session = self.by_pane(&p.pane).ok_or_else(not_found)?;
                let _turn = session.typing.lock().await;
                let mut typed = session.write(insert(&session, &p.text, false));
                tokio::time::sleep(Duration::from_millis(if p.text.chars().count() > 500 { 400 } else { 150 })).await;
                typed = typed && session.write(b"\r".to_vec());
                reply(m::TypeResult { typed })
            }
            "rename" => {
                let p: m::Rename = params(p)?;
                checked(&p.name)?;
                checked(&p.to)?;
                let to = p.to.replace('.', "_"); // the rule of the tmux driver, kept for both
                let mut sessions = self.sessions();
                if !sessions.contains_key(&p.name) {
                    return Err(not_found());
                }
                if to != p.name {
                    if sessions.contains_key(&to) {
                        return Err(err(ErrorCode::Exists, "session already exists"));
                    }
                    if let Some(session) = sessions.remove(&p.name) {
                        session.set_name(&to);
                        sessions.insert(to.clone(), session);
                    }
                    drop(sessions);
                    self.changed();
                }
                reply(m::RenameResult { name: to })
            }
            "kill" => {
                let p: m::Name = params(p)?;
                let session = self.get(checked(&p.name)?).ok_or_else(not_found)?;
                let victim = session.clone();
                blocking(move || victim.kill()).await?;
                if !session.wait_ended(Duration::from_secs(5)).await {
                    return Err(err(ErrorCode::Internal, "the session did not end"));
                }
                Ok(json!({}))
            }
            "tree" => {
                let host = self.clone();
                let tree: m::TreeResult = blocking(move || {
                    let all = crate::tree::Snapshot::take();
                    host.all().iter().map(|s| (s.name(), s.processes_in(&all))).collect()
                })
                .await?;
                reply(tree)
            }
            "ports" => {
                let p: m::Name = params(p)?;
                let session = self.get(checked(&p.name)?).ok_or_else(not_found)?;
                reply(blocking(move || session.ports()).await?)
            }
            "ticket" => {
                let p: m::Ticket = params(p)?;
                if p.origins.is_empty() {
                    return Err(err(ErrorCode::BadRequest, "origins is empty"));
                }
                let ticket = self.tickets.issue(p.origins).map_err(|e| err(ErrorCode::Internal, e.to_string()))?;
                reply(m::TicketResult { ticket, url: format!("ws://127.0.0.1:{}/attach", self.ws_port), ttl: ticket::TTL.as_secs() })
            }
            "setDefaults" => {
                let p: m::SetDefaults = params(p)?;
                *self.defaults.lock().unwrap_or_else(|e| e.into_inner()) = p;
                Ok(json!({}))
            }
            "shutdown" => {
                let p: m::Shutdown = params(p)?;
                let sessions = self.sessions().len();
                let stopping = p.force || sessions == 0;
                if stopping {
                    self.stop.notify_one();
                }
                reply(m::ShutdownResult { stopping, sessions })
            }
            other => Err(err(ErrorCode::BadRequest, format!("unknown method {other}"))),
        }
    }

    pub fn hello(&self) -> m::HelloResult {
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            other => other,
        };
        m::HelloResult { protocol: PROTOCOL, version: env!("CARGO_PKG_VERSION").into(), ws_port: self.ws_port, platform: platform.into() }
    }

    /// Text, then keys, then Enter, with the pause `server/lib/tmux.js` uses before Enter: an
    /// Enter glued to the text is taken as part of a paste by TUIs such as Claude Code.
    async fn send(&self, p: m::Send) -> Result<(), ErrorBody> {
        let session = self.get(checked(&p.name)?).ok_or_else(not_found)?;
        let text = p.text.unwrap_or_default();
        check_text(&text)?;
        let names = p.keys.unwrap_or_default();
        if names.len() > MAX_KEYS {
            return Err(err(ErrorCode::BadRequest, "too many keys"));
        }
        let _turn = session.typing.lock().await;
        let modes = session.modes();
        let mut bytes = Vec::new();
        for name in &names {
            bytes.extend(keys::encode(name, modes).ok_or_else(|| err(ErrorCode::BadRequest, format!("key not allowed: {name}")))?);
        }
        let mut alive = true;
        if !text.is_empty() {
            alive &= session.write(insert(&session, &text, p.paste));
        }
        if !bytes.is_empty() {
            alive &= session.write(bytes);
        }
        if p.enter {
            if !text.is_empty() {
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
            alive &= session.write(b"\r".to_vec());
        }
        if alive {
            Ok(())
        } else {
            Err(not_found())
        }
    }
}

fn check_text(text: &str) -> Result<(), ErrorBody> {
    if text.chars().count() > MAX_TEXT || text.contains('\0') {
        return Err(err(ErrorCode::BadRequest, "invalid text"));
    }
    Ok(())
}

/// The bytes that put `text` into a terminal without pressing Enter. One line is typed as it
/// is. Several lines, or `paste`, go in as one paste, bracketed when the program asked for
/// that: typed, every line break would arrive as Enter and run the line before it.
fn insert(session: &Session, text: &str, paste: bool) -> Vec<u8> {
    if !paste && !text.contains(['\r', '\n']) {
        text.as_bytes().to_vec()
    } else {
        keys::paste(text, session.modes())
    }
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, ErrorBody> {
    tokio::task::spawn_blocking(work).await.map_err(|e| err(ErrorCode::Internal, e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        for good in ["a", "gw-abc_1.2", "0", &"x".repeat(41)] {
            assert!(valid_name(good), "{good}");
        }
        for bad in ["", "-a", ".a", "_a", "a b", "a/b", "a:b", "ñ", &"x".repeat(42), "a\n"] {
            assert!(!valid_name(bad), "{bad:?}");
        }
    }
}
