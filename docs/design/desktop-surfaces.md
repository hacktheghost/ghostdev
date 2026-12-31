# Design: desktop surfaces

**Status: specification, partly built.** The first run exists as the setup page (`web/js/setup`, `web/css/setup.css`) and differs from section 1 in one thing that matters: it does not ask for a general projects folder and stop there, it takes a project folder, an agent and a first request, and ends in a running session. Its answer of `GET /api/setup` is the one in [api.md](../api.md#desktop-application), not the one sketched below, and installing and signing in to an agent use the pages that already existed. The default shell is chosen there. The update notice is built too. The rest is not. This document covers what only the desktop app has: the first run, the shell picker, the tray, native notifications, the update notice, and the top bar when there is no browser around it. Everything else is the same web interface.

It builds on `docs/adr/0001-desktop-app.md` and `docs/desktop-plan.md`: one host process owns the sessions, the window can close while agents keep working, the interface talks to the native side through a small bridge (`window.ghostdevShell`), and PowerShell is the default shell. Those two documents, as committed on this branch, recommend Electron; the task brief for this specification states the owner chose Tauri 2 with a terminal host in Rust. **The design does not depend on which one it is**: it needs a bridge with the calls listed in [What the bridge and the API must provide](#what-the-bridge-and-the-api-must-provide), and one behaviour differs by shell, noted in [Top bar](#top-bar-without-a-browser).

## Who uses it and what goes wrong without it

- A developer on Windows who installed ghostdev from an `.exe` and has never seen tmux, nginx or a state directory. In a browser, ghostdev assumes a server someone set up. On a fresh PC there may be no Git, no agent, and no project.
- The first five minutes decide whether they keep it. Deska installs agents for the user and requires an account; Orca is local-first with sign-in optional. ghostdev's position: no account, ever; the app finds what is installed, says plainly what is missing, and never installs anything without a click.
- After that, the desktop's job is to be quiet: agents work with the window closed, the tray says when one needs the user, and an update never kills work in progress without saying how much.

## Decisions

| # | Decision | Reason |
|---|---|---|
| 1 | The first run is **one page with four checks**, not a wizard of screens | Each check is independent and most are already green. A wizard makes the user press Next through things that are fine |
| 2 | Only the projects folder is required to continue. Git and agents can be skipped, with what is lost stated | "Missing Git blocks workspaces, not terminals" (desktop plan). A user without an agent can still open a terminal and install one |
| 3 | Installing an agent **shows the exact command** and runs it in a visible terminal | The user sees what runs on their machine and can read the output. No hidden npm in the background |
| 4 | Signing in to an agent happens **in a terminal tab**, started by ghostdev, which then watches for the result | Each agent's sign-in is its own interactive flow; wrapping it would break with every agent update |
| 5 | The shell is chosen in **three places with one meaning**: a default in Settings, a per-terminal choice in the "new terminal" menu, and a per-project choice for setup and check commands | These are the three questions users actually have |
| 6 | Closing the window keeps agents running and says so **once** | It is the behaviour users want and the one they do not expect |
| 7 | Quit and update share **one confirmation** that counts and names the agents that would stop | The same risk deserves the same words. The number is the message |
| 8 | Native notifications replace browser notifications in the app, with the same three triggers and the same settings | One mental model. The desktop adds action buttons where the system supports them |
| 9 | In the app the top bar is the title bar; machine meters move out of it | A PC's own CPU graph is not what a title bar is for; the space goes to the window controls and to what needs the user |

## Where it lives

```
web/js/desktop/         index.js (detects the bridge, registers everything below), firstrun.js, shells.js,
                        update.js, quit.js, i18n.js, package.json, test/
web/css/desktop.css     prefix dk-
web/js/app/attention.js calls bridge.setAttention and bridge.notify next to the existing code
web/js/settings/        the popover gains a "Desktop" section (see ui-critique.md, item 4, for the move to a dialog)
```

`web/js/desktop/index.js` does nothing when `window.ghostdevShell` is absent, so the browser build is unchanged. `document.documentElement.dataset.shell = 'desktop'` and `data-os="win32"` let CSS adapt.

## 1. First run

### When it shows

- On the first start (no `firstRunDone` in the app's settings), before the main interface.
- Again from the tray ("Check setup…") and from Settings → Desktop → "Check setup", as a dialog over the app instead of a full page.
- By itself when a later start finds Git gone (uninstalled) and the user creates a workspace: the same "Git" row appears inside the new-workspace dialog's error, with the same actions.

### Layout, desktop (window ≥ 720 px; the default window is 1280 × 800)

```
┌ ghostdev ───────────────────────────────────────────────────────────── ─ □ × ┐
│                                                                              │
│        👻  Set up ghostdev                                                    │
│        Agents run in terminals on this PC. Nothing leaves it,                │
│        and there is no account.                                              │
│                                                                              │
│   ┌──────────────────────────────────────────────────────────────────────┐   │
│   │ ①  Projects folder                                              ✓   │   │
│   │    C:\Users\dani\Projects                              [Change…]     │   │
│   │    7 git repositories found. Workspaces are created in               │   │
│   │    C:\Users\dani\Projects\.ghostdev-worktrees                        │   │
│   ├──────────────────────────────────────────────────────────────────────┤   │
│   │ ②  Git                                                          ✓   │   │
│   │    Git for Windows 2.47.1 · C:\Program Files\Git\cmd\git.exe         │   │
│   ├──────────────────────────────────────────────────────────────────────┤   │
│   │ ③  Shell                                                        ✓   │   │
│   │    (•) PowerShell 7      ( ) Windows PowerShell      ( ) Command     │   │
│   │    ( ) Git Bash                                         Prompt       │   │
│   ├──────────────────────────────────────────────────────────────────────┤   │
│   │ ④  Agents                                              1 of 4 ready  │   │
│   │    ✓ Claude Code   2.1.358 · signed in                               │   │
│   │    ! Codex         installed · not signed in            [Sign in]    │   │
│   │    – Gemini CLI    not installed                        [Install…]   │   │
│   │    – opencode      not installed                        [Install…]   │   │
│   │    Another agent? Add its command later in Settings → Agents.        │   │
│   └──────────────────────────────────────────────────────────────────────┘   │
│                                                                              │
│   [Check again]                                        [Open ghostdev  →]    │
│                                                                              │
└──────────────────────────────────────────────────────────────────────────────┘
```

Narrow (window 390–719 px, and the minimum window width is 390 px): the same four cards stacked full width, radio options one per line, each row's action button under its text at full width, and the two bottom buttons stacked with the primary one last and sticky at the bottom.

```
┌ ghostdev ──────────────── ─ □ × ┐
│ 👻 Set up ghostdev               │
│ Agents run in terminals on this  │
│ PC. Nothing leaves it, and there │
│ is no account.                   │
│ ┌──────────────────────────────┐ │
│ │ ① Projects folder         ✓ │ │
│ │ C:\Users\dani\Projects       │ │
│ │ 7 git repositories found.    │ │
│ │ [ Change…                  ] │ │
│ ├──────────────────────────────┤ │
│ │ ② Git                     ✓ │ │
│ │ Git for Windows 2.47.1       │ │
│ ├──────────────────────────────┤ │
│ │ ③ Shell                   ✓ │ │
│ │ (•) PowerShell 7             │ │
│ │ ( ) Windows PowerShell       │ │
│ │ ( ) Command Prompt           │ │
│ │ ( ) Git Bash                 │ │
│ ├──────────────────────────────┤ │
│ │ ④ Agents       1 of 4 ready │ │
│ │ ✓ Claude Code · signed in    │ │
│ │ ! Codex · not signed in      │ │
│ │ [ Sign in                  ] │ │
│ │ …                            │ │
│ └──────────────────────────────┘ │
│ [ Check again                  ] │
│ [ Open ghostdev              → ] │
└──────────────────────────────────┘
```

Sizes: page `max-width: 720px; margin: 0 auto; padding: 32px 24px` (narrow: `16px 12px`). Cards are one bordered block (`border: 1px solid var(--line-strong); border-radius: 6px; background: var(--surface)`) with rows separated by `1px solid var(--line)`, each row `padding: 12px 14px`. Title `h1` (16 px, the app's size), row titles `h2` (13 px, 600). Paths in `var(--mono)` 12.5 px inside `<bdi>`, wrapping anywhere. Buttons are `.btn` (28 px; 40 px on touch screens). The primary button is `.btn.primary`.

### Row states

Each row has a mark at the right: `✓` (`#i-check`, `var(--accent)`), `!` (`var(--warn)`), `✕` (`var(--danger)`), or a spinner while checking. The mark always comes with a hidden word ("Ready", "Needs attention", "Missing", "Checking").

**① Projects folder**

| State | Text | Actions |
|---|---|---|
| Checking | "Looking for your projects…" | none |
| Suggested | The first of these that exists: `%USERPROFILE%\Projects`, `\source\repos`, `\dev`, `\code`, `\repos`, `\git`, `\Documents\GitHub`. "{n} git repositories found." | **Change…** (native folder dialog) |
| Nothing found | "Choose the folder where you keep your code. ghostdev only reads and writes inside it." | **Choose folder…** (primary inside the row) |
| Chosen, empty of repositories | "No git repositories here yet. You can clone or create one later." `!` | **Change…** |
| Not writable | "ghostdev cannot write to this folder. Workspaces need it." `✕` | **Choose another…** |
| Path with problems | Over 200 characters, or on a network drive: `!` with "Long paths can break tools on Windows. A shorter folder is safer." / "Network folders are slow for git and may not support worktrees." | **Change…** |
| OneDrive or another synced folder | `!` "This folder syncs to the cloud. Worktrees create many files; consider a folder outside it." | **Change…** |

The row also says where worktrees go, because it is the first thing users ask after their disk fills: "Workspaces are created in `{path}`." with a **Change…** link that opens Settings → Desktop later; it is not editable here.

**② Git**

| State | Text | Actions |
|---|---|---|
| Found | "Git for Windows {version} · {path}" | none |
| Too old (below the version ghostdev needs for worktrees) | "Git {version} is too old for workspaces. Update it." `!` | **Download Git** (opens git-scm.com in the browser) · **Check again** |
| Missing | "Git is not installed. Without it you can open terminals but not create workspaces." `✕` | **Download Git** · **Install with winget** (shows the command, see below) · **Check again** |
| Found after install | The row turns green by itself: ghostdev checks again when the window regains focus and every 5 s while a "missing" row is on screen | |

**③ Shell**

A radio group of the shells found (`GET /api/shells`). PowerShell 7 first when present, else Windows PowerShell; the default is preselected and marked "(recommended)". A shell that is not installed is not listed, except PowerShell 7, which is listed disabled with "Not installed" and a link "Get PowerShell 7", because it is the better default and users do not know it exists. Under the group, one line for the chosen option:

| Shell | Line |
|---|---|
| PowerShell 7 | "Recommended. Agents and project commands run here." |
| Windows PowerShell | "Built into Windows. Works; PowerShell 7 is faster and handles Unicode better." |
| Command Prompt | "Basic. Some project setup commands written for PowerShell will not run." |
| Git Bash | "Unix-style commands. Comes with Git for Windows." |

**④ Agents**

One row per built-in agent of `GET /api/agents`, in the order Claude Code, Codex, Gemini CLI, opencode. The heading counts "{n} of {m} ready".

| State | Mark | Text | Action |
|---|---|---|---|
| Ready | ✓ | "{version} · signed in" | none |
| Installed, sign-in unknown | ✓ | "{version}" and, muted, "Sign-in is checked when you first use it." | **Sign in** (secondary) |
| Installed, not signed in | ! | "installed · not signed in" | **Sign in** |
| Not installed | – (muted dash, no colour) | "not installed" | **Install…** |
| Installing | spinner | "Installing… see the terminal below" | **Show terminal** |
| Install failed | ✕ | "The install did not finish." | **Show terminal** · **Try again** |
| Node.js missing (for agents installed through npm) | ! | "Needs Node.js, which is not installed." | **Download Node.js** · **Check again** |

Not having an agent is not an error state for the page: a dash, not a cross. Zero agents ready shows one line under the list in `var(--warn)`: "No agent is ready. You can still open ghostdev and use terminals."

### Installing an agent

**Install…** opens a small dialog (`.modal.small`, 440 px):

```
┌──────────────────────────────────────────────────┐
│ Install Gemini CLI                               │
│ ghostdev will run this in a terminal you can see:│
│ ┌──────────────────────────────────────────────┐ │
│ │ npm install -g @google/gemini-cli        [⧉] │ │
│ └──────────────────────────────────────────────┘ │
│ It comes from npm, published by Google. ghostdev │
│ does not check or change what it installs.       │
│                      [Cancel]  [Run in terminal] │
└──────────────────────────────────────────────────┘
```

- The command and its publisher come from the agent catalogue on the server (data need 3), never from text typed in the interface. The copy button copies it for users who prefer to run it themselves; **Check again** then finds the agent.
- **Run in terminal** opens a terminal strip at the bottom of the first-run page (240 px high, resizable, the real terminal component) running the command in the default shell. The row shows the spinner state. When the process exits 0 and the agent is found, the row turns green and the strip closes after 2 s unless the pointer or focus is in it. On failure the strip stays open.
- The same dialog serves "Install with winget" for Git.

### Signing in

**Sign in** opens the same terminal strip running the agent's own sign-in command (data need 3: for example the agent started with its login subcommand). A line above the strip says "Follow the steps in the terminal. Your browser may open." ghostdev checks the agent's sign-in state when the command exits and when the window regains focus. The row turns green, or stays amber with "Still not signed in." · **Try again**.

ghostdev never asks for, shows or stores an agent's credentials.

### Leaving the first run

- **Open ghostdev** is enabled as soon as the projects folder is valid. With Git missing or no agent ready, the button still works, and a line above it lists what will not work: "Without Git you cannot create workspaces." / "Without an agent, workspaces open a plain terminal."
- It saves the folder (the server's files root), the default shell, `firstRunDone`, and opens the main interface. If repositories were found, the "Add project" dialog opens with them listed (the existing `openAddProject`, which already discovers three levels deep); otherwise the home screen's existing empty state shows.
- **Check again** re-runs all four checks; focus stays on the button and a polite live region reports "Checked. {n} of 4 ready."
- Closing the window during the first run quits the app (nothing is running yet); the next start shows the first run again.

### Flow

1. Start → splash for at most 1 s while the host starts (the window shows its own background and the mark, no spinner unless it takes longer than 1 s; then "Starting…").
2. Host failed to start within 30 s → an error page with the host's last lines and **Try again** / **Copy details** / **Open log folder**. No first run.
3. First run page. All four checks start at once; each row fills in as its answer arrives (they are independent requests).
4. The user fixes what they want, or nothing.
5. **Open ghostdev** → main interface → "Add project" when repositories were found.

## 2. Shell picker

Three places, one list (the shells of `GET /api/shells`, each `{ id, name }`, plus "Custom…").

### Default shell (Settings → Desktop, and first run)

```
Default shell      [ PowerShell 7 ▾ ]
                   New terminals and agents start here.
                   Running terminals keep the shell they started with.
```

A `select`. "Custom…" reveals a text field for an absolute path to an executable and one for its arguments; the field validates on blur (exists, is a file) with the message under it. The change applies to terminals opened afterwards; the hint says so, because users expect open tabs to change.

### Per terminal (the "+" of a tab strip and the palette)

Today "+" in a workspace opens a menu of agents and "Shell". In the app, "Shell" becomes a group:

```
┌──────────────────────────────┐
│ Agents                       │
│  ◆ Claude Code        Alt N  │
│  ◆ Codex                     │
│ Terminals                    │
│  ❯ PowerShell 7     default  │
│  ❯ Windows PowerShell        │
│  ❯ Command Prompt            │
│  ❯ Git Bash                  │
└──────────────────────────────┘
```

- `Alt+N` opens the first item (the workspace's agent) as today. `Alt+Shift+T` (new) opens a terminal with the default shell.
- The palette lists "New terminal: PowerShell 7", "New terminal: Git Bash", … so a shell is two keystrokes away.
- The tab of a plain terminal shows the shell's short name ("pwsh", "cmd", "bash") instead of "Shell", and its icon stays `#i-terminal`. The Details panel's terminal list shows the same.
- On Linux and macOS the same menu lists what `GET /api/shells` returns there; with a single shell the group collapses to one "Terminal" item, as today.

### Per project (project settings dialog)

```
Setup command       [ npm install                                   ]
Runs in             [ Default shell (PowerShell 7) ▾ ]
                    This command runs when a workspace is created. It must be
                    written for the shell chosen here.
```

- Options: "Default shell ({name})" and each shell found. Stored on the project (data need 5).
- When the project's setup or check commands look written for another shell, a `.field-hint.warn` line appears. The test is deliberately simple and only warns: `&&` or `export ` with Windows PowerShell 5.1 or Command Prompt chosen; `$env:` or `;` separated cmdlets with Git Bash or Command Prompt chosen. Text: "This looks like a {other} command. It may fail in {chosen}."
- The task board and check runner show which shell a command ran in, next to its output ("ran in PowerShell 7"), so a failure caused by the wrong shell is recognisable.

### States

| State | What shows |
|---|---|
| Only one shell found | The picker is still shown in Settings (with one option), not in the "+" menu |
| The default shell was uninstalled | On the next start a toast with an action: "PowerShell 7 was not found. Using Windows PowerShell." · **Change** |
| A custom path stopped existing | The same toast; Settings marks the field `aria-invalid` |
| A terminal fails to start | The tab shows the existing failed state (`.state-card`) with the shell's error text and **Open with {default}** |

## 3. Tray icon and menu

### Icon

The ghost mark, drawn in white on dark taskbars and dark on light ones (the system's theme), with a status overlay in the lower right:

| Overlay | Meaning | Tooltip |
|---|---|---|
| none | Nothing needs the user | "ghostdev · 3 agents working" / "ghostdev · idle" |
| amber dot with a count (1–9, then 9+) | Sessions waiting for a permission or an answer | "ghostdev · 2 need you" |
| red dot | A session failed and nothing else waits | "ghostdev · 1 failed" |
| green ring | Finished work not yet seen (only when "Also notify when an agent finishes" is on) | "ghostdev · 1 finished" |
| grey, mark at 50 % | The host is not running | "ghostdev · not running" |

The same state drives the taskbar button's overlay icon and, for "needs you", one flash of the taskbar button. The overlays use shape as well as colour (dot with digits, plain dot, ring), so they can be told apart without colour.

### Actions on the icon

- **Click**: show the window and bring it to the front; if it is already in front, do nothing (not hide: a click that hides a window loses people's place).
- **Double click**: same as click.
- **Right click**, or **Shift+F10** / the Menu key with the icon focused: the menu.

### Menu

```
┌────────────────────────────────────────────┐
│ Open ghostdev                              │   default item (bold)
│ ────────────────────────────────────────── │
│ Needs you                                  │   heading, disabled; only when any
│   Fix login · Claude Code — permission     │   up to 5, oldest first; click opens
│   CSV export · Codex — question            │   that session
│   2 more…                                  │   opens the inbox
│ ────────────────────────────────────────── │
│ 3 agents working                           │   disabled status line
│ New workspace…                             │
│ ────────────────────────────────────────── │
│ ✓ Notifications                            │   check item: pauses all native notifications
│ ✓ Start with Windows                       │   check item
│ Check setup…                               │
│ Check for updates…                         │   or "Restart to update to 3.2.0…" when one is ready
│ ────────────────────────────────────────── │
│ Quit ghostdev                              │
└────────────────────────────────────────────┘
```

- The "Needs you" group and "more…" appear only when something waits. Each entry is "{workspace} · {agent} — {state}", cut at 48 characters in the middle.
- Native menus cannot hold rich content; states are words, not dots.
- Labels are translated with the app's language. Access keys (underlined letters) are assigned per language and listed with the strings.
- **Quit ghostdev** follows [Quit and close](#quit-and-close).

### Quit and close

**Closing the window** (× or `Alt+F4`) hides it; agents keep running. The first time only, a native notification says so:

> **ghostdev is still running**
> Your agents keep working. Open it from the tray icon, or quit from its menu.
> [Settings]

Settings → Desktop has "When I close the window": "Keep running in the tray" (default) or "Quit ghostdev". With "Quit", closing follows the quit flow below.

**Quit** with nothing running quits at once. With running sessions it asks, in an app dialog (the window is shown first if hidden):

```
┌──────────────────────────────────────────────────────┐
│ Quit ghostdev and stop 3 agents?                     │
│ These are still working and will stop:               │
│   ● Fix login · Claude Code — working, 4 min         │
│   ● CSV export · Codex — waiting for you             │
│   ● Docs · Claude Code — working, 12 s               │
│ Their conversations can be resumed next time.        │
│ Terminals running other programs will close too (2). │
│                                                      │
│           [Cancel]  [Keep running in tray]  [Quit]   │
└──────────────────────────────────────────────────────┘
```

- Focus starts on **Cancel**. **Quit** is `.btn.danger`. **Keep running in tray** hides the window instead.
- The list shows at most 6 sessions, then "and {n} more". An agent "working" is listed before one that is idle. Idle agents at a prompt are counted in the sentence but listed last.
- "Their conversations can be resumed next time." appears only for agents with `resumeArgs` (Claude Code, Codex); for others the line reads "{agent} cannot resume: its conversation will be lost."
- Windows shutdown or sign-out cannot wait for a dialog: the app registers a shutdown reason ("3 agents are working") so that Windows shows it on its own "closing apps" screen, and stops the sessions when Windows insists.

## 4. Native notifications

Same triggers as the browser's (`web/js/app/attention.js`): a permission request, a question, a failure, and finished work when the user asked for it. Same rule: never for a session that is on screen while the window is focused.

| Event | Title | Body | Buttons |
|---|---|---|---|
| Permission | "{workspace} needs permission" | "{agent} wants to run: {title}" (the request's one-line title, 120 characters) | **Open** · **Allow once** (only when the request is not destructive and the chat answer route exists; see chat-view.md, data needs 1 and 3) |
| Question | "{workspace} has a question" | The question's first 120 characters | **Open** |
| Plan ready | "{workspace} has a plan to approve" | First line of the plan | **Open** |
| Failed | "{workspace} stopped with an error" | The error's first line | **Open** |
| Finished (optional) | "{workspace} finished" | The last reply's first 120 characters | **Open** · **Show changes** |
| Checks failed (when the server can tell; pull-requests-and-issues.md, data need 3) | "Checks failed on #{n}" | "{workspace}: {failing} failing" | **Open** |
| Update ready | see [Update notice](#5-update-notice) | | |

Behaviour:

- Clicking the notification or **Open** shows the window, selects the workspace and focuses the session (`bridge.onOpen`).
- **Allow once** answers without opening the window and the notification is replaced by "Allowed. {agent} continues." for 3 s. It is never offered for destructive requests, for requests ghostdev could not match to a step, or when the screen is locked.
- One notification per session at a time (`tag: 'ghostdev-' + session`): a newer one replaces the older. More than 3 waiting sessions collapse into one: "4 workspaces need you".
- When the request is answered elsewhere (in the app, on the phone), its notification is withdrawn.
- **Windows Focus Assist / Do Not Disturb** is respected: nothing is done to break through it. The tray overlay and taskbar badge still update, which is the point of having them.
- **Sound**: the app's own beep is off when a native notification is shown (the system plays its sound); it still plays when notifications are off and "Sound when an agent needs you" is on.
- No message content appears on the lock screen: the body is replaced by "Open ghostdev to see it." when the system reports a locked session (data need 8). Titles name the workspace only.

Settings → Desktop → Notifications (the labels replace "Browser notifications" in the app):

```
Notifications                         [✓]
  When an agent needs you             always (cannot be turned off separately)
  When an agent fails                 [✓]
  When an agent finishes              [ ]
  Answer from the notification        [✓]   "Shows an Allow button for requests that cannot delete work."
Sound when an agent needs you         [ ]
```

States: notifications turned off for ghostdev in Windows Settings → the row shows `.note`: "Windows has notifications turned off for ghostdev." · **Open Windows settings**. Unpackaged development builds, where Windows shows no toasts, say: "Notifications need the installed app."

## 5. Update notice

> **Built so far:** a notice, not an updater. The chip says "Update available" and its popover links to the download; nothing is downloaded or installed by the application, because updates have no signing key yet ([plan](../desktop-plan.md#update-notice)). The rest of this section describes the updater.

The app checks at start and every 6 hours, downloads in the background, and installs only when the app restarts. It never restarts by itself.

### In the top bar

When an update is downloaded, a chip appears in the top bar, left of the inbox button:

```
… [ ↓ Update ready ] ✉ ▣ ⚙
```

- `.chip` with `color: var(--accent); border-color: color-mix(in srgb, var(--accent) 60%, transparent)`, height 22 px, a real `button`. Under 900 px of window width it is the icon alone with the name in `aria-label`.
- It is not a toast: it stays until the update is installed or a newer one replaces it. It does not pulse or animate.
- While downloading it reads "Downloading update… 40%" in `var(--text-2)` only inside the popover; the bar shows nothing until the download is done.

### The popover

Clicking the chip opens a `.pop` (340 px):

```
┌ Update ready ────────────────────────────────┐
│ ghostdev 3.2.0   (you have 3.1.4)            │
│ • Chat view for Claude Code sessions         │   first 5 lines of the release notes
│ • Pull request checks in the changes panel   │
│ What's new ↗                                 │
│ ──────────────────────────────────────────── │
│ ⚠ Restarting stops 3 agents:                 │
│   ● Fix login · Claude Code — working, 4 min │
│   ● CSV export · Codex — waiting for you     │
│   ● Docs · Claude Code — working, 12 s       │
│ Their conversations can be resumed after.    │
│                                              │
│ [Restart and update]   [When I quit]         │
│ Install automatically when no agent is working  [ ] │
└──────────────────────────────────────────────┘
```

- The warning block is the same component as in the quit dialog, with the same sentence rules. With no session running it is replaced by "No agent is working. Restarting takes a few seconds."
- The count updates live while the popover is open (`role="status"`, changes announced politely at most every 10 s).
- **Restart and update**: `.btn.primary` when nothing would stop; `.btn.danger` reading "Stop 3 agents and update" when something would. The number is in the button itself, so it cannot be missed by someone who does not read the block.
- **When I quit** closes the popover; the chip stays; the update installs on the next quit.
- **Install automatically when no agent is working**: when ticked, the app restarts by itself the next time every session has been idle or absent for 10 minutes and the window is hidden or the user has not typed for 10 minutes. It announces it afterwards with a notification: "ghostdev was updated to 3.2.0." Default off.
- After the update, sessions that could be resumed are offered in a banner on first start: "3 agents were stopped by the update." · **Resume all** · **Choose…** · dismiss.

### Required updates and failures

| State | What shows |
|---|---|
| Checking | Settings → Desktop: "Checking…" next to the version |
| Up to date | Settings: "ghostdev 3.1.4 is the newest version. Checked 2 h ago." · **Check now** |
| Downloading | Settings and the popover: progress in percent and megabytes, **Pause** |
| Downloaded | The chip |
| Download failed | Settings: "The update could not be downloaded: {reason}." · **Try again** · **Download from the website**. No chip, no toast: a failed background download is not the user's problem until they ask |
| Signature or publisher check failed | A dialog, not dismissible by Esc: "This update was not published by ghostdev and was not installed." · **Open the releases page** · **Close**. The file is deleted |
| Offline | Nothing; the next check runs when the connection returns |
| Update while a first run or an install terminal is open | Offered only after the first run is left |
| Installed from a package manager (`winget`, Scoop) or a portable build | The updater is off; Settings says "Updates come from {source}." |

ghostdev has no "required update": there is no online service that an old version could break.

## 6. Top bar without a browser

In the app the top bar (`header.bar`) is the window's title bar. Its CSS already marks it as a drag region and leaves interactive elements clickable (`web/css/topbar.css:119`), and already reserves room for system buttons in window-controls-overlay mode. What changes:

```
Browser, 1440 px:
[☰][👻 node-name] [🔍 Search or jump to…  Ctrl K] cpu mem disk │ Host cpu mem disk [▦▢][✉][📁][▣][⚙]

Desktop app, 1280 px:
[☰][👻] [←][→]   [🔍 Search or jump to…   Ctrl K]      5h 76% · wk 13%  [↓ Update ready][▦▢][✉2][▣][⚙]  ─ □ ×
```

| Element | Browser | Desktop app | Reason |
|---|---|---|---|
| Brand button | Mark + node label; opens node status | Mark only; opens the same popover, renamed "This PC" | The node label is the PC's own name: noise |
| Back / forward | none (the browser has them) | Two icon buttons after the mark: previous / next workspace or view in the visit history. `Alt+←` / `Alt+→` are taken by pane focus, so the keys are the mouse's back/forward buttons and `Mod+[` / `Mod+]` | There is no browser chrome to go back with |
| Machine meters (`#stats`) | Shown ≥ 1100 px | Hidden from the bar; the same numbers live in the "This PC" popover. A single warning chip appears only when memory or disk is `high` (≥ 85 %): "Memory 91%" | A title bar is not a dashboard. The exception is the case that explains why agents are crashing (Deska documents agents dying when Windows runs out of memory) |
| Host meters (`#meters-host`) | Shown ≥ 1360 px when a hypervisor is configured | Never | Not applicable to a PC |
| Usage (`#usage`) | Shown when known | Shown when known; this is the number users watch | Unchanged |
| Offline chip (`#offline`) | "Backend unreachable" | "ghostdev stopped working" with **Restart** in its popover; the host is on the same machine, so "unreachable" is the wrong word | See data need 9 |
| Update chip | none | As in section 5 | |
| Files toggle (`#files-toggle`) | Shown when the file panel is enabled | Removed; "Files" is a tab of the right panel and `Alt+E` opens it | One button fewer (ui-critique.md proposes the same for the browser) |
| Window controls | The browser's | The system's: on Windows, minimize, maximize, close at the far right, 46 × 36 px each, drawn by the system (window-controls overlay) or by the app with the same metrics. The bar's right padding reserves 138 px | Native placement and size; the close button hides to tray |
| Double-click on empty bar | nothing | Maximize / restore (the system does this for drag regions) | Expected of a title bar |
| Right-click on empty bar | the browser's menu | The system window menu (Restore, Move, Size, Minimize, Maximize, Close) | Expected; also the keyboard route (`Alt+Space`) |
| Window title (taskbar, Alt+Tab) | `document.title` | The same string: "(2) Fix login · ghostdev" | Already computed in `attention.js` |
| Text selection in the bar | default | `user-select: none` (already set in overlay mode) | A title bar does not select |
| Links to other sites | New browser tab | The system browser, through `bridge.openExternal` (already in `web/js/core/external.js`) | |
| Reload | The browser's | `Mod+R` reloads the interface only; sessions are untouched. A palette command "Reload the interface" | Developers will press it |
| Zoom | The browser's | `Mod +` / `Mod −` / `Mod 0` scale the interface (75–200 %), remembered; the terminal font size setting stays separate | High-DPI and accessibility |
| Full screen | The browser's | `F11` | |
| Context menu | The browser's | On text fields: Cut, Copy, Paste, Select all. On selected text: Copy. Elsewhere: the app's own menus only | No "Inspect" or "Reload frame" for users |
| Address and tabs | The browser's | none. Deep links `ghostdev://open?workspace=…&session=…` open through `bridge.onOpen` | |
| First-close notice | none | Section 3 | |

Heights: the bar keeps `var(--bar)` (36 px). With system-drawn controls on Windows 11 the overlay is 32–48 px tall depending on scaling; the existing rule `height: max(var(--bar), env(titlebar-area-height))` covers it.

Minimum window size: 390 × 480, so the narrow layout (which already exists for phones) is the smallest the app can be. Under 800 px of width the app shows the narrow bar (menu, title, inbox, more) plus the window controls; the tabs row sits below, as on a phone.

Shell difference to settle with the architect: Electron supports the window-controls overlay (the system draws the buttons over the web content). For Tauri 2 on Windows I know of no equivalent overlay; the approach its documentation describes is an undecorated window where the app draws its own three buttons and marks the drag region with `data-tauri-drag-region`. This was not checked against the Tauri version the project will pin. If that is the case, `web/js/desktop/` adds three buttons (`.dk-winbtn`, 46 × 36 px, `#i-win-min`, `#i-win-max` / `#i-win-restore`, `#i-x`, all already in `index.html`), hover `var(--surface-2)`, close hover `#c42b1c` with white icon (the Windows convention), each with a name and reachable last in the bar's tab order. Snap layouts on hover of the maximize button are lost with drawn buttons unless the shell forwards the hit test; that is a reason to prefer system-drawn controls where the shell allows it.

## Keyboard

| Keys | Where | Action |
|---|---|---|
| `Tab` | first run | Rows in order: folder action → shell radios (arrow keys inside) → agent actions → Check again → Open ghostdev |
| `Enter` | first run, focus not on another button | Open ghostdev (when enabled) |
| `Alt+Shift+T` | app | New terminal with the default shell |
| `Mod+,` | app | Settings |
| `Mod+[` / `Mod+]` | app | Back / forward |
| `Mod+R` | app | Reload the interface |
| `Mod +` `Mod −` `Mod 0` | app | Zoom |
| `F11` | app | Full screen |
| `Alt+F4`, × | app | Close to tray (or quit, by the setting) |
| `Mod+Q` | app | Quit (with the confirmation) |
| `Alt+Space` | app | System window menu |
| Global shortcut (optional, off by default; suggested `Ctrl+Alt+G`) | anywhere in Windows | Show ghostdev and open the next session that needs the user |
| `Shift+F10` / Menu key | tray icon focused (`Win+B`, arrows) | Tray menu |

`Mod` is Ctrl on Windows. None of these collide with the app's `Alt` shortcuts (`web/js/app/commands.js`) or with keys a shell needs, except `Mod+R` (reverse search in bash and PowerShell): it is taken only when focus is outside a terminal.

## Accessibility

- **First run**: one `main` with `h1`; each row is a `section` with `aria-labelledby` its `h2`; the mark's word is in the heading's accessible name ("Git, ready"). Results arrive in a single `role="status"` region ("Git found. 2 of 4 ready."), not per row, to avoid a burst of announcements. The shell options are a `fieldset` with `legend`. Disabled PowerShell 7 is `aria-disabled` with the reason in `aria-describedby`.
- **Install and sign-in terminal strip**: a `region` labelled "Terminal: installing Gemini CLI". Focus moves into it only when the user chooses **Show terminal**; `Esc` does not close it (the terminal needs Esc); a **Close** button does.
- **Tray**: the icon has an accessible name that includes the state ("ghostdev, 2 need you"); the menu is a native menu, so it works with Narrator and with the keyboard. States are words in the menu.
- **Notifications**: native toasts are read by Narrator; titles carry the meaning without the body. Nothing depends on the toast: the tray, the taskbar badge and the inbox carry the same state.
- **Quit and update dialogs**: `role="alertdialog"`, `aria-labelledby` the question, `aria-describedby` the list. The count is in the heading and in the destructive button. Focus starts on Cancel; `Esc` cancels.
- **Update chip**: a `button` with `aria-haspopup="dialog"`; when it first appears, a polite announcement "An update is ready." once.
- **Window buttons drawn by the app** (if needed): real `button`s with names "Minimize", "Maximize" / "Restore", "Close to tray"; 46 × 36 px.
- **Contrast**: all text uses the existing tokens (`--text-3` on `--surface` 5.6:1 is the lowest). The amber and red overlays of the tray icon are drawn with a 1 px dark outline so they hold on light and dark taskbars. Windows high-contrast mode: the app follows `forced-colors: active` (already handled in `web/css/background.css:85` for backgrounds); the first-run marks keep their shape and word.
- **Zoom and scaling**: the first run and all dialogs reflow at 200 % zoom in a 1280 px window (which is the 640 px layout).
- **Motion**: no animation beyond the spinner; the chip does not pulse; the taskbar flashes once, a system behaviour that respects the user's settings.

## Interface text

Keys for `web/js/desktop/i18n.js`, prefix `dk_`. Tray menu and notification strings are passed to the native side through the bridge in the current language.

| Key | English | Spanish |
|---|---|---|
| `dk_setupTitle` | Set up ghostdev | Configurar ghostdev |
| `dk_setupIntro` | Agents run in terminals on this PC. Nothing leaves it, and there is no account. | Los agentes se ejecutan en terminales de este PC. Nada sale de él y no hay cuenta. |
| `dk_ready` / `dk_attention` / `dk_missing` / `dk_checking` | Ready / Needs attention / Missing / Checking | Listo / Requiere atención / Falta / Comprobando |
| `dk_folder` | Projects folder | Carpeta de proyectos |
| `dk_folderLooking` | Looking for your projects… | Buscando tus proyectos… |
| `dk_folderRepos1` / `dk_folderRepos` | 1 git repository found. / {n} git repositories found. | Se encontró 1 repositorio git. / Se encontraron {n} repositorios git. |
| `dk_folderChoose` | Choose the folder where you keep your code. ghostdev only reads and writes inside it. | Elige la carpeta donde guardas tu código. ghostdev solo lee y escribe dentro de ella. |
| `dk_folderEmpty` | No git repositories here yet. You can clone or create one later. | Aquí aún no hay repositorios git. Puedes clonar o crear uno más tarde. |
| `dk_folderReadOnly` | ghostdev cannot write to this folder. Workspaces need it. | ghostdev no puede escribir en esta carpeta. Los espacios de trabajo lo necesitan. |
| `dk_folderLong` | Long paths can break tools on Windows. A shorter folder is safer. | Las rutas largas pueden romper herramientas en Windows. Una carpeta más corta es más segura. |
| `dk_folderNetwork` | Network folders are slow for git and may not support worktrees. | Las carpetas de red son lentas para git y pueden no admitir worktrees. |
| `dk_folderSynced` | This folder syncs to the cloud. Worktrees create many files; consider a folder outside it. | Esta carpeta se sincroniza con la nube. Los worktrees crean muchos archivos; plantéate una carpeta fuera de ella. |
| `dk_worktreesAt` | Workspaces are created in {path} | Los espacios de trabajo se crean en {path} |
| `dk_change` | Change… | Cambiar… |
| `dk_chooseFolder` | Choose folder… | Elegir carpeta… |
| `dk_chooseAnother` | Choose another… | Elegir otra… |
| `dk_git` | Git | Git |
| `dk_gitFound` | {name} {version} · {path} | {name} {version} · {path} |
| `dk_gitOld` | Git {version} is too old for workspaces. Update it. | Git {version} es demasiado antiguo para los espacios de trabajo. Actualízalo. |
| `dk_gitMissing` | Git is not installed. Without it you can open terminals but not create workspaces. | Git no está instalado. Sin él puedes abrir terminales, pero no crear espacios de trabajo. |
| `dk_gitDownload` | Download Git | Descargar Git |
| `dk_winget` | Install with winget | Instalar con winget |
| `dk_shell` | Shell | Shell |
| `dk_recommended` | (recommended) | (recomendado) |
| `dk_notInstalled` | Not installed | No instalado |
| `dk_getPwsh` | Get PowerShell 7 | Obtener PowerShell 7 |
| `dk_shPwsh` | Recommended. Agents and project commands run here. | Recomendado. Los agentes y los comandos del proyecto se ejecutan aquí. |
| `dk_shPowershell` | Built into Windows. Works; PowerShell 7 is faster and handles Unicode better. | Viene con Windows. Funciona; PowerShell 7 es más rápido y maneja mejor Unicode. |
| `dk_shCmd` | Basic. Some project setup commands written for PowerShell will not run. | Básico. Algunos comandos de preparación escritos para PowerShell no funcionarán. |
| `dk_shGitBash` | Unix-style commands. Comes with Git for Windows. | Comandos al estilo Unix. Viene con Git para Windows. |
| `dk_agents` | Agents | Agentes |
| `dk_agentsCount` | {n} of {m} ready | {n} de {m} listos |
| `dk_agSignedIn` | {version} · signed in | {version} · sesión iniciada |
| `dk_agUnknown` | Sign-in is checked when you first use it. | El inicio de sesión se comprueba al usarlo por primera vez. |
| `dk_agSignedOut` | installed · not signed in | instalado · sin iniciar sesión |
| `dk_agMissing` | not installed | no instalado |
| `dk_agInstalling` | Installing… see the terminal below | Instalando… mira la terminal de abajo |
| `dk_agFailed` | The install did not finish. | La instalación no terminó. |
| `dk_agNeedsNode` | Needs Node.js, which is not installed. | Necesita Node.js, que no está instalado. |
| `dk_nodeDownload` | Download Node.js | Descargar Node.js |
| `dk_signIn` | Sign in | Iniciar sesión |
| `dk_stillSignedOut` | Still not signed in. | Sigue sin iniciar sesión. |
| `dk_install` | Install… | Instalar… |
| `dk_showTerminal` | Show terminal | Mostrar terminal |
| `dk_tryAgain` | Try again | Reintentar |
| `dk_agOther` | Another agent? Add its command later in Settings → Agents. | ¿Otro agente? Añade su comando más tarde en Ajustes → Agentes. |
| `dk_noAgent` | No agent is ready. You can still open ghostdev and use terminals. | Ningún agente está listo. Aun así puedes abrir ghostdev y usar terminales. |
| `dk_installTitle` | Install {name} | Instalar {name} |
| `dk_installText` | ghostdev will run this in a terminal you can see: | ghostdev ejecutará esto en una terminal que puedes ver: |
| `dk_installSource` | It comes from {source}, published by {publisher}. ghostdev does not check or change what it installs. | Procede de {source}, publicado por {publisher}. ghostdev no revisa ni modifica lo que instala. |
| `dk_runInTerminal` | Run in terminal | Ejecutar en terminal |
| `dk_followSteps` | Follow the steps in the terminal. Your browser may open. | Sigue los pasos en la terminal. Puede que se abra tu navegador. |
| `dk_termInstalling` | Terminal: installing {name} | Terminal: instalando {name} |
| `dk_checkAgain` | Check again | Comprobar de nuevo |
| `dk_checked` | Checked. {n} of 4 ready. | Comprobado. {n} de 4 listos. |
| `dk_open` | Open ghostdev | Abrir ghostdev |
| `dk_withoutGit` | Without Git you cannot create workspaces. | Sin Git no puedes crear espacios de trabajo. |
| `dk_withoutAgent` | Without an agent, workspaces open a plain terminal. | Sin un agente, los espacios de trabajo abren una terminal normal. |
| `dk_starting` | Starting… | Iniciando… |
| `dk_hostFailed` | ghostdev could not start. | ghostdev no pudo iniciarse. |
| `dk_copyDetails` | Copy details | Copiar detalles |
| `dk_openLogs` | Open log folder | Abrir carpeta de registros |
| `dk_checkSetup` | Check setup… | Comprobar configuración… |
| `dk_defaultShell` | Default shell | Shell predeterminada |
| `dk_defaultShellHint` | New terminals and agents start here. Running terminals keep the shell they started with. | Las terminales y los agentes nuevos se inician aquí. Las terminales abiertas conservan la shell con la que empezaron. |
| `dk_custom` | Custom… | Personalizada… |
| `dk_customPath` | Path to the program | Ruta del programa |
| `dk_customArgs` | Arguments | Argumentos |
| `dk_customBad` | There is no program at this path. | No hay ningún programa en esta ruta. |
| `dk_terminals` | Terminals | Terminales |
| `dk_default` | default | predeterminada |
| `dk_newTerminalIn` | New terminal: {shell} | Nueva terminal: {shell} |
| `dk_runsIn` | Runs in | Se ejecuta en |
| `dk_runsInDefault` | Default shell ({name}) | Shell predeterminada ({name}) |
| `dk_runsInHint` | This command runs when a workspace is created. It must be written for the shell chosen here. | Este comando se ejecuta al crear un espacio de trabajo. Debe estar escrito para la shell elegida aquí. |
| `dk_looksLike` | This looks like a {other} command. It may fail in {chosen}. | Esto parece un comando de {other}. Puede fallar en {chosen}. |
| `dk_ranIn` | ran in {shell} | se ejecutó en {shell} |
| `dk_shellGone` | {shell} was not found. Using {fallback}. | No se encontró {shell}. Se usa {fallback}. |
| `dk_openWith` | Open with {shell} | Abrir con {shell} |
| `dk_trayIdle` | ghostdev · idle | ghostdev · en reposo |
| `dk_trayWorking1` / `dk_trayWorking` | ghostdev · 1 agent working / ghostdev · {n} agents working | ghostdev · 1 agente trabajando / ghostdev · {n} agentes trabajando |
| `dk_trayNeeds1` / `dk_trayNeeds` | ghostdev · 1 needs you / ghostdev · {n} need you | ghostdev · 1 te necesita / ghostdev · {n} te necesitan |
| `dk_trayFailed` | ghostdev · {n} failed | ghostdev · {n} con error |
| `dk_trayFinished` | ghostdev · {n} finished | ghostdev · {n} terminados |
| `dk_trayStopped` | ghostdev · not running | ghostdev · detenido |
| `dk_mOpen` | Open ghostdev | Abrir ghostdev |
| `dk_mNeeds` | Needs you | Te necesitan |
| `dk_mEntry` | {workspace} · {agent} — {state} | {workspace} · {agent} — {state} |
| `dk_mMore` | {n} more… | {n} más… |
| `dk_mWorking1` / `dk_mWorking` | 1 agent working / {n} agents working | 1 agente trabajando / {n} agentes trabajando |
| `dk_mNewWorkspace` | New workspace… | Nuevo espacio de trabajo… |
| `dk_mNotifications` | Notifications | Notificaciones |
| `dk_mAutostart` | Start with Windows | Iniciar con Windows |
| `dk_mUpdates` | Check for updates… | Buscar actualizaciones… |
| `dk_mUpdateTo` | Restart to update to {version}… | Reiniciar para actualizar a {version}… |
| `dk_mQuit` | Quit ghostdev | Salir de ghostdev |
| `dk_stillRunningTitle` | ghostdev is still running | ghostdev sigue en marcha |
| `dk_stillRunningText` | Your agents keep working. Open it from the tray icon, or quit from its menu. | Tus agentes siguen trabajando. Ábrelo desde el icono de la bandeja o sal desde su menú. |
| `dk_onClose` | When I close the window | Al cerrar la ventana |
| `dk_onCloseTray` | Keep running in the tray | Seguir en la bandeja |
| `dk_onCloseQuit` | Quit ghostdev | Salir de ghostdev |
| `dk_quitTitle1` / `dk_quitTitle` | Quit ghostdev and stop 1 agent? / Quit ghostdev and stop {n} agents? | ¿Salir de ghostdev y detener 1 agente? / ¿Salir de ghostdev y detener {n} agentes? |
| `dk_quitList` | These are still working and will stop: | Estos siguen trabajando y se detendrán: |
| `dk_quitWorking` | working, {time} | trabajando, {time} |
| `dk_quitWaiting` | waiting for you | te espera |
| `dk_quitIdle` | idle | en reposo |
| `dk_quitAndMore` | and {n} more | y {n} más |
| `dk_quitResume` | Their conversations can be resumed next time. | Sus conversaciones se podrán reanudar la próxima vez. |
| `dk_quitNoResume` | {agent} cannot resume: its conversation will be lost. | {agent} no puede reanudar: su conversación se perderá. |
| `dk_quitOthers` | Terminals running other programs will close too ({n}). | Las terminales con otros programas también se cerrarán ({n}). |
| `dk_keepInTray` | Keep running in tray | Seguir en la bandeja |
| `dk_quit` | Quit | Salir |
| `dk_shutdownReason` | {n} agents are working | {n} agentes están trabajando |
| `dk_nPermTitle` | {workspace} needs permission | {workspace} necesita permiso |
| `dk_nPermBody` | {agent} wants to run: {title} | {agent} quiere ejecutar: {title} |
| `dk_nQuestionTitle` | {workspace} has a question | {workspace} tiene una pregunta |
| `dk_nPlanTitle` | {workspace} has a plan to approve | {workspace} tiene un plan por aprobar |
| `dk_nFailedTitle` | {workspace} stopped with an error | {workspace} se detuvo con un error |
| `dk_nFinishedTitle` | {workspace} finished | {workspace} terminó |
| `dk_nChecksTitle` | Checks failed on #{n} | Fallaron los checks del n.º {n} |
| `dk_nMany` | {n} workspaces need you | {n} espacios de trabajo te necesitan |
| `dk_nOpen` | Open | Abrir |
| `dk_nAllow` | Allow once | Permitir una vez |
| `dk_nAllowed` | Allowed. {agent} continues. | Permitido. {agent} continúa. |
| `dk_nShowChanges` | Show changes | Ver cambios |
| `dk_nLocked` | Open ghostdev to see it. | Abre ghostdev para verlo. |
| `dk_setNotif` | Notifications | Notificaciones |
| `dk_setNotifNeeds` | When an agent needs you | Cuando un agente te necesita |
| `dk_setNotifFails` | When an agent fails | Cuando un agente falla |
| `dk_setNotifFinishes` | When an agent finishes | Cuando un agente termina |
| `dk_setNotifAnswer` | Answer from the notification | Responder desde la notificación |
| `dk_setNotifAnswerHint` | Shows an Allow button for requests that cannot delete work. | Muestra un botón Permitir en las peticiones que no pueden borrar trabajo. |
| `dk_notifOffWindows` | Windows has notifications turned off for ghostdev. | Windows tiene desactivadas las notificaciones de ghostdev. |
| `dk_openWinSettings` | Open Windows settings | Abrir la configuración de Windows |
| `dk_notifNeedInstall` | Notifications need the installed app. | Las notificaciones requieren la aplicación instalada. |
| `dk_updReady` | Update ready | Actualización lista |
| `dk_updAnnounce` | An update is ready. | Hay una actualización lista. |
| `dk_updVersion` | ghostdev {next} (you have {current}) | ghostdev {next} (tienes la {current}) |
| `dk_updWhatsNew` | What's new | Novedades |
| `dk_updStops1` / `dk_updStops` | Restarting stops 1 agent: / Restarting stops {n} agents: | Reiniciar detiene 1 agente: / Reiniciar detiene {n} agentes: |
| `dk_updResume` | Their conversations can be resumed after. | Sus conversaciones se podrán reanudar después. |
| `dk_updNone` | No agent is working. Restarting takes a few seconds. | Ningún agente está trabajando. El reinicio tarda unos segundos. |
| `dk_updRestart` | Restart and update | Reiniciar y actualizar |
| `dk_updStopAnd1` / `dk_updStopAnd` | Stop 1 agent and update / Stop {n} agents and update | Detener 1 agente y actualizar / Detener {n} agentes y actualizar |
| `dk_updLater` | When I quit | Al salir |
| `dk_updAuto` | Install automatically when no agent is working | Instalar automáticamente cuando ningún agente esté trabajando |
| `dk_updDone` | ghostdev was updated to {version}. | ghostdev se actualizó a la {version}. |
| `dk_updStopped1` / `dk_updStopped` | 1 agent was stopped by the update. / {n} agents were stopped by the update. | La actualización detuvo 1 agente. / La actualización detuvo {n} agentes. |
| `dk_resumeAll` | Resume all | Reanudar todos |
| `dk_resumeChoose` | Choose… | Elegir… |
| `dk_updChecking` | Checking… | Comprobando… |
| `dk_updNewest` | ghostdev {version} is the newest version. Checked {time}. | ghostdev {version} es la versión más reciente. Comprobado {time}. |
| `dk_updCheckNow` | Check now | Comprobar ahora |
| `dk_updDownloading` | Downloading update… {pct}% | Descargando actualización… {pct} % |
| `dk_updPause` | Pause | Pausar |
| `dk_updFailed` | The update could not be downloaded: {reason}. | No se pudo descargar la actualización: {reason}. |
| `dk_updWebsite` | Download from the website | Descargar desde la web |
| `dk_updUntrusted` | This update was not published by ghostdev and was not installed. | Esta actualización no fue publicada por ghostdev y no se instaló. |
| `dk_updReleases` | Open the releases page | Abrir la página de versiones |
| `dk_updExternal` | Updates come from {source}. | Las actualizaciones llegan a través de {source}. |
| `dk_thisPc` | This PC | Este PC |
| `dk_memHigh` | Memory {pct}% | Memoria {pct} % |
| `dk_diskHigh` | Disk {pct}% | Disco {pct} % |
| `dk_hostStopped` | ghostdev stopped working | ghostdev dejó de funcionar |
| `dk_restart` | Restart | Reiniciar |
| `dk_back` / `dk_forward` | Back / Forward | Atrás / Adelante |
| `dk_reload` | Reload the interface | Recargar la interfaz |
| `dk_winMin` / `dk_winMax` / `dk_winRestore` / `dk_winClose` | Minimize / Maximize / Restore / Close to tray | Minimizar / Maximizar / Restaurar / Cerrar a la bandeja |
| `dk_globalKey` | Shortcut to show ghostdev from anywhere | Atajo para mostrar ghostdev desde cualquier lugar |

## What the bridge and the API must provide

The bridge in `docs/desktop-plan.md` (version 1) has `openExternal`, `download`, `setAttention`, `focus`, `onOpen`. This design needs more. Names are proposals.

| # | Need | Used by | Proposed shape |
|---|---|---|---|
| 1 | Pick a folder with the system dialog | First run, Settings | `bridge.pickFolder({ title, defaultPath }) → Promise<string \| null>` |
| 2 | Environment check | First run, "Check setup" | `GET /api/setup` → `{ os: { name, build, ok }, git: { found, version, path, ok }, node: { found, version }, folder: { path, exists, writable, repos, kind: "local" \| "network" \| "synced", worktrees }, suggestions: [paths] }`; `POST /api/setup/folder { path }` sets the files root (today it is fixed at start by `GHOSTDEV_FILES_ROOT`) |
| 3 | Agent catalogue with install and sign-in facts | First run, Settings → Agents | On each agent of `GET /api/agents`: `version`, `signedIn: true \| false \| null`, `install: { command, source, publisher, needs: ["node"] }`, `login: { command }`. `available` exists today; the rest does not |
| 4 | Run a command in a visible, temporary terminal | Install, sign-in | `POST /api/setup/run { kind: "install" \| "login", agent }` → a session name the terminal component can attach to, and an event when it exits with its code. The command comes from the catalogue, never from the request |
| 5 | Shells | Shell picker | `GET /api/shells` → `{ shells: [{ id, name }], default }` (planned in the desktop plan). Also: `POST /api/settings { defaultShell }`; `shell` accepted by `POST /workspaces/terminal` and by loose sessions; `shell` on a project (`/projects/update`) for setup and check commands; `shell` reported on each session |
| 6 | Tray menu content and events | Tray | `bridge.setTray({ tooltip, overlay: "" \| "needs" \| "error" \| "done" \| "stopped", count, items: [{ id, label, checked?, enabled?, separator? }] })`, `bridge.onTray(handler(id))`. The web side builds the labels (it has the strings and the session state); the native side only draws them |
| 7 | Native notifications with buttons | Notifications | `bridge.notify({ tag, title, body, actions: [{ id, label }], silent }) → Promise<{ action \| "click" \| "dismissed" }>`, `bridge.withdraw(tag)`, `bridge.notificationState() → "on" \| "off" \| "unsupported"` |
| 8 | Lock state | Notifications | `bridge.onLockChange(handler(locked))` |
| 9 | Host health | Top bar | `bridge.onHostState(handler({ running, error? }))`, `bridge.restartHost()` |
| 10 | Close, quit, autostart | Tray, Settings | `bridge.onCloseRequested(handler) → preventable`, `bridge.hide()`, `bridge.quit()`, `bridge.getAutostart()`, `bridge.setAutostart(on)`, `bridge.setCloseBehaviour("tray" \| "quit")` |
| 11 | Update | Update notice | `bridge.update.state() → { status: "idle" \| "checking" \| "downloading" \| "ready" \| "error" \| "external", current, next?, percent?, notes?, notesUrl?, error?, source? }`, `bridge.update.onChange(handler)`, `.check()`, `.pause()`, `.install()` (restarts), `.setAuto(on)` |
| 12 | Sessions that a restart would stop | Quit, update | Already in `GET /api/sessions` (state, agent, workspace, last activity). Needed in addition: `resumable: boolean` per session (from the agent's `resumeArgs`), and "busy since" for the "working, 4 min" text |
| 13 | Resume after restart | Update | `POST /api/sessions/resume { names }` or the list of stopped sessions with their resume command, kept across the restart |
| 14 | Window | Top bar | `bridge.window.minimize()`, `.toggleMaximize()`, `.isMaximized()`, `.onMaximizeChange()`, `.setZoom(factor)`, and whether the shell draws the window buttons (`bridge.window.controls: "system" \| "app"`) |
| 15 | Global shortcut | Optional | `bridge.setGlobalShortcut(accelerator \| null) → Promise<boolean>` (false when taken) |
| 16 | Shutdown reason | Quit | Native only; the web side passes the sentence through `bridge.setShutdownReason(text \| null)` |
| 17 | Visit history | Back / forward | Web side only (`web/js/workbench/`): a stack of selected workspaces and views |

## Acceptance criteria

1. On a fresh Windows profile the first start shows the first-run page; with a valid projects folder **Open ghostdev** is enabled even when Git and every agent are missing, and the page says what will not work.
2. Each row reaches each state in its table under a simulated answer of `GET /api/setup` and `GET /api/agents`; marks always come with a word; nothing is conveyed by colour alone.
3. Choosing a folder uses the system dialog; a read-only folder is refused with the message; a OneDrive folder is accepted with the warning.
4. **Install…** shows the exact command before anything runs; cancelling runs nothing; **Run in terminal** shows live output; success turns the row green without a manual refresh; failure keeps the terminal open.
5. Installing Git outside the app turns the Git row green within 5 s of returning to the window.
6. The whole first run can be completed with the keyboard, and with Narrator each result is announced once.
7. At a 390 px wide window the first run has no horizontal scrolling and every button is at least 40 px high on a touch screen.
8. The default shell set in the first run is the one new terminals use; the "+" menu lists every shell found; a terminal opened with Git Bash shows "bash" on its tab; changing the default does not affect open terminals.
9. A project whose setup command contains `&&` with Windows PowerShell chosen shows the warning; choosing PowerShell 7 clears it.
10. Closing the window hides it and leaves every session running; the "still running" notification appears the first time only; clicking the tray icon restores the window in front.
11. The tray icon's overlay and tooltip follow the table within 2 s of a session changing state; the menu lists up to 5 waiting sessions and opens the right one.
12. **Quit** with 3 running agents shows the dialog naming them, with focus on Cancel; **Quit** with none quits at once; Windows shutdown shows ghostdev's reason.
13. A permission request with the window hidden shows a native notification; clicking it opens that session; answering in the app withdraws it; a destructive request has no Allow button; with the screen locked the body is hidden.
14. With an update downloaded and 3 agents running, the top bar shows the chip, the popover names the 3 agents, and the primary button reads "Stop 3 agents and update"; the count changes when an agent finishes while the popover is open.
15. The app never restarts for an update without a click, unless "Install automatically when no agent is working" is on and no session has been active for 10 minutes.
16. An update whose publisher check fails is not installed and the dialog says so.
17. In the app: no machine meters in the bar except the high-memory or high-disk chip; back and forward buttons work; double-click on empty bar maximizes; `Mod+R` reloads without ending sessions; external links open the system browser.
18. All strings come from `dk_` keys in the four languages, including the tray menu and notifications, which change when the language setting changes.
19. In a browser (no bridge) none of these surfaces appears and no request to `/api/setup` is made.

## Not seen working

When this was written none of it existed (see the status at the top for what does now): there was no desktop shell in the repository (`docs/desktop-plan.md` places it in `desktop/`, not yet created on this branch), no `GET /api/shells`, and no bridge. The design was written from the ADR and plan as committed, on Linux, without a Windows machine: Windows behaviours (toast buttons, Focus Assist, window-controls overlay metrics, snap layouts, shutdown reason, `winget`) are stated from the platform's documented behaviour, not observed. The existing top bar, popovers and dialogs that this design reuses were seen running in a browser at 1440, 1100 and 390 px.
