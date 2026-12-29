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

#[cfg(test)]
mod tests {
    use super::*;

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
