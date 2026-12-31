use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::time::Duration;

/// A loopback TCP port that was free a moment ago. The listener is closed before
/// returning, so another process can take the port first: the caller's health check
/// is what notices (the server exits when it cannot bind).
pub fn free_port() -> io::Result<u16> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    Ok(listener.local_addr()?.port())
}

/// Whether nothing listens on that loopback port.
pub fn is_free(port: u16) -> bool {
    port != 0 && TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok()
}

/// `GET <path>` on `127.0.0.1:<port>`; the status and the body, at most `limit` bytes. The
/// answer must be a plain one (`Content-Length`, no chunks), as the server's own routes for
/// the shell send.
pub fn http_get(port: u16, path: &str, timeout: Duration, limit: usize) -> io::Result<(u16, Vec<u8>)> {
    let bad = |what: &str| io::Error::new(io::ErrorKind::InvalidData, what.to_string());
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&address, timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    let request = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes())?;
    const HEAD: usize = 16 * 1024;
    let mut answer = Vec::new();
    stream.take((HEAD + limit) as u64).read_to_end(&mut answer)?;
    let end = answer.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| bad("not an HTTP response"))?;
    let head = std::str::from_utf8(&answer[..end]).map_err(|_| bad("not an HTTP response"))?;
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|line| line.strip_prefix("HTTP/"))
        .and_then(|line| line.split_ascii_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| bad("not an HTTP response"))?;
    let length = lines
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok());
    let body = answer.split_off(end + 4);
    match length {
        Some(length) if length == body.len() && length <= limit => Ok((status, body)),
        // The status of a refusal is enough; its body may come in chunks.
        _ if status != 200 => Ok((status, Vec::new())),
        _ => Err(bad("the answer is cut off, too long or in chunks")),
    }
}

/// `GET <path>` on `127.0.0.1:<port>`; the HTTP status. Enough for `/api/healthz`.
pub fn http_status(port: u16, path: &str, timeout: Duration) -> io::Result<u16> {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&address, timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    // One write: a request sent in pieces can meet a peer that answers the first piece and
    // closes, which Windows turns into a reset that takes the answer with it.
    let request = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes())?;
    let mut head = [0u8; 64];
    let mut filled = 0;
    while filled < head.len() && !head[..filled].contains(&b'\n') {
        match stream.read(&mut head[filled..])? {
            0 => break,
            n => filled += n,
        }
    }
    // "HTTP/1.1 200 OK"
    let line = std::str::from_utf8(&head[..filled]).unwrap_or("");
    let mut words = line.split_ascii_whitespace();
    match (words.next(), words.next().and_then(|code| code.parse::<u16>().ok())) {
        (Some(version), Some(code)) if version.starts_with("HTTP/") => Ok(code),
        _ => Err(io::Error::new(io::ErrorKind::InvalidData, "not an HTTP response")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn serve_once(reply: &'static [u8]) -> u16 {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            // The whole request is read before answering: closing a socket with unread input
            // is a reset on Windows, and the client would lose the reply.
            let mut request = Vec::new();
            let mut piece = [0u8; 512];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                match stream.read(&mut piece) {
                    Ok(n) if n > 0 => request.extend_from_slice(&piece[..n]),
                    _ => break,
                }
            }
            let _ = stream.write_all(reply);
            let _ = stream.shutdown(std::net::Shutdown::Write);
            let _ = stream.read(&mut piece); // until the client has closed
        });
        port
    }

    #[test]
    fn free_port_can_be_bound_again() {
        let port = free_port().unwrap();
        assert_ne!(port, 0);
        TcpListener::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
    }

    #[test]
    fn reads_the_status_code() {
        let timeout = Duration::from_secs(2);
        assert_eq!(http_status(serve_once(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"), "/api/healthz", timeout).unwrap(), 200);
        assert_eq!(http_status(serve_once(b"HTTP/1.1 503 Service Unavailable\r\n\r\n"), "/x", timeout).unwrap(), 503);
        assert!(http_status(serve_once(b"SSH-2.0-OpenSSH\r\n"), "/x", timeout).is_err());
        assert!(http_status(serve_once(b""), "/x", timeout).is_err());
    }

    #[test]
    fn reads_a_body_of_known_length() {
        let get = |reply| http_get(serve_once(reply), "/x", Duration::from_secs(2), 10);
        assert_eq!(get(b"HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\n{\"a\"").unwrap(), (200, b"{\"a\"".to_vec()));
        assert_eq!(get(b"HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n0\r\n\r\n").unwrap(), (403, Vec::new()));
        assert!(get(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\ncut").is_err());
        assert!(get(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n12345678901").is_err());
        assert!(get(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n").is_err());
        assert!(get(b"SSH-2.0-OpenSSH\r\n").is_err());
    }

    #[test]
    fn nothing_listening_is_an_error() {
        let port = free_port().unwrap();
        assert!(http_status(port, "/api/healthz", Duration::from_millis(300)).is_err());
    }
}
