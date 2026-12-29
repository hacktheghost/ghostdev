//! The terminal websocket: `GET /attach?arg=<session>&t=<ticket>[&shell=<id>]` on a loopback
//! port, straight from the pseudo-terminal to xterm.js with no Node in between (ADR 5.4).
//!
//! Framing is the subset of ttyd's that the UI already depends on. Every message is binary
//! and starts with one type character:
//!
//! | Direction | Type | Rest |
//! |---|---|---|
//! | host to page | `0` | terminal output |
//! | host to page | `1` | window title (UTF-8) |
//! | host to page | `2` | preferences, JSON (what `setDefaults` stored) |
//! | page to host | `{` | the first message: JSON `{ "columns": n, "rows": n }` |
//! | page to host | `0` | input |
//! | page to host | `1` | resize, JSON `{ "columns": n, "rows": n }` |
//!
//! Close codes: 4000 the session ended, 4004 a `gw-` session that does not exist, 4008 the
//! client fell more than 8 MiB behind, 1011 the session could not be created.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use crate::host::{valid_name, Host};
use crate::session::{Link, Out};

pub const CLOSE_NOT_RUNNING: u16 = 4004;
pub const CLOSE_TOO_SLOW: u16 = 4008;
const CLOSE_INTERNAL: u16 = 1011;
/// How long a close frame may wait behind output the client has not read yet.
const CLOSE_WAIT: Duration = Duration::from_secs(5);
/// Sessions of workspaces: a terminal may attach to one but never creates it.
const WORKSPACE_PREFIX: &str = "gw-";

#[derive(Debug, Default, PartialEq)]
struct Attach {
    name: String,
    ticket: String,
    shell: Option<String>,
}

/// The query of an attach request. Values are compared as they are, without decoding:
/// session names, tickets and shell ids never need escaping.
fn parse(path_and_query: &str) -> Option<Attach> {
    let (path, query) = path_and_query.split_once('?')?;
    if path != "/attach" {
        return None;
    }
    let mut attach = Attach::default();
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        match key {
            "arg" => attach.name = value.to_string(),
            "t" => attach.ticket = value.to_string(),
            "shell" if !value.is_empty() => attach.shell = Some(value.to_string()),
            _ => {}
        }
    }
    (valid_name(&attach.name) && !attach.ticket.is_empty()).then_some(attach)
}

#[derive(Deserialize)]
struct Size {
    columns: u16,
    rows: u16,
}

fn size(json: &[u8]) -> Option<Size> {
    serde_json::from_slice(json).ok()
}

fn refuse(status: StatusCode, why: &str) -> ErrorResponse {
    let mut response = ErrorResponse::new(Some(why.to_string()));
    *response.status_mut() = status;
    response
}

fn close(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() }))
}

fn typed(kind: u8, body: &[u8]) -> Message {
    let mut out = Vec::with_capacity(body.len() + 1);
    out.push(kind);
    out.extend_from_slice(body);
    Message::binary(out)
}

pub async fn serve(listener: TcpListener, host: Arc<Host>) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                tokio::spawn(client(host.clone(), stream));
            }
            Err(e) => {
                eprintln!("ghostdev-host: websocket accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

async fn client(host: Arc<Host>, stream: TcpStream) {
    let _ = stream.set_nodelay(true);
    let mut attach = None;
    let check = |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
        let target = request.uri().path_and_query().map(|p| p.as_str()).unwrap_or("");
        let parsed = parse(target).ok_or_else(|| refuse(StatusCode::BAD_REQUEST, "bad attach request"))?;
        let origin = request.headers().get("origin").and_then(|v| v.to_str().ok());
        if !host.tickets.redeem(&parsed.ticket, origin) {
            return Err(refuse(StatusCode::FORBIDDEN, "ticket refused"));
        }
        attach = Some(parsed);
        Ok(response)
    };
    let handshake = tokio_tungstenite::accept_hdr_async(stream, check);
    let Ok(Ok(ws)) = tokio::time::timeout(Duration::from_secs(10), handshake).await else { return };
    let Some(attach) = attach else { return };
    host.terminals.fetch_add(1, Ordering::SeqCst);
    serve_terminal(&host, ws, attach).await;
    host.terminals.fetch_sub(1, Ordering::SeqCst);
}

async fn serve_terminal(host: &Arc<Host>, mut ws: WebSocketStream<TcpStream>, attach: Attach) {
    let session = match host.get(&attach.name) {
        Some(session) => session,
        None if attach.name.starts_with(WORKSPACE_PREFIX) => {
            let _ = ws.send(close(CLOSE_NOT_RUNNING, "workspace session is not running")).await;
            return;
        }
        None => {
            let (host, name, shell) = (host.clone(), attach.name.clone(), attach.shell.clone());
            match tokio::task::spawn_blocking(move || host.open_shell(&name, shell.as_deref())).await {
                Ok(Ok(session)) => session,
                _ => {
                    let _ = ws.send(close(CLOSE_INTERNAL, "could not start the session")).await;
                    return;
                }
            }
        }
    };

    let preferences = host.defaults.lock().unwrap_or_else(|e| e.into_inner()).preferences.clone();
    let preferences = if preferences.is_object() { preferences } else { serde_json::json!({}) };
    if ws.send(typed(b'2', preferences.to_string().as_bytes())).await.is_err() {
        return;
    }
    // The page says its size first; the snapshot is drawn for that size. A client that says
    // nothing gets the session's current size.
    let mut early = None;
    if let Ok(Some(Ok(message))) = tokio::time::timeout(Duration::from_secs(3), ws.next()).await {
        match &message {
            Message::Text(_) | Message::Binary(_) => {
                let data = message.clone().into_data();
                match size(&data) {
                    Some(s) => session.resize(s.columns, s.rows),
                    None => early = Some(message),
                }
            }
            Message::Close(_) => return,
            _ => {}
        }
    }

    let Some((snapshot, link)) = session.attach() else {
        let _ = ws.send(close(crate::session::CLOSE_ENDED, "session ended")).await;
        return;
    };
    host.changed();
    let Link { id, mut rx, behind, cut } = link;
    let title = session.title().unwrap_or_else(|| session.name());
    let (mut sink, mut stream) = ws.split();

    let writing = async {
        if sink.send(typed(b'1', title.as_bytes())).await.is_err() || sink.send(typed(b'0', &snapshot)).await.is_err() {
            return;
        }
        loop {
            let next = tokio::select! {
                biased;
                _ = cut.notified() => Some(Out::Close(CLOSE_TOO_SLOW)),
                next = rx.recv() => next,
            };
            match next {
                Some(Out::Data(bytes)) => {
                    // A client that stopped reading blocks here; `cut` gets us out.
                    let sent = tokio::select! {
                        biased;
                        _ = cut.notified() => {
                            let _ = tokio::time::timeout(CLOSE_WAIT, sink.send(close(CLOSE_TOO_SLOW, "too far behind"))).await;
                            return;
                        }
                        sent = sink.send(typed(b'0', &bytes)) => sent,
                    };
                    behind.fetch_sub(bytes.len(), Ordering::SeqCst);
                    if sent.is_err() {
                        return;
                    }
                }
                Some(Out::Close(code)) => {
                    let reason = if code == CLOSE_TOO_SLOW { "too far behind" } else { "session ended" };
                    let _ = tokio::time::timeout(CLOSE_WAIT, sink.send(close(code, reason))).await;
                    return;
                }
                None => return,
            }
        }
    };

    let reading = async {
        let mut pending = early;
        loop {
            let message = match pending.take() {
                Some(message) => message,
                None => match stream.next().await {
                    Some(Ok(message)) => message,
                    _ => return,
                },
            };
            let data = match message {
                Message::Text(_) | Message::Binary(_) => message.into_data(),
                Message::Close(_) => return,
                _ => continue,
            };
            match data.split_first() {
                Some((b'0', input)) if !input.is_empty() => {
                    session.write(input.to_vec());
                }
                Some((b'1', json)) => {
                    if let Some(s) = size(json) {
                        session.resize(s.columns, s.rows);
                    }
                }
                Some((b'{', _)) => {
                    if let Some(s) = size(&data) {
                        session.resize(s.columns, s.rows);
                    }
                }
                _ => {} // ttyd's pause and resume, and anything newer: ignored
            }
        }
    };

    // Whichever side ends first ends the attachment; the session lives on.
    tokio::select! {
        _ = writing => {}
        _ = reading => {}
    }
    session.detach(id);
    host.changed();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attach_queries() {
        let ok = parse("/attach?arg=gw-a1&t=abc").unwrap();
        assert_eq!(ok, Attach { name: "gw-a1".into(), ticket: "abc".into(), shell: None });
        assert_eq!(parse("/attach?t=abc&shell=pwsh&arg=x&fontSize=14").unwrap().shell.as_deref(), Some("pwsh"));
        for bad in [
            "/attach",
            "/attach?arg=a",
            "/attach?t=abc",
            "/attach?arg=a%20b&t=x",
            "/other?arg=a&t=x",
            "/attach?arg=-a&t=x",
            "/attach?arg=a&t=",
        ] {
            assert!(parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn sizes() {
        let s = size(br#"{"AuthToken":"","columns":120,"rows":40}"#).unwrap();
        assert_eq!((s.columns, s.rows), (120, 40));
        assert!(size(b"0ls").is_none());
        assert!(size(br#"{"columns":-1,"rows":2}"#).is_none());
    }
}
