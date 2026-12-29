//! A host process and a minimal client for it: what `server/lib/host-driver.js` does, in
//! Rust. The integration tests talk to the real binary over its socket and websocket.
#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use ghostdev_proto::{read_frame, write_frame, ErrorBody, Event, Incoming, Request, PROTOCOL};
use serde_json::{json, Value};
use tokio::net::{TcpStream, UnixStream};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

pub const ORIGIN: &str = "http://127.0.0.1:4000";
pub const LIMIT: Duration = Duration::from_secs(15);

pub type Ws = WebSocketStream<TcpStream>;
pub type WsError = tokio_tungstenite::tungstenite::Error;

/// A `ghostdev-host` with its own state directory, killed and cleaned up on drop.
pub struct HostProcess {
    pub child: std::process::Child,
    pub dir: PathBuf,
    pub token: String,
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
        assert_eq!(info["endpoint"], dir.join("host.sock").to_str().unwrap());
        HostProcess { child, token: info["token"].as_str().unwrap().to_string(), dir }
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

    pub fn socket(&self) -> PathBuf {
        self.dir.join("host.sock")
    }

    pub async fn client(&self) -> Client {
        let mut client = Client::open(&self.socket()).await;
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
    stream: UnixStream,
    next_id: u64,
    /// Events received and not yet asked for.
    pub events: Vec<Event>,
    pub ws_port: u16,
}

impl Client {
    /// Connects without saying hello.
    pub async fn open(socket: &Path) -> Client {
        Client { stream: UnixStream::connect(socket).await.expect("connect"), next_id: 1, events: Vec::new(), ws_port: 0 }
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

    pub async fn create(&mut self, name: &str, argv: &[&str]) -> String {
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
