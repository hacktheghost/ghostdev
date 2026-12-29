//! Control protocol between the ghostdev server and the session host (ADR 0001, section 5.3).
//!
//! Transport: a Unix socket (Linux) or a named pipe (Windows). Every message is one frame:
//! a 4-byte little-endian length followed by that many bytes of UTF-8 JSON, at most
//! [`MAX_FRAME`]. See `desktop/host/README.md` for the full description with examples.

use std::collections::BTreeMap;
use std::io;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Protocol version. `hello` must carry the same number.
pub const PROTOCOL: u32 = 1;
/// Largest frame body in bytes. A longer one closes the connection.
pub const MAX_FRAME: usize = 16 * 1024 * 1024;

/// Reads one frame. `Ok(None)` when the stream ended cleanly between two frames.
/// A length over [`MAX_FRAME`] is `InvalidData`; a stream that ends inside a frame is
/// `UnexpectedEof`. After either the connection is unusable and must be closed.
pub async fn read_frame<R: AsyncRead + Unpin>(stream: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut head = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        match stream.read(&mut head[got..]).await? {
            0 if got == 0 => return Ok(None),
            0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            n => got += n,
        }
    }
    let len = u32::from_le_bytes(head) as usize;
    if len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too long"));
    }
    let mut body = vec![0u8; len];
    stream.read_exact(&mut body).await?;
    Ok(Some(body))
}

/// Writes one frame and flushes.
pub async fn write_frame<W: AsyncWrite + Unpin>(stream: &mut W, body: &[u8]) -> io::Result<()> {
    if body.len() > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "frame too long"));
    }
    let mut out = Vec::with_capacity(4 + body.len());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(body);
    stream.write_all(&out).await?;
    stream.flush().await
}

/// `{ "id": n, "m": "<method>", "p": { … } }`
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub id: u64,
    pub m: String,
    #[serde(default)]
    pub p: Value,
}

/// `{ "id": n, "ok": true, "r": { … } }` or `{ "id": n, "ok": false, "e": { code, message } }`
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Response {
    pub id: u64,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub e: Option<ErrorBody>,
}

impl Response {
    pub fn ok(id: u64, r: Value) -> Self {
        Self { id, ok: true, r: Some(r), e: None }
    }
    pub fn err(id: u64, e: ErrorBody) -> Self {
        Self { id, ok: false, r: None, e: Some(e) }
    }
}

/// `{ "ev": "exit" | "changed", "p": { … } }`. Sent to every control connection after `hello`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub ev: String,
    #[serde(default)]
    pub p: Value,
}

/// Anything the host sends: a response (has `id`) or an event (has `ev`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Incoming {
    Response(Response),
    Event(Event),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    NotFound,
    Exists,
    BadName,
    BadRequest,
    Unauthorized,
    Incompatible,
    SpawnFailed,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorBody {
    pub code: ErrorCode,
    pub message: String,
}

impl ErrorBody {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

/// One pane of a session, in the shape `server/` already uses (ADR section 7):
/// `pid` and `size` are strings, `outputAt` is epoch seconds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Pane {
    pub id: String,
    pub pid: String,
    pub cmd: String,
    #[serde(rename = "outputAt")]
    pub output_at: u64,
    /// `"<cols>x<rows>"`
    pub size: String,
}

/// One session, in the shape of ADR section 7. `created` and `activity` are epoch seconds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Session {
    pub name: String,
    pub windows: u32,
    pub attached: bool,
    pub created: u64,
    pub activity: u64,
    pub cwd: String,
    pub cmd: String,
    pub panes: Vec<Pane>,
}

/// One process of a session (`tree`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub image: String,
}

/// One listening TCP socket of a session (`ports`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Port {
    pub port: u16,
    pub address: String,
    pub pid: u32,
}

/// Parameters and results, one pair per method. Field names are the wire names.
pub mod m {
    use super::*;

    type Env = BTreeMap<String, String>;

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct Hello {
        pub token: String,
        pub protocol: u32,
    }
    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct HelloResult {
        pub protocol: u32,
        pub version: String,
        pub ws_port: u16,
        /// `linux`, `win32` or `darwin` (Node's names).
        pub platform: String,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct ListResult {
        pub sessions: Vec<Session>,
    }

    /// `has`, `kill`, `ports`.
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct Name {
        pub name: String,
    }
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct HasResult {
        pub exists: bool,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct Create {
        pub name: String,
        pub argv: Vec<String>,
        pub cwd: String,
        #[serde(default)]
        pub env: Env,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub cols: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub rows: Option<u16>,
    }
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct Launch {
        pub name: String,
        /// The launch directory written by `server/lib/launch.js`.
        pub dir: String,
        pub cwd: String,
        #[serde(default)]
        pub env: Env,
    }
    /// Result of `create` and `launch`.
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct PaneResult {
        pub pane: String,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct Capture {
        pub panes: Vec<String>,
        #[serde(default)]
        pub styled: bool,
    }
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct CaptureResult {
        /// Pane id to text. Panes that do not exist are left out.
        pub screens: BTreeMap<String, String>,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct Peek {
        pub name: String,
        #[serde(default)]
        pub lines: Option<u32>,
    }
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct PeekResult {
        pub text: String,
    }

    #[derive(Debug, Clone, Default, Serialize, Deserialize)]
    pub struct Send {
        pub name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub keys: Option<Vec<String>>,
        #[serde(default)]
        pub enter: bool,
        #[serde(default)]
        pub paste: bool,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct Type {
        pub pane: String,
        pub text: String,
    }
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct TypeResult {
        pub typed: bool,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct Rename {
        pub name: String,
        pub to: String,
    }
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct RenameResult {
        pub name: String,
    }

    /// Result of `tree`: session name to its processes.
    pub type TreeResult = BTreeMap<String, Vec<Proc>>;
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct PortsResult {
        pub ports: Vec<Port>,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct Ticket {
        /// Values of `Origin` allowed to use the ticket, e.g. `http://127.0.0.1:8080`.
        pub origins: Vec<String>,
    }
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct TicketResult {
        pub ticket: String,
        /// `ws://127.0.0.1:<wsPort>/attach`
        pub url: String,
        /// Seconds the ticket stays valid.
        pub ttl: u64,
    }

    /// A shell a session created on attach may run.
    #[derive(Debug, Clone, Default, Serialize, Deserialize)]
    pub struct ShellSpec {
        pub argv: Vec<String>,
        #[serde(default)]
        pub env: Env,
    }
    #[derive(Debug, Clone, Default, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct SetDefaults {
        #[serde(default)]
        pub shell_argv: Vec<String>,
        #[serde(default)]
        pub shell_env: Env,
        /// Sent as is to every terminal client (message type `2`): theme, font.
        #[serde(default)]
        pub preferences: Value,
        /// Optional: shells by id, chosen with `&shell=<id>` on attach.
        #[serde(default)]
        pub shells: BTreeMap<String, ShellSpec>,
        /// Optional: directory of sessions created on attach. Default: the home directory.
        #[serde(default)]
        pub cwd: Option<String>,
    }

    #[derive(Debug, Clone, Default, Serialize, Deserialize)]
    pub struct Shutdown {
        #[serde(default)]
        pub force: bool,
    }
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct ShutdownResult {
        /// False when sessions are alive and `force` was not set: nothing happens.
        pub stopping: bool,
        pub sessions: usize,
    }

    /// Payload of the `exit` event.
    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct Exit {
        pub name: String,
        pub pane: String,
        pub code: i32,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn frames_round_trip() {
        let (mut a, mut b) = tokio::io::duplex(64);
        let body = br#"{"id":1,"m":"list","p":{}}"#;
        write_frame(&mut a, body).await.unwrap();
        write_frame(&mut a, b"").await.unwrap();
        drop(a);
        assert_eq!(read_frame(&mut b).await.unwrap().unwrap(), body);
        assert_eq!(read_frame(&mut b).await.unwrap().unwrap(), b"");
        assert!(read_frame(&mut b).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn over_long_frame_is_refused() {
        let (mut a, mut b) = tokio::io::duplex(64);
        a.write_all(&((MAX_FRAME as u32) + 1).to_le_bytes()).await.unwrap();
        let err = read_frame(&mut b).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        let big = vec![0u8; MAX_FRAME + 1];
        assert_eq!(write_frame(&mut a, &big).await.unwrap_err().kind(), io::ErrorKind::InvalidInput);
    }

    #[tokio::test]
    async fn truncated_frame_is_an_error() {
        for bytes in [&[5u8, 0][..], &[5, 0, 0, 0, b'a', b'b'][..]] {
            let (mut a, mut b) = tokio::io::duplex(64);
            a.write_all(bytes).await.unwrap();
            drop(a);
            let err = read_frame(&mut b).await.unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);
        }
    }

    #[test]
    fn request_and_response_shapes() {
        let req: Request = serde_json::from_str(r#"{"id":7,"m":"has","p":{"name":"a"}}"#).unwrap();
        assert_eq!(req, Request { id: 7, m: "has".into(), p: json!({"name": "a"}) });
        let no_params: Request = serde_json::from_str(r#"{"id":8,"m":"list"}"#).unwrap();
        assert_eq!(no_params.p, Value::Null);

        let ok = serde_json::to_value(Response::ok(7, json!({"exists": true}))).unwrap();
        assert_eq!(ok, json!({"id": 7, "ok": true, "r": {"exists": true}}));
        let err = Response::err(7, ErrorBody::new(ErrorCode::NotFound, "no such session"));
        let text = serde_json::to_string(&err).unwrap();
        assert_eq!(text, r#"{"id":7,"ok":false,"e":{"code":"not_found","message":"no such session"}}"#);

        let incoming: Incoming = serde_json::from_str(&text).unwrap();
        assert_eq!(incoming, Incoming::Response(err));
        let event: Incoming = serde_json::from_str(r#"{"ev":"changed","p":{}}"#).unwrap();
        assert_eq!(event, Incoming::Event(Event { ev: "changed".into(), p: json!({}) }));
    }

    #[test]
    fn error_codes_are_snake_case() {
        let all = [
            (ErrorCode::NotFound, "not_found"),
            (ErrorCode::Exists, "exists"),
            (ErrorCode::BadName, "bad_name"),
            (ErrorCode::BadRequest, "bad_request"),
            (ErrorCode::Unauthorized, "unauthorized"),
            (ErrorCode::Incompatible, "incompatible"),
            (ErrorCode::SpawnFailed, "spawn_failed"),
            (ErrorCode::Internal, "internal"),
        ];
        for (code, text) in all {
            assert_eq!(serde_json::to_value(code).unwrap(), json!(text));
        }
    }

    #[test]
    fn session_has_the_shape_of_the_server_contract() {
        let pane = Pane { id: "%3".into(), pid: "4242".into(), cmd: "bash".into(), output_at: 1_700_000_001, size: "200x50".into() };
        let session = Session {
            name: "gw-a".into(),
            windows: 1,
            attached: false,
            created: 1_700_000_000,
            activity: 1_700_000_001,
            cwd: "/tmp".into(),
            cmd: "bash".into(),
            panes: vec![pane],
        };
        let value = serde_json::to_value(&session).unwrap();
        assert_eq!(
            value,
            json!({
                "name": "gw-a", "windows": 1, "attached": false, "created": 1_700_000_000u64,
                "activity": 1_700_000_001u64, "cwd": "/tmp", "cmd": "bash",
                "panes": [{"id": "%3", "pid": "4242", "cmd": "bash", "outputAt": 1_700_000_001u64, "size": "200x50"}]
            })
        );
        assert_eq!(serde_json::from_value::<Session>(value).unwrap(), session);
    }

    #[test]
    fn method_parameters_use_wire_names() {
        let hello = m::HelloResult { protocol: PROTOCOL, version: "0.1.0".into(), ws_port: 9, platform: "linux".into() };
        assert_eq!(serde_json::to_value(hello).unwrap(), json!({"protocol": 1, "version": "0.1.0", "wsPort": 9, "platform": "linux"}));
        let defaults: m::SetDefaults =
            serde_json::from_value(json!({"shellArgv": ["bash", "-l"], "shellEnv": {"A": "1"}, "preferences": {"fontSize": 14}})).unwrap();
        assert_eq!(defaults.shell_argv, ["bash", "-l"]);
        assert_eq!(defaults.shell_env["A"], "1");
        let send: m::Send = serde_json::from_value(json!({"name": "a", "keys": ["Enter"]})).unwrap();
        assert!(!send.enter && !send.paste && send.text.is_none());
        let create: m::Create = serde_json::from_value(json!({"name": "a", "argv": ["sh"], "cwd": "/"})).unwrap();
        assert!(create.cols.is_none() && create.env.is_empty());
    }
}
