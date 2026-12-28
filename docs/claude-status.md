# Claude state detection

| Dot | `claude` in the API | Meaning |
|---|---|---|
| grey, slow pulse | `busy` | Claude is working |
| green | `input` | Claude is waiting for your reply |
| amber | `perms` | Claude is asking for permission, trust, or an answer to a question |
| hollow | `shell` | Claude is not running in the session |

A tooltip on the tab gives the state and how long it has lasted. The timer is kept in the backend's memory and starts over when the backend restarts.

## How it works

Claude Code has no API for this, so the backend (`stats/server.js`) infers it. For each tmux session:

1. It looks for a pane running Claude Code: the pane's command is `claude`, or its process tree contains the `claude` binary or the Claude Code script run by `node` or `bun`. The active pane is checked first. If there is none, the state is `shell`. Where `/proc` cannot be read, a pane running `node` counts as Claude.
2. It reads the visible screen of that pane with `tmux capture-pane`.
3. It classifies the screen:
   - **The input box is there** (a `❯` or `!` line between two horizontal rules): `busy` if the footer says `esc to interrupt` or a spinner line is just above the box, otherwise `input`.
   - **No input box** (a dialog has replaced it): `perms` if it matches a permission, trust or question dialog; `busy` if it shows a spinner; `input` for other menus; otherwise `busy`.

The browser polls every 3 seconds (15 when the page is hidden), so a change shows up with a few seconds of delay.

## Limits

- The patterns were checked against Claude Code **2.1.358**. A new release can change the interface and make states wrong.
- Screens that match nothing are reported as `busy`.
- It only follows Claude Code, not other command line agents.
- Notifications, sound and the title count apply to sessions open as tabs. The sessions button shows a separate count for other sessions that are waiting.

## Fixing a wrong state

Capture the screen while the dot is wrong:

```bash
tmux capture-pane -p -t <session>
```

The patterns are the `RE_PERMS`, `RE_BUSY`, `RE_READY`, `RE_RULE` and `RE_PROMPT` constants at the top of `stats/server.js`, used by `classifyPane()`. Add a case to `stats/test/api.test.js` and run `npm test` in `stats/`. In a bug report, include the capture (without private content) and `claude --version`.
