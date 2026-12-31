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
pub const SECRET_ENV: [&str; 7] = [
    "GHOSTDEV_BASIC_AUTH",
    "GHOSTDEV_TELEGRAM_TOKEN",
    "TELEGRAM_BOT_TOKEN",
    "GHOSTDEV_PROXMOX_TOKEN_SECRET",
    "GHOSTDEV_HOST_TOKEN",
    "GHOSTDEV_RELAY_TOKEN",
    "GHOSTDEV_AUTH_PROXY_SECRET",
];

/// Windows finds a variable whatever the case of its name (`Path`, `PATH`), and a process
/// has one of each. Everything that reads or changes an [`Env`] goes through the functions
/// below, so that a variable of a request replaces the inherited one instead of standing
/// next to it under another spelling.
const FOLD: bool = cfg!(windows);

fn key_in<'a>(env: &'a Env, name: &str, fold: bool) -> Option<&'a String> {
    if fold {
        env.keys().find(|k| k.eq_ignore_ascii_case(name))
    } else {
        env.get_key_value(name).map(|(k, _)| k)
    }
}

fn get_in<'a>(env: &'a Env, name: &str, fold: bool) -> Option<&'a String> {
    key_in(env, name, fold).and_then(|k| env.get(k))
}

fn unset_in(env: &mut Env, name: &str, fold: bool) {
    if fold {
        env.retain(|k, _| !k.eq_ignore_ascii_case(name));
    } else {
        env.remove(name);
    }
}

fn set_in(env: &mut Env, name: &str, value: String, fold: bool) {
    unset_in(env, name, fold);
    env.insert(name.to_string(), value);
}

/// The value of a variable.
pub fn get<'a>(env: &'a Env, name: &str) -> Option<&'a String> {
    get_in(env, name, FOLD)
}

/// Sets a variable, in place of any other spelling of its name where case does not count.
pub fn set(env: &mut Env, name: &str, value: impl Into<String>) {
    set_in(env, name, value.into(), FOLD);
}

/// Adds `more` to `env`; a variable of `more` wins.
pub fn merge(env: &mut Env, more: Env) {
    for (name, value) in more {
        set_in(env, &name, value, FOLD);
    }
}

/// The environment of a new session before the request adds to it: the host's own, without
/// secrets and without the traces of a terminal the host itself may have been started from.
pub fn base_env() -> Env {
    let mut env: Env = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
    for name in SECRET_ENV.iter().chain(&["TMUX", "TMUX_PANE", "TERM_PROGRAM", "TERM_PROGRAM_VERSION"]) {
        unset_in(&mut env, name, FOLD);
    }
    set(&mut env, "TERM", "xterm-256color");
    set(&mut env, "COLORTERM", "truecolor");
    env
}

/// Where a program of this name is, on Windows: the first directory of `PATH` that has
/// it. `exists` is the file system, so that the rule can be tested anywhere.
#[cfg(any(windows, test))]
fn find_program(env: &Env, name: &str, fold: bool, exists: &dyn Fn(&str) -> bool) -> Option<String> {
    let path = get_in(env, "PATH", fold)?;
    path.split(';')
        .map(|dir| dir.trim().trim_matches('"').trim_end_matches(['\\', '/']))
        .filter(|dir| !dir.is_empty())
        .map(|dir| format!("{dir}\\{name}"))
        .find(|file| exists(file))
}

/// PowerShell on Windows: PowerShell 7 (`pwsh.exe`) when it is installed, else Windows
/// PowerShell, which every Windows has. `None` only when neither is found.
#[cfg(any(windows, test))]
fn powershell(env: &Env, fold: bool, exists: &dyn Fn(&str) -> bool) -> Option<String> {
    let inbox = || {
        let root = get_in(env, "SystemRoot", fold)?;
        Some(format!("{}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", root.trim_end_matches('\\'))).filter(|file| exists(file))
    };
    find_program(env, "pwsh.exe", fold, exists).or_else(|| find_program(env, "powershell.exe", fold, exists)).or_else(inbox)
}

/// The default shell on Windows: PowerShell, else the command interpreter.
#[cfg(any(windows, test))]
fn windows_shell(env: &Env, fold: bool, exists: &dyn Fn(&str) -> bool) -> Vec<String> {
    match powershell(env, fold, exists) {
        Some(shell) => vec![shell, "-NoLogo".into()],
        None => vec![get_in(env, "ComSpec", fold).filter(|s| !s.is_empty()).cloned().unwrap_or_else(|| "cmd.exe".into())],
    }
}

#[cfg(any(windows, test))]
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().fold(0u32, |n, b| (n << 8) | u32::from(*b)) << (8 * (3 - chunk.len()));
        for i in 0..4 {
            out.push(if i <= chunk.len() { ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

/// The command that runs the setup text of a launch in PowerShell and exits with its
/// status: what `commandShell` of `server/lib/shells.js` builds. The text travels as
/// `-EncodedCommand` (base64 of UTF-16), so no quoting rule of any shell touches it.
#[cfg(any(windows, test))]
fn powershell_setup(shell: &str, text: &str) -> Vec<String> {
    let script = [
        "try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new() } catch {}",
        "$global:LASTEXITCODE = 0",
        "& {",
        text,
        "",
        "}",
        "if (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }",
        "exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 0 })",
    ]
    .join("\n");
    let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    [shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", &base64(&utf16)].map(String::from).to_vec()
}

/// The command for the setup text of a launch that came without `setup-argv`.
fn setup_command(env: &Env, text: String) -> Vec<String> {
    #[cfg(windows)]
    {
        let exists = |file: &str| Path::new(file).is_file();
        // With no PowerShell found the name alone: the stage then fails where the user sees it.
        let shell = powershell(env, FOLD, &exists).unwrap_or_else(|| "powershell.exe".into());
        powershell_setup(&shell, &text)
    }
    #[cfg(not(windows))]
    {
        let _ = env;
        vec!["bash".into(), "-c".into(), text]
    }
}

/// The shell of a session nobody chose one for. The server normally names one with
/// `setDefaults`; this is what a host on its own falls back to.
pub fn default_shell(env: &Env) -> Vec<String> {
    #[cfg(windows)]
    return windows_shell(env, FOLD, &|file: &str| Path::new(file).is_file());
    #[cfg(not(windows))]
    vec![env.get("SHELL").filter(|s| !s.is_empty()).cloned().unwrap_or_else(|| "/bin/bash".into()), "-l".into()]
}

pub fn home(env: &Env) -> PathBuf {
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    get(env, name).filter(|dir| !dir.is_empty()).map(PathBuf::from).unwrap_or_else(std::env::temp_dir)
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

/// Hooks must reach ghostdev directly even behind a proxy: when the environment names an
/// HTTP proxy, loopback is added to the addresses that do not go through it. Where case
/// does not count there is one such variable, not two.
fn no_proxy_for_loopback(env: &mut Env, fold: bool) {
    if !["http_proxy", "HTTP_PROXY"].iter().any(|n| get_in(env, n, fold).is_some_and(|v| !v.is_empty())) {
        return;
    }
    let names: &[&str] = if fold { &["NO_PROXY"] } else { &["NO_PROXY", "no_proxy"] };
    for name in names {
        let old = get_in(env, name, fold).filter(|v| !v.is_empty()).map(|v| format!("{v},")).unwrap_or_default();
        set_in(env, name, format!("{old}127.0.0.1,localhost"), fold);
    }
}

impl Plan {
    /// `env` is the base environment with the request's variables; `cwd` the request's
    /// directory, used when the launch directory names none; `shell` the default shell and
    /// `shell_env` its variables, used when the launch directory names no shell of its own.
    pub fn load(dir: &Path, mut env: Env, cwd: &Path, shell: Vec<String>, shell_env: Env) -> Plan {
        let missing = !dir.is_dir();
        merge(&mut env, named(&dir.join("env")));
        no_proxy_for_loopback(&mut env, FOLD);
        let wanted = fs::read_to_string(dir.join("cwd")).map(PathBuf::from).unwrap_or_else(|_| cwd.to_path_buf());
        let cwd = if wanted.is_dir() { wanted } else { home(&env) };

        let mut setup = Some(numbered(&dir.join("setup-argv"))).filter(|argv| !argv.is_empty());
        if setup.is_none() {
            let text = fs::read_to_string(dir.join("setup")).unwrap_or_default();
            if !text.is_empty() {
                setup = Some(setup_command(&env, text));
            }
        }
        let stdin = Some(dir.join("stdin")).filter(|f| f.is_file());
        let own_shell = numbered(&dir.join("shell"));
        let mut own_env = if own_shell.is_empty() { shell_env } else { Env::new() };
        merge(&mut own_env, named(&dir.join("shell-env")));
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
            shell_env: own_env,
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
        let _ = crate::auth::replace(&tmp, &dir.join(name));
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
        merge(&mut cmd.env, plan.shell_env.clone());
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

    /// The home directory of the test environment: one that exists on every platform.
    fn test_home() -> PathBuf {
        std::env::temp_dir()
    }

    fn load(dir: &Path) -> Plan {
        let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let env =
            Env::from([(home.to_string(), test_home().to_str().unwrap().to_string()), ("GHOSTDEV_SESSION".to_string(), "s".to_string())]);
        Plan::load(dir, env, Path::new("/"), vec!["sh".into(), "-i".into()], Env::from([("DEFAULT".to_string(), "1".to_string())]))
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
        // Unix has a second variable in lower case; on Windows it is the same one.
        assert_eq!(plan.env.get("no_proxy").map(String::as_str), (!cfg!(windows)).then_some("127.0.0.1,localhost"));
        assert_eq!(plan.argv, ["claude", "--model", "x y\n"]);
        assert_eq!(plan.stdin, Some(dir.join("stdin")));
        assert_eq!(plan.setup.as_deref(), Some(&["sh".to_string()][..]));
        assert_eq!(plan.shell, ["zsh"]);
        assert_eq!(plan.shell_env, Env::from([("B".to_string(), "2".to_string())])); // not those of the default shell
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn defaults_when_entries_are_absent() {
        let dir = launch_dir("defaults", &[("cwd", "/nonexistent/gd"), ("setup", "make deps")]);
        let plan = load(&dir);
        assert_eq!(plan.cwd, test_home());
        assert_eq!(plan.shell, ["sh", "-i"]);
        assert_eq!(plan.shell_env["DEFAULT"], "1");
        assert!(plan.argv.is_empty() && plan.stdin.is_none());
        let setup = plan.setup.unwrap();
        #[cfg(unix)]
        assert_eq!(setup, ["bash", "-c", "make deps"]);
        // Windows: PowerShell with the text encoded, see `the_setup_text_for_powershell`.
        #[cfg(windows)]
        assert_eq!(setup[1..5], ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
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
        assert!(!fake.ran[0].env.contains_key("B") && !fake.ran[0].env.contains_key("DEFAULT"));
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

    #[test]
    fn names_without_regard_to_case() {
        let base = || Env::from([("Path".to_string(), "C:\\a".to_string()), ("HOME".to_string(), "/h".to_string())]);
        // Unix: two spellings are two variables.
        let mut env = base();
        set_in(&mut env, "PATH", "C:\\b".into(), false);
        assert_eq!((env.len(), get_in(&env, "path", false), env["Path"].as_str()), (3, None, "C:\\a"));
        // Windows: one variable, and the newest spelling and value stay.
        let mut env = base();
        set_in(&mut env, "PATH", "C:\\b".into(), true);
        assert_eq!(env, Env::from([("PATH".to_string(), "C:\\b".to_string()), ("HOME".to_string(), "/h".to_string())]));
        assert_eq!(get_in(&env, "path", true).map(String::as_str), Some("C:\\b"));
        unset_in(&mut env, "home", true);
        assert_eq!(env.len(), 1);

        let mut env = Env::from([("http_proxy".to_string(), "http://p:1".to_string()), ("No_Proxy".to_string(), "corp".to_string())]);
        no_proxy_for_loopback(&mut env, true);
        assert_eq!(env.len(), 2);
        assert_eq!(env["NO_PROXY"], "corp,127.0.0.1,localhost");
    }

    #[test]
    fn the_windows_shell_is_powershell_7_then_windows_powershell() {
        let env = Env::from([
            (
                "Path".to_string(),
                "C:\\tools\\;\"C:\\Program Files\\PowerShell\\7\";;C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\".to_string(),
            ),
            ("SystemRoot".to_string(), "C:\\Windows".to_string()),
            ("ComSpec".to_string(), "C:\\Windows\\System32\\cmd.exe".to_string()),
        ]);
        let seven = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
        let five = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
        let shell = |files: &[&str]| windows_shell(&env, true, &|file: &str| files.contains(&file));
        assert_eq!(shell(&[seven, five]), [seven, "-NoLogo"]);
        assert_eq!(shell(&[five]), [five, "-NoLogo"]);
        assert_eq!(shell(&[]), ["C:\\Windows\\System32\\cmd.exe"]);
        // Not in PATH, but where every Windows has it.
        let bare = Env::from([("SYSTEMROOT".to_string(), "C:\\Windows\\".to_string())]);
        assert_eq!(windows_shell(&bare, true, &|file: &str| file == five), [five, "-NoLogo"]);
        assert_eq!(windows_shell(&Env::new(), true, &|_: &str| false), ["cmd.exe"]);
    }

    #[test]
    fn the_setup_text_for_powershell() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64(&[0xfb, 0xff]), "+/8=");
        let argv = powershell_setup("pwsh.exe", "npm ci");
        assert_eq!(argv[..5], ["pwsh.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
        assert_eq!(argv.len(), 6);
        // UTF-16, little end first: the script starts with "try".
        assert!(argv[5].starts_with(&base64(&[b't', 0, b'r', 0, b'y', 0])), "{}", argv[5]);
        assert!(argv[5].bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')));
    }
}
