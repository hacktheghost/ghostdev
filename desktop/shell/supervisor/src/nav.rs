//! Which addresses the main window may navigate to: the bundled pages and the
//! gateway on loopback. Everything else is cancelled by the shell.

/// `true` for the application's own pages (`tauri://localhost`, and
/// `http(s)://tauri.localhost` as WebView2 serves them), `about:blank`, and
/// `http://127.0.0.1:<port>` with exactly that authority. With `port` given, only
/// that port; without, any (the port changes when the server is restarted).
pub fn allowed(url: &str, port: Option<u16>) -> bool {
    if url == "about:blank" {
        return true;
    }
    let Some((scheme, rest)) = url.split_once("://") else { return false };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    match (scheme.to_ascii_lowercase().as_str(), authority) {
        ("tauri", "localhost") | ("http" | "https", "tauri.localhost") => true,
        ("http", authority) => match authority.strip_prefix("127.0.0.1:") {
            // Digits only: no user info, no second host behind an `@`.
            Some(digits) if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) => {
                digits.parse::<u16>().is_ok_and(|found| found != 0 && port.is_none_or(|wanted| wanted == found))
            }
            _ => false,
        },
        _ => false,
    }
}

/// `true` for a page of the gateway on `port`, and not for one of the application's own.
pub fn gateway(url: &str, port: u16) -> bool {
    url.get(..7).is_some_and(|scheme| scheme.eq_ignore_ascii_case("http://")) && !url[7..].starts_with("tauri.") && allowed(url, Some(port))
}

#[cfg(test)]
mod tests {
    use super::{allowed, gateway};

    #[test]
    fn own_pages_and_the_gateway_pass() {
        for url in [
            "about:blank",
            "tauri://localhost",
            "tauri://localhost/index.html",
            "http://tauri.localhost/quit.html",
            "https://tauri.localhost/",
            "http://127.0.0.1:4100",
            "http://127.0.0.1:4100/api/local/enter?k=abc",
            "HTTP://127.0.0.1:4100/#/x",
        ] {
            assert!(allowed(url, None), "{url}");
        }
        assert!(allowed("http://127.0.0.1:4100/", Some(4100)));
    }

    #[test]
    fn the_gateway_is_one_port() {
        assert!(gateway("http://127.0.0.1:4100/#/x", 4100));
        for url in [
            "",
            "about:blank",
            "tauri://localhost/",
            "http://tauri.localhost/",
            "http://127.0.0.1:4101/",
            "http://127.0.0.1:4100@evil.example/",
            "h\u{e4}ttp://",
        ] {
            assert!(!gateway(url, 4100), "{url}");
        }
    }

    #[test]
    fn everything_else_is_refused() {
        for url in [
            "",
            "about:srcdoc",
            "https://example.com/",
            "http://localhost:4100/",
            "https://127.0.0.1:4100/",
            "http://127.0.0.1/",
            "http://127.0.0.1:/",
            "http://127.0.0.1:0/",
            "http://127.0.0.1:99999/",
            "http://127.0.0.1:4100@evil.example/",
            "http://user@127.0.0.1:4100/",
            "http://127.0.0.1:4100.evil.example/",
            "http://127.0.0.10:4100/",
            "http://tauri.localhost.evil.example/",
            "tauri://evil.example/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ghostdev://open",
        ] {
            assert!(!allowed(url, None), "{url}");
        }
        assert!(!allowed("http://127.0.0.1:4101/", Some(4100)));
    }
}
