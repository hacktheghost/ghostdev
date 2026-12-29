//! Windows process tree: a Job Object per session. **Not implemented** (phase 5 of
//! docs/desktop-plan.md); this file only fixes the shape so that the rest of the host
//! compiles for Windows. Nothing here was built or run on Windows.
//!
//! What phase 5 puts here, with `win32job` 2.1 (or the `windows` crate):
//! - `new`: `Job::create()` with `limit_kill_on_job_close`, so the processes die with the
//!   host's handle even if the host crashes.
//! - `adopt`: `AssignProcessToJobObject` with the child's handle (`portable-pty` exposes it as
//!   `Child::as_raw_handle`). The child has already started by then, so a grandchild it
//!   spawned in between can escape; the fix is a `Pty` that creates the process suspended,
//!   assigns the job and resumes (ADR section 5.1).
//! - `list`: `QueryInformationJobObject(JobObjectBasicProcessIdList)`, then a Toolhelp
//!   snapshot for parent pid and image name.
//! - `kill_all`: `TerminateJobObject`.
//! - `foreground`, `cwd`: a console has no foreground process group; return the newest
//!   process of the job and `None`. The shell reports its directory with OSC 9;9 instead.
//! - `resume`: nothing; there is no Ctrl+Z.
//! - `ports`: `GetExtendedTcpTable(TCP_TABLE_OWNER_PID_LISTENER)` filtered by the job's pids.

use std::io;
use std::path::PathBuf;

use super::{Port, Proc, ProcessTree};
use crate::pty::Child;

/// Nothing to share on Windows: each job lists its own processes.
pub struct Snapshot;

impl Snapshot {
    pub fn take() -> Snapshot {
        Snapshot
    }
}

pub struct JobTree;

impl JobTree {
    pub fn new() -> Self {
        JobTree
    }
}

impl ProcessTree for JobTree {
    fn adopt(&mut self, _child: &dyn Child) -> io::Result<()> {
        todo!("phase 5: AssignProcessToJobObject")
    }
    fn list_in(&self, _all: &Snapshot) -> Vec<Proc> {
        todo!("phase 5: JobObjectBasicProcessIdList")
    }
    fn kill_all(&mut self) {
        todo!("phase 5: TerminateJobObject")
    }
    fn foreground(&self) -> Option<Proc> {
        todo!("phase 5")
    }
    fn cwd(&self, _pid: u32) -> Option<PathBuf> {
        None
    }
    fn resume(&self, _pid: u32) {}
    fn ports(&self) -> Vec<Port> {
        todo!("phase 5: GetExtendedTcpTable")
    }
}
