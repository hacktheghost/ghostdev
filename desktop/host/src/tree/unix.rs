//! Unix process tree. Every command of a session is started as the leader of a new terminal
//! session (`setsid`, done by the pty layer), so "the processes of this session" are those
//! whose session id is one of the leaders', plus their descendants. Read from `/proc`, which
//! makes this Linux in practice: elsewhere the lists are empty and only the leaders are killed.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use rustix::process::{kill_process, kill_process_group, Pid, Signal};

use super::{Port, Proc, ProcessTree};
use crate::pty::Child;

#[derive(Default)]
pub struct UnixTree {
    leaders: Vec<u32>,
}

#[derive(Clone)]
struct Stat {
    pid: u32,
    comm: String,
    state: char,
    ppid: u32,
    sid: u32,
    tpgid: i32,
}

/// `/proc/<pid>/stat`: `pid (comm) state ppid pgrp session tty_nr tpgid …`. The name may hold
/// spaces and parentheses, so the fields are counted from the last `)`.
fn parse_stat(text: &str) -> Option<Stat> {
    let open = text.find('(')?;
    let close = text.rfind(')')?;
    let pid = text[..open].trim().parse().ok()?;
    let mut rest = text[close + 1..].split_ascii_whitespace();
    let state = rest.next()?.chars().next()?;
    let ppid = rest.next()?.parse().ok()?;
    let _pgrp = rest.next()?;
    let sid = rest.next()?.parse::<i32>().ok()?.max(0) as u32;
    let _tty = rest.next()?;
    let tpgid = rest.next()?.parse().ok()?;
    Some(Stat { pid, comm: text[open + 1..close].to_string(), state, ppid, sid, tpgid })
}

fn stat(pid: u32) -> Option<Stat> {
    parse_stat(&fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
}

/// One reading of the process table. `tree` takes one for all sessions: thirty sessions
/// should not mean thirty readings of `/proc`.
pub struct Snapshot(Vec<Stat>);

impl Snapshot {
    pub fn take() -> Snapshot {
        let Ok(dir) = fs::read_dir("/proc") else { return Snapshot(Vec::new()) };
        Snapshot(dir.flatten().filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok()).filter_map(stat).collect())
    }
}

fn signal(pid: u32, sig: Signal) {
    if let Some(pid) = i32::try_from(pid).ok().and_then(Pid::from_raw) {
        let _ = kill_process(pid, sig);
    }
}

impl UnixTree {
    /// Live members: zombies are left out, they only wait to be reaped.
    fn members(&self) -> Vec<Stat> {
        self.members_in(&Snapshot::take())
    }

    fn members_in(&self, all: &Snapshot) -> Vec<Stat> {
        let mut found: BTreeSet<u32> = BTreeSet::new();
        let procs = &all.0;
        loop {
            let before = found.len();
            for p in procs.iter() {
                if self.leaders.contains(&p.sid) || found.contains(&p.ppid) {
                    found.insert(p.pid);
                }
            }
            if found.len() == before {
                break;
            }
        }
        procs.iter().filter(|p| found.contains(&p.pid) && p.state != 'Z').cloned().collect()
    }

    fn wait_empty(&self, limit: Duration) -> bool {
        let end = Instant::now() + limit;
        loop {
            if self.members().is_empty() {
                return true;
            }
            if Instant::now() >= end {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl ProcessTree for UnixTree {
    fn adopt(&mut self, child: &dyn Child) -> io::Result<()> {
        self.leaders.push(child.pid());
        Ok(())
    }

    fn list_in(&self, all: &Snapshot) -> Vec<Proc> {
        self.members_in(all).into_iter().map(|p| Proc { pid: p.pid, ppid: p.ppid, image: p.comm }).collect()
    }

    /// Hang-up first, as when a terminal closes, so that shells and agents can save their
    /// state; whatever is left after a moment is killed.
    fn kill_all(&mut self) {
        for p in self.members() {
            signal(p.pid, Signal::HUP);
            signal(p.pid, Signal::CONT);
        }
        if self.wait_empty(Duration::from_millis(400)) {
            return;
        }
        for _ in 0..3 {
            for p in self.members() {
                signal(p.pid, Signal::KILL);
            }
            if self.wait_empty(Duration::from_millis(500)) {
                return;
            }
        }
    }

    fn foreground(&self) -> Option<Proc> {
        let leader = self.leaders.iter().rev().find_map(|&pid| stat(pid).filter(|s| s.state != 'Z'))?;
        let front = u32::try_from(leader.tpgid).ok().and_then(stat).filter(|s| s.state != 'Z').unwrap_or(leader);
        Some(Proc { pid: front.pid, ppid: front.ppid, image: front.comm })
    }

    fn cwd(&self, pid: u32) -> Option<PathBuf> {
        fs::read_link(format!("/proc/{pid}/cwd")).ok()
    }

    fn resume(&self, pid: u32) {
        if stat(pid).is_some_and(|s| s.state == 'T') {
            if let Some(group) = i32::try_from(pid).ok().and_then(Pid::from_raw) {
                let _ = kill_process_group(group, Signal::CONT);
            }
        }
    }

    fn ports(&self) -> Vec<Port> {
        let mut listening: BTreeMap<String, (u16, String)> = BTreeMap::new(); // socket inode
        for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
            for line in fs::read_to_string(file).unwrap_or_default().lines().skip(1) {
                let f: Vec<&str> = line.split_ascii_whitespace().collect();
                if f.len() < 10 || f[3] != "0A" {
                    continue;
                }
                if let Some((address, port)) = parse_endpoint(f[1]) {
                    listening.insert(f[9].to_string(), (port, address));
                }
            }
        }
        let mut out = Vec::new();
        if listening.is_empty() {
            return out;
        }
        for p in self.members() {
            let Ok(fds) = fs::read_dir(format!("/proc/{}/fd", p.pid)) else { continue };
            for fd in fds.flatten() {
                let Ok(target) = fs::read_link(fd.path()) else { continue };
                let Some(inode) = target.to_str().and_then(|t| t.strip_prefix("socket:[")).and_then(|t| t.strip_suffix(']')) else {
                    continue;
                };
                if let Some((port, address)) = listening.get(inode) {
                    let port = Port { port: *port, address: address.clone(), pid: p.pid };
                    if !out.contains(&port) {
                        out.push(port);
                    }
                }
            }
        }
        out.sort_by_key(|p| (p.port, p.pid));
        out
    }
}

/// `0100007F:1F90` or the 32-digit IPv6 form of `/proc/net/tcp6`: the address is a sequence
/// of 32-bit words printed in the machine's byte order.
fn parse_endpoint(text: &str) -> Option<(String, u16)> {
    let (addr, port) = text.rsplit_once(':')?;
    let port = u16::from_str_radix(port, 16).ok()?;
    let mut bytes = Vec::new();
    for word in addr.as_bytes().chunks(8) {
        let word = u32::from_str_radix(std::str::from_utf8(word).ok()?, 16).ok()?;
        bytes.extend_from_slice(&word.to_ne_bytes());
    }
    let address = match bytes.len() {
        4 => std::net::Ipv4Addr::new(bytes[0], bytes[1], bytes[2], bytes[3]).to_string(),
        16 => std::net::Ipv6Addr::from(<[u8; 16]>::try_from(bytes).ok()?).to_string(),
        _ => return None,
    };
    Some((address, port))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pty::{self, tests::*};

    #[test]
    fn stat_lines_with_odd_names() {
        let s = parse_stat("42 (a (b) c) S 7 42 40 34816 43 4194304 0 0").unwrap();
        assert_eq!((s.pid, s.comm.as_str(), s.state, s.ppid, s.sid, s.tpgid), (42, "a (b) c", 'S', 7, 40, 43));
        assert!(parse_stat("garbage").is_none());
    }

    #[test]
    fn endpoints() {
        assert_eq!(parse_endpoint("0100007F:1F90").unwrap(), ("127.0.0.1".to_string(), 8080));
        assert_eq!(parse_endpoint("00000000000000000000000001000000:0050").unwrap(), ("::1".to_string(), 80));
        assert!(parse_endpoint("xyz").is_none());
    }

    #[test]
    fn kill_all_leaves_nothing_behind() {
        let mut pty = pty::open(80, 24).unwrap();
        let mut reader = pty.reader().unwrap();
        let mut tree = UnixTree::default();
        // The shell exits at once and leaves two orphans that ignore the hang-up.
        let mut child = pty.spawn(&sh("trap '' HUP; sleep 30 & sleep 31 & echo a; exit 0")).unwrap();
        tree.adopt(&*child).unwrap();
        read_until(&mut *reader, "a");
        assert_eq!(wait(&mut *child), 0);
        // A forked child is still called `sh` until it has become `sleep`, and one that was
        // killed is listed until it is gone: both are waited for, not raced.
        let until = |tree: &UnixTree, done: &dyn Fn(&[Proc]) -> bool| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let now = tree.list();
                if done(&now) || Instant::now() > deadline {
                    return now;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        let left = until(&tree, &|l| l.iter().filter(|p| p.image == "sleep").count() >= 2);
        assert!(left.iter().filter(|p| p.image == "sleep").count() >= 2, "{left:?}");
        tree.kill_all();
        let after = until(&tree, &|l| l.is_empty());
        assert!(after.is_empty(), "{after:?}");
    }

    #[test]
    fn foreground_cwd_and_listing() {
        let mut pty = pty::open(80, 24).unwrap();
        let mut reader = pty.reader().unwrap();
        let mut tree = UnixTree::default();
        let mut child = pty.spawn(&sh("echo up; sleep 30; echo")).unwrap();
        tree.adopt(&*child).unwrap();
        read_until(&mut *reader, "up");
        let pid = child.pid();
        // "up" is written before sh starts sleep: wait for the child rather than race it.
        let mut list = tree.list();
        for _ in 0..100 {
            if list.iter().any(|p| p.ppid == pid && p.image == "sleep") {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
            list = tree.list();
        }
        assert!(list.iter().any(|p| p.pid == pid && p.image == "sh"), "{list:?}");
        assert!(list.iter().any(|p| p.ppid == pid && p.image == "sleep"), "{list:?}");
        assert_eq!(tree.foreground().unwrap().pid, pid); // sh -c runs without job control
        assert_eq!(tree.cwd(pid).unwrap(), std::env::temp_dir().canonicalize().unwrap());
        assert!(tree.ports().is_empty());
        tree.kill_all();
        assert!(wait(&mut *child) != 0);
        assert!(tree.foreground().is_none());
    }
}
