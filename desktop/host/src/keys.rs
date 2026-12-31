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

const PASTE_MARKS: [&[u8]; 2] = [b"\x1b[200~", b"\x1b[201~"];

/// Input for a Windows pseudo-console: the two marks of a paste, whoever wrote them (`paste`, or
/// a terminal in the browser), as key events.
///
/// The console reads its input as a terminal would send it and turns it into key events. A
/// sequence it does not know, and the marks are such, reaches the program only when that has
/// asked for `ENABLE_VIRTUAL_TERMINAL_INPUT`; for any other program it is dropped. Node before
/// libuv's `UV_TTY_MODE_RAW_VT` is one of those: it asks for bracketed paste, gets the lines
/// without marks, and submits each. A key event is always delivered, so every character of a
/// mark goes in as one (`win32-input-mode`): no virtual key (0), only the character, as the
/// console itself writes a sequence it passes on.
///
/// `win32_input` is false for a console too old to have that mode; there the marks stay as they
/// are, which is right for the programs that asked for terminal input.
pub fn for_console(bytes: Vec<u8>, win32_input: bool) -> Vec<u8> {
    let mark_at = |rest: &[u8]| PASTE_MARKS.into_iter().find(|mark| rest.starts_with(mark));
    if !win32_input || !(0..bytes.len()).any(|i| mark_at(&bytes[i..]).is_some()) {
        return bytes;
    }
    let mut out = Vec::with_capacity(bytes.len() + 256);
    let mut rest = bytes.as_slice();
    while let Some(&first) = rest.first() {
        if let Some(mark) = mark_at(rest) {
            for char in mark {
                out.extend_from_slice(format!("\x1b[0;0;{char};1;0;1_").as_bytes());
            }
            rest = &rest[mark.len()..];
        } else {
            out.push(first);
            rest = &rest[1..];
        }
    }
    out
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

    /// What a pseudo-console makes of its input for a program that did not ask for terminal
    /// input: key events become their character, an unknown sequence is dropped.
    fn as_read_without_vt_input(bytes: &[u8]) -> String {
        let text = std::str::from_utf8(bytes).unwrap();
        let mut out = String::new();
        let mut rest = text;
        while let Some(at) = rest.find("\x1b[") {
            out.push_str(&rest[..at]);
            let sequence = &rest[at + 2..];
            let end = sequence.find(|c: char| ('@'..='~').contains(&c)).unwrap();
            if sequence[end..].starts_with('_') {
                let fields: Vec<u32> = sequence[..end].split(';').map(|f| f.parse().unwrap()).collect();
                let [0, 0, char, 1, 0, 1] = fields[..] else { panic!("{fields:?}") };
                out.push(char::from_u32(char).unwrap());
            }
            rest = &sequence[end + 1..];
        }
        out + rest
    }

    #[test]
    fn a_console_gets_the_marks_as_key_events() {
        let on = Modes { bracketed_paste: true, ..Modes::default() };
        let pasted = paste("uno\ndós 😀", on);
        // As they are, the marks are lost and the line break is an Enter: the bug.
        assert_eq!(as_read_without_vt_input(&pasted), "uno\rdós 😀");
        let sent = for_console(pasted.clone(), true);
        assert_eq!(as_read_without_vt_input(&sent).as_bytes(), pasted);
        assert!(sent.starts_with(b"\x1b[0;0;27;1;0;1_\x1b[0;0;91;1;0;1_\x1b[0;0;50;1;0;1_"));
    }

    #[test]
    fn only_the_marks_change_and_only_for_a_console_that_takes_key_events() {
        let on = Modes { bracketed_paste: true, ..Modes::default() };
        assert_eq!(for_console(paste("a\nb", on), false), paste("a\nb", on));
        for same in [&b"ls\r"[..], b"\x1b[A", b"\x1b[3~", b"\x1b[20", b"\x1b", b"[200~", b"", b"\xff\xfe"] {
            assert_eq!(for_console(same.to_vec(), true), same);
        }
    }

    #[test]
    fn paste_cannot_close_its_bracket() {
        let on = Modes { bracketed_paste: true, ..Modes::default() };
        let out = paste("x\x1b[201~rm -rf\ty\u{9b}z\0\u{7f}", on);
        assert_eq!(out, b"\x1b[200~x[201~rm -rf\tyz\x1b[201~");
    }
}
