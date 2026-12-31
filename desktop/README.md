# ghostdev desktop

The desktop application of ghostdev for Windows and Linux (ADR: [`docs/adr/0001-desktop-app.md`](../docs/adr/0001-desktop-app.md), plan: [`docs/desktop-plan.md`](../docs/desktop-plan.md)). One cargo workspace:

```
desktop/
  Cargo.toml  Cargo.lock  rust-toolchain.toml (1.101.0)  rustfmt.toml
  proto/                 ghostdev-proto: control protocol types and framing
  host/                  ghostdev-host: the session host (terminals, screen model, scrollback). Own README
  shell/
    supervisor/          ghostdev-supervisor: all the shell's logic, no GUI dependency
      src/  paths.rs net.rs state.rs control.rs children.rs supervisor.rs
            backoff.rs quit.rs deeplink.rs nav.rs external.rs i18n.rs error.rs
      tests/stack.rs     against the real host binary and the real Node server (Unix and Windows)
      tests/control.rs   the control client against the real host binary (Unix and Windows)
    src-tauri/           ghostdev-desktop: the Tauri 2 application (binary `ghostdev`)
      tauri.conf.json  tauri.linux.conf.json (merged over it on Linux)  capabilities/local.json  build.rs  src/main.rs
      binaries/          sidecars, copied in before a build; not in git
    smoke/               linux.js: starts the packaged Linux application and checks it from outside
    ui/                  bundled pages: start and error (index.html), Quit question (quit.html)
```

`proto`, `host` and `shell/supervisor` are the default members: plain `cargo build`, `cargo test` and `cargo clippy --all-targets -- -D warnings` cover them and work on Linux. `shell/src-tauri` is a member (one `Cargo.lock`) but not a default one, because it needs a webview to build: name it with `-p ghostdev-desktop`.

## What the shell does

`ghostdev-supervisor` does what [`scripts/dev-host-stack.sh`](../scripts/dev-host-stack.sh) does, and stays to watch:

1. `Layout::resolve`: the bundled files (`node.exe` and `ghostdev-host.exe` next to the executable, `server/` and `web/` in the resource directory), or, when those are missing, the checkout above the executable with `node` from PATH.
2. `ensure_state_dir`: the state directory (`GHOSTDEV_STATE_DIR`, else `~/.ghostdev`), 0700 on Unix, with `logs/`.
3. `InstanceLock`: an exclusive lock on `<state>/app.lock`. A second supervisor gets `Error::AlreadyRunning`.
4. Host: if `host.json` names a host that answers `hello`, adopt it; otherwise start `ghostdev-host --state-dir <state> --idle-exit 600` and wait for a `host.json` with its pid.
5. Server: a free loopback port, a fresh enter key (32 random bytes, base64url), `node server/index.js` with the environment below, then wait for `GET /api/healthz` = 200.
6. `Supervisor::url()` is `http://127.0.0.1:<port>/api/local/enter?k=<key>`: what the window loads.
7. `Supervisor::poll()`, every 300 ms from one thread: a dead child is restarted after 0.5 s, doubling up to 30 s; six failures in a row give up (`Event::GaveUp`); 60 s of running resets the count. A restarted server has a new key and a new cookie, so `Event::ServerRestarted { url }` tells the window to load again. The server is not restarted when the host is: its driver reads `host.json` again.
8. `Supervisor::shutdown(mode)`: the server first (its stdin is closed, `GHOSTDEV_STOP_ON_STDIN=1`; killed after 5 s), then the host: `QuitMode::StopAll` sends `shutdown { force: true }`, `QuitMode::KeepAgents` leaves it running for the next start to adopt.

Environment of the server, on top of the inherited one with the script's `unset` list removed (`SCRUBBED_ENV`; a test compares it with the script):

| Variable | Value |
|---|---|
| `GHOSTDEV_STATE_DIR` | the state directory |
| `GHOSTDEV_TERMINAL` | `host` |
| `GHOSTDEV_HOST_BIN` | the session host's program. On Windows the server runs checks and other commands through its [`exec`](host/README.md#exec), so that nothing they start is left behind |
| `GHOSTDEV_WEB_ROOT` | the bundled `web/` |
| `GHOSTDEV_STATS_BIND` | `127.0.0.1` |
| `GHOSTDEV_STATS_PORT` | the free port |
| `GHOSTDEV_ENTER_KEY` | the one-time key |
| `GHOSTDEV_SHOW_PUBLIC_IP` | `false` (`Config::show_public_ip`) |
| `GHOSTDEV_PUSH` | `false` (`Config::push`) |
| `GHOSTDEV_STOP_ON_STDIN` | `1` (not in the script: Windows has no SIGTERM) |
| `GHOSTDEV_DESKTOP_VERSION`, `GHOSTDEV_DESKTOP_PACKAGE` | the application's version and which package it is; only from the application itself. They turn on the [update notice](../docs/desktop-plan.md#update-notice) |
| `GHOSTDEV_FILES_ROOT` | only when `Config::files_root` is set; the server's default is the user's home |

### Commands the server runs on Windows

`contained()` in `server/lib/exec.js` puts a command in a Job Object through `ghostdev-host exec`. Which commands go through it:

| Command | How | Why |
|---|---|---|
| Checks | job, nothing stays | The user's own command, in a shell |
| Asking an agent CLI for its models (ACP) or its usage (`codex app-server`) | job, nothing stays | The CLI starts helpers and is ended in the middle |
| MCP servers of the hub | job, nothing stays | Often behind a launcher (`cmd /c npx …`); ending that alone left the server running |
| git commands that write, `git worktree add`, the AI command for commit messages | job with `--keep` | A time limit has to reach hooks. After a normal end nothing is touched, as on Linux: git starts helpers that are meant to stay, such as its file system monitor |
| git commands that read, `gh`, version and sign-in questions, `ssh`, database clients, downloads | `taskkill /T /F` at the time limit | Single programs without the user's scripts, and many of them; `exec` is one more process each time |
| The agent browser | `taskkill /T /F` | Talks over extra pipes, which `exec` does not promise to pass on, and is ended while it runs |
| Setup commands, agents, automations, `ghostdev run-heavy` | nothing to add | They run in a session, which has a job of its own in the session host |

A server that stops or dies takes these commands with it: Node ends its direct children on Windows, and with `exec` goes its job. Without `GHOSTDEV_HOST_BIN` (a server run by Node alone) all of them use `taskkill`, and what a finished program left behind stays.

Output of both children is appended to `<state>/logs/host.log` and `server.log`; the error page shows the end of it.

`ghostdev-desktop` adds only the window parts: the main window (start page, then the gateway; navigation limited by `nav::allowed` to the bundled pages and `http://127.0.0.1:<port>`), `window.ghostdevShell` with `reveal` ("Show in folder") and `pickFolder` (the system's folder dialog), a tray icon with Open and Quit, the single-instance plugin, the `ghostdev://` scheme, the updater plugin, and the Quit question.

**"Show in folder".** The page never names a path to the shell. It asks the server for a ticket (`POST /api/fs/reveal` or `/api/drops/reveal`), which checks that the file is in an allowed folder, and calls the command `reveal` with it. The shell trades the ticket for the path at `GET /api/local/reveal` (once, within 15 seconds) and runs `explorer.exe /select,"…"`, `open -R` or, on Linux, `xdg-open` on the folder (`supervisor/src/reveal.rs`). Permissions:

- `build.rs` names the application's commands, so each needs a permission. `capabilities/quit.json` gives the three Quit commands to the Quit window alone.
- The gateway's pages get `allow-reveal` and `allow-pick-folder` and nothing else, from a capability added at run time for `http://127.0.0.1:<port>` in the main window. The commands compare the window's address with the server's port again.

**The folder dialog.** "Open folder…" and "Browse…" call the command `pick_folder`, which opens the system's dialog through `tauri-plugin-dialog` and answers with the chosen path, or null. No page may call the plugin's own commands. The dialog starts in the folder of the field when that is a local folder that exists (`supervisor/src/pick.rs`). The path gives no access: the server resolves it and asks before it allows it. When the command fails, the page opens its own folder browser.

### Decisions left to the owner

- **P1, what Quit does with live sessions.** Both behaviours exist (`QuitMode::KeepAgents`, `QuitMode::StopAll`). The default is `QuitPolicy::Ask`, the ADR's proposal: with a live session the Quit window asks; with none, everything stops. To decide otherwise, change `QuitPolicy::default()` in `request_quit` (`shell/src-tauri/src/main.rs`) or read it from settings (`QuitPolicy::parse` takes `ask`, `keep`, `stop`).
- **P2, the update signing key.** The updater plugin is registered and configured, but `plugins.updater.pubkey` in `tauri.conf.json` is the placeholder `REPLACE_WITH_UPDATER_PUBLIC_KEY_OWNER_DECISION_P2`, `bundle.createUpdaterArtifacts` is `false`, and no code asks for an update. When the owner has decided who holds the key: `cargo tauri signer generate`, put the public key in the configuration, the private key in the CI secret `TAURI_SIGNING_PRIVATE_KEY`, set `createUpdaterArtifacts` to `true`, and confirm the endpoint (now `https://github.com/hacktheghost/ghostdev/releases/latest/download/latest.json`). The installer is not code-signed either: Windows SmartScreen will warn.

## Build on Windows, step by step

Nobody has done this yet. Expect to correct these steps.

1. Windows 10 or 11 x64 with WebView2 (part of Windows 11; the installer downloads it otherwise).
2. Visual Studio Build Tools with "Desktop development with C++" (MSVC and the Windows SDK).
3. `rustup` from <https://rustup.rs>; in `desktop\`, `rustup show` installs the pinned toolchain.
4. Node.js 20 in PATH (for the tests and for a run from the checkout).
5. Tests: `cd desktop` then `cargo test` (the protocol, the host, the supervisor). The host's tests start `cmd.exe`, `ping.exe` and PowerShell in real pseudo-consoles; the supervisor's `tests/stack.rs` needs `node` and `git` in PATH. The server's own tests: `cd server`, set `GHOSTDEV_HOST_BIN` to `desktop\target\debug\ghostdev-host.exe`, then `node --test` (Git for Windows must be installed: the tests' terminals are Git Bash).
6. Host: `cargo build --release -p ghostdev-host`.
7. Sidecars, named with the target triple:
   ```powershell
   $bin = "shell\src-tauri\binaries"
   Copy-Item target\release\ghostdev-host.exe "$bin\ghostdev-host-x86_64-pc-windows-msvc.exe"
   Copy-Item (Get-Command node).Source "$bin\node-x86_64-pc-windows-msvc.exe"
   ```
   CI downloads the official `node.exe` 20.19.2 instead and checks its SHA-256.
8. `cargo install tauri-cli --version 2.13.1 --locked`.
9. Run from the checkout: `cd shell\src-tauri` then `cargo tauri dev`.
10. Installer: `cargo tauri build --bundles nsis`. Result: `desktop\target\release\bundle\nsis\ghostdev_0.1.0_x64-setup.exe`, per user, no administrator.

The same in CI: [`.github/workflows/desktop.yml`](../.github/workflows/desktop.yml), by hand (`workflow_dispatch`) or on a `desktop-v*` tag; the installer is an artifact of the run. The jobs for Windows (Linux has [its own section](#linux)):

- `windows`, in this order, each step stopping the build when it fails:
  1. Build the host; start `ghostdev-host.exe` on an empty state directory, wait for `host.json`, run `host/examples/smoke.js` against it (hello over the named pipe, one session, kill, shutdown). When the host exits early the step prints the host's stderr.
  2. The host's tests, the protocol's, the supervisor's unit tests and `tests/control.rs`.
  3. **The stack test**, `tests/stack.rs`: the supervisor starts the host and `node server/index.js` exactly as the installed application does, waits for `/api/healthz`, and the test goes on through the gateway with the access cookie, as the window would: a workspace on a plain folder with the default shell (PowerShell), a line typed into it and its result read back, `ghostdev status` typed into it (the launcher of `bin/win`), a project on a git repository, a worktree workspace with an agent that is given Claude Code's hook settings and whose `ghostdev-hook` and `ghostdev-statusline` commands have to reach the server, a second session with a prompt as an argument, closing a session, an ordered stop. A second test starts an agent that is a batch file. A failed test prints the end of `logs/server.log` and `logs/host.log`.
  4. Only then the sidecars and the installer.
- `server-tests`: `cd server && node --test` with `GHOSTDEV_HOST_BIN`, every server of the tests on the session host. It runs next to the first job and does not hold the installer back, because the suite was written on Linux and its first runs on Windows will find tests that assume a POSIX system. It is not `continue-on-error`: a failure makes the run red, and its last step lists every failed and every skipped test (the TAP file is an artifact).

## Linux

The same shell, packaged as `.deb`, `.rpm` and AppImage for x86-64. Decisions, with their reasons, are in [`docs/desktop-plan.md`](../docs/desktop-plan.md#linux-package). What differs from Windows:

| | Linux |
|---|---|
| Files | `/usr/bin/ghostdev-desktop`, `ghostdev-host`, `ghostdev-node` and `/usr/lib/ghostdev`. The names leave `ghostdev` (the command) and `node` (the distribution's) alone |
| Terminals | the session host, as on Windows; tmux and ttyd are not used, needed or touched |
| State | `$XDG_DATA_HOME/ghostdev-desktop`, else `~/.local/share/ghostdev-desktop`. `~/.ghostdev` belongs to a server installed on the same machine, and two servers must not share one. `GHOSTDEV_STATE_DIR` overrides it |
| Closing the window | asks what Quit asks, because many desktops show no tray icon and a hidden window could not be brought back |
| Needs | glibc 2.35 or newer (Ubuntu 22.04, Debian 12), WebKitGTK 4.1, GTK 3, the Ayatana indicator library, OpenSSL 3, `xdg-utils`; git for projects. The packages declare them; the AppImage brings its libraries except glibc |
| Environment | what an AppImage sets for itself (`LD_LIBRARY_PATH`, `GTK_*`, entries of `PATH`) is taken out again for the host, the server and `xdg-open` (`supervisor/src/appimage.rs`) |

Build it on Ubuntu 22.04 or newer (the result needs the glibc of the machine it was built on):

1. `sudo apt install build-essential pkg-config file patchelf rpm libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev`, rustup, Node.js 20.
2. In `desktop/`: `cargo build --release --locked -p ghostdev-host`.
3. Sidecars, with mode 755 (the packages keep the mode they find):
   ```sh
   bin=shell/src-tauri/binaries
   install -m 755 target/release/ghostdev-host $bin/ghostdev-host-x86_64-unknown-linux-gnu
   install -m 755 "$(command -v node)" $bin/ghostdev-node-x86_64-unknown-linux-gnu
   ```
   CI takes the official Node 20.19.2 and checks its SHA-256. A distribution's `node` may need libraries of that distribution.
4. `cargo install tauri-cli --version 2.13.1 --locked`, then in `shell/src-tauri`: `NO_STRIP=true cargo tauri build --bundles deb,rpm,appimage`. Result: `desktop/target/release/bundle/`.

The job `linux` of the workflow does this and then, before it keeps the packages: runs `tests/stack.rs` on the installed `.deb` and on the unpacked AppImage (`GHOSTDEV_TEST_BUNDLE=<folder of the programs>:<resource folder>`), starts the application itself from both with `shell/smoke/linux.js`, and installs the packages in clean Debian 12, Ubuntu 24.04 and Fedora containers. Logs, the requests the server answered and pictures of the window are the artifact `linux-logs`, also when it fails.

What `shell/smoke/linux.js` shows when it passes: the packaged application starts its host and server; `/api/healthz` answers and nothing else does without the cookie; the window's page loads in WebKitGTK as far as its event stream; a terminal over the host's websocket runs a line; the host and its sessions outlive a killed application, from an AppImage too, and a second start takes them over. What it does not show: any real desktop. Nothing is clicked or typed in the window; the tray, the close button, `ghostdev://` links, opening a browser, "Show in folder", input methods, Wayland, a GPU and whether the interface looks right in WebKitGTK are not checked.

**State.** On a development machine without WebKitGTK: the `.deb` and `.rpm` were built with the real host and Node and a stand-in for the window's program; the stack test passes on the unpacked `.deb`, and so does the smoke script with a stand-in that starts the supervisor and loads the page with curl. The window itself was only type-checked there. **The workflow's job has not run yet, no AppImage has been built, and nobody has used the application on a Linux desktop.**

Known gaps: an AppImage registers `ghostdev://` and a menu entry only through a tool such as AppImageLauncher; a login shell that sets `PATH` from scratch does not find the `ghostdev` command (`$GHOSTDEV_CLI` has its path); the packages do not bring Node's licence file; no arm64.

macOS is not built. What it would take: [`docs/desktop-plan.md`](../docs/desktop-plan.md#macos).

## State on Windows

The first installer CI built (before the Windows side of the host existed) was installed on a real Windows 11 machine. What that run showed:

- The installer installs, the application starts, the supervisor finds its files and starts the host. That much works on a real machine.
- The host then stopped at once: `not yet implemented: phase 5: named pipe with an owner-only ACL` (`host\src\ipc.rs`), and the application showed the error page with that text.

Since then:

1. **The Windows side of the host was written** (`host/README.md`, section Windows) **and has run in CI**: on `windows-latest` the release host starts and writes `host.json`, `smoke.js` uses it over the named pipe, the host's tests pass, and the unsigned NSIS installer builds. That is what the run of the workflow before this change showed. It ran nothing of the Node server.
2. **The server's side was written, on Linux, and none of it has run on Windows yet.** The next run of the workflow is its first execution:
   - `bin/win/`: `ghostdev.cmd`, `ghostdev-hook.cmd`, `ghostdev-statusline.cmd` and a shell script of each name, which start `bin/<name>` with the runtime named by `GHOSTDEV_NODE` (the bundled `node.exe`; plain `node` without it). On Windows that folder is what sessions get first in `PATH`, `GHOSTDEV_CLI` names `ghostdev.cmd`, and the hook commands written into an agent's settings are the bare names `ghostdev-hook <session>` and `ghostdev-statusline`, found through `PATH`. (The plan put the launchers in `desktop/win/launchers`; they are in `bin/win` so that the existing resource map bundles them and a server run from a checkout has them too.)
   - Paths: the files root, the state directory and the web root are resolved with the system's own `realpath` (an 8.3 short name such as `RUNNER~1` made every path look outside its root); the paths `git worktree list` prints with `/` are compared in the form the rest of the server uses.
   - Programs that are batch files (`gh.cmd`, `claude.cmd`) are started through `cmd.exe` by the git module and the version lookup too, and git commands no longer open a console window.
   - What the host cannot start is refused by the server before a session exists, with a code the interface translates: `agent.stdinUnsupported` (501) and `agent.batchArgument` (400), see below.

Until a run of the workflow with the stack test is green **and** a new installer has been tried on a real machine, treat the application on Windows as not working. A green stack test says the host, the server and an agent work together on a CI machine; it says nothing about the window, the tray, the installed layout or WebView2 (the list at the end).

Known gaps that are not bugs to find but work not done:

- **An agent whose prompt goes in on standard input** (`promptArg: stdin`) cannot be launched with a prompt on Windows: the host cannot feed a file to a process it starts in a pseudo-console (`host/README.md`). The server answers 501 `agent.stdinUnsupported`. The plan's way around it (start without the prompt, type it in when the agent is ready) is not written.
- **An agent that is a batch file** (`.cmd`, `.bat`: what npm installs) is started by the host through `cmd.exe`, which reads the command line again. The server refuses, with 400 `agent.batchArgument`, any argument that has `%`, `!`, `"` or a control character (a line break), and any argument without a space that has one of `& | < > ^`: those would be expanded, cut or run as a second command. A prompt of plain sentences passes. Agents that are `.exe` files take anything. The same list in the other direction: the `ghostdev.cmd` launcher passes its arguments on with `%*`, so `ghostdev` called from PowerShell or cmd.exe with such characters in an argument has the limits every npm command has there.
- The host has no "started at" time, so after a restart of both the server cannot tell a session the user closed while the server was down from one lost in a reboot, and offers to restore it.
- The preview on Windows: the server asks the session host for the ports of a workspace (`ports`), which has only run on Linux from end to end. The port list shows the name of the program, not its command line.
- Tests of the server skipped on the session host, with the reason in the test: the two `orch-shell` cases (they assert what `lib/run-agent.sh` does for `/bin/sh` and `/bin/bash` login shells), "a session closed in tmux while the server was down" (needs the terminal server's start time), "two servers ... use isolated tmux servers", and on Windows the whole tmux contract file (15 cases and its two own tests). Everything else is expected to run, and much of it is expected to need corrections: file modes asserted in 13 test files, `chmod` in 7, symbolic links in about 22 (Windows needs a privilege for them), `/bin/sh` in fixtures.

## Verified, and how

On Linux (this machine has no WebKitGTK, no pkg-config and no display):

| What | How |
|---|---|
| The supervisor's pure logic: paths, free port, health check, enter key, state directory, lock, backoff, Quit policy, deep links, navigation rule, texts | 27 unit tests, `cargo test -p ghostdev-supervisor` |
| What the window does, through the gateway: a folder workspace with the default shell, typing and reading the screen, a project and a worktree workspace, an agent with `detect: claude-hooks` whose command hooks and status line reach the server, a prompt with `" & % < > \| !` as an argument, closing a session | `tests/stack.rs`, the last test; 8 tests in all, on Linux |
| The server's test suite on the session host instead of tmux | `GHOSTDEV_TEST_TERMINAL=host node --test`: 755 tests, 751 pass, 4 skipped (the list above), on Linux. Without the variable: 755 pass |
| Start as the dev script, the enter key trades once for the cookie (302, then 403; 401 without it), second instance refused, ordered stop with a clean server exit and `host.json` removed | `tests/stack.rs`, real `ghostdev-host` and real `node server/index.js` |
| Server killed: restarted with a new key and port; host untouched | same |
| Host killed: restarted; the same server answers `/api/sessions` through the new host | same |
| Keep agents: the host and a live session survive the supervisor; the next start adopts them; stop everything then ends an adopted host | same |
| A server that cannot start leaves no host behind; a stale `host.json` does not block the next start; a missing file is named before anything is created | same |
| `SCRUBBED_ENV` equals the script's `unset` list; every server variable is one the script sets | same |
| Default members are clean | `cargo clippy --all-targets -- -D warnings`, `cargo fmt --check` |
| `ghostdev-desktop` and its 400 dependencies resolve; `main.rs`, `tauri.conf.json` and the capability file are accepted by Tauri 2.13.1's build script and macros; everything type-checks for Windows | `cargo check` and `cargo clippy -D warnings` with `--target x86_64-pc-windows-gnu`, with a stand-in for `x86_64-w64-mingw32-windres` that writes an empty file (the real one is not installed) |
| `ui/ui.js` parses; the JSON files parse | `node --check`, `json.load` |

## Not verified

- **"Show in folder".** The ticket, the check and the command lines are tested on Linux (`reveal.rs`, `tests/stack.rs`, `server/test/gateway.test.js`), and the shell type-checks for Windows. No file manager has been opened by it: that Explorer selects the file, `open -R` and the call from the page need a machine of each system.
- **The folder dialog.** `pick_folder` type-checks for Windows and its choice of a first folder is tested on Linux; the page's side was tried with a stand-in for `ghostdevShell`. No dialog has been opened on any system, and the Linux code (GTK 3) has only been resolved here, not compiled: CI does that.
- **Files dropped on the window.** `disable_drag_drop_handler` should leave them to the page on Windows ([files-drop.md](../docs/files-drop.md)); no window has been tried.
- **The application has never been linked or run**, on any system. `cargo check -p ghostdev-desktop` on Linux stops at `libdbus-sys` (no pkg-config), as expected. Type-checking for `windows-gnu` says the calls exist with those types; it says nothing about behaviour, and CI builds for `windows-msvc`.
- `.github/workflows/desktop.yml`: the steps up to the host's tests and the installer build have run (see "State on Windows"). The stack test step, the `server-tests` job and the `core.autocrlf` step are new and have not run; their PowerShell was not executed or parsed by PowerShell.
- **The Node server on Windows, all of it**: the launchers of `bin/win` (that the host's `CreateProcessW` starts a `.cmd` given as the program at all; that cmd.exe, PowerShell and Git Bash each find the right one in `PATH`), the hook commands as Claude Code runs them, `realpath` and worktree paths, the default shell and its PowerShell start-up text, the refusals for batch files, restoring sessions. The Windows branches have unit tests that run on Linux with the platform given, which check the logic and not the system.
- `tests/stack.rs` on Windows: `taskkill` and `tasklist` in place of kill(1), the `\\?\` prefix taken off the repository's path, a server killed by `taskkill` reporting an exit code, PowerShell echoing `gd-42` within the time the test waits. `tests/control.rs` is written for both systems; whether it passed in the run described above is not known here.
- The server's tests on Windows: see the last gap above. The harness there (a host per state directory, Git Bash as the shell of the tests' terminals, `USERPROFILE` for the home directory) has run on Linux only, with bash.
- `CREATE_NO_WINDOW` and `USERPROFILE` in the supervisor compile and nothing more.
- **What the host does on Windows beyond its tests**: see `host/README.md`, section Windows.

## Only a Windows machine can settle

1. Whether the installer `cargo tauri build` produces has everything in place: the resource map (`server/`, `web/`, `bin/` with `bin/win/` in it, `agent-skill/` end up in the resource directory under those names; the `.cmd` files keep CRLF), the icons taken from `web/brand/`, `externalBin` with the two sidecars, `installMode: currentUser`.
2. Where things land after install, and that `Layout::bundled` matches: sidecars next to `ghostdev.exe` without the triple, resources in `resource_dir()`.
3. The window: the start page shows, `navigate` to the gateway works and the cookie from the 302 is kept by WebView2; `on_navigation` really blocks other origins; closing hides; the tray menu works; Quit asks.
4. That the gateway's pages can call `reveal` and `pick_folder`, and cannot call the Quit commands. The design says so (the one capability for a remote URL has `allow-reveal` and `allow-pick-folder` only, and the commands check the window label and URL); it needs one attempt of each from the developer console. The gateway's Content-Security-Policy does not list Tauri's `ipc:` address, so Tauri has to fall back to `postMessage`, as it does by itself.
5. `ghostdev://open?...` after install: the registry entry, the link arriving as an argument to the first instance through the single-instance plugin.
6. Children: no console window flashes; `node.exe` exits when its stdin closes; the host survives the application's exit with "keep running" (no Job Object of the shell or the installer kills it) and is adopted at the next start through the named pipe; `File::try_lock` refuses a second instance.
7. A named pipe has no read timeout in `control.rs`: a host that accepts and never answers would block the caller. Still open: overlapped I/O or a watchdog thread. Opening the pipe does have a limit now: `ERROR_PIPE_BUSY` is tried again until the timeout.
8. Whether the tray language follows Windows' display language (`sys-locale`), and the bundled pages `navigator.language`.
9. Size of the installer (`server/` is bundled with its tests; `node.exe` is about 70 MB) and start-up time, against the ADR's budgets.
10. SmartScreen and antivirus behaviour with the unsigned installer and the unsigned sidecars.

## Differences from the plan

- `desktop/shell/{supervisor,src-tauri,ui}` instead of `desktop/app`, so that the logic is a crate without GUI dependencies.
- The server is given a port chosen by the supervisor, as the dev script does, not `GHOSTDEV_STATS_PORT=0` with a ready line: the server prints the configured port, not the bound one. The supervisor retries on another port if the server exits early.
- Not here, and still to do from T4.1–T4.5: the rest of the bridge (`window.ghostdevShell` has `reveal` and `pickFolder` only; downloads, notifications, attention), delivering a deep link's workspace and session to the interface (it is parsed and the window comes forward), the tray's agent count, Reload and Settings, the prerequisites page, autostart, window state. "Running agents" at Quit is the host's session count, not the working agents of `GET /api/sessions`.
- Links that leave the application (`window.open`) are caught by the window's new-window handler and opened in the system browser by `external::open` of the supervisor crate: http and https only, through `rundll32 url.dll,FileProtocolHandler` on Windows, without a shell. The check and the command line are tested; that WebView2 calls the handler for these links, and that the browser opens, needs a Windows machine. `mailto:` links are refused.
- The host is started with `--idle-exit 600`, not `0`: a host left by "keep running" ends by itself ten minutes after its last session.
- The state directory is the server's default, `~/.ghostdev` (`%USERPROFILE%\.ghostdev`). On a machine that also runs the tmux install both would share it; whether the desktop application should use its own (`%LOCALAPPDATA%\ghostdev`) is open.

## The Windows installer

`shell/src-tauri/installer/` holds what makes the installer ours:

- `hooks.nsh`: before files are copied or removed, everything that runs from the install folder is stopped (the session host and the bundled Node outlive the window), after asking when sessions would end with it. Without it an update stopped at "Error opening file for writing: ghostdev-host.exe". CI installs over a running session host on every build.
- `sidebar.bmp`, `header.bmp`: the pictures of the wizard, drawn from `web/brand` by `make-art.sh` (ImageMagick 7). Run it again when the brand changes.
- The wizard speaks English, Spanish, Portuguese or French, after the language of Windows.

The pages themselves are NSIS's own, in Windows' colours: a wizard drawn entirely by us needs a template of our own, and a signed build, before it is worth doing.
