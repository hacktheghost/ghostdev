//! The control channel: a listener, and for each connection the frames of
//! `ghostdev-proto`, `hello` first.
//!
//! Unix: a socket at `<state dir>/host.sock`, mode 0600. The socket is also the single
//! instance lock: a second host finds it answering and gives up.
//! Windows: a named pipe, phase 5 (see [`Listener`]).

use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use ghostdev_proto::{m, read_frame, write_frame, ErrorBody, ErrorCode, Event, Request, Response, PROTOCOL};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::mpsc;

use crate::auth;
use crate::host::Host;

/// How long a new connection has to say hello.
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);

pub trait Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + 'static> Stream for T {}
pub type Connection = Box<dyn Stream>;

#[cfg(unix)]
pub struct Listener {
    inner: tokio::net::UnixListener,
    path: PathBuf,
}

#[cfg(unix)]
impl Listener {
    /// Binds the socket for the owner only. `AddrInUse` when another host answers on it; a
    /// socket nobody answers on is a leftover and is replaced.
    pub fn bind(endpoint: &Path) -> io::Result<Listener> {
        use rustix::fs::Mode;
        use std::os::unix::fs::PermissionsExt;

        if endpoint.exists() {
            if std::os::unix::net::UnixStream::connect(endpoint).is_ok() {
                return Err(io::Error::new(io::ErrorKind::AddrInUse, "another ghostdev-host is running"));
            }
            std::fs::remove_file(endpoint)?;
        }
        // The socket is created with the process's umask; without this it would be open to
        // others between bind and chmod. Nothing else runs yet, so the change is not seen.
        let old = rustix::process::umask(Mode::from_raw_mode(0o077));
        let bound = tokio::net::UnixListener::bind(endpoint);
        rustix::process::umask(old);
        let inner = bound?;
        std::fs::set_permissions(endpoint, std::fs::Permissions::from_mode(0o600))?;
        Ok(Listener { inner, path: endpoint.to_path_buf() })
    }

    pub async fn accept(&self) -> io::Result<Connection> {
        let (stream, _) = self.inner.accept().await?;
        Ok(Box::new(stream))
    }
}

#[cfg(unix)]
impl Drop for Listener {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Windows named pipe. **Not implemented** (phase 5 of docs/desktop-plan.md); nothing here
/// was built or run on Windows. What goes here, with `tokio::net::windows::named_pipe`:
/// - name `\\.\pipe\ghostdev-host-<user SID>`;
/// - `ServerOptions::first_pipe_instance(true)` (a squatter makes the bind fail, and that is
///   also the single instance lock) and `reject_remote_clients(true)`;
/// - `create_with_security_attributes_raw` with a descriptor that names only the current
///   user: the default ACL of a pipe lets Everyone read;
/// - `accept`: `connect().await` on the current instance, then create the next one before
///   returning the connected one.
#[cfg(windows)]
pub struct Listener;

#[cfg(windows)]
impl Listener {
    pub fn bind(_endpoint: &Path) -> io::Result<Listener> {
        todo!("phase 5: named pipe with an owner-only ACL")
    }

    pub async fn accept(&self) -> io::Result<Connection> {
        todo!("phase 5: named pipe")
    }
}

/// The endpoint of a state directory.
pub fn endpoint(state_dir: &Path) -> PathBuf {
    state_dir.join("host.sock")
}

pub async fn serve(listener: Listener, host: Arc<Host>) {
    loop {
        match listener.accept().await {
            Ok(stream) => {
                tokio::spawn(connection(host.clone(), stream));
            }
            Err(e) => {
                eprintln!("ghostdev-host: accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

fn frame<T: serde::Serialize>(message: &T) -> Vec<u8> {
    serde_json::to_vec(message).unwrap_or_default()
}

/// The first frame must be `hello` with the token and the protocol of this host.
fn check_hello(host: &Host, body: &[u8]) -> Response {
    let Ok(request) = serde_json::from_slice::<Request>(body) else {
        return Response::err(0, ErrorBody::new(ErrorCode::BadRequest, "not a request"));
    };
    let refuse = |code, message: &str| Response::err(request.id, ErrorBody::new(code, message));
    if request.m != "hello" {
        return refuse(ErrorCode::Unauthorized, "hello first");
    }
    let Ok(hello) = serde_json::from_value::<m::Hello>(request.p.clone()) else {
        return refuse(ErrorCode::Unauthorized, "hello needs token and protocol");
    };
    if !auth::same(&hello.token, &host.token) {
        return refuse(ErrorCode::Unauthorized, "wrong token");
    }
    if hello.protocol != PROTOCOL {
        return refuse(ErrorCode::Incompatible, &format!("this host speaks protocol {PROTOCOL}"));
    }
    Response::ok(request.id, serde_json::to_value(host.hello()).unwrap_or_default())
}

async fn connection(host: Arc<Host>, stream: Connection) {
    let (mut reader, mut writer) = tokio::io::split(stream);
    let first = match tokio::time::timeout(HELLO_TIMEOUT, read_frame(&mut reader)).await {
        Ok(Ok(Some(body))) => body,
        _ => return,
    };
    let answer = check_hello(&host, &first);
    // Subscribed before the answer leaves: no event after hello is missed.
    let mut events = host.subscribe();
    if write_frame(&mut writer, &frame(&answer)).await.is_err() || !answer.ok {
        return;
    }

    // Everything written to the connection goes through one queue: responses of requests
    // that run side by side, and events.
    let (out, mut queue) = mpsc::unbounded_channel::<Vec<u8>>();
    let writing = tokio::spawn(async move {
        while let Some(body) = queue.recv().await {
            if write_frame(&mut writer, &body).await.is_err() {
                break;
            }
        }
    });
    let for_events = out.clone();
    let forwarding = tokio::spawn(async move {
        loop {
            let event = match events.recv().await {
                Ok(event) => event,
                // Events were dropped because this client is slow: tell it to look again.
                Err(RecvError::Lagged(_)) => Event { ev: "changed".into(), p: serde_json::json!({}) },
                Err(RecvError::Closed) => break,
            };
            if for_events.send(frame(&event)).is_err() {
                break;
            }
        }
    });

    host.connections.fetch_add(1, Ordering::SeqCst);
    // Ends at end of stream, on a frame that is too long or cut, or on JSON that is not a
    // request: after any of those the stream cannot be trusted.
    while let Ok(Some(body)) = read_frame(&mut reader).await {
        let Ok(request) = serde_json::from_slice::<Request>(&body) else { break };
        let (host, out) = (host.clone(), out.clone());
        tokio::spawn(async move {
            let response = match host.call(&request.m, request.p).await {
                Ok(r) => Response::ok(request.id, r),
                Err(e) => Response::err(request.id, e),
            };
            let _ = out.send(frame(&response));
        });
    }
    host.connections.fetch_sub(1, Ordering::SeqCst);
    forwarding.abort();
    drop(out);
    // Requests still running keep the queue open until they have answered.
    let _ = tokio::time::timeout(Duration::from_secs(10), writing).await;
}
