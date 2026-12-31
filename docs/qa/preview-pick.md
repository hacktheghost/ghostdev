# "Pick element" of the preview browser, looked at in a browser

Checked on 2026-12-29 with headless Chromium, at 1440 and 390 px, against a throwaway stack (`scripts/ui-stack.sh --preview --fake-clis`: private tmux socket, temporary state, the preview proxy on a second loopback port, no agent CLI of the machine).

```sh
scripts/ui-stack.sh --preview --fake-clis --open --demo -- node scripts/ui-pick-check.mjs --out docs/qa/img/preview-pick
```

`scripts/ui-pick-check.mjs` replaces the stack's stand-in `claude` with one that starts a small web server and then stays, echoing what is typed into it, so the workspace has a port to preview and an agent to send to. The page is hostile on purpose:

- it answers with `Content-Security-Policy: default-src 'none'; style-src 'nonce-abc'; script-src 'nonce-abc'`, which refuses any script the page did not sign;
- five times a second it posts to its parent a forged `picked` message (selector `#forged`, a guessed nonce) and a `ready` without a nonce;
- its only content is a large link, so the click that picks lands on something that would navigate.

The run ended with exit status 0: no console error, no failed request, no uncaught exception, and the script's own checks passed at both widths.

| Step | What was seen |
|---|---|
| The preview, before the mode | The page shown; the pick bar hidden and the button not pressed, although forged picks had been arriving for more than a second |
| Pick element | The page loaded again and the bar says "Click an element in the page. Esc cancels." The picker ran in spite of the page's script policy. The frame's `sandbox` is `allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads`, as before |
| Pointer over the page | The tile outlined in butter ([1440](img/preview-pick-ready-1440.png), [390](img/preview-pick-ready-390.png)). Still waiting for the click: the forged picks did not move it on |
| Click on the tile | The review: selector `#plan-pro`, text "Pro plan — 12 € a month", the HTML excerpt `<a id="plan-pro" class="tile" href="pricing">…</a>`; nothing forged in it. The agent's terminal did not contain the message yet. The server behind the page counted no request for `/pricing`: the click did not follow the link |
| A note typed | [1440](img/preview-pick-review-1440.png), [390](img/preview-pick-review-390.png) |
| Send to agent | The toast "Sent to demo · Claude Code", the bar gone, the button released ([1440](img/preview-pick-sent-1440.png), [390](img/preview-pick-sent-390.png)), and `Selector: #plan-pro` in the agent's terminal |

## Not looked at in a browser

- **A touch screen.** The 390 px pass emulates a phone's viewport, but the pick was made with a mouse event. Tapping, and scrolling the page while picking, were not tried on a device.
- A page that forges a pick with the right nonce while the user is picking (it can read the nonce from the script). The design does not prevent that; it makes it harmless by showing the pick for review. Seen here: forgeries with a wrong or missing nonce are ignored.
- `Esc` inside the page, Cancel, and pressing the button again; a redirect on the way to the page; a compressed page; a policy in a `<meta>` tag (the picker then does not start and the panel should say so after 12 seconds). Redirects, compressed answers and the header policy are covered by `server/test/preview-pick.test.js`; the "did not start" message was not seen.
- "Copy message", a workspace without an agent (the refusal is the one every "send to agent" gives), and an agent waiting on a permission question.
- An app and a preview origin that are different sites over https; here both were ports of `127.0.0.1`. `postMessage` and its origin check do not depend on that, the frame's cookie does (see [preview-browser.md](preview-browser.md)).
- A real agent CLI reading the message. The stand-in only echoes it.
- Firefox, Safari, the desktop shell, and the app behind nginx.
