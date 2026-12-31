//! Links that leave the application: the sign-in page of an AI service, a pull request, a
//! page of the documentation. The window never goes there (`nav`); the user's own browser
//! does, where they are signed in and can see the address.

use std::io;
use std::process::{Command, Stdio};

use crate::appimage::restore_env;

/// Longer than any sign-in address, and within what Windows hands to a browser.
const MAX_LENGTH: usize = 2048;

/// `true` for an address that may be handed to the system: `http` or `https`, a plain host,
/// no user name in front of it, and only printable ASCII without quotes, spaces or
/// backslashes, so that it is one argument of a command line whoever reads it. Any other
/// scheme (`file:`, `ms-settings:`, `ghostdev:`) could start a program and is refused.
pub fn allowed(url: &str) -> bool {
    if url.len() > MAX_LENGTH
        || !url.bytes().all(|b| b.is_ascii_graphic() && !matches!(b, b'"' | b'\'' | b'`' | b'\\' | b'<' | b'>' | b'^' | b'|'))
    {
        return false;
    }
    let Some((scheme, rest)) = url.split_once("://") else { return false };
    if !matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https") {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = match authority.rsplit_once(':') {
        Some((host, port)) if !authority.ends_with(']') => {
            if port.parse::<u16>().is_err() {
                return false;
            }
            host
        }
        _ => authority,
    };
    let name = |host: &str| host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
    let ipv6 = |host: &str| {
        host.strip_prefix('[')
            .and_then(|h| h.strip_suffix(']'))
            .is_some_and(|h| h.bytes().all(|b| b.is_ascii_hexdigit() || matches!(b, b':' | b'.')))
    };
    !host.is_empty() && (name(host) || ipv6(host))
}

/// The program and arguments that open `url` in the default browser. No shell is involved:
/// `cmd /c start` would read `&` in an address as the end of the command.
fn command(url: &str) -> (String, Vec<String>) {
    if cfg!(windows) {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        (format!(r"{root}\System32\rundll32.exe"), vec!["url.dll,FileProtocolHandler".into(), url.into()])
    } else if cfg!(target_os = "macos") {
        ("/usr/bin/open".into(), vec![url.into()])
    } else {
        ("xdg-open".into(), vec![url.into()])
    }
}

/// Open `url` in the user's browser. Returns at once; an address that is not `allowed` is an
/// error and starts nothing.
pub fn open(url: &str) -> io::Result<()> {
    if !allowed(url) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a web address"));
    }
    let (program, args) = command(url);
    let mut program = Command::new(program);
    restore_env(&mut program);
    let mut child = program.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{allowed, command, open};

    const SIGN_IN: &str = "https://claude.ai/oauth/authorize?code=true&client_id=x&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile+user%3Ainference&state=a_b-c";

    #[test]
    fn web_addresses_pass() {
        for url in [
            SIGN_IN,
            "https://auth.openai.com/codex/device",
            "https://github.com/login/device",
            "http://192.168.1.5:3000/",
            "http://[::1]:3000/x",
            "HTTPS://example.com",
        ] {
            assert!(allowed(url), "{url}");
        }
    }

    #[test]
    fn whatever_could_start_a_program_or_split_a_command_does_not() {
        for url in [
            "",
            "claude.ai",
            "file:///C:/Windows/System32/calc.exe",
            "ms-settings:privacy",
            "javascript:alert(1)",
            "ghostdev://open",
            "https://",
            "https:///path",
            "https://user@evil.example/",
            "https://claude.ai:443@evil.example/",
            "https://claude.ai:port/",
            "https://example.com/a b",
            "https://example.com/\"&calc",
            "https://example.com/\\\\server\\share",
            "https://example.com/\r\nx",
            "https://ex\u{e4}mple.com/",
            "--help",
        ] {
            assert!(!allowed(url), "{url}");
            assert!(open(url).is_err(), "{url}");
        }
        assert!(!allowed(&format!("https://example.com/{}", "a".repeat(2048))));
    }

    #[test]
    fn the_address_is_one_argument_and_no_shell_reads_it() {
        let (program, args) = command(SIGN_IN);
        assert_eq!(args.last().map(String::as_str), Some(SIGN_IN));
        assert!(!program.contains("cmd") && !program.ends_with("sh"), "{program}");
    }
}
