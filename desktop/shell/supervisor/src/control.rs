//! A small blocking client of the host's control protocol (`../../host/README.md`):
//! enough to say hello, count sessions and ask for a shutdown.

use std::fs;
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::Duration;

use ghostdev_proto::{Incoming, Request, MAX_FRAME, PROTOCOL};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{Error, Result};

/// `host.json`, which the host writes once its socket is bound.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct HostInfo {
    pub pid: u32,
    pub endpoint: String,
    pub token: String,
    pub protocol: u32,
    pub version: String,
}

pub fn read_host_json(state_dir: &Path) -> Result<HostInfo> {
    let path = state_dir.join("host.json");
    let text = fs::read_to_string(&path).map_err(|e| Error::io(format!("cannot read {}", path.display()), e))?;
    serde_json::from_str(&text).map_err(|e| Error::Host(format!("{} is not valid: {e}", path.display())))
}

trait Stream: Read + Write + Send {}
impl<T: Read + Write + Send> Stream for T {}

#[cfg(unix)]
fn open(endpoint: &str, timeout: Duration) -> io::Result<Box<dyn Stream>> {
    let stream = std::os::unix::net::UnixStream::connect(endpoint)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    Ok(Box::new(stream))
}

/// A named pipe opens as a file. The host keeps one free instance of its pipe and makes the
/// next when a client takes it; in between, opening fails with ERROR_PIPE_BUSY, so that is
/// tried again until `timeout`. Reads have no timeout: a host that accepts and then never
/// answers would block the caller (see ../../README.md).
#[cfg(windows)]
fn open(endpoint: &str, timeout: Duration) -> io::Result<Box<dyn Stream>> {
    const ERROR_PIPE_BUSY: i32 = 231;
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match fs::OpenOptions::new().read(true).write(true).open(endpoint) {
            Ok(pipe) => return Ok(Box::new(pipe)),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(e) => return Err(e),
        }
    }
}

pub struct HostClient {
    stream: Box<dyn Stream>,
    next_id: u64,
}

impl HostClient {
    /// Connect and say `hello`. Fails when nobody listens, the token is stale or the
    /// protocol differs: in each case this host is not one to adopt.
    pub fn connect(info: &HostInfo, timeout: Duration) -> Result<Self> {
        Self::connect_as(info, PROTOCOL, timeout)
    }

    /// `connect`, speaking the protocol of another version. Only for telling its host to stop:
    /// `hello` and `shutdown` are the two requests every version has to keep.
    pub(crate) fn connect_as(info: &HostInfo, protocol: u32, timeout: Duration) -> Result<Self> {
        let stream = open(&info.endpoint, timeout).map_err(|e| Error::Host(format!("cannot connect to {}: {e}", info.endpoint)))?;
        let mut client = HostClient { stream, next_id: 1 };
        client.call("hello", json!({ "token": info.token, "protocol": protocol }))?;
        Ok(client)
    }

    /// One request; events that arrive before its response are skipped.
    pub fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        let request = Request { id, m: method.to_string(), p: params };
        let fail = |e: io::Error| Error::Host(format!("{method}: {e}"));
        self.write_frame(&serde_json::to_vec(&request).map_err(|e| fail(e.into()))?).map_err(fail)?;
        loop {
            let frame = self.read_frame().map_err(fail)?;
            match serde_json::from_slice::<Incoming>(&frame).map_err(|e| fail(e.into()))? {
                Incoming::Response(response) if response.id == id => {
                    return match (response.ok, response.e) {
                        (true, _) => Ok(response.r.unwrap_or(Value::Null)),
                        (false, Some(e)) => Err(Error::Host(format!("{method}: {}", e.message))),
                        (false, None) => Err(Error::Host(format!("{method}: refused"))),
                    };
                }
                _ => continue,
            }
        }
    }

    /// How many sessions are alive.
    pub fn sessions(&mut self) -> Result<usize> {
        let result = self.call("list", Value::Null)?;
        Ok(result.get("sessions").and_then(Value::as_array).map_or(0, Vec::len))
    }

    /// Ask the host to exit. Without `force` a host with sessions stays: `false`.
    pub fn shutdown(&mut self, force: bool) -> Result<bool> {
        let result = self.call("shutdown", json!({ "force": force }))?;
        Ok(result.get("stopping").and_then(Value::as_bool).unwrap_or(false))
    }

    fn write_frame(&mut self, body: &[u8]) -> io::Result<()> {
        let len =
            u32::try_from(body.len()).ok().filter(|len| *len as usize <= MAX_FRAME).ok_or_else(|| io::Error::other("frame too long"))?;
        self.stream.write_all(&len.to_le_bytes())?;
        self.stream.write_all(body)?;
        self.stream.flush()
    }

    fn read_frame(&mut self) -> io::Result<Vec<u8>> {
        let mut len = [0u8; 4];
        self.stream.read_exact(&mut len)?;
        let len = u32::from_le_bytes(len) as usize;
        if len > MAX_FRAME {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too long"));
        }
        let mut body = vec![0u8; len];
        self.stream.read_exact(&mut body)?;
        Ok(body)
    }
}
