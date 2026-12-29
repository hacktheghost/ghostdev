//! What the Windows process tree reads out of the buffers the system fills, and how it picks
//! the process in front. No system call here, so the tests run on every platform; only
//! `windows.rs` uses it.

/// The pids of `JOBOBJECT_BASIC_PROCESS_ID_LIST`: two `u32` (processes in the job, ids that
/// fitted in the buffer), then that many ids, each as wide as a pointer. `words` is the
/// buffer the system wrote. Returns how many processes the job has, and the ids listed.
pub fn pid_list(words: &[u64]) -> Option<(usize, Vec<u32>)> {
    let bytes: Vec<u8> = words.iter().flat_map(|w| w.to_ne_bytes()).collect();
    let field = |at: usize| Some(u32::from_ne_bytes(bytes.get(at..at + 4)?.try_into().ok()?) as usize);
    let (assigned, listed) = (field(0)?, field(4)?);
    let ids = bytes.get(8..)?.as_chunks::<{ size_of::<usize>() }>().0.iter().take(listed);
    // A process id is a `u32` kept in a pointer-sized field: the low half is all of it.
    let ids: Vec<u32> = ids.map(|id| usize::from_ne_bytes(*id) as u32).collect();
    (ids.len() == listed).then_some((assigned, ids))
}

/// A listening socket: address, port, owning pid.
pub type Listening = (String, u16, u32);

/// The port of a table row: network byte order in the low half of the field.
fn port(word: u32) -> u16 {
    let bytes = word.to_ne_bytes();
    u16::from_be_bytes([bytes[0], bytes[1]])
}

/// The rows of `MIB_TCPTABLE_OWNER_PID`: a count, then rows of six `u32`: state, local
/// address (network byte order), local port, remote address, remote port, pid.
pub fn tcp4(words: &[u32]) -> Vec<Listening> {
    let Some((count, rows)) = words.split_first() else { return Vec::new() };
    rows.as_chunks::<6>()
        .0
        .iter()
        .take(*count as usize)
        .map(|row| (std::net::Ipv4Addr::from(row[1].to_ne_bytes()).to_string(), port(row[2]), row[5]))
        .collect()
}

/// The rows of `MIB_TCP6TABLE_OWNER_PID`: a count, then rows of fourteen `u32`: local
/// address (16 bytes), scope, local port, remote address (16 bytes), scope, remote port,
/// state, pid.
pub fn tcp6(words: &[u32]) -> Vec<Listening> {
    let Some((count, rows)) = words.split_first() else { return Vec::new() };
    rows.as_chunks::<14>()
        .0
        .iter()
        .take(*count as usize)
        .map(|row| {
            let mut address = [0u8; 16];
            for (part, word) in address.as_chunks_mut::<4>().0.iter_mut().zip(&row[..4]) {
                *part = word.to_ne_bytes();
            }
            (std::net::Ipv6Addr::from(address).to_string(), port(row[5]), row[13])
        })
        .collect()
}

/// A process of a job, with the moment it started (0 when the system would not say).
#[derive(Debug, Clone)]
pub struct Entry {
    pub pid: u32,
    pub ppid: u32,
    pub image: String,
    pub started: u64,
}

/// Programs that run other programs in the foreground and wait for them.
fn is_shell(image: &str) -> bool {
    let name = image.to_ascii_lowercase();
    let name = name.strip_suffix(".exe").unwrap_or(&name);
    matches!(name, "cmd" | "powershell" | "pwsh" | "bash" | "sh" | "zsh" | "fish" | "nu")
}

/// The process in front of a terminal whose current command is `leader`. A console has no
/// foreground process group to ask for, so: while the process is a shell that has started
/// something, the newest thing it started; a program that is not a shell is in front
/// itself, whatever helpers it runs.
pub fn front(leader: u32, procs: &[Entry]) -> Option<u32> {
    let mut at = procs.iter().find(|p| p.pid == leader)?;
    // Bounded: a parent id may point at a recycled pid and close a circle.
    for _ in 0..procs.len() {
        if !is_shell(&at.image) {
            break;
        }
        // A child is never older than its parent; one that is has a recycled parent id.
        let younger = |p: &&Entry| p.started == 0 || at.started == 0 || p.started >= at.started;
        match procs.iter().filter(|p| p.ppid == at.pid && p.pid != at.pid).filter(younger).max_by_key(|p| p.started) {
            Some(child) => at = child,
            None => break,
        }
    }
    Some(at.pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pids_of_a_job() {
        // Three processes in the job, two ids listed. Written as the system does, in the
        // machine's byte order.
        let mut bytes = Vec::new();
        bytes.extend(3u32.to_ne_bytes());
        bytes.extend(2u32.to_ne_bytes());
        for pid in [4321usize, 77] {
            bytes.extend(pid.to_ne_bytes());
        }
        bytes.resize(bytes.len().next_multiple_of(8) + 16, 0);
        let words: Vec<u64> = bytes.as_chunks::<8>().0.iter().map(|w| u64::from_ne_bytes(*w)).collect();
        assert_eq!(pid_list(&words), Some((3, vec![4321, 77])));
        // The count says more ids than the buffer holds: not a list to trust.
        assert_eq!(pid_list(&words[..2]), None);
        assert_eq!(pid_list(&[]), None);
        assert_eq!(pid_list(&[0]), Some((0, vec![])));
    }

    fn be_port(port: u16) -> u32 {
        let b = port.to_be_bytes();
        u32::from_ne_bytes([b[0], b[1], 0, 0])
    }

    #[test]
    fn listeners_of_both_tables() {
        let local = u32::from_ne_bytes([127, 0, 0, 1]);
        let v4 = [2, 2, local, be_port(8080), 0, 0, 900, 2, 0, be_port(443), 0, 0, 901, 99, 99, 99];
        assert_eq!(tcp4(&v4), [("127.0.0.1".to_string(), 8080, 900), ("0.0.0.0".to_string(), 443, 901)]);
        assert!(tcp4(&[]).is_empty() && tcp4(&[5]).is_empty());

        let mut v6 = vec![2u32];
        v6.extend([0, 0, 0, u32::from_ne_bytes([0, 0, 0, 1]), 0, be_port(3000), 0, 0, 0, 0, 0, 0, 2, 902]);
        v6.extend([0; 5]);
        v6.extend([be_port(5173), 0, 0, 0, 0, 0, 0, 2, 903]);
        assert_eq!(tcp6(&v6), [("::1".to_string(), 3000, 902), ("::".to_string(), 5173, 903)]);
        assert_eq!(tcp6(&v6[..15]).len(), 1);
    }

    fn entry(pid: u32, ppid: u32, image: &str, started: u64) -> Entry {
        Entry { pid, ppid, image: image.into(), started }
    }

    #[test]
    fn the_process_in_front() {
        // A shell with nothing running is in front itself.
        assert_eq!(front(10, &[entry(10, 1, "pwsh.exe", 5)]), Some(10));
        // A shell waits for what it started; the agent's helpers do not take its place.
        let procs =
            [entry(10, 1, "PowerShell.EXE", 5), entry(20, 10, "claude.exe", 7), entry(30, 20, "git.exe", 9), entry(31, 20, "node.exe", 8)];
        assert_eq!(front(10, &procs), Some(20));
        // Through a launcher script: cmd.exe, then the program.
        let procs = [entry(10, 1, "cmd.exe", 5), entry(20, 10, "cmd.exe", 6), entry(30, 20, "node.exe", 7)];
        assert_eq!(front(10, &procs), Some(30));
        // Of two children the newest; one older than the shell only shares a recycled pid.
        let procs = [entry(10, 1, "cmd.exe", 5), entry(20, 10, "old.exe", 6), entry(21, 10, "new.exe", 8), entry(22, 10, "stale.exe", 2)];
        assert_eq!(front(10, &procs), Some(21));
        // A circle of parents ends.
        let procs = [entry(10, 20, "cmd.exe", 0), entry(20, 10, "cmd.exe", 0)];
        assert!(front(10, &procs).is_some());
        assert_eq!(front(99, &procs), None);
    }
}
