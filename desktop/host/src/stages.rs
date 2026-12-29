//! What `server/lib/run-agent.sh` does, without bash: from the launch directory that
//! `server/lib/launch.js` writes, run the optional setup command, then the agent, then the
//! user's shell, all in the session's one terminal, and record the exit statuses in files for
//! `server/lib/launches.js`.
//!
//! The launch directory:
//!
//! | Entry | Meaning |
//! |---|---|
//! | `env/<NAME>` | environment of every stage; the file content is the value, exactly |
//! | `cwd` | working directory; the home directory when it cannot be entered |
//! | `label` | the agent's name, for the message when it fails |
//! | `setup-argv/<i>` | optional setup command, already wrapped in the user's shell by the server |
//! | `setup` | the setup text of today's launch.js; run with `bash -c` when `setup-argv` is absent (Unix) |
//! | `argv/<i>` | the agent; none means a plain shell |
//! | `stdin` | optional file that becomes the agent's standard input |
//! | `verbatim` | marker: `argv/1` is a ready cmd.exe command line (Windows) |
//! | `shell/<i>` | the interactive shell left behind; default: the host's default shell |
//! | `shell-env/<NAME>` | added to the environment of that shell only |
//!
//! Written back: `setup-exit` and `exit`, a number and a line break, through a temporary file
//! and a rename.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::pty::Command;

pub type Env = BTreeMap<String, String>;

/// Variables of the server that must not reach a session. The first four are the list of
/// run-agent.sh; the last is the host's own token.
pub const SECRET_ENV: [&str; 5] =
    ["GHOSTDEV_BASIC_AUTH", "GHOSTDEV_TELEGRAM_TOKEN", "TELEGRAM_BOT_TOKEN", "GHOSTDEV_PROXMOX_TOKEN_SECRET", "GHOSTDEV_HOST_TOKEN"];

/// The environment of a new session before the request adds to it: the host's own, without
/// secrets and without the traces of a terminal the host itself may have been started from.
pub fn base_env() -> Env {
    let mut env: Env = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
    for name in SECRET_ENV.iter().chain(&["TMUX", "TMUX_PANE", "TERM_PROGRAM", "TERM_PROGRAM_VERSION"]) {
        env.remove(*name);
    }
    env.insert("TERM".into(), "xterm-256color".into());
    env.insert("COLORTERM".into(), "truecolor".into());
    env
}

/// The shell of a session nobody chose one for.
pub fn default_shell(env: &Env) -> Vec<String> {
    if cfg!(windows) {
        vec![env.get("ComSpec").cloned().unwrap_or_else(|| "cmd.exe".into())]
    } else {
        vec![env.get("SHELL").filter(|s| !s.is_empty()).cloned().unwrap_or_else(|| "/bin/bash".into()), "-l".into()]
    }
}

pub fn home(env: &Env) -> PathBuf {
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    env.get(name).map(PathBuf::from).unwrap_or_else(std::env::temp_dir)
}

/// Everything a launch needs, read once from the directory.
#[derive(Debug, Clone, Default)]
pub struct Plan {
    pub dir: PathBuf,
    /// The directory was not there: say so and go to the shell.
    pub missing: bool,
    pub env: Env,
    pub cwd: PathBuf,
    pub label: String,
    pub setup: Option<Vec<String>>,
    pub argv: Vec<String>,
    pub stdin: Option<PathBuf>,
    pub verbatim: bool,
    pub shell: Vec<String>,
    pub shell_env: Env,
}

/// Files `0`, `1`, `2`… of a directory, in order, until one is missing.
fn numbered(dir: &Path) -> Vec<String> {
    (0..).map_while(|i| fs::read_to_string(dir.join(i.to_string())).ok()).collect()
}

/// Every regular file of a directory as name and content.
fn named(dir: &Path) -> Env {
    let Ok(entries) = fs::read_dir(dir) else { return Env::new() };
    entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| Some((e.file_name().into_string().ok()?, fs::read_to_string(e.path()).ok()?)))
        .collect()
}

impl Plan {
    /// `env` is the base environment with the request's variables; `cwd` the request's
    /// directory, used when the launch directory names none; `shell` the default shell.
    pub fn load(dir: &Path, mut env: Env, cwd: &Path, shell: Vec<String>) -> Plan {
        let missing = !dir.is_dir();
        env.extend(named(&dir.join("env")));
        // Hooks must reach ghostdev directly even behind a proxy.
        if ["http_proxy", "HTTP_PROXY"].iter().any(|n| env.get(*n).is_some_and(|v| !v.is_empty())) {
            for name in ["NO_PROXY", "no_proxy"] {
                let old = env.get(name).filter(|v| !v.is_empty()).map(|v| format!("{v},")).unwrap_or_default();
                env.insert(name.into(), format!("{old}127.0.0.1,localhost"));
            }
        }
        let wanted = fs::read_to_string(dir.join("cwd")).map(PathBuf::from).unwrap_or_else(|_| cwd.to_path_buf());
        let cwd = if wanted.is_dir() { wanted } else { home(&env) };

        let mut setup = Some(numbered(&dir.join("setup-argv"))).filter(|argv| !argv.is_empty());
        if setup.is_none() && cfg!(unix) {
            let text = fs::read_to_string(dir.join("setup")).unwrap_or_default();
            if !text.is_empty() {
                setup = Some(vec!["bash".into(), "-c".into(), text]);
            }
        }
        let stdin = Some(dir.join("stdin")).filter(|f| f.is_file());
        let own_shell = numbered(&dir.join("shell"));
        Plan {
            missing,
            env,
            cwd,
            label: fs::read_to_string(dir.join("label")).unwrap_or_default(),
            setup,
            argv: numbered(&dir.join("argv")),
            stdin,
            verbatim: dir.join("verbatim").exists(),
            shell: if own_shell.is_empty() { shell } else { own_shell },
            shell_env: named(&dir.join("shell-env")),
            dir: dir.to_path_buf(),
        }
    }

    fn command(&self, argv: &[String]) -> Command {
        Command { argv: argv.to_vec(), verbatim: false, cwd: self.cwd.clone(), env: self.env.clone(), stdin: None }
    }
}

/// Why a stage did not give an exit status.
pub enum Stop {
    /// The command could not be started.
    Spawn(io::Error),
    /// The session was killed: nothing else may run.
    Killed,
}

/// What the stages need from a session.
pub trait Runner {
    /// Runs a command to its end and returns its exit status. With `resume`, a command that
    /// gets stopped (Ctrl+Z) is continued: no shell is above it to bring it back.
    fn run(&mut self, cmd: &Command, resume: bool) -> Result<i32, Stop>;
    /// Writes to the terminal as if a program had.
    fn print(&mut self, text: &str);
}

/// Atomically writes a status number for the server.
fn record(dir: &Path, name: &str, code: i32) {
    let tmp = dir.join(format!("{name}.tmp"));
    if fs::write(&tmp, format!("{code}\n")).is_ok() {
        let _ = fs::rename(&tmp, dir.join(name));
    }
}

/// Runs one command; a command that cannot start counts as status 127, with the reason on
/// the terminal, as a shell would report it.
fn stage(runner: &mut dyn Runner, cmd: &Command, resume: bool) -> Option<i32> {
    match runner.run(cmd, resume) {
        Ok(code) => Some(code),
        Err(Stop::Killed) => None,
        Err(Stop::Spawn(e)) => {
            runner.print(&format!("ghostdev: cannot start {}: {e}\r\n", cmd.argv.first().map(String::as_str).unwrap_or("")));
            Some(127)
        }
    }
}

/// Runs the plan. Returns the exit status of the last command (the shell), or `None` when
/// the session was killed on the way. The messages are those of run-agent.sh.
pub fn run(plan: &Plan, runner: &mut dyn Runner) -> Option<i32> {
    let shell = |runner: &mut dyn Runner| {
        let mut cmd = plan.command(&plan.shell);
        cmd.env.extend(plan.shell_env.clone());
        stage(runner, &cmd, false)
    };
    if plan.missing {
        runner.print(&format!("ghostdev: missing launch directory {}\r\n", plan.dir.display()));
        return shell(runner);
    }
    if let Some(setup) = &plan.setup {
        runner.print("\x1b[2m[ghostdev] running the project setup command\x1b[0m\r\n");
        let code = stage(runner, &plan.command(setup), false)?;
        record(&plan.dir, "setup-exit", code);
        if code != 0 {
            runner.print(&format!("\r\n[ghostdev] setup failed with status {code}\r\n"));
            return shell(runner);
        }
    }
    if !plan.argv.is_empty() {
        let mut agent = plan.command(&plan.argv);
        agent.stdin = plan.stdin.clone();
        agent.verbatim = plan.verbatim;
        let code = stage(runner, &agent, true)?;
        record(&plan.dir, "exit", code);
        if code != 0 {
            runner.print(&format!("\r\n[ghostdev] {} exited with status {code}\r\n", plan.label));
        }
    }
    shell(runner)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A runner that answers from a script and writes down what it was asked.
    #[derive(Default)]
    struct Fake {
        codes: Vec<Result<i32, Stop>>,
        ran: Vec<Command>,
        printed: String,
    }

    impl Runner for Fake {
        fn run(&mut self, cmd: &Command, _resume: bool) -> Result<i32, Stop> {
            self.ran.push(cmd.clone());
            self.codes.remove(0)
        }
        fn print(&mut self, text: &str) {
            self.printed.push_str(text);
        }
    }

    fn launch_dir(name: &str, files: &[(&str, &str)]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gd-stages-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        for (file, content) in files {
            let path = dir.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn load(dir: &Path) -> Plan {
        let env = Env::from([("HOME".to_string(), "/".to_string()), ("GHOSTDEV_SESSION".to_string(), "s".to_string())]);
        Plan::load(dir, env, Path::new("/"), vec!["sh".into(), "-i".into()])
    }

    fn run_with(dir: &Path, codes: Vec<Result<i32, Stop>>) -> (Option<i32>, Fake) {
        let mut fake = Fake { codes, ..Default::default() };
        let code = run(&load(dir), &mut fake);
        (code, fake)
    }

    #[test]
    fn reads_the_directory() {
        let tmp = std::env::temp_dir();
        let dir = launch_dir(
            "read",
            &[
                ("cwd", tmp.to_str().unwrap()),
                ("label", "Claude Code"),
                ("env/A", "1\n"),
                ("env/http_proxy", "http://proxy:3128"),
                ("env/NO_PROXY", "corp"),
                ("argv/0", "claude"),
                ("argv/1", "--model"),
                ("argv/2", "x y\n"),
                ("argv/4", "not reached"),
                ("stdin", "prompt"),
                ("shell/0", "zsh"),
                ("shell-env/B", "2"),
                ("setup-argv/0", "sh"),
                ("setup", "ignored when setup-argv exists"),
            ],
        );
        let plan = load(&dir);
        assert!(!plan.missing && !plan.verbatim);
        assert_eq!(plan.cwd, tmp);
        assert_eq!(plan.env["A"], "1\n"); // exactly, trailing line break included
        assert_eq!(plan.env["GHOSTDEV_SESSION"], "s");
        assert_eq!(plan.env["NO_PROXY"], "corp,127.0.0.1,localhost");
        assert_eq!(plan.env["no_proxy"], "127.0.0.1,localhost");
        assert_eq!(plan.argv, ["claude", "--model", "x y\n"]);
        assert_eq!(plan.stdin, Some(dir.join("stdin")));
        assert_eq!(plan.setup.as_deref(), Some(&["sh".to_string()][..]));
        assert_eq!(plan.shell, ["zsh"]);
        assert_eq!(plan.shell_env["B"], "2");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn defaults_when_entries_are_absent() {
        let dir = launch_dir("defaults", &[("cwd", "/nonexistent/gd"), ("setup", "make deps")]);
        let plan = load(&dir);
        assert_eq!(plan.cwd, Path::new("/")); // HOME of the test environment
        assert_eq!(plan.shell, ["sh", "-i"]);
        assert!(plan.argv.is_empty() && plan.stdin.is_none());
        #[cfg(unix)]
        assert_eq!(plan.setup.unwrap(), ["bash", "-c", "make deps"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn agent_then_shell() {
        let dir = launch_dir("ok", &[("argv/0", "agent"), ("label", "Agent"), ("stdin", "p"), ("shell-env/B", "2")]);
        let (code, fake) = run_with(&dir, vec![Ok(0), Ok(5)]);
        assert_eq!(code, Some(5));
        assert_eq!(fake.printed, "");
        assert_eq!(fake.ran[0].argv, ["agent"]);
        assert_eq!(fake.ran[0].stdin, Some(dir.join("stdin")));
        assert!(!fake.ran[0].env.contains_key("B"));
        assert_eq!(fake.ran[1].argv, ["sh", "-i"]);
        assert!(fake.ran[1].stdin.is_none());
        assert_eq!(fake.ran[1].env["B"], "2");
        assert_eq!(fs::read_to_string(dir.join("exit")).unwrap(), "0\n");
        assert!(!dir.join("exit.tmp").exists() && !dir.join("setup-exit").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_failing_agent_is_reported_and_leaves_a_shell() {
        let dir = launch_dir("fail", &[("argv/0", "agent"), ("label", "Agent X")]);
        let (code, fake) = run_with(&dir, vec![Ok(3), Ok(0)]);
        assert_eq!(code, Some(0));
        assert_eq!(fake.printed, "\r\n[ghostdev] Agent X exited with status 3\r\n");
        assert_eq!(fs::read_to_string(dir.join("exit")).unwrap(), "3\n");
        assert_eq!(fake.ran.len(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_failing_setup_skips_the_agent() {
        let dir = launch_dir("setup", &[("argv/0", "agent"), ("setup-argv/0", "sh"), ("setup-argv/1", "-c")]);
        let (code, fake) = run_with(&dir, vec![Ok(2), Ok(0)]);
        assert_eq!(code, Some(0));
        assert_eq!(
            fake.printed,
            "\x1b[2m[ghostdev] running the project setup command\x1b[0m\r\n\r\n[ghostdev] setup failed with status 2\r\n"
        );
        assert_eq!(fake.ran.iter().map(|c| c.argv[0].as_str()).collect::<Vec<_>>(), ["sh", "sh"]);
        assert_eq!(fs::read_to_string(dir.join("setup-exit")).unwrap(), "2\n");
        assert!(!dir.join("exit").exists());

        let (_, fake) = run_with(&dir, vec![Ok(0), Ok(0), Ok(0)]);
        assert_eq!(fake.ran.len(), 3);
        assert_eq!(fs::read_to_string(dir.join("setup-exit")).unwrap(), "0\n");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn no_agent_means_a_plain_shell() {
        let dir = launch_dir("shell", &[("label", "Shell")]);
        let (code, fake) = run_with(&dir, vec![Ok(0)]);
        assert_eq!((code, fake.ran.len()), (Some(0), 1));
        assert!(!dir.join("exit").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_missing_directory_goes_to_the_shell() {
        let dir = std::env::temp_dir().join("gd-stages-nonexistent");
        let (code, fake) = run_with(&dir, vec![Ok(0)]);
        assert_eq!(code, Some(0));
        assert!(fake.printed.starts_with("ghostdev: missing launch directory "));
        assert_eq!(fake.ran[0].argv, ["sh", "-i"]);
    }

    #[test]
    fn a_command_that_cannot_start_counts_as_127() {
        let dir = launch_dir("spawn", &[("argv/0", "agent"), ("label", "Agent")]);
        let (code, fake) = run_with(&dir, vec![Err(Stop::Spawn(io::Error::other("no such file"))), Ok(0)]);
        assert_eq!(code, Some(0));
        assert_eq!(fake.printed, "ghostdev: cannot start agent: no such file\r\n\r\n[ghostdev] Agent exited with status 127\r\n");
        assert_eq!(fs::read_to_string(dir.join("exit")).unwrap(), "127\n");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_killed_session_runs_nothing_more() {
        let dir = launch_dir("killed", &[("argv/0", "agent")]);
        let (code, fake) = run_with(&dir, vec![Err(Stop::Killed)]);
        assert_eq!((code, fake.ran.len()), (None, 1));
        assert!(!dir.join("exit").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn base_environment_has_no_secrets() {
        let env = base_env();
        assert_eq!(env["TERM"], "xterm-256color");
        assert!(SECRET_ENV.iter().all(|name| !env.contains_key(*name)));
        assert!(!env.contains_key("TMUX"));
        assert!(!default_shell(&env).is_empty());
    }
}
