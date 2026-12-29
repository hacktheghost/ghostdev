//! The control channel: a listener, and for each connection the frames of
//! `ghostdev-proto`, `hello` first.
//!
//! Unix: a socket at `<state dir>/host.sock`, mode 0600. The socket is also the single
//! instance lock: a second host finds it answering and gives up.
//! Windows: a named pipe that only the user of the host can open (see [`Listener`]); its
//! first instance is the single instance lock.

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

/// Windows: a named pipe, one per state directory.
///
/// - Only the user the host runs as can open it: the pipe is created with the security
///   descriptor `D:P(A;;GA;;;<SID of that user>)`. A pipe created without one can be read by
///   Everyone.
/// - `PIPE_REJECT_REMOTE_CLIENTS`: nobody reaches it over the network.
/// - `FILE_FLAG_FIRST_PIPE_INSTANCE` on the first instance: when the name is taken the bind
///   fails with `AddrInUse`. That is the single instance lock, and it also means a pipe
///   somebody else created under this name is never served as if it were ours.
/// - Every accepted client gets an instance of its own: `accept` hands out the connected
///   instance and puts a new one in its place, so any number of clients can be connected.
///
/// The token of `host.json` is checked on top of this, as on Unix.
#[cfg(windows)]
pub struct Listener {
    name: PathBuf,
    /// The security descriptor as text, NUL-terminated UTF-16.
    sddl: Vec<u16>,
    /// The instance the next client connects to.
    waiting: tokio::sync::Mutex<tokio::net::windows::named_pipe::NamedPipeServer>,
}

#[cfg(windows)]
impl Listener {
    /// Must be called inside the runtime. `AddrInUse` when the pipe already exists.
    pub fn bind(endpoint: &Path) -> io::Result<Listener> {
        let sddl: Vec<u16> = format!("D:P(A;;GA;;;{})", pipe::current_user_sid()?).encode_utf16().chain([0]).collect();
        let first = pipe::instance(endpoint, &sddl, true).map_err(|e| match e.kind() {
            // What CreateNamedPipeW answers to FILE_FLAG_FIRST_PIPE_INSTANCE for a name in use.
            io::ErrorKind::PermissionDenied => io::Error::new(io::ErrorKind::AddrInUse, "another ghostdev-host is running"),
            _ => e,
        })?;
        Ok(Listener { name: endpoint.to_path_buf(), sddl, waiting: tokio::sync::Mutex::new(first) })
    }

    pub async fn accept(&self) -> io::Result<Connection> {
        let mut waiting = self.waiting.lock().await;
        // An error leaves the instance where it is: the next call waits on it again.
        waiting.connect().await?;
        match pipe::instance(&self.name, &self.sddl, false) {
            Ok(next) => Ok(Box::new(std::mem::replace(&mut *waiting, next))),
            Err(e) => {
                // Without a second instance this one has to keep the name alive: let the
                // client go and wait on it again.
                let _ = waiting.disconnect();
                Err(e)
            }
        }
    }
}

#[cfg(windows)]
mod pipe {
    use std::io;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::Path;
    use std::ptr::null_mut;

    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use windows_sys::Win32::Foundation::{LocalFree, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    /// The SID of the user this process runs as, in its text form (`S-1-5-21-…`).
    pub fn current_user_sid() -> io::Result<String> {
        let mut token: HANDLE = null_mut();
        // SAFETY: GetCurrentProcess returns a pseudo handle that is always valid and is not
        // closed; `token` is a valid place for the handle that comes back.
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: OpenProcessToken succeeded, so `token` is an open handle that nothing else
        // owns; OwnedHandle closes it once.
        let token = unsafe { OwnedHandle::from_raw_handle(token) };

        // TOKEN_USER and, behind it, the SID it points to: at most 68 bytes. u64 words give
        // the alignment TOKEN_USER needs.
        let mut buffer = [0u64; 32];
        let mut used = 0u32;
        // SAFETY: `buffer` is writable for the length passed, and `used` is a valid out
        // pointer; the token handle is open for TOKEN_QUERY.
        let ok = unsafe {
            GetTokenInformation(token.as_raw_handle(), TokenUser, buffer.as_mut_ptr().cast(), size_of_val(&buffer) as u32, &mut used)
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: GetTokenInformation succeeded for TokenUser, so the buffer starts with an
        // initialised TOKEN_USER; the buffer is aligned for it and outlives the reference.
        let sid = unsafe { (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid };

        let mut text: *mut u16 = null_mut();
        // SAFETY: `sid` points into `buffer`, which is still alive, at the SID the call
        // above wrote; `text` is a valid out pointer.
        if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: on success `text` is a NUL-terminated UTF-16 string allocated by the
        // system: it is read up to its terminator, copied, and freed exactly once with
        // LocalFree, as its documentation asks.
        let sid = unsafe {
            let mut len = 0;
            while *text.add(len) != 0 {
                len += 1;
            }
            let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, len));
            LocalFree(text.cast());
            sid
        };
        Ok(sid)
    }

    /// One instance of the pipe, with the security descriptor `sddl` describes.
    pub fn instance(name: &Path, sddl: &[u16], first: bool) -> io::Result<NamedPipeServer> {
        debug_assert_eq!(sddl.last(), Some(&0));
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        // SAFETY: `sddl` is NUL-terminated (asserted above) and alive for the call;
        // `descriptor` is a valid out pointer; the size out pointer may be null.
        if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut descriptor, null_mut()) } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut attributes =
            SECURITY_ATTRIBUTES { nLength: size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: descriptor, bInheritHandle: 0 };
        let mut options = ServerOptions::new();
        options.first_pipe_instance(first).reject_remote_clients(true);
        // SAFETY: `attributes` is a complete SECURITY_ATTRIBUTES whose descriptor stays
        // allocated until the LocalFree below; CreateNamedPipeW copies what it needs.
        let created = unsafe { options.create_with_security_attributes_raw(name, (&raw mut attributes).cast()) };
        // SAFETY: `descriptor` was allocated by the conversion above, which asks for
        // LocalFree, and nothing uses it after this line.
        unsafe { LocalFree(descriptor) };
        created
    }
}

/// FNV-1a, 64 bits. Written out because the name of the pipe must be the same for every
/// build of the host: the hashers of the standard library promise no such thing.
#[cfg(any(windows, test))]
fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3))
}

/// The pipe of a state directory: `\\.\pipe\ghostdev-host-<16 hex digits>`, from the full
/// path of the directory without regard to case. Pipe names are one namespace for the whole
/// machine, so the name cannot be a file in the directory; two hosts on one directory still
/// meet on the same name, and two directories never do.
#[cfg(any(windows, test))]
fn pipe_name(state_dir: &Path) -> String {
    let full = std::fs::canonicalize(state_dir).unwrap_or_else(|_| state_dir.to_path_buf());
    format!(r"\\.\pipe\ghostdev-host-{:016x}", fnv1a(full.to_string_lossy().to_lowercase().as_bytes()))
}

/// The endpoint of a state directory: the path of the socket, or the name of the pipe.
pub fn endpoint(state_dir: &Path) -> PathBuf {
    #[cfg(windows)]
    return PathBuf::from(pipe_name(state_dir));
    #[cfg(not(windows))]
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pipe_names_are_stable_and_per_directory() {
        // The reference values of FNV-1a.
        assert_eq!(fnv1a(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a(b"a"), 0xaf63_dc4c_8601_ec8c);
        let a = pipe_name(Path::new("/nonexistent/gd-A/State"));
        assert_eq!(a, pipe_name(Path::new("/nonexistent/gd-a/state")));
        assert_ne!(a, pipe_name(Path::new("/nonexistent/gd-b/state")));
        let digits = a.strip_prefix(r"\\.\pipe\ghostdev-host-").unwrap();
        assert!(digits.len() == 16 && digits.bytes().all(|b| b.is_ascii_hexdigit()), "{a}");
    }

    #[cfg(windows)]
    mod windows {
        use super::super::*;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::windows::named_pipe::ClientOptions;

        fn name(tag: &str) -> PathBuf {
            PathBuf::from(format!(r"\\.\pipe\ghostdev-host-test-{}-{tag}", std::process::id()))
        }

        #[tokio::test]
        async fn a_second_listener_on_the_same_name_is_refused() {
            let name = name("twice");
            let first = Listener::bind(&name).expect("the first bind");
            let second = Listener::bind(&name).err().expect("the second bind must fail");
            assert_eq!(second.kind(), io::ErrorKind::AddrInUse, "{second}");
            drop(first);
            // The name is free again once every instance is closed.
            Listener::bind(&name).expect("bind after the first is gone");
        }

        #[tokio::test]
        async fn every_client_gets_its_own_instance() {
            let name = name("many");
            let listener = Listener::bind(&name).unwrap();
            let serving = tokio::spawn(async move {
                // Echo one byte back on each of three connections, all kept open.
                let mut open = Vec::new();
                for _ in 0..3 {
                    let mut stream = listener.accept().await.unwrap();
                    let mut byte = [0u8; 1];
                    stream.read_exact(&mut byte).await.unwrap();
                    stream.write_all(&byte).await.unwrap();
                    open.push(stream);
                }
                open
            });
            let mut clients = Vec::new();
            for byte in *b"abc" {
                // Between two accepts there is a moment with no free instance.
                let mut client = loop {
                    match ClientOptions::new().open(&name) {
                        Ok(client) => break client,
                        Err(e) if e.raw_os_error() == Some(231) => tokio::time::sleep(Duration::from_millis(10)).await,
                        Err(e) => panic!("{e}"),
                    }
                };
                client.write_all(&[byte]).await.unwrap();
                let mut back = [0u8; 1];
                client.read_exact(&mut back).await.unwrap();
                assert_eq!(back[0], byte);
                clients.push(client);
            }
            assert_eq!(serving.await.unwrap().len(), 3);
        }
    }
}
