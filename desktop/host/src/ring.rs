//! The last raw output of a session, from which a client that attaches rebuilds its
//! scrollback.

use std::collections::VecDeque;

/// 4 MiB per session (ADR section 5.2).
pub const CAPACITY: usize = 4 * 1024 * 1024;

pub struct Ring {
    bytes: VecDeque<u8>,
    capacity: usize,
    /// True once old output has been dropped: the start is then in the middle of something.
    cut: bool,
}

impl Ring {
    pub fn new(capacity: usize) -> Self {
        Self { bytes: VecDeque::new(), capacity, cut: false }
    }

    pub fn push(&mut self, data: &[u8]) {
        let data = if data.len() > self.capacity {
            self.bytes.clear();
            self.cut = true;
            &data[data.len() - self.capacity..]
        } else {
            data
        };
        let over = (self.bytes.len() + data.len()).saturating_sub(self.capacity);
        if over > 0 {
            self.bytes.drain(..over);
            self.cut = true;
        }
        self.bytes.extend(data);
    }

    /// The content, starting after the first line break when the beginning was dropped, so
    /// that a replay does not start inside a line or an escape sequence.
    pub fn replay(&self) -> Vec<u8> {
        let skip = match (self.cut, self.bytes.iter().position(|&b| b == b'\n')) {
            (true, Some(at)) => at + 1,
            _ => 0,
        };
        self.bytes.iter().skip(skip).copied().collect()
    }
}

/// Removes from recorded output the sequences that ask the terminal a question (cursor
/// position, device attributes, colours, modes…). Replayed to a new client they would be
/// answered a second time, and the answer would reach the program as typed input.
/// A sequence cut off at the end of the data is dropped too: the redraw follows it.
pub fn strip_queries(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut i = 0;
    while i < data.len() {
        if data[i] != 0x1b {
            out.push(data[i]);
            i += 1;
            continue;
        }
        match data.get(i + 1) {
            None => break,
            Some(b'[') => {
                // Parameters and intermediates, then one final byte.
                let mut j = i + 2;
                while j < data.len() && (0x20..=0x3f).contains(&data[j]) {
                    j += 1;
                }
                let Some(&last) = data.get(j) else { break };
                if !(0x40..=0x7e).contains(&last) {
                    out.extend_from_slice(&data[i..j]); // malformed: leave it to the terminal
                    i = j;
                } else {
                    if !csi_is_query(&data[i + 2..j], last) {
                        out.extend_from_slice(&data[i..=j]);
                    }
                    i = j + 1;
                }
            }
            Some(&kind @ (b']' | b'P')) => {
                // OSC and DCS strings end with ESC \ ; an OSC also with BEL.
                let body_at = i + 2;
                let end = (body_at..data.len()).find_map(|j| match data[j] {
                    0x07 if kind == b']' => Some((j, j + 1)),
                    0x1b if data.get(j + 1) == Some(&b'\\') => Some((j, j + 2)),
                    _ => None,
                });
                let Some((body_end, next)) = end else { break };
                let body = &data[body_at..body_end];
                let query =
                    if kind == b']' { body.windows(2).any(|w| w == b";?") } else { body.starts_with(b"$q") || body.starts_with(b"+q") };
                if !query {
                    out.extend_from_slice(&data[i..next]);
                }
                i = next;
            }
            Some(_) => {
                out.push(0x1b);
                i += 1;
            }
        }
    }
    out
}

fn csi_is_query(body: &[u8], last: u8) -> bool {
    let first = body.first().copied();
    match last {
        b'n' => first != Some(b'>'),        // DSR: status, cursor position
        b'c' => true,                       // DA1, DA2, DA3
        b'q' => first == Some(b'>'),        // XTVERSION; `CSI Ps SP q` sets the cursor style
        b'u' => first == Some(b'?'),        // kitty keyboard protocol query
        b'p' => body.last() == Some(&b'$'), // DECRQM
        b't' => {
            let number: String = body.iter().take_while(|b| b.is_ascii_digit()).map(|&b| b as char).collect();
            number.parse::<u32>().is_ok_and(|n| (11..=21).contains(&n)) // window reports
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queries_are_removed_from_a_replay() {
        let keep = [
            "a",
            "\x1b[1;31m",
            "red",
            "\x1b[0m",
            "\x1b[2J",
            "\x1b[5;1H",
            "\x1b[?2004h",
            "\x1b[2 q",
            "\x1b]0;title\x07",
            "\x1b]7;file://h/p\x1b\\",
            "\x1b[!p",
            "\x1b[>1u",
            "\x1b7",
            "\x1b[8;24;80t",
            "z",
        ];
        let queries = [
            "\x1b[6n",
            "\x1b[5n",
            "\x1b[c",
            "\x1b[>0c",
            "\x1b[>0q",
            "\x1b[?u",
            "\x1b[?2026$p",
            "\x1b[18t",
            "\x1b]11;?\x07",
            "\x1b]4;1;?\x1b\\",
            "\x1bP$qm\x1b\\",
            "\x1bP+q544e\x1b\\",
        ];
        let mut mixed = String::new();
        for (i, part) in keep.iter().enumerate() {
            mixed.push_str(queries[i % queries.len()]);
            mixed.push_str(part);
        }
        assert_eq!(strip_queries(mixed.as_bytes()), keep.concat().as_bytes());
    }

    #[test]
    fn a_sequence_cut_at_the_end_is_dropped() {
        assert_eq!(strip_queries(b"ok\x1b[38;5"), b"ok");
        assert_eq!(strip_queries(b"ok\x1b]0;half a title"), b"ok");
        assert_eq!(strip_queries(b"ok\x1b"), b"ok");
        assert_eq!(strip_queries(b"a\x1b[1\nb"), b"a\x1b[1\nb");
    }

    #[test]
    fn keeps_everything_until_full() {
        let mut ring = Ring::new(16);
        ring.push(b"abc\n");
        ring.push(b"def");
        assert_eq!(ring.replay(), b"abc\ndef");
    }

    #[test]
    fn replay_starts_at_a_line_once_cut() {
        let mut ring = Ring::new(16);
        ring.push(b"0123456789\n");
        ring.push(b"line two\nxyz");
        assert_eq!(ring.bytes.len(), 16);
        assert_eq!(ring.replay(), b"line two\nxyz");
    }

    #[test]
    fn one_write_larger_than_the_ring() {
        let mut ring = Ring::new(8);
        ring.push(b"aaaa\nbbbb\ncccc\ndd");
        assert_eq!(ring.bytes.len(), 8);
        assert_eq!(ring.replay(), b"cccc\ndd");
    }

    #[test]
    fn cut_without_a_line_break_keeps_the_bytes() {
        let mut ring = Ring::new(4);
        ring.push(b"abcdefgh");
        assert_eq!(ring.replay(), b"efgh");
    }
}
