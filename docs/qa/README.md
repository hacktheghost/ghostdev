# Looking at the interface

Changes to `web/` are checked in a browser before they are merged. On a machine without a display that means headless Chromium, and two scripts do the driving:

| Script | What it does |
|---|---|
| `scripts/ui-stack.sh` | Starts a throwaway ghostdev and prints its address, or runs one command against it |
| `scripts/ui-shot.mjs` | Opens an address in headless Chromium, runs steps, takes screenshots and reports what the browser complained about |

Neither needs anything installed beyond Node, tmux, git and Chromium (`chromium` on `PATH`, or `CHROMIUM=/path`, or `--chromium /path`).

## `scripts/ui-stack.sh`

A server with a temporary `HOME`, state directory and files root, acting as its own gateway ([`GHOSTDEV_WEB_ROOT` and `GHOSTDEV_ENTER_KEY`](../configuration.md#app-and-ports)) on a free loopback port. tmux runs on a socket inside the temporary folder (`TMUX_TMPDIR`), so the sessions of a real ghostdev on the same machine are neither seen nor touched. On exit the server and that tmux server are stopped and the folder is removed.

```
scripts/ui-stack.sh [--fake-usage] [--fake-agent] [--fake-clis] [--fake-npm] [--no-clis] [--demo] [--preview] [--open] [--keep]             # stays up until Ctrl-C
scripts/ui-stack.sh [--fake-usage] [--fake-agent] [--fake-clis] [--fake-npm] [--no-clis] [--demo] [--preview] [--open] [--keep] -- CMD...   # runs CMD, then stops
```

| Option | Effect |
|---|---|
| `--fake-usage` | Both usage meters have values: a Claude record in the state (five hours 88%, week 41%) and a stand-in `agy` on `PATH` that prints the lines `server/lib/usage-antigravity.js` reads (Gemini: five hours 72% used, week 9% used) and answers `agy --version` with 1.4.2 |
| `--fake-agent` | `GHOSTDEV_FAKE_AGENT=1`: the stand-in agent of the test suite can be chosen for a workspace |
| `--fake-clis` | Stand-in `claude` (2.1.0), `codex` (0.9.0) and `agy` that only print a version, and a registry on loopback that answers 2.2.0 for Claude Code: the agents dialog shows a version, an update notice and the buttons. Agents are looked for among the stand-ins only (`GHOSTDEV_AGENT_PATH`), so no agent CLI of the machine is found or run, and the public registry is never asked |
| `--fake-npm` | A machine where `npm install -g` fails as reported: stand-in Node 20.19.2 and npm 9.2.0 whose global folder is root's, first on the `PATH` of the server and its terminals, with a registry and a nodejs.org on loopback. For `scripts/ui-agent-install-check.mjs`, which stops before pressing Enter if the terminals find another `npm` |
| `--no-clis` | No agent CLI is found (`GHOSTDEV_AGENT_PATH` names an empty folder) and there is no update check: the first-run offer to install an agent |
| `--demo` | A git repository `demo/` in the files root, with one modified and one untracked file |
| `--preview` | The preview proxy on a second free loopback port, so the preview browser can show a workspace's ports. `CMD` gets its address as `UI_STACK_PREVIEW_ORIGIN` |
| `--open` | No entry key: the address is `http://127.0.0.1:PORT/` and can be opened any number of times, by any local program. For several `ui-shot` runs against one stack; the key is otherwise spent by the first one |
| `--keep` | Keep the temporary folder (state, `server.log`) |

`CMD` gets `UI_STACK_URL` (the entry address with the one-time key: open it first, it sets the access cookie and lands on the app), `UI_STACK_ORIGIN`, `UI_STACK_WORK` and `UI_STACK_FILES`.

Limits: the gateway has a terminal only with the session host (`GHOSTDEV_TERMINAL=host`), so in this stack a tab says "this server has no terminal host" and `POST /api/tty/ticket` answers 501. Everything else works. For a working terminal build the host and use `scripts/dev-host-stack.sh`, which prints the same kind of address.

## `scripts/ui-shot.mjs`

```
node scripts/ui-shot.mjs [URL] [options] [steps]
```

`URL` defaults to `$UI_STACK_URL`. The page is opened once per width, on a fresh tab; the steps run on every pass. Widths up to 480 px are a phone (touch, mobile viewport, 844 px high), the others are 900 px high.

| Option | |
|---|---|
| `--width 1440,390` | Widths, one pass each. Default 1440 |
| `--height N` | Viewport height |
| `--scale N` | Device pixels per CSS pixel. Default 1; 2 for a sharp picture of a phone |
| `--out PREFIX` | Screenshot at the end of each pass, `PREFIX-WIDTH.png` |
| `--full` | The whole document, not only the viewport |
| `--timeout MS` | For the whole run. Default 60000 |
| `--allow REGEX` | Leave out failed requests and console errors that match (their address, status and text are searched). May be repeated |
| `--no-sandbox` | For containers where Chromium's sandbox cannot start |

| Step | |
|---|---|
| `--wait SEL` | Until `SEL` is in the page and visible. The first one, when no other step comes before it, replaces the wait after loading: the top bar once the app has wired itself, `html[data-ready="true"] #topbar`. For a page that is not ghostdev give your own, `--wait body` |
| `--click SEL` | Wait for `SEL`, scroll it into view, click its centre |
| `--hover SEL` | Wait for `SEL`, move the pointer to its centre |
| `--key Alt+C` | A key with `Ctrl`, `Alt`, `Shift`, `Meta`: letters, digits, `Enter`, `Escape`, `Tab`, arrows, `F1` to `F12` and the like |
| `--type TEXT` | Insert text into the focused element |
| `--eval JS` | Evaluate in the page, await a promise, report the value |
| `--sleep MS` | Wait |
| `--shot PREFIX` | Screenshot now, `PREFIX-WIDTH.png` |

It prints one JSON object: `screenshots`, `consoleErrors`, `failedRequests` (network errors and HTTP 400 and above), `exceptions`, `evals`, and `failure` when the run itself broke.

| Exit status | Meaning |
|---|---|
| 0 | Nothing reported |
| 1 | A console error, a failed request or an uncaught exception |
| 2 | The run failed: bad arguments, a selector that never appeared, the timeout |

Chromium runs with a temporary profile; it is killed and the profile removed in every case, also on `--timeout` and on Ctrl-C.

Why it waits for selectors: the app keeps an event stream open, so the load event and "network idle" never come. `chromium --screenshot` and `--virtual-time-budget` hang on it for the same reason.

Steps that change something on the server (creating a workspace) run once per width. Do those in a first run with one width, or through `--eval` with a check, when that matters.

## Examples

The app at desktop and phone width, with both usage meters; fails when the console has an error:

```sh
scripts/ui-stack.sh --fake-usage -- node scripts/ui-shot.mjs \
  --width 1440,390 --allow 'tty/ticket 501' --out /tmp/ghostdev-home
```

The command palette after typing a query and moving the selection:

```sh
scripts/ui-stack.sh -- node scripts/ui-shot.mjs --allow 'tty/ticket 501' \
  --click "#search-button" --wait "#palette-input" --type crew --key ArrowDown --out /tmp/ghostdev-palette
```

The weekly values of the Antigravity meter, which are only in its popover, and what the bar says:

```sh
scripts/ui-stack.sh --fake-usage -- node scripts/ui-shot.mjs --allow 'tty/ticket 501' \
  --click '#usage-antigravity' --wait '#usage-antigravity-pop:popover-open' \
  --eval 'document.querySelector("#usage-antigravity").getAttribute("aria-label")' \
  --out /tmp/ghostdev-antigravity
```

The preview browser against a real dev server: a workspace on `demo/`, a small web server (HTTP and a WebSocket) typed into its terminal, then the ports panel, the browser, a second address, back and the phone width, at both widths:

```sh
scripts/ui-stack.sh --preview --open --demo -- node scripts/ui-preview-check.mjs --out /tmp/ghostdev-preview
```

Search and replace, the three-way conflict view and the image diff: a workspace on `demo/` with files to search, a changed image and a merge stopped on two conflicts. It also checks on disk what the replacement and the resolution wrote:

```sh
scripts/ui-stack.sh --open --demo -- node scripts/ui-editor-check.mjs --out /tmp/ghostdev-editor
```

Folders outside the files root: refused with help, allowed, opened as a folder with a terminal, a repository added with its worktree, `git init`, suggestions, a system folder refused, the list in Settings:

```sh
scripts/ui-stack.sh --open --demo --fake-clis --ttyd -- node scripts/ui-roots-check.mjs --out /tmp/ghostdev-roots
```

Looking for a folder on the whole machine, with the pointer, the keyboard and at phone width: places, marks, no permission, hidden folders, a cut and a slow listing, then allowed and opened or added; the desktop application's dialog is a stand-in in the page:

```sh
scripts/ui-stack.sh --open --demo --fake-clis --ttyd -- node scripts/ui-browse-check.mjs --out /tmp/ghostdev-browse
```

The Database panel on a real SQLite file: connect, page, sort, structure, statements, a refused and an allowed write, CSV, "Send to agent". It needs a Node with SQLite (22.16 or later) first on the `PATH`:

```sh
PATH=/path/to/node24/bin:$PATH scripts/ui-stack.sh --open --demo --fake-clis -- node scripts/ui-db-check.mjs --out /tmp/ghostdev-db
```

Automations started by GitHub events and by webhooks: a stand-in `gh` that reports a pull request whose check fails and gets a review comment, webhook requests sent as an outside system would, then the list, the history, the editors and the dialog with the address and the secret. It waits for two polls of the forge, about three minutes:

```sh
scripts/ui-stack.sh --open --demo --fake-agent -- node scripts/ui-automations-check.mjs --out /tmp/ghostdev-automations
```

"Pick element" in the preview browser, against a page that forges picks and sends a strict script policy: the highlight, the pick, the review and the message arriving in the agent's terminal:

```sh
scripts/ui-stack.sh --preview --fake-clis --open --demo -- node scripts/ui-pick-check.mjs --out /tmp/ghostdev-pick
```

Voice dictation in the chat view and on the key bar, with a stand-in for the browser's speech recognizer (headless Chromium has no microphone):

```sh
scripts/ui-stack.sh --fake-clis --open --demo -- node scripts/ui-dictation-check.mjs --out /tmp/ghostdev-dictation
```

Ghost, the assistant: every pose of the mascot, the panel, a typed message answered by a stand-in agent, voice with a stand-in recognizer, a request that needs the user's yes, reduced motion (`ui-shot.mjs --reduced-motion`):

```sh
scripts/ui-stack.sh --fake-clis --fake-agent --open --demo -- node scripts/ui-assistant-check.mjs --out /tmp/ghostdev-assistant
```

Installing an agent CLI where the plain command fails (stand-ins only): the check before, the failure card, ghostdev's own Node, success, a CLI that cannot start:

```sh
scripts/ui-stack.sh --fake-npm --open --demo -- node scripts/ui-agent-install-check.mjs --out /tmp/ghostdev-agent-install
```

Against a ghostdev that is already running, give its address instead: `node scripts/ui-shot.mjs http://127.0.0.1:7680/ --width 390 --out /tmp/shot`.

## Reviews done with it

- [`ui-review-brand.md`](ui-review-brand.md): the butter accent, the usage meters, the Antigravity version and the icons.
- [`ui-smoke-v3.md`](ui-smoke-v3.md): the walk through the 3.0 screens (done by hand, before these scripts).
- [`host-stack-e2e.md`](host-stack-e2e.md): the session host stack end to end.
- [`editor-tools.md`](editor-tools.md): search and replace, the three-way conflict view and the image diff, at 1440 and 390 px.
- [`automation-triggers.md`](automation-triggers.md): automations started by GitHub events and by incoming webhooks, at 1440 and 390 px.
- [`preview-browser.md`](preview-browser.md): the preview browser against a dev server, at 1440 and 390 px.
- [`dictation.md`](dictation.md): voice dictation with a stand-in recognizer, at 1440 and 390 px.
- [`assistant.md`](assistant.md): Ghost, the assistant, with a stand-in agent and a stand-in recognizer, at 1440 and 390 px.
- [`preview-pick.md`](preview-pick.md): the element picker of the preview browser, at 1440 and 390 px.
