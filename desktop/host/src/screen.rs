//! The screen model of a session, behind a trait. `Vt100Screen` is on `vt100` 0.18; the
//! fallback named in the ADR (`alacritty_terminal`) would be a second implementation.

use std::fmt::Write as _;
use std::num::NonZeroU16;
use std::path::{Path, PathBuf};

/// Lines of history kept in the model. Clients get their scrollback from the ring instead.
pub const HISTORY: usize = 1000;

/// Input modes the program in the terminal has asked for.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Modes {
    pub bracketed_paste: bool,
    pub application_cursor: bool,
    pub alternate_screen: bool,
    pub mouse: bool,
    /// `?9001h`. Not from the program: a Windows pseudo-console that understands key events as
    /// `ESC [ Vk;Sc;Uc;Kd;Cs;Rc _` asks for them when it starts. See `keys::for_console`.
    pub win32_input: bool,
}

pub trait Screen: Send {
    fn feed(&mut self, bytes: &[u8]);
    fn resize(&mut self, cols: u16, rows: u16);
    /// Visible rows, right-trimmed, joined with `\n` (`tmux capture-pane -p`).
    fn plain(&self) -> String;
    /// The same with SGR sequences and nothing else (`capture-pane -p -e`). Every row starts
    /// in the default style and returns to it, so rows can be read one by one.
    fn styled(&self) -> String;
    /// The last `lines` lines of history and screen, without the blank rows at the end.
    fn tail(&self, lines: usize) -> String;
    /// Bytes that reproduce the current screen and input modes on a freshly reset terminal.
    fn redraw(&self) -> Vec<u8>;
    fn modes(&self) -> Modes;
    /// Row and column of the cursor, counted from 1: the answer to `ESC [ 6 n`.
    fn cursor(&self) -> (u16, u16);
    /// From OSC 0 and OSC 2.
    fn title(&self) -> Option<&str>;
    /// From OSC 7 (`file://host/path`) and OSC 9;9 (`"path"`, ConEmu's form, which the
    /// PowerShell and cmd prompts of ghostdev emit).
    fn cwd(&self) -> Option<&Path>;
}

#[derive(Default)]
struct Osc {
    title: Option<String>,
    cwd: Option<PathBuf>,
    win32_input: bool,
}

impl vt100::Callbacks for Osc {
    fn unhandled_csi(&mut self, _: &mut vt100::Screen, i1: Option<u8>, _: Option<u8>, params: &[&[u16]], c: char) {
        if i1 == Some(b'?') && matches!(c, 'h' | 'l') && params.contains(&&[9001][..]) {
            self.win32_input = c == 'h';
        }
    }

    fn set_window_title(&mut self, _: &mut vt100::Screen, title: &[u8]) {
        self.title = Some(String::from_utf8_lossy(title).into_owned());
    }

    fn unhandled_osc(&mut self, _: &mut vt100::Screen, params: &[&[u8]]) {
        match params {
            [b"7", url, ..] => {
                let url = String::from_utf8_lossy(url);
                // file://host/path: the path starts at the first slash after the host.
                let Some(rest) = url.strip_prefix("file://") else { return };
                let Some(slash) = rest.find('/') else { return };
                let mut path = percent_decode(&rest[slash..]);
                // file:///C:/Users/x on Windows
                let b = path.as_bytes();
                if b.len() > 2 && b[2] == b':' && b[1].is_ascii_alphabetic() {
                    path.remove(0);
                }
                self.cwd = Some(PathBuf::from(path));
            }
            // A path may contain ';', which separates OSC parameters: join them again.
            [b"9", b"9", path @ ..] if !path.is_empty() => {
                let joined = path.iter().map(|p| String::from_utf8_lossy(p)).collect::<Vec<_>>().join(";");
                let path = joined.trim_matches('"');
                if !path.is_empty() {
                    self.cwd = Some(PathBuf::from(path));
                }
            }
            _ => {}
        }
    }
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = (bytes[i] == b'%').then(|| text.get(i + 1..i + 3)).flatten().and_then(|h| u8::from_str_radix(h, 16).ok());
        match hex {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub struct Vt100Screen {
    parser: vt100::Parser<Osc>,
}

fn dim(n: u16) -> NonZeroU16 {
    NonZeroU16::new(n).unwrap_or(NonZeroU16::MIN)
}

impl Vt100Screen {
    pub fn new(cols: u16, rows: u16) -> Self {
        Self { parser: vt100::Parser::new_with_callbacks(dim(rows), dim(cols), HISTORY, Osc::default()) }
    }

    fn size(&self) -> (u16, u16) {
        let (rows, cols) = self.parser.screen().size();
        (rows.get(), cols.get())
    }
}

/// Rows of the current view, right-trimmed.
fn view(screen: &vt100::Screen) -> Vec<String> {
    let cols = screen.size().1.get();
    screen.rows(0, cols).map(|row| row.trim_end().to_string()).collect()
}

/// The style of a cell as the parameters of one SGR sequence, after `0`.
fn sgr(cell: &vt100::Cell) -> String {
    let mut out = String::new();
    for (on, code) in [(cell.bold(), 1), (cell.dim(), 2), (cell.italic(), 3), (cell.underline(), 4), (cell.inverse(), 7)] {
        if on {
            let _ = write!(out, ";{code}");
        }
    }
    for (color, base) in [(cell.fgcolor(), 30u16), (cell.bgcolor(), 40)] {
        let _ = match color {
            vt100::Color::Default => Ok(()),
            vt100::Color::Idx(i) if i < 8 => write!(out, ";{}", base + u16::from(i)),
            vt100::Color::Idx(i) if i < 16 => write!(out, ";{}", base + 60 + u16::from(i) - 8),
            vt100::Color::Idx(i) => write!(out, ";{};5;{i}", base + 8),
            vt100::Color::Rgb(r, g, b) => write!(out, ";{};2;{r};{g};{b}", base + 8),
        };
    }
    out
}

impl Screen for Vt100Screen {
    fn feed(&mut self, bytes: &[u8]) {
        self.parser.process(bytes);
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        self.parser.screen_mut().set_size(dim(rows), dim(cols));
    }

    fn plain(&self) -> String {
        view(self.parser.screen()).join("\n")
    }

    fn styled(&self) -> String {
        let screen = self.parser.screen();
        let (rows, cols) = self.size();
        let mut lines = Vec::with_capacity(rows as usize);
        for row in 0..rows {
            // (style, text) per cell; blank default cells at the end are dropped, as in plain().
            let mut cells: Vec<(String, &str)> = Vec::with_capacity(cols as usize);
            for col in 0..cols {
                let Some(cell) = screen.cell(row, col) else { continue };
                if cell.is_wide_continuation() {
                    continue;
                }
                cells.push((sgr(cell), if cell.has_contents() { cell.contents() } else { " " }));
            }
            while cells.last().is_some_and(|(style, text)| style.is_empty() && text.trim().is_empty()) {
                cells.pop();
            }
            let mut line = String::new();
            let mut current = "";
            for (style, text) in &cells {
                if style != current {
                    let _ = write!(line, "\x1b[0{style}m");
                    current = style;
                }
                line.push_str(text);
            }
            if !current.is_empty() {
                line.push_str("\x1b[0m");
            }
            lines.push(line);
        }
        lines.join("\n")
    }

    fn tail(&self, lines: usize) -> String {
        // Scrolling the view is the only way to read history in vt100, and it changes the
        // screen, so it is done on a copy. `peek` is rare.
        let mut screen = self.parser.screen().clone();
        let rows = self.size().0 as usize;
        screen.set_scrollback(usize::MAX);
        let mut left = screen.scrollback().min(lines); // history rows still to read, oldest first
        let mut all = Vec::new();
        while left > 0 {
            screen.set_scrollback(left);
            let page = left.min(rows); // the first `page` rows of this view are history
            all.extend(view(&screen).into_iter().take(page));
            left -= page;
        }
        screen.set_scrollback(0);
        all.extend(view(&screen));
        while all.last().is_some_and(|l| l.is_empty()) {
            all.pop();
        }
        all[all.len().saturating_sub(lines)..].join("\n")
    }

    fn redraw(&self) -> Vec<u8> {
        let screen = self.parser.screen();
        // vt100 writes the grid in use but not which one it is. Without this a client would
        // draw a full-screen program on its main screen and keep it there after the program
        // leaves the alternate one.
        let mut out = if screen.alternate_screen() { b"\x1b[?1049h".to_vec() } else { Vec::new() };
        out.extend_from_slice(screen.state_formatted().as_bytes());
        out
    }

    fn cursor(&self) -> (u16, u16) {
        let (row, col) = self.parser.screen().cursor_position();
        (row + 1, col + 1)
    }

    fn modes(&self) -> Modes {
        let screen = self.parser.screen();
        Modes {
            bracketed_paste: screen.bracketed_paste(),
            application_cursor: screen.application_cursor(),
            alternate_screen: screen.alternate_screen(),
            mouse: screen.mouse_protocol_mode() != vt100::MouseProtocolMode::None,
            win32_input: self.parser.callbacks().win32_input,
        }
    }

    fn title(&self) -> Option<&str> {
        self.parser.callbacks().title.as_deref()
    }

    fn cwd(&self) -> Option<&Path> {
        self.parser.callbacks().cwd.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(cols: u16, rows: u16, bytes: &str) -> Vt100Screen {
        let mut s = Vt100Screen::new(cols, rows);
        s.feed(bytes.as_bytes());
        s
    }

    #[test]
    fn plain_is_right_trimmed_rows() {
        let s = screen(20, 4, "one  \r\n  two\r\n");
        assert_eq!(s.plain(), "one\n  two\n\n");
    }

    #[test]
    fn styled_marks_dim_and_inverse() {
        // What the typing guard reads: SGR 2 is a placeholder, SGR 7 the cursor.
        let s = screen(40, 3, "> \x1b[7m \x1b[27m\x1b[2mTry \"fix it\"\x1b[0m\r\nplain \x1b[1;31mred\x1b[0m end");
        let styled = s.styled();
        let rows: Vec<&str> = styled.split('\n').collect();
        assert_eq!(rows[0], "> \x1b[0;7m \x1b[0;2mTry \"fix it\"\x1b[0m");
        assert_eq!(rows[1], "plain \x1b[0;1;31mred\x1b[0m end");
        assert_eq!(rows[2], "");
        assert_eq!(s.plain(), ">  Try \"fix it\"\nplain red end\n");
    }

    #[test]
    fn styled_colours() {
        let s = screen(40, 1, "\x1b[92;44ma\x1b[0;38;5;200mb\x1b[0;48;2;1;2;3mc \x1b[0m");
        assert_eq!(s.styled(), "\x1b[0;92;44ma\x1b[0;38;5;200mb\x1b[0;48;2;1;2;3mc \x1b[0m");
    }

    #[test]
    fn styled_only_holds_sgr() {
        let s = screen(30, 5, "\x1b[2J\x1b[3;5H\x1b[4munder\x1b[0m\x1b[?25l\x1b]0;title\x07");
        let styled = s.styled();
        assert_eq!(styled, "\n\n    \x1b[0;4munder\x1b[0m\n\n");
        assert_eq!(s.title(), Some("title"));
    }

    #[test]
    fn cursor_counts_from_one() {
        let mut s = Vt100Screen::new(20, 4);
        assert_eq!(s.cursor(), (1, 1));
        s.feed(b"ab\r\ncde");
        assert_eq!(s.cursor(), (2, 4));
    }

    #[test]
    fn tail_reads_history() {
        let mut s = Vt100Screen::new(20, 4);
        for i in 1..=30 {
            s.feed(format!("line {i}\r\n").as_bytes());
        }
        assert_eq!(s.tail(3), "line 28\nline 29\nline 30");
        let ten = s.tail(10);
        assert_eq!(ten.lines().next(), Some("line 21"));
        assert_eq!(ten.lines().count(), 10);
        assert_eq!(s.tail(500).lines().count(), 30);
        assert_eq!(s.plain(), "line 28\nline 29\nline 30\n"); // the view did not move
        assert_eq!(Vt100Screen::new(10, 3).tail(5), "");
    }

    #[test]
    fn history_is_bounded() {
        let mut s = Vt100Screen::new(10, 2);
        for i in 0..(HISTORY + 500) {
            s.feed(format!("{i}\r\n").as_bytes());
        }
        assert_eq!(s.tail(usize::MAX).lines().count(), HISTORY + 1);
    }

    #[test]
    fn modes_follow_the_program() {
        let mut s = Vt100Screen::new(20, 4);
        assert_eq!(s.modes(), Modes::default());
        s.feed(b"\x1b[?2004h\x1b[?1h\x1b[?1049h\x1b[?1000h");
        assert_eq!(
            s.modes(),
            Modes { bracketed_paste: true, application_cursor: true, alternate_screen: true, mouse: true, win32_input: false }
        );
        s.feed(b"\x1b[?2004l\x1b[?1l\x1b[?1049l\x1b[?1000l");
        assert_eq!(s.modes(), Modes::default());
    }

    #[test]
    fn a_console_that_takes_key_events_says_so() {
        // The two ways Windows consoles have written it: in one sequence, and on its own.
        for ask in ["\x1b[?9001;1004h", "\x1b[?9001h\x1b[?1004h"] {
            let mut s = screen(20, 4, ask);
            assert_eq!(s.modes(), Modes { win32_input: true, ..Modes::default() }, "{ask:?}");
            s.feed(b"\x1b[?2004h\x1b[?1004l");
            assert!(s.modes().win32_input && s.modes().bracketed_paste);
            s.feed(b"\x1b[?9001l");
            assert!(!s.modes().win32_input);
        }
    }

    #[test]
    fn cwd_from_osc_7_and_osc_9_9() {
        let mut s = Vt100Screen::new(20, 4);
        assert_eq!(s.cwd(), None);
        s.feed(b"\x1b]7;file://box/home/u/my%20dir\x07");
        assert_eq!(s.cwd(), Some(Path::new("/home/u/my dir")));
        s.feed(b"\x1b]7;file:///C:/Users/u\x1b\\");
        assert_eq!(s.cwd(), Some(Path::new("C:/Users/u")));
        s.feed(b"\x1b]9;9;\"C:\\Users\\u\\a;b\"\x1b\\");
        assert_eq!(s.cwd(), Some(Path::new("C:\\Users\\u\\a;b")));
        s.feed(b"\x1b]9;4;1;50\x07"); // progress, not a directory
        assert_eq!(s.cwd(), Some(Path::new("C:\\Users\\u\\a;b")));
    }

    #[test]
    fn redraw_reproduces_screen_and_modes() {
        let mut a = Vt100Screen::new(30, 6);
        a.feed(b"top\r\n\x1b[1;32mgreen\x1b[0m text\r\n\x1b[?2004h\x1b[?1hprompt> ");
        let mut b = Vt100Screen::new(30, 6);
        b.feed(b"\x1bc");
        b.feed(&a.redraw());
        assert_eq!(b.styled(), a.styled());
        assert_eq!(b.modes(), a.modes());
        assert_eq!(b.parser.screen().cursor_position(), a.parser.screen().cursor_position());

        a.feed(b"\x1b[?1049h\x1b[2J\x1b[Hfull screen app");
        let mut c = Vt100Screen::new(30, 6);
        c.feed(&a.redraw());
        assert_eq!(c.plain(), a.plain());
        assert!(c.modes().alternate_screen);
    }

    #[test]
    fn resize_keeps_the_text() {
        let mut s = screen(20, 4, "hello\r\nworld");
        s.resize(40, 10);
        assert_eq!(s.size(), (10, 40));
        assert!(s.plain().starts_with("hello\nworld"));
        s.resize(0, 0); // clamped, never a panic
        assert_eq!(s.size(), (1, 1));
    }

    /// The three recorded Claude Code screens of the server's tests, written to a terminal
    /// and read back.
    #[test]
    fn recorded_screens_survive_a_terminal() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../server/test/fixtures/screens");
        let mut seen = 0;
        for entry in std::fs::read_dir(&dir).expect("fixtures") {
            let path = entry.unwrap().path();
            let text = std::fs::read_to_string(&path).unwrap();
            let lines: Vec<&str> = text.trim_end_matches('\n').split('\n').collect();
            let cols = lines.iter().map(|l| l.chars().count()).max().unwrap() as u16 + 10;
            let mut s = Vt100Screen::new(cols, lines.len() as u16);
            s.feed(lines.join("\r\n").as_bytes());
            let want: Vec<&str> = lines.iter().map(|l| l.trim_end()).collect();
            assert_eq!(s.plain(), want.join("\n"), "{}", path.display());
            assert_eq!(s.styled(), s.plain(), "{}", path.display());
            seen += 1;
        }
        assert_eq!(seen, 3);
    }
}
