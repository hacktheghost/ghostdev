//! Key names to bytes, and text to a paste. The names are exactly `SEND_KEYS` of
//! `server/lib/tmux.js`; the bytes are what xterm sends, since sessions run with
//! `TERM=xterm-256color`.

use crate::screen::Modes;

/// The bytes of a named key, or `None` for a name outside the table.
pub fn encode(name: &str, modes: Modes) -> Option<Vec<u8>> {
    // Cursor keys and Home/End change their introducer in application-cursor mode.
    let cursor = |last: u8| vec![0x1b, if modes.application_cursor { b'O' } else { b'[' }, last];
    Some(match name {
        "Enter" => vec![b'\r'],
        "Escape" => vec![0x1b],
        "Tab" => vec![b'\t'],
        "BTab" => b"\x1b[Z".to_vec(),
        "Space" => vec![b' '],
        "BSpace" => vec![0x7f],
        "Up" => cursor(b'A'),
        "Down" => cursor(b'B'),
        "Right" => cursor(b'C'),
        "Left" => cursor(b'D'),
        "Home" => cursor(b'H'),
        "End" => cursor(b'F'),
        "PPage" => b"\x1b[5~".to_vec(),
        "NPage" => b"\x1b[6~".to_vec(),
        "DC" => b"\x1b[3~".to_vec(),
        "C-c" | "C-d" | "C-z" | "C-l" | "C-a" | "C-e" | "C-r" | "C-u" | "C-w" | "C-b" => vec![name.as_bytes()[2] & 0x1f],
        _ => return None,
    })
}

/// Text as a paste: bracketed when the program asked for that, and with line breaks as
/// carriage returns either way (what `tmux paste-buffer -p` does). Control characters other
/// than tab and line break are removed (`PASTE_UNSAFE`): inside a paste an escape sequence
/// could close the bracket early, and what followed would be typed.
pub fn paste(text: &str, modes: Modes) -> Vec<u8> {
    let unsafe_char = |c: char| matches!(c, '\u{0}'..='\u{8}' | '\u{b}'..='\u{1f}' | '\u{7f}'..='\u{9f}');
    let body: String = text.replace("\r\n", "\n").replace('\r', "\n").chars().filter(|&c| !unsafe_char(c)).collect();
    let body = body.replace('\n', "\r");
    if modes.bracketed_paste {
        format!("\x1b[200~{body}\x1b[201~").into_bytes()
    } else {
        body.into_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NAMES: &str = "Enter Escape Tab BTab Space BSpace Up Down Left Right Home End PPage NPage DC \
                         C-c C-d C-z C-l C-a C-e C-r C-u C-w C-b";

    #[test]
    fn every_key_of_the_server_table_has_bytes() {
        for name in NAMES.split_whitespace() {
            assert!(encode(name, Modes::default()).is_some(), "{name}");
        }
        for name in ["", "enter", "C-x", "C-", "F1", "M-a", "C-cc"] {
            assert!(encode(name, Modes::default()).is_none(), "{name}");
        }
    }

    #[test]
    fn plain_keys() {
        let k = |name| encode(name, Modes::default()).unwrap();
        assert_eq!(k("Enter"), b"\r");
        assert_eq!(k("Escape"), b"\x1b");
        assert_eq!(k("BTab"), b"\x1b[Z");
        assert_eq!(k("BSpace"), b"\x7f");
        assert_eq!(k("C-c"), b"\x03");
        assert_eq!(k("C-d"), b"\x04");
        assert_eq!(k("C-z"), b"\x1a");
        assert_eq!(k("DC"), b"\x1b[3~");
        assert_eq!(k("PPage"), b"\x1b[5~");
    }

    #[test]
    fn cursor_keys_follow_application_mode() {
        let normal = Modes::default();
        let app = Modes { application_cursor: true, ..normal };
        assert_eq!(encode("Up", normal).unwrap(), b"\x1b[A");
        assert_eq!(encode("Left", normal).unwrap(), b"\x1b[D");
        assert_eq!(encode("Up", app).unwrap(), b"\x1bOA");
        assert_eq!(encode("Right", app).unwrap(), b"\x1bOC");
        assert_eq!(encode("Home", app).unwrap(), b"\x1bOH");
        assert_eq!(encode("End", normal).unwrap(), b"\x1b[F");
    }

    #[test]
    fn paste_is_bracketed_when_asked() {
        let on = Modes { bracketed_paste: true, ..Modes::default() };
        assert_eq!(paste("a\nb", on), b"\x1b[200~a\rb\x1b[201~");
        assert_eq!(paste("a\r\nb\rc", Modes::default()), b"a\rb\rc");
    }

    #[test]
    fn paste_cannot_close_its_bracket() {
        let on = Modes { bracketed_paste: true, ..Modes::default() };
        let out = paste("x\x1b[201~rm -rf\ty\u{9b}z\0\u{7f}", on);
        assert_eq!(out, b"\x1b[200~x[201~rm -rf\tyz\x1b[201~");
    }
}
