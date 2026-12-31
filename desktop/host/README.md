# ghostdev-host

The session host of the desktop app ([ADR 0001](../../docs/adr/0001-desktop-app.md), section 5; [plan](../../docs/desktop-plan.md), phase 3). One process that owns the terminals: for each session a pseudo-terminal, the processes started in it, a screen model with 1 000 lines of history and a ring with the last 4 MiB of raw output. It outlives the window and the Node server; both reconnect to it.

Status: phase 3, tasks T3.1 to T3.5, built and tested on Linux, and the Windows side of phase 5: the named pipe, the Job Objects and what else the host needs to start and run a session there. The Windows code type-checks (`cargo clippy --target x86_64-pc-windows-gnu`) and its tests are written, but **none of it has been linked or run yet**: see [Windows](#windows).

```
cd desktop
cargo build                                   # target/debug/ghostdev-host
cargo test                                    # unit tests, and tests/host.rs against the real binary
cargo clippy --all-targets -- -D warnings
cargo fmt --check

target/debug/ghostdev-host --state-dir /tmp/gd [--idle-exit 600]
node host/examples/client.js /tmp/gd          # a short client in Node, no dependencies (Unix commands)
node host/examples/smoke.js /tmp/gd           # hello, one session, kill, shutdown: exit 0 when all worked; any platform
```

| Flag | Meaning |
|---|---|
| `--state-dir <dir>` | Where `host.json` lives, and on Unix `host.sock`. Also `GHOSTDEV_STATE_DIR`. Created when missing (0700 on Unix) |
| `--idle-exit <seconds>` | Exit after this long with no session, no control connection and no terminal client. `0`: never. Default 600 |
| `--version` | `ghostdev-host <version> protocol <n>` |
| `exec [--keep] -- <program> <arguments>` | Not a host: runs one program to its end, see [`exec`](#exec) |

Exit status: 0 after `shutdown`, idle exit or SIGTERM/SIGINT (on Windows: Ctrl+C, Ctrl+Break, the console closing, logoff, system shutdown); sessions are killed, `host.sock` and `host.json` removed. 2 for bad arguments; **3 when another host already has the control channel of this state directory** (it is the single-instance lock: on Unix a socket somebody answers on, and one nobody answers on is replaced; on Windows a pipe name that exists); 1 for anything else.

## `exec`

`ghostdev-host exec [--keep] -- <program> <arguments>` (`src/exec.rs`) runs a program and leaves nothing of it behind. The server uses it on Windows, where a shell that started `sleep 60 &` and ended cannot be asked for it any more: there are no process groups, and a search from parent to child stops at the first process that is gone.

- On Windows the process puts itself in a new Job Object with kill-on-close and then starts the program, which is born in the job with everything it starts. When the program ends, `TerminateJobObject` ends the rest and this process with it, with the program's status. When this process is ended from outside, however that is done, its handle, the only one, is closed and the system ends the job.
- On Unix the program leads a process group of its own, killed when the program ends. SIGTERM, SIGINT and SIGHUP are passed on to the group, with SIGKILL after 3 seconds. A SIGKILL to `exec` itself leaves the program running, and a process that made a session or group of its own is not reached. The server does not use it there.
- `--keep`: what still runs when the program ends by itself is left alone. Stopping `exec` ends everything all the same.
- Standard input, output and error are the program's own. On Windows its command line is passed on character by character.
- Status: the program's; 128 + the signal on Unix; 127 when there is no such program, 126 when it could not be started, 2 for wrong arguments.
- A Windows that refuses the job (older than 8, or a sandbox that does not let jobs nest) runs the program without one and says so on standard error.

Tests: `src/exec.rs` and `tests/exec.rs`, the latter on both systems.

## Files in the state directory

| File | Mode | Content |
|---|---|---|
| `host.sock` | 0600 | The control socket (Unix only) |
| `host.json` | 0600 | `{ "pid": 1234, "endpoint": "/tmp/gd/host.sock", "token": "<64 hex>", "protocol": 1, "version": "0.1.0" }`, written through a temporary file and a rename once the control channel is bound |

A client reads `host.json`, connects to `endpoint` and says `hello` with `token`. The token changes at every start of the host.

On Windows `endpoint` is the name of a pipe, `\\.\pipe\ghostdev-host-<16 hex digits>`, and nothing but `host.json` is in the directory. The digits are a hash (FNV-1a, 64 bits) of the full path of the state directory in lower case: pipe names are one namespace for the whole machine, so two hosts on the same directory meet on the same name and two directories never do. Node's `net.connect(endpoint)` opens it like a socket path; a client that opens it as a file must try again on `ERROR_PIPE_BUSY` (231), which is what it gets in the moment between two clients. Files have no mode there; what protects each part is in [Windows](#windows).

## Control protocol

Version `1` (`ghostdev_proto::PROTOCOL`). Types and framing are in the crate [`../proto`](../proto/src/lib.rs).

**Frame:** 4-byte little-endian length, then that many bytes of UTF-8 JSON. At most 16 MiB (16 777 216). A longer length, a frame cut short or JSON that is not a request closes the connection without an answer.

```
request   { "id": 7, "m": "has", "p": { "name": "gw-a" } }        p may be omitted
response  { "id": 7, "ok": true,  "r": { "exists": true } }
          { "id": 7, "ok": false, "e": { "code": "not_found", "message": "no such session" } }
event     { "ev": "changed", "p": {} }
```

- `id` is chosen by the client and echoed. Requests of one connection run side by side and **responses may arrive out of order**; match them by `id`.
- Events have no `id` and arrive between responses, on every connection that said hello.
- **The first frame must be `hello`**, within 5 seconds. A wrong token, a missing one or any other method first gets `unauthorized`; another protocol number gets `incompatible`; after either the host closes the connection. `hello` again later is allowed and harmless.

### Methods

| Method | `p` | `r` |
|---|---|---|
| `hello` | `token`, `protocol` | `{ protocol, version, wsPort, platform }`; `platform` is `linux`, `win32` or `darwin` |
| `list` | | `{ sessions: Session[] }`, oldest first |
| `has` | `name` | `{ exists }` |
| `create` | `name`, `argv[]`, `cwd`, `env?`, `cols?`, `rows?` | `{ pane }`. One command; the session ends when it exits |
| `launch` | `name`, `dir`, `cwd`, `env?` | `{ pane }`. The stages of a launch directory, see [below](#launch-directories) |
| `capture` | `panes[]`, `styled?` | `{ screens: { "<pane>": "<text>" } }`. Panes that do not exist are left out, without an error |
| `peek` | `name`, `lines?` (default 40, at most 200) | `{ text }`: the last lines of history and screen, blank rows at the end removed |
| `send` | `name`, `text?`, `keys?[]`, `enter?`, `paste?` | `{}` |
| `type` | `pane`, `text` | `{ typed }`: the text, a pause, Enter |
| `rename` | `name`, `to` | `{ name }`: the name it has now. Dots become underscores, as in the tmux driver |
| `kill` | `name` | `{}`, once every process is gone and the session no longer exists |
| `tree` | | `{ "<name>": [{ pid, ppid, image }] }`: the live processes of every session |
| `ports` | `name` | `[{ port, address, pid }]`: listening TCP sockets of the session's processes |
| `ticket` | `origins[]` | `{ ticket, url, ttl }`: `url` is `ws://127.0.0.1:<wsPort>/attach`, `ttl` 60 |
| `setDefaults` | `shellArgv`, `shellEnv`, `preferences`, `shells?`, `cwd?` | `{}`. Replaces what was stored. Kept in memory only: send it after every `hello` |
| `shutdown` | `force?` | `{ stopping, sessions }`. Without `force`, a host with sessions answers `stopping: false` and stays |

```
Session = { name, windows: 1, attached, created, activity, cwd, cmd,
            panes: [{ id, pid, cmd, outputAt, size }] }
```

Exactly the shape of ADR section 7: `created`, `activity` and `outputAt` are epoch **seconds**; `pid` and `size` (`"200x50"`) are **strings**; there is always one pane. `id` is `%<n>`, never reused while the host lives, and survives a rename. `attached` is true while a terminal client is connected. `cmd` is the foreground process of the terminal (`pane_current_command`); `cwd` is what the shell reported with OSC 7 or OSC 9;9, else the directory of the foreground process, else where the session started. `pid` is the command of the current stage.

### Errors

| Code | When | Suggested mapping in `host-driver.js` |
|---|---|---|
| `not_found` | no session with that name or pane; `send` or `type` to a session that ended meanwhile | 404 `session.notFound` |
| `exists` | `create`, `launch` or `rename` onto a name in use | 409 `session.exists` |
| `bad_name` | a name that is not `^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$` | 400 `session.badName` |
| `bad_request` | unknown method; parameters missing or of the wrong type; empty `argv` or `origins`; text over 4 096 characters or with a NUL; more than 64 keys or a key outside the table | 400 |
| `unauthorized` | `hello` missing, or the wrong token. The connection is closed | 500 `session.backendUnavailable`, and read `host.json` again |
| `incompatible` | `hello` with another protocol number. The connection is closed | the same; the app must start a matching host |
| `spawn_failed` | the terminal could not be opened or the command of `create` could not be started; the message is the system's | 500 `session.startFailed` |
| `internal` | anything else, such as `kill` when the processes did not die within 5 s | 500 |

`message` is English text for logs, not for users.

### Events

| Event | `p` | When |
|---|---|---|
| `exit` | `{ name, pane, code }` | A session ended. `code` is the exit status of its last command, 128 + n when a signal ended it (130 for Ctrl+C), and `-1` when the session was killed |
| `changed` | `{}` | The answer of `list` may have changed: a session was created, ended or renamed, or a terminal client attached or detached. Also sent when events were dropped for a slow connection. Invalidate the cache of `list` |

Output does not produce events: `activity` and `outputAt` change silently, as with tmux.

### `send` and `type`

The key table and the paste decision live in the host, which knows the terminal's modes.

- `send` writes, in this order: `text`, then `keys`, then Enter when `enter` is true. With text and `enter`, it waits 120 ms before Enter (an Enter glued to the text is taken as part of a paste by TUIs such as Claude Code). The response comes after the pause.
- `type` writes the text, waits 150 ms (400 ms over 500 characters), then Enter. It never refuses: there is no copy mode, scrolling happens in the browser. A pane that does not exist is `not_found`; `typed` is false only when the session ended in between.
- Text of one line is written as it is. Text with a line break, or any text with `paste: true`, goes in as a paste: line breaks become carriage returns, control characters other than tab are removed (`PASTE_UNSAFE`), and it is wrapped in `ESC[200~` … `ESC[201~` when the program has turned bracketed paste on. On Windows the marks go to the pseudo-console as key events (`keys::for_console`), because it drops them as sequences for a program without `ENABLE_VIRTUAL_TERMINAL_INPUT`; the same is done to a paste that comes from an attached terminal.
- `send` and `type` to the same session never interleave.
- Keys are the names of `SEND_KEYS` in `server/lib/tmux.js`, nothing else: `Enter Escape Tab BTab Space BSpace Up Down Left Right Home End PPage NPage DC C-c C-d C-z C-l C-a C-e C-r C-u C-w C-b`. Arrows, `Home` and `End` follow application-cursor mode. Sessions run with `TERM=xterm-256color`, so the bytes are xterm's.

### `capture`

- Plain: the visible rows, each right-trimmed, joined with `\n`; always as many lines as the terminal has rows.
- `styled: true`: the same with SGR sequences and nothing else. Each row starts in the default style and returns to it; a change of style is written as one sequence from zero, for example `A\x1b[0;2mdim\x1b[0m \x1b[0;7minv\x1b[0mZ`. Codes: 1 bold, 2 dim, 3 italic, 4 underline, 7 inverse, 30-37/90-97/38;5;n/38;2;r;g;b foreground, 40-47/100-107/48;… background.

### Environment of a session

The host's own environment, minus `GHOSTDEV_BASIC_AUTH`, `GHOSTDEV_TELEGRAM_TOKEN`, `TELEGRAM_BOT_TOKEN`, `GHOSTDEV_PROXMOX_TOKEN_SECRET`, `GHOSTDEV_HOST_TOKEN`, `TMUX`, `TMUX_PANE`, `TERM_PROGRAM` and `TERM_PROGRAM_VERSION`; plus `TERM=xterm-256color` and `COLORTERM=truecolor`; plus `env` of the request; for `launch`, plus the files of `env/`. New sessions are 200x50 until a terminal client says its size; the last client to resize wins.

## Launch directories

`launch` does what `server/lib/run-agent.sh` does, without bash, from the directory `server/lib/launch.js` writes. The session ends when the shell at the end exits.

| Entry | Meaning |
|---|---|
| `env/<NAME>` | Environment of every stage; the file content is the value, exactly |
| `cwd` | Working directory. Falls back to `cwd` of the request, then to the home directory |
| `label` | The agent's name, for the message when it fails |
| `setup-argv/<i>` | Optional setup command, already wrapped in the user's shell by the server (`commandShell`) |
| `setup` | Today's setup text, used when `setup-argv/` is absent. Unix: `bash -c <text>`. Windows: PowerShell (`pwsh.exe`, else `powershell.exe`) with the text as `-EncodedCommand`, wrapped as `commandShell` of `server/lib/shells.js` wraps it |
| `argv/<i>` | The agent. None: a plain shell |
| `stdin` | Optional file that becomes the agent's standard input. **Unix only**: on Windows the agent is not started and the reason is printed (status 127) |
| `verbatim` | Marker for a cmd.exe command line in `argv/1`. Ignored on Unix; **refused on Windows** the same way as `stdin` |
| `shell/<i>` | The interactive shell left behind. Default: `shellArgv` of `setDefaults`, else `$SHELL -l` (Windows: PowerShell 7, else Windows PowerShell, else `%ComSpec%`) |
| `shell-env/<NAME>` | Added to the environment of that shell only. Without `shell/`, on top of `shellEnv` of `setDefaults` |

Written back, as `<number>\n` through a temporary file and a rename: `setup-exit`, `exit`. Printed in the terminal, with the text of run-agent.sh: `[ghostdev] running the project setup command` (dim), `[ghostdev] setup failed with status N` (then the shell, without the agent), `[ghostdev] <label> exited with status N`. A command that cannot be started counts as status 127 and its reason is printed. With `http_proxy` or `HTTP_PROXY` set, `127.0.0.1,localhost` is appended to `NO_PROXY` and `no_proxy` (one variable on Windows, where the case of a name does not count).

Ctrl+C reaches the agent, not the host: the agent ends (status 130) and the shell follows. An agent stopped with Ctrl+Z is continued within a quarter of a second, since no shell is above it to run `fg`.

## Terminal websocket

`GET ws://127.0.0.1:<wsPort>/attach?arg=<session>&t=<ticket>[&shell=<id>]`, on a second loopback port (ADR 5.4). The handshake is refused with HTTP 400 when the path, the session name or the ticket parameter is malformed, and with 403 when the ticket is unknown, expired (60 s), already used, or the request's `Origin` is not one of the `origins` it was issued for. **A ticket is spent by any attempt**, successful or not.

A name that starts with `gw-` only attaches: when no such session exists the socket is closed with 4004. Any other name is created on attach, with `shells[<shell>]` of `setDefaults` when `shell` names one, else `shellArgv` and `shellEnv`, else `$SHELL -l` (Windows: `pwsh.exe -NoLogo` when PowerShell 7 is in `PATH`, else `powershell.exe -NoLogo`, else `%ComSpec%`), in `cwd` of `setDefaults` or the home directory.

Every message is binary and starts with one type character (ttyd's framing, the subset the UI uses):

| Direction | Type | Rest |
|---|---|---|
| host → page | `2` | Preferences: the JSON object stored by `setDefaults` (`{}` when none). Always the first message |
| host → page | `1` | Window title: the title the program set, else the session name |
| host → page | `0` | Terminal output |
| page → host | `{…}` | First message: JSON `{ "columns": n, "rows": n }`, text or binary. Other fields are ignored |
| page → host | `0` | Input |
| page → host | `1` | Resize: JSON `{ "columns": n, "rows": n }` |

The first `0` message is the snapshot: a terminal reset (`ESC c`), the ring (from a line boundary; this is the client's scrollback), then the current screen and input modes from the model. It is drawn for the size the page sent, for which the host waits up to 3 seconds. Sequences that ask the terminal a question (cursor position, device attributes, colours…) are removed from the replayed ring, or the page would answer them a second time and the answer would be typed into the program.

Close codes: **4000** the session ended; **4004** a `gw-` session that is not running; **4008** the client was more than 8 MiB behind and was dropped (the session lives on); 1011 the session could not be created.

## For whoever writes `server/lib/host-driver.js`

- `examples/client.js` has the framing, the request map and `hello` in plain Node; `tests/common/mod.rs` is the same in Rust with a terminal client.
- Send `setDefaults` after every `hello`: the host forgets nothing while it runs, but a restarted host starts empty.
- `captureMany(ids)` is one `capture` call; a missing pane is simply absent from `screens`.
- `typeInto` is `type`: map `not_found` to `false` to keep the tmux driver's "false when the pane is gone".
- `peek` returns `{ text }`; add `name` in the driver.
- `panePids()` is `tree`: `{ name: [{ pid, … }] }` → `Map<name, pid[]>`.
- `newSession` is `create`; with a launch directory call `launch` instead, with `dir` and the `shared` variables as `env`.
- `ticket(origins)` returns `url` without a query: the page appends `?arg=<name>&t=<ticket>`.
- A response to `kill` means the session is gone; `has` is false right after. `exit` and `changed` arrive as well.
- Keep the 10 s timeout per request: the slowest calls are `kill` (up to about 2 s when processes ignore the hang-up) and `type` (0.4 s).
- For `terminal-host.test.js`: start the binary with a fresh `--state-dir` and `--idle-exit 0`, wait for `host.json`, and end it with `shutdown { force: true }`.

## Where this differs from the plan

- `Child::try_wait` returns the status as a shell would report it (128 + n for a signal); `portable-pty` only keeps the signal's name, so the five usual signals are mapped and any other is 128.
- `Pty::spawn` with `stdin` goes through `/bin/sh -c 'exec "$@" < "$0"'` on Unix, because `portable-pty` always gives the child the terminal as standard input. The shell replaces itself with the command, so pid, signals and exit status are the command's.
- `ProcessTree` has more than the three methods of the plan: `list_in` (one reading of `/proc` for all sessions), `foreground`, `cwd`, `resume`, `ports`.
- `keys::encode` returns owned bytes, not a slice.
- `redraw()` adds `ESC[?1049h` when the program is on the alternate screen: `vt100` writes the grid in use but not which one it is.
- The session registry and the method dispatch are in `host.rs`, a file the plan does not list; `ipc.rs` is the listener, `hello` and the frames. `Listener` has `bind` and `accept` rather than being a `Stream`.
- `setDefaults` takes two optional fields the ADR does not have, `shells` and `cwd`, for the `&shell=` parameter of attach. `ticket` also returns `url` and `ttl`; `exit` also carries `pane`; `shutdown` returns `{ stopping, sessions }`.
- Queries are stripped from the ring replay (not in the plan; needed for raw replay to be safe).
- A session that ends kills what is left of its process tree, also when it ends on its own. tmux leaves background jobs alive; a Job Object with kill-on-close does not, and the host behaves the same on both platforms.
- `--idle-exit` also counts terminal clients, and an existing state directory with looser permissions is used with a warning rather than refused.
- Not done: `stty sane` after the agent (the shell that follows sets its own modes); the title is sent once per attach, not on every change.
- Dependencies beyond the plan's list: `futures-util` (the websocket's sink and stream), `getrandom` (token and tickets), `rustix` on Unix (signals and umask without `unsafe`), `windows-sys` on Windows. The Unix build has no `unsafe`; the Windows build has it in two places, `ipc.rs` (module `pipe`) and `tree/windows.rs`, one system call per block, each with a `// SAFETY:` comment.
- The pipe is named after the state directory, not after the user's SID as the plan's outline says: the single-instance rule is per state directory on Unix, and the tests run several hosts at once.
- The host answers the cursor position request (`ESC [ 6 n`) itself on Windows, from its screen model, and takes it out of the output. `portable-pty` creates the pseudo-console with `PSEUDOCONSOLE_INHERIT_CURSOR`, which makes the console ask where the cursor is and wait for the answer before the first command runs; a session starts with no terminal attached, so nobody else would answer.

## Windows

**State: written on Linux, run in CI only.** On `windows-latest` the host starts, writes `host.json`, serves `examples/smoke.js` over its pipe and passes the tests of this crate; what those do not cover below is still unseen, and no installed copy has been tried on a real machine since. With the Node server it has not run yet (`../README.md`, "State on Windows"). The paragraph that follows describes how it was written.

This was done on a Linux machine with no Windows, no wine and no linker for Windows. `cargo clippy --all-targets --target x86_64-pc-windows-gnu -- -D warnings` is clean, which says that every call exists with those types and nothing more; CI builds for `x86_64-pc-windows-msvc`.

| Part | File | What it does |
|---|---|---|
| Control channel | `src/ipc.rs`, `Listener` and module `pipe` | A named pipe per state directory. Created with the security descriptor `D:P(A;;GA;;;<SID of the host's user>)`: a protected access list with one entry, all access for that user and nobody else (not even administrators or SYSTEM by name). `PIPE_REJECT_REMOTE_CLIENTS`. The first instance has `FILE_FLAG_FIRST_PIPE_INSTANCE`: a name in use makes the host exit with status 3, and a pipe somebody else made under the name is never served. Each accepted client gets its own instance and a new one takes its place, so the server and the supervisor can both be connected |
| Token | `src/auth.rs` | Unchanged: `hello` must carry the token of `host.json`. The file has no mode on Windows; it has the access list of the state directory, which under `%USERPROFILE%` is the user's, SYSTEM's and the administrators'. A state directory somewhere others can read gives the token away, and then the pipe's access list is the only protection |
| Process tree | `src/tree/windows.rs`, `src/tree/table.rs` | A Job Object per session with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. `adopt`: `AssignProcessToJobObject`. `tree`: `JobObjectBasicProcessIdList`, with parent and image name from one Toolhelp snapshot for all sessions. `kill`: `TerminateJobObject`, then up to 2 s for the processes to be gone. `ports`: `GetExtendedTcpTable(TCP_TABLE_OWNER_PID_LISTENER)` for IPv4 and IPv6, filtered by the job's pids. When the host dies, however it dies, the system closes the jobs and every session's processes die with it |
| Process in front (`cmd` of a session) | `src/tree/table.rs`, `front` | A console has no foreground process group. From the command of the current stage: while the process is a shell (`cmd`, `powershell`, `pwsh`, `bash`, `sh`, `zsh`, `fish`, `nu`) that has started something, the newest thing it started; a program that is not a shell is in front itself, whatever helpers it runs. So `pwsh` running `claude.exe` lists as `claude.exe`, also while Claude runs `git.exe` |
| Working directory of a session | `src/screen.rs` | Not readable from outside a process: the shells report it with OSC 9;9, otherwise it is the directory the session started in |
| Cursor request of the pseudo-console | `src/pty/mod.rs` (`CursorRequests`), `src/session.rs` | Answered by the host, see "Where this differs from the plan" |
| Default shell | `src/stages.rs` | `pwsh.exe` from `PATH`, else `powershell.exe` from `PATH` or `%SystemRoot%\System32\WindowsPowerShell\v1.0`, else `%ComSpec%`. Only when the server named none with `setDefaults` |
| Environment | `src/stages.rs` | Names are matched without regard to case when a request's or a launch directory's variable replaces an inherited one (`Path` and `PATH` are one variable) |
| Signals | `src/main.rs` | `tokio::signal::windows`: Ctrl+C, Ctrl+Break, console close, logoff, shutdown, all handled as SIGTERM is |
| Exit status | `src/pty/portable.rs` | The process's own; `0xC000013A` (ended by Ctrl+C) is reported as 130, as on Unix. A killed session's processes exit with 1 |
| `host.json` and the status files | `src/auth.rs` (`replace`) | The rename over the old file is tried again for a moment: Windows refuses it while a reader has the file open |

Not implemented on Windows, and not stubs either (each fails with a message, none panics):

- **`stdin` from a file and `verbatim` command lines** (`src/pty/portable.rs`): the command is not started and the terminal says why. Both need an own `CreateProcessW` call next to the pseudo-console, which `portable-pty` does not offer; that would be a second `Pty` implementation, and it was not written blind. Today `server/lib/launch.js` writes `stdin` only for an agent whose definition takes its prompt on standard input (`promptArg: stdin`) and never writes `verbatim`: on Windows **such an agent, launched with a prompt, will not start** until the server delivers the prompt another way (the plan's phase 5 has that as a server task) or the host gets its own spawn. Agents that take the prompt as an argument are not affected.
- **The gap between spawn and job**: a command is assigned to its job right after it starts, not before. A child it creates in that instant is outside the job and survives `kill`. Closing it takes a process created suspended, which is the same own spawn.
- **No hang-up before the kill**: Unix sends SIGHUP and waits 0.4 s; `TerminateJobObject` gives the processes no chance to save anything.

Written for Windows and waiting for their first run:

| Tests | Where |
|---|---|
| Second listener on a name refused; three clients connected at once | `src/ipc.rs`, `tests::windows` |
| A command runs and ends the session with its status; a missing program is an error; typed input reaches `cmd.exe`; killing a session kills the grandchild (`cmd.exe` → `ping.exe`); a listening port is found (PowerShell `TcpListener`); a launch runs agent then shell on one pseudo-console | `src/session.rs`, `windows_tests` |
| Wrong token and wrong protocol are refused and the connection closed; a second host exits with 3; two control connections at once; a session ends with its command; shutdown and idle exit; kill takes the tree | `tests/host.rs`, the tests without `cfg` |
| A host that is killed takes its sessions' processes with it; `send`, keys, `type` and the environment in `cmd.exe`; a launch with `setup` (PowerShell), agent and shell; attach creates a PowerShell session | `tests/host.rs`, `windows_*` |

Open questions that only a run answers:

- ConPTY through `portable-pty` at all: a second and third command on the same pseudo-console after the first exits; the reader ending when the console closes; whether `conpty.dll` next to the binary is needed.
- Whether the answer to the cursor request is all the console waits for. Newer consoles also ask for device attributes (`ESC [ c`) at start; nothing answers that while no terminal is attached.
- Closing the pseudo-console at the end of a session while a leftover process is still attached to it: the console is closed before the job is terminated, as on Unix, and how long that close takes is not known.
- Whether a pipe name stays taken for a moment after a host dies while a client still holds its end. The supervisor waits 0.5 s before it starts the next host, which should be enough.
- The response to a wrong `hello` is written and the pipe closed right after; the tests assert that the client still receives it.

The process tree on Unix reads `/proc`, so it is Linux in practice: on macOS the lists would be empty.
