/// What Quit does to the sessions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuitMode {
    /// Stop the server and leave the host running: agents keep working with no window.
    /// The next start of the application finds the host again.
    KeepAgents,
    /// Stop the server, then tell the host to end every session and exit.
    StopAll,
}

/// The setting behind Quit. Owner decision P1 of `docs/adr/0001-desktop-app.md` is still
/// open; until it is taken the default is `Ask`, which the ADR proposes: no silent choice
/// either way while a session is alive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum QuitPolicy {
    #[default]
    Ask,
    KeepAgents,
    StopAll,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuitDecision {
    Proceed(QuitMode),
    /// Show the question; `sessions` is how many are alive.
    AskUser {
        sessions: usize,
    },
}

impl QuitPolicy {
    /// With no live session there is nothing to keep and nothing to ask: stop everything.
    pub fn decide(self, live_sessions: usize) -> QuitDecision {
        match (self, live_sessions) {
            (_, 0) => QuitDecision::Proceed(QuitMode::StopAll),
            (QuitPolicy::Ask, sessions) => QuitDecision::AskUser { sessions },
            (QuitPolicy::KeepAgents, _) => QuitDecision::Proceed(QuitMode::KeepAgents),
            (QuitPolicy::StopAll, _) => QuitDecision::Proceed(QuitMode::StopAll),
        }
    }

    /// `ask`, `keep` or `stop`, as a settings file would store it.
    pub fn parse(text: &str) -> Option<Self> {
        match text.trim().to_ascii_lowercase().as_str() {
            "ask" => Some(QuitPolicy::Ask),
            "keep" => Some(QuitPolicy::KeepAgents),
            "stop" => Some(QuitPolicy::StopAll),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_is_ask() {
        assert_eq!(QuitPolicy::default(), QuitPolicy::Ask);
    }

    #[test]
    fn nothing_alive_never_asks() {
        for policy in [QuitPolicy::Ask, QuitPolicy::KeepAgents, QuitPolicy::StopAll] {
            assert_eq!(policy.decide(0), QuitDecision::Proceed(QuitMode::StopAll));
        }
    }

    #[test]
    fn live_sessions_follow_the_policy() {
        assert_eq!(QuitPolicy::Ask.decide(3), QuitDecision::AskUser { sessions: 3 });
        assert_eq!(QuitPolicy::KeepAgents.decide(1), QuitDecision::Proceed(QuitMode::KeepAgents));
        assert_eq!(QuitPolicy::StopAll.decide(1), QuitDecision::Proceed(QuitMode::StopAll));
    }

    #[test]
    fn parses_the_stored_form() {
        assert_eq!(QuitPolicy::parse(" Keep "), Some(QuitPolicy::KeepAgents));
        assert_eq!(QuitPolicy::parse("stop"), Some(QuitPolicy::StopAll));
        assert_eq!(QuitPolicy::parse("ask"), Some(QuitPolicy::Ask));
        assert_eq!(QuitPolicy::parse("maybe"), None);
    }
}
