//! Windows process tree: a Job Object per session.
//!
//! - The job is created with kill-on-close: when the host ends, however it ends, the system
//!   closes the handle and every process of every session dies with it.
//! - `adopt` assigns the command just started. Its children are born in the job. The command
//!   is already running when it is assigned, so a child it starts in that first instant can
//!   be outside the job; closing that gap needs a spawn that creates the process suspended,
//!   which `portable-pty` does not offer (ADR 0001, section 5.1).
//! - `list_in`: the ids of the job, with parent and image name from a Toolhelp snapshot.
//! - `kill_all`: `TerminateJobObject`. There is no hang-up to send first, as on Unix: the
//!   processes get no chance to save anything.
//! - `foreground`: a console has no foreground process group; see [`table::front`].
//! - `cwd`: not readable from outside the process; the shells report it with OSC 9;9.
//! - `resume`: nothing; there is no Ctrl+Z.
//! - `ports`: the system's tables of listening TCP sockets, for the ids of the job.
//!
//! Every `unsafe` block is one call into the system; what comes back is read by the safe
//! code of [`super::table`]. The tests are in `session.rs`: a pseudo-console must have its
//! cursor request answered before a command runs in it, and a session does that.

use std::collections::HashMap;
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::PathBuf;
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_MORE_DATA, FILETIME, INVALID_HANDLE_VALUE, NO_ERROR};
use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, TCP_TABLE_OWNER_PID_LISTENER};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
};

use super::table::{self, Entry};
use super::{Port, Proc, ProcessTree};
use crate::pty::Child;

/// `AF_INET` and `AF_INET6` of Winsock.
const FAMILIES: [u32; 2] = [2, 23];
/// The exit status of a process ended by `kill_all`.
const KILLED: u32 = 1;

/// One reading of the process table: parent and image name of every process. `tree` takes
/// one for all sessions.
pub struct Snapshot(HashMap<u32, (u32, String)>);

impl Snapshot {
    pub fn take() -> Snapshot {
        let mut all = HashMap::new();
        // SAFETY: no pointer goes in; the call returns a new handle or INVALID_HANDLE_VALUE.
        let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if raw == INVALID_HANDLE_VALUE {
            return Snapshot(all);
        }
        // SAFETY: `raw` is a valid handle that nothing else owns; OwnedHandle closes it once.
        let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        // SAFETY: the handle is an open snapshot, and `entry` is a writable PROCESSENTRY32W
        // with its size set, as the call asks.
        let mut more = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) } != 0;
        while more {
            let name = &entry.szExeFile;
            let len = name.iter().position(|c| *c == 0).unwrap_or(name.len());
            all.insert(entry.th32ProcessID, (entry.th32ParentProcessID, String::from_utf16_lossy(&name[..len])));
            // SAFETY: as for Process32FirstW above.
            more = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) } != 0;
        }
        Snapshot(all)
    }

    /// Whether the process was there, in or out of any job.
    #[cfg(test)]
    pub fn has(&self, pid: u32) -> bool {
        self.0.contains_key(&pid)
    }
}

pub struct JobTree {
    /// `None` when the system refused to create the job: then only the commands themselves
    /// can be ended, not what they started.
    job: Option<OwnedHandle>,
    /// The commands started on the terminal, oldest first. The open handle keeps the pid
    /// from being given to another process.
    leaders: Vec<(u32, OwnedHandle)>,
}

/// A new job whose processes all end when its last handle is closed. The handle is not
/// inheritable: a child holding a copy would keep the job, and itself, alive.
pub fn create_job() -> io::Result<OwnedHandle> {
    // SAFETY: both arguments may be null: default security, no name.
    let raw = unsafe { CreateJobObjectW(null(), null()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `raw` is a new job handle that nothing else owns; OwnedHandle closes it once.
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: `limits` is the structure this information class takes, alive for the call,
    // passed with its own size.
    let set = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        )
    };
    if set == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(job)
}

/// When a process started, as the 100 ns count of its creation time; 0 when unknown.
fn started(pid: u32) -> u64 {
    // SAFETY: no pointer goes in; the call returns a new handle or null.
    let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if raw.is_null() {
        return 0;
    }
    // SAFETY: `raw` is an open process handle that nothing else owns.
    let process = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut times = [FILETIME::default(); 4];
    let [created, exited, kernel, user] = &mut times;
    // SAFETY: the handle is open with the access this call needs, and the four pointers
    // are to distinct, writable FILETIME values.
    if unsafe { GetProcessTimes(process.as_raw_handle(), created, exited, kernel, user) } == 0 {
        return 0;
    }
    (u64::from(times[0].dwHighDateTime) << 32) | u64::from(times[0].dwLowDateTime)
}

/// One of the system's tables of listening TCP sockets, as the `u32` words it is made of.
fn tcp_table(family: u32) -> Vec<u32> {
    let mut words = 0usize;
    // The table can grow between the call that says how large it is and the next.
    for _ in 0..4 {
        let mut buffer = vec![0u32; words];
        let mut bytes = (buffer.len() * 4) as u32;
        // SAFETY: `buffer` is writable for `bytes` bytes and aligned for the table (all its
        // fields are `u32` or bytes); `bytes` is a valid in-out pointer. With a length of 0
        // the call writes nothing and only reports the size it needs.
        let code = unsafe { GetExtendedTcpTable(buffer.as_mut_ptr().cast(), &mut bytes, 0, family, TCP_TABLE_OWNER_PID_LISTENER, 0) };
        match code {
            NO_ERROR => return buffer,
            ERROR_INSUFFICIENT_BUFFER => words = (bytes as usize).div_ceil(4) + 64,
            _ => break,
        }
    }
    Vec::new()
}

impl JobTree {
    pub fn new() -> Self {
        let job = create_job().map_err(|e| eprintln!("ghostdev-host: cannot create a job object: {e}")).ok();
        JobTree { job, leaders: Vec::new() }
    }

    /// The ids of the processes in the job.
    fn pids(&self) -> Vec<u32> {
        let Some(job) = &self.job else { return Vec::new() };
        let mut room = 64usize;
        while room <= 1 << 20 {
            // Two `u32`, then `room` ids of pointer size; `u64` words give the alignment.
            let mut buffer = vec![0u64; 1 + room];
            // SAFETY: `buffer` is writable for the length passed and aligned for
            // JOBOBJECT_BASIC_PROCESS_ID_LIST; the returned length is not asked for.
            let ok = unsafe {
                QueryInformationJobObject(
                    job.as_raw_handle(),
                    JobObjectBasicProcessIdList,
                    buffer.as_mut_ptr().cast(),
                    size_of_val(buffer.as_slice()) as u32,
                    null_mut(),
                )
            };
            if ok == 0 && io::Error::last_os_error().raw_os_error() != Some(ERROR_MORE_DATA as i32) {
                break;
            }
            match table::pid_list(&buffer) {
                Some((assigned, ids)) if ok != 0 && assigned <= ids.len() => return ids,
                // More processes than fitted: ask again with room for all of them.
                Some((assigned, _)) => room = room.max(assigned) * 2,
                None => room *= 2,
            }
        }
        Vec::new()
    }

    fn wait_empty(&self, limit: Duration) -> bool {
        let end = Instant::now() + limit;
        loop {
            if self.pids().is_empty() {
                return true;
            }
            if Instant::now() >= end {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl ProcessTree for JobTree {
    fn adopt(&mut self, child: &dyn Child) -> io::Result<()> {
        let pid = child.pid();
        // SAFETY: no pointer goes in; the call returns a new handle or null. The child is
        // alive or not yet reaped while the caller holds it, so the pid is still its own.
        let raw = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `raw` is an open process handle that nothing else owns.
        let process = unsafe { OwnedHandle::from_raw_handle(raw) };
        let assigned = match &self.job {
            // SAFETY: both handles are open, the job's with all access and the process's
            // with PROCESS_SET_QUOTA and PROCESS_TERMINATE, which is what the call needs.
            Some(job) if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process.as_raw_handle()) } != 0 => Ok(()),
            Some(_) => Err(io::Error::last_os_error()),
            None => Err(io::Error::other("this session has no job object")),
        };
        // Kept either way: `kill_all` can still end the command itself.
        self.leaders.push((pid, process));
        assigned
    }

    fn list_in(&self, all: &Snapshot) -> Vec<Proc> {
        // A process missing from the snapshot started after it or ended before it.
        let known = |pid: u32| all.0.get(&pid).map(|(ppid, image)| Proc { pid, ppid: *ppid, image: image.clone() });
        self.pids().into_iter().filter_map(known).collect()
    }

    fn kill_all(&mut self) {
        if let Some(job) = &self.job {
            // SAFETY: the job handle is open, with all access.
            unsafe { TerminateJobObject(job.as_raw_handle(), KILLED) };
        }
        // For a command that could not be put in the job. It fails, harmlessly, for one
        // that has already ended.
        for (_, process) in &self.leaders {
            // SAFETY: the handle is open with PROCESS_TERMINATE.
            unsafe { TerminateProcess(process.as_raw_handle(), KILLED) };
        }
        // Termination is asynchronous: give the processes a moment to be gone.
        self.wait_empty(Duration::from_secs(2));
    }

    fn foreground(&self) -> Option<Proc> {
        let members = self.list_in(&Snapshot::take());
        let leader = self.leaders.iter().rev().map(|(pid, _)| *pid).find(|pid| members.iter().any(|p| p.pid == *pid))?;
        let entries: Vec<Entry> =
            members.iter().map(|p| Entry { pid: p.pid, ppid: p.ppid, image: p.image.clone(), started: started(p.pid) }).collect();
        let front = table::front(leader, &entries)?;
        members.into_iter().find(|p| p.pid == front)
    }

    fn cwd(&self, _pid: u32) -> Option<PathBuf> {
        None
    }

    fn resume(&self, _pid: u32) {}

    fn ports(&self) -> Vec<Port> {
        let pids = self.pids();
        let mut out: Vec<Port> = Vec::new();
        if pids.is_empty() {
            return out;
        }
        let listening = FAMILIES.iter().flat_map(|family| {
            let words = tcp_table(*family);
            if *family == FAMILIES[0] {
                table::tcp4(&words)
            } else {
                table::tcp6(&words)
            }
        });
        for (address, port, pid) in listening {
            let port = Port { port, address, pid };
            if pids.contains(&pid) && !out.contains(&port) {
                out.push(port);
            }
        }
        out.sort_by_key(|p| (p.port, p.pid));
        out
    }
}
