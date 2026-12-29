use std::time::Duration;

/// Delay before restarting a child that died: 0.5 s, doubling, at most 30 s.
/// A child that then stays up for `STABLE` counts as recovered; one that keeps dying
/// is given up on after `MAX_ATTEMPTS` restarts in a row.
#[derive(Debug, Clone, Default)]
pub struct Backoff {
    attempts: u32,
}

impl Backoff {
    pub const FIRST: Duration = Duration::from_millis(500);
    pub const MAX: Duration = Duration::from_secs(30);
    pub const STABLE: Duration = Duration::from_secs(60);
    pub const MAX_ATTEMPTS: u32 = 6;

    /// The delay before the next restart, or `None` when it is time to give up.
    pub fn next_delay(&mut self) -> Option<Duration> {
        if self.attempts >= Self::MAX_ATTEMPTS {
            return None;
        }
        let delay = Self::FIRST.saturating_mul(1u32 << self.attempts.min(16)).min(Self::MAX);
        self.attempts += 1;
        Some(delay)
    }

    /// Call with how long the child ran before it died (or has been running).
    pub fn ran_for(&mut self, uptime: Duration) {
        if uptime >= Self::STABLE {
            self.attempts = 0;
        }
    }

    pub fn attempts(&self) -> u32 {
        self.attempts
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doubles_caps_and_gives_up() {
        let mut b = Backoff::default();
        let delays: Vec<u64> = std::iter::from_fn(|| b.next_delay()).map(|d| d.as_millis() as u64).collect();
        assert_eq!(delays, [500, 1000, 2000, 4000, 8000, 16000]);
        assert_eq!(b.next_delay(), None);
        assert_eq!(b.attempts(), Backoff::MAX_ATTEMPTS);
    }

    #[test]
    fn a_stable_run_resets_a_short_one_does_not() {
        let mut b = Backoff::default();
        b.next_delay();
        b.next_delay();
        b.ran_for(Duration::from_secs(5));
        assert_eq!(b.next_delay(), Some(Duration::from_secs(2)));
        b.ran_for(Backoff::STABLE);
        assert_eq!(b.next_delay(), Some(Backoff::FIRST));
    }

    #[test]
    fn never_exceeds_the_cap() {
        let mut b = Backoff { attempts: 5 };
        assert!(b.next_delay().unwrap() <= Backoff::MAX);
    }
}
