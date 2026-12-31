# The preview browser, looked at in a browser

Checked on 2026-12-29 with headless Chromium, at 1440 and 390 px, against a throwaway stack (`scripts/ui-stack.sh --preview`: private tmux socket, temporary state, the preview proxy on a second loopback port) and a real web server typed into a workspace terminal.

```sh
scripts/ui-stack.sh --preview --open --demo -- node scripts/ui-preview-check.mjs --out docs/qa/img/preview-browser
```

`scripts/ui-preview-check.mjs` creates a workspace on `demo/`, starts a small Node server in its terminal (two pages, one WebSocket that answers once, and `X-Frame-Options: DENY` on every answer), waits for the port in `GET /preview/ports`, and drives `scripts/ui-shot.mjs`. The run ended with exit status 0: no console error, no failed request, no uncaught exception.

| Step | What was seen |
|---|---|
| Ports panel | The port with its command, and the buttons Preview and New tab ([1440](img/preview-browser-ports-1440.png), [390](img/preview-browser-ports-390.png)) |
| Preview | A "Preview" tab in a split to the right of the terminal (1440) or full screen (390). The frame's address is `http://127.0.0.1:<preview port>/<workspace>/<port>/?gdp_ticket=…`; the port list shows the port and the address field `/` |
| The page | Rendered inside the frame although the program sent `X-Frame-Options: DENY`. It reports `Host: localhost:<port>` and "WebSocket: connected through the proxy" |
| `localhost:<port>/docs/guide?tab=2` typed in the bar, Enter | The page reports the path `/docs/guide?tab=2`; back becomes available ([1440](img/preview-browser-1440.png), [390](img/preview-browser-390.png)) |
| Back | The bar shows `/` again, forward becomes available, the page reports `/` |
| Phone width | The page is 390 px wide and reports "Viewport: 390 px"; the button is marked as pressed ([1440](img/preview-browser-phone-1440.png), [390](img/preview-browser-phone-390.png)) |

In a pane narrower than 460 px (the split at 1440, a phone) the address takes a second row of the bar.

## Not looked at in a browser

- An app and a preview origin that are different sites over https (the `SameSite=None; Secure; Partitioned` cookie). Here both were ports of `127.0.0.1`, the same site. The cookie attributes are covered by `server/test/preview-proxy.test.js` only.
- A page of another origin trying to frame a preview. The `frame-ancestors` header that makes a browser refuse is covered by the server tests, not by a browser run.
- The app behind nginx (native install, Docker), where the `frame-src` of the app's policy comes from the nginx template. `install/test/install.test.sh` checks what the installer writes; the Docker entrypoint was not run.
- The desktop shell, Firefox and Safari.
- Tablet width, reload and "open in a new tab" were not part of the scripted run.
