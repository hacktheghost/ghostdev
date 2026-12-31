//! A host process and a minimal client for it: what `server/lib/host-driver.js` does, in
//! Rust. The integration tests talk to the real binary over its control channel (a socket on
//! Unix, a named pipe on Windows) and its websocket.
#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use ghostdev_proto::{read_frame, write_frame, ErrorBody, Event, Incoming, Request, PROTOCOL};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

pub const ORIGIN: &str = "http://127.0.0.1:4000";
/// Windows gets longer: a first PowerShell on a cold machine takes seconds.
pub const LIMIT: Duration = Duration::from_secs(if cfg!(windows) { 40 } else { 15 });

pub trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

/// Opens the control channel of a host, without saying hello.
#[cfg(unix)]
pub async fn open_control(endpoint: &str) -> std::io::Result<Box<dyn Stream>> {
    Ok(Box::new(tokio::net::UnixStream::connect(endpoint).await?))
}

/// Opens the control channel of a host, without saying hello. Between two clients the pipe
/// has no free instance for a moment (ERROR_PIPE_BUSY): tried again, as Node does.
#[cfg(windows)]
pub async fn open_control(endpoint: &str) -> std::io::Result<Box<dyn Stream>> {
    const PIPE_BUSY: i32 = 231;
    let end = tokio::time::Instant::now() + LIMIT;
    loop {
        match tokio::net::windows::named_pipe::ClientOptions::new().open(endpoint) {
            Ok(pipe) => return Ok(Box::new(pipe)),
            Err(e) if e.raw_os_error() == Some(PIPE_BUSY) && tokio::time::Instant::now() < end => {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

/// Whether a process is still running.
#[cfg(unix)]
pub fn alive(pid: u64) -> bool {
    // A zombie still has a directory; its state says it is gone.
    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| !s.rsplit(')').next().unwrap_or("").trim_start().starts_with('Z'))
}

/// Whether a process is still running: `tasklist` prints a row with its pid, or a notice.
#[cfg(windows)]
pub fn alive(pid: u64) -> bool {
    let out =
        std::process::Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"]).output().expect("tasklist");
    String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
}

/// Commands that do the same thing with what each platform has.
pub mod command {
    fn argv(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|part| part.to_string()).collect()
    }

    /// Prints `bye` and exits with `code`.
    pub fn exits(code: i32) -> Vec<String> {
        if cfg!(windows) {
            argv(&["cmd.exe", "/d", "/c", &format!("echo bye& exit {code}")])
        } else {
            argv(&["sh", "-c", &format!("echo bye; exit {code}")])
        }
    }

    /// Stays until it is killed. The name the session listing shows for it is [`WAITS`].
    pub fn waits() -> Vec<String> {
        if cfg!(windows) {
            argv(&["cmd.exe", "/d"])
        } else {
            argv(&["cat"])
        }
    }

    pub const WAITS: &str = if cfg!(windows) { "cmd.exe" } else { "cat" };

    /// Prints `up` and stays, with a child process of its own ([`CHILD`]) that stays too.
    pub fn stays_with_a_child() -> Vec<String> {
        if cfg!(windows) {
            argv(&["cmd.exe", "/d", "/c", "echo up& ping -n 600 127.0.0.1 >nul"])
        } else {
            argv(&["sh", "-c", "sleep 300 & echo up; cat"])
        }
    }

    pub const CHILD: &str = if cfg!(windows) { "ping.exe" } else { "sleep" };
}

pub type Ws = WebSocketStream<TcpStream>;
pub type WsError = tokio_tungstenite::tungstenite::Error;

/// A `ghostdev-host` with its own state directory, killed and cleaned up on drop.
pub struct HostProcess {
    pub child: std::process::Child,
    pub dir: PathBuf,
    pub token: String,
    /// `endpoint` of `host.json`: the path of the socket, or the name of the pipe.
    pub endpoint: String,
}

impl HostProcess {
    pub async fn start(name: &str) -> HostProcess {
        Self::start_with(name, &["--idle-exit", "0"]).await
    }

    pub async fn start_with(name: &str, args: &[&str]) -> HostProcess {
        let dir = std::env::temp_dir().join(format!("gd-host-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let child = Self::spawn(&dir, args);
        let file = dir.join("host.json");
        let json = eventually(|| std::fs::read_to_string(&file).ok()).await;
        let info: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(info["pid"], child.id());
        assert_eq!(info["protocol"], PROTOCOL);
        let endpoint = info["endpoint"].as_str().unwrap().to_string();
        #[cfg(unix)]
        assert_eq!(endpoint, dir.join("host.sock").to_str().unwrap());
        #[cfg(windows)]
        assert!(endpoint.starts_with(r"\\.\pipe\ghostdev-host-"), "{endpoint}");
        HostProcess { child, token: info["token"].as_str().unwrap().to_string(), dir, endpoint }
    }

    pub fn spawn(dir: &Path, args: &[&str]) -> std::process::Child {
        std::process::Command::new(env!("CARGO_BIN_EXE_ghostdev-host"))
            .arg("--state-dir")
            .arg(dir)
            .args(args)
            .env("GHOSTDEV_BASIC_AUTH", "user:secret")
            .env("GD_FROM_HOST", "inherited")
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("start ghostdev-host")
    }

    /// Whether nothing listens on the control channel any more.
    pub async fn control_is_gone(&self) -> bool {
        #[cfg(unix)]
        return !Path::new(&self.endpoint).exists();
        #[cfg(windows)]
        return open_control(&self.endpoint).await.is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
    }

    pub async fn client(&self) -> Client {
        let mut client = Client::open(&self.endpoint).await;
        let hello = client.call("hello", json!({"token": self.token, "protocol": PROTOCOL})).await.expect("hello");
        client.ws_port = hello["wsPort"].as_u64().unwrap() as u16;
        client
    }
}

impl Drop for HostProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// One control connection.
pub struct Client {
    stream: Box<dyn Stream>,
    next_id: u64,
    /// Events received and not yet asked for.
    pub events: Vec<Event>,
    pub ws_port: u16,
}

impl Client {
    /// Connects without saying hello.
    pub async fn open(endpoint: &str) -> Client {
        Client { stream: open_control(endpoint).await.expect("connect"), next_id: 1, events: Vec::new(), ws_port: 0 }
    }

    /// The next message of the host; `None` when it closed the connection.
    pub async fn next(&mut self) -> Option<Incoming> {
        let frame = tokio::time::timeout(LIMIT, read_frame(&mut self.stream)).await.expect("the host is silent").ok()??;
        Some(serde_json::from_slice(&frame).expect("a response or an event"))
    }

    pub async fn send(&mut self, m: &str, p: Value) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        let request = Request { id, m: m.to_string(), p };
        write_frame(&mut self.stream, &serde_json::to_vec(&request).unwrap()).await.expect("write");
        id
    }

    /// One request and its response. Events that arrive in between are kept for `event`.
    pub async fn call(&mut self, m: &str, p: Value) -> Result<Value, ErrorBody> {
        let id = self.send(m, p).await;
        loop {
            match self.next().await.expect("connection closed before the response") {
                Incoming::Response(r) if r.id == id => {
                    return if r.ok { Ok(r.r.unwrap_or(Value::Null)) } else { Err(r.e.expect("error body")) }
                }
                Incoming::Response(r) => panic!("response to unknown request {}", r.id),
                Incoming::Event(e) => self.events.push(e),
            }
        }
    }

    /// The next event with this name that matches, from those already seen or still to come.
    pub async fn event(&mut self, name: &str, matches: impl Fn(&Value) -> bool) -> Value {
        loop {
            if let Some(at) = self.events.iter().position(|e| e.ev == name && matches(&e.p)) {
                return self.events.remove(at).p;
            }
            match self.next().await.expect("connection closed before the event") {
                Incoming::Event(e) => self.events.push(e),
                Incoming::Response(r) => panic!("unexpected response {}", r.id),
            }
        }
    }

    pub async fn create<S: AsRef<str>>(&mut self, name: &str, argv: &[S]) -> String {
        let argv: Vec<&str> = argv.iter().map(AsRef::as_ref).collect();
        let p = json!({"name": name, "argv": argv, "cwd": std::env::temp_dir(), "env": {"PS1": "$ ", "ENV": "", "HISTFILE": ""}});
        self.call("create", p).await.expect("create")["pane"].as_str().unwrap().to_string()
    }

    pub async fn screen(&mut self, pane: &str, styled: bool) -> String {
        let r = self.call("capture", json!({"panes": [pane], "styled": styled})).await.unwrap();
        r["screens"][pane].as_str().unwrap_or("").to_string()
    }

    /// Polls the plain screen until it matches.
    pub async fn screen_with(&mut self, pane: &str, what: impl Fn(&str) -> bool) -> String {
        let end = tokio::time::Instant::now() + LIMIT;
        loop {
            let screen = self.screen(pane, false).await;
            if what(&screen) {
                return screen;
            }
            assert!(tokio::time::Instant::now() < end, "the screen never matched:\n{screen}");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }

    pub async fn has(&mut self, name: &str) -> bool {
        self.call("has", json!({"name": name})).await.unwrap()["exists"].as_bool().unwrap()
    }

    pub async fn session(&mut self, name: &str) -> Option<Value> {
        let list = self.call("list", json!({})).await.unwrap();
        list["sessions"].as_array().unwrap().iter().find(|s| s["name"] == name).cloned()
    }

    /// Polls the listing until the session matches.
    pub async fn session_with(&mut self, name: &str, what: impl Fn(&Value) -> bool) -> Value {
        let end = tokio::time::Instant::now() + LIMIT;
        loop {
            let session = self.session(name).await.expect("the session");
            if what(&session) {
                return session;
            }
            assert!(tokio::time::Instant::now() < end, "the session never matched: {session}");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }

    /// A frame with any content.
    pub async fn raw(&mut self, body: &[u8]) {
        write_frame(&mut self.stream, body).await.expect("write");
    }

    pub async fn ticket(&mut self) -> String {
        let r = self.call("ticket", json!({"origins": [ORIGIN]})).await.unwrap();
        assert_eq!(r["url"], format!("ws://127.0.0.1:{}/attach", self.ws_port));
        assert_eq!(r["ttl"], 60);
        r["ticket"].as_str().unwrap().to_string()
    }

    /// A terminal client on `name`, as the page does it: ticket, websocket, size first.
    pub async fn attach(&mut self, name: &str, size: (u16, u16)) -> Ws {
        let ticket = self.ticket().await;
        let mut ws = connect(self.ws_port, &format!("arg={name}&t={ticket}"), Some(ORIGIN)).await.expect("attach");
        ws.send(Message::text(json!({"columns": size.0, "rows": size.1}).to_string())).await.unwrap();
        ws
    }
}

/// Polls until the closure gives a value.
pub async fn eventually<T>(mut check: impl FnMut() -> Option<T>) -> T {
    let end = tokio::time::Instant::now() + LIMIT;
    loop {
        if let Some(value) = check() {
            return value;
        }
        assert!(tokio::time::Instant::now() < end, "timed out");
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

/// The websocket handshake of a terminal page.
pub async fn connect(port: u16, query: &str, origin: Option<&str>) -> Result<Ws, WsError> {
    let mut request = format!("ws://127.0.0.1:{port}/attach?{query}").into_client_request()?;
    if let Some(origin) = origin {
        request.headers_mut().insert("Origin", origin.parse().unwrap());
    }
    let tcp = TcpStream::connect(("127.0.0.1", port)).await?;
    Ok(tokio_tungstenite::client_async(request, tcp).await?.0)
}

/// What a terminal client received.
#[derive(Debug, PartialEq)]
pub enum Got {
    Output(Vec<u8>),
    Title(String),
    Preferences(Value),
    Closed(Option<u16>),
}

pub async fn receive(ws: &mut Ws) -> Got {
    loop {
        let message = tokio::time::timeout(LIMIT, ws.next()).await.expect("the terminal is silent");
        return match message {
            Some(Ok(Message::Binary(data))) => match data.split_first() {
                Some((b'0', rest)) => Got::Output(rest.to_vec()),
                Some((b'1', rest)) => Got::Title(String::from_utf8_lossy(rest).into_owned()),
                Some((b'2', rest)) => Got::Preferences(serde_json::from_slice(rest).unwrap()),
                other => panic!("unknown terminal message {other:?}"),
            },
            Some(Ok(Message::Close(frame))) => Got::Closed(frame.map(|f| u16::from(f.code))),
            Some(Ok(_)) => continue,
            Some(Err(_)) | None => Got::Closed(None),
        };
    }
}

/// Reads terminal output until it contains `needle`; returns everything read as text.
pub async fn output_until(ws: &mut Ws, needle: &str) -> String {
    let mut seen = Vec::new();
    loop {
        match receive(ws).await {
            Got::Output(bytes) => seen.extend(bytes),
            Got::Closed(code) => panic!("closed ({code:?}) before {needle:?}: {:?}", String::from_utf8_lossy(&seen)),
            _ => {}
        }
        let text = String::from_utf8_lossy(&seen);
        if text.contains(needle) {
            return text.into_owned();
        }
    }
}

pub async fn input(ws: &mut Ws, text: &str) {
    ws.send(Message::binary(format!("0{text}").into_bytes())).await.unwrap();
}
