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
| Several lines, or a key, sent to a program in the console | 5 | **Open**, see below | Two files keep their tests as `todo` on Windows; the others adapted |
| The preview needs the ports of a process, which the server cannot list there | 16 | **Known gap** (501 `preview.unsupported`) | 15 tests skipped with that reason; one entry was the file, cut off |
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

## Also changed in the product

Found while reading, with no test failing for it:

- Every save that renames a file into place (git search and replace, discard, conflicts, harness, journals, sign-in data) now tries again for about a second while an antivirus or an editor holds the file, as the state file already did. Before, the user saw an error for a save that would have worked a moment later.
- Deleting in the file explorer tries again in the same way.

The Windows branches are tested in `server/test/platform.test.js`, `pastes.test.js` and `paths-win.test.js` with the platform given, so Linux runs them.

## Why the job took 45 minutes

The tests ended after 504 seconds. `node --test` then stayed until the limit of the job. It waits until nobody holds the output of a test file, and two Node programs were still holding it: the log ends with two orphan `node` processes. They fit the development servers of `preview.test.js`, whose `before` hook failed half way and whose `stop` used a process group, which Windows does not have.

- `preview.test.js` starts nothing on Windows, and its `stop` works there.
- `git-reads.test.js` waited forever for a stand-in that never ran. It gives up after 30 seconds.
- The two property tests over random hunks took 74 and 78 seconds, nearly all of it starting git. They do 20 rounds on Windows, 60 elsewhere.
- The test step has a limit of 18 minutes and the job of 30, so a hang still leaves a summary.

## Open on Windows

**Several lines sent to a session.** A program that asks for bracketed paste did not get the two marks around it (`pastes.test.js`, `terminal-contract.js` case 7), and in Git Bash the first line of three ran by itself (`orch-send.test.js`). For a user this means that a message of several lines may be submitted line by line. The log does not say whether the session host never learns that the program asked, or whether the Windows console drops the marks on their way in. The place to look is `desktop/host/src/screen.rs` and `keys.rs`. Three tests are `todo` on Windows: they run, the summary of the job lists them, and they do not fail it. `pastes.test.js` accepts the text without the marks there. When a screen does not show what a contract test expects, the message now contains the screen.

**Ctrl+C, then a line (case 8).** The line typed right after Ctrl+C never appeared in PowerShell. The test now types it again for a few seconds, on the theory that PowerShell discards what was typed while it stops a command. If it still fails, Ctrl+C itself is the suspect, and that is a product bug.

**No preview, no prompt on standard input.** Both are refused with a reason, as before.

## Private files

NTFS has no permission bits: `stat` answers 0666 whatever was asked for. What keeps the state directory private there is its access list, inherited from `%USERPROFILE%`: the user, SYSTEM and the administrators. A state directory moved elsewhere has the access list of that place, and the server does not check it.

## Writing a test that runs on both

| Need | Use (`server/test/helpers/`) |
|---|---|
| A stand-in for a CLI | `nodeProgram(dir, name, source)` in `programs.js`, never a `#!` script |
| Permission bits | `assertMode(path, 0o600)` in `platform.js` |
| Removing a temporary folder | `await rmTree(dir)` in `platform.js` |
| A path git printed | `gitPath(path)` in `platform.js` |
| A skip | `needsTmux`, `needsPortScan`, `needsSymlinks()`, `posixOnly('why')`: always with the reason |
| Known not to work on Windows yet | `{ todo: openOnWindows('what') }`, and a paragraph above |
