# ADR 0001: Desktop app for Windows (Tauri shell, Rust session host, Node server)

| | |
|---|---|
| Status | Direction decided (section 2). The design is proposed; section 12 lists what is still open |
| Date | 2026-12-28 |
| Base | ghostdev v3 |
| Companion | [desktop-plan.md](../desktop-plan.md): the work as tasks |

Written on Linux by reading the repository and the documentation cited in section 14. Nothing was built or run: there is no Windows machine here, and although `cargo 1.101.0` is installed (Linux target only), this machine has no `pkg-config`, no WebKitGTK, no `cargo tauri` and no display. Section 13 lists what could not be checked.

## 1. Context: how ghostdev works today

```
browser -> nginx -> /      static UI (web/)
                 -> /tty   ttyd -> tmux session named after the tab
                 -> /api/  ghostdev server (server/)
agents  -> ghostdev CLI and Claude Code hooks -> ghostdev server on 127.0.0.1
```

| Job | Done today by | Where |
|---|---|---|
| Keep sessions alive with their screen | tmux | `server/lib/tmux.js` (only caller, apart from `server/modules/preview.js:32`) |
| Create a loose session when a tab opens | bash + tmux | `config/ghostdev-ttyd` |
| Carry a terminal to the browser | ttyd 1.7.7 (own page, xterm.js, websocket) | `config/ghostdev-ttyd`; the UI patches its page in `web/js/terminal/frames.js`, `patches.js`, `keybar.js` |
| Serve `web/`, route `/api` and `/tty`, CSP | nginx | `install/nginx-ghostdev.conf.tmpl` |
| Start an agent, record its exit, leave a shell | bash | `server/lib/launch.js:60`, `server/lib/run-agent.sh` |
| Judge a session's state, type into it safely | `capture-pane`, then text code | `server/lib/sessions.js`, `detect.js`, `typing-guard.js` |
| Find Claude in a pane, host stats, listening ports | `/proc` | `server/lib/procs.js`, `stats.js`, `server/modules/preview/ports.js` |
| Time-limited commands | process groups and signals | `server/lib/exec.js`, `server/modules/git/run.js`, `server/modules/checks/runner.js` |
| Report Claude Code's state | HTTP hooks, one `curl` hook, a Node status line wrapper | `server/lib/hook-settings.js`, `bin/ghostdev-statusline` |
| Agents' own command | Node script | `bin/ghostdev` |

Properties this design keeps:

- **`server/` has no dependencies and `web/` has no build step.**
- **One origin.** `web/js/core/api.js` uses relative URLs and each terminal is an `<iframe src="tty/?arg=…">` whose `contentWindow.term` the UI reaches into. UI, API and terminal page must come from one origin.

Two seams exist already: `createTmux(cfg)` returns one object that `server/lib/app.js` hands to every user of sessions, and `web/js/core/external.js` calls `window.ghostdevShell` when a desktop shell provides it.

## 2. Decisions taken

| # | Decided | By |
|---|---|---|
| A | The Windows app has a **native Windows backend**. No WSL, tmux, ttyd, nginx or bash on Windows | Owner |
| B | **PowerShell** is the default session shell (`pwsh` if installed, else Windows PowerShell 5.1); `cmd` and Git Bash selectable | Owner |
| C | Desktop shell: **Tauri 2** (Rust, WebView2 on Windows). Electron is rejected (section 3) | Owner's preference for Rust; choice delegated to the lead |
| D | Terminals are owned by a **session host written in Rust**: ConPTY, Job Objects, screen model, scrollback, reached over a named pipe | same |
| E | The **Node server is not rewritten**. It ships as a sidecar with an embedded Node runtime and talks to the session host. Porting hot parts later is a separate decision with measurable criteria (section 9) | same |
| F | Identity: name `ghostdev`, id `dev.ghostdev.desktop`, scheme `ghostdev://`, per-user install without admin, Windows x64 first | Owner |
| G | Signing: unsigned preview builds; a code-signing certificate before the app is announced | Owner |
| H | Base is v3. Linux keeps tmux, ttyd and nginx | Owner |

Discarded as the product's destination: a desktop client for a ghostdev server on another machine (leaves Windows users without a product unless they also run Linux), and a backend inside WSL2 (agents cannot use the Windows toolchain; needs virtualisation and an admin step; the WSL machine stops when idle). Connecting to a remote server may come back later as an extra mode; nothing here depends on it.

## 3. The shell: Tauri 2

### What it gives

| Need | Tauri 2 | Source |
|---|---|---|
| Window on the local server | `WebviewUrl::External`, http or https only | [T-URL] |
| Engine on Windows | WebView2, which is Chromium | [T-WV] |
| Installer | NSIS, `installMode: currentUser` (the default: `%LOCALAPPDATA%`, no admin) | [T-NSIS] |
| WebView2 runtime | `downloadBootstrapper` (adds nothing), `embedBootstrapper` (about 1.8 MB), `offlineInstaller` (about 127 MB), `fixedVersion` (about 180 MB) | [T-NSIS] |
| Update | Updater plugin; **update signatures are mandatory** and separate from code signing; static `latest.json` on GitHub Releases works; updates the NSIS installer | [T-UPD] |
| Code signing | `bundle.windows.certificateThumbprint`, `signCommand`; guide for Azure Artifact Signing (formerly Trusted Signing) | [T-SIGN] |
| Tray | Core `tray-icon` feature | [T-TRAY] |
| Single instance, deep links | Plugins; the scheme is written under `HKCU\Software\Classes` at install or at run time; a link arrives as an argument to a second process, which single-instance forwards | [T-SI], [T-DL] |
| Notifications | Plugin; on Windows only for installed apps | [T-NOTIF] |
| Start at sign-in, global shortcut, window state | Plugins | [T-AUTO], [T-GS], [T-WS] |
| Other programs shipped inside | `bundle.externalBin` (file named with the target triple), `bundle.resources` | [T-SIDE], [T-RES] |

### Consequences, without softening

- **macOS and Linux are no longer "the same app".** Tauri uses WKWebView on macOS and WebKitGTK on Linux [T-WV]. The README says the UI is untested outside Chromium, and the terminal frame code (`frames.js`, `patches.js`) is the most engine-sensitive part. A macOS or Linux desktop build now needs the UI tested and probably fixed on WebKit first. Further, on Linux Tauri cannot tell an iframe from the window [T-CAP] and tray click events are unsupported [T-TRAY].
- **The engine version is whatever the machine has.** Windows updates WebView2, which removes the duty of shipping Chromium fixes, and also means a WebView2 update can change behaviour between two ghostdev releases. Pinning a version costs about 180 MB.
- **Two toolchains.** Rust for the shell and the host, JavaScript for server and UI. The maintainer needs both, and CI needs both.
- **Update signing is not optional and the key cannot be lost.** Installed copies only accept updates signed with the key whose public half they were built with [T-UPD]. Losing the private key strands every install. This is also a gain: even unsigned-for-Windows preview builds get verified updates.
- **Notification clicks are uncertain.** The plugin's documentation says its Actions API is mobile only [T-NOTIF]; whether a click on a Windows toast reaches the app is unverified (section 13). If it does not, a notification can tell the user but not take them to the session.
- **Web notifications and clipboard inside WebView2** on an `http://127.0.0.1` origin are unverified. The design does not rely on the page's own `Notification`; it goes through the bridge.
- Smaller download and less memory in the shell process than Electron. The web content's memory (xterm.js in up to 12 frames) is the same Chromium cost either way.

### Rejected: Electron

Electron would give the same Chromium on all three systems, a single language, page notifications that work unchanged, and `electron-builder` with NSIS, which is what Orca ships [O-PKG], [O-BUILD]. It is rejected because the owner wants Rust for the native parts and a smaller, lighter shell, and because with the session host in Rust Electron's main advantage here (Node inside, to run a `node-pty` backend) no longer applies. Its cost would have been 80–100 MB and shipping every Chromium security fix ourselves.

### Security model in Tauri terms

The main window shows content served from loopback. It is still treated as untrusted, because it renders agent output, file names and diffs.

| Window | Content | Capability |
|---|---|---|
| `main` | `http://127.0.0.1:<port>/` (the Node server) | `bridge`: only the bridge below (four commands and one event). Granted to that exact origin with `remote.urls`, added at run time once the port is known (`Manager::add_capability`, feature `dynamic-acl`) [T-CAP], [T-ACL] |
| `local` | Files bundled in the app: start-up, prerequisites, errors, settings | `local`: settings, prerequisites, host and server control, update. `local: true`, no remote URL |

- No other plugin permission is granted to `main`: no shell, file system, dialog or updater access from web content.
- `window.ghostdevShell` is defined by an initialization script. On Windows such scripts are also added to sub-frames [T-INIT], so the script does nothing unless `window.top === window`. Every command re-checks in Rust that the caller is the `main` window and its URL has the expected origin.
- Navigation of `main` away from the loopback origin is cancelled; new windows are refused and `http`, `https` and `mailto` targets go to the system browser.
- CSP: the bundled pages use Tauri's CSP setting with `default-src 'self'`. The server's pages keep the CSP nginx sends today, set by the gateway (section 6).
- What web content never gets: a generic `invoke`, the file system, process spawning, the host pipe, the access secrets, settings, or a way to change where the window points.

```ts
interface GhostdevShell {              // version 1; methods are only added; callers feature-detect
  readonly version: 1;
  readonly platform: 'win32' | 'darwin' | 'linux';
  openExternal(url: string): void;     // http, https, mailto. Already used by web/js/core/external.js
  download(url: string, name?: string): void;        // same origin only; save dialog
  setAttention(state: { count: number; level: '' | 'perms' | 'error' | 'done' }): void;  // tray, taskbar
  notify(n: { title: string; body: string; tag: string; target?: { workspace?: string; session?: string } }): void;
  onOpen(handler: (target: { workspace?: string; session?: string }) => void): () => void;  // deep link, notification click
}
```

## 4. Process model on Windows

```
ghostdev.exe            Tauri: windows, tray, update, supervision
 ├─ node.exe            sidecar: server/ + gateway. Child of the app; can be restarted
 └─ ghostdev-host.exe   Rust, detached: owns every terminal. Outlives the app and the server
        ▲  named pipe (control)                ▲  websocket on 127.0.0.1 (terminal bytes)
        └── Node server (driver "host")         └── xterm.js in the window
```

| Event | Sessions |
|---|---|
| Window closed (app in tray), window reloaded | Keep running; terminals re-attach and are redrawn |
| Node server crashes or is restarted | Keep running; the server reconnects to the host and finds them by name |
| App quits | The user chooses: leave agents running in the background (the host stays) or stop everything. Default is pending (P1) |
| App update | Keep running. The host runs from a copy in the user's profile, outside the folder the installer replaces, as Orca does [O-INSTALL]. A newer app accepts an older host while the protocol version is compatible, and replaces it when no session is left |
| Host crash | End. Children are in Job Objects that close with the host, so nothing is orphaned |
| Sign-out, shutdown, reboot | End. As on Linux, where sessions do not survive a reboot (`README.md`). `workspaces.recover()` tidies up; agents resume their conversation with `resumeArgs` |

This matches what Orca documents: a detached terminal daemon holds sessions, scrollback and screen state; a native Rust host opens the ConPTYs and puts each child in a Job Object; processes talk over named pipes restricted to the owner, with a token [O-ARCH], [O-PTY]. Orca splits daemon and PTY host into two processes so the handles survive a daemon upgrade; here one host does both, and the price is that replacing the host ends its sessions.

## 5. The session host

A Rust program, `ghostdev-host`, in a Cargo workspace under `desktop/`. It compiles for Windows (ConPTY) and for Linux (Unix PTY) from the same source, so everything except the Windows system calls is built and tested on Linux.

### 5.1 Crates

| Job | Choice | Why, and what was rejected | Source |
|---|---|---|---|
| PTY | **`portable-pty` 0.9.0** behind the host's own `Pty` trait | One API: `openpty` on Unix, `CreatePseudoConsole` on Windows, preferring a `conpty.dll` shipped next to the program over the system one. Gives the child's pid and, on Windows, its handle for the Job Object. Weak points: last release February 2025; it always sets the win32-input-mode flag; it cannot start a child suspended. The trait leaves room for a Windows implementation on the `windows` crate directly (what Orca's host does: start suspended, assign the job, resume [O-PTY]) if those matter. Rejected: `conpty`, `winpty-rs` (Windows only), `pty-process`, `rustix-openpty` (Unix only) | [C-PTY], [C-PTYALT] |
| Job Objects | `win32job` 2.1.0 | `limit_kill_on_job_close`, `assign_process`. The `windows` crate has the raw calls if needed | [C-JOB], [M-JOB] |
| Screen model | **`vt100` 0.18.1** behind a `Screen` trait | It has exactly the outputs needed: `contents()` (plain), `contents_formatted_basic()` (text with SGR only), `contents_formatted()` and `state_formatted()` (to redraw a client), and tracks alternate screen, application cursor, bracketed paste and mouse modes. MIT, released October 2026. Limit: no reflow when the width changes. Fallback: **`alacritty_terminal` 0.26.0**, which reflows and is more complete, but broke its API in each of its last two releases and has no stability statement. Rejected: `wezterm-term` (not on crates.io, git dependency only), `termwiz` (not an emulator, by its own documentation), `avt` (an option; not evaluated further), libghostty-vt (API "still in flux", Rust binding is third-party) | [C-VT100], [C-ALA], [C-WEZ], [C-OTHER] |
| Control channel | tokio named pipes on Windows, Unix socket on Linux | `first_pipe_instance`, `reject_remote_clients`, and `create_with_security_attributes_raw` for an owner-only ACL. `interprocess` unifies both but hides the security descriptor | [C-PIPE], [C-IPC] |
| Terminal websocket | `tokio-tungstenite` | Not checked against its documentation (section 13) | |

### 5.2 What a session is

One pseudo-terminal, the processes started in it, one screen model, a ring of recent raw output, the attached clients.

- **Screen model:** the visible screen plus 1 000 lines, enough for `peek` (which reads 200 lines back today).
- **Scrollback for clients:** a ring of the last 4 MiB of raw output per session. A client that attaches receives a terminal reset, the ring (cut at a line boundary), then the authoritative current screen and input modes from the model, then live output. xterm.js rebuilds its own scrollback from the ring. Keeping 50 000 lines as cells in the model, as tmux's `history-limit` suggests, would cost hundreds of megabytes per session.
- **Resize:** the last client to resize wins; pty and model resize together; 200x50 before any client.
- **Stages.** The host itself does what `run-agent.sh` does, from the same launch directory `server/lib/launch.js` writes: optional setup command, then the agent, then the user's shell, all in the one pseudo-terminal, writing `setup-exit` and `exit` files for `server/lib/launches.js`. No bash and no per-session Node process.
- **Process tree:** on Windows every session has a Job Object with kill-on-close; killing a session closes the job. The job also answers "which processes belong to this session", which `/proc` answers on Linux.
- **Ending:** `ClosePseudoConsole` sends `CTRL_CLOSE_EVENT` to attached processes and, before Windows 11 24H2, blocks until the output pipe is drained [M-CONPTY]; the host calls it off the reader thread and keeps draining.

### 5.3 Control protocol

Transport: `\\.\pipe\ghostdev-host-<user SID>` on Windows, `<state dir>/host.sock` (mode 0600) on Linux. Frames are a 4-byte little-endian length followed by UTF-8 JSON, at most 16 MiB.

Access control, three layers: an ACL that names only the current user (the default ACL of a named pipe also lets Everyone read [M-PIPE]); remote clients rejected and first-instance creation, against a squatter; and a random token, stored in `<state dir>/host.json`, that the first message must carry.

```
request   { "id": n, "m": "<method>", "p": { … } }
response  { "id": n, "ok": true, "r": { … } } | { "id": n, "ok": false, "e": { "code": "…", "message": "…" } }
event     { "ev": "exit" | "changed", "p": { … } }
```

| Method | Parameters | Result | Serves (section 7) |
|---|---|---|---|
| `hello` | `token`, `protocol` | `protocol`, `version`, `wsPort`, `platform` | start-up, compatibility |
| `list` | | `sessions: Session[]` | `list` |
| `has` | `name` | `exists` | `has` |
| `create` | `name`, `argv`, `cwd`, `env`, `cols?`, `rows?` | `pane` | `newSession` |
| `launch` | `name`, `dir`, `cwd`, `env` | `pane` | `launch` |
| `capture` | `panes[]`, `styled?` | `screens: { pane: text }` | `capture`, `captureMany`, `captureStyled` |
| `peek` | `name`, `lines` | `text` | `peek` |
| `send` | `name`, `text?`, `keys?`, `enter?`, `paste?` | | `send` |
| `type` | `pane`, `text` | `typed` | `typeInto` |
| `rename` | `name`, `to` | `name` | `rename` |
| `kill` | `name` | | `kill` |
| `tree` | | `{ name: [{ pid, ppid, image }] }` | `panePids`, Claude detection |
| `ports` | `name` | `[{ port, address, pid }]` | previews (later) |
| `ticket` | `origins[]` | `ticket`, valid 60 s, single use | terminal attach |
| `setDefaults` | `shellArgv`, `shellEnv`, `preferences` | | what a loose session runs when created on attach; theme and font |
| `shutdown` | `force` | | quit |

Error codes: `not_found`, `exists`, `bad_name`, `bad_request`, `unauthorized`, `incompatible`, `spawn_failed`, `internal`.

### 5.4 Who serves the terminal websocket

**The host, directly.** The path is pseudo-terminal → host → websocket → xterm.js, with no Node in between. The alternative, Node accepting the websocket and relaying bytes to the pipe, keeps a single port and a single place for access checks, but adds a copy through a second process on the one path where volume is high, and would put a websocket implementation into a server that has no dependencies.

Consequences of the direct path:

- A second loopback port. The terminal page asks the server for a ticket (`POST api/tty/ticket`, same origin, covered by the access cookie); the server gets it from the host over the pipe; the page opens `ws://127.0.0.1:<wsPort>/attach?arg=<session>&t=<ticket>`.
- The host checks the ticket, that `Origin` is the app's origin, and the session name. `gw-` names only attach; other names are created on attach, which is what `ghostdev-ttyd session` does today.
- The terminal page's CSP gains `connect-src ws://127.0.0.1:<wsPort>`.
- Framing is the subset of ttyd's the UI already depends on (`frames.js` looks for message type `0x32`): server sends `0` output, `1` title, `2` preferences; client sends a JSON size first, then `0` input, `1` resize.
- If the app is ever reached through a reverse proxy, a relay through Node will be needed for that mode. Not now.

## 6. What replaces nginx and ttyd's page

**Gateway**, `server/lib/gateway.js`, no dependencies, active when the server is given a web root. One listener on `127.0.0.1`:

| Path | Served |
|---|---|
| `/api/*` | The existing router, prefix removed |
| `/agent/*`, `/hooks/*` | The router, unchanged. `bin/ghostdev` builds absolute paths on `GHOSTDEV_URL`, so agents keep calling these without a prefix |
| `/tty/`, `/tty/*` | The terminal page |
| anything else | Files from `web/` with nginx's cache rules, headers and CSP (`install/nginx-ghostdev.conf.tmpl`) |

Checks nginx never made, added because nothing sits in front on Windows:

- `Host` must be the loopback address and port. This closes the DNS-rebinding gap described in `docs/SECURITY.md`.
- An access cookie (`HttpOnly`, `SameSite=Strict`). The app gives the server a one-time key at start; the window first loads `/api/local/enter?k=<key>`, which sets the cookie and redirects to `/`. Static files and browser API routes require it. Agent and hook routes keep their per-session tokens; `/api/healthz` is open. On Linux today any local process can call the browser routes; here it cannot without the cookie.

**Terminal page**, `web/term/` (ghostdev's own `index.html` and `term.js`, plus a pinned copy of xterm.js and its fit add-on, the first third-party files under `web/`, still without a build step). Its contract is what the UI already expects from ttyd's page, so `web/js/terminal/*` does not fork:

- URL `tty/?arg=<session>&fontSize=<n>`;
- `window.term` is the xterm instance, with `fit()`, `options`, `input`, `paste`, `parser`, `modes`, `element`;
- the socket is opened with `window.WebSocket`, looked up at each connect, on a URL carrying `arg` (the UI replaces the constructor to follow renames);
- a binary message of type `0x32` carries preferences.

Should Linux use the gateway and this page too? **Not by default.** A native Linux install sits behind nginx and a reverse proxy with a login, where a second websocket port does not fit, and tmux and ttyd work. The gateway and page are usable on Linux with the host for development and for the tests, and that is how they are verified. Whether Linux later moves to the host is pending (P6).

## 7. The contract in `server/`

```ts
interface TerminalBackend {
  kind: 'tmux' | 'host';
  list: (() => Promise<Session[]>) & { invalidate(): void };
  has(name: string): Promise<boolean>;
  newSession(name: string, argv: string[], opts: { cwd: string; env?: Record<string, string> }): Promise<string>; // pane id
  capture(paneId: string): Promise<string>;
  captureMany(paneIds: string[]): Promise<Map<string, string>>;
  captureStyled(paneId: string): Promise<string>;
  typeInto(paneId: string, text: string): Promise<boolean>;
  peek(name: string, lines: number): Promise<{ name: string; text: string }>;
  kill(name: string): Promise<{ ok: true }>;
  rename(name: string, to: string): Promise<{ ok: true; name: string }>;
  send(m: { s: string; text?: string; keys?: string[]; enter?: boolean; paste?: boolean }): Promise<{ ok: true }>;
  // new
  panePids(): Promise<Map<string, number[]>>;
  launch?(name: string, opts: { dir: string; cwd: string; env: Record<string, string> }): Promise<string>;  // host: stages in one call
  ticket?(origins: string[]): Promise<{ url: string; ticket: string }>;                                       // host: terminal attach
}
type Session = { name: string; windows: number; attached: boolean; created: number; activity: number; // epoch seconds
                 cwd: string; cmd: string; panes: { id: string; pid: string; cmd: string; outputAt: number; size: string }[] };
```

Who calls what today, and what each driver does:

| Member | Called from | tmux driver (today's behaviour, unchanged) | host driver |
|---|---|---|---|
| `list` | `launch.js:39`, `sessions.js:130,165,182`, `workspaces.js:78` | `list-panes -a -F …`, cached 1 s | `list`, cached 1 s, invalidated by `changed` events |
| `has` | `provision.js:41`, `workspaces.js:270` | `has-session -t =name` | `has` |
| `newSession` | `launch.js:60` | `new-session -d -x 200 -y 50`, `set-environment` | `create`; when `launch` exists `launch.js` calls that instead |
| `captureMany` | `sessions.js:47` | one `tmux` process, `display-message` marks | `capture` |
| `captureStyled` | `sessions.js:184` | `capture-pane -p -e` | `capture` with `styled` |
| `typeInto` | `sessions.js:190` | refuses in copy mode; `send-keys -l`, pause, `Enter` | `type`; no copy mode exists, scrolling is in the browser |
| `peek` | `sessions.js:202` | `capture-pane -S -200` | `peek` |
| `kill` | `sessions.js:204`, `workspaces.js:80` | `kill-session` | `kill` (closes the Job Object) |
| `rename` | `sessions.js:218` | `rename-session`, dots to underscores | `rename`, same rule |
| `send` | `sessions.js:225` | leaves copy mode; `send-keys`, or `load-buffer` + `paste-buffer -p` | `send`: the key table and the bracketed-paste decision live in the host, which knows the terminal's modes |
| `panePids` | replaces the direct call at `modules/preview.js:32` | `list-panes -a -F '#{session_name}\|#{pane_pid}'` | `tree` |

`server/lib/host-driver.js` is the Node side of the host: plain `net.connect` to the pipe or socket (Node needs no module for either), framing, request ids, reconnect, and mapping of error codes to today's `HttpError`s (`not_found` → 404 `session.notFound`, `exists` → 409 `session.exists`). Name and text validation stay in Node, shared by both drivers. It has no dependency, so it lives in `server/`.

**One contract suite** (`server/test/terminal-contract.js`) runs against the tmux driver and against the host driver, on Linux and on Windows. It is the control that keeps two backends from drifting.

`detect.js` and `typing-guard.js` stay as they are: they read text. They need screens recorded on Windows as fixtures (risk R3).

## 8. Everything else that assumes POSIX

| Assumption | Where | On Windows |
|---|---|---|
| bash launcher | `run-agent.sh`, `launch.js:60` | The host's stages (5.2). Linux keeps the script |
| `curl` hook for `SessionStart` | `hook-settings.js:101` | `bin/ghostdev-hook`, a Node script, on both platforms; `curl` stops being required |
| `#!/usr/bin/env node` | `bin/ghostdev`, `bin/ghostdev-statusline` | A `bin` folder first on every session's `PATH` holding, for `ghostdev`, `ghostdev-hook` and `ghostdev-statusline`, a `.cmd` file and an sh file, both running the bundled `node.exe`. Hook and status line commands become a bare name plus the session name, which reads the same in sh, cmd and PowerShell |
| `/bin/sh -c` and `process.kill(-pid)` | `bin/ghostdev-statusline` | Platform command shell; tree kill |
| Shell comfort from `config/bashrc.snippet` | `~/.bashrc` | Nothing is written to the user's profile. Variables are injected by the spawn (`GHOSTDEV_*`, `PATH`, `COLORTERM`, `TERM_PROGRAM`). PowerShell gets three lines through `-NoExit -EncodedCommand` (UTF-8 output; a `prompt` wrapper that reports the directory as an escape sequence, which is how the host learns `cwd`). Inline commands are not subject to the execution policy that blocks script files on PowerShell 5.1 |
| Shells | `config/ghostdev-ttyd` | A registry (`server/lib/shells.js`): `pwsh`, `powershell`, `cmd`, Git Bash; `GHOSTDEV_DEFAULT_SHELL`; `GET /api/shells` |
| User commands run in bash | project setup, `checks/runner.js:86` | The default session shell (P4) |
| Process groups, `SIGTERM` | `exec.js:38-44`, `git/run.js`, `checks/runner.js:65-96` | One `killTree`: groups on POSIX, `taskkill /T /F` on Windows. No polite stop exists for console programs |
| Programs spawn directly | everywhere | Tools installed by npm are `.cmd` shims. `spawnPlan` runs `.exe` directly and shims through `cmd /d /s /c`, refusing arguments it cannot escape (`%`, `"`, newlines); an agent's first prompt is then typed in after start |
| `PATH` split on `:`, execute bit, `bash -lic` for the login `PATH` | `exec.js`, `agent-access.js`, `git/run.js:88` | `path.delimiter`, `PATHEXT`, one `which`; the process `PATH` plus known tool folders |
| Server stops on `SIGTERM` | `server/index.js` | Signals do not arrive. The app tells the sidecar to stop over stdin and waits |
| `/proc` | `procs.js`, `stats.js`, `preview/ports.js` | Process tree and listening ports from the host (`tree`, `ports`); stats from `os` and `fs.statfs` |
| `/` is the only separator; byte-wise comparison | `paths.js` | Reject `\`, `:`, device names, trailing dots and spaces in relative paths; compare without case. The real-path check stays |
| Modes 0600/0700 | `store.js`, `launch.js`, `hook-settings.js` | Ignored by Windows; the profile directory's inherited permissions already exclude other users. No ACL code added; `docs/SECURITY.md` says so |
| Atomic rename | `store.js`, `fsapi.js` | Fails now and then under antivirus; one retry helper |
| Symlinks | `worktreeinclude.js:30` | Need Developer Mode or admin; fall back to copying and say so |
| git | `lib/git.js`, `modules/git/*`, `worktree.js` | Worktrees work; add `core.longpaths=true`; verify `/dev/null` arguments (`git/diff.js:80`, `git/repo.js:100`, `checkpoints/store.js:114`); Git for Windows is a prerequisite (P3) |
| State in `~/.ghostdev` | `config.js` | `%USERPROFILE%\.ghostdev` |

Left out of the first Windows release: previews, the Telegram bridge, the Proxmox stats provider (P5).

### Agents on native Windows

| Agent | What its documentation says | Source |
|---|---|---|
| Claude Code | Native Windows 10 1809+ supported; PowerShell, CMD or winget install, no admin. Git for Windows optional: with it the Bash tool uses Git Bash, without it Claude Code uses its PowerShell tool. Sandboxing not supported on native Windows | [A-CLAUDE] |
| Codex | "Can run natively in PowerShell with a Windows sandbox instead of requiring WSL"; Windows 11 recommended, Windows 10 1809+ best effort. The page describes "the app"; that it covers the CLI is an inference | [A-CODEX] |
| Gemini CLI | Requirements list Windows 11 24H2+, Node 20+, and Bash, Zsh or PowerShell | [A-GEMINI] |
| opencode | Inconsistent: one page says it "can run directly on Windows" but recommends WSL; the main page offers Windows zip binaries and says Windows package managers are not supported | [A-OPENCODE] |

Consequence for the hook design: with Git for Windows present, Claude Code's Bash tool is Git Bash, so the sh launchers matter; without it the `.cmd` ones do. Both ship.

## 9. Where the performance cost really is

The owner chose Rust for performance. This is where it helps and where it does not.

| Path | What costs | What Rust changes |
|---|---|---|
| Parsing terminal output into a screen model, for every session, always | Per byte. In Node this would be a JavaScript emulator plus garbage collection on the server's single thread | **Real gain.** Native parser, off the server's event loop, one thread per session's reader |
| Terminal bytes to the window | Copies and framing; then xterm.js rendering in WebView2; and ConPTY itself, which re-renders what programs print | **Partly.** The host serves the websocket, so Node is not on the path. xterm.js and ConPTY dominate under heavy output and are untouched. Back-pressure matters more than language |
| Scrollback memory | Cells times lines times sessions | Design, not language: a 4 MiB raw ring per session instead of 50 000 lines of cells |
| Session start | Process creation, the agent's own start-up | **Small gain:** no bash and no per-session Node launcher |
| App start | WebView2 start, about 150 unbundled ES modules loaded from `web/`, Node start (hundreds of milliseconds), `workspaces.recover()` | Tauri's own process starts faster than Electron's. The rest is unchanged; the module loading is a consequence of "no build step" |
| Shell memory | One native process instead of Electron's main process | **Real gain**, tens of megabytes. WebView2's renderer and GPU processes are the same cost as any Chromium |
| API calls (git, files, JSON state) | Spawning `git`, disk | None. I/O bound |
| The monitor loop (`sessions.js`: list, capture, classify, a few times a second) | Was a `tmux` process per refresh; now a pipe round trip | Cheaper than tmux. The classification stays in Node |
| Status line wrapper | A Node start for every status refresh of every Claude session | Not addressed now; the first candidate below |

**Porting server parts to Rust later** is the owner's decision. Proposed rule: measure with 30 working sessions on the reference machine, and port a part only if it misses a threshold after ordinary fixes:

| Measure | Threshold | Candidate |
|---|---|---|
| Server event-loop delay, p99 | over 50 ms | The monitor loop and screen classification, moved into the host |
| `GET /api/sessions`, p95 | over 100 ms | same |
| Status line wrapper, p95 wall time | over 150 ms, or visible lag in Claude Code | `ghostdev-statusline` and `ghostdev-hook` as small native programs (Orca ships a native hook program [O-BUILD]) |
| Server memory, steady | over 300 MB | Find the cause first; no candidate yet |
| `ghostdev` command start, p95 | over 200 ms | A native launcher (Orca ships `orca.exe` [O-BUILD]) |

## 10. Phases

Estimates are one engineer who knows both Node and Rust, and are judgement, not measurement.

| # | Phase | Toolchain | Can be done here (Linux) | Needs Windows | Estimate |
|---|---|---|---|---|---|
| 0 | Spike: Claude Code under ConPTY with PowerShell; WebView2 questions of section 13 | Rust | No | A real machine | 3–4 days |
| 1 | Contract in `server/`: backend injection, `panePids`, `launch` hook, `killTree`, `which`, `spawnPlan`, `shells.js`, path rules, `ghostdev-hook`, contract suite on tmux. No behaviour change | Node | **Yes, fully** | No | 2 weeks |
| 2 | Gateway and terminal page | Node, browser | **Yes** for gateway and API; the page needs phase 3 to attach | No | 1 week |
| 3 | Session host in Rust and the Node host driver, on Linux; contract suite on the host; ghostdev running from `node` + `ghostdev-host` with no tmux, ttyd or nginx | Rust | **Yes**: `cargo` is installed; needs access to crates.io | No | 4 weeks |
| 4 | Tauri skeleton: windows, supervision of host and sidecar, bridge, tray, capability | Rust, Tauri CLI | **Not on this machine** (no WebKitGTK, `pkg-config` or display). On a Linux desktop with those, yes | For WebView2 behaviour | 2 weeks |
| 5 | Windows port: ConPTY and Job Objects, shells, launchers, `.cmd` rule, Windows branches in `server/`, CI on `windows-latest` (cargo tests, server tests, contract suite per shell) | Rust, Node | Windows branches that are pure functions, yes | CI for the automated part; a machine for agents | 5–6 weeks |
| 6 | Packaging: NSIS, embedded Node, host copy in the profile, updater and its key, prerequisites screen, deep links, start at sign-in | Rust, Tauri | No | Yes | 2–3 weeks |
| 7 | Beta: Windows screen fixtures, signing, documentation, a manual test list | | Partly | Yes | 3–4 weeks |

Total: about **five months**, with a realistic range of four to six. Phases 1 to 3 are useful stop points: after 3 there is a ghostdev that runs from two programs on Linux, and the host's quality can be judged before any Windows-specific work.

Acceptance per phase:

- **1:** `cd server && npm test` passes including the contract suite on tmux; no `tmux` call outside `server/lib/tmux.js`; a native Linux install behaves as before.
- **2:** gateway tests pass (routing, traversal, `Host`, cookie, cache headers); the UI loads from `node server/index.js` with a web root.
- **3:** `cargo test` passes; the contract suite passes on the host driver; by hand in a browser: create a workspace with the fake agent and with Claude Code, type, paste, resize, reload and get the screen back, kill the server and restart it with sessions intact, receive a hook state change, have a crew message delivered.
- **4:** the app starts host and sidecar, shows the UI, hides to the tray, refuses a bridge call from a page of another origin, and `window.__TAURI__` gives web content nothing beyond the five commands.
- **5:** CI green on `ubuntu-latest` and `windows-latest`; on a Windows machine, Claude Code in a workspace reports states, a check runs, a worktree is created and removed, the status line reports usage, killing a session leaves no process behind.
- **6:** installs without admin; sessions survive closing the window, restarting the app and updating it from N to N+1; quit offers both choices; a `ghostdev://` link opens the session.
- **7:** two weeks of the owner's own daily use without a blocker.

## 11. Consequences and risks

- Three programs in two languages, where Linux has one server and three system packages. A release pipeline with a signing key, an embedded Node and native binaries.
- **Two terminal backends, permanently**, held together by the contract suite.
- `server/` gains platform branches in `exec.js`, `paths.js`, `shells.js`, `stats.js` and a host driver, and stays dependency-free.
- Linux gains: no `curl` requirement, a host check, and a way to run without nginx, tmux and ttyd for development.
- The Windows instance is local-only.

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | ConPTY is not a Unix pty: it re-renders output; older builds drop sequences such as OSC 52 (copy from Claude Code); `portable-pty` turns on win32-input-mode | High | Copy fails; screens differ from tmux's; odd key input | Phase 0; ship a newer `conpty.dll`; the `Pty` trait allows a direct implementation |
| R2 | `.cmd` shims and cmd quoting | High | npm-installed agents fail to start with a prompt | `spawnPlan` refuses what it cannot escape; prompt typed in; hostile-string tests |
| R3 | `detect.js` and `typing-guard.js` do not recognise Claude Code's screen on Windows; then messages between agents are never delivered | Medium | Crews stall | Hooks carry most states; fixtures from Windows; `vt100` has no reflow, so compare captures after resizes too |
| R4 | WebView2 unknowns: toast clicks, clipboard, browser shortcut keys (`Ctrl+R`, `F5`, `Ctrl+F`) stealing terminal input, command grants to a loopback origin | Medium | Degraded shell, or a different bridge mechanism | Phase 0 answers each; fall back to the server relaying shell requests |
| R5 | A detached host is invisible when the app is closed: agents keep running and spending | Medium | Surprise, cost | Quit dialog; the host exits when it has no session and no client for 10 minutes; tray shows running agents |
| R6 | Losing the update signing key | Low | Every install stranded | Offline backup; documented rotation by shipping a build that trusts a second key |
| R7 | Path rules on Windows are subtle and the file panel is exposed to what the UI sends | Medium | Access outside the files root | Reject early, verify by real path, tests on Windows CI |
| R8 | Skills: one maintainer must own Rust and Node code | Medium | Slow fixes in the host | Host kept small (target under 4 000 lines); protocol documented; contract suite |
| R9 | Scope: about five months while v3 features are still landing | High | v3 slows down | Stop points after phases 1, 2 and 3 |

## 12. Still open

Decided items are in section 2. These remain.

| # | Decision | Recommendation | Costly to reverse |
|---|---|---|---|
| P1 | On "Quit": default to keeping agents running in the background, or to stopping everything | Ask every time, no default, until use shows a preference | No |
| P2 | Update signing key: who holds it and where; which certificate and publisher name for code signing | Key in CI secrets with an offline copy held by the owner; decide the certificate at phase 7 | **Yes** (key and publisher name) |
| P3 | Git for Windows: prerequisite with a first-run check, or bundled | Prerequisite | No |
| P4 | Shell that runs a project's setup and check commands on Windows | The default session shell; such commands are then per platform | Medium |
| P5 | Left out of the first Windows release: previews, Telegram bridge, Proxmox stats | Agree | No |
| P6 | Should Linux later move from tmux, ttyd and nginx to the same host? | Not now. Decide after phase 7, with the host proven | **Yes** |
| P7 | Minimum Windows: ConPTY exists from Windows 10 1809; Gemini CLI asks for Windows 11 24H2 | Windows 10 22H2 and Windows 11; agents state their own minimum | No |
| P8 | macOS and Linux desktop apps, given they would run on WebKit | Not planned; would start with testing the UI on WebKit. Since then: Linux packages are built in CI on the session host and not tried on a real desktop; macOS is not built ([plan](../desktop-plan.md#linux-package)) | n/a |
| P9 | Remote-server mode in the app | Not planned | No |
| P10 | Accept the thresholds of section 9 as the rule for porting server parts to Rust | Accept | No |
| P11 | Telemetry and crash reports | None | No |
| P12 | Who releases, and how soon, after security fixes in Tauri, Node or the crates | Owner; within two weeks | n/a |

## 13. Not verified

Marked **spike** when phase 0 must answer before building on it.

1. **spike** Claude Code runs under ConPTY with PowerShell as parent, and its screen matches what `detect.js` expects.
2. **spike** How Claude Code on Windows runs `command` hooks and the status line (which shell; whether a bare name resolves to a `.cmd`).
3. **spike** OSC 52, bracketed paste and `Shift+Enter` through ConPTY; the effect of win32-input-mode on xterm.js.
4. **spike** `portable-pty` on Windows: several processes one after another in one pseudo-terminal (the stages), Job Object assignment after spawn, a shipped `conpty.dll`.
5. **spike** Tauri: commands granted to `http://127.0.0.1:<port>` through a capability added at run time (the documentation shows `remote.urls` with URLPattern; a loopback origin with a port is not shown [T-CAP]); the initialization script on an external page; whether a toast click reaches the app; clipboard in the terminal frames; disabling WebView2's browser shortcut keys; a download handler; a taskbar overlay icon.
6. That `vt100` handles what Claude Code and the other agents print, and that redrawing a client from the raw ring plus `contents_formatted()` is faithful.
7. `tokio-tungstenite`, and building the owner-only security descriptor for the pipe: from memory, not checked.
8. That the terminal page can satisfy `frames.js`, `patches.js` and `keybar.js` unchanged. Read from the code, not run.
9. PowerShell: `-NoExit -EncodedCommand` after the profile in 5.1 and 7; coexistence of the `prompt` wrapper with prompt themes.
10. Git for Windows and `/dev/null`, long paths, worktrees under a profile path with spaces.
11. That crates.io is reachable from this environment (the local registry cache is empty), so that phase 3 can really be built here.
12. Sizes, memory figures and all estimates: orders of magnitude.
13. The competitor facts are taken from `docs/research/competitive-matrix.md` (on the lead's branch) and its sources, not re-read.
14. Most documentation pages were read through a summarising fetch; crate versions and dates come from the crates.io API as of 2026-12-28.
15. Which of the server's 49 test files run on Windows unchanged. Nine mention tmux; the rest were not audited.

## 14. Sources

Tauri (v2.tauri.app, docs.rs/tauri):
- [T-URL] <https://docs.rs/tauri/latest/tauri/enum.WebviewUrl.html>
- [T-WV] <https://v2.tauri.app/reference/webview-versions/>
- [T-NSIS] <https://v2.tauri.app/distribute/windows-installer/>
- [T-UPD] <https://v2.tauri.app/plugin/updater/>
- [T-SIGN] <https://v2.tauri.app/distribute/sign/windows/>
- [T-TRAY] <https://v2.tauri.app/learn/system-tray/>
- [T-SI] <https://v2.tauri.app/plugin/single-instance/>
- [T-DL] <https://v2.tauri.app/plugin/deep-linking/>
- [T-NOTIF] <https://v2.tauri.app/plugin/notification/>
- [T-AUTO] <https://v2.tauri.app/plugin/autostart/>
- [T-GS] <https://v2.tauri.app/plugin/global-shortcut/>
- [T-WS] <https://v2.tauri.app/plugin/window-state/>
- [T-SIDE] <https://v2.tauri.app/develop/sidecar/>
- [T-RES] <https://v2.tauri.app/develop/resources/>
- [T-CAP] <https://v2.tauri.app/reference/acl/capability/>, <https://v2.tauri.app/security/capabilities/>
- [T-ACL] <https://docs.rs/tauri/latest/tauri/trait.Manager.html>
- [T-INIT] <https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindowBuilder.html>

Crates and Windows:
- [C-PTY] <https://docs.rs/portable-pty/latest/portable_pty/>, <https://docs.rs/crate/portable-pty/latest/source/src/win/psuedocon.rs>
- [C-PTYALT] crates.io entries of `conpty`, `winpty-rs`, `pty-process`, `rustix-openpty`
- [C-JOB] <https://docs.rs/win32job/latest/win32job/>
- [C-VT100] <https://docs.rs/vt100/latest/vt100/struct.Screen.html>, <https://docs.rs/vt100/latest/vt100/struct.Parser.html>
- [C-ALA] <https://docs.rs/alacritty_terminal/latest/alacritty_terminal/>
- [C-WEZ] <https://github.com/wezterm/wezterm/blob/main/term/README.md>, <https://docs.rs/termwiz/latest/termwiz/>
- [C-OTHER] <https://github.com/asciinema/avt>, <https://github.com/ghostty-org/ghostty>
- [C-PIPE] <https://docs.rs/tokio/latest/tokio/net/windows/named_pipe/struct.ServerOptions.html>
- [C-IPC] <https://docs.rs/interprocess/latest/interprocess/>
- [M-CONPTY] <https://learn.microsoft.com/en-us/windows/console/createpseudoconsole>, <https://learn.microsoft.com/en-us/windows/console/closepseudoconsole>
- [M-JOB] <https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects>
- [M-PIPE] <https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights>

Agents:
- [A-CLAUDE] <https://code.claude.com/docs/en/setup>
- [A-CODEX] <https://learn.chatgpt.com/docs/windows/windows-sandbox>
- [A-GEMINI] <https://geminicli.com/docs/get-started/installation/>
- [A-OPENCODE] <https://opencode.ai/docs/windows-wsl/>, <https://opencode.ai/docs/>

Orca: the keys [O-ARCH], [O-PTY], [O-BUILD], [O-INSTALL], [O-PKG] are those of `docs/research/competitive-matrix.md`, section "Desktop on Windows: how each one does it".
