# Host stack end-to-end QA (T3.7)

End-to-end verification of ghostdev running **without tmux, ttyd, or nginx** on Linux (task T3.7 of [desktop-plan.md](../desktop-plan.md), [ADR 0001](../adr/0001-desktop-app.md)), on 2026-12-28.

## Setup

- **Session host:** `desktop/target/debug/ghostdev-host` (Rust `0.1.0`, protocol `1`, built with `cargo build` in `desktop/`).
- **Server + gateway:** `node server/index.js` (Node `v20.19.2`) with `GHOSTDEV_TERMINAL=host`, `GHOSTDEV_WEB_ROOT=web`, `GHOSTDEV_STATS_BIND=127.0.0.1`, a free loopback port, and a random one-time `GHOSTDEV_ENTER_KEY`.
- **Launcher script:** `scripts/dev-host-stack.sh`, using a throwaway `HOME`, `state` directory (mode `0700`), and `files` root.
- **No tmux / ttyd / nginx:** verified with a synthetic `PATH` directory containing symlinks to system binaries **except** `tmux`, `ttyd`, and `nginx` (all three absent from `PATH`). Neither `tmux`, `ttyd`, nor `nginx` was started.
- **Browser:** Chromium `156.0.8078.79` headless (`/usr/bin/chromium`) driven over the Chrome DevTools Protocol (`--remote-debugging-pipe`), with helper scripts kept outside the repository in `/tmp/gd-e2e/`.
- **Agent:** `server/test/fake-agent.js` (`GHOSTDEV_FAKE_AGENT=1`), tested both as the built-in `fake` agent (`detect: activity`) and as a custom `claudish` agent (`detect: claude-hooks`) exercising `bin/ghostdev-hook`, HTTP hooks, and `bin/ghostdev-statusline`.

## Results

`works`: observed working end to end without console errors or failed requests. `fixed`: gap fixed in this task with a regression test and verified afterwards. `broken-open`: none.

| Step | Status | Evidence |
|---|---|---|
| Clean-PATH startup (`scripts/dev-host-stack.sh` with `tmux`, `ttyd`, `nginx` hidden) | works | `ghostdev-host` bound `host.sock` + loopback WS port; server bound `127.0.0.1:<port>` with gateway; `SIGTERM` stopped both PIDs (`hostAlive: false`, `serverAlive: false`) and removed the throwaway dir |
| One-time enter key & access cookie (`GET /api/local/enter?k=…`) | works | First visit returned `302` + `Set-Cookie: gd_local=…; HttpOnly; SameSite=Strict; Path=/` and landed on `/`; second use returned `403` (`gateway.key`); requests without cookie returned `401` (`gateway.auth`); worked on both `127.0.0.1` and `localhost` |
| Gateway page load (`web/` + `/api` + `/tty/`) | works | Loaded `GHOST.dev — terminal` with `0` console errors/warnings, `0` uncaught exceptions, and `0` failed network requests (`console: []`, `networkErrors: []`) |
| Shell session creation (initial tab + UI `+` button `#side-new-session`) | works | Terminal iframe loaded `/tty/?arg=g-dev-1&disableResizeOverlay=true`, fetched `POST /api/tty/ticket` (`200`), opened `ws://127.0.0.1:<wsPort>/attach`, reached `data-state="attached"`, and showed bash prompt in `FILES_ROOT` |
| Typing, bracketed paste, `Shift+Enter`, and resize in terminal | works | CDP key events typed `echo GHOSTDEV_SHELL_OK_$((19+23))` and echoed `GHOSTDEV_SHELL_OK_42`; `term.paste()` delivered bracketed paste; `Shift+Enter` (`patches.js`) delivered `1b0d` (`ESC CR`) to raw stdin; viewport resize updated xterm from `110` to `68` cols and back |
| Page reload persistence & redraw | works | After `Page.reload`, iframe re-attached to the existing host session and redrew `GHOSTDEV_SHELL_OK_42` from the ring + `vt100` screen |
| Killing a shell session | works | `POST /api/sessions/kill` removed the session from `GET /api/sessions` and delivered WS close `4000` (`[session ended]`); killing from the sidebar menu closed the tab first and the session stayed absent after 6 s |
| Workspace with git repo + fake agent via `terminal.launch` | fixed | `server/lib/launch.js` previously called `newSession` with `run-agent.sh` even when the backend exposed `launch`; updated to call `terminal.launch(session, { dir, cwd, env })` and retry on `session.exists`. Verified with both built-in `fake` and `claudish` (`claude-hooks`) |
| Project setup command (pass and fail) through `ghostdev-host` stages | works | Passing setup ran in worktree, printed dim `[ghostdev] running the project setup command`, wrote `setup-exit` = `0`; failing `exit 3` setup wrote `setup-exit` = `3` and moved workspace to `error` (`workspace.setupFailed`, `status: 3`) |
| Fake agent interaction, hooks, status line, reload, exit-to-shell, delete | works | Hooks reported `state: "input", source: "hooks"` and usage `5h 40%` in top bar; typing `second-turn-check` echoed and finished turn; survived `Page.reload` with redraw; typing `quit` recorded `exit` = `0` and dropped to an interactive shell (`AFTER_AGENT_SHELL_OK`); `workspaces/delete` removed the session and worktree |
| Agent CLI (`ghostdev status`) inside workspace behind gateway enter key | works | `ghostdev status` exited `0` (`workspace … (branch ws-cli, base main)`) over `/agent/*` using the per-session agent token without needing `gd_local` |
| Message delivery (`POST /api/messages/send` → `captureStyled` → `typeInto`) | works | Queued human message was delivered into the fake agent terminal (`msg-over-host-backend`) |
| Server restart while `ghostdev-host` stays running | works | Killed `node server/index.js` and started a fresh server on the same port/state dir; re-entered with a new enter key; existing shell (`SURVIVED_SERVER_RESTART_99`) and workspace sessions stayed listed and redrew intact |
| Host unavailable error (`session.backendUnavailable`) | fixed | Added `session.backendUnavailable` to `web/js/orch/codes.js` and `web/js/i18n/core-codes.js` in all 4 languages (`en`, `es`, `pt`, `fr`). Stopping `ghostdev-host` caused `GET /api/sessions` to return `500` `{ code: "session.backendUnavailable" }` |

### Sample E2E console output

```text
STACK READY: { origin: 'http://127.0.0.1:37683', filesRoot: '/tmp/ghostdev-host-stack.ucYZD9/files' }
1. Main page loaded: GHOST.dev — terminal
2. UI-created shell session attached & prompt visible: { session: 'g-dev-1', totalFrames: 2, cols: 110, rows: 35 }
3. Shell typed & echoed OK
   Paste OK
   Resize OK: { beforeCols: 110, afterCols: 68 }
4. Reload OK! Session persisted & redrawn.
5. Kill shell: { status: 200, body: { ok: true } }
   Confirmed removed from /api/sessions!
6. Added project: 200 3fu07qhj
   Workspace ready: { id: 'i8ul1veb', gwSession: 'gw-i8ul1veb-1' }
   Setup artifact: { exists: true, setupExit: '0' }
   Hook state received: { name: 'gw-i8ul1veb-1', state: 'input', source: 'hooks', usage: true }
   Fake agent echoed & finished turn!
   Workspace session persisted across reload & redrew!
   Agent exit file after quit: 0
   Shell after agent exit works!
   Delete workspace: { status: 200, body: { ok: true } }
   Workspace session removed!
--- CONSOLE LOGS --- []
--- NETWORK ERRORS --- []
```

## Fixes in this task

| File | Change | Test |
|---|---|---|
| `server/lib/launch.js` | Call `terminal.launch(session, { dir, cwd, env: shared })` when available instead of `newSession` with `run-agent.sh`, and retry duplicate names on `session.exists` | `server/test/launch.test.js`, `server/test/terminal-host.test.js` |
| `web/js/orch/codes.js`, `web/js/i18n/core-codes.js` | Add backend-neutral translations for `session.backendUnavailable` in `en`, `es`, `pt`, `fr` | `web/js/orch/test/codes.test.js` |
| `scripts/dev-host-stack.sh` | Dev script launching `ghostdev-host` + Node server + gateway in a throwaway dir on a free loopback port with clean shutdown | Verified under clean `PATH` hiding `tmux`, `ttyd`, `nginx` |

No faults were found in `desktop/host`, `server/lib/host-driver.js`, `server/lib/gateway.js`, `web/term/`, or `web/js/terminal/`.

## Measurements

Baseline figures on Linux (`ghostdev-host` debug build, Node `v20.19.2`, loopback, against [ADR 0001 section 9](../adr/0001-desktop-app.md#9-where-the-performance-cost-really-is)):

### Memory with 30 sessions

Measured from `/proc/<pid>/status` (`VmRSS`, `Threads`) and `/proc/<pid>/smaps_rollup` (`Pss`):

| State | `ghostdev-host` RSS | `ghostdev-host` PSS | `ghostdev-host` threads | Node server RSS | Node server PSS |
|---|---:|---:|---:|---:|---:|
| 0 sessions | 6.95 MB | 4.89 MB | 22 | 65.39 MB | 23.12 MB |
| 30 idle bash sessions | 23.42 MB | 21.22 MB | 112 | 75.96 MB | 33.38 MB |
| 30 sessions after ~120 KB output each (3 000 lines × ~45 B) | 212.79 MB | 210.60 MB | 112 | 76.84 MB | 34.25 MB |

Note on the active figure: each session allocates a `vt100` parser at `200×50` with `1 000` lines of scrollback (~200 × 1 050 cells ≈ 6 MB once full) plus the raw output ring, which accounts for ~6.3 MB/session once all 30 scrollbacks are populated. Node server memory stayed around 77 MB (well under the 300 MB steady threshold).

### `GET /api/sessions` latency with 30 sessions

Measured from the browser page over the gateway (`fetch('api/sessions')`, returning all 30 sessions):

| Mode | Samples | Min | p50 | p95 | Max | Avg | ADR §9 threshold |
|---|---:|---:|---:|---:|---:|---:|---:|
| Warm cache (back-to-back) | 50 | 0.90 ms | 1.20 ms | 1.70 ms | 2.30 ms | 1.26 ms | < 100 ms p95 |
| Uncached (1.1 s interval, hits host every time) | 15 | 2.10 ms | 3.00 ms | 35.40 ms | 35.40 ms | 6.31 ms | < 100 ms p95 |

### Keypress-to-echo latency

30 single-character keypresses sent to an attached bash session in headless Chromium through `web/term/` → `ws://127.0.0.1:<wsPort>/attach` → `ghostdev-host` → PTY → bash → echo back to xterm.js:

| Path | Samples | Min | p50 | p95 | Max | Avg |
|---|---:|---:|---:|---:|---:|---:|
| CDP `Input.dispatchKeyEvent` → xterm buffer updated | 30 | 2.44 ms | 3.23 ms | 19.09 ms | 19.48 ms | 5.96 ms |
| Inside iframe (`term.onData` → `term.onWriteParsed`) | 14 | 1.40 ms | 2.40 ms | 16.40 ms | 16.40 ms | 4.44 ms |

## Screenshots

| Shell session over gateway + host | Workspace with fake agent (`launch` + hooks) |
|---|---|
| ![Shell session on host stack](img/host-stack-shell.png) | ![Workspace with fake agent on host stack](img/host-stack-workspace.png) |

## Not run

- **Windows:** ConPTY, named-pipe listener with owner-only ACL, Job Objects, PowerShell / `cmd.exe` / Git Bash shells, `.cmd` launchers, path and symlink edge cases.
- **Real coding agents:** Claude Code, Codex, Gemini CLI, opencode (real TUI redraws, real hook traffic, real permission dialogs, OSC 52 copy from real agents).
- **Tauri 2 desktop shell:** WebView2, dynamic capability grants (`add_capability`), `window.ghostdevShell` bridge, tray icon, quit dialog, deep links, auto-updater, NSIS installer.
- **Other browsers and devices:** Firefox, Safari, mobile viewports, touch scrolling.
- **Previews over host:** `ports` / preview proxy with `GHOSTDEV_TERMINAL=host`.
- **Host release build:** measurements used the `debug` binary (`target/debug/ghostdev-host`); a `--release` build was not benchmarked.
