# ADR 0001: Desktop app for Windows with a native backend

| | |
|---|---|
| Status | Direction decided by the product owner (sections 2.1 and 2.2). The design below is proposed; section 11 lists what is still open |
| Date | 2026-12-28 |
| Base | ghostdev v3 |
| Companion | [desktop-plan.md](../desktop-plan.md): the work broken into tasks |

Written on Linux by reading the repository. There was no Windows machine, no Docker, and no dependency was installed, so nothing here was run. Section 12 lists every assumption that could not be checked. The reference products named by the owner (Orca, Deska) were not examined for this note; nothing below claims how they work.

## 1. Context: how ghostdev works today

```
browser -> nginx -> /      static UI (web/)
                 -> /tty   ttyd -> tmux session named after the tab
                 -> /api/  ghostdev server (server/)
agents  -> ghostdev CLI and Claude Code hooks -> ghostdev server on 127.0.0.1
```

| Job | Done today by | Where |
|---|---|---|
| Keep terminal sessions alive, with their screen | tmux | `server/lib/tmux.js` (the only caller, apart from `server/modules/preview.js:32`) |
| Create a loose session when a tab opens | bash + tmux (`tmux new-session -A -s`) | `config/ghostdev-ttyd` |
| Carry a terminal to the browser | ttyd 1.7.7 (its own page, xterm.js and websocket protocol) | `config/ghostdev-ttyd`; the UI reaches into its page in `web/js/terminal/frames.js`, `patches.js`, `keybar.js` |
| Serve `web/`, route `/api` and `/tty`, set the CSP | nginx | `install/nginx-ghostdev.conf.tmpl` |
| Start an agent, record its exit status, leave a shell | bash | `server/lib/launch.js`, `server/lib/run-agent.sh` |
| Read a session's screen to judge its state and to type safely | tmux `capture-pane`, then pure text code | `server/lib/sessions.js`, `detect.js`, `typing-guard.js` |
| Find Claude in a pane, CPU and memory, listening ports | `/proc` | `server/lib/procs.js`, `stats.js`, `server/modules/preview/ports.js` |
| Run commands with a time limit | process groups, `SIGTERM`/`SIGKILL` | `server/lib/exec.js`, `server/modules/git/run.js`, `server/modules/checks/runner.js` |
| Report Claude Code's state | HTTP hooks, one `curl` command hook, a Node status line wrapper | `server/lib/hook-settings.js`, `bin/ghostdev-statusline` |
| Give agents a command | Node script with a `#!/usr/bin/env node` line | `bin/ghostdev` |
| Shell comfort | a block added to `~/.bashrc`, `/etc/tmux.conf` | `config/bashrc.snippet`, `config/tmux.conf` |
| Services | systemd | `install/install.sh` |

Two properties the project states on purpose and this design keeps:

- **`server/` has no dependencies** (`server/package.json`), and `web/` has no build step.
- **The UI is same-origin with everything.** `web/js/core/api.js` uses relative URLs and the terminal is an `<iframe src="tty/?arg=…">` whose `contentWindow.term` the UI patches. Whatever replaces nginx and ttyd must serve the UI, the API and the terminal page from one origin.

One seam already exists: `createTmux(cfg)` returns a single object (`list`, `has`, `newSession`, `capture`, `captureMany`, `captureStyled`, `typeInto`, `peek`, `kill`, `rename`, `send`) and `server/lib/app.js` hands it to everything that needs sessions. And the UI already expects a desktop shell: `web/js/core/external.js` calls `window.ghostdevShell` when present.

## 2. Decisions

### 2.1 Decided by the owner: the backend runs natively on Windows

No WSL, no tmux, no ttyd, no nginx, no bash on Windows. Terminals are Windows pseudo-consoles (ConPTY) driven from Node through `node-pty`. Linux keeps tmux, ttyd and nginx.

Discarded:

| Option | Why not |
|---|---|
| Desktop client for a ghostdev server on another (Linux) machine | Leaves Windows users without a product unless they also run a Linux host. Not the goal |
| Backend inside WSL2, managed by the app | Agents could not use the Windows toolchain (Visual Studio, Windows builds, Windows paths); needs virtualisation and an admin step; the WSL machine stops when idle; projects would live in a second file system |

### 2.2 Decided by the owner: PowerShell is the default shell

`pwsh` (PowerShell 7) when installed, otherwise Windows PowerShell 5.1. `cmd` and Git Bash are selectable. None of ghostdev's own plumbing may depend on bash or on PowerShell: it moves to Node (section 6).

### 2.3 Proposed: the shape of the Windows product

```
ghostdev.exe  (Electron main: window, tray, update)
 ├─ window -> http://127.0.0.1:<port>/        the same web/ as on Linux
 └─ host   (bundled node.exe, child process, one per user)
      ├─ server/            unchanged modules, started through createServer()
      ├─ gateway            replaces nginx: web/, /api/, /tty/, CSP, access checks
      └─ pty backend        replaces tmux + ttyd: ConPTY, a screen model, a websocket
```

- **One host process owns the sessions.** It keeps running while the app sits in the tray, so closing the window does not end anything; opening it again re-attaches and replays each screen (section 4.4).
- **The host is plain Node, not Electron.** A pinned `node.exe` ships inside the app. It also runs the agent launcher, the `ghostdev` command, the status line wrapper and the hook poster, so nothing requires Node to be installed and Electron's `RunAsNode` fuse stays off.
- **Third-party code stays out of `server/`.** `node-pty`, the headless terminal, the websocket library and xterm.js are dependencies of `desktop/` only (section 7).
- **Electron as the shell** (recommended, D1). Same Chromium on every system, JavaScript only, and its tray, single-instance, deep-link and updater pieces exist. Tauri was considered: much smaller, engine updated by Windows, but it adds Rust and puts a future macOS or Linux build on WebKit, which the README says is untested; the size argument also weakens once a Node runtime ships anyway. A plain "open the browser" launcher with a tray icon was considered too: it loses the keys browsers reserve and the window integration, and is the fallback if Electron's upkeep is not accepted.

## 3. Requirements and constraints

From the owner:

- Native Windows backend; PowerShell by default; v3 as the base.
- Sessions survive closing the window.
- Linux keeps working as it does now, on tmux.

Not written down, assumed here:

- One Windows user per installation; the person at the keyboard is the operator. No service running as SYSTEM, no multi-user host.
- The Windows instance listens on loopback only. Phones and other machines do not connect to it in the first release.
- A single maintainer: two terminal backends is already a lot. Everything that can be shared between Linux and Windows is shared, and every Windows branch needs a test that runs in CI.
- Volume: tens of sessions, up to 12 attached at once (`MAX_LIVE_TERMINALS`), 50 000 lines of scrollback each (`config/tmux.conf`).
- Failure modes: host crash, app crash, update while agents run, sign-out and shutdown, sleep, antivirus holding files open, a tool that is a `.cmd` shim, paths with spaces or longer than 260 characters, symlinks without privilege.
- Migration: none on Windows. On Linux, existing installs must not notice phase 1 and 2.

## 4. The terminal and session abstraction

### 4.1 The interface

The object `createTmux` returns becomes a named contract, **`TerminalBackend`**, with two implementations. `server/lib/app.js` takes the backend from `options.terminal` and falls back to tmux, so tests and the Windows host inject theirs.

```ts
interface TerminalBackend {
  kind: 'tmux' | 'pty';

  // Today's members; semantics as in server/lib/tmux.js.
  list: (() => Promise<Session[]>) & { invalidate(): void };    // cached 1 s
  has(name: string): Promise<boolean>;
  newSession(name: string, argv: string[], opts: { cwd: string; env?: Record<string, string> }): Promise<string>; // pane id
  capture(paneId: string): Promise<string>;                     // visible screen, plain text
  captureMany(paneIds: string[]): Promise<Map<string, string>>; // missing panes left out
  captureStyled(paneId: string): Promise<string>;               // with SGR sequences (typing-guard.js)
  typeInto(paneId: string, text: string): Promise<boolean>;     // false: gone or the user is scrolling
  peek(name: string, lines: number): Promise<{ name: string; text: string }>;
  kill(name: string): Promise<{ ok: true }>;
  rename(name: string, to: string): Promise<{ ok: true; name: string }>;
  send(m: { s: string; text?: string; keys?: string[]; enter?: boolean; paste?: boolean }): Promise<{ ok: true }>;

  // New.
  panePids(): Promise<Map<string, number[]>>;   // session name -> process ids; replaces the tmux call in modules/preview.js
  attach?(name: string, opts: AttachOptions): Promise<Attachment>;   // pty only; on Linux ttyd attaches
}

type Session = {
  name: string; windows: number; attached: boolean;
  created: number; activity: number;             // epoch seconds
  cwd: string; cmd: string;
  panes: { id: string; pid: string; cmd: string; outputAt: number; size: string }[];  // active pane first
};
type AttachOptions = { cols: number; rows: number; create?: { shell?: string } };  // create: loose sessions only
type Attachment = {
  replay: string;                                // escape sequences that redraw scrollback and screen
  onData(fn: (chunk: string) => void): void;
  onExit(fn: (code: number) => void): void;
  write(data: string): void; resize(cols: number, rows: number): void; detach(): void;
};
```

Errors keep today's shape: `HttpError` 404 `session.notFound`, 409 `session.exists`, 400 `session.badName` / `session.badText` / `session.badKey`, 500 `session.tmuxUnavailable` (renamed `session.backendUnavailable`, old code kept as an alias for the UI's translations).

A **contract test suite** (`server/test/terminal-contract.js`) runs the same assertions against any backend: tmux on Linux, the pty backend on Linux, the pty backend on Windows. That suite is what makes the abstraction real rather than a second implementation that drifts.

### 4.2 What each file becomes

| File | Change |
|---|---|
| `server/lib/tmux.js` | Stays the Linux backend. Gains `kind` and `panePids()`. `checkName`, `SESS_RE` and the key table move to a new `server/lib/terminal.js` that both backends use, and stay re-exported from here |
| `server/lib/app.js` | `const terminal = options.terminal ? options.terminal(cfg) : createTmux(cfg)` |
| `server/lib/sessions.js` | No logic change. Takes the process inspector (below) instead of creating the `/proc` one itself |
| `server/lib/detect.js`, `typing-guard.js` | Unchanged: they work on text. They need new fixtures recorded on Windows (risk R3) |
| `server/lib/launch.js` | The session command comes from `launcherArgv(dir)` instead of the literal `['bash', '-l', WRAPPER, dir]` |
| `server/lib/run-agent.sh` | Stays for Linux. `server/lib/run-agent.js` is the same contract in Node and is what Windows uses (section 6.1) |
| `server/lib/procs.js` | Splits into the pure `isClaudeArgv` and a `ProcessInspector` with a `/proc` implementation; Windows gets its own |
| `server/modules/preview.js` | Calls `terminal.panePids()` |

```ts
interface ProcessInspector {
  hasClaude(pane: { pid: string; cmd: string }): Promise<boolean>;   // today's createClaudeDetector().has
  prune(pids: Set<string>): void;
  listeningPorts(pids: number[], opts: { exclude: Set<number> }): Promise<{ port: number; address: string; pid: number }[]>;
}
```

### 4.3 The pty backend

Lives in `desktop/host/pty/`. Per session: one `node-pty` process (ConPTY on Windows, a Unix pty on Linux), one headless terminal (`@xterm/headless`) fed with everything the process prints, and the set of attached clients.

| tmux feature the server relies on | pty backend |
|---|---|
| Session survives with no client | The session object lives in the host process |
| `capture-pane -p`, `-e` | Read from the headless terminal's buffer: plain lines, or lines with SGR codes for bold, dim, inverse and colour (the attributes `typing-guard.js` reads) |
| `capture-pane -S -200` (peek) | The last lines of the same buffer including scrollback |
| `send-keys <name>` | A table from the allowed key names (`SEND_KEYS`) to byte sequences; arrows respect the application-cursor mode of the headless terminal |
| `paste-buffer -p` | Bracketed paste when the program asked for it (the headless terminal knows), otherwise lines joined with `\r`; the same control-character filter |
| `pane_in_mode` (the user is scrolling) | Does not exist: scrolling happens in the browser. `typeInto` never refuses for that reason |
| `pane_current_command` | The image name the session was started with; for loose sessions the shell |
| `pane_current_path` | The directory the shell reports through an escape sequence in its prompt (section 5.2); the start directory until then |
| `window_activity` | Time of the last output |
| `session_attached` | At least one websocket attached |
| Several windows and panes per session | One terminal per session. Splits are already done by the web app's own layout |
| Mouse, copy mode, status line | Not needed: xterm.js selects and scrolls in the browser |
| 200x50 detached size | Same default until a client sends its size; the last client to resize wins |

When the session's process ends the session disappears, as in tmux. A loose name is created on attach (what `ghostdev-ttyd session` does today); a `gw-` name only ever attaches.

### 4.4 Persistence when the window closes

| Event | Sessions |
|---|---|
| Window closed, app in the tray | Keep running. On reopen each terminal attaches and receives `replay`, then live output |
| Window reloaded, renderer crashed | Same |
| "Quit" from the tray | End, after a dialog that names the agents still working |
| App update | End: Windows cannot replace `node.exe` and the native module while the host holds them. The update waits for "Quit" or for the user's confirmation |
| Host crash, app crash, sign-out, shutdown | End. Agent conversations can be resumed (`resumeArgs` in `server/lib/agents.js`); `workspaces.recover()` already tidies up at start |
| Sleep and resume | Keep running |

This is weaker than Linux, where tmux outlives the ghostdev server. The alternative, **a detached session host that outlives the app** and is reached over a named pipe, was considered and left out of the first release: it needs its own protocol and lifecycle (who stops it, how the user sees it), and updates would still end sessions. The interface in 4.1 does not prevent it: a later backend can be a proxy to such a process. Whether closing the window is enough is the owner's call (D2).

## 5. What replaces ttyd and nginx

### 5.1 Gateway (replaces nginx)

`server/lib/gateway.js`, no dependencies, used when the server is started with a web root. One listener on `127.0.0.1`, one origin:

| Path | Served |
|---|---|
| `/api/*` | The existing router, prefix removed (what nginx's `proxy_pass …/` does) |
| `/tty/`, `/tty/*` | The terminal page and its websocket (5.2) |
| anything else | Files from `web/`, with the cache rules and security headers of `install/nginx-ghostdev.conf.tmpl`, including the same CSP |

Checks nginx never made, added because on Windows there is no proxy in front:

- **Host header** must be `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`. This closes the DNS-rebinding gap `docs/SECURITY.md` describes.
- **Access cookie.** The app generates a secret per start, passes it to the host, and sets it as an `HttpOnly`, `SameSite=Strict` cookie before loading the window. Static files, browser API routes and the websocket require it. Agent and hook routes keep their own per-session tokens and are exempt; so is `/api/healthz`. Other Windows users and stray local processes can therefore no longer drive the instance by knowing the port, which they can on Linux today.
- **Origin** on websocket upgrades must match `Host`, as `ttyd -O` does.

Agents and hooks call the same listener with the URLs they use today. `bin/ghostdev` builds its requests as absolute paths (`/agent/...`) on `GHOSTDEV_URL`, so a prefix in that variable would be lost; instead the gateway also passes un-prefixed `/agent/*` and `/hooks/*` to the router, and nothing else. `GHOSTDEV_URL` stays `http://127.0.0.1:<port>` and the command needs no change.

### 5.2 Terminal page and websocket (replace ttyd)

- **Page:** `web/term/index.html` and `web/term/term.js`, ghostdev's own, served under `/tty/`. xterm.js and its fit add-on come from `desktop/` dependencies and are mapped under `/tty/vendor/`; `web/` gains no third-party file.
- **Compatibility with the existing UI** is the page's contract, so `web/js/terminal/*` does not fork: it accepts `?arg=<session>&fontSize=<n>`, exposes `window.term` (with `fit()`, `options`, `input`, `paste`, `parser`, `modes`, `element`), and opens its socket with `window.WebSocket` on a URL carrying `arg`, each time it connects.
- **Protocol:** the subset of ttyd's framing the UI already depends on (`frames.js` looks for message type `0x32`). Server to client: `0` output, `1` title, `2` preferences (theme and font from one shared definition). Client to server: first a JSON `{columns, rows}`, then `0` input, `1` resize.
- **Server side:** the gateway authenticates the upgrade and hands the socket to `terminal.attach`. The websocket library is a dependency of `desktop/`.
- `config/tmux.conf` has no equivalent to ship: scrollback length is an option of the headless terminal, the rest concerns tmux itself.

**Rejected:** serving ttyd's own page and reimplementing its protocol in full. It would leave `web/` untouched, but ties the Windows product to an HTML bundle built for another program. **Also rejected for now:** moving Linux to this page and backend and dropping ttyd. It would remove a dependency, but tmux gives Linux persistence across server restarts that the pty backend does not have (D11).

## 6. Everything else that assumes POSIX

### 6.1 Shell scripts that move to Node

| Today | Becomes | Linux |
|---|---|---|
| `server/lib/run-agent.sh` | `server/lib/run-agent.js`: reads the same launch directory, sets the environment, runs the setup command, runs the agent with the console inherited, writes `setup-exit` and `exit` atomically, then starts the user's shell and waits for it | Keeps the bash script, which has job-control handling (`Ctrl+Z`) with no Windows counterpart. The Node launcher can be forced on Linux for tests |
| `curl` command hook for `SessionStart` (`hook-settings.js`) | `bin/ghostdev-hook`, a Node script: reads the event on stdin and posts it with the session's token | Uses it too; `curl` stops being a requirement and the `.curl` file goes |
| `bin/ghostdev-statusline` (already Node) | Runs the user's own status line through the platform's command shell instead of `/bin/sh -c`, and ends it with the tree-kill helper instead of `process.kill(-pid)` | Unchanged behaviour |
| `bin/ghostdev` (already Node) | No code change. Windows needs launchers because `#!` lines do nothing there | Unchanged |
| `config/ghostdev-ttyd` | Not used on Windows: its name validation and attach-or-create rule move into the gateway and backend | Unchanged |
| `bash -l -c` for checks (`modules/checks/runner.js`) and `bash -c` for setup | `commandShell(text)` gives the argv for the platform (6.3) | Same bash as now |
| `bash -lic` to read the login `PATH` (`exec.js`) | On Windows: the process `PATH`, refreshed from the registry, plus known tool folders | Unchanged |

**Launchers on Windows.** The installed app has a `bin` folder first on every session's `PATH` with, for each of `ghostdev`, `ghostdev-hook` and `ghostdev-statusline`, a `.cmd` file (for PowerShell and cmd) and an extension-less sh file (for Git Bash, which Claude Code's Bash tool uses), both running the bundled `node.exe`. Hook and status line commands are then written as a bare name and a session name (`ghostdev-hook gw-ab12cd34-1`), which means the same in sh, cmd and PowerShell and needs no quoting. The existing allow rules (`Bash(ghostdev status)`) keep matching.

### 6.2 PowerShell and the other shells

All shells are started the same way: `node-pty` spawns the executable inside a ConPTY with the session's environment. A registry (`server/lib/shells.js`) describes each:

| Shell | Found at | Started as | Init |
|---|---|---|---|
| `pwsh` (default when present) | `PATH`, then `%ProgramFiles%\PowerShell\7` | `pwsh -NoLogo -NoExit -EncodedCommand <init>` | below |
| `powershell` (default otherwise) | `%SystemRoot%\System32\WindowsPowerShell\v1.0` | same flags | below |
| `cmd` | `%ComSpec%` | `cmd /d /k <init>` | UTF-8 code page, prompt that reports the directory |
| `gitbash` | Git for Windows' `bin\bash.exe` | `bash --login -i` | `PROMPT_COMMAND` in the environment |

**The equivalent of `config/bashrc.snippet`** is deliberately not a change to the user's profile:

- **Environment variables** are injected by the spawn, for every shell: the `GHOSTDEV_*` variables, `PATH` with the launcher folder first, `COLORTERM`, `TERM_PROGRAM=ghostdev`.
- **A few lines of init** are passed on the command line. For PowerShell they are inline (`-EncodedCommand`), so the execution policy, which blocks script files by default on Windows PowerShell 5.1, does not apply and no file is dot-sourced. They set UTF-8 output, and wrap the existing `prompt` function so that it also emits the current directory as an escape sequence, which is how the host learns `cwd`. The user's own `$PROFILE` loads as usual, before this.
- Nothing else from the snippet carries over: history sharing, colours and completion are PSReadLine's own business. `GHOSTDEV_SHELL_INIT=off` skips the init.

`GHOSTDEV_DEFAULT_SHELL` (`auto`, a registry id, or an absolute path) selects the default; `GET /api/shells` lists what was found so the UI can offer the others.

### 6.3 Processes and signals

| Assumption | Where | On Windows |
|---|---|---|
| Kill a whole process group | `exec.js`, `git/run.js`, `checks/runner.js`, `bin/ghostdev-statusline` | One helper, `killTree(child, {grace})`: process groups on POSIX, `taskkill /T /F` on Windows. There is no polite `SIGTERM` for console programs; a git command stopped at its time limit may leave `index.lock` behind, which the helper's caller clears when it is its own |
| `SIGTERM`/`SIGINT` stop the server and flush state | `server/index.js` | They never arrive on Windows. The app asks the host to stop over its IPC channel and waits; closing that channel means the same |
| Programs are files with the execute bit | `exec.js` `which`, a second `which` in `modules/git/run.js` | One `which`: `path.delimiter`, `PATHEXT` |
| A program can be spawned directly | everywhere | Tools installed by npm are `.cmd` shims, which Node refuses to spawn without a shell. `spawnCommand()` runs `.exe` directly and `.cmd`/`.bat` through `cmd /d /s /c` with strict escaping, and refuses arguments it cannot escape safely. An agent's first prompt is an argument today: when the agent is a shim, the prompt is typed into the session after start instead (risk R2) |
| User-written commands run in bash | project setup, checks | `commandShell`: the default session shell. A project's commands are therefore not portable between a Linux and a Windows host (D8) |
| `/proc` | `procs.js`, `stats.js`, `preview/ports.js` | Claude detection: image names of the processes attached to the session's console (`claude.exe`); a Claude run through `node.exe` in a hand-opened shell is not recognised. Stats: `os` and `fs.statfs`. Ports: `netstat -ano`; previews stay off on Windows in the first release |
| Root reading another user's tmux (`GHOSTDEV_TMUX_USER`, `runuser`) | `config.js`, `tmux.js` | Does not apply |

### 6.4 Paths, files, git

| Assumption | Where | On Windows |
|---|---|---|
| `/` is the only separator | `paths.js` `cleanRel` (`path.posix`) | A relative path containing `\` would be treated as one name by the cleaner and as several by the file system. Reject `\`, `:` (drives and alternate data streams), reserved device names and trailing dots or spaces. The real-path check stays as the second line of defence |
| Paths compare byte for byte | `paths.js` `inside` | Case-insensitive comparison, drive letter included |
| `:` separates `PATH` | `agent-access.js`, `exec.js` | `path.delimiter` |
| Fixed locations | `/usr/local/bin/...` in `agent-access.js`, `hook-settings.js`, `git/ai.js`; `$HOME` | Resolved from the app's resources and `os.homedir()` |
| Modes 0600/0700 keep the state private | `store.js`, `launch.js`, `hook-settings.js` | Ignored by Windows. The state directory sits in the user's profile, whose inherited permissions already exclude other users. No ACL code is added; `docs/SECURITY.md` says so |
| Rename replaces a file atomically | `store.js`, `fsapi.js`, the `exit` file | Fails now and then when antivirus or the indexer holds the target. One `renameRetry` helper |
| Symlinks can be created | `worktreeinclude.js` | Needs Developer Mode or admin. Fall back to copying the file and say so in the workspace's notice |
| State in `~/.ghostdev` | `config.js` | `%USERPROFILE%\.ghostdev`: short, and inside the default files root, which the worktree rule needs |
| git behaves the same | `lib/git.js`, `modules/git/*`, `worktree.js` | Worktrees work. Add `core.longpaths=true` to ghostdev's git calls. `/dev/null` as an argument (`git/diff.js`, `git/repo.js`, `checkpoints/store.js`) must be verified or replaced. Git for Windows is a prerequisite, not bundled (D6) |
| Line endings | scripts in `bin/`, `*.sh` | A `.gitattributes` keeps them LF |

Not ported in the first release: previews, the Telegram bridge, the Proxmox stats provider, `install/`, Docker.

## 7. Dependencies: where `node-pty` lives

`server/` and `web/` keep zero dependencies. All third-party code belongs to the `desktop/` package, with a lockfile:

| Package | Why | Shipped |
|---|---|---|
| `node-pty` (native) | ConPTY | Yes, built for the bundled Node |
| `@xterm/headless`, `@xterm/addon-serialize` | Screen model and replay | Yes |
| `ws` | Terminal websocket | Yes |
| `@xterm/xterm`, `@xterm/addon-fit` | The terminal page | Yes, as static files |
| `electron-updater` | Update | Yes |
| `electron`, `electron-builder` | Shell and packaging | Build only |
| `node.exe` (official build, version and checksum pinned) | Runs the host and the launchers | Yes |

The server never `require`s any of these: the host passes the backend in (`createServer({ terminal })`). A Linux install from this repository is byte for byte free of them.

Because the host runs on the bundled Node and not inside Electron, the native module is built for Node's stable ABI and needs no rebuild per Electron version.

## 8. The desktop shell, briefly

- The window loads loopback content only. It is still treated as untrusted, because it renders agent output: `contextIsolation`, `sandbox`, no Node integration, a preload that exposes `window.ghostdevShell` (`openExternal`, `download`, `setAttention`, `focus`, `onOpen`) and nothing else, every message checked in the main process for top frame and origin. Navigation away from the loopback origin is denied; new windows go to the system browser.
- Tray icon with the count of sessions waiting, taskbar overlay, single instance, optional start at sign-in (hidden in the tray), optional global shortcut, `ghostdev://open?workspace=…&session=…` links with validated names only.
- A first-run check: Windows build, Git for Windows, which shells and agents were found.
- **Packaging:** NSIS, per user, x64, built by `electron-builder` on `windows-latest`; update through `electron-updater` from this repository's GitHub releases. MSI suits managed fleets and has no built-in update path here; MSIX requires signing and aims at the Store. Neither is needed now.
- **Signing** is the owner's decision (D3). Unsigned builds work but trigger SmartScreen on every install, and the update channel is then only as trustworthy as the GitHub repository.

## 9. Phases

Each phase leaves both platforms working and ends with checks that can be run. "Linux" means runnable in an environment like the one this note was written in, once dependencies may be installed.

| # | Phase | Verifiable on | Done when |
|---|---|---|---|
| 0 | **Spike on a Windows machine** (2–3 days, throwaway code): Claude Code under ConPTY from Node with PowerShell, in a browser tab | Windows only | The list in section 12 marked "spike" is answered in writing. Any "no" reopens the design before more is built |
| 1 | **Seams in `server/`**, no behaviour change: backend injection, `panePids`, process inspector, `killTree`, one `which`, `spawnCommand`, `commandShell`, path rules, `ghostdev-hook`, the contract suite against tmux | Linux, fully | `cd server && npm test` passes including the contract suite; Windows-only branches are covered by unit tests that inject `path.win32` and fake process tables; a native Linux install behaves as before |
| 2 | **Gateway, terminal page, pty backend, Node launcher, on Linux.** `node desktop/host/main.js` gives a complete ghostdev without tmux, ttyd or nginx | Linux, fully (node-pty supports Linux) | Contract suite passes against the pty backend; in a browser at `127.0.0.1`: create a workspace with the fake agent and with Claude Code, type, paste, resize, reload the page and get the screen back, receive a hook state change, have a crew message delivered; requests without the cookie or with a foreign `Host` are refused |
| 3 | **The host on Windows**: shells, launchers, process inspector, stats, path and git checks | Windows CI for the automated part; a Windows machine for agents | On `windows-latest`: server tests that do not need tmux, the contract suite on ConPTY for `pwsh`, `powershell`, `cmd` and Git Bash, launcher tests with an `.exe` and a `.cmd` fake agent. By hand: Claude Code in a workspace reports its states, a check runs, a worktree is created and removed |
| 4 | **Electron shell and installer** | Linux for the shell logic; Windows for install, tray, toasts, update | Install without admin; close the window and reopen with sessions intact; Quit warns about running agents; update from N to N+1; the renderer has no `require` and only the documented bridge |
| 5 | **Beta hardening**: screen fixtures from Windows for `detect.js` and `typing-guard.js`, previews, signing, user documentation, a manual test list per release | Windows | The owner's own daily use for two weeks without a blocker |

Not planned: a detached session host, macOS and Linux packages of the same host, connecting the app to a remote server.

## 10. Consequences and risks

Consequences:

- **Two terminal backends, permanently.** Every feature that touches sessions is tested on both. The contract suite is the control; without it the backends will drift.
- Windows sessions do not survive quitting or updating the app. Linux sessions still survive a server restart.
- `server/` gains platform branches, concentrated in `exec.js`, `paths.js`, `shells.js`, `procs.js`, `stats.js`, and stays dependency-free.
- The repository gets its first package with dependencies, its first CI, and a release pipeline that includes a pinned Node binary and a native module.
- Linux benefits from part of the work: no `curl` requirement, a host check and an optional gateway that can run ghostdev without nginx for development.
- The Windows instance is local-only; reaching it from a phone needs a later decision about authentication.
- Someone has to release when Electron, Node or node-pty publish security fixes.

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | ConPTY differs from a Unix pty in ways that matter: it re-renders output, older builds drop escape sequences such as OSC 52 (clipboard) or mouse reports, resizing reflows differently | High | Copy from Claude Code fails; screen captures differ from tmux's | Phase 0; require a recent Windows 10/11 build; ship a newer ConPTY with node-pty if it allows |
| R2 | `.cmd` shims and cmd's quoting rules: an argument with `%`, `"` or a newline cannot be passed safely | High | Agents installed through npm fail to start with a prompt, or worse, a prompt is interpreted | `spawnCommand` refuses what it cannot escape; prompts go in by typing; tests with hostile strings |
| R3 | `detect.js` and `typing-guard.js` read Claude Code's screen (`❯`, box rules). On Windows the glyphs or layout may differ; if the input box is not recognised, messages between agents are never delivered | Medium | Crews stall on Windows | Hooks carry most states; record Windows screens as fixtures in phase 3 and 5 |
| R4 | How Claude Code on Windows runs `command` hooks and the status line (which shell, which quoting), and whether it needs Git Bash | Medium | No state reporting at session start; status line missing | Bare-name commands that mean the same in every shell; phase 0 |
| R5 | Antivirus and the indexer: slow process creation, files held open, the bundled `node.exe` or the unsigned app flagged | Medium | Flaky state writes, slow terminals, blocked install | `renameRetry`; signing; documented exclusions |
| R6 | Sessions lost on update or crash surprise users used to tmux | Medium | Lost agent work in progress | Update only on quit or confirmation; resume commands; D2 |
| R7 | The path rules for Windows are subtle (case, `\`, streams, short names, junctions) and the file panel is exposed to whatever the UI sends | Medium | Reading or writing outside the files root | Reject at the cleaner, verify by real path, a dedicated test file run on Windows CI |
| R8 | Native module and bundled Node in the supply chain | Low | Compromised build | Lockfile, pinned checksums, CI with read-only permissions except on release |
| R9 | Scope: this is most of the backend on a second platform | High | Months of work; v3 features in progress slow down | Phases 1 and 2 are useful on Linux by themselves; stop points after 0 and 2 |

## 11. Decisions for the product owner

| # | Decision | Recommendation | Costly to reverse |
|---|---|---|---|
| D1 | Shell: Electron, Tauri, or a tray launcher that opens the browser | Electron | **Yes** |
| D2 | Is "sessions survive closing the window, not quitting or updating the app" enough for the first release? | Yes; a detached host later if users need it | **Yes** if no: it changes the process design |
| D3 | Code signing: none, Azure Trusted Signing, an OV/EV certificate, SignPath; under whose name | Unsigned for the owner's own use; signed before anyone else installs it | Publisher name: **yes** |
| D4 | Updates: automatic from GitHub releases; never while agents run without asking | As stated | No |
| D5 | Ship `node.exe` inside the app (about 30 MB more to download) | Yes. The alternatives are requiring Node to be installed, or turning on Electron's run-as-Node switch | No |
| D6 | Git for Windows: prerequisite with a first-run check, or bundled | Prerequisite | No |
| D7 | Identity fixed at first release: app id `dev.ghostdev.desktop`, name, `ghostdev://`, state in `%USERPROFILE%\.ghostdev` | As listed | **Yes** |
| D8 | Which shell runs a project's setup and check commands on Windows | The default session shell (PowerShell). Accept that such commands are per-platform | Medium: projects will be written against it |
| D9 | Left out of the first Windows release: previews, Telegram bridge, Proxmox stats | Agree | No |
| D10 | Supported Windows: 10 22H2 and 11, x64 | As stated; arm64 later | No |
| D11 | Should Linux later move to the same pty backend and drop tmux, ttyd and nginx? | Not now. Revisit when the pty backend has a detached host | **Yes** |
| D12 | The Windows instance is reachable from the same machine only | Agree for the first release | No |
| D13 | Telemetry and crash reports | None | No |
| D14 | Who releases, and how soon, after security fixes in Electron, Node or node-pty | Owner; within two weeks | n/a |

## 12. Assumptions that were not verified

Marked **spike** when phase 0 must answer them before building.

1. **spike** Claude Code runs correctly in a ConPTY hosted by `node-pty` with PowerShell as parent, and its screen there matches what `detect.js` expects (`❯`, rules, spinner lines).
2. **spike** How Claude Code on Windows executes `type: "command"` hooks and the status line command: through which shell, and whether a bare command name on `PATH` resolves to a `.cmd` file. Whether Claude Code on Windows requires Git Bash.
3. **spike** OSC 52 and bracketed paste pass through ConPTY on the supported Windows builds; `Shift+Enter` as `ESC CR` reaches Claude Code.
4. **spike** `node-pty` on Windows: availability of prebuilt binaries, the option to ship its own ConPTY, access to the list of processes attached to a console, and what happens to child processes when the host dies.
5. **spike** Node refuses to spawn `.cmd` files without a shell (the 2024 security change) in the pinned version, and the escaping rules planned for `cmd /d /s /c` hold.
6. That `@xterm/headless` with the serialize add-on reproduces a screen closely enough for replay, and that reading cell attributes from its buffer gives what `typing-guard.js` needs.
7. That the terminal page can satisfy `frames.js`, `patches.js` and `keybar.js` without changes to them. Read from the code; not run.
8. That xterm.js works under the CSP planned for `/tty/`, or which relaxation it needs for styles.
9. PowerShell: that `-NoExit -EncodedCommand` runs after the user's profile in both 5.1 and 7, is not subject to the execution policy, and that wrapping `prompt` this way coexists with prompt themes.
10. Git for Windows: handling of `/dev/null` arguments, `core.longpaths`, worktrees under a profile path with spaces.
11. `taskkill /T /F` as a tree kill for consoles created by ConPTY; `netstat -ano` output format across Windows languages.
12. That rename-over-existing fails intermittently under antivirus as described, and that a short retry is enough.
13. Electron specifics: toast notifications need an installed build with the app id; `session.cookies.set` before first load works for a loopback origin; fuse names in the pinned electron-builder.
14. Sizes (installer, `node.exe`), memory per session (one headless terminal with 50 000 lines of scrollback each), and effort. Orders of magnitude, not measurements.
15. Code-signing prices, conditions and SmartScreen behaviour: check on the day of deciding.
16. Current versions of Electron, Node, node-pty, xterm.js and electron-builder. None is pinned here on purpose.
17. Which of the 52 server test files can run on Windows unchanged. Nine mention tmux; the rest were not audited one by one.
