# Automation triggers from outside, looked at in a browser

Checked on 2026-12-29 with headless Chromium, at 1440 and 390 px, against a throwaway stack (`scripts/ui-stack.sh`: private tmux socket, temporary state and home) with the stand-in agent and a stand-in `gh`. Nothing reached GitHub: the script writes its own `gh` into the stack's `bin/`, which is first on the server's `PATH`, and fails if any call other than the ones it answers was logged.

```sh
scripts/ui-stack.sh --open --demo --fake-agent -- node scripts/ui-automations-check.mjs --out docs/qa/img/automation-triggers
```

`scripts/ui-automations-check.mjs` adds `demo/` as a project, creates a workspace, gives the repository a GitHub-looking `origin`, and lets the stand-in `gh` report one open pull request on the workspace's branch. It creates five automations through the API, sends webhook requests as an outside system would (no `X-Ghostdev` header, no cookie), waits for two polls of the forge (about three minutes) and then drives the interface. The run ended with exit status 0: no console error, failed request or exception at either width.

## Against the server

| Step | What was seen |
|---|---|
| Secret of a new webhook automation | 43 characters (32 random bytes); a second request for it answers `secret: null` |
| Request without a signature, and with a wrong one | 401 both |
| Signed request with an event that is not listed | 200, `ignored: "event"` |
| Signed request, `X-GitHub-Event: push` | 200, `queued: true`; a run "started" with a new workspace `After a deploy push` |
| The same request again | 200, `duplicate: true` |
| `POST /api/automations/run` with only a webhook signature | 403: no other route does without the header |
| First poll of the forge | No error, and no run for the comment and the check state that were already there |
| The check turns to failed and a second comment arrives | After the next poll, one run of each automation, both "started" in the workspace that is on the pull request's branch |
| A trigger for labelled issues on a repository whose `gh` says issues are disabled | The automation carries the error |

## In the browser

| Step | What was seen |
|---|---|
| Automations, from the sidebar | Each trigger in words ("A check of a pull request fails · asked every 2 min", "Incoming webhook · Signature (HMAC SHA-256) · only deployment and push"), "Asked just now" under the GitHub triggers that work, "Cannot ask GitHub: issues are disabled for this repository" in the warning colour under the one that does not, and a "Webhook address" button on the webhook automation ([1440](img/automation-triggers-list-1440.png), [390](img/automation-triggers-list-390.png)) |
| History of two automations | "Started · by GitHub" with a button to the workspace of the pull request, and "Started · by a webhook" with the workspace it created ([1440](img/automation-triggers-history-1440.png), [390](img/automation-triggers-history-390.png)) |
| Editing "Fix failing checks" | Trigger "Pull request or issue", the event, "Ask GitHub every 2 minutes", where the agent starts, what it needs, and the note about untrusted content ([1440](img/automation-triggers-forge-editor-1440.png), [390](img/automation-triggers-forge-editor-390.png)) |
| New automation, trigger "Incoming webhook" | How the sender proves itself with its explanation, the optional event names, "After saving you get the address and the secret. The secret is shown once." ([1440](img/automation-triggers-webhook-editor-1440.png), [390](img/automation-triggers-webhook-editor-390.png)) |
| Create automation | A dialog with the address under the page's own origin, the secret with "Copy the secret now. It will not be shown again", the header to send, the limits and the untrusted-content note ([1440](img/automation-triggers-webhook-secret-1440.png), [390](img/automation-triggers-webhook-secret-390.png)) |
| "Webhook address" on the same automation afterwards | The address only; "Created …. It cannot be shown again." ([1440](img/automation-triggers-webhook-kept-1440.png), [390](img/automation-triggers-webhook-kept-390.png)) |
| Replace the secret | A question first: "The current secret stops working at once. Every sender needs the new one." ([1440](img/automation-triggers-webhook-replace-1440.png), [390](img/automation-triggers-webhook-replace-390.png)). Cancelled here |
| A request signed with the secret read from the page | 200, `queued: true`: what the page showed is what the server checks |

At 390 px the address and the secret are wider than their fields; the Copy buttons copy all of it.

## Not looked at in a browser

- Confirming "Replace the secret" and the new secret that follows (the server side is covered by `server/test/auto-triggers.test.js`).
- The token way of authenticating, the "Only these events" field with names the server refuses, and the label field of "An issue gets a label" with a bad label. The refusals are translated and unit-tested (`web/js/orch/test/codes.test.js`, `model.test.js`), not driven here.
- Spanish, Portuguese and French: the texts exist in all four languages (`web/js/orch/test/i18n.test.js`), only English was looked at.
- "A pull request is opened" and "An issue gets a label" starting a run: they create a workspace from the remote, which this stack does not have. `server/test/auto-triggers.test.js` covers them with a stand-in provider.
- The real GitHub, a real `gh`, and a webhook delivered by GitHub through a proxy.
- The desktop shell, Firefox and Safari, a real phone.
