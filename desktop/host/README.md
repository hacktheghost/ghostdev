# ghostdev-host

The session host of the desktop app ([ADR 0001](../../docs/adr/0001-desktop-app.md), section 5; [plan](../../docs/desktop-plan.md), phase 3). One process that owns the terminals: for each session a pseudo-terminal, the processes started in it, a screen model with 1 000 lines of history and a ring with the last 4 MiB of raw output. It outlives the window and the Node server; both reconnect to it.

Status: phase 3, tasks T3.1 to T3.5. Built and tested on Linux. For Windows the code type-checks (`cargo check --target x86_64-pc-windows-gnu`) but nothing was run there, and three parts are stubs: see [Windows](#windows).

```
cd desktop
cargo build                                   # target/debug/ghostdev-host
cargo test                                    # unit tests, and tests/host.rs against the real binary
cargo clippy --all-targets -- -D warnings
cargo fmt --check

target/debug/ghostdev-host --state-dir /tmp/gd [--idle-exit 600]
node host/examples/client.js /tmp/gd          # a short client in Node, no dependencies
```

| Flag | Meaning |
|---|---|
| `--state-dir <dir>` | Where `host.sock` and `host.json` live. Also `GHOSTDEV_STATE_DIR`. Created 0700 when missing |
| `--idle-exit <seconds>` | Exit after this long with no session, no control connection and no terminal client. `0`: never. Default 600 |
| `--version` | `ghostdev-host <version> protocol <n>` |

Exit status: 0 after `shutdown`, idle exit or SIGTERM/SIGINT (sessions are killed, `host.sock` and `host.json` removed); 2 for bad arguments; **3 when another host already answers on the socket** (the socket is the single-instance lock; a socket nobody answers on is replaced); 1 for anything else.

## Files in the state directory

| File | Mode | Content |
|---|---|---|
| `host.sock` | 0600 | The control socket (Unix) |
| `host.json` | 0600 | `{ "pid": 1234, "endpoint": "/tmp/gd/host.sock", "token": "<64 hex>", "protocol": 1, "version": "0.1.0" }`, written through a temporary file and a rename once the socket is bound |

A client reads `host.json`, connects to `endpoint` and says `hello` with `token`. The token changes at every start of the host.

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
- Text of one line is written as it is. Text with a line break, or any text with `paste: true`, goes in as a paste: line breaks become carriage returns, control characters other than tab are removed (`PASTE_UNSAFE`), and it is wrapped in `ESC[200~` … `ESC[201~` when the program has turned bracketed paste on.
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
| `setup` | Today's setup text; run as `bash -c <text>` when `setup-argv/` is absent (Unix only) |
| `argv/<i>` | The agent. None: a plain shell |
| `stdin` | Optional file that becomes the agent's standard input |
| `verbatim` | Marker for a cmd.exe command line in `argv/1` (Windows; ignored on Unix) |
| `shell/<i>` | The interactive shell left behind. Default: `shellArgv` of `setDefaults`, else `$SHELL -l` |
| `shell-env/<NAME>` | Added to the environment of that shell only |

Written back, as `<number>\n` through a temporary file and a rename: `setup-exit`, `exit`. Printed in the terminal, with the text of run-agent.sh: `[ghostdev] running the project setup command` (dim), `[ghostdev] setup failed with status N` (then the shell, without the agent), `[ghostdev] <label> exited with status N`. A command that cannot be started counts as status 127 and its reason is printed. With `http_proxy` or `HTTP_PROXY` set, `127.0.0.1,localhost` is appended to `NO_PROXY` and `no_proxy`.

Ctrl+C reaches the agent, not the host: the agent ends (status 130) and the shell follows. An agent stopped with Ctrl+Z is continued within a quarter of a second, since no shell is above it to run `fg`.

## Terminal websocket

`GET ws://127.0.0.1:<wsPort>/attach?arg=<session>&t=<ticket>[&shell=<id>]`, on a second loopback port (ADR 5.4). The handshake is refused with HTTP 400 when the path, the session name or the ticket parameter is malformed, and with 403 when the ticket is unknown, expired (60 s), already used, or the request's `Origin` is not one of the `origins` it was issued for. **A ticket is spent by any attempt**, successful or not.

A name that starts with `gw-` only attaches: when no such session exists the socket is closed with 4004. Any other name is created on attach, with `shells[<shell>]` of `setDefaults` when `shell` names one, else `shellArgv` and `shellEnv`, else `$SHELL -l`, in `cwd` of `setDefaults` or the home directory.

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
- Dependencies beyond the plan's list: `futures-util` (the websocket's sink and stream), `getrandom` (token and tickets), `rustix` on Unix (signals and umask without `unsafe`). The crate has no `unsafe`.

## Windows

Type-checked for `x86_64-pc-windows-gnu`, never built to a binary or run. Phase 5 has to supply:

| Part | File | State |
|---|---|---|
| Named pipe listener with an owner-only ACL | `src/ipc.rs`, `Listener` under `cfg(windows)` | `todo!()`, with the design in its comment |
| Job Object per session | `src/tree/windows.rs` | `todo!()`, with the design in its comment |
| `stdin` from a file and `verbatim` command lines | `src/pty/portable.rs` | return `Unsupported`; need an own `CreateProcessW` call, which `portable-pty` does not offer |
| ConPTY itself | `portable-pty` | compiled in, untested: spawning a second command on the same pseudo-console, the end of the reader when the console closes, and `conpty.dll` next to the binary all need the phase 0 spike |
| Default shell, home directory | `src/stages.rs` | `ComSpec` and `USERPROFILE`; untested |
| Ctrl+C | `src/main.rs` | `tokio::signal::ctrl_c`; untested |

The process tree on Unix reads `/proc`, so it is Linux in practice: on macOS the lists would be empty.
