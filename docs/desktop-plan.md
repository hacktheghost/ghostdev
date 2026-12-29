# Desktop app: implementation plan

Tasks for [ADR 0001](adr/0001-desktop-app.md): a Windows desktop app with a native backend (ConPTY, PowerShell by default), with Linux staying on tmux. Read the ADR first; this file says what to build and in which order.

Phases 1 and 2 are specified task by task: they can start now and be verified on Linux. Phases 3 and 4 are specified at the level of interfaces and checks, because phase 0 (a spike on a real Windows machine) may change details in them.

Nothing here was run. Names of third-party APIs (node-pty, xterm.js, Electron, PowerShell flags) are from memory of their documentation; check each against the version you pin.

## 0. Ground rules

- `server/` keeps **zero dependencies**; `web/` keeps **no build step**. Third-party code is required only from `desktop/`.
- Linux behaviour does not change in phases 1 and 2. After every task `cd server && npm test` passes on Linux.
- A Windows branch in `server/` is written as a pure function that takes the platform (or `path` module) as an argument wherever possible, so it is unit-tested on Linux with `path.win32` and fake inputs. `process.platform` is read in one place per module.
- New environment variables are documented in `docs/configuration.md` and `.env.example` in the task that adds them.

## 1. Layout of new files

```
server/lib/
  terminal.js          names, key table, paste filter, the TerminalBackend contract (JSDoc)
  shells.js            shell registry, commandShell(), launcherArgv()
  inspector.js         ProcessInspector: /proc implementation, Windows implementation
  gateway.js           static files, /api, /tty, access checks
  run-agent.js         Node launcher (same launch directory as run-agent.sh)
server/test/
  terminal-contract.js the contract suite, exported as a function
  terminal-tmux.test.js
  gateway.test.js  shells.test.js  exec-win.test.js  paths-win.test.js  run-agent.test.js  inspector.test.js
bin/
  ghostdev-hook        Node; posts a hook event read from stdin
web/term/
  index.html  term.js  term.css
desktop/
  package.json  package-lock.json  .gitignore  electron-builder.yml
  host/
    main.js            starts createServer({ terminal, inspector }) with the gateway
    pty/backend.js     TerminalBackend on node-pty
    pty/session.js     one session: pty + headless terminal + clients
    pty/screen.js      plain and styled capture, replay
    pty/attach.js      websocket endpoint (ttyd-compatible subset)
    win/launchers/     ghostdev.cmd, ghostdev (sh), and the same for -hook and -statusline
  app/                 Electron: main.js, window.js, tray.js, preload.js, updater.js, prereq.js, …
  test/
.gitattributes         LF for bin/*, *.sh, launchers
.github/workflows/ci.yml
```

## 2. Phase 0: spike on Windows

Throwaway code on a Windows 11 machine: a 100-line Node script with `node-pty` and `ws`, a static page with xterm.js. No ghostdev code. Answer in writing, in the pull request that starts phase 3:

1. Does Claude Code start under ConPTY with `pwsh` as parent, and with `powershell.exe`? Save its screen (input box, permission dialog, question dialog, spinner) as text files: they become fixtures.
2. With a `--settings` file whose `SessionStart` hook is `{ "type": "command", "command": "ghostdev-hook test" }` and a `ghostdev-hook.cmd` on `PATH`: does it run? Through which shell? Same question for `statusLine`.
3. Copy from Claude Code (OSC 52) reaches the page? Bracketed paste? `Shift+Enter` sent as `ESC CR`?
4. `node-pty`: installs from a prebuilt binary or compiles? Can it list the process ids attached to the console? What happens to the shell and its children when the Node process is killed?
5. `child_process.spawn('claude.cmd', […])` without a shell: error or not? With `cmd /d /s /c`: which characters in an argument break it?
6. `Ctrl+C` in the terminal interrupts the agent and not a Node parent that ignores `SIGINT`?
7. Resize the page: does the screen stay coherent?

Stop and go back to the ADR if 1 or 2 is "no".

## 3. Phase 1: seams in `server/` (Linux only, no behaviour change)

### T1.1 `terminal.js` and backend injection

- Create `server/lib/terminal.js` exporting `SESS_RE`, `checkName(s)`, `SEND_KEYS` (the `Set`), `PASTE_UNSAFE`, `stripAnsi`. Move them out of `tmux.js`; `tmux.js` imports them and keeps exporting `checkName` and `SESS_RE` so `sessions.js` and the tests do not change yet.
- Document the contract there as JSDoc typedefs: `TerminalBackend`, `Session`, `Pane`, `AttachOptions`, `Attachment`, exactly as in ADR section 4.1.
- `server/lib/tmux.js`: add `kind: 'tmux'` and

  ```js
  // session name -> pids of its panes
  async panePids() -> Map<string, number[]>     // tmux list-panes -a -F '#{session_name}|#{pane_pid}'
  ```
- `server/lib/app.js`: `const tmux = options.terminal ? options.terminal(cfg) : createTmux(cfg);`. Keep the variable name in this task; rename to `terminal` across `app.js`, `sessions.js`, `launch.js`, `workspaces.js`, `provision.js` in a separate commit that changes nothing else.
- `server/modules/preview.js`: replace the direct `app.exec('tmux', …)` at line 32 with the backend's `panePids()`. The module receives the backend through the object `loadModules` already passes (`server/lib/app.js`): add `terminal` to it.

Check: `npm test`; `grep -rn "'tmux'" server/lib server/modules` finds only `server/lib/tmux.js`.

### T1.2 Contract suite

`server/test/terminal-contract.js` exports `runContract(label, { make, shellArgv, supports })`:

- `make()` returns `{ backend, cleanup }` on an isolated instance (tmux: a private socket through `GHOSTDEV_TMUX_SOCKET`).
- `shellArgv` is a two-or-more element command that gives an interactive prompt (`['bash', '--norc', '-i']` on Linux).
- `supports` flags what a backend lacks: `{ copyMode, rename }`.

Cases, each a `node:test` test:

| # | Case |
|---|---|
| 1 | `list()` is empty; `has('x')` false; `peek`, `kill`, `send` on a missing name reject with status 404 and code `session.notFound` |
| 2 | `newSession` returns a pane id; `list()` shows the session with one pane, that id, a numeric pid string, `size` `"200x50"`, `created` within 5 s of now (seconds) |
| 3 | A second `newSession` with the same name rejects (409 or the backend's duplicate error mapped to it) |
| 4 | `send({ s, text: 'echo gd-$((40+2))', enter: true })`, then `capture(pane)` contains `gd-42` within 3 s; `outputAt` and `activity` advanced |
| 5 | `captureMany([pane, '%missing'])` has the pane and omits the missing id |
| 6 | `captureStyled` of `printf '\033[2mdim\033[0m \033[7minv\033[0m plain'` contains SGR 2 before `dim` and SGR 7 before `inv`; feeding it to `typing-guard`'s `solidText` gives ` plain` |
| 7 | `send` with multi-line `text` and a program that enabled bracketed paste (a small Node script in `server/test/`) arrives as one paste, with control characters removed |
| 8 | `send({ keys: ['C-c'] })` interrupts `sleep 30`; an unknown key rejects with `session.badKey`; text over 4096 characters rejects with `session.badText` |
| 9 | `typeInto(pane, 'echo typed')` returns true and the line runs |
| 10 | `peek(name, 5)` returns at most 5 lines, the last non-empty |
| 11 | `rename` to a free name works and `list()` shows it; to a taken name rejects 409 `session.exists` |
| 12 | `kill` removes it from `list()`; the process is gone |
| 13 | `panePids()` maps the name to an array containing the pane's pid |
| 14 | `newSession` passes `cwd` and `env`: a session started with `{ env: { GD_T: 'x' } }` prints `x` for `echo $GD_T` |
| 15 | When the session's process exits by itself, the session leaves `list()` |

`server/test/terminal-tmux.test.js` runs it for tmux. Check: it passes on Linux.

### T1.3 `exec.js`: one `which`, tree kill, shims, delimiter

```js
// Absolute path of a command or null. win32: tries PATHEXT, compares without case.
which(command, pathVar, { platform = process.platform, pathExt = process.env.PATHEXT, isFile = isExecutable } = {}) -> Promise<string|null>

// End a child and everything it started.
// posix: SIGTERM to the group, SIGKILL after grace. win32: taskkill /pid N /T /F (no grace).
killTree(child, { grace = 0, platform } = {}) -> void

// How to spawn `file` with `args`.
// posix, or a .exe/.com on win32: { file, args, options: {} }
// .cmd/.bat on win32: { file: ComSpec, args: ['/d', '/s', '/c', line], options: { windowsVerbatimArguments: true } }
// Throws Error code 'EARGUNSAFE' when an argument contains a character that cannot be escaped
// for cmd: % " \r \n, or any control character.
spawnPlan(file, args, { platform = process.platform, comspec = process.env.ComSpec } = {}) -> { file, args, options }
```

- `run()` uses `spawnPlan` and `killTree`; on win32 it does not pass `detached: true` (that opens a console window) but `windowsHide: true`.
- Replace `split(':')` with `P.delimiter` in `which`, `pathResolver` and `server/lib/agent-access.js` `agentEnv`.
- `pathResolver`: on win32 skip the login-shell probe; return `cfg.env.PATH` followed by `%USERPROFILE%\.local\bin`, `%APPDATA%\npm`, `%LOCALAPPDATA%\Programs\claude` when they exist. (Refreshing from the registry is phase 3.)
- `server/modules/git/run.js` and `server/modules/checks/runner.js`: use `killTree`; `git/run.js` drops its own `which` for the shared one.
- `bin/ghostdev-statusline` is self-contained on purpose: copy the two small rules into it (`/bin/sh -c` on POSIX, `cmd /d /s /c` on win32; `taskkill` on win32) rather than importing from `server/`.

Check: `server/test/exec-win.test.js` covers `which` with `PATHEXT=.COM;.EXE;.CMD` and a fake `isFile`; `spawnPlan` for `.exe`, `.cmd`, and each refused character; `killTree` with a fake `child` and an injected `spawn` to assert the `taskkill` arguments. Existing tests pass.

### T1.4 `paths.js` for Windows

```js
cleanRel(rel, { platform = process.platform } = {})
// win32 additionally throws 400 fs.badPath when rel contains "\" or ":" ,
// when a segment is a device name (CON, PRN, AUX, NUL, COM1-9, LPT1-9, with or without extension),
// or ends in "." or " ".
inside(root, abs, { platform = process.platform, sep = P.sep } = {})
// win32: compares lower-cased, after normalising the drive letter.
safeName(n, { platform } = {})          // same extra rules as a single segment
```

`resolveIn` keeps verifying the real path. `server/lib/store.js`, `server/lib/fsapi.js` and `run-agent.js` use a new `renameRetry(from, to)` in `server/lib/util.js`: on `EPERM`, `EBUSY` or `EACCES`, retry up to 10 times over about one second on win32; a single attempt elsewhere.

Check: `server/test/paths-win.test.js` with `path.win32`: `..\..\x`, `a/..\b`, `C:x`, `file.txt:stream`, `nul`, `NUL.txt`, `dir./x`, `Root\Sub` inside `root\`, `c:\Users\X` inside `C:\Users\x`.

### T1.5 `shells.js`

```js
// Pure: which shells exist, from an injected lookup.
detectShells({ platform, env, which, exists }) -> Promise<Shell[]>
type Shell = { id: 'bash'|'zsh'|'pwsh'|'powershell'|'cmd'|'gitbash'|'custom', name: string, file: string }

defaultShell(shells, setting /* GHOSTDEV_DEFAULT_SHELL: 'auto' | id | absolute path */) -> Shell
//   auto: win32 pwsh, else powershell; posix $SHELL if bash or zsh, else bash

interactiveArgv(shell, { init = true }) -> string[]      // what a loose session runs
//   pwsh, powershell: [file, '-NoLogo', '-NoExit', '-EncodedCommand', base64utf16le(PS_INIT)]   (without init: [file, '-NoLogo'])
//   cmd:              [file, '/d', '/k', CMD_INIT]
//   gitbash:          [file, '--login', '-i']
//   bash, zsh:        [file, '-l']

shellEnv(shell) -> Record<string,string>                 // extra variables: gitbash gets PROMPT_COMMAND, CHERE_INVOKING=1

commandShell(shell, text) -> string[]                    // runs user-written text, exit status preserved
//   bash, zsh, gitbash: [file, '-c', text]
//   pwsh, powershell:   [file, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', base64utf16le(text + '\nexit $LASTEXITCODE')]
//   cmd:                [file, '/d', '/s', '/c', text]

launcherArgv(dir, { platform, node = process.execPath }) -> string[]
//   posix: ['bash', '-l', run-agent.sh, dir]     unless GHOSTDEV_LAUNCHER=node
//   win32, or forced: [node, run-agent.js, dir]
```

`PS_INIT` (kept short, in this file, with a comment per line):

```powershell
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$__gd = $function:prompt
function prompt { "$([char]27)]9;9;`"$($PWD.ProviderPath)`"$([char]27)\" + (& $__gd) }
```

`CMD_INIT`: `chcp 65001>nul & prompt $E]9;9;$P$E\$P$G`. The pty backend parses `OSC 9;9;"<path>"` (and `OSC 7` from bash) to learn `cwd`.

- `server/lib/launch.js` calls `launcherArgv(dir)` instead of the literal.
- `server/modules/checks/runner.js` on POSIX keeps its exact command (`bash -l -c 'export PATH…'`); on win32 uses `commandShell`.
- Route `GET /shells` in `server/lib/routes.js` returns `{ shells: [{ id, name }], default: id }`.
- Setting `GHOSTDEV_SHELL_INIT=off` makes `interactiveArgv` use `init: false`.

Check: `server/test/shells.test.js` with fake lookups for each platform; the encoded command decodes back to the text; `launcherArgv` on Linux equals today's array.

### T1.6 `inspector.js`

- Move the `/proc` walk of `server/lib/procs.js` and the port scan of `server/modules/preview/ports.js` behind `createInspector({ platform })` returning `{ hasClaude(pane), prune(pids), listeningPorts(pids, { exclude }) }`. `procs.js` keeps `isClaudeArgv` and re-exports for `server/index.js`.
- `createSessions` receives `inspector` from `app.js` instead of calling `createClaudeDetector()`. `createApp` accepts `options.inspector`.
- The win32 implementation in this phase: `hasClaude` returns `pane.cmd === 'claude.exe' || pane.cmd === 'claude'`; `listeningPorts` rejects with `HttpError(501, …, { code: 'preview.unsupported' })`.

Check: existing tests; `inspector.test.js` for the win32 stub.

### T1.7 `bin/ghostdev-hook` replaces the curl hook

```
ghostdev-hook <session>            posix form also accepts: ghostdev-hook --meta <file>
```

Reads the event JSON on stdin (1 MiB cap), finds `<state dir>/hooks/<session>.hook.json` (`{ url, token }`; state dir from `GHOSTDEV_STATE_DIR` or `~/.ghostdev`), posts with `X-Ghostdev-Hook`, 3 s timeout, always exits 0 and prints nothing.

`server/lib/hook-settings.js`:

- writes `<session>.hook.json` instead of `<session>.curl`;
- `SessionStart` command: on POSIX `'<node>' '<bin/ghostdev-hook>' --meta '<file>'` (absolute paths, existing `shellQuote`); on win32 the bare form `ghostdev-hook <session>`, and likewise `ghostdev-statusline <session>` for the status line (the wrapper then resolves `<session>.statusline.json` in the state dir). Session names match `SESS_RE`, so they need no quoting anywhere;
- `GHOSTDEV_STATE_DIR` is added to the session environment in `agentEnv` so the bare forms find the files.

Check: the hook tests in `server/test/` pass with the new command; `install/install.sh` and the `Dockerfile` copy `bin/` already, so the new file ships (verify with `bash install/test/install.test.sh`). `curl` can be removed from the documented requirements.

### T1.8 `stats.js`, `config.js`, git arguments

- `stats.js`: when `/proc` files are unreadable, use `os.cpus()` deltas, `os.totalmem()`/`os.freemem()`, `os.uptime()`, `fs.promises.statfs`; omit load average on win32.
- `config.js`: `canLaunch` is true when `process.getuid` is undefined (it already is by the expression; add a test). State directory default unchanged (`os.homedir()/.ghostdev`).
- Replace `/dev/null` in `server/modules/git/diff.js:80`, `git/repo.js:100` and `checkpoints/store.js:114` only if phase 0 shows Git for Windows rejects it; otherwise add a Windows CI test that pins the behaviour. `git/repo.js` adds `core.longpaths=true` to its `-c` list on win32.
- `server/lib/worktreeinclude.js`: on `EPERM` from `fsp.symlink`, copy the target when it is a file, skip when it is a directory, and return the list of entries handled that way so the workspace notice can name them.
- `.gitattributes`: `bin/* text eol=lf`, `*.sh text eol=lf`, `desktop/host/win/launchers/* text eol=lf` except `*.cmd text eol=crlf`.

Check: `npm test`.

**End of phase 1.** A native Linux install from this branch behaves as before; the only visible differences are `GET /api/shells` and no `curl` in hooks.

## 4. Phase 2: gateway, terminal page, pty backend (on Linux)

### T2.1 `gateway.js`

```js
createGateway({ cfg, dispatch, terminal, webRoot, termRoot, vendorRoot, secret }) -> {
  handle(req, res): Promise<void>,
  upgrade(req, socket, head): void
}
```

`server/index.js` `createServer(options)`: when `options.webRoot` (or `GHOSTDEV_WEB_ROOT`) is set, requests go to `gateway.handle` and `server.on('upgrade', gateway.upgrade)`; otherwise exactly as today.

Request handling, in this order:

1. `Host` not one of `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` → 421, empty body.
2. `/api/healthz` → router.
3. Path under `/agent/` or `/hooks/` → router, URL unchanged (they carry their own tokens).
4. If `secret` is set and the cookie `gd_local` does not equal it (constant-time) → 401 `{ error, code: 'gateway.auth' }`.
5. `/api/...` → strip `/api`, router.
6. `/tty/` and `/tty/index.html` → `termRoot/index.html`; `/tty/<file>` → `termRoot`; `/tty/vendor/<file>` → `vendorRoot`; `/tty/ws` without upgrade → 426.
7. Otherwise a file under `webRoot` (resolved, must stay inside; `GET`/`HEAD` only). A path with an extension that does not exist → 404; without one → `index.html`.

Headers: the CSP string of `install/nginx-ghostdev.conf.tmpl` for `webRoot` responses; for `/tty/` `default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'self'`; `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` on all. `Cache-Control: no-cache` with `ETag` (size and mtime) for html, js, css, json, webmanifest; 30 days for `/assets/` and `/icons/`; 7 days for other images. Content types from a fixed table; unknown → `application/octet-stream`.

`upgrade`: checks 1 and 4, path must be `/tty/ws`, `Origin` host must equal `Host`, `arg` must pass `checkName`; then `terminal.upgrade(req, socket, head, { name, shell })`. Any failure: write the status line and destroy the socket. If the backend has no `upgrade`, 501.

Check: `server/test/gateway.test.js` with a temporary web root and a fake backend: each rule above, path traversal attempts (`/..%2f`, `/%2e%2e/`, encoded backslash), `HEAD`, a 304 on `If-None-Match`, cookie missing and wrong, foreign `Host`, API calls through `/api` reaching a real `createServer`.

### T2.2 `run-agent.js`

Same launch directory as `writeLaunchDir` produces (`cwd`, `label`, `env/*`, `argv/*`, optional `stdin`, `setup`). Steps:

1. Delete the secret variables (`SECRET_ENV` of `exec.js`), load `env/*` into `process.env`, add loopback to `NO_PROXY` when a proxy is set.
2. `chdir(cwd)`, else the home directory.
3. Ignore `SIGINT` and `SIGQUIT`/`SIGBREAK` for the lifetime of the launcher.
4. `setup`, if present: print the dim notice, run `commandShell(shell, setup)` with `stdio: 'inherit'`; write `setup-exit`; on non-zero print the message and go to step 7.
5. No `argv`: go to step 7.
6. Agent: `spawnPlan(which(argv[0]), argv.slice(1))` with `stdio: [stdinFile || 'inherit', 'inherit', 'inherit']`; wait; exit status is the code, or `128 + signal number`; write `exit` (temporary file, `renameRetry`). Non-zero: print `[ghostdev] <label> exited with status <n>`. `EARGUNSAFE` or a missing program: print the reason, write `exit` 127.
7. Shell: spawn `interactiveArgv(defaultShell)` with `stdio: 'inherit'` and `shellEnv`; exit with its status.

The shell and the platform come from `GHOSTDEV_DEFAULT_SHELL` and the environment, read by the launcher itself, so it has no arguments beyond `dir`.

Differences from `run-agent.sh`, accepted: the launcher stays alive as the shell's parent (no `exec` in Node); no `Ctrl+Z` handling.

Check: `server/test/run-agent.test.js` runs it under the tmux backend with `GHOSTDEV_LAUNCHER=node` and `server/test/fake-agent.js`: exit 0, exit 3, setup failure, prompt from `stdin`, `Ctrl+C` (`send({ keys: ['C-c'] })`) ends the agent and leaves a shell, a program that does not exist.

### T2.3 `desktop/` package and the pty backend

`desktop/package.json`: dependencies `node-pty`, `@xterm/headless`, `@xterm/addon-serialize`, `@xterm/xterm`, `@xterm/addon-fit`, `ws`; scripts `host` (`node host/main.js`), `test` (`node --test test/`). Exact versions, lockfile committed. Electron is added in phase 4.

`host/pty/session.js`:

```js
createSession({ name, argv, cwd, env, cols = 200, rows = 50, scrollback = 50000, pty /* node-pty */, Terminal })
-> {
  name, paneId /* '%'+n */, pid, created /* ms */, lastOutput /* ms */, cwd /* updated by OSC 9;9 and OSC 7 */, cmd,
  clients: Set, size(): 'CxR',
  write(data), resize(cols, rows),
  attach(client): { replay },      // client: { send(chunk), close(code) }
  detach(client), kill(), onExit(fn)
}
```

- Output is written to the headless terminal first, then to clients. A client more than 8 MiB behind is closed (code 4008) and can re-attach to get a replay.
- `resize`: last caller wins; resizes pty and headless terminal.

`host/pty/screen.js`: `plain(term)` (visible rows, right-trimmed, joined with `\n`, like `capture-pane -p`), `styled(term)` (same with SGR for bold 1, dim 2, italic 3, underline 4, inverse 7 and colours, reset at each line end), `tail(term, n)` (with scrollback), `replay(term)` (serialize add-on, scrollback included, followed by the modes that matter: bracketed paste, application cursor, mouse tracking, alternate screen).

`host/pty/backend.js`: `createPtyBackend(cfg, { pty, platform })` implementing `TerminalBackend` with `kind: 'pty'`:

- `list()` builds `Session` objects: `windows: 1`, `attached: clients.size > 0`, seconds for `created`/`activity`/`outputAt`.
- `send`, `typeInto`: key table to bytes (`Enter` `\r`, `Escape` `\x1b`, `Tab` `\t`, `BTab` `\x1b[Z`, `Space`, `BSpace` `\x7f`, arrows `\x1b[A…D` or `\x1bOA…D` in application-cursor mode, `Home`, `End`, `PPage` `\x1b[5~`, `NPage` `\x1b[6~`, `DC` `\x1b[3~`, `C-x` as the control byte); paste as `\x1b[200~…\x1b[201~` when the headless terminal reports bracketed-paste mode, else lines joined with `\r`; the same 120 ms and 150/400 ms pauses before Enter as `tmux.js`.
- `rename`: dots become underscores as in tmux, for identical names on both platforms.
- `newSession` environment: `cleanEnv(cfg.env)` plus the given `env`, `TERM=xterm-256color` on POSIX, `COLORTERM=truecolor`, `TERM_PROGRAM=ghostdev`.
- `upgrade(req, socket, head, { name, shell })`: `gw-` names attach only (close 4004 when missing); other names are created with `interactiveArgv` of the requested or default shell when missing.

`host/pty/attach.js`, the wire format (binary frames, first byte is the type as an ASCII digit):

| Direction | Type | Payload |
|---|---|---|
| client → server | first message, text | JSON `{ "columns": n, "rows": n }` |
| client → server | `0` | input bytes |
| client → server | `1` | JSON `{ "columns": n, "rows": n }` |
| server → client | `2` | JSON preferences `{ fontSize, fontFamily, theme, disableLeaveAlert: true }`, sent once after the first message |
| server → client | `0` | output bytes; the first one is the replay |
| server → client | `1` | window title |
| close | 4000 session ended, 4004 no such workspace session, 4008 too slow | |

The theme JSON is the one in `config/ghostdev-ttyd`; copy it into `desktop/host/theme.json` with a comment in both places.

`host/main.js`: reads the environment, picks a free port unless `GHOSTDEV_STATS_PORT` is set, calls `createServer({ terminal: (cfg) => createPtyBackend(cfg, …), webRoot, termRoot, vendorRoot, secret: env.GHOSTDEV_LOCAL_SECRET })`, listens on `127.0.0.1`, prints one JSON line `{"ready":true,"port":n}` on stdout, and stops cleanly on `SIGTERM`, on the IPC message `{ type: 'stop' }`, or when stdin closes.

Check: `desktop/test/pty-contract.test.js` runs `runContract` against the pty backend on Linux with `supports.copyMode = false`; `desktop/test/attach.test.js` attaches with the `ws` client: replay after detach and re-attach equals the screen, resize, input, close codes, slow client.

### T2.4 `web/term/`

`index.html` loads `vendor/xterm.css`, `vendor/xterm.js`, `vendor/addon-fit.js`, `term.css`, `term.js`. No inline script.

`term.js` contract (what `web/js/terminal/frames.js`, `patches.js` and `keybar.js` rely on):

- Query: `arg` (session), `fontSize`, `shell` (only meaningful when the session is created); others ignored.
- `window.term`: the xterm `Terminal`, created before the socket opens, with `term.fit = () => fitAddon.fit()`.
- Socket: `new window.WebSocket(new URL('ws?arg=…', location.href))`, looked up on `window` at each connect (the parent replaces `window.WebSocket` after load), `binaryType = 'arraybuffer'`.
- On open: send the first message with the fitted size. On type `2`: apply preferences to `term.options` (URL `fontSize` wins). On `0`: `term.write`. On `1`: `document.title`.
- `term.onData` → type `0`; `term.onResize` → type `1`; a `ResizeObserver` on the container calls `fit()`.
- On close: 4000 → print a dim `[session ended]` and reconnect after 5 s when the name does not start with `gw-`; 4004 → print `workspace session is not running`, no reconnect; anything else → reconnect with backoff 1 s to 15 s. On reconnect `term.reset()` first, because a replay follows.
- Focuses the terminal on open, as ttyd does (`frames.js` already handles and corrects that).

No change to `web/js/terminal/*` is expected. If one turns out to be needed, make it work for both pages and say so in the pull request.

Check (Linux, in a browser, `npm run host` in `desktop/`): the list in ADR phase 2. Plus: Linux native install untouched (`/tty` still ttyd).

**End of phase 2.** ghostdev runs on Linux from one Node process. That is the stop point at which the pty backend's quality is judged before any Windows-specific work.

## 5. Phase 3: the host on Windows

Interfaces are those of phases 1 and 2; this phase fills the win32 branches and proves them in CI.

- **CI** (`.github/workflows/ci.yml`): `ubuntu-latest` runs `server` tests (needs tmux and git) and `desktop` tests; `windows-latest` runs `server` tests with tmux-dependent files skipped through one helper (`requiresTmux()` in `server/test/helpers/`), `desktop` tests, the contract suite once per shell (`pwsh`, `powershell`, `cmd`, Git Bash: all present on the hosted runner, to be confirmed), launcher tests with fake agents built as an `.exe` (the Node binary itself with a script) and as a `.cmd` shim.
- **Shells**: `detectShells` on win32 (`pwsh` on `PATH` or `%ProgramFiles%\PowerShell\7\pwsh.exe`; `powershell` always; `%ComSpec%`; Git Bash from `git --exec-path` or the registry key of Git for Windows). The contract suite's commands are written per shell in a small table (`echo`, arithmetic, sleep, environment variable).
- **Launchers** in `desktop/host/win/launchers/`:
  ```bat
  @"%~dp0..\node\node.exe" "%~dp0..\lib\ghostdev" %*
  ```
  and the sh twin `exec "$(dirname "$0")/../node/node.exe" "$(dirname "$0")/../lib/ghostdev" "$@"`. `findAgentFiles` and `findStatusline` get the folder from `GHOSTDEV_CLI_BIN` and `GHOSTDEV_STATUSLINE_BIN`, which the host sets.
- **Prompt delivery for shims**: when `spawnPlan` would refuse the prompt argument, `server/lib/workspaces.js` starts the agent without it and queues the prompt through the existing delivery path (`sessions.deliver`), marking the record `prompted`.
- **Inspector**: console process list from node-pty joined with `tasklist /fo csv /nh` for image names (cached 3 s); `listeningPorts` from `netstat -ano -p tcp` if previews are in scope by then.
- **PATH refresh**: `reg query HKCU\Environment /v Path` and the machine key, on the resolver's 10-minute refresh.
- **Fixtures**: the screens saved in phase 0 go into `server/test/fixtures/screens/` with tests for `analyzePane` and `typingHazard`; adjust the regular expressions in `detect.js` only with a fixture that shows why.
- **Docs**: `docs/SECURITY.md` gets a "Windows" section (no file modes, profile permissions, the access cookie, loopback only).

Done when: CI is green on both systems, and by hand on Windows `node desktop\host\main.js` gives a usable ghostdev in a browser with Claude Code: states change through hooks, a crew message is delivered, a check runs, a worktree is created and removed, the status line reports usage.

## 6. Phase 4: Electron shell and installer

`desktop/app/`, with `electron`, `electron-builder`, `electron-updater` added to `desktop/package.json`.

- **Start-up** (`main.js`): single-instance lock; app user model id `dev.ghostdev.desktop`; no application menu; generate a 32-byte secret; spawn `resources/node/node.exe host/main.js` with `stdio: ['pipe', 'pipe', 'pipe', 'ipc']`, `windowsHide: true`, the secret and the resource paths in its environment; wait for the `ready` line (30 s, else an error window with the host's stderr); set the cookie `gd_local` for `http://127.0.0.1:<port>` (`httpOnly`, `sameSite: 'strict'`); open the window on that origin.
- **Host supervision**: if the host exits unexpectedly, show a dialog (sessions were lost) with "Restart"; never restart silently in a loop.
- **Window**: `contextIsolation`, `sandbox`, no Node integration, no `webview`; `backgroundThrottling: false`; navigation outside the origin denied; `setWindowOpenHandler` denies and opens `http(s)`/`mailto` in the system browser; permissions limited to notifications and clipboard for the origin; downloads only from the origin through a save dialog.
- **Close and quit**: closing hides to the tray (first time, a balloon says so). "Quit" asks the host for `GET /api/sessions`, and if any session has a running agent shows a confirmation naming them; then sends `{ type: 'stop' }`, waits up to 5 s, then kills the tree.
- **Bridge** (`preload.js`), version 1, each call checked in the main process (sender is the window's top frame and its origin is the loopback origin):

  ```ts
  interface GhostdevShell {
    readonly version: 1;
    readonly platform: 'win32' | 'darwin' | 'linux';
    openExternal(url: string): void;                 // http, https, mailto only; already used by web/js/core/external.js
    download(url: string, name?: string): void;      // same origin only
    setAttention(state: { count: number; level: '' | 'perms' | 'error' | 'done' }): void;   // overlay icon, tray, flash
    focus(): void;
    onOpen(handler: (target: { workspace?: string; session?: string }) => void): () => void;
  }
  ```
- **`web/` changes** (inert in a browser): in `web/js/app/attention.js` call `window.ghostdevShell?.setAttention?.({ count: waiting.length, level: key })` next to the `setAppBadge` block, and `window.ghostdevShell?.focus?.()` in the notification's click handler; a new `web/js/app/desktop.js` registers `onOpen` and opens the workspace or session; `web/js/main.js` calls it after `attention.init()`. A "new terminal" menu that offers the shells of `GET /api/shells` is a frontend task of its own.
- **Deep links**: `ghostdev://open?workspace=<8 chars [a-z0-9]>&session=<SESS_RE>`; anything else is ignored. Delivered through `onOpen`.
- **Prerequisites** (`prereq.js`), shown on first run and from the tray: Windows build number, Git for Windows, shells found, agents found (`GET /api/agents`). Missing Git blocks workspaces, not terminals.
- **Packaging** (`electron-builder.yml`): NSIS, per user, x64; `extraResources` for `node/node.exe` (downloaded in CI from nodejs.org, version and SHA-256 pinned in the repository), `host/`, `server/`, `web/`, `bin/` as `lib/`, the launchers as `bin/`, xterm files as `vendor/`, `agent-skill/`. `node-pty` is built for the bundled Node, not for Electron, and must sit outside the asar. Fuses: run-as-Node off, `NODE_OPTIONS` and inspect arguments off, asar only, asar integrity on.
- **Update** (`updater.js`): check at start and every 6 hours; download in the background; install on quit only. If agents are running, "Restart to update" shows the same confirmation as Quit.
- **CI**: a `build` job on `windows-latest` on tags `desktop-v*`: tests, package, upload the installer to a draft release.

Done when the phase 4 row of the ADR's table holds on a Windows machine.

## 7. What is not in this plan

- A detached session host that outlives the app.
- Previews, the Telegram bridge and the Proxmox provider on Windows.
- Moving Linux to the pty backend.
- macOS and Linux packages; arm64.
- Connecting the app to a remote ghostdev server.
- Authentication for reaching a Windows instance from another device.
- Signing: the pipeline has a place for it; which certificate is the owner's decision (ADR D3).

## 8. Open points for whoever builds this

1. Pin versions on day one (Node for the host, node-pty, xterm packages, ws, later Electron) and record them in `desktop/package.json` and the CI file.
2. `server/test` uses helpers (`server/test/helpers/server-harness.js` and others) that may assume tmux; read them before T1.2 and reuse their socket isolation.
3. `createApp` is given the backend as a factory `(cfg) => backend` so it is created after configuration; keep it a factory, tests rely on fresh instances.
4. The pauses in `tmux.js` (`120`, `150`, `400` ms) exist because agent TUIs treat a fast Enter as part of a paste. Keep them in the pty backend until a test shows otherwise.
5. Memory: a headless terminal with 50 000 lines of scrollback per session is the largest cost of the pty backend. Measure with 30 sessions in phase 2; lower the default for the pty backend if needed and document it.
6. If phase 0 shows that Claude Code runs hook commands through Git Bash only, the sh launchers already cover it; if through `cmd`, the `.cmd` ones do. Do not special-case until the spike says which.
