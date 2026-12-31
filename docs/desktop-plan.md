# Desktop app: implementation plan

Tasks for [ADR 0001](adr/0001-desktop-app.md): a Tauri 2 shell, a session host in Rust that owns the terminals, and the existing Node server as a sidecar. Linux keeps tmux, ttyd and nginx. Read the ADR first; this file says what to build and in which order.

Phases 1 to 4 are specified task by task because they can start now on Linux. Phases 5 and 6 are outlines: phase 0 (a spike on a Windows machine) may change details in them.

Nothing here was built or run. Names from third-party APIs (Tauri, `portable-pty`, `vt100`, tokio, PowerShell flags) come from the documentation cited in the ADR or from memory; check each against the version you pin.

## 0. Ground rules

- `server/` keeps **zero dependencies**; `web/` keeps **no build step**.
- Linux behaviour does not change in phases 1 and 2. After every task `cd server && npm test` passes.
- A Windows branch in `server/` is a pure function that takes the platform or the `path` module as an argument, so it is unit-tested on Linux with `path.win32` and fake inputs.
- In the host, everything that is not a system call is platform-neutral code; the system calls sit behind the `Pty` and `ProcessTree` traits, each with a Unix and a Windows implementation. `cargo test` on Linux covers the neutral code and the Unix implementations.
- New environment variables are documented in `docs/configuration.md` and `.env.example` in the task that adds them.

### What this machine can and cannot do

| | Here (Linux, no display) |
|---|---|
| Node phases 1 and 2 | Yes: Node 20, tmux, ttyd, git are present |
| Host (phase 3) | Yes, if crates.io is reachable: `cargo 1.101.0` and a C compiler are installed; only the Linux target is |
| Tauri (phase 4) | **No**: `pkg-config`, WebKitGTK, the Tauri CLI and a display are missing. Needs a Linux desktop with Tauri's prerequisites, or Windows |
| Anything ConPTY, WebView2, installer | No |

## 1. Layout of new files

```
server/lib/
  terminal.js          names, limits, the TerminalBackend contract (JSDoc)
  host-driver.js       TerminalBackend over the host's pipe or socket
  shells.js            shell registry, commandShell()
  inspector.js         Claude detection and ports: /proc, or the host
  gateway.js           static files, /api, /tty, access checks
server/test/
  terminal-contract.js terminal-tmux.test.js terminal-host.test.js
  gateway.test.js shells.test.js exec-win.test.js paths-win.test.js host-driver.test.js
bin/
  ghostdev-hook
web/term/
  index.html term.js term.css
  vendor/              xterm.js, xterm.css, addon-fit.js, LICENSE, VERSION (versions and SHA-256)
desktop/
  Cargo.toml           workspace: proto, host, app
  rust-toolchain.toml
  proto/               ghostdev-proto: message types, framing, protocol version
  host/                ghostdev-host (binary)
    src/ main.rs ipc.rs auth.rs session.rs stages.rs screen.rs ring.rs keys.rs ws.rs ticket.rs
         pty/{mod.rs,portable.rs}  tree/{mod.rs,unix.rs,windows.rs}
    tests/
  app/                 Tauri application
    tauri.conf.json  capabilities/local.json  build.rs
    src/ main.rs supervisor.rs bridge.rs tray.rs deeplink.rs prereq.rs updater.rs
    ui/                bundled pages: start, prerequisites, error, settings
  win/launchers/       ghostdev.cmd, ghostdev (sh), and the same for -hook and -statusline (as built: bin/win/, section 7)
.gitattributes
.github/workflows/ci.yml
```

## 2. Phase 0: spike on Windows

Throwaway code on a Windows 11 machine; no ghostdev code. Answers go, in writing, into the pull request that starts phase 5.

Terminal (a 150-line Rust program with `portable-pty`, `vt100` and a websocket, plus a page with xterm.js):

1. Claude Code starts under ConPTY with `pwsh` and with `powershell.exe` as parent. Save its screens (input box, permission dialog, question dialog, spinner) from `vt100`'s `contents()`: they become fixtures.
2. Spawn a second and a third process, one after another, in the same pseudo-terminal after the first exits.
3. Assign the child to a Job Object with kill-on-close right after spawn; closing the job kills a grandchild.
4. Copy from Claude Code (OSC 52) reaches the page; bracketed paste; `Shift+Enter` as `ESC CR`; `Ctrl+C`; whether win32-input-mode changes what xterm.js must send.
5. Resize the page: does the screen stay coherent, in xterm.js and in `vt100`?
6. With a `--settings` file whose `SessionStart` hook is `{ "type": "command", "command": "ghostdev-hook test" }` and a `ghostdev-hook.cmd` on `PATH`: does it run, and through which shell? The same for `statusLine`.
7. `std::process::Command` with a `.cmd` target and an argument containing `%`, `"` and a newline: what happens?

Shell (a default Tauri 2 app pointed at any local HTTP server):

8. A command granted to `http://127.0.0.1:<port>` by a capability added at run time is callable from that page and refused from another origin.
9. An initialization script runs on the external page; in an iframe of it too?
10. A notification from the plugin appears; does clicking it produce any event in the app?
11. `navigator.clipboard.readText()` and `writeText()` in an iframe of that page.
12. `Ctrl+R`, `F5`, `Ctrl+F`, `Ctrl+P`, `F12` typed in the page: which does WebView2 take, and can they be turned off?
13. A link with `download` saves a file; is there a hook to choose the place?
14. A cookie set by the server with `HttpOnly; SameSite=Strict` survives app restarts or not (it must not matter, but record it).

Stop and return to the ADR if 1, 2, 6 or 8 fails.

## 3. Phase 1: the contract in `server/` (Linux, no behaviour change)

### T1.1 `terminal.js` and backend injection

- New `server/lib/terminal.js` exporting `SESS_RE`, `checkName(s)`, `SEND_KEYS`, `PASTE_UNSAFE`, `stripAnsi`, `validateSend(message)` (the text, key and name checks now at the top of `tmux.js`'s `send`). `tmux.js` imports them and keeps exporting `checkName` and `SESS_RE`.
- JSDoc typedefs `TerminalBackend`, `Session`, `Pane` as in ADR section 7.
- `server/lib/tmux.js`: add `kind: 'tmux'` and `panePids(): Promise<Map<string, number[]>>` (`list-panes -a -F '#{session_name}|#{pane_pid}'`).
- `server/lib/app.js`: `const tmux = options.terminal ? options.terminal(cfg) : createTmux(cfg);`, and when `cfg.env.GHOSTDEV_TERMINAL === 'host'` the default factory is `createHostDriver` (T3.6). Add the backend to the object given to `loadModules`. Rename the variable to `terminal` across `app.js`, `sessions.js`, `launch.js`, `workspaces.js`, `provision.js` in a separate commit that changes nothing else.
- `server/modules/preview.js:32`: use `terminal.panePids()`.
- `server/lib/launch.js:60`: `record.paneId = tmux.launch ? await tmux.launch(session, { dir, cwd, env: shared }) : await tmux.newSession(session, ['bash', '-l', WRAPPER, dir], { cwd, env: shared });`

Check: `npm test`; `grep -rn "'tmux'" server/lib server/modules` finds only `server/lib/tmux.js`.

### T1.2 Contract suite

`server/test/terminal-contract.js` exports `runContract(label, { make, shell, supports })`:

- `make()` → `{ backend, cleanup }` on an isolated instance (tmux: a private socket through `GHOSTDEV_TMUX_SOCKET`; host: a host started on a temporary socket).
- `shell`: `{ argv, echo(text), arith, sleep(n), setVar, printVar }`, a small table per shell so the same cases run under bash, PowerShell and cmd.
- `supports`: `{ copyMode, launch }`.

| # | Case |
|---|---|
| 1 | Empty `list()`; `has('x')` false; `peek`, `kill`, `send` on a missing name reject with status 404, code `session.notFound` |
| 2 | `newSession` returns a pane id; `list()` shows one session, one pane with that id, a numeric pid string, `size` `"200x50"`, `created` within 5 s of now, in seconds |
| 3 | A second `newSession` with the same name rejects |
| 4 | `send({ text: <arith>, enter: true })`; `capture(pane)` contains the result within 3 s; `outputAt` and `activity` advanced |
| 5 | `captureMany([pane, '%missing'])` has the pane and omits the other |
| 6 | After printing dim, inverse and plain text, `captureStyled` has SGR 2 before the dim word and SGR 7 before the inverse one, and `typing-guard`'s `solidText` of that line keeps only the plain word |
| 7 | Multi-line `text` sent to a program that enabled bracketed paste (a Node script in `server/test/`) arrives as one paste, control characters removed |
| 8 | `send({ keys: ['C-c'] })` interrupts a sleep; an unknown key rejects `session.badKey`; text over 4096 characters rejects `session.badText` |
| 9 | `typeInto(pane, <echo>)` returns true and the line runs |
| 10 | `peek(name, 5)` returns at most 5 lines, the last one non-empty |
| 11 | `rename` to a free name works; to a taken name rejects 409 `session.exists`; a dot in the new name becomes `_` |
| 12 | `kill` removes it from `list()`; its process and a child of it are gone |
| 13 | `panePids()` maps the name to an array containing the pane's pid |
| 14 | `cwd` and `env` reach the session |
| 15 | When the session's process exits by itself, the session leaves `list()` |
| 16 | (`supports.launch`) `launch` with a launch directory runs the fake agent, writes `exit`, and leaves a shell; with a failing setup writes `setup-exit` and leaves a shell |

`server/test/terminal-tmux.test.js` runs it for tmux with bash. Check: passes on Linux.

### T1.3 `exec.js`

```js
which(command, pathVar, { platform = process.platform, pathExt = process.env.PATHEXT, isFile } = {}) -> Promise<string|null>
// win32: tries each PATHEXT extension, compares without case.

killTree(child, { grace = 0, platform } = {}) -> void
// posix: SIGTERM to the group, SIGKILL after grace. win32: taskkill /pid N /T /F.

spawnPlan(file, args, { platform, comspec = process.env.ComSpec } = {}) -> { file, args, options }
// posix, or .exe/.com: unchanged. .cmd/.bat on win32: [ComSpec, '/d', '/s', '/c', line], windowsVerbatimArguments.
// Throws code 'EARGUNSAFE' for an argument containing % " \r \n or a control character.
```

- `run()` uses both; on win32 `windowsHide: true` instead of `detached: true`.
- `P.delimiter` instead of `':'` in `which`, `pathResolver` and `agent-access.js` `agentEnv`.
- `pathResolver` on win32: no login-shell probe; `cfg.env.PATH` plus `%USERPROFILE%\.local\bin`, `%APPDATA%\npm` when present.
- `modules/git/run.js` and `modules/checks/runner.js` use `killTree`; `git/run.js` drops its own `which`.
- `bin/ghostdev-statusline` is self-contained on purpose: copy the two rules into it (`cmd /d /s /c` and `taskkill` on win32).

Check: `server/test/exec-win.test.js` (`which` with a fake `isFile`; `spawnPlan` for `.exe`, `.cmd`, each refused character; `killTree` with an injected spawn).

### T1.4 `paths.js`

```js
cleanRel(rel, { platform } = {})   // win32 also throws 400 fs.badPath for "\", ":", device names
                                   // (CON, PRN, AUX, NUL, COM1-9, LPT1-9, with any extension), trailing "." or " "
inside(root, abs, { platform, sep } = {})   // win32: case-insensitive, drive letter normalised
safeName(n, { platform } = {})
```

`renameRetry(from, to)` in `server/lib/util.js` (retry on `EPERM`, `EBUSY`, `EACCES`, about one second in total on win32), used by `store.js` and `fsapi.js`.

Check: `server/test/paths-win.test.js` with `path.win32`: `..\..\x`, `a/..\b`, `C:x`, `file.txt:stream`, `nul`, `NUL.txt`, `dir./x`, `c:\Users\X` inside `C:\Users\x`.

### T1.5 `shells.js`

```js
detectShells({ platform, env, which, exists }) -> Promise<Shell[]>
type Shell = { id: 'bash'|'zsh'|'pwsh'|'powershell'|'cmd'|'gitbash'|'custom', name: string, file: string }
defaultShell(shells, setting /* GHOSTDEV_DEFAULT_SHELL: 'auto' | id | absolute path */) -> Shell
//   auto: win32 pwsh, else powershell; posix $SHELL when bash or zsh, else bash
interactiveArgv(shell, { init = true }) -> string[]
//   pwsh, powershell: [file, '-NoLogo', '-NoExit', '-EncodedCommand', base64utf16le(PS_INIT)]
//   cmd: [file, '/d', '/k', CMD_INIT]     gitbash: [file, '--login', '-i']     bash, zsh: [file, '-l']
shellEnv(shell) -> Record<string, string>         // gitbash: PROMPT_COMMAND, CHERE_INVOKING=1
commandShell(shell, text) -> string[]             // user-written text, exit status preserved
//   bash, zsh, gitbash: [file, '-c', text]
//   pwsh, powershell: [file, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', base64utf16le(text + '\nexit $LASTEXITCODE')]
//   cmd: [file, '/d', '/s', '/c', text]
```

```powershell
# PS_INIT
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$__gd = $function:prompt
function prompt { "$([char]27)]9;9;`"$($PWD.ProviderPath)`"$([char]27)\" + (& $__gd) }
```

`CMD_INIT`: `chcp 65001>nul & prompt $E]9;9;$P$E\$P$G`. The host reads `OSC 9;9;"<path>"` and `OSC 7` to learn `cwd`.

- `writeLaunchDir` in `server/lib/launch.js` additionally writes `shell/<i>` (the interactive argv), `shell-env/<NAME>`, and, when there is a setup command, `setup-argv/<i>` (from `commandShell`), and replaces `argv/*` by the result of `spawnPlan` plus a `verbatim` marker file when the plan is a cmd line. `run-agent.sh` ignores the new entries, so tmux behaviour is unchanged; add them only when the backend has `launch`.
- `modules/checks/runner.js`: POSIX keeps its exact command; win32 uses `commandShell`.
- `GET /shells` in `server/lib/routes.js` → `{ shells: [{ id, name }], default }`. `GHOSTDEV_SHELL_INIT=off` → `init: false`.

Check: `server/test/shells.test.js` with fake lookups per platform; encoded commands decode back.

### T1.6 `inspector.js`

`createInspector({ platform, terminal })` → `{ hasClaude(pane), prune(pids), listeningPorts(pids, opts) }`. The `/proc` code of `procs.js` and `modules/preview/ports.js` moves behind it unchanged; `procs.js` keeps `isClaudeArgv`. `createSessions` receives it from `app.js`. With a backend of kind `host`, `hasClaude` uses the image names of `terminal.tree()` (`claude.exe`, `claude`), and `listeningPorts(sessions, opts)`, with a Map of session name to pids, asks `terminal.ports()`.

### T1.7 `bin/ghostdev-hook`

```
ghostdev-hook <session>          also: ghostdev-hook --meta <file>
```

Reads the event on stdin (1 MiB cap), finds `<state dir>/hooks/<session>.hook.json` (`{ url, token }`), posts with `X-Ghostdev-Hook`, 3 s timeout, exits 0, prints nothing.

`server/lib/hook-settings.js`: writes `<session>.hook.json` instead of `<session>.curl`; the `SessionStart` command is `'<node>' '<bin/ghostdev-hook>' --meta '<file>'` on POSIX and the bare `ghostdev-hook <session>` on win32, and likewise `ghostdev-statusline <session>`; `agentEnv` adds `GHOSTDEV_STATE_DIR`.

Check: hook tests; `bash install/test/install.test.sh` (the new file ships with `bin/`).

### T1.8 Smaller items

- `stats.js`: `os` and `fs.promises.statfs` when `/proc` is unreadable; no load average on win32.
- `worktreeinclude.js:30`: on `EPERM` from `symlink`, copy a file, skip a directory, report which.
- `modules/git/repo.js`: `core.longpaths=true` on win32.
- `.gitattributes`: LF for `bin/*`, `*.sh`, sh launchers; CRLF for `*.cmd`.
- `server/index.js`: also stop cleanly when stdin closes, if `GHOSTDEV_STOP_ON_STDIN=1` (how the app stops the sidecar on Windows, where signals do not arrive).

**End of phase 1:** a native Linux install behaves as before; visible differences are `GET /api/shells` and no `curl` in hooks.

## 4. Phase 2: gateway and terminal page

### T2.1 `gateway.js`

```js
createGateway({ cfg, dispatch, terminal, webRoot, enterKey }) -> { handle(req, res): Promise<void> }
```

`createServer(options)` in `server/index.js` routes requests through `gateway.handle` when `options.webRoot` or `GHOSTDEV_WEB_ROOT` is set; otherwise exactly as today.

Order of checks:

1. `Host` is not `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` → 421.
2. `/api/healthz` → router.
3. `/agent/…`, `/hooks/…` → router, URL unchanged.
4. `GET /api/local/enter?k=<key>`: when `k` equals `enterKey` (constant time; the key works once), set `gd_local=<random secret>; HttpOnly; SameSite=Strict; Path=/` and redirect to `/`; else 403.
5. When an enter key was configured and the `gd_local` cookie is missing or wrong → 401 `{ code: 'gateway.auth' }`. Without a configured key (development), no cookie is required.
6. `POST /api/tty/ticket` → `terminal.ticket([origin])` → `{ url, ticket }`; 501 when the backend has none.
7. `/api/…` → strip the prefix, router.
8. `/tty/`, `/tty/<file>`, `/tty/vendor/<file>` → `web/term/`.
9. Otherwise a file under `webRoot` (`GET`, `HEAD`; resolved and kept inside). A missing path with an extension → 404; without one → `index.html`.

Headers: the CSP of `install/nginx-ghostdev.conf.tmpl` for the UI; for `/tty/`, `default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:<wsPort>; frame-ancestors 'self'`; `X-Frame-Options: SAMEORIGIN`, `nosniff`, `Referrer-Policy: no-referrer` everywhere. `no-cache` with an `ETag` for html, js, css, json, webmanifest; 30 days for `/assets/` and `/icons/`; 7 days for other images. A fixed content-type table.

Check: `server/test/gateway.test.js` with a temporary web root and a fake backend: every rule, traversal attempts (`/..%2f`, `/%2e%2e/`, encoded backslash), `HEAD`, 304, the enter key used twice, a foreign `Host`, API calls through `/api` reaching a real `createServer`.

### T2.2 `web/term/`

`index.html` loads `vendor/xterm.css`, `vendor/xterm.js`, `vendor/addon-fit.js`, `term.css`, `term.js`; no inline script. `vendor/VERSION` records package versions and SHA-256 of each file.

`term.js`:

- Query: `arg`, `fontSize`, `shell` (only when the session is created); others ignored.
- `window.term` is created before connecting, with `term.fit = () => fitAddon.fit()`.
- Connect: `POST ../api/tty/ticket` with `X-Ghostdev: 1` → `{ url, ticket }`; then `new window.WebSocket(url + '?arg=' + name + '&t=' + ticket)`, with `WebSocket` looked up on `window` at each connect and `binaryType = 'arraybuffer'`.
- First message: JSON `{ columns, rows }`. Type `2` → preferences into `term.options` (URL `fontSize` wins). Type `0` → `term.write`. Type `1` → `document.title`.
- `term.onData` → type `0`; `term.onResize` → type `1`; a `ResizeObserver` calls `fit()`.
- Close 4000 (session ended): print a dim `[session ended]`; reconnect after 5 s unless the name starts with `gw-`. 4004: print `workspace session is not running`, stop. Otherwise reconnect with backoff from 1 s to 15 s. `term.reset()` before each reconnect, because a redraw follows.

No change to `web/js/terminal/*` is expected. If one is needed, make it work for ttyd's page too and say so in the pull request.

Check: gateway tests now; the page itself is verified in T3.7.

## 5. Phase 3: the session host (Rust, on Linux)

`desktop/Cargo.toml` is a workspace; `rust-toolchain.toml` pins the toolchain; `Cargo.lock` is committed. Dependencies of `host`: `tokio`, `serde`, `serde_json`, `portable-pty`, `vt100`, `tokio-tungstenite`, and on Windows `win32job` and `windows`.

### T3.1 `proto`

- `PROTOCOL: u32 = 1`.
- `Request { id, m, p }`, `Response`, `Event`, one struct per method of ADR section 5.3, `ErrorCode`.
- `read_frame` / `write_frame` over any async stream: 4-byte little-endian length, at most 16 MiB, else the connection is closed.
- `Session` and `Pane` serialise to exactly the shape of ADR section 7 (seconds, strings for pid and size).

Check: round-trip tests; an over-long and a truncated frame.

### T3.2 `pty` and `tree`

```rust
pub trait Pty: Send {
    fn spawn(&mut self, cmd: &Command) -> io::Result<Box<dyn Child>>;   // may be called again after a child exits
    fn reader(&mut self) -> io::Result<Box<dyn Read + Send>>;
    fn writer(&mut self) -> io::Result<Box<dyn Write + Send>>;
    fn resize(&mut self, cols: u16, rows: u16) -> io::Result<()>;
}
pub trait Child: Send { fn pid(&self) -> u32; fn try_wait(&mut self) -> io::Result<Option<i32>>; fn kill(&mut self) -> io::Result<()>; }
pub struct Command { pub argv: Vec<String>, pub verbatim: bool, pub cwd: PathBuf, pub env: BTreeMap<String, String>, pub stdin: Option<PathBuf> }
pub fn open(cols: u16, rows: u16) -> io::Result<Box<dyn Pty>>;          // portable-pty on both platforms

pub trait ProcessTree: Send {                // unix: process group + /proc; windows: Job Object
    fn adopt(&mut self, child: &dyn Child) -> io::Result<()>;
    fn list(&self) -> Vec<Proc>;             // Proc { pid, ppid, image }
    fn kill_all(&mut self);
}
```

Check: on Linux, spawn `sh -c 'echo a; sleep 30 &'`, read `a`, `kill_all`, nothing is left; two commands one after another on one pty.

### T3.3 `screen`, `ring`, `keys`

```rust
pub trait Screen: Send {
    fn feed(&mut self, bytes: &[u8]);
    fn resize(&mut self, cols: u16, rows: u16);
    fn plain(&self) -> String;                 // visible rows, right-trimmed, '\n' joined (capture-pane -p)
    fn styled(&self) -> String;                // same with SGR only (capture-pane -p -e)
    fn tail(&self, lines: usize) -> String;    // with history, for peek
    fn redraw(&self) -> Vec<u8>;               // bytes that reproduce the current screen and input modes
    fn modes(&self) -> Modes;                  // bracketed_paste, application_cursor, alternate_screen, mouse
    fn title(&self) -> Option<&str>; fn cwd(&self) -> Option<&Path>;   // from OSC 0/2, OSC 7 and OSC 9;9
}
```

- `Vt100Screen` with 1 000 lines of history.
- `Ring`: 4 MiB of raw output; `replay()` returns it cut at the first line boundary.
- `keys::encode(name, modes) -> Option<&[u8]>` for exactly the names in `SEND_KEYS` (`Enter` `\r`, `Escape`, `Tab`, `BTab` `ESC [ Z`, `Space`, `BSpace` `0x7f`, arrows as `ESC [ A…D` or `ESC O A…D` in application-cursor mode, `Home`, `End`, `PPage`, `NPage`, `DC`, `C-x` as the control byte). `keys::paste(text, modes)`: bracketed when the mode is on, else lines joined with `\r`; the same control-character filter as `PASTE_UNSAFE`.

Check: unit tests with recorded byte streams, including the three screens in `server/test/fixtures/screens/` fed through a terminal and compared with their text; the SGR case of the contract suite.

### T3.4 `session`, `stages`

- A session: `Pty`, `ProcessTree`, `Screen`, `Ring`, clients, `created`, `last_output`, size (200x50 until a client resizes; the last resize wins).
- A reader thread per session feeds the ring and the screen under one lock, then fans out to clients. A client more than 8 MiB behind is closed with 4008.
- `create`: one command; the session ends when it exits.
- `launch` (`stages.rs`), from the launch directory: remove the secret variables; load `env/*`; `cwd`; optional `setup-argv/*` → write `setup-exit`; on failure print the message and go to the shell; `argv/*` (with `stdin` and `verbatim`) → write `exit` (temporary file then rename); non-zero: print `[ghostdev] <label> exited with status <n>`; then `shell/*` with `shell-env/*`; the session ends when the shell exits. The text printed is the same as `run-agent.sh` prints.
- `type` and `send` insert the pauses `tmux.js` uses before Enter (120 ms after text, 150 or 400 ms in `typeInto`).

Check: `cargo test` with the fake agent (`server/test/fake-agent.js`) through `node`: exit 0, exit 3, failing setup, prompt on stdin, `C-c` ends the agent and leaves a shell.

### T3.5 `ipc`, `auth`, `ws`, `ticket`, `main`

- Listener: Unix socket `<state dir>/host.sock` (0600 in a 0700 directory). Windows named pipe in phase 5 (written, see section 7); the module boundary is `Listener::bind(endpoint) -> impl Stream<Item = Connection>`.
- First frame must be `hello` with the token of `<state dir>/host.json` (`{ pid, endpoint, token, protocol, version }`, written 0600 at start). A wrong token or an incompatible protocol closes the connection.
- Websocket on `127.0.0.1:0`; the port is in the `hello` result. `GET /attach?arg=&t=[&shell=]`: ticket valid (single use, 60 s), `Origin` in the ticket's list, `arg` matches the session-name rule; `gw-` attaches only (4004 when missing); other names are created with the shell argv the server stored for defaults (`setDefaults` at connect).
- On attach: type `2` preferences, then one type `0` with terminal reset + ring replay + `redraw()`, then live output.
- Events `exit { name, code }` and `changed {}` to every control connection.
- `main`: flags `--state-dir`, `--idle-exit <seconds>` (default 600: exit with no session and no client), single instance through the socket itself; `shutdown`.

Check: integration tests with a Rust client: wrong token; ticket reuse; foreign `Origin`; attach, detach, re-attach gets the same screen; slow client.

### T3.6 `server/lib/host-driver.js`

```js
createHostDriver(cfg, { endpoint = cfg.env.GHOSTDEV_HOST_ENDPOINT, tokenFile } = {}) -> TerminalBackend & { tree(), ports(name), close() }
```

- `net.connect(endpoint)`; frames; a map of pending requests by id; 10 s timeout per request.
- Reconnects with backoff; while disconnected every call rejects 500 `session.backendUnavailable` (`session.tmuxUnavailable` stays as an alias in the UI's translation table).
- `list` cached 1 s and invalidated on `changed` and `exit`.
- Maps `not_found` → 404 `session.notFound`, `exists` → 409 `session.exists`, `bad_name` → 400 `session.badName`; validates with `terminal.js` before sending.
- `GHOSTDEV_HOST_TOKEN` (or the token file) is added to `SECRET_ENV` in `exec.js` so it never reaches a session.

Check: `server/test/host-driver.test.js` against a fake host written in Node (framing, errors, reconnect); `server/test/terminal-host.test.js` runs the contract suite against the real binary when `GHOSTDEV_HOST_BIN` is set and is skipped otherwise.

### T3.7 End to end on Linux

```
desktop/target/debug/ghostdev-host --state-dir /tmp/gd &
GHOSTDEV_STATE_DIR=/tmp/gd GHOSTDEV_TERMINAL=host GHOSTDEV_WEB_ROOT=web node server/index.js
```

Check, in a browser at `127.0.0.1`: the list for phase 3 in the ADR. Then: measure memory of the host with 30 sessions and the latency of `GET /api/sessions`; record both in the pull request (they are the baseline for ADR section 9).

## 6. Phase 4: Tauri skeleton

> **Status (2026-12-29).** A first skeleton exists in `desktop/shell/` (not `desktop/app`): the crate `ghostdev-supervisor` (start-up, health check, restart with backoff, ordered shutdown, instance lock, deep-link parser, the Quit policy for P1), tested on Linux against the real host and server, and the Tauri 2 crate `ghostdev-desktop` (window, tray with Open and Quit, single instance, `ghostdev://`, updater with a placeholder key for P2, per-user NSIS), which type-checks for `x86_64-pc-windows-gnu` and has never been built or run. `.github/workflows/desktop.yml` builds the unsigned installer on a Windows runner, by hand or on a `desktop-v*` tag; it has not run yet. Of the tasks below, T4.3 (bridge), T4.5 (web changes) and most of T4.4 are still to do. What is verified, what is not and what only Windows can settle: [`desktop/README.md`](../desktop/README.md).

Needs a machine with Tauri's prerequisites. `desktop/app`, crate `ghostdev-desktop`, Tauri 2 with features `tray-icon` and `dynamic-acl`; plugins: single-instance (with its deep-link feature), deep-link, notification, updater, autostart, window-state.

- **T4.1 Start-up** (`supervisor.rs`): single instance; find or start the host (read `host.json`, try `hello`; else spawn it detached and wait for the endpoint); start the Node sidecar with `GHOSTDEV_TERMINAL=host`, `GHOSTDEV_HOST_ENDPOINT`, `GHOSTDEV_WEB_ROOT`, `GHOSTDEV_LOCAL_ENTER_KEY`, `GHOSTDEV_STATS_PORT=0`, `GHOSTDEV_STOP_ON_STDIN=1`; read its ready line (the server prints the port it bound; add a JSON form of that line in this task); on failure show `ui/error.html` with the sidecar's stderr.
- **T4.2 Windows**: `local` (bundled `ui/`, capability file `capabilities/local.json`, `local: true`); `main` created with `WebviewUrl::External(http://127.0.0.1:<port>/api/local/enter?k=…)`. Navigation handler: only the loopback origin; everything else cancelled and, for `http`, `https`, `mailto`, opened in the system browser.
- **T4.3 Bridge** (`bridge.rs`): at run time `add_capability` with identifier `bridge`, `windows: ["main"]`, `remote.urls: ["http://127.0.0.1:<port>/*"]`, permissions for exactly `shell_open_external`, `shell_download`, `shell_set_attention`, `shell_notify`, and the `shell://open` event. The initialization script defines `window.ghostdevShell` (ADR section 3) only when `window.top === window`. Each command checks the window label and the URL's origin, validates its arguments (URL schemes, lengths, `count` 0–999, names against the session and workspace rules) and never returns data.
- **T4.4 Tray and lifecycle** (`tray.rs`): Open; Running agents (count); Reload; Settings; Quit. Closing `main` hides it. Quit lists working agents (from `GET /api/sessions`) and offers "keep running" (stop the sidecar, leave the host) or "stop everything" (`shutdown { force: true }`).
- **T4.5 Web changes**, inert in a browser: in `web/js/app/attention.js`, call `window.ghostdevShell?.setAttention?.({ count: waiting.length, level: key })` next to the `setAppBadge` block, and in `announce()` prefer `window.ghostdevShell?.notify?.({ title, body, tag, target })` over `new Notification` when it exists; new `web/js/app/desktop.js` registers `onOpen` and opens the workspace or session (waiting once for the next `sessions` and `workspaces` events when the id is not known yet); `web/js/main.js` calls it after `attention.init()`.

Check: the list for phase 4 in the ADR, on Linux with the Unix-socket host.

## 7. Phase 5: Windows (outline)

**Status.** The host's side of this phase is written: the first three items below, plus the default shell, signals and the environment in the host. It was written on Linux and type-checked for `x86_64-pc-windows-gnu`; phase 0 (the spike) was never done, so its questions are answered by this code's runs in CI (`.github/workflows/desktop.yml`): there the host starts, answers a Node client over its pipe, passes its tests, and the unsigned installer builds. The server's side (from `shells.js` down) is written too, on Linux, and **has not run on Windows**: the workflow now starts the whole stack as the application does and drives it through the API before it builds the installer, and runs the server's test suite on the host in a second job; the next run is the first execution of both. What exists, what is refused and what is still open is in [`desktop/host/README.md`](../desktop/host/README.md), section Windows, and [`desktop/README.md`](../desktop/README.md), "State on Windows".

How the first three items came out, where that differs from the outline:

- The pipe is `\\.\pipe\ghostdev-host-<hash of the state directory>`, not `-<SID>`: one host per state directory, as on Unix. Its security descriptor is `D:P(A;;GA;;;<SID of the user>)`.
- `portable-pty` creates the pseudo-console with `PSEUDOCONSOLE_INHERIT_CURSOR`, so the console asks for the cursor position at start and waits. The host answers from its screen model (`CursorRequests` in `pty/mod.rs`); this was not in the outline and nothing would have started without it.
- A command is assigned to its Job Object after it starts, not before: `portable-pty` cannot create a process suspended. `stdin` from a file and `verbatim` command lines are refused on Windows for the same reason. All three need the host's own `CreateProcessW` call next to the pseudo-console, a second `Pty` implementation, which is left for after a first run on a real machine.
- `setup` text without `setup-argv` runs in PowerShell with `-EncodedCommand` in the host, since `launch.js` does not write `setup-argv` yet.

How the server's items came out, where that differs from the outline:

- The launchers are in `bin/win/`, not `desktop/win/launchers/`: the application's resource map already bundles `bin/`, and a server run from a checkout finds them the same way. They start `bin/<name>` with `%GHOSTDEV_NODE%`, which the server sets to its own runtime for every session, and with `node` from `PATH` without it. No `GHOSTDEV_CLI_BIN` or `GHOSTDEV_STATUSLINE_BIN` is needed: `agent-access.js` picks `bin/win/ghostdev.cmd` on Windows and the hook commands are bare names found through `PATH`.
- Host start: by the supervisor, from where the application is installed; the per-version copy in `%LOCALAPPDATA%` is not done.
- Prompt delivery through `sessions.deliver` is **not written**. A prompt for a batch-file agent that cmd.exe would misread, and any prompt for an agent that takes it on standard input, are refused with `agent.batchArgument` and `agent.stdinUnsupported` before a session is created.
- CI is `.github/workflows/desktop.yml`, on `windows-latest` only and not on every push. The contract suite runs with Windows PowerShell only (`pwsh`, `cmd` and Git Bash tables are not written). `.exe` and `.cmd` fake agents are in the supervisor's `tests/stack.rs`, not in launcher cases of the server's suite. The Windows screens for `analyzePane` and the Windows section of `docs/SECURITY.md` are not done.

The outline:

- `ipc`: named pipe `\\.\pipe\ghostdev-host-<SID>` with an owner-only security descriptor, `first_pipe_instance`, remote clients rejected.
- `tree/windows.rs`: a Job Object per session with kill-on-close; `list()` from the job's process ids and their image names; `ports` from the system's TCP table.
- `pty`: ConPTY through `portable-pty`; ship `conpty.dll` if the spike says so; `ClosePseudoConsole` off the reader thread.
- Host start: detached, from `%LOCALAPPDATA%\ghostdev\host\<version>\`.
- `shells.js` detection on win32; launchers in `desktop/win/launchers/`:
  ```bat
  @"%~dp0..\node\node.exe" "%~dp0..\lib\ghostdev" %*
  ```
  and the sh twin; `GHOSTDEV_CLI_BIN` and `GHOSTDEV_STATUSLINE_BIN` point at them.
- Prompt delivery when `spawnPlan` refuses the prompt argument: start without it and queue it through `sessions.deliver`.
- CI (`.github/workflows/ci.yml`): `ubuntu-latest` and `windows-latest`; `cargo test`; server tests (tmux-dependent files skipped on Windows through one helper); the contract suite on the host once per shell (`pwsh`, `powershell`, `cmd`, Git Bash); launcher cases with an `.exe` and a `.cmd` fake agent; `paths-win` and `exec-win` for real.
- Fixtures: Windows screens into `server/test/fixtures/screens/` with tests for `analyzePane` and `typingHazard`.
- `docs/SECURITY.md`: a Windows section (no file modes, the access cookie, the pipe's protection, loopback only, the detached host).

## 8. Phase 6: packaging (outline)

> **Status (2026-12-31).** Written: the installer with its own pages in four languages, PATH and start with Windows as options, the page of prerequisites (as the setup page inside the application) and the Linux packages with their metadata. The installer's new pages have not run on Windows. Not done: signing, by decision, and the updater's key (P2). See [`desktop/README.md`](../desktop/README.md#the-windows-installer).

- `tauri.conf.json`: identifier `dev.ghostdev.desktop`; NSIS, `installMode: currentUser`; WebView2 `downloadBootstrapper`; `externalBin` for `ghostdev-host` and `node` (official build, version and SHA-256 pinned in the repository, renamed with the target triple); `resources` for `server/`, `web/`, `bin/` (as `lib/`), the launchers (as `bin/`), `agent-skill/`.
- Updater: key pair generated once; public key in the configuration; private key in CI secrets and offline with the owner; `latest.json` on GitHub Releases; update installs on quit; the sidecar is stopped first; the host is left alone and replaced when it has no session.
- Deep link `ghostdev://open?workspace=<8 of [a-z0-9]>&session=<session name>`; anything else ignored; delivered through `onOpen`.
- Prerequisites page: Windows build, Git for Windows, shells found, agents found.
- Start at sign-in (hidden in the tray), off by default.
- CI release job on tags `desktop-v*`: tests, build, a draft release with installer, signature and `latest.json`.

### Linux package

Built by the job `linux` of `.github/workflows/desktop.yml`; how, what is checked and what is not: [`desktop/README.md`](../desktop/README.md#linux).

- **Terminals: the session host, not tmux.** The gateway has no terminal page for tmux (`POST /api/tty/ticket` answers 501): it would need ttyd in the package or a new bridge, and tmux as a dependency. The host is the code path of the Windows application, its sessions outlive the window and a restart of the server, and the user's own tmux server is not touched. The price: a session of the application cannot be attached from another terminal. A server installation keeps tmux, ttyd and nginx (ADR P6 stays open for it).
- **State in a directory of its own**, so that the application and a server on the same machine never share one.
- **Built on Ubuntu 22.04**, the oldest runner there is, for the oldest glibc. When GitHub retires it, use the next one and correct the requirement in `desktop/README.md`.
- Not signed: `.deb` and `.rpm` files downloaded by hand do not need it; a repository would.

### macOS

Not built. The supervisor, the host and the server have Unix code paths, and Tauri builds for macOS, but nothing here has been compiled or run there. Missing:

1. An Apple Developer Program account (paid, yearly). Without a signature and notarization Gatekeeper stops the downloaded application.
2. In the repository's secrets: a "Developer ID Application" certificate as `.p12` in base64 (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`) and access for the notary service (`APPLE_ID`, `APPLE_PASSWORD`, an app-specific password, and `APPLE_TEAM_ID`). `cargo tauri build` signs and notarizes with them.
3. A job on `macos-latest`: sidecars for `aarch64-apple-darwin` (and `x86_64-apple-darwin`) with the official Node of each, `--bundles app,dmg`, an `.icns` icon, and entitlements for the hardened runtime, which the bundled Node needs for its JIT (`com.apple.security.cs.allow-jit`, `com.apple.security.cs.allow-unsigned-executable-memory`).
4. In the code: the state directory (`~/Library/Application Support`), `PATH` for an application started from the Finder (it does not get the shell's), and the host's process list, which has to be checked there.
5. Somebody with a Mac to use it.

### Update notice

The application says when there is a newer version; it does not download or install it. Its server reads a small public JSON file 20 seconds after the start and once a day (`server/modules/desktop.js`); when the version there is higher, the window shows "Update available" in the top bar with the notes, a link to the download for its own package and "Hide until the next version". Settings, About has the switch and "Check now". The request is a plain `GET` without version, system or identifier; whoever hosts the file sees an IP address and the time. When the file is missing or cannot be read nothing is shown outside Settings.

`GHOSTDEV_UPDATE_URL` names another file, or `off`. The default is `https://github.com/hacktheghost/ghostdev/releases/latest/download/desktop-manifest.json`: until a release has that file, the check finds nothing. It also needs the repository to be public.

To publish a version:

1. Raise `version` in `desktop/Cargo.toml` and in `desktop/shell/src-tauri/tauri.conf.json`, both to the same. (Tags `desktop-v0.1.0-preview.N` all build version 0.1.0, which is never newer than itself.)
2. Tag, let the workflow finish, download the artifacts and try them.
3. Make a GitHub release that is not a draft or a pre-release (`latest` skips those) with the packages and a file `desktop-manifest.json`:
   ```json
   {
     "version": "0.2.0",
     "notes": { "en": "What changed, in a few lines.", "es": "Qué ha cambiado, en pocas líneas." },
     "page": "https://github.com/hacktheghost/ghostdev/releases/tag/desktop-v0.2.0",
     "downloads": {
       "windows-x64": "https://github.com/hacktheghost/ghostdev/releases/download/desktop-v0.2.0/ghostdev_0.2.0_x64-setup.exe",
       "linux-x64-appimage": "https://github.com/hacktheghost/ghostdev/releases/download/desktop-v0.2.0/ghostdev_0.2.0_amd64.AppImage",
       "linux-x64-deb": "https://github.com/hacktheghost/ghostdev/releases/download/desktop-v0.2.0/ghostdev_0.2.0_amd64.deb",
       "linux-x64-rpm": "https://github.com/hacktheghost/ghostdev/releases/download/desktop-v0.2.0/ghostdev-0.2.0-1.x86_64.rpm"
     }
   }
   ```
   Only `version` is required. `notes` may be one text or one per language (`en`, `es`, `pt`, `fr`; English is the fallback). A package without a link gets the `page`. Links that are not `https` are ignored, and so is a file over 64 KiB.

Every later release that becomes `latest`, a server release included, must carry the file again, or the address stops working.

### Real auto-update: what is needed

Tauri's updater downloads a package, checks its signature against a public key in the application, and installs it. The plugin is registered and unused. To turn it on:

1. **The owner makes the key**, on a machine of theirs: `cargo tauri signer generate -w ghostdev-updater.key`, with a password. The private key and its password are kept offline as well: without them no installed application can ever be updated again, and whoever has them can install code on every one.
2. **Public key** (the content of `ghostdev-updater.key.pub`) in `plugins.updater.pubkey` of `tauri.conf.json`, in place of the placeholder, and `bundle.createUpdaterArtifacts: true`.
3. **GitHub secrets**: `TAURI_SIGNING_PRIVATE_KEY` (the content of the key file) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
4. **Workflow**: both secrets as `env` of the two `cargo tauri build` steps; the `.sig` file of each package among the artifacts; a last job, after `windows` and `linux`, with `permissions: contents: write`, that makes a draft release with the packages and `latest.json`: `{ "version", "notes", "pub_date", "platforms": { "windows-x86_64": { "url", "signature" }, "linux-x86_64": { "url", "signature" } } }`, where `signature` is the content of the `.sig` file.
5. **Code** that does not exist: ask the updater, download, and install when the application quits, after the server is stopped (on Windows the installer replaces the running `ghostdev-host.exe`, so a host kept alive has to be handled first). On Linux check which packages the updater can replace: an AppImage it can; a `.deb` or `.rpm` needs an administrator and may best keep the notice.
6. The first version with the key has to be installed by hand; the ones before it cannot check a signature.

This is independent of code signing (SmartScreen, Gatekeeper), which needs certificates of its own.

## 9. Not in this plan

- Server installations on Linux moving to the host (ADR P6); arm64.
- The Telegram bridge and the Proxmox provider on Windows.
- Reaching the Windows instance from another device; connecting the app to a remote server.
- Porting any server part to Rust (ADR section 9 gives the rule).
- Persisting sessions or scrollback across a reboot.

## 10. Open points for whoever builds this

1. Pin versions on day one: Rust toolchain, every crate (`Cargo.lock`), Tauri and its plugins, Node for the sidecar, xterm.js.
2. `server/test/helpers/` may assume tmux; read `server-harness.js` before T1.2 and reuse its isolation.
3. Keep the backend a factory `(cfg) => backend`: tests rely on fresh instances.
4. `vt100` does not reflow on a width change. If Claude Code's screen is misread after a resize, try a redraw request (resize the pty by one row and back) before switching the `Screen` implementation to `alacritty_terminal`.
5. The host must stay small and boring: no HTTP beyond the websocket upgrade, no knowledge of workspaces, agents or git. Anything that needs those belongs in the server.
6. If the spike shows that a capability cannot grant commands to a loopback origin, the fallback is to route bridge calls through the server: the page posts to `/api/shell/*`, the server forwards to the app over the sidecar's stdout. Do not build it unless needed.
