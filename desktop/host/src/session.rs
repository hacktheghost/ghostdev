//! One session: a pseudo-terminal, the processes started in it, the screen model, the ring of
//! recent output and the clients attached.
//!
//! Threads per session: a reader (pty to ring, screen and clients, under one lock), a writer
//! (queued input to the pty, so nobody blocks on a program that does not read) and a driver
//! (starts the stages one after another and ends the session after the last).

use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::sync::{watch, Notify};

use crate::keys;
use crate::pty::{self, Command, CursorRequests, Piece, Pty};
use crate::ring::{self, Ring};
use crate::screen::{Modes, Screen, Vt100Screen};
use crate::stages::{self, Plan, Runner, Stop};
use crate::tree::{self, Port, Proc, ProcessTree};

pub const DEFAULT_SIZE: (u16, u16) = (200, 50);
/// A client this many bytes behind is dropped (close code 4008).
pub const MAX_BEHIND: usize = 8 * 1024 * 1024;
/// Websocket close code of a session that ended.
pub const CLOSE_ENDED: u16 = 4000;

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// A poisoned lock only means another thread panicked; the data is still the best there is.
fn lock<T: ?Sized>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// What a session sends to one client.
pub enum Out {
    Data(Arc<[u8]>),
    Close(u16),
}

struct Client {
    id: u64,
    tx: UnboundedSender<Out>,
    behind: Arc<AtomicUsize>,
    cut: Arc<Notify>,
}

/// The client's end of an attachment.
pub struct Link {
    pub id: u64,
    pub rx: UnboundedReceiver<Out>,
    /// Bytes queued and not yet written to the client; the client subtracts what it wrote.
    pub behind: Arc<AtomicUsize>,
    /// Notified when the client fell too far behind and was dropped.
    pub cut: Arc<Notify>,
}

struct State {
    screen: Box<dyn Screen>,
    ring: Ring,
    clients: Vec<Client>,
    next_client: u64,
    last_output: u64,
    cols: u16,
    rows: u16,
    /// Pid and name of the command of the current stage.
    leader: u32,
    command: String,
    exit: Option<i32>,
}

pub enum Work {
    /// One command; the session ends when it exits.
    Command(Command),
    /// The stages of a launch directory; the session ends when the shell exits.
    Launch(Box<Plan>),
}

pub struct Spec {
    pub name: String,
    pub pane: String,
    pub cols: u16,
    pub rows: u16,
    pub work: Work,
}

pub struct Session {
    pub pane: String,
    pub created: u64,
    /// Serialises `send` and `type`, which pause between text and Enter.
    pub typing: tokio::sync::Mutex<()>,
    name: Mutex<String>,
    state: Mutex<State>,
    pty: Mutex<Option<Box<dyn Pty>>>,
    tree: Mutex<Box<dyn ProcessTree>>,
    input: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    killed: AtomicBool,
    ended: watch::Sender<bool>,
    cwd: PathBuf,
}

pub fn clamp(cols: u16, rows: u16) -> (u16, u16) {
    (cols.clamp(2, 1000), rows.clamp(1, 500))
}

impl Session {
    /// Opens the terminal and starts the work. For a single command the result says whether
    /// it could be started. `on_end` runs once, on the driver thread, after the session's
    /// processes ended and before [`Session::wait_ended`] says so.
    pub fn start(spec: Spec, on_end: impl FnOnce(&Arc<Session>, i32) + Send + 'static) -> io::Result<Arc<Session>> {
        let (cols, rows) = clamp(spec.cols, spec.rows);
        let mut pty = pty::open(cols, rows)?;
        let mut reader = pty.reader()?;
        let mut writer = pty.writer()?;
        let (input, queued) = mpsc::channel::<Vec<u8>>();
        let cwd = match &spec.work {
            Work::Command(cmd) => cmd.cwd.clone(),
            Work::Launch(plan) => plan.cwd.clone(),
        };
        let session = Arc::new(Session {
            pane: spec.pane,
            created: now(),
            typing: tokio::sync::Mutex::new(()),
            name: Mutex::new(spec.name),
            state: Mutex::new(State {
                screen: Box::new(Vt100Screen::new(cols, rows)),
                ring: Ring::new(ring::CAPACITY),
                clients: Vec::new(),
                next_client: 1,
                last_output: now(),
                cols,
                rows,
                leader: 0,
                command: String::new(),
                exit: None,
            }),
            pty: Mutex::new(Some(pty)),
            tree: Mutex::new(tree::new()),
            input: Mutex::new(Some(input)),
            killed: AtomicBool::new(false),
            ended: watch::channel(false).0,
            cwd,
        });

        std::thread::spawn(move || {
            while let Ok(bytes) = queued.recv() {
                if writer.write_all(&bytes).and_then(|()| writer.flush()).is_err() {
                    break;
                }
            }
        });

        let (drained, reader_done) = mpsc::channel::<()>();
        let for_reader = session.clone();
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            let mut requests = CursorRequests::default();
            // Ends with an error (EIO on Linux, a broken pipe on Windows) once every handle
            // of the other side is closed.
            while let Ok(n @ 1..) = reader.read(&mut buf) {
                if !cfg!(windows) {
                    for_reader.output(&buf[..n]);
                    continue;
                }
                // A pseudo-console waits for the answer to its cursor request: see
                // `CursorRequests`.
                for piece in requests.split(&buf[..n]) {
                    match piece {
                        Piece::Output(bytes) => for_reader.output(&bytes),
                        Piece::CursorRequest => for_reader.answer_cursor(),
                    }
                }
            }
            let _ = drained.send(());
        });

        let (started, first) = mpsc::channel::<io::Result<()>>();
        let for_driver = session.clone();
        std::thread::spawn(move || {
            let mut driver = Driver { session: &for_driver, started: Some(started) };
            let code = match spec.work {
                // On failure the reason went to `started`, or the session was killed.
                Work::Command(cmd) => driver.run(&cmd, false).unwrap_or(-1),
                Work::Launch(plan) => {
                    driver.report(Ok(()));
                    stages::run(&plan, &mut driver).unwrap_or(-1)
                }
            };
            for_driver.finish(code, &reader_done);
            on_end(&for_driver, code);
            // Last: whoever waits for the end (`kill`) must find that `on_end` has already
            // taken the session off the host's list, or a `list` right after still shows it.
            for_driver.ended.send_replace(true);
        });

        match first.recv() {
            Ok(Ok(())) => Ok(session),
            Ok(Err(e)) => Err(e),
            Err(_) => Err(io::Error::other("the session ended before it started")),
        }
    }

    /// Output of the terminal, or text of the host itself: into the ring, the screen and
    /// every client, in one step so that a client attaching sees each byte exactly once.
    fn output(&self, data: &[u8]) {
        let mut st = lock(&self.state);
        st.ring.push(data);
        st.screen.feed(data);
        st.last_output = now();
        if st.clients.is_empty() {
            return;
        }
        let shared: Arc<[u8]> = Arc::from(data);
        st.clients.retain(|c| {
            if c.behind.fetch_add(shared.len(), Ordering::SeqCst) + shared.len() > MAX_BEHIND {
                c.cut.notify_one();
                return false;
            }
            c.tx.send(Out::Data(shared.clone())).is_ok()
        });
    }

    /// Tells the terminal where the cursor of the screen model is, as a terminal would.
    fn answer_cursor(&self) {
        let (row, col) = lock(&self.state).screen.cursor();
        self.write(format!("\x1b[{row};{col}R").into_bytes());
    }

    /// Releases the terminal, ends what is left of the tree, lets the reader drain and tells
    /// the clients.
    fn finish(&self, code: i32, reader_done: &mpsc::Receiver<()>) {
        lock(&self.pty).take();
        lock(&self.tree).kill_all();
        // A process that left the session's tree may still hold the terminal open; then the
        // reader never sees the end, and the session ends without it.
        let _ = reader_done.recv_timeout(Duration::from_secs(1));
        lock(&self.input).take();
        let mut st = lock(&self.state);
        st.exit = Some(code);
        for client in st.clients.drain(..) {
            let _ = client.tx.send(Out::Close(CLOSE_ENDED));
        }
        drop(st);
    }

    pub fn name(&self) -> String {
        lock(&self.name).clone()
    }

    pub fn set_name(&self, name: &str) {
        *lock(&self.name) = name.to_string();
    }

    #[cfg(test)]
    pub fn ended(&self) -> bool {
        *self.ended.borrow()
    }

    /// Ends every process of the session. Blocks for a moment; the session is gone when
    /// [`Session::wait_ended`] returns.
    pub fn kill(&self) {
        self.killed.store(true, Ordering::SeqCst);
        lock(&self.tree).kill_all();
    }

    pub async fn wait_ended(&self, limit: Duration) -> bool {
        let mut rx = self.ended.subscribe();
        let ended = tokio::time::timeout(limit, rx.wait_for(|e| *e)).await;
        ended.is_ok_and(|r| r.is_ok())
    }

    /// Queues input for the terminal. False when the session has ended.
    pub fn write(&self, bytes: Vec<u8>) -> bool {
        let bytes = if cfg!(windows) { keys::for_console(bytes, self.modes().win32_input) } else { bytes };
        lock(&self.input).as_ref().is_some_and(|tx| tx.send(bytes).is_ok())
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        let (cols, rows) = clamp(cols, rows);
        let mut st = lock(&self.state);
        if (st.cols, st.rows) == (cols, rows) {
            return;
        }
        if let Some(pty) = lock(&self.pty).as_mut() {
            let _ = pty.resize(cols, rows);
        }
        st.screen.resize(cols, rows);
        (st.cols, st.rows) = (cols, rows);
    }

    pub fn modes(&self) -> Modes {
        lock(&self.state).screen.modes()
    }

    pub fn capture(&self, styled: bool) -> String {
        let st = lock(&self.state);
        if styled {
            st.screen.styled()
        } else {
            st.screen.plain()
        }
    }

    pub fn tail(&self, lines: usize) -> String {
        lock(&self.state).screen.tail(lines)
    }

    pub fn title(&self) -> Option<String> {
        lock(&self.state).screen.title().map(str::to_string)
    }

    #[cfg(test)]
    pub fn attached(&self) -> bool {
        !lock(&self.state).clients.is_empty()
    }

    /// Registers a client and returns what it must be sent first: a terminal reset, the
    /// replay of the ring (the client's scrollback) and the authoritative screen and input
    /// modes. `None` when the session has ended.
    pub fn attach(&self) -> Option<(Vec<u8>, Link)> {
        let mut st = lock(&self.state);
        if st.exit.is_some() {
            return None;
        }
        let mut first = b"\x1bc".to_vec();
        first.extend(ring::strip_queries(&st.ring.replay()));
        first.extend(st.screen.redraw());
        let (tx, rx) = unbounded_channel();
        let (behind, cut) = (Arc::new(AtomicUsize::new(0)), Arc::new(Notify::new()));
        let id = st.next_client;
        st.next_client += 1;
        st.clients.push(Client { id, tx, behind: behind.clone(), cut: cut.clone() });
        Some((first, Link { id, rx, behind, cut }))
    }

    pub fn detach(&self, id: u64) {
        lock(&self.state).clients.retain(|c| c.id != id);
    }

    #[cfg(test)]
    pub fn processes(&self) -> Vec<Proc> {
        lock(&self.tree).list()
    }

    pub fn processes_in(&self, all: &tree::Snapshot) -> Vec<Proc> {
        lock(&self.tree).list_in(all)
    }

    pub fn ports(&self) -> Vec<Port> {
        lock(&self.tree).ports()
    }

    /// The session in the shape the server lists.
    pub fn info(&self) -> ghostdev_proto::Session {
        // The tree first and on its own: `kill` holds that lock for a while, and the state
        // lock must never wait behind it (the reader needs it for every chunk of output).
        let (front, front_cwd) = {
            let tree = lock(&self.tree);
            let front = tree.foreground();
            let cwd = front.as_ref().and_then(|p| tree.cwd(p.pid));
            (front, cwd)
        };
        let st = lock(&self.state);
        let cmd = front.as_ref().map(|p| p.image.clone()).unwrap_or_else(|| st.command.clone());
        let cwd = st.screen.cwd().map(|p| p.to_path_buf()).or(front_cwd).unwrap_or_else(|| self.cwd.clone());
        let pane = ghostdev_proto::Pane {
            id: self.pane.clone(),
            pid: st.leader.to_string(),
            cmd: cmd.clone(),
            output_at: st.last_output,
            size: format!("{}x{}", st.cols, st.rows),
        };
        ghostdev_proto::Session {
            name: self.name(),
            windows: 1,
            attached: !st.clients.is_empty(),
            created: self.created,
            activity: st.last_output,
            cwd: cwd.to_string_lossy().into_owned(),
            cmd,
            panes: vec![pane],
        }
    }
}

/// Runs the commands of a session on its terminal, on the driver thread.
struct Driver<'a> {
    session: &'a Arc<Session>,
    started: Option<mpsc::Sender<io::Result<()>>>,
}

impl Driver<'_> {
    fn report(&mut self, result: io::Result<()>) {
        if let Some(tx) = self.started.take() {
            let _ = tx.send(result);
        }
    }
}

impl Runner for Driver<'_> {
    fn run(&mut self, cmd: &Command, resume: bool) -> Result<i32, Stop> {
        let s = self.session;
        let mut child = {
            // Spawn and adopt under the tree's lock: `kill` takes the same lock after setting
            // the flag, so no command can start behind its back.
            let mut tree = lock(&s.tree);
            if s.killed.load(Ordering::SeqCst) {
                return Err(Stop::Killed);
            }
            let spawned = match lock(&s.pty).as_mut() {
                Some(pty) => pty.spawn(cmd),
                None => Err(io::Error::other("the terminal is closed")),
            };
            match spawned {
                Ok(child) => {
                    // The command runs either way; without the tree `kill` may leave some
                    // of what it started behind.
                    if let Err(e) = tree.adopt(&*child) {
                        eprintln!("ghostdev-host: session {}: process {} is not tracked: {e}", s.name(), child.pid());
                    }
                    child
                }
                Err(e) => {
                    let copy = io::Error::new(e.kind(), e.to_string());
                    return match self.started.take() {
                        Some(tx) => {
                            let _ = tx.send(Err(e));
                            Err(Stop::Spawn(copy))
                        }
                        None => Err(Stop::Spawn(copy)),
                    };
                }
            }
        };
        {
            let mut st = lock(&s.state);
            st.leader = child.pid();
            let program = cmd.argv.first().map(String::as_str).unwrap_or("");
            st.command = program.rsplit(['/', '\\']).next().unwrap_or(program).to_string();
        }
        self.report(Ok(()));
        let mut ticks = 0u32;
        loop {
            match child.try_wait() {
                Ok(Some(code)) => {
                    return if s.killed.load(Ordering::SeqCst) { Err(Stop::Killed) } else { Ok(code) };
                }
                Ok(None) => {}
                Err(_) => return Err(Stop::Killed),
            }
            std::thread::sleep(Duration::from_millis(25));
            ticks += 1;
            if resume && ticks.is_multiple_of(10) {
                lock(&s.tree).resume(child.pid());
            }
        }
    }

    fn print(&mut self, text: &str) {
        self.session.output(text.as_bytes());
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Instant;

    fn spec(name: &str, work: Work) -> Spec {
        Spec { name: name.into(), pane: "%1".into(), cols: 80, rows: 24, work }
    }

    fn sh(script: &str) -> Command {
        Command {
            argv: vec!["sh".into(), "-c".into(), script.into()],
            cwd: std::env::temp_dir(),
            env: stages::base_env(),
            ..Default::default()
        }
    }

    fn start(work: Work) -> (Arc<Session>, mpsc::Receiver<i32>) {
        let (tx, rx) = mpsc::channel();
        let session = Session::start(spec("t", work), move |_, code| tx.send(code).unwrap()).unwrap();
        (session, rx)
    }

    fn until(session: &Session, what: impl Fn(&str) -> bool) -> String {
        let end = Instant::now() + Duration::from_secs(10);
        loop {
            let screen = session.capture(false);
            if what(&screen) {
                return screen;
            }
            assert!(Instant::now() < end, "screen never matched: {screen:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn a_command_runs_and_the_session_ends_with_it() {
        let (session, ended) = start(Work::Command(sh("echo hello; read x; echo \"got $x\"; exit 4")));
        until(&session, |s| s.contains("hello"));
        let info = session.info();
        assert_eq!((info.name.as_str(), info.cmd.as_str(), info.windows, info.attached), ("t", "sh", 1, false));
        assert_eq!(info.panes[0].size, "80x24");
        assert_eq!(info.cwd, std::env::temp_dir().canonicalize().unwrap().to_string_lossy());
        assert!(info.panes[0].pid.parse::<u32>().unwrap() > 1);
        assert!(session.write(b"abc\r".to_vec()));
        assert_eq!(ended.recv_timeout(Duration::from_secs(10)).unwrap(), 4);
        // The flag is raised right after the callback that `ended` reports.
        let limit = Instant::now() + Duration::from_secs(10);
        while !session.ended() && Instant::now() < limit {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(session.ended() && session.capture(false).contains("got abc"));
        assert!(!session.write(b"x".to_vec()) && session.attach().is_none());
    }

    #[test]
    fn a_command_that_cannot_start_is_an_error() {
        let mut cmd = sh("");
        cmd.argv = vec!["/nonexistent/gd-nothing".into()];
        assert!(Session::start(spec("t", Work::Command(cmd)), |_, _| {}).is_err());
    }

    #[test]
    fn kill_ends_the_tree() {
        let (session, ended) = start(Work::Command(sh("sleep 300 & echo up; wait")));
        until(&session, |s| s.contains("up"));
        let before = session.processes();
        assert!(before.iter().any(|p| p.image == "sleep"), "{before:?}");
        session.kill();
        ended.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(session.processes().is_empty());
        for p in before {
            assert!(
                !std::path::Path::new(&format!("/proc/{}/cmdline", p.pid)).exists()
                    || std::fs::read(format!("/proc/{}/cmdline", p.pid)).unwrap().is_empty()
            );
        }
    }

    #[test]
    fn clients_get_a_snapshot_then_live_output() {
        let (session, _ended) = start(Work::Command(sh("printf 'one\\n'; read x; printf 'two\\n'; read y")));
        until(&session, |s| s.contains("one"));
        let (first, mut link) = session.attach().unwrap();
        let first = String::from_utf8_lossy(&first).into_owned();
        assert!(first.starts_with("\x1bc") && first.contains("one"), "{first:?}");
        assert!(session.attached());
        session.write(b"\r".to_vec());
        let mut live = Vec::new();
        while !String::from_utf8_lossy(&live).contains("two") {
            match link.rx.blocking_recv().unwrap() {
                Out::Data(bytes) => live.extend_from_slice(&bytes),
                Out::Close(code) => panic!("closed with {code}"),
            }
        }
        assert_eq!(link.behind.load(Ordering::SeqCst), live.len());
        session.detach(link.id);
        assert!(!session.attached());
        // A second client sees both lines in its snapshot.
        let (again, mut link) = session.attach().unwrap();
        let again = String::from_utf8_lossy(&again).into_owned();
        assert!(again.contains("one") && again.contains("two"), "{again:?}");
        session.write(b"\r".to_vec());
        loop {
            if let Out::Close(code) = link.rx.blocking_recv().unwrap() {
                assert_eq!(code, CLOSE_ENDED);
                break;
            }
        }
    }

    #[test]
    fn a_client_too_far_behind_is_cut() {
        let (session, _ended) = start(Work::Command(sh("read x; head -c 12000000 /dev/zero | tr '\\0' 'x'; read y")));
        let (_, link) = session.attach().unwrap();
        session.write(b"\r".to_vec());
        let end = Instant::now() + Duration::from_secs(20);
        while session.attached() {
            assert!(Instant::now() < end, "the client was never dropped");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(link.behind.load(Ordering::SeqCst) > MAX_BEHIND);
        assert!(!session.ended());
        session.kill();
    }

    #[test]
    fn resize_reaches_the_program_and_the_model() {
        let (session, _ended) = start(Work::Command(sh("read x; stty size; read y")));
        session.resize(120, 40);
        session.write(b"\r".to_vec());
        until(&session, |s| s.contains("40 120"));
        assert_eq!(session.info().panes[0].size, "120x40");
        session.kill();
    }

    fn launch(name: &str, files: &[(&str, &str)]) -> (PathBuf, Arc<Session>, mpsc::Receiver<i32>) {
        let dir = std::env::temp_dir().join(format!("gd-session-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for (file, content) in files {
            let path = dir.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, content).unwrap();
        }
        let mut env = stages::base_env();
        env.insert("PS1".into(), "shell$ ".into());
        env.insert("ENV".into(), String::new());
        let plan = Plan::load(&dir, env, &std::env::temp_dir(), vec!["sh".into()], Default::default());
        let (session, ended) = start(Work::Launch(Box::new(plan)));
        (dir, session, ended)
    }

    fn status(dir: &std::path::Path, name: &str) -> String {
        let end = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(text) = std::fs::read_to_string(dir.join(name)) {
                return text;
            }
            assert!(Instant::now() < end, "{name} was never written");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn launch_runs_setup_agent_and_shell_in_one_terminal() {
        let files = [
            ("label", "Agent"),
            ("env/GD_WHO", "world"),
            ("setup", "echo setup-$GD_WHO"),
            ("argv/0", "sh"),
            ("argv/1", "-c"),
            ("argv/2", "read line; echo \"agent got $line\"; exit 3"),
            ("stdin", "the prompt\n"),
        ];
        let (dir, session, ended) = launch("stages", &files);
        let screen = until(&session, |s| s.contains("shell$"));
        assert!(screen.contains("[ghostdev] running the project setup command"), "{screen}");
        assert!(screen.contains("setup-world"), "{screen}");
        assert!(screen.contains("agent got the prompt"), "{screen}");
        assert!(screen.contains("[ghostdev] Agent exited with status 3"), "{screen}");
        assert_eq!(status(&dir, "setup-exit"), "0\n");
        assert_eq!(status(&dir, "exit"), "3\n");
        // The shell left behind reads the terminal again, not the prompt file.
        session.write(b"echo back-$GD_WHO; exit 7\r".to_vec());
        assert_eq!(ended.recv_timeout(Duration::from_secs(10)).unwrap(), 7);
        assert!(session.capture(false).contains("back-world"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ctrl_c_ends_the_agent_and_leaves_a_shell() {
        let (dir, session, _ended) =
            launch("ctrl-c", &[("label", "Agent"), ("argv/0", "sh"), ("argv/1", "-c"), ("argv/2", "echo ready; sleep 300")]);
        until(&session, |s| s.contains("ready"));
        session.write(vec![0x03]);
        let screen = until(&session, |s| s.contains("shell$"));
        assert!(screen.contains("[ghostdev] Agent exited with status 130"), "{screen}");
        assert_eq!(status(&dir, "exit"), "130\n");
        assert_eq!(session.info().cmd, "sh");
        session.kill();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_stopped_agent_is_continued() {
        let (dir, session, _ended) =
            launch("ctrl-z", &[("argv/0", "sh"), ("argv/1", "-c"), ("argv/2", "echo ready; read x; echo \"resumed $x\"; sleep 300")]);
        until(&session, |s| s.contains("ready"));
        session.write(vec![0x1a]); // Ctrl+Z stops the agent; nobody is there to run `fg`
        std::thread::sleep(Duration::from_millis(100));
        session.write(b"ok\r".to_vec());
        until(&session, |s| s.contains("resumed ok"));
        session.kill();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn killing_during_the_agent_runs_no_shell() {
        let (dir, session, ended) = launch("kill", &[("argv/0", "sh"), ("argv/1", "-c"), ("argv/2", "echo ready; sleep 300")]);
        until(&session, |s| s.contains("ready"));
        session.kill();
        assert_eq!(ended.recv_timeout(Duration::from_secs(10)).unwrap(), -1);
        assert!(!session.capture(false).contains("shell$"));
        assert!(!dir.join("exit").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The server's stand-in agent, when Node is installed: exit status and prompt on stdin.
    #[test]
    fn fake_agent_through_node() {
        let agent = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../server/test/fake-agent.js");
        if std::process::Command::new("node").arg("--version").output().is_err() || !agent.exists() {
            eprintln!("skipped: node or fake-agent.js not found");
            return;
        }
        let agent = agent.to_str().unwrap();
        for (name, prompt, code) in [("node-0", "hello", "0\n"), ("node-3", "exit:3", "3\n")] {
            let files = [("label", "Fake"), ("argv/0", "node"), ("argv/1", agent), ("argv/2", "--agent"), ("stdin", prompt)];
            let (dir, session, _ended) = launch(name, &files);
            let screen = until(&session, |s| s.contains("shell$"));
            assert!(screen.contains("fake agent ready"), "{screen}");
            assert_eq!(status(&dir, "exit"), code);
            assert_eq!(screen.contains("[ghostdev] Fake exited with status 3"), code == "3\n", "{screen}");
            session.kill();
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}

/// The same ground as the Unix tests, with what a Windows machine has: `cmd.exe`,
/// `ping.exe` as the process that stays, PowerShell for a listening socket. These run a
/// real pseudo-console and real Job Objects.
#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use crate::pty::tests::cmd;
    use std::time::Instant;

    const LIMIT: Duration = Duration::from_secs(30);

    fn start(work: Work) -> (Arc<Session>, mpsc::Receiver<i32>) {
        let (tx, rx) = mpsc::channel();
        let spec = Spec { name: "t".into(), pane: "%1".into(), cols: 120, rows: 30, work };
        let session = Session::start(spec, move |_, code| tx.send(code).unwrap()).unwrap();
        (session, rx)
    }

    fn until<T>(what: &str, mut check: impl FnMut() -> Option<T>) -> T {
        let end = Instant::now() + LIMIT;
        loop {
            if let Some(value) = check() {
                return value;
            }
            assert!(Instant::now() < end, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn screen_with(session: &Session, needle: &str) -> String {
        let end = Instant::now() + LIMIT;
        loop {
            let screen = session.capture(false);
            if screen.contains(needle) {
                return screen;
            }
            assert!(Instant::now() < end, "{needle:?} never showed up:\n{screen}");
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn pid_of(list: &[Proc], image: &str) -> Option<u32> {
        list.iter().find(|p| p.image.eq_ignore_ascii_case(image)).map(|p| p.pid)
    }

    fn alive(pid: u32) -> bool {
        tree::Snapshot::take().has(pid)
    }

    #[test]
    fn a_command_runs_and_the_session_ends_with_it() {
        let mut command = cmd("echo hello-%GD_TEST%& exit 4");
        command.env.insert("GD_TEST".into(), "there".into());
        let (session, ended) = start(Work::Command(command));
        assert_eq!(ended.recv_timeout(LIMIT).unwrap(), 4);
        assert!(session.capture(false).contains("hello-there"), "{:?}", session.capture(false));
        until("the end of the session", || session.ended().then_some(()));
        assert!(!session.write(b"x".to_vec()) && session.attach().is_none());
    }

    #[test]
    fn a_command_that_cannot_start_is_an_error() {
        let mut command = cmd("");
        command.argv = vec!["C:\\nonexistent\\gd-nothing.exe".into()];
        assert!(Session::start(Spec { name: "t".into(), pane: "%1".into(), cols: 80, rows: 24, work: Work::Command(command) }, |_, _| {})
            .is_err());
    }

    #[test]
    fn input_reaches_an_interactive_shell() {
        let mut command = cmd("");
        command.argv = vec!["cmd.exe".into(), "/d".into(), "/k".into(), "echo ready".into()];
        let (session, ended) = start(Work::Command(command));
        screen_with(&session, "ready");
        let info = session.info();
        assert!(info.cmd.eq_ignore_ascii_case("cmd.exe"), "{info:?}");
        assert_eq!(info.panes[0].size, "120x30");
        assert!(!session.attached());
        // %OS% is expanded by the shell: the answer is not what was typed.
        assert!(session.write(b"echo typed-%OS%\r".to_vec()));
        screen_with(&session, "typed-Windows_NT");
        session.resize(100, 40);
        assert_eq!(session.info().panes[0].size, "100x40");
        assert!(session.write(b"exit 7\r".to_vec()));
        assert_eq!(ended.recv_timeout(LIMIT).unwrap(), 7);
    }

    #[test]
    fn killing_a_session_kills_the_grandchild() {
        // cmd.exe is the child; ping.exe, which it starts, is the grandchild.
        let (session, ended) = start(Work::Command(cmd("echo up& ping -n 600 127.0.0.1 >nul")));
        screen_with(&session, "up");
        let ping = until("ping.exe in the job", || pid_of(&session.processes(), "ping.exe"));
        let list = session.processes();
        let shell = pid_of(&list, "cmd.exe").expect("cmd.exe in the job");
        assert!(list.iter().any(|p| p.pid == ping && p.ppid == shell), "{list:?}");
        assert_eq!(session.info().panes[0].pid, shell.to_string());
        // cmd.exe waits for ping.exe: that is the program in front.
        assert!(session.info().cmd.eq_ignore_ascii_case("ping.exe"), "{:?}", session.info());
        assert!(session.ports().is_empty());
        assert!(alive(ping) && alive(shell));

        session.kill();
        assert_eq!(ended.recv_timeout(LIMIT).unwrap(), -1);
        assert!(session.processes().is_empty(), "{:?}", session.processes());
        until("the processes to be gone", || (!alive(ping) && !alive(shell)).then_some(()));
    }

    #[test]
    fn a_listening_port_is_found() {
        let script = "$l = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0); $l.Start(); \
                      Write-Host ('port-' + $l.LocalEndpoint.Port + '-open'); Start-Sleep 600";
        let mut command = cmd("");
        command.argv = ["powershell.exe", "-NoLogo", "-NoProfile", "-Command", script].map(String::from).to_vec();
        let (session, _ended) = start(Work::Command(command));
        let screen = screen_with(&session, "-open");
        let port: u16 =
            screen.split("port-").nth(1).and_then(|rest| rest.split('-').next()).and_then(|n| n.parse().ok()).expect("the port");
        let ports = until("the port in the table", || Some(session.ports()).filter(|ports| !ports.is_empty()));
        let shell: u32 = session.info().panes[0].pid.parse().unwrap();
        assert_eq!(ports, [Port { port, address: "127.0.0.1".into(), pid: shell }]);
        session.kill();
    }

    #[test]
    fn launch_runs_the_agent_then_the_shell_on_one_console() {
        let dir = std::env::temp_dir().join(format!("gd-session-{}-win-stages", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let files = [
            ("label", "Agent"),
            ("env/GD_WHO", "world"),
            ("argv/0", "cmd.exe"),
            ("argv/1", "/d"),
            ("argv/2", "/c"),
            ("argv/3", "echo agent-%GD_WHO%& exit 3"),
            ("shell/0", "cmd.exe"),
            ("shell/1", "/d"),
        ];
        for (file, content) in files {
            let path = dir.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, content).unwrap();
        }
        let plan = Plan::load(&dir, stages::base_env(), &std::env::temp_dir(), vec!["cmd.exe".into()], Default::default());
        let (session, ended) = start(Work::Launch(Box::new(plan)));
        let screen = screen_with(&session, "[ghostdev] Agent exited with status 3");
        assert!(screen.contains("agent-world"), "{screen}");
        let exit = until("the exit file", || std::fs::read_to_string(dir.join("exit")).ok());
        assert_eq!(exit, "3\n");
        // The shell left behind is a second command on the same pseudo-console.
        until("the prompt of the shell", || {
            session.capture(false).rsplit("status 3").next().filter(|after| after.contains('>')).map(|_| ())
        });
        assert!(session.write(b"echo back-%GD_WHO%\r".to_vec()));
        screen_with(&session, "back-world");
        assert!(session.write(b"exit 7\r".to_vec()));
        assert_eq!(ended.recv_timeout(LIMIT).unwrap(), 7);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
