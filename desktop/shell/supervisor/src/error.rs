use std::fmt;
use std::io;
use std::path::PathBuf;

/// What can go wrong while starting or stopping the stack. The shell shows `Display`.
#[derive(Debug)]
pub enum Error {
    /// A bundled file is not where the layout says.
    Missing {
        what: &'static str,
        path: PathBuf,
    },
    /// Another ghostdev desktop instance holds the state directory.
    AlreadyRunning,
    Io {
        context: String,
        source: io::Error,
    },
    /// The session host did not start, did not answer, or refused.
    Host(String),
    /// The Node server did not start or did not become healthy.
    Server(String),
}

impl Error {
    pub(crate) fn io(context: impl Into<String>, source: io::Error) -> Self {
        Error::Io { context: context.into(), source }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Missing { what, path } => write!(f, "{what} not found at {}", path.display()),
            Error::AlreadyRunning => write!(f, "ghostdev is already running"),
            Error::Io { context, source } => write!(f, "{context}: {source}"),
            Error::Host(message) => write!(f, "session host: {message}"),
            Error::Server(message) => write!(f, "server: {message}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Error::Io { source, .. } => Some(source),
            _ => None,
        }
    }
}
