//! The processes of one session: which they are, and how all of them die.
//! Unix: the terminal sessions (setsid) of the commands started, read from `/proc`.
//! Windows: a Job Object with kill-on-close, read with the help of `table`.

use std::io;
use std::path::PathBuf;

pub use ghostdev_proto::{Port, Proc};

use crate::pty::Child;

#[cfg(any(windows, test))]
mod table;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub use unix::Snapshot;
#[cfg(windows)]
pub use windows::{create_job, Snapshot};

pub trait ProcessTree: Send {
    /// Takes in a command just started on the session's terminal, and its future children.
    fn adopt(&mut self, child: &dyn Child) -> io::Result<()>;
    /// The live processes of the session, picked from one reading of the process table.
    fn list_in(&self, all: &Snapshot) -> Vec<Proc>;
    #[cfg(test)]
    fn list(&self) -> Vec<Proc> {
        self.list_in(&Snapshot::take())
    }
    /// Ends every process of the session. Returns once they are gone or after a short wait.
    fn kill_all(&mut self);
    /// The process in the foreground of the terminal: what `pane_current_command` is in tmux.
    fn foreground(&self) -> Option<Proc>;
    /// Working directory of a process, where the platform can tell.
    fn cwd(&self, pid: u32) -> Option<PathBuf>;
    /// Continues `pid` when it is stopped (Ctrl+Z with no shell above it to bring it back).
    fn resume(&self, pid: u32);
    /// Listening TCP sockets held by the session's processes.
    fn ports(&self) -> Vec<Port>;
}

pub fn new() -> Box<dyn ProcessTree> {
    #[cfg(unix)]
    return Box::new(unix::UnixTree::default());
    #[cfg(windows)]
    return Box::new(windows::JobTree::new());
}
