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

/// `GET <path>` on `127.0.0.1:<port>`; the HTTP status. Enough for `/api/healthz`.
pub fn http_status(port: u16, path: &str, timeout: Duration) -> io::Result<u16> {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&address, timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    write!(stream, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")?;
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
            let mut request = [0u8; 512];
            let _ = stream.read(&mut request);
            let _ = stream.write_all(reply);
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
    fn nothing_listening_is_an_error() {
        let port = free_port().unwrap();
        assert!(http_status(port, "/api/healthz", Duration::from_millis(300)).is_err());
    }
}
