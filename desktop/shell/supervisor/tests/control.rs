//! The supervisor's control client against the real `ghostdev-host` binary, without the
//! Node server: this is the part of `stack.rs` that runs on Windows too, where the control
//! channel is a named pipe that the client opens as a file.
//! Needs `cargo build -p ghostdev-host` (a plain `cargo test` in the workspace does it).

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

use ghostdev_supervisor::{read_host_json, HostClient, HostInfo};

const TIMEOUT: Duration = Duration::from_secs(5);

fn host_bin() -> PathBuf {
    let name = if cfg!(windows) { "ghostdev-host.exe" } else { "ghostdev-host" };
    let bin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/debug").join(name);
    assert!(bin.is_file(), "build the host first (cargo build -p ghostdev-host): {} is missing", bin.display());
    bin
}

/// A host on a throwaway state directory; killed and cleaned up on drop.
struct Host {
    child: Child,
    dir: PathBuf,
}

impl Host {
    fn start(name: &str) -> (Host, HostInfo) {
        let dir = std::env::temp_dir().join(format!("gd-sup-control-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let child = Command::new(host_bin())
            .arg("--state-dir")
            .arg(&dir)
            .args(["--idle-exit", "0"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start ghostdev-host");
        let mut host = Host { child, dir };
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Ok(info) = read_host_json(&host.dir) {
                assert_eq!(info.pid, host.child.id());
                return (host, info);
            }
            assert!(host.child.try_wait().unwrap().is_none(), "the host exited before it was ready");
            assert!(Instant::now() < deadline, "timed out waiting for host.json");
            sleep(Duration::from_millis(30));
        }
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn hello_sessions_and_shutdown() {
    let (mut host, info) = Host::start("hello");
    if cfg!(windows) {
        assert!(info.endpoint.starts_with(r"\\.\pipe\ghostdev-host-"), "{}", info.endpoint);
    }
    let mut client = HostClient::connect(&info, TIMEOUT).expect("hello");
    assert_eq!(client.sessions().unwrap(), 0);
    // A second connection while the first is open, as the server holds one of its own.
    let mut second = HostClient::connect(&info, TIMEOUT).expect("a second connection");
    assert_eq!(second.sessions().unwrap(), 0);
    assert_eq!(client.sessions().unwrap(), 0);

    // A stale token is not a host to adopt.
    let stale = HostInfo { token: "0".repeat(64), ..info.clone() };
    assert!(HostClient::connect(&stale, TIMEOUT).is_err());

    assert!(client.shutdown(false).unwrap(), "a host without sessions stops when asked");
    let deadline = Instant::now() + Duration::from_secs(20);
    let status = loop {
        if let Some(status) = host.child.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < deadline, "the host did not exit after shutdown");
        sleep(Duration::from_millis(30));
    };
    assert!(status.success());
    assert!(read_host_json(&host.dir).is_err(), "host.json is removed on a clean exit");
    assert!(HostClient::connect(&info, TIMEOUT).is_err());
}
