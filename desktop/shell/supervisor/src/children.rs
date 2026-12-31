use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::path::Path;
use std::process::{Child, Command, Stdio};

use crate::appimage::restore_env;
use crate::supervisor::Config;
use crate::{Error, Result};

/// Variables that must not leak from whatever started the application into the host,
/// the server or the sessions: the list `scripts/dev-host-stack.sh` unsets.
pub const SCRUBBED_ENV: &[&str] = &[
    "TMUX",
    "TMUX_PANE",
    "GHOSTDEV_TMUX_SOCKET",
    "GHOSTDEV_TMUX_USER",
    "GHOSTDEV_HOST_ENDPOINT",
    "GHOSTDEV_HOST_TOKEN",
    "GHOSTDEV_HOST_TOKEN_FILE",
    "GHOSTDEV_BASIC_AUTH",
    "GHOSTDEV_PREVIEW_ORIGIN",
    "GHOSTDEV_PREVIEW_PORT",
    "GHOSTDEV_RELAY_URL",
    "GHOSTDEV_RELAY_TOKEN",
    "GHOSTDEV_AUTH_PROXY_SECRET",
    "GHOSTDEV_RELAY_PAGE_URL",
    "GHOSTDEV_RELAY_TARGET",
    "GHOSTDEV_TELEGRAM_TOKEN",
    "TELEGRAM_BOT_TOKEN",
    "GHOSTDEV_PROXMOX_ENABLED",
    "GHOSTDEV_STATE_DIR",
    "GHOSTDEV_FILES_ROOT",
    "GHOSTDEV_EXTRA_ROOTS",
    "GHOSTDEV_WORKTREES_DIR",
    "GHOSTDEV_WEB_ROOT",
    "GHOSTDEV_ENTER_KEY",
    "GHOSTDEV_STATS_BIND",
    "GHOSTDEV_STATS_PORT",
    "GHOSTDEV_TERMINAL",
    "GHOSTDEV_URL",
    "GHOSTDEV_WS",
    "GHOSTDEV_TOKEN",
    "GHOSTDEV_SESSION",
    "GHOSTDEV_WORKSPACE",
    "GHOSTDEV_API",
    "GHOSTDEV_CLI",
    "GHOSTDEV_SKILL",
    "GHOSTDEV_AGENT_HINT",
    "GHOSTDEV_HOST_STATS_MODULE",
    "GHOSTDEV_NODE_LABEL",
    "GHOSTDEV_DESKTOP_VERSION",
    "GHOSTDEV_DESKTOP_PACKAGE",
];

/// What the server is started with, on top of the scrubbed environment. The first nine
/// are the script's; `GHOSTDEV_STOP_ON_STDIN` is how the server is stopped cleanly on
/// every platform (server/index.js): closing its stdin, since Windows has no SIGTERM.
/// `GHOSTDEV_HOST_BIN` is the program whose `exec` runs the server's commands on Windows.
/// `GHOSTDEV_DESKTOP_VERSION` and `_PACKAGE` tell the server that it is the application's: the
/// `ghostdev` command then runs on the bundled Node, and the server looks for a newer version.
pub fn server_env(cfg: &Config, port: u16, enter_key: &str) -> Vec<(&'static str, OsString)> {
    let flag = |on: bool| OsString::from(if on { "true" } else { "false" });
    let mut env: Vec<(&'static str, OsString)> = vec![
        ("GHOSTDEV_STATE_DIR", cfg.state_dir.clone().into()),
        ("GHOSTDEV_TERMINAL", "host".into()),
        ("GHOSTDEV_WEB_ROOT", cfg.layout.web_root.clone().into()),
        ("GHOSTDEV_STATS_BIND", "127.0.0.1".into()),
        ("GHOSTDEV_STATS_PORT", port.to_string().into()),
        ("GHOSTDEV_ENTER_KEY", enter_key.into()),
        ("GHOSTDEV_SHOW_PUBLIC_IP", flag(cfg.show_public_ip)),
        ("GHOSTDEV_PUSH", flag(cfg.push)),
        ("GHOSTDEV_STOP_ON_STDIN", "1".into()),
    ];
    env.push(("GHOSTDEV_HOST_BIN", cfg.layout.host_bin.clone().into()));
    if let Some(version) = &cfg.app_version {
        env.push(("GHOSTDEV_DESKTOP_VERSION", version.into()));
        env.push(("GHOSTDEV_DESKTOP_PACKAGE", cfg.package.into()));
    }
    if let Some(root) = &cfg.files_root {
        env.push(("GHOSTDEV_FILES_ROOT", root.clone().into()));
    }
    env
}

fn log_file(state_dir: &Path, name: &str) -> Result<File> {
    let path = state_dir.join("logs").join(name);
    OpenOptions::new().create(true).append(true).open(&path).map_err(|e| Error::io(format!("cannot open {}", path.display()), e))
}

/// Common to both children: scrubbed environment, the home override, output appended
/// to a log file (a pipe to this process would break a host that outlives it), and
/// no tie to this process's console or terminal.
fn prepare(mut command: Command, cfg: &Config, log: &str) -> Result<Command> {
    restore_env(&mut command);
    for name in SCRUBBED_ENV {
        command.env_remove(name);
    }
    if let Some(home) = &cfg.home {
        command.env(if cfg!(windows) { "USERPROFILE" } else { "HOME" }, home);
    }
    let out = log_file(&cfg.state_dir, log)?;
    let err = out.try_clone().map_err(|e| Error::io("cannot duplicate the log handle", e))?;
    command.stdout(out).stderr(err);
    #[cfg(unix)]
    {
        // Own process group: Ctrl+C in a terminal the shell was started from does not
        // reach the children; they are stopped in order by `Supervisor::shutdown`.
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: no console window flashes for node.exe or the host.
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    Ok(command)
}

/// `ghostdev-host --state-dir <dir> --idle-exit <seconds>`.
pub(crate) fn spawn_host(cfg: &Config) -> Result<Child> {
    let mut command = Command::new(&cfg.layout.host_bin);
    command.arg("--state-dir").arg(&cfg.state_dir).arg("--idle-exit").arg(cfg.host_idle_exit.to_string()).stdin(Stdio::null());
    prepare(command, cfg, "host.log")?.spawn().map_err(|e| Error::io(format!("cannot start {}", cfg.layout.host_bin.display()), e))
}

/// `node server/index.js` with the gateway environment. Its stdin is a pipe this
/// process holds: closing it, or dying, stops the server.
pub(crate) fn spawn_server(cfg: &Config, port: u16, enter_key: &str) -> Result<Child> {
    let mut command = Command::new(&cfg.layout.node);
    command.arg(&cfg.layout.server_entry).stdin(Stdio::piped());
    // After `prepare`: it removes several of the names set here.
    prepare(command, cfg, "server.log")?
        .envs(server_env(cfg, port, enter_key))
        .spawn()
        .map_err(|e| Error::io(format!("cannot start {}", cfg.layout.node.display()), e))
}
