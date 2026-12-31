# The server tests on Windows

Triage of the first complete run of `cd server && node --test` on Windows: the `server-tests` job of `.github/workflows/desktop.yml`, `windows-latest` (Windows Server 2025, Node 20.19.2, git 2.56.1), sessions on the Rust session host. Result of that run: 750 tests, 560 passed, 161 failed, 2 cancelled, 27 skipped.

**State: nothing below has run on Windows yet.** The causes were read from the log of that run and from the code. The fixes were checked on Linux only, where the Windows branches of the product are exercised with the platform given as a parameter. The next CI run decides.

## Root causes

163 entries: the 161 failures and the 2 files cut off by the time limit.

| Root cause | Entries | Product or test | What was done |
|---|---|---|---|
| A path with a backslash passes the check of the git routes: `\etc` is one ordinary name when only `/` is split on | 13 | **Product** | `modules/git/paths.js`: `\` and `:` are refused on Windows. The same hole, not hit by a test, closed in `modules/harness/files.js` |
| A path shown or sent back in the wrong form: git's `C:/...` compared with `C:\...`, or `src\ok.js` where the interface expects `src/ok.js` | 5 | **Product** | `nativePath` in the git module (branches, checkout, "inside the repository at") and in `lib/projects.js`; `relIn`/`relBelow` for harness hooks, chat and timeline |
| The user's status line ran in `cmd.exe` | 4 | **Product** | `bin/ghostdev-statusline` uses Git Bash, as Claude Code does, and `cmd.exe` only without it |
| Symbolic links: `O_NOFOLLOW` does not exist, and creating a file through a dangling link creates its target | 3 | **Product** | `openNoFollow` (`lib/util.js`), `createNew` (`lib/fsapi.js`), `linkText` (`modules/git/paths.js`) |
| The path of a pasted image was escaped for a POSIX shell (`C:\\work\\x.png`) | 1 | **Product** | `modules/pastes.js`: as it is, or in double quotes |
| A prompt longer than a Windows command line (32,767 characters) started a session that ended at once, with no reason | 1 | **Product** | `lib/launch.js` refuses it: 400, `agent.commandTooLong` |
| Several lines, or a key, sent to a program in the console | 5 | **Product**, fixed but not confirmed, see below | Two files keep their tests as `todo` on Windows; the others adapted |
| The preview needs the ports of a process, which the server cannot list there | 16 | **Product**, fixed but not run on Windows | `lib/inspector.js` asks the session host (`ports`) wherever the terminals are its own, on Linux too. The 15 preview tests run on it; one entry was the file, cut off |
| Stand-in programs written as `#!` or `sh` scripts (agent CLIs, `gh`, a recording `git`) | 25 | Test | `test/helpers/programs.js`: Node source behind a small compiled launcher, or a `.cmd` where there is no compiler |
| Looking for a file named `git` on `PATH` (it is `git.exe`); every test of two files fell with the `before` hook | 25 | Test | `onPath`, `gitOnlyPath` |
| Permission bits asserted or set with `chmod` | 19 | Test | `assertMode`; the executable bit goes through the index (`commitExecutable`) |
| Values of a Linux machine: `node`, `/usr/bin`, `/etc`, `:` in `PATH`, load average, `C:/` in the output of git | 14 | Test | Expectations per platform |
| `/bin/sh`, `pwd`, signals and pids of a POSIX shell inside a test | 8 | Test | Node scripts, or Git Bash; two are POSIX only and skipped |
| A Unix socket in a folder (`listen EACCES`) | 8 | Test | A named pipe on Windows |
| A folder removed while something in it is open (`EBUSY`, `ENOTEMPTY`) | 6 | Test | `rmTree` waits without blocking the event loop. `rmSync`'s own `maxRetries` blocks it and does not retry `EBUSY` of a folder |
| File names Windows refuses (`"`, `:`, `*`, bytes that are not UTF-8) | 5 | Test | Names that exist there; the non-UTF-8 one skipped |
| Links made by a test: the target gets a drive, and git checks links out as text by default | 3 | Test | `core.symlinks` in the sandbox, target read back from the link |
| `ECONNRESET` instead of a 413 | 2 | Test | The test closed the connection with the body unread. A browser keeps it and gets the answer |

### The run with 776 tests

723 passed, 2 failed, 48 skipped, 3 `todo`. Both failures were in the tests:

| Test | Cause | What was done |
|---|---|---|
| `agent-trust.test.js`, end to end: 400 `fs.pathRequired` | The harness copies `process.env` into a plain object, where the variable is `Path`, so `box.env.PATH` was `undefined` and the server had no git. Adding the project failed unnoticed, and the call after it had no project id. The same `PATH` gives the same 400 on Linux | The harness spells it `PATH`; the test checks that the project was added |
| `assistant.test.js`, "an agent that cannot continue its conversation is started plain": 409 `assistant.agentMissing` | The stand-in agent was `/bin/sh` with a script; the server rightly says it is not installed | A Node script |

### The run of desktop-v0.1.0-preview.17

Two failures, both from causes in the product. The fixes were checked on Linux only.

| Test | Cause | What was done |
|---|---|---|
| `resume.test.js`, "shells come back empty in the folder they were in": the folder never changed after `cd` | The tests use Git Bash there. The session host started the shell of a workspace without the variables of the default shell (`shellEnv`), where its prompt hook is; and the hook told `$PWD`, a path such as `/d/a/x` that Windows does not know | `launch` adds `shellEnv` of `setDefaults` to the default shell; the hook tells the path of `pwd -W`, with OSC 9;9 as the other shells do. The test waits for the prompt before typing, and its loose session is the default shell: a bare `cmd.exe` has no hook |
| `assistant.test.js`, "ending a session or archiving a workspace waits for the user": no `notice` | `GET /events` counted a client only once its first data was gathered, and lost what was emitted meanwhile. Gathering takes longer since `restore` is part of it. The same on the session host on Linux | The client counts from the start; what is emitted meanwhile follows the first data (`lib/events.js`) |

### The first run of `ci.yml` (53003978093)

1356 passed, 1 failed, 96 skipped. The same job in `desktop.yml` passed on the same commit, with the same Node, host, limits and command.

| Test | Cause | What was done |
|---|---|---|
| `statusline.test.js`, "without a server, a settings file or a command": exit 1 and no output after 10.5 s | The user's `echo` in Git Bash printed nothing in the 10 seconds the wrapper gives it, and was ended. The starts right before and after took a fraction of a second, so one start hung; why is not known | The tests of that file try exactly that case once more and say so in the output. The wrapper is unchanged |

## Also changed in the product

Found while reading, with no test failing for it:

- Every save that renames a file into place (git search and replace, discard, conflicts, harness, journals, sign-in data) now tries again for about a second while an antivirus or an editor holds the file, as the state file already did. Before, the user saw an error for a save that would have worked a moment later.
- Deleting in the file explorer tries again in the same way.

The Windows branches are tested in `server/test/platform.test.js`, `pastes.test.js` and `paths-win.test.js` with the platform given, so Linux runs them.

## Why the job took 45 minutes

The tests ended after 504 seconds. `node --test` then stayed until the limit of the job. It waits until nobody holds the output of a test file, and two Node programs were still holding it: the log ends with two orphan `node` processes. They fit the development servers of `preview.test.js`, whose `before` hook failed half way and whose `stop` used a process group, which Windows does not have.

- `preview.test.js` starts its servers as sessions of a session host there, which ends them with their children.
- `git-reads.test.js` waited forever for a stand-in that never ran. It gives up after 30 seconds.
- The two property tests over random hunks took 74 and 78 seconds, nearly all of it starting git. They do 20 rounds on Windows, 60 elsewhere.
- The test step has a limit of 18 minutes and the job of 30, so a hang still leaves a summary.

## Open on Windows

**Several lines sent to a session.** Cause found in the sources; the fix is type-checked for Windows and unit-tested on Linux, and has not run on Windows. See "Several lines as one paste" below.

**Ctrl+C, then a line (case 8).** The line typed right after Ctrl+C never appeared in PowerShell. The test now types it again for a few seconds, on the theory that PowerShell discards what was typed while it stops a command. If it still fails, Ctrl+C itself is the suspect, and that is a product bug.

**No prompt on standard input.** Refused with a reason, as before.

**The preview.** Written and tested on Linux over the session host (`GHOSTDEV_TEST_TERMINAL=host`); its Windows side, `GetExtendedTcpTable` filtered by the job of the session, has a test of its own in `desktop/host/src/session.rs`. The port list names the program (`node.exe`) and not its command line, which Windows does not give away as `/proc` does. Without a session host the server still answers 501 `preview.unsupported`.

## Several lines as one paste

### What the run showed

Case 7 of the contract, a Node program that asks for bracketed paste: `typed "one\\rtwo[201~three\\rfour"`. The whole text arrived, both marks were gone.

### Why

Read in the sources of Windows Terminal, which conhost and ConPTY are built from (tags v1.18, v1.19, v1.21, v1.22 and `main`), and of libuv:

1. **The host does learn that the program asked.** `?2004h` goes through to the terminal side of ConPTY whatever the input mode of the program is: `AdaptDispatch::_ModeParamsHelper`, `XTERM_BracketedPasteMode` returns `!IsConsolePty()` up to v1.21, and from v1.22 output is passed on as it is. `Modes::bracketed_paste`, read from the output, is the right thing to track.
2. **The marks are dropped on the way in.** `InputStateMachineEngine::ActionCsiDispatch` hands a sequence to the program unchanged only when that has set `ENABLE_VIRTUAL_TERMINAL_INPUT`. Otherwise it translates the ones it knows into keys. `ESC[200~` is not one of them (`_GetGenericVkey`), and nothing is written.
3. **Node 20 does not set that flag.** Raw mode in its libuv (`src/win/tty.c`) reads key events with `ReadConsoleInputW`. Of the versions looked at, 20.19.2 and 22.12.0 have no terminal input mode and 24.4.0 does (`UV_TTY_MODE_RAW_VT`). A program that sets the flag got its marks before, too.

### The fix

A key event is delivered in either mode. ConPTY accepts one written as `ESC [ Vk;Sc;Uc;Kd;Cs;Rc _` (win32-input-mode, `doc/specs/#4999` in the Windows Terminal repository) and announces that with `?9001h` when it starts. So on Windows, once `?9001h` has been seen, `keys::for_console` writes each character of a mark as such an event: virtual key 0 and the character, the events conhost itself makes for a sequence it passes on. It is applied where a session's input is written, so a paste made in the browser terminal is covered as well as `send`. A console that never says `?9001h` gets the marks as before.

What this does not solve:

- A program that never asks for bracketed paste, PowerShell's line editor among them, still gets one Enter per line. That is the same on Linux.
- A program that is blocked in a read with terminal input on may get the `ESC` of a mark in a read of its own, with the rest right behind it. A program that takes a lone `ESC` for the Escape key without waiting would be misled. Node waits on the console handle instead and is not affected.

### `orch-send.test.js`

Git Bash is another matter: the MSYS2 runtime does set the flag (`fhandler/console.cc`, `set_input_mode`), so the marks should have reached it before. The likely cause is the test. It pasted as soon as it saw the output of its first command, before the next prompt, and bash has bracketed paste off between the two; the prompt of Git Bash takes a while. The test now waits for the prompt. This is an inference: the log does not contain the screen.

"an escape sequence cannot close the paste early" is the third `todo`. It already passed on Windows, but proves little there: it only checks that a file does not exist after 700 ms. It needs the first test to pass; there is nothing of its own to fix.

### What to look at in the next run

- All three `ok`: take the `todo` off both files, and let `pastes.test.js` ask for the marks on Windows too.
- Case 7 still prints `typed "one...` without marks: log the first bytes of a session. If they have no `ESC[?9001h`, the console is older than win32-input-mode, and a newer `conpty.dll` with its `OpenConsole.exe` next to the binary is the way out (`portable-pty` loads one if it is there).
- Case 7 prints the marks as `ESC[0;0;27...` text: the console did not parse the events.
- Only `orch-send` fails: print the screen and `bind -v | grep bracketed` in that shell.

## What the skipped tests say

48 skipped in the run with 776 tests. Since then the preview tests and "after a reboot it is not started by itself, and opening it resumes" (`assistant.test.js`), which was no tmux test, lost their skip: 16 fewer. "A session closed in tmux while the server was down" lost its skip too, now that the start of the session host is known (not run on Windows yet). Still missing on Windows:

| Skipped | Tests | What is missing |
|---|---|---|
| "/proc: Claude is found in the process tree of a pane" | 1 | Finding Claude Code under another program, in a session ghostdev did not start. On Windows only the name of the program in front counts |

The other 30 are not missing features: "/proc: the ports the processes below a pid listen on", which tests `/proc` itself, 17 cases of the contract on tmux, 2 more tests of tmux itself, 2 of `run-agent.sh`, 5 marked POSIX only, and 3 that need Chromium.

## 2026-12-29: the run with 896 tests

814 passed, 13 failed, 1 cancelled (a file cut off at 180 seconds), 65 skipped, 3 `todo`. The fixes below have not run on Windows yet.

**Several lines as one paste: confirmed.** The three `todo` tests came out `ok` (case 7 of the contract and two of `orch-send.test.js`). The marks are off, and `pastes.test.js` asks for the bytes of the marks on Windows too. What "Open on Windows" and "Several lines as one paste" above say about this not having run there is history.

| Entries | Cause | How sure | What was done |
|---|---|---|---|
| 11 tests of `browser-e2e.test.js`, and the file cut off | Chrome ran but never answered on its pipe: `Browser.setDownloadBehavior: no answer after 15000 ms` in ten; the picture test had no page to photograph. See below. Eleven waits of 15 seconds used up the time of the file | The silence is in the log. The reason is inferred from Chromium's source | Product: `browserEnv` keeps the home of the account on Windows |
| "a rollout becomes steps…" | The test's folder `/work/demo` has no drive, and the file was resolved to `D:\work\demo\app.js` | From the log and the code | `relInside` in `modules/chat/codex.js` resolves the folder too. A real session has a drive and was not affected |
| "workspaces, projects, sessions and exec" | The probe looked at the screen once, 300 ms after typing; the shell had printed nothing yet | From the test; the empty screen is in the log | Test: it looks until the text is there, 15 seconds at most |

### Why Chrome did not answer

The pipe itself is right: without `--remote-debugging-io-pipes`, Chromium on Windows takes descriptors 3 and 4 from the C runtime (`devtools_pipe_handler.cc`), and Playwright and Puppeteer start it from Node in the same way. No debugging port is needed.

Google Chrome refuses remote debugging on its default profile, and also when it cannot tell which that is (`is_default_user_data_dir.value_or(true)` in `remote_debugging_server.cc`). It then prints one line and runs on. To tell, it asks Windows for the user's `AppData\Local`. ghostdev started it with `USERPROFILE` set to a folder of its own that has no `AppData\Local`, and the lookup most likely fails there. That last step was not seen: the line Chrome prints was not in our error message. It is now.

The browser also gets `--do-not-de-elevate` and `--edge-skip-compat-layer-relaunch` on Windows, as Playwright passes: either relaunch would lose the pipe.

If it still does not answer, read the end of "it did not answer in 30 seconds: …". The later steps of these tests (downloads, frames, permissions) have never been reached on Windows and may show failures of their own.

### The 17 new skips

| Skipped | Tests | Kind |
|---|---|---|
| `accounts.test.js` | 7 | The stand-ins are `sh` scripts. Nothing says the feature is missing; it is untested on Windows |
| `agent-codex-e2e.test.js`, `handoff.test.js` | 3 | The same. They had no reason in the report; now they do |
| `usage-codex.test.js`, the exchange | 1 | The same, a `#!` script |
| Scrolling in tmux (4), `redraw` of the contract on tmux | 5 | tmux only |
| A terminal of ttyd through the tunnel | 1 | tmux only |

So 6 are tmux only and 11 were tests to port with `nodeProgram`; those 11 are now ported (below). None is a feature known to be missing. "a port of the workspace's own processes…" of `browser-e2e.test.js` is skipped from now on with `needsPortScan`: without the scan the browser opens none of the workspace's own ports on Windows, which is part of the missing preview feature.

## 2026-12-29: the stand-in tests run on Windows too

The 11 tests skipped only because their stand-in agents were POSIX shell scripts are ported to `nodeProgram` (`test/helpers/programs.js`), the way `assistant.test.js` was. They keep every assertion; only the stand-ins and the platform-dependent bits changed. Verified on Linux (tmux): `accounts` 17/17, `handoff` 2/2, `agent-codex-e2e` 1/1, `usage-codex` 5/5, and the whole server suite green.

| File | What changed |
|---|---|
| `test/helpers/fake-clis.js` | `claude` and `codex` are Node programs: each parses the command line as the shell wrapper did, sets `GHOSTDEV_FAKE_*`, then hands over to `fake-agent.js` / `fake-codex.js` in the same process (the `exec` of before). Used by `handoff`, `agent-codex-e2e` and `scripts/ui-interop-check.mjs` |
| `handoff.test.js`, `agent-codex-e2e.test.js` | The skip is gone; the stand-ins come from `fake-clis.js` |
| `usage-codex.test.js` | The app-server stand-ins (`good`, `silent`, `gone`) are `nodeProgram`s; `askAppServer` starts them through `spawnPlan` |
| `accounts.test.js` | The `claude`, `codex`, `agy`, `pi` and `qwen` stand-ins are Node programs that log the call, answer the auth commands and dump their environment as the shell ones did. The boot `PATH`/`SHELL` override is POSIX only: on Windows the harness's own PATH and Git Bash stand. Permission bits go through `assertMode`. "qwen: an unreadable home" is `posixOnly` (chmod 0o000; NTFS has no bits to take away) |

One bug found while porting: a stand-in that read one line with `readline` resolved empty, because `rl.close()` emits `close` synchronously and that handler answered before the `line` handler. The line is resolved before closing now.

### What the next Windows CI run should show

- These tests **run instead of skipping**: `accounts` (except the unreadable-home one), `handoff`, `agent-codex-e2e`, the `usage-codex` exchange. The skip count drops accordingly.
- They pass. The parts that have never run on Windows, to watch if one fails:
  - The sign-in terminal types `typedLine` into Git Bash, which starts the stand-in. With the C# launcher it is `claude.exe`; without a compiler it is `claude.cmd`, and `cmd.exe` takes no argument with `%`, `!`, a quote or a line break — the catalogue's arguments have none, so the fallback is enough here.
  - A sign-in flow ends by the status recheck (`accounts.js`), not by the POSIX wrapper's `[ghostdev] finished with status` line, which Windows does not print. If a flow hangs, look at whether the recheck sees the new state.
  - The environment dump (`claude-env`, `agy-env`) is compared with a `path.join` of the state directory: on Windows both sides have backslashes. If `CLAUDE_CONFIG_DIR` is munged by the shell, that line is the one to read.
  - The `usage-codex` exchange starts the stand-in with `app-server`; the launcher passes the command line through, and the stand-in ignores it and reads stdin.

## 2026-12-29: the run with 1017 tests

944 passed, 6 failed, 67 skipped. The run before it had 946 tests: 881 passed, none failed, 65 skipped. The fixes below have not run on Windows yet. The ported tests of the section above were not in this run.

| Test | Cause | How sure | What was done |
|---|---|---|---|
| `api.test.js`, the file | Its `after` hook removed the folder while a server was still writing `state.json` into `state-6` (`ENOTEMPTY`, and `[store] cannot write` right after it). Every test in it passed | In the log | Test: it waits for `app.stop()`, then `rmTree` |
| "tabs, slow pages and downloads…" | Chrome asked `www.google.com` for something of its own while `big.bin` was opened. The proxy refused that, and the refusal was reported as the answer for `big.bin`: any refusal since the navigation began was taken for its reason. It had passed in the run before | The address is in the log, the mechanism in the code; reproduced on Linux with a page that keeps asking for a blocked address. What Chrome wanted there is not known | **Product**, every system: only a refusal of the address the tab asked for, redirects included, counts (`tab.asked`) |
| "the paths go in front of the cursor…" | The test sent `docs\a.txt` to a route that takes `/`, as the interface sends | In the log and the code | Test. The steps after it have not run on Windows |
| "requests expire…" | The request of a session that ended goes only at a second `sessions` event at least `GONE_MS` after the first. That event is sent only when the list changes. On Linux a second one happened to follow a second later | Code, and the events counted on Linux; that none followed on Windows is inferred | **Product**, every system: `files-drop/gone.js` looks again by itself. A list that cannot be read no longer counts as an empty one |
| "the poller reads both records…", "a quota stop is reached…" | The stand-in files were named with `/`, the product asks for them with `path.join` | Code | Test |

### Found while reading, with no test failing for it

- **The Qwen usage reading in Git Bash.** The line typed is `qwen … -i /usage`, and Git Bash turns an argument like `/usage` into `C:/Program Files/Git/usage` for a Windows program. Qwen would have taken that for a prompt, which calls the model. The terminal now has `MSYS_NO_PATHCONV` and `MSYS2_ARG_CONV_EXCL`. PowerShell, the default, was not affected.
- **A file dropped on a Git Bash terminal.** Its path went in bare (`C:\w\x.txt`), and bash drops the backslashes. At a shell of Windows a path is always quoted now; agents get it as before. (2026-12-30: and in the quotes of the shell that is in front, so `cmd.exe` no longer gets single quotes; see [files-drop.md](../files-drop.md#how-a-path-is-written). Unit tests only: not run on Windows.)

### The two new skips

- "opened in a terminal of its own, read and closed" (`usage-qwen-screen.test.js`), skipped off tmux. So the way Windows takes, a line typed into a shell on the session host, had no test at all. It has one now, and it runs on Windows with Git Bash and on Linux where `GHOSTDEV_HOST_BIN` is set.
- "a terminal of the other machine (ttyd)…" (machines). It is about ttyd and tmux, which Windows does not have.

### The ported tests, before their first run there

- `handoff`, `agent-codex-e2e`: the folder of the stand-ins was removed before the sessions that ran them had ended, which Windows refuses. `fakeClis()` gives a `remove()` to call after the cleanup. `usage-codex` removes its folder with `rmTree`.
- `accounts`: the `PATH` on Windows is git and System32 only, so a CLI of the runner is not found; the stand-ins answer `--version`, which otherwise wrote the environment file the test reads; the file explorer is asked with `/`, for a refusal of the folder and not of the spelling; the terminal steps have 30 seconds.

### What to look at in the next run

- Skips: 52 expected. Of the 67, 14 were tests with the POSIX stand-ins (`accounts` 10, `handoff` 2, `agent-codex-e2e` 1, `usage-codex` 1) and one is the Qwen test. "qwen: an unreadable home…" stays skipped.
- The Qwen test: "did not open (none)" means the typed line did not start the stand-in, or Git Bash took more than 25 seconds.

## 2026-12-29: the run with 1037 tests

977 passed, 3 failed, 57 skipped. The six failures of the run before are gone. The fixes below have not run on Windows yet.

| Test | Cause | How sure | What was done |
|---|---|---|---|
| "only what was shown is allowed…" (`roots.test.js`) | The test links to `/etc`, which Windows does not have | In the log | Test: the Windows folder, System32, Program Files, ProgramData, the system drive and `C:\Users\Public` of the machine itself |
| "suggestions for a path field…" (`roots.test.js`) | `D:\a\_temp\x/` was compared as text with `D:\a\_temp\x\root` | In the log and the code | **Product**: `leadingTo` in `lib/roots.js` takes either separator, any case and `~/`, and answers in the spelling that was typed; the field drops what does not continue its text |
| "after a cut the same event stream…" (`relay-e2e.test.js`) | The test cuts every 100 ms. When the phone was not back from the last cut yet, there was nothing to cut and one connection fewer. The events all arrived: that is asserted one line before | Reproduced on Linux under load: 3 of 12 runs, 0 of 12 after | Test: it waits for the connection before it cuts it |

Also in the product: `D:` typed alone means the drive, not the folder the server is in on it (`expand`); and the folders below `AppData` where Windows and GnuPG keep keys cannot be allowed, as `.ssh` cannot.

A drive other than the system's may be allowed whole (`D:\`), on purpose.

Five tests of `roots.test.js` were skipped as tests of tmux and are not: they pass on the session host and run on Windows from now on. **52 skips are expected.** They are the project, worktree and file-drop paths outside the main root, so failures of their own are possible.

## 2026-12-29: the run with 1038 tests

983 passed, 3 failed, 52 skipped, as expected. The three failures of the run before are gone. The fixes below have not run on Windows yet.

| Test | Cause | How sure | What was done |
|---|---|---|---|
| "requests expire… and so do requests of ended sessions" (`files-drop.test.js`) | Not Windows. The session list is announced when it changes, at most once a second. A session that begins and ends between two announcements is in neither, and the request it left was only looked at on an announcement: it stayed until it expired. The earlier fix (`gone.js`) needed one announcement too | Reproduced on Linux: the test run alone fails every time, on tmux and on the host; the trace shows the kill and no announcement after it | **Product**: the periodic sweep of `files-drop.js` looks at the sessions too (every minute). That also covers a list that could not be read |
| "never into a draft, a dialog or a shell…" (`orch-messages.test.js`) | The stand-in agent took the next line while it was still reporting the end of the last turn. When that `Stop` arrived just after the dialog's `PermissionRequest`, the session was "input" again before the test looked, for good. A real agent reports one turn after the other | Same error at the same line on Linux, with the `Stop` held back about 0.1 s: 5 of 24 runs, 0 of 24 after. That it was this on Windows is inferred | Test: the stand-in handles its lines one at a time. 20 seconds were enough |
| "the owner's case…" (`roots.test.js`) | Node knows no owner on Windows. The dialog left the row out without a word | In the code | **Product**: `lib/win-owner.js` asks Windows PowerShell for the owner, and the dialog says "not known" when there is no answer |

The refusal of another user's home rested on the path alone (`C:\Users\…`). It now also uses the profiles Windows lists, so a profile on another drive is refused as well, and so is a folder that holds one. If PowerShell does not answer in 8 seconds, the path rule is what is left, and the log has a `[roots]` line.

What to look at in the next run: the PowerShell script has never run. If it fails, "the owner's case" fails with `null` and the reason is in the `[roots]` line. A folder made by an administrator can belong to `BUILTIN\Administrators`; the test accepts that, and the dialog shows it as somebody else's. **52 skips are expected.**

## Installing agent CLIs

`agent-setup-units.test.js` runs everywhere and checks the Windows plans, commands, launchers and messages as text; its test of `PATH` folders is POSIX only. `agent-setup-e2e.test.js` is skipped on Windows (its stand-in `npm` and `node` are POSIX scripts). So nothing of this has run on Windows. To try there by hand:

1. The setup terminal is PowerShell, and `[ghostdev] exit <n>` appears after a command that works, one that fails, and an `irm … | iex`.
2. An npm installation writes a `.cmd` into `%USERPROFILE%\.ghostdev\tools\npm`, and the agents list shows its version.
3. The private Node: `tar.exe` unpacks the zip, the antivirus does not hold the folder while it is renamed, and the launcher in `tools\bin` starts the CLI, also from a folder with spaces or `%` in its name.
4. An update while a session runs the CLI says so before, and the failure (`EBUSY`) is read as "in use".

## Private files

NTFS has no permission bits: `stat` answers 0666 whatever was asked for. What keeps the state directory private there is its access list, inherited from `%USERPROFILE%`: the user, SYSTEM and the administrators. A state directory moved elsewhere has the access list of that place, and the server does not check it.

## Writing a test that runs on both

| Need | Use (`server/test/helpers/`) |
|---|---|
| A stand-in for a CLI | `nodeProgram(dir, name, source)` in `programs.js`, never a `#!` script |
| Permission bits | `assertMode(path, 0o600)` in `platform.js` |
| Removing a temporary folder | `await rmTree(dir)` in `platform.js` |
| A path git printed | `gitPath(path)` in `platform.js` |
| Many tests that start agents | Several files: CI gives a whole file 180 s (`--test-timeout`), and a runner takes about one and a half times as long as Linux. Keep a file below 100 s here |
| A skip | `needsTmux`, `needsSymlinks()`, `posixOnly('why')`: always with the reason |
| Known not to work on Windows yet | `{ todo: openOnWindows('what') }`, and a paragraph above |
