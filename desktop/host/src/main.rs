//! ghostdev-host: the process that owns the terminals. It outlives the window and the
//! server, which reconnect to it; see `README.md` next to this crate and ADR 0001, section 5.

mod auth;
mod exec;
mod host;
mod ipc;
mod keys;
mod pty;
mod ring;
mod screen;
mod session;
mod stages;
mod ticket;
mod tree;
mod ws;

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ghostdev_proto::PROTOCOL;

use crate::host::Host;

const USAGE: &str = "usage: ghostdev-host --state-dir <dir> [--idle-exit <seconds>]
       ghostdev-host exec [--keep] -- <program> [<argument>...]

  --state-dir <dir>      where host.json lives, and on Unix host.sock (or GHOSTDEV_STATE_DIR)
  --idle-exit <seconds>  exit after this long with no session and no client; 0 never (default 600)
  --version              print the version and the protocol number

  exec                   run a program to its end, and end whatever it leaves running
  exec --keep            leave that alone, and end it only when this process is stopped";

struct Options {
    state_dir: PathBuf,
    idle_exit: u64,
}

fn options(mut args: impl Iterator<Item = String>) -> Result<Options, String> {
    let mut state_dir = std::env::var_os("GHOSTDEV_STATE_DIR").filter(|v| !v.is_empty()).map(PathBuf::from);
    let mut idle_exit = 600;
    while let Some(arg) = args.next() {
        let mut value = |name: &str| args.next().ok_or(format!("{name} needs a value"));
        match arg.as_str() {
            "--state-dir" => state_dir = Some(PathBuf::from(value("--state-dir")?)),
            "--idle-exit" => idle_exit = value("--idle-exit")?.parse().map_err(|_| "--idle-exit needs a number of seconds")?,
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(Options { state_dir: state_dir.ok_or("--state-dir is required")?, idle_exit })
}

fn main() -> ExitCode {
    // First, and as the system gave them: what follows `exec` is another program's.
    let mut raw = std::env::args_os().skip(1);
    if raw.next().is_some_and(|first| first == "exec") {
        match exec::parse(raw) {
            // Not through ExitCode, which holds eight bits: a status on Windows has 32.
            Ok(request) => std::process::exit(exec::run(request)),
            Err(e) => {
                eprintln!("ghostdev-host: {e}\n{USAGE}");
                return ExitCode::from(2);
            }
        }
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version") {
        println!("ghostdev-host {} protocol {PROTOCOL}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    let options = match options(args.into_iter()) {
        Ok(options) => options,
        Err(e) => {
            eprintln!("ghostdev-host: {e}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(e) => {
            eprintln!("ghostdev-host: {e}");
            return ExitCode::FAILURE;
        }
    };
    let code = runtime.block_on(run(options));
    // Session threads may still sit in a read that never returns.
    runtime.shutdown_timeout(Duration::from_millis(200));
    code
}

async fn run(options: Options) -> ExitCode {
    let dir = &options.state_dir;
    if let Err(e) = auth::prepare_state_dir(dir) {
        eprintln!("ghostdev-host: {}: {e}", dir.display());
        return ExitCode::FAILURE;
    }
    let endpoint = ipc::endpoint(dir);
    // The listener is the single instance lock: nothing is written before it is ours.
    let listener = match ipc::Listener::bind(&endpoint) {
        Ok(listener) => listener,
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
            eprintln!("ghostdev-host: already running on {}", endpoint.display());
            return ExitCode::from(3);
        }
        Err(e) => {
            eprintln!("ghostdev-host: {}: {e}", endpoint.display());
            return ExitCode::FAILURE;
        }
    };
    let started = async {
        let terminals = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = terminals.local_addr()?.port();
        let token = auth::random_hex(32)?;
        let file = auth::HostFile {
            pid: std::process::id(),
            endpoint: endpoint.to_string_lossy().into_owned(),
            token: token.clone(),
            protocol: PROTOCOL,
            version: env!("CARGO_PKG_VERSION").into(),
        };
        auth::write_host_file(dir, &file)?;
        std::io::Result::Ok((terminals, Host::new(token, port)))
    };
    let (terminals, host) = match started.await {
        Ok(parts) => parts,
        Err(e) => {
            eprintln!("ghostdev-host: {e}");
            return ExitCode::FAILURE;
        }
    };
    eprintln!("ghostdev-host {}: control {}, terminals 127.0.0.1:{}", env!("CARGO_PKG_VERSION"), endpoint.display(), host.ws_port);

    let control = tokio::spawn(ipc::serve(listener, host.clone()));
    let websocket = tokio::spawn(ws::serve(terminals, host.clone()));
    let why = tokio::select! {
        _ = host.stop.notified() => "shutdown requested",
        _ = idle(&host, options.idle_exit) => "idle",
        _ = signal() => "signal",
    };
    eprintln!("ghostdev-host: stopping ({why})");

    websocket.abort();
    let all = host.clone();
    let _ = tokio::task::spawn_blocking(move || all.kill_all()).await;
    // Let the answer to `shutdown` and the last events leave before the socket goes.
    tokio::time::sleep(Duration::from_millis(100)).await;
    control.abort();
    let _ = control.await; // drops the listener: the socket is removed, the pipe is closed
    let _ = std::fs::remove_file(dir.join(auth::HOST_FILE));
    ExitCode::SUCCESS
}

/// Returns once the host has had no session and no client for `seconds`. Never, for 0.
async fn idle(host: &Arc<Host>, seconds: u64) {
    if seconds == 0 {
        return std::future::pending().await;
    }
    let mut since = Instant::now();
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if host.busy() {
            since = Instant::now();
        } else if since.elapsed() >= Duration::from_secs(seconds) {
            return;
        }
    }
}

#[cfg(unix)]
async fn signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let (Ok(mut term), Ok(mut int)) = (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) else {
        return std::future::pending().await;
    };
    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
    }
}

/// What Windows has in place of signals: Ctrl+C and Ctrl+Break when the host has a console,
/// the console closing, the user logging off and the system shutting down. For the last
/// three Windows gives the process a few seconds and then ends it; whatever is left of the
/// sessions then dies with their Job Objects.
#[cfg(windows)]
async fn signal() {
    use tokio::signal::windows::{ctrl_break, ctrl_c, ctrl_close, ctrl_logoff, ctrl_shutdown};
    let (Ok(mut c), Ok(mut brk), Ok(mut close), Ok(mut logoff), Ok(mut shutdown)) =
        (ctrl_c(), ctrl_break(), ctrl_close(), ctrl_logoff(), ctrl_shutdown())
    else {
        return std::future::pending().await;
    };
    tokio::select! {
        _ = c.recv() => {}
        _ = brk.recv() => {}
        _ = close.recv() => {}
        _ = logoff.recv() => {}
        _ = shutdown.recv() => {}
    }
}

#[cfg(not(any(unix, windows)))]
async fn signal() {
    if tokio::signal::ctrl_c().await.is_err() {
        std::future::pending::<()>().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Options, String> {
        options(args.iter().map(|a| a.to_string()))
    }

    #[test]
    fn flags() {
        let o = parse(&["--state-dir", "/tmp/gd", "--idle-exit", "0"]).unwrap();
        assert_eq!((o.state_dir, o.idle_exit), (PathBuf::from("/tmp/gd"), 0));
        assert_eq!(parse(&["--state-dir", "/x"]).unwrap().idle_exit, 600);
        assert!(parse(&["--state-dir"]).is_err());
        assert!(parse(&["--state-dir", "/x", "--idle-exit", "soon"]).is_err());
        assert!(parse(&["--state-dir", "/x", "--bogus"]).is_err());
    }
}
