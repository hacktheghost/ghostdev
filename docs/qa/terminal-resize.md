# Terminal size and tab switching

What keeps the screen in the browser equal to the one tmux has, and how to check it.

```
scripts/ui-stack.sh --ttyd --open -- node scripts/ui-terminal-resize-check.mjs [--out PREFIX]
```

It needs `ttyd`, `tmux` and Chromium. After each scenario (a taller window, fast tab switches, a storm of sizes, resizing out of sight, frames without a size, splits and windows, text size, a size tmux never heard of, a reconnect, a phone on the same session) it compares every row of xterm's buffer with `tmux capture-pane`.

## The same line on every row

Seen as an agent's status line repeated over the whole terminal while tmux's own copy was right. The cause is in xterm.js as bundled with ttyd 1.7.7; `web/js/terminal/alt-buffer.js` explains and prevents it. It took three things: a connect (ttyd shrinks the terminal when the text size arrives), a terminal that grew afterwards, and a program that cleared or scrolled its screen. It uses xterm's internals, so **check it again when ttyd is updated**.

If it is ever seen again, `tmux capture-pane -p -t NAME` *while it is on screen* tells whether tmux has it too. Agents draw on the alternate screen, which keeps no history: a capture taken later proves nothing.

## Rules

- At most one fit every 100 ms, the last one always done (`size.js`). A terminal out of sight is not resized; it is fitted when it is shown.
- 250 ms after the last fit, and whenever a terminal is shown, the page asks for `POST /sessions/redraw`. tmux repaints its clients (`refresh-client`) without resizing anything, so the agent is not disturbed. If tmux does not have the terminal's size, the page sends it again.
- One session on two screens has the size of the one used last (`window-size latest` in `config/tmux.conf`). A larger screen shows an unused border, a smaller one the part that fits, until it is used: a click or a key is enough.

## Known

- tmux goes back to the end of its history when a terminal that is scrolled up gets taller. Switching tabs keeps the position.

## A lost connection

`scripts/ui-stack.sh --ttyd --open -- node scripts/ui-reconnect-check.mjs` takes the connection
away from real terminals the ways a phone and a network do (cut without a closing handshake, cut
while the page is hidden, a connection that stays open and carries nothing, a server that is away, a
session that ended) and fails when a terminal asks for the Enter key, does not come back by itself, or
takes the keyboard from an open menu or a field when it does. The policy is
`web/js/terminal/reconnect.js`, and `pulse.js` for the silent ones.
