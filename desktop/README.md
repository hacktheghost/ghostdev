# ghostdev desktop

The Windows desktop application of ghostdev (ADR: [`docs/adr/0001-desktop-app.md`](../docs/adr/0001-desktop-app.md), plan: [`docs/desktop-plan.md`](../docs/desktop-plan.md)). One cargo workspace:

```
desktop/
  Cargo.toml  Cargo.lock  rust-toolchain.toml (1.101.0)  rustfmt.toml
  proto/                 ghostdev-proto: control protocol types and framing
  host/                  ghostdev-host: the session host (terminals, screen model, scrollback). Own README
  shell/
    supervisor/          ghostdev-supervisor: all the shell's logic, no GUI dependency
      src/  paths.rs net.rs state.rs control.rs children.rs supervisor.rs
            backoff.rs quit.rs deeplink.rs nav.rs i18n.rs error.rs
      tests/stack.rs     against the real host binary and the real Node server (Unix)
    src-tauri/           ghostdev-desktop: the Tauri 2 application (binary `ghostdev`)
      tauri.conf.json  capabilities/local.json  build.rs  src/main.rs
      binaries/          sidecars, copied in before a build; not in git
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
| `GHOSTDEV_WEB_ROOT` | the bundled `web/` |
| `GHOSTDEV_STATS_BIND` | `127.0.0.1` |
| `GHOSTDEV_STATS_PORT` | the free port |
| `GHOSTDEV_ENTER_KEY` | the one-time key |
| `GHOSTDEV_SHOW_PUBLIC_IP` | `false` (`Config::show_public_ip`) |
| `GHOSTDEV_PUSH` | `false` (`Config::push`) |
| `GHOSTDEV_STOP_ON_STDIN` | `1` (not in the script: Windows has no SIGTERM) |
| `GHOSTDEV_FILES_ROOT` | only when `Config::files_root` is set; the server's default is the user's home |

Output of both children is appended to `<state>/logs/host.log` and `server.log`; the error page shows the end of it.

`ghostdev-desktop` adds only the window parts: the main window (start page, then the gateway; navigation limited by `nav::allowed` to the bundled pages and `http://127.0.0.1:<port>`), a tray icon with Open and Quit, the single-instance plugin, the `ghostdev://` scheme, the updater plugin, and the Quit question.

### Decisions left to the owner

- **P1, what Quit does with live sessions.** Both behaviours exist (`QuitMode::KeepAgents`, `QuitMode::StopAll`). The default is `QuitPolicy::Ask`, the ADR's proposal: with a live session the Quit window asks; with none, everything stops. To decide otherwise, change `QuitPolicy::default()` in `request_quit` (`shell/src-tauri/src/main.rs`) or read it from settings (`QuitPolicy::parse` takes `ask`, `keep`, `stop`).
- **P2, the update signing key.** The updater plugin is registered and configured, but `plugins.updater.pubkey` in `tauri.conf.json` is the placeholder `REPLACE_WITH_UPDATER_PUBLIC_KEY_OWNER_DECISION_P2`, `bundle.createUpdaterArtifacts` is `false`, and no code asks for an update. When the owner has decided who holds the key: `cargo tauri signer generate`, put the public key in the configuration, the private key in the CI secret `TAURI_SIGNING_PRIVATE_KEY`, set `createUpdaterArtifacts` to `true`, and confirm the endpoint (now `https://github.com/hacktheghost/ghostdev/releases/latest/download/latest.json`). The installer is not code-signed either: Windows SmartScreen will warn.

## Build on Windows, step by step

Nobody has done this yet. Expect to correct these steps.

1. Windows 10 or 11 x64 with WebView2 (part of Windows 11; the installer downloads it otherwise).
2. Visual Studio Build Tools with "Desktop development with C++" (MSVC and the Windows SDK).
3. `rustup` from <https://rustup.rs>; in `desktop\`, `rustup show` installs the pinned toolchain.
4. Node.js 20 in PATH (for the tests and for a run from the checkout).
5. Tests: `cd desktop` then `cargo test -p ghostdev-proto -p ghostdev-supervisor`. `cargo test -p ghostdev-host` fails until phase 5 (see `host/README.md`, Windows).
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

The same in CI: [`.github/workflows/desktop.yml`](../.github/workflows/desktop.yml), by hand (`workflow_dispatch`) or on a `desktop-v*` tag; the installer is an artifact of the run.

**Until phase 5 the installed application cannot work on Windows**: the host's named-pipe listener and Job Objects are `todo!()`, so the host exits at start and the application shows the error page with the host's log. The skeleton is there to be built, installed and looked at, not used.

## Verified, and how

On Linux (this machine has no WebKitGTK, no pkg-config and no display):

| What | How |
|---|---|
| The supervisor's pure logic: paths, free port, health check, enter key, state directory, lock, backoff, Quit policy, deep links, navigation rule, texts | 27 unit tests, `cargo test -p ghostdev-supervisor` |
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

- **The application has never been linked or run**, on any system. `cargo check -p ghostdev-desktop` on Linux stops at `libdbus-sys` (no pkg-config), as expected. Type-checking for `windows-gnu` says the calls exist with those types; it says nothing about behaviour, and CI builds for `windows-msvc`.
- `.github/workflows/desktop.yml` has never run and was not even parsed here (no YAML parser on this machine).
- No supervisor test has run on Windows. `tests/stack.rs` is Unix only (it uses kill(1)); the Windows branches (`CREATE_NO_WINDOW`, the named pipe opened as a file in `control.rs`, `USERPROFILE`) compile and nothing more.

## Only a Windows machine can settle

1. Whether `cargo tauri build` produces the installer from this configuration: the resource map (`server/`, `web/`, `bin/`, `agent-skill/` end up in the resource directory under those names), the icons taken from `web/brand/`, `externalBin` with the two sidecars, `installMode: currentUser`.
2. Where things land after install, and that `Layout::bundled` matches: sidecars next to `ghostdev.exe` without the triple, resources in `resource_dir()`.
3. The window: the start page shows, `navigate` to the gateway works and the cookie from the 302 is kept by WebView2; `on_navigation` really blocks other origins; closing hides; the tray menu works; Quit asks.
4. That the gateway's pages cannot call the Quit commands. The design says no (no capability names a remote URL, and the commands check the window label and URL); it needs one attempt from the developer console.
5. `ghostdev://open?...` after install: the registry entry, the link arriving as an argument to the first instance through the single-instance plugin.
6. Children: no console window flashes; `node.exe` exits when its stdin closes; the host survives the application's exit with "keep running" (no Job Object of the shell or the installer kills it) and is adopted at the next start through the named pipe; `File::try_lock` refuses a second instance.
7. A named pipe has no read timeout in `control.rs`: a host that accepts and never answers would block the caller. Phase 5 should decide between overlapped I/O and a watchdog thread.
8. Whether the tray language follows Windows' display language (`sys-locale`), and the bundled pages `navigator.language`.
9. Size of the installer (`server/` is bundled with its tests; `node.exe` is about 70 MB) and start-up time, against the ADR's budgets.
10. SmartScreen and antivirus behaviour with the unsigned installer and the unsigned sidecars.

## Differences from the plan

- `desktop/shell/{supervisor,src-tauri,ui}` instead of `desktop/app`, so that the logic is a crate without GUI dependencies.
- The server is given a port chosen by the supervisor, as the dev script does, not `GHOSTDEV_STATS_PORT=0` with a ready line: the server prints the configured port, not the bound one. The supervisor retries on another port if the server exits early.
- Not here, and still to do from T4.1–T4.5: the bridge (`window.ghostdevShell`, opening external links, notifications, attention), delivering a deep link's workspace and session to the interface (it is parsed and the window comes forward), the tray's agent count, Reload and Settings, the prerequisites page, autostart, window state. "Running agents" at Quit is the host's session count, not the working agents of `GET /api/sessions`.
- The host is started with `--idle-exit 600`, not `0`: a host left by "keep running" ends by itself ten minutes after its last session.
- The state directory is the server's default, `~/.ghostdev` (`%USERPROFILE%\.ghostdev`). On a machine that also runs the tmux install both would share it; whether the desktop application should use its own (`%LOCALAPPDATA%\ghostdev`) is open.
