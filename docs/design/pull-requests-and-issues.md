# Design: pull requests and issues

**Status: specification. Nothing here is built.** The server side is `docs/pull-requests-and-issues.md` and the "Pull requests and issues" section of `docs/api.md` (commit `3b6ecdb`, already merged into the lead branch). This document designs on those routes and lists what they still lack in [Data the design needs](#data-the-design-needs).

Two surfaces:

1. **The pull request view** inside the changes panel: checks, review, conflicts, sending failures and review comments to the agent, merging.
2. **The issue browser**: a center view to search issues and pull requests and start a workspace from one.

## Who uses it and what goes wrong today

- The person who let an agent finish a branch and now has to get it merged. Today the changes panel ends at one line, "PR #12 · Open · 2 checks failing · Open ↗" (`web/js/diff/pr.js`). Which checks, why, what the reviewer said and whether it can be merged are on github.com, in another window, and bringing a failure back to the agent means copying a log by hand into the terminal.
- The person starting work. Today a workspace starts from a blank dialog; the issue's text is pasted by hand.
- Orca shows checks, sends failing checks to an agent ("Fix broken checks") and has auto-merge; Deska lists checks with failures first, has a "Merge when ready" button and starts a task from an issue. Neither documents editing what is sent to the agent, and neither documents sending review comments. Those two are where this design goes further.

## Decisions

| # | Decision | Reason |
|---|---|---|
| 1 | The pull request gets its **own view** in the changes panel, next to "Uncommitted", "Since main" and "History"; the footer line stays as a one-line summary that opens it | The footer shares 62 % of the panel's height with the commit box; a check list does not fit there. The view tabs are the panel's existing pattern |
| 2 | What goes to the agent is **always shown first**, in an editable dialog | Logs and review comments are written by other people and by programs. The server marks them as quoted, and still warns that an agent can be misled. The user is the last check, and may want to drop a comment they disagree with |
| 3 | One **next step** line at the top of the view, computed from checks, review and mergeability | "Can I merge, and if not, what do I do" is the question; three separate sections make the user compute it |
| 4 | The merge button is the panel's existing **split button** (`.ch-primary-row` + `.ch-caret`), and auto-merge is a checkbox that changes the button's wording | One control to learn. The wording says what will happen before the click |
| 5 | Merging asks for confirmation once, in a dialog that names the base branch, the method and the head commit | It cannot be undone from the app, and the server ties the merge to the head the user saw (`sha`) |
| 6 | Issues and pull requests are browsed in a **center view** opened from the sidebar tools, like the task board | A list with a reading pane needs width; the right panel is 400 px |
| 7 | "Start workspace" opens the **existing new-workspace dialog**, prefilled | The user already knows it; agent, permissions, model and fan-out are chosen there. No second creation path to maintain |
| 8 | Nothing is hidden when the forge is not usable: the view says what is missing and how to fix it | `GET /git/forge` exists so that the interface can explain |

## Where it lives

```
web/js/diff/pr.js            the footer line; becomes a summary button (kept small)
web/js/diff/prview.js        new: the pull request view
web/js/diff/prsend.js        new: the "send to agent" dialog (checks and comments)
web/js/diff/prmerge.js       new: merge control and confirmation
web/js/forge/                new: index.js (center view), list.js, detail.js, i18n.js, package.json, test/
web/js/chat/markdown.js      shared safe markdown renderer (see chat-view.md); issue and PR bodies use it
web/css/changes.css          additions, prefix ch-pr-
web/css/forge.css            new, prefix fg-
web/js/workspaces/new-dialog.js   accepts { source, name, branch, base, prompt } to prefill
```

The existing `GET /git/pr` (upper-case `state`, `isDraft`) and the new `GET /git/pr/status` (lower-case `state`, `draft`) describe the same pull request in two shapes. The interface moves to `/git/pr/status` everywhere and `store.state.pr` takes its shape.

## Part 1: the pull request view

### Entry points

- The fourth view tab of the changes panel. Its label is "Pull request" when the branch has none and `#12` with a status mark when it has one. It is rendered only when `GET /git/forge` returns a `provider` (a remote on a supported host).
- The footer line `.ch-pr`: `#12 · Open · ✕ 2 failing` as a button that opens the view. With no pull request it stays the "Create pull request" link it is today.
- Palette: "Show pull request". Shortcut `Alt+Shift+P`.
- The workspace row in the sidebar shows a chip `#12` with the status mark (see data need 4).

### Desktop (panel 400 px)

```
┌ right panel ──────────────────────────────────────────────┐
│ Changes 3 │ Files │ Details │ Ports │ Messages          × │
│ ⑂ fix-login-redirect-lo… ▾   ↑2                        ⟳ │
│ Uncommitted 3 │ Since main │ History │ ✕ #12             │
├───────────────────────────────────────────────────────────┤
│ Fix login redirect loop                              ↗    │  title, 2 lines max; ↗ opens the forge
│ [Open]  fix-login → main · ana · updated 5 min ago        │
│                                                           │
│ ▍Fix 2 failing checks                                     │  next step (role="status")
│  Then answer 2 review comments.                           │
├ Checks ───────────────────────────────────────────────────┤
│ 2 failing · 1 running · 2 passed   [Send failures to agent]│
│ ✕ CI / build            failure           1m 12s     ↗ ▸ │
│ ✕ CI / test             failure           3m 02s     ↗ ▸ │
│ ◌ deploy / preview      in progress                  ↗   │
│ ▸ 2 passed                                                │
├ Review ───────────────────────────────────────────────────┤
│ Changes requested          [Send comments to agent]       │
│ bea · changes requested · 2 h ago                         │
│   Please handle the null user case before…   Show more    │
│ ▾ 2 unresolved comments                                   │
│   ☑ src/a.js:42   bea  This redirect loops when…     ↗   │
│   ☑ src/b.js:10   bea  Rename this…       outdated   ↗   │
│ ▸ 1 resolved                                              │
├ Merge ────────────────────────────────────────────────────┤
│ ☐ Merge automatically when checks and reviews pass        │
│ [        Squash and merge                    ] [▾]        │
│ Blocked: 2 failing checks, changes requested.             │
└───────────────────────────────────────────────────────────┘
```

The view scrolls as a whole; the Merge section is `position: sticky; bottom: 0` with `background: var(--chrome)` and a top border, so the button is always in reach. The commit footer is hidden while this view shows (as it is for "History").

### Phone (390 px, the panel is a full-screen sheet)

```
┌──────────────────────────────────────┐
│ Changes 3 │ Files │ Details │ …    × │
│ ⑂ fix-login-redirect-loop ▾       ⟳ │
│ Uncommitted │ Since main │ … │ ✕ #12 │  view tabs scroll sideways
├──────────────────────────────────────┤
│ Fix login redirect loop          ↗  │
│ [Open] fix-login → main              │
│ ana · updated 5 min ago              │
│ ▍Fix 2 failing checks                │
│ ── Checks ────────────────────────── │
│ 2 failing · 1 running · 2 passed     │
│ [ Send failures to agent           ] │  full width, 44px
│ ✕ CI / build                     ▸  │  row 44px; second line:
│   failure · 1m 12s               ↗  │  conclusion · duration
│ ✕ CI / test                      ▸  │
│   failure · 3m 02s               ↗  │
│ ▸ 2 passed                           │
│ ── Review ────────────────────────── │
│ Changes requested                    │
│ [ Send comments to agent           ] │
│ …                                    │
├──────────────────────────────────────┤
│ ☐ Merge automatically when ready     │  sticky
│ [ Squash and merge             ] [▾] │
└──────────────────────────────────────┘
```

### Sections

**Header.** Title (`h3`, two lines then ellipsis, full text in `title`), state chip, `head → base` in `var(--mono)`, author, relative time (`updatedAt`). Chips: `Open` (`.chip`), `Draft` (`.chip`), `Merged` (`.chip` with `color: var(--accent)`), `Closed` (`.chip` with `color: var(--text-3)`), plus `From a fork` when `crossRepository`. The ↗ button opens `pr.url` through `web/js/core/external.js` and is labelled "Open on {provider}".

**Next step.** One line in `.in-banner` style (inset 2 px rail), with an optional second line. First match wins:

| Condition | Text (key) | Rail |
|---|---|---|
| `state: merged` | Merged into {base}. | none (`is-calm`) |
| `state: closed` | Closed without merging. | none |
| `conflicts` | Resolve conflicts with {base} | `var(--danger)` |
| `checks.failing > 0` | Fix {n} failing checks | `var(--danger)` |
| `review: changes_requested` or unresolved threads | Answer {n} review comments | `var(--warn)` |
| `draft` | Draft: mark it ready on {provider} to merge | `var(--warn)` |
| `mergeState: behind` | Bring {base} into this branch | `var(--warn)` |
| `checks.pending > 0` | Waiting for {n} checks | none |
| `review: review_required` | Waiting for a review | none |
| `mergeable: unknown` | Checking whether it can be merged… | none |
| otherwise | Ready to merge | `var(--accent)` |

The second line names the following condition when there is one ("Then answer 2 review comments.").

**Checks.** Heading with counts, the action button, then rows.

- Row: status mark, `workflow / name` (`name` alone for commit statuses), the forge's own word (`conclusion`, else `status`) in `var(--text-3)`, duration (`completedAt − startedAt`), ↗ link, twisty when `job` is not null.
- Order as the server sends it: failing, pending, passing. Passing checks are folded into one row "*n* passed".
- Expanding a failing row with a `job` shows the end of its log, the same 80 lines the prompt would carry, in `.ch-failure pre` style (`max-height: 240px`), loaded on demand from `GET /git/pr/prompt/checks` (cached 5 min by the server). Rows without a `job` have no twisty and their link is the way to the log.
- `checks.truncated` adds "Showing the first 200 checks."
- While `pending > 0` and the view is visible and the document is not hidden, the view asks again every 20 s (the server's cache is 15 s). After a push from this panel it asks once with `fresh=1`. The ⟳ button asks with `fresh=1`.

Status marks (icon plus hidden word, as in the chat view):

| `state` | Mark | Colour |
|---|---|---|
| `failing` | `#i-x` | `var(--danger)` |
| `pending` | spinner ring | `var(--text-2)` |
| `passing` | `#i-check` | `var(--text-3)` |

**Review.** The decision as a sentence ("Approved", "Changes requested", "Review required", or nothing), then the latest review of each reviewer (author, state, time, body clamped to 3 lines with "Show more"), then threads.

- Unresolved threads are open by default; each row: checkbox, `path:line` (`<bdi>`, `var(--mono)`), author, first comment clamped to 2 lines, `outdated` chip (`.chip.warn`), ↗.
- Clicking a row's text expands the whole thread (up to 20 comments). **Show in diff** opens the file's diff at that line in "Since main" when `outdated` is false.
- The checkboxes choose what "Send comments to agent" includes; all unresolved are ticked at first. The button's label carries the count: "Send 2 comments to agent".
- Resolved threads are folded into "*n* resolved".
- `partial` naming `threads`: the section shows "Review comments could not be loaded." · **Retry**, and the rest of the view is unaffected.
- Replying to or resolving a thread is not offered (no route); the ↗ link goes to the thread.

**Merge.** See [Merging](#merging).

### Sending failures or comments to the agent

1. The user presses **Send failures to agent** (or **Send *n* comments to agent**).
2. The button shows "Preparing…" and is disabled while `GET /git/pr/prompt/checks` (or `/comments`) runs. Reading job logs can take up to 30 s; after 2 s a line under the button says "Reading the logs of the failed jobs…".
3. A dialog opens (`.modal.form-dialog`, 560 px wide, full screen under 800 px):

```
┌ Send failing checks to the agent ───────────────────────────────── × ┐
│ To   [ Claude Code · terminal 1 ▾ ]            ● Waiting for input    │
│                                                                      │
│ ┌──────────────────────────────────────────────────────────────────┐ │
│ │ 2 CI checks are failing on GitHub pull request #12 (Fix login…)  │ │  textarea, mono 12px,
│ │ https://github.com/acme/widgets/pull/12                          │ │  14 rows, resizable
│ │ Branch fix-login at c888c79e. Find the cause of each failure…    │ │
│ │                                                                  │ │
│ │ 1. CI / build: failure                                           │ │
│ │    …                                                             │ │
│ └──────────────────────────────────────────────────────────────────┘ │
│ 2 checks · 4,812 characters                                          │
│ ⓘ Logs are written by programs and other people. Read them before    │
│   sending: the agent will treat them as part of your request.        │
│ ⚠ Shortened: 3 more checks did not fit.            (only when truncated)│
│                                                                      │
│                                   [Cancel]  [Copy]  [Send to agent]  │
└──────────────────────────────────────────────────────────────────────┘
```

4. **Send to agent** types the text into the chosen session through `sendToAgent` of `web/js/sessions/send.js` (4,000-character pieces, Enter after the last). `Mod+Enter` sends. On success the dialog closes, a toast says "Sent to {agent}", and the section shows a quiet line "Sent 14:02 · 2 failures" (`.ch-sent`, the pattern of sent review notes) until the checks change.
5. The target select lists the workspace's agent sessions with their state dot. The default is `agentSession(workspaceId)`.

Cases:

| Case | Behaviour |
|---|---|
| `count: 0` | No dialog. Toast: "No failing checks right now." (or "No unresolved comments.") and the view refreshes |
| Only pending checks (`pending > 0`, `count: 0`) | Toast: "Checks are still running." |
| The agent is working | Allowed: the dialog's status line reads "Working: the message will wait in its queue". With the chat queue (chat-view.md, data need 4) it is added to "Up next" |
| The agent is waiting on a permission dialog (`refusal()` returns `sendPerms`) | **Send to agent** is disabled; the line reads "{agent} is waiting for a permission answer. Answer it first." · **Show it** (opens the session) |
| No agent session, or it stopped | The primary button becomes **Start an agent with this** : it opens a new terminal in the workspace with the text as its first prompt (`POST /workspaces/terminal`), using the workspace's agent |
| `truncated: true` | The warning line; the full list is one click away through the pull request's link |
| The text is edited to empty | **Send to agent** disabled |
| Fetch fails | The dialog does not open; a failure block under the button (`failureBlock` of `web/js/diff/commit.js`) with **Retry**, and for `forge.auth` the existing "copy `gh auth login`" action |
| The user edited and closes | Closing with changes asks "Discard your edits?" (`.modal.small`) |

The first paragraph of the prompt (the server's instruction) is editable like the rest. Nothing is sent without the dialog; there is no "don't show again".

A single failing check can be sent alone: its expanded row has **Send this failure to agent**, which opens the same dialog with only that check (data need 2; until then the dialog opens with all of them and the user deletes the others).

### Merging

Control: `[primary button][caret]` and the auto-merge checkbox above it.

- The caret opens a `.menu` with the methods of `GET /git/forge` → `mergeMethods`: "Squash and merge", "Create a merge commit", "Rebase and merge", the current one marked with `#i-check` (`role="menuitemradio"`). The choice is remembered per project (`saveSetting('mergeMethod:' + projectId)`), initial value `squash`.
- The primary button's text is the chosen method. With the checkbox ticked it reads "Merge when ready (squash)".

State of the control:

| Pull request | Button | Checkbox | Line under the button |
|---|---|---|---|
| Ready (`mergeState: clean`, or `unstable`) | enabled, `.btn.primary` | hidden (`pr.autoMergeNotNeeded`) | `unstable`: "Some checks that are not required are failing." |
| Blocked by checks or review (`blocked`) | disabled unless the checkbox is ticked | shown | "Blocked: 2 failing checks, changes requested." |
| Checks running | as blocked | shown, and suggested: the hint reads "Tick to merge by itself when they pass." | "Waiting for 1 check." |
| Conflicts (`conflicts`, `dirty`) | replaced by **Resolve conflicts** (`.btn`): runs the existing "bring the base into the branch" action and shows the conflicts group | hidden | "This branch conflicts with {base}." |
| Behind (`behind`) | replaced by **Update from {base}** (existing `/git/merge-base-update`), then push | hidden | "{base} has commits this branch lacks." |
| Draft | disabled | hidden | "Drafts cannot be merged. Mark it ready on {provider}." · link |
| Unknown | disabled, text "Checking…" | hidden | The view asks again after 2 s, at most 5 times, then shows **Check again** |
| Auto-merge on (`autoMerge`) | **Turn off auto-merge** (`.btn`) | hidden | "Will merge by itself (squash) when checks and reviews pass. Turned on by {by}." |
| In a merge queue (answer `queued`) | disabled | hidden | "In the merge queue." |
| Merged | none | none | "Merged into {base}." · **Archive workspace** · **Fetch {base}** |
| Closed | none | none | "Closed without merging." |
| Local commits not pushed (`ahead > 0`) | enabled | as above | Warning line first: "2 commits are not pushed and will not be merged." · **Push** |
| Uncommitted changes | enabled | as above | "Uncommitted changes are not part of the pull request." |

Confirmation (`.modal.small .ask`):

```
┌──────────────────────────────────────────────┐
│ Merge pull request #12?                      │
│ Squash and merge fix-login into main.        │
│ Head commit c888c79e · 3 commits · +42 −7    │
│ ☐ Archive this workspace afterwards          │
│ The branch is kept, here and on GitHub.      │
│                    [Cancel]  [Merge]         │
└──────────────────────────────────────────────┘
```

- Focus starts on **Cancel**. **Merge** is `.btn.primary`. For auto-merge the title is "Merge #12 by itself when ready?" and the button "Turn on auto-merge".
- The request carries `sha: pr.headSha` (the head the view showed).
- While it runs (up to 60 s) the dialog's button reads "Merging…" and both buttons are disabled; closing the dialog does not cancel the request.
- Outcomes: `merged` → toast "Merged #12 into main", the view shows the merged state, the workspace is archived if asked. `auto` → the auto-merge state. `queued` → the queue state. `already: true` → the merged state, no error.
- Errors appear inside the dialog as a failure block and keep it open:

| `code` | Text | Action |
|---|---|---|
| `pr.headChanged` | New commits arrived since you looked. Review them and try again. | **Refresh** (closes the dialog, reloads) |
| `pr.conflicts` | It conflicts with {base} now. | **Show conflicts** |
| `pr.blocked` | Required checks or reviews are missing. | **Turn on auto-merge instead** |
| `pr.draft`, `pr.closed` | as in the state table | **Refresh** |
| `pr.methodNotAllowed` | This repository does not allow that merge method. | The method menu opens; the method is removed from it for this project |
| `pr.autoMergeUnavailable` | This repository does not have auto-merge turned on. | link to the repository settings on the forge |
| `forge.forbidden` | Your account may not merge here. | none |
| `forge.auth` | The GitHub CLI is not signed in. | **Copy `gh auth login`** · **Open a terminal** |
| `forge.timeout`, `forge.network` | GitHub did not answer. The merge may still have happened. | **Check again** (reloads with `fresh=1`) |

### States of the view

| State | What shows |
|---|---|
| No forge (`provider: null`) | The tab is not rendered; the footer line is hidden (as today) |
| CLI missing (`available: false`) | Tab "Pull request"; `.in-state`: "Install the GitHub CLI to see pull requests here." · the install page link · "ghostdev uses your own `gh` sign-in and stores no token." |
| Not signed in (`signedIn: false`, or 401 `forge.auth`) | `.in-state`: "The GitHub CLI is not signed in." · **Copy `gh auth login`** · **Open a terminal** |
| Loading | Three skeleton rows are not used anywhere in ghostdev; the view shows "Loading…" (`.state-loading`) after 300 ms and keeps the previous content until the answer arrives |
| No pull request (`pr: null`) | `.in-state`: "This branch has no pull request." · **Create pull request** (`.btn.primary`, the existing dialog) · when the branch is the base branch: "Pull requests start from a branch other than {base}." and no button |
| No checks (`checks.total: 0`) | Section text: "No checks ran for this commit." |
| No reviews, no threads | Section text: "No reviews yet." |
| Partial (`partial` not empty) | The failed section shows its own retry; a `.ch-truncated` line at the top is not used |
| Rate limited (429) | `.in-banner`: "GitHub is limiting requests. Trying again in a minute." Automatic refresh pauses for 60 s |
| Error (5xx, network) | `.ch-failure` block with the server's text and **Retry**; previous content stays under it, dimmed |
| Offline | Buttons that call the forge are disabled; the existing `#offline` chip explains |
| Long text | Titles wrap to two lines; check names ellipsize in the middle (`workflow / …name`), full text in `title` and in the expanded row; review bodies clamp |
| Many checks | Up to 200 rows; the list is not virtualized (200 rows of 26 px); passing ones are folded |
| Fork (`crossRepository`) | Chip "From a fork"; the send dialog adds: "This pull request comes from another repository. Its logs and comments deserve extra care." |

## Part 2: the issue browser

### Entry points

- Sidebar tools (`#side-tools`): a new entry **Issues** between "Tasks" and "Overview", icon `#i-issue` (new symbol: a circle with a dot). Rendered when any project has a forge with the `issues` capability.
- Palette: "Browse issues", "Browse pull requests", "New workspace from an issue…" (opens the browser with the search focused). Shortcut `Alt+Shift+I`.
- The new-workspace dialog gets a link under "First prompt": "Start from an issue or pull request…", which opens the browser as a picker.

The view opens as a center tab "Issues · {project}", like "Tasks · demo".

### Desktop (center pane ≥ 900 px)

```
┌ Issues ─ [ demo ▾ ]   [ Issues | Pull requests ]                      ⟳  Open on GitHub ↗ ┐
├ fg-bar ───────────────────────────────────────────────────────────────────────────────────┤
│ 🔍 label:bug crash                                   [Open ▾]  [Assigned to me] [Mine]     │
├ fg-list (380px) ─────────────────────────┬ fg-detail ─────────────────────────────────────┤
│ #42  Login redirects in a loop           │ #42  Login redirects in a loop                 │
│      ● bug  ● auth      dora · 2 d       │ [Open]  dora opened 2 days ago · 35 comments   │
│ ▍#41 Export reports as CSV               │ ● bug  ● auth        Assigned: ana             │
│      ● enhancement      ana · 5 d        │                                                │
│      ↳ Workspace: Add CSV export         │ [Start workspace]  [Open on GitHub ↗]  [Copy link] │
│ #39  Crash when the list is empty        │ ──────────────────────────────────────────────│
│      ● bug              bea · 1 w        │ When the session expires the app redirects to  │
│ …                                        │ /login, which redirects back…                  │
│                                          │                                                │
│ [ Load more ]                            │ Comments · newest 30 of 35                     │
│                                          │ ana · 1 d   I can reproduce it on staging…     │
└──────────────────────────────────────────┴────────────────────────────────────────────────┘
```

### Phone (390 px)

```
┌──────────────────────────────────────┐      ┌──────────────────────────────────────┐
│ Issues  [demo ▾]             ⟳   ↗  │      │ ← Issues              ↗   ⧉          │
│ [ Issues | Pull requests ]           │      │ #42  Login redirects in a loop       │
│ 🔍 Search issues                     │      │ [Open] dora · 2 d · 35 comments      │
│ [Open ▾] [Assigned to me] [Mine]     │      │ ● bug ● auth                         │
├──────────────────────────────────────┤  →   │ ──────────────────────────────────── │
│ #42 Login redirects in a loop        │      │ When the session expires the app     │
│     ● bug ● auth · dora · 2 d        │      │ redirects to /login…                 │
│ #41 Export reports as CSV            │      │                                      │
│     ● enhancement · ana · 5 d        │      │ Comments · newest 30 of 35           │
│     ↳ Workspace: Add CSV export      │      │ …                                    │
│ …                                    │      ├──────────────────────────────────────┤
│ [ Load more ]                        │      │ [ Start workspace                  ] │  sticky, 44px
└──────────────────────────────────────┘      └──────────────────────────────────────┘
```

Under 900 px of pane width the list and the detail are two screens; the back button returns to the list at the same scroll position and focus.

### The bar

- **Project** select (the pattern of the task board head). Only projects whose forge has `issues`.
- **Kind**: `Issues | Pull requests` (`.segmented-buttons`).
- **Search**: `input type="search"`, placeholder "Search issues" / "Search pull requests". The text goes to the forge as written (`q`, at most 256 characters, one line); a hint under the field while it has focus: "GitHub search syntax works: `label:bug`, `author:@me`." The request is sent 350 ms after typing stops and on Enter. `forge.badSearch` marks the field `aria-invalid` with the message under it.
- **State**: a `select` with the provider's `issueStates` or `pullRequestStates` (Open, Closed, All; Merged for pull requests).
- **Presets** (`.btn.toggle`, `aria-pressed`): "Assigned to me" adds `assignee:@me`; "Mine" adds `author:@me`. They edit the search text, so what is sent is always visible in the field.
- **Refresh** asks with `fresh=1`. **Open on {provider}** opens the repository's issue list.

The search, state and kind are remembered per project for the life of the page.

### List rows

`.fg-row`, a `button` in a `role="listbox"` list (`role="option"`, `aria-selected`), `min-height: 44px`, padding `6px 10px`, `border-bottom: 1px solid var(--line)`.

- Line 1: `key` (`#42`, `var(--mono)` 12 px, `var(--text-3)`), title (`var(--text)`, one line, ellipsis).
- Line 2 (`11.5px`, `var(--text-3)`): labels, author or first assignee, relative time. A label is a 8 px dot in the label's colour plus its name; the name carries the meaning, the dot is decoration (`aria-hidden`). At most 3 labels, then "+2".
- Pull requests add the state chip and the check mark (`✕ 2`, `◌`, `✓`) and `draft`.
- Line 3, only when a workspace already exists for it: "↳ Workspace: {name}" (`var(--text-2)`), and the detail's primary action becomes **Open workspace**.
- The selected row has `background: var(--surface-2)` and `box-shadow: inset 2px 0 0 var(--accent)`.
- `more: true` → **Load more** at the end (asks for `limit` + 30, up to 100; then "Showing the first 100. Narrow the search to see others." See data need 6).

### Detail

- Heading: key and title (`h2`, wraps), state chip (`Open`; `Closed · completed`; `Closed · not planned` from `stateReason`), author, created time, comment count, labels, assignees.
- Actions: **Start workspace** (`.btn.primary`), **Open on {provider}**, **Copy link**.
- Body: rendered with the safe markdown subset of chat-view.md (no raw HTML, images become links). `bodyTruncated` adds "The description is longer than ghostdev shows." · link.
- Comments: author, time, body (same renderer, clamped at 12 lines with "Show more"). Heading "Comments · newest 30 of 35" when `commentsTotal > 30`.
- For a pull request the detail shows the same header, the checks and review summary in one line each ("✕ 2 failing · changes requested"), and the body. The full pull request view lives in the changes panel of its workspace.

### Starting a workspace from an issue

1. **Start workspace** (button, or `Mod+Enter` on the selected row).
2. `GET /git/issue/workspace?id=42&project=…`. The button shows "Preparing…".
3. The new-workspace dialog opens, prefilled:

```
┌ New workspace ──────────────────────────────────────────────── × ┐
│ ⓘ From issue #42 · Login redirects in a loop                  ↗ │  .in-banner.is-calm, removable (×)
│ Project        [ demo ▾ ]                                        │
│ Where          (•) New worktree  ( ) Project folder              │
│ Workspace name [ #42 Login redirects in a loop              ]    │
│ Base branch    [ main ]      Branch name [ issue-42-login-re… ]  │
│ Agent [Claude Code ▾]  Permissions [Ask before acting ▾]  Model  │
│ First prompt                                                     │
│ ┌──────────────────────────────────────────────────────────────┐ │
│ │ Work on GitHub issue #42: Login redirects in a loop          │ │
│ │ https://github.com/acme/widgets/issues/42 …                  │ │
│ └──────────────────────────────────────────────────────────────┘ │
│ The description was written by dora, not by you. Read it before  │
│ starting: the agent will treat it as the task.                   │
│ ⚠ The description was shortened to fit.     (when promptTruncated)│
│ [⑂ Run with several agents…]            [Cancel] [Create workspace]│
└──────────────────────────────────────────────────────────────────┘
```

4. Everything is editable. Removing the banner (×) clears the link to the issue but keeps the text.
5. **Create workspace** posts to `/workspaces/create` as today. The workspace opens; the issue browser tab stays where it was.
6. `branch: null` from the server leaves "Branch name" empty (the server picks one), as the placeholder already says.

"Run with several agents…" keeps working from this dialog: an issue can start a fan-out.

### Starting a workspace from a pull request

`GET /git/pr/workspace?number=12` returns `create` and `checkout`. The server cannot yet start a branch at a pull request's head in every case (`docs/pull-requests-and-issues.md`), so the action depends on `checkout`:

| `checkout` | Action |
|---|---|
| `branchCheckedOut` and a workspace on that branch exists | **Open workspace** (selects it) |
| `trackingRef` set and `branchExists` false | **Start workspace**: the dialog opens with `base: trackingRef`; a note says "The workspace starts at the pull request's commits. Its 'Since {base}' view compares against {trackingRef} until the server can do better." |
| `branchExists` true, not checked out | Disabled **Start workspace** with the reason under it: "The branch {head} already exists here. Start a workspace from it in the project folder, or delete the local branch first." |
| `crossRepository` | Disabled, reason: "This pull request comes from a fork ({headOwner}). ghostdev cannot fetch forks yet." · **Copy the fetch command** (`git fetch {remote} {ref}`) |
| `headPresent` false, same repository | Disabled, reason: "Its commits are not here yet." · **Fetch** (the existing `/git/fetch`), then the first applicable row |

A disabled button keeps `aria-disabled="true"` and stays focusable, with the reason in `aria-describedby`, so keyboard users can reach the explanation.

### States of the browser

| State | What shows |
|---|---|
| No project has a forge | The sidebar entry is not rendered |
| CLI missing, not signed in | As in the pull request view, in the center (`.in-state`) |
| Issues disabled (409 `issues.disabled`) | "This repository has issues turned off." · **Pull requests** (switches kind) |
| Loading the list | "Loading…" in the list after 300 ms; the previous rows stay, `aria-busy="true"` |
| Empty, no search | "No open issues." · **Open on {provider}** |
| Empty, with a search | "Nothing matches “{q}”." · **Clear search** |
| Loading the detail | The header from the list row shows at once; the body shows "Loading…" |
| Nothing selected (desktop) | Detail pane: "Choose an issue to read it." |
| Not found (404) | Detail: "#42 is gone or you cannot see it." |
| Rate limited, error, offline | As in the pull request view |
| Long text | Titles wrap in the detail, ellipsize in the list; label names over 24 characters ellipsize; code blocks scroll sideways |

## Keyboard

| Keys | Where | Action |
|---|---|---|
| `Alt+G` | anywhere | Changes panel (existing) |
| `Alt+Shift+P` | anywhere | Changes panel on the pull request view |
| `Alt+Shift+I` | anywhere | Issue browser |
| `←` `→` | view tabs of the changes panel | Previous / next view (`role="tablist"`, roving `tabindex`) |
| `↑` `↓`, `Home`, `End` | check and thread lists, issue list | Move |
| `→` `←` or `Enter` | a check or thread row | Open / close |
| `Space` | a thread row | Tick / untick for sending |
| `O` | a row with a link | Open on the forge |
| `Mod+Enter` | send dialog | Send to agent |
| `Mod+Enter` | issue list or detail | Start workspace |
| `Enter` | issue list | Open the detail (phone) / move focus to the detail (desktop) |
| `Esc` | issue detail (phone) | Back to the list |
| `/` | issue browser, focus not in a field | Focus the search |
| `Alt+Shift+M` is taken (window menu) | | Merge has no shortcut: it is a deliberate action |

## Accessibility

| Element | Markup |
|---|---|
| View tabs | The existing `role="tablist"`; the new tab's name is "Pull request #12, 2 checks failing" (`aria-label`), not just the mark |
| Next step | `role="status"`; announced when it changes, not on every refresh (compare the key, not the DOM) |
| Sections | `section` with `aria-labelledby` its `h4` |
| Check list | `ul`; each row a `button` (when expandable) or plain row; accessible name "{state}, {workflow} {name}, {conclusion}, {duration}" |
| Log excerpt | `pre` with `tabindex="0"` and `aria-label` "End of the log of {name}" |
| Thread checkbox | `input type="checkbox"` with `aria-label` "Include the comment on {path} line {line}" |
| Send dialog | `dialog` with `aria-labelledby`; the note about quoted material is linked to the textarea with `aria-describedby`; the count line is `aria-live="polite"` |
| Merge split button | The caret has `aria-haspopup="menu"`, `aria-expanded`, `aria-label` "Merge method"; items `role="menuitemradio"` |
| Auto-merge checkbox | a real `label`; the hint is `aria-describedby` |
| Disabled merge | `aria-disabled="true"` and focusable, `aria-describedby` the blocking line |
| Issue list | `role="listbox"` with `aria-label` "Issues of {project}"; `aria-activedescendant` follows the arrows; `aria-busy` while loading |
| Issue detail | `article` with `aria-labelledby` its title; focus moves to the title (`tabindex="-1"`) when a row is opened with Enter |
| Labels | text; the colour dot is `aria-hidden` |
| Relative times | `time` with `datetime` and the absolute date in `title` |

Focus order in the pull request view: header link → next step (not focusable) → checks action → check rows → review action → reviews → threads → auto-merge checkbox → merge button → caret. In the browser: project → kind → search → state → presets → refresh → list → detail actions → detail body.

After sending to the agent, focus returns to the button that opened the dialog. After a merge, focus goes to the "Merged" line's first action.

Contrast: failing and warning text use `--danger` and `--warn`, 7.1:1 and 9.8:1 on `--surface`. State is never colour alone: every mark has a shape and a word. Label dots are decoration. The selected issue row adds a 2 px accent bar because `--surface-2` against `--chrome` is 1.2:1 and cannot carry selection by itself.

Targets: 26 px rows with a pointer, 44 px on coarse pointers for list rows and full-width primary actions.

Translated text: the merge button text can be long ("Fusionar cuando esté listo (squash)", "Fusionner dès que possible (squash)"): the button is `flex: 1`, `white-space: normal` on coarse pointers, and the method menu items never truncate. The check counts line wraps. Section action buttons move under the heading when they do not fit (`flex-wrap: wrap`).

## Interface text

Keys continue the `git_pr…` family of `web/js/panels/changes.i18n.js`; the browser's use `fg_`.

| Key | English | Spanish |
|---|---|---|
| `git_prTab` | Pull request | Pull request |
| `git_prTabLabel` | Pull request #{n}, {status} | Pull request n.º {n}, {status} |
| `git_prShow` | Show pull request | Mostrar pull request |
| `git_prOpenOn` | Open on {provider} | Abrir en {provider} |
| `git_prFork` | From a fork | Desde un fork |
| `git_prUpdated` | updated {time} | actualizado {time} |
| `git_prNextMerged` | Merged into {base}. | Fusionado en {base}. |
| `git_prNextClosed` | Closed without merging. | Cerrado sin fusionar. |
| `git_prNextConflicts` | Resolve conflicts with {base} | Resuelve los conflictos con {base} |
| `git_prNextChecks1` / `git_prNextChecks` | Fix 1 failing check / Fix {n} failing checks | Arregla 1 check fallido / Arregla {n} checks fallidos |
| `git_prNextComments1` / `git_prNextComments` | Answer 1 review comment / Answer {n} review comments | Responde 1 comentario de revisión / Responde {n} comentarios de revisión |
| `git_prNextDraft` | Draft: mark it ready on {provider} to merge | Borrador: márcalo como listo en {provider} para fusionar |
| `git_prNextBehind` | Bring {base} into this branch | Trae {base} a esta rama |
| `git_prNextWaitChecks1` / `git_prNextWaitChecks` | Waiting for 1 check / Waiting for {n} checks | Esperando 1 check / Esperando {n} checks |
| `git_prNextWaitReview` | Waiting for a review | Esperando una revisión |
| `git_prNextUnknown` | Checking whether it can be merged… | Comprobando si se puede fusionar… |
| `git_prNextReady` | Ready to merge | Listo para fusionar |
| `git_prThen` | Then {next}. | Después, {next}. |
| `git_prChecks` | Checks | Checks |
| `git_prChecksCounts` | {failing} failing · {pending} running · {passing} passed | {failing} fallidos · {pending} en curso · {passing} superados |
| `git_prPassed1` / `git_prPassed` | 1 passed / {n} passed | 1 superado / {n} superados |
| `git_prNoChecks` | No checks ran for this commit. | No se ejecutó ningún check para este commit. |
| `git_prChecksCut` | Showing the first {n} checks. | Se muestran los primeros {n} checks. |
| `git_prLogOf` | End of the log of {name} | Final del registro de {name} |
| `git_prNoLog` | No log here. Open the check on {provider}. | Aquí no hay registro. Abre el check en {provider}. |
| `git_prSendChecks` | Send failures to agent | Enviar fallos al agente |
| `git_prSendCheck` | Send this failure to agent | Enviar este fallo al agente |
| `git_prSendComments1` / `git_prSendComments` | Send 1 comment to agent / Send {n} comments to agent | Enviar 1 comentario al agente / Enviar {n} comentarios al agente |
| `git_prPreparing` | Preparing… | Preparando… |
| `git_prReadingLogs` | Reading the logs of the failed jobs… | Leyendo los registros de los jobs fallidos… |
| `git_prSendChecksTitle` | Send failing checks to the agent | Enviar los checks fallidos al agente |
| `git_prSendCommentsTitle` | Send review comments to the agent | Enviar los comentarios de revisión al agente |
| `git_prSendTo` | To | Para |
| `git_prSendCount` | {items} · {chars} characters | {items} · {chars} caracteres |
| `git_prQuotedNote` | Logs are written by programs and other people. Read them before sending: the agent will treat them as part of your request. | Los registros los escriben programas y otras personas. Léelos antes de enviarlos: el agente los tratará como parte de tu petición. |
| `git_prQuotedNoteComments` | Comments are written by other people. Read them before sending: the agent will treat them as part of your request. | Los comentarios los escriben otras personas. Léelos antes de enviarlos: el agente los tratará como parte de tu petición. |
| `git_prForkNote` | This pull request comes from another repository. Its logs and comments deserve extra care. | Este pull request viene de otro repositorio. Sus registros y comentarios merecen más cuidado. |
| `git_prShortened` | Shortened: {n} more did not fit. | Recortado: {n} más no cabían. |
| `git_prSend` | Send to agent | Enviar al agente |
| `git_prSendStart` | Start an agent with this | Iniciar un agente con esto |
| `git_prSendQueued` | Working: the message will wait in its queue | Trabajando: el mensaje esperará en su cola |
| `git_prSendPerms` | {agent} is waiting for a permission answer. Answer it first. | {agent} espera una respuesta de permiso. Respóndela primero. |
| `git_prShowIt` | Show it | Mostrarla |
| `git_prSent` | Sent to {agent} | Enviado a {agent} |
| `git_prSentLine` | Sent {time} · {items} | Enviado {time} · {items} |
| `git_prNoFailures` | No failing checks right now. | Ahora no hay checks fallidos. |
| `git_prStillRunning` | Checks are still running. | Los checks siguen en curso. |
| `git_prNoComments` | No unresolved comments. | No hay comentarios sin resolver. |
| `git_prDiscardEdits` | Discard your edits? | ¿Descartar tus cambios? |
| `git_prReview` | Review | Revisión |
| `git_prApproved` | Approved | Aprobado |
| `git_prChangesRequested` | Changes requested | Cambios solicitados |
| `git_prReviewRequired` | Review required | Revisión requerida |
| `git_prNoReviews` | No reviews yet. | Aún no hay revisiones. |
| `git_prUnresolved1` / `git_prUnresolved` | 1 unresolved comment / {n} unresolved comments | 1 comentario sin resolver / {n} comentarios sin resolver |
| `git_prResolved1` / `git_prResolved` | 1 resolved / {n} resolved | 1 resuelto / {n} resueltos |
| `git_prOutdated` | outdated | desactualizado |
| `git_prShowInDiff` | Show in diff | Ver en el diff |
| `git_prIncludeThread` | Include the comment on {path} line {line} | Incluir el comentario de {path}, línea {line} |
| `git_prThreadsFailed` | Review comments could not be loaded. | No se pudieron cargar los comentarios de revisión. |
| `git_prMerge` | Merge | Fusionar |
| `git_prMethod` | Merge method | Método de fusión |
| `git_prSquash` | Squash and merge | Squash y fusionar |
| `git_prMergeCommit` | Create a merge commit | Crear un commit de fusión |
| `git_prRebase` | Rebase and merge | Rebase y fusionar |
| `git_prAuto` | Merge automatically when checks and reviews pass | Fusionar automáticamente cuando pasen los checks y las revisiones |
| `git_prAutoHint` | Tick to merge by itself when they pass. | Márcalo para que se fusione solo cuando pasen. |
| `git_prAutoButton` | Merge when ready ({method}) | Fusionar cuando esté listo ({method}) |
| `git_prAutoOn` | Will merge by itself ({method}) when checks and reviews pass. Turned on by {by}. | Se fusionará solo ({method}) cuando pasen los checks y las revisiones. Lo activó {by}. |
| `git_prAutoOff` | Turn off auto-merge | Desactivar la fusión automática |
| `git_prBlocked` | Blocked: {reasons}. | Bloqueado: {reasons}. |
| `git_prUnstable` | Some checks that are not required are failing. | Fallan algunos checks que no son obligatorios. |
| `git_prConflictsLine` | This branch conflicts with {base}. | Esta rama tiene conflictos con {base}. |
| `git_prResolve` | Resolve conflicts | Resolver conflictos |
| `git_prBehindLine` | {base} has commits this branch lacks. | {base} tiene commits que faltan en esta rama. |
| `git_prUpdate` | Update from {base} | Actualizar desde {base} |
| `git_prDraftLine` | Drafts cannot be merged. Mark it ready on {provider}. | Los borradores no se pueden fusionar. Márcalo como listo en {provider}. |
| `git_prChecking` | Checking… | Comprobando… |
| `git_prCheckAgain` | Check again | Comprobar de nuevo |
| `git_prQueued` | In the merge queue. | En la cola de fusión. |
| `git_prUnpushed1` / `git_prUnpushed` | 1 commit is not pushed and will not be merged. / {n} commits are not pushed and will not be merged. | 1 commit no está enviado y no se fusionará. / {n} commits no están enviados y no se fusionarán. |
| `git_prUncommitted` | Uncommitted changes are not part of the pull request. | Los cambios sin confirmar no forman parte del pull request. |
| `git_prConfirmTitle` | Merge pull request #{n}? | ¿Fusionar el pull request n.º {n}? |
| `git_prConfirmAutoTitle` | Merge #{n} by itself when ready? | ¿Fusionar el n.º {n} automáticamente cuando esté listo? |
| `git_prConfirmText` | {method} {head} into {base}. | {method}: {head} en {base}. |
| `git_prConfirmHead` | Head commit {sha} | Commit de cabecera {sha} |
| `git_prArchiveAfter` | Archive this workspace afterwards | Archivar este espacio de trabajo después |
| `git_prBranchKept` | The branch is kept, here and on {provider}. | La rama se conserva, aquí y en {provider}. |
| `git_prMerging` | Merging… | Fusionando… |
| `git_prMergedToast` | Merged #{n} into {base} | N.º {n} fusionado en {base} |
| `git_prTurnOnAuto` | Turn on auto-merge | Activar la fusión automática |
| `git_prArchive` | Archive workspace | Archivar espacio de trabajo |
| `git_prFetchBase` | Fetch {base} | Traer {base} |
| `git_ePrHeadChanged` | New commits arrived since you looked. Review them and try again. | Han llegado commits nuevos desde que miraste. Revísalos y vuelve a intentarlo. |
| `git_ePrBlocked` | Required checks or reviews are missing. | Faltan checks o revisiones obligatorios. |
| `git_ePrMethod` | This repository does not allow that merge method. | Este repositorio no permite ese método de fusión. |
| `git_ePrAutoOff` | This repository does not have auto-merge turned on. | Este repositorio no tiene activada la fusión automática. |
| `git_eForbidden2` | Your account may not do this here. | Tu cuenta no puede hacer esto aquí. |
| `git_eForgeSilent` | {provider} did not answer. The merge may still have happened. | {provider} no respondió. Puede que la fusión se haya hecho igualmente. |
| `git_eRateLimited` | {provider} is limiting requests. Trying again in a minute. | {provider} está limitando las peticiones. Se reintentará en un minuto. |
| `git_prCliMissing` | Install the GitHub CLI to see pull requests here. | Instala la CLI de GitHub para ver aquí los pull requests. |
| `git_prCliNote` | ghostdev uses your own gh sign-in and stores no token. | ghostdev usa tu propio inicio de sesión de gh y no guarda ningún token. |
| `git_prSignedOut` | The GitHub CLI is not signed in. | La CLI de GitHub no tiene la sesión iniciada. |
| `git_prNone` | This branch has no pull request. | Esta rama no tiene pull request. |
| `git_prNoneBase` | Pull requests start from a branch other than {base}. | Los pull requests parten de una rama distinta de {base}. |
| `fg_issues` | Issues | Issues |
| `fg_prs` | Pull requests | Pull requests |
| `fg_tabTitle` | Issues · {project} | Issues · {project} |
| `fg_browseIssues` | Browse issues | Explorar issues |
| `fg_browsePrs` | Browse pull requests | Explorar pull requests |
| `fg_fromIssue` | New workspace from an issue… | Nuevo espacio de trabajo desde una issue… |
| `fg_fromLink` | Start from an issue or pull request… | Empezar desde una issue o un pull request… |
| `fg_searchIssues` | Search issues | Buscar issues |
| `fg_searchPrs` | Search pull requests | Buscar pull requests |
| `fg_searchHint` | {provider} search syntax works: label:bug, author:@me. | Vale la sintaxis de búsqueda de {provider}: label:bug, author:@me. |
| `fg_badSearch` | {provider} did not understand this search. | {provider} no entendió esta búsqueda. |
| `fg_stateOpen` / `fg_stateClosed` / `fg_stateMerged` / `fg_stateAll` | Open / Closed / Merged / All | Abiertas / Cerradas / Fusionados / Todas |
| `fg_assigned` | Assigned to me | Asignadas a mí |
| `fg_mine` | Mine | Mías |
| `fg_listLabel` | Issues of {project} | Issues de {project} |
| `fg_loadMore` | Load more | Cargar más |
| `fg_first100` | Showing the first {n}. Narrow the search to see others. | Se muestran las primeras {n}. Acota la búsqueda para ver otras. |
| `fg_hasWorkspace` | Workspace: {name} | Espacio de trabajo: {name} |
| `fg_start` | Start workspace | Iniciar espacio de trabajo |
| `fg_openWorkspace` | Open workspace | Abrir espacio de trabajo |
| `fg_copyLink` | Copy link | Copiar enlace |
| `fg_opened` | {author} opened {time} | {author} la abrió {time} |
| `fg_assignedTo` | Assigned: {names} | Asignada a: {names} |
| `fg_closedCompleted` | Closed · completed | Cerrada · completada |
| `fg_closedNotPlanned` | Closed · not planned | Cerrada · no planificada |
| `fg_comments` | Comments | Comentarios |
| `fg_commentsNewest` | Comments · newest {shown} of {total} | Comentarios · los {shown} más recientes de {total} |
| `fg_bodyCut` | The description is longer than ghostdev shows. | La descripción es más larga de lo que muestra ghostdev. |
| `fg_choose` | Choose an issue to read it. | Elige una issue para leerla. |
| `fg_noOpen` | No open issues. | No hay issues abiertas. |
| `fg_noMatch` | Nothing matches “{q}”. | Nada coincide con «{q}». |
| `fg_clear` | Clear search | Borrar búsqueda |
| `fg_gone` | {key} is gone or you cannot see it. | {key} ya no existe o no puedes verla. |
| `fg_disabled` | This repository has issues turned off. | Este repositorio tiene las issues desactivadas. |
| `fg_back` | Issues | Issues |
| `fg_fromIssueBanner` | From issue {key} · {title} | Desde la issue {key} · {title} |
| `fg_fromPrBanner` | From pull request #{n} · {title} | Desde el pull request n.º {n} · {title} |
| `fg_authorNote` | The description was written by {author}, not by you. Read it before starting: the agent will treat it as the task. | La descripción la escribió {author}, no tú. Léela antes de empezar: el agente la tratará como la tarea. |
| `fg_promptCut` | The description was shortened to fit. | La descripción se recortó para que cupiera. |
| `fg_prStartNote` | The workspace starts at the pull request's commits. Its “Since {base}” view compares against {ref} until the server can do better. | El espacio de trabajo parte de los commits del pull request. Su vista «Desde {base}» compara con {ref} hasta que el servidor lo resuelva mejor. |
| `fg_prBranchExists` | The branch {head} already exists here. Start a workspace from it in the project folder, or delete the local branch first. | La rama {head} ya existe aquí. Inicia un espacio de trabajo desde ella en la carpeta del proyecto o borra antes la rama local. |
| `fg_prFork` | This pull request comes from a fork ({owner}). ghostdev cannot fetch forks yet. | Este pull request viene de un fork ({owner}). ghostdev aún no puede traer forks. |
| `fg_prCopyFetch` | Copy the fetch command | Copiar el comando de fetch |
| `fg_prNotHere` | Its commits are not here yet. | Sus commits aún no están aquí. |
| `sc_pr` | Show the pull request | Mostrar el pull request |
| `sc_issues` | Browse issues | Explorar issues |

## Data the design needs

| # | Need | Why | Proposed shape | Without it |
|---|---|---|---|---|
| 1 | **Required or optional per check** | The "Blocked:" line and the next step should name only what blocks. `mergeState: unstable` says "something optional fails" but not which | `checks.items[].required: boolean` | The line says "2 failing checks" without telling them apart |
| 2 | **Prompt for chosen items** | Send one failure; send only the ticked threads | `GET /git/pr/prompt/checks?names=a,b` (or `jobs=901,902`), `GET /git/pr/prompt/comments?threads=PRRT_…,PRRT_…` | The dialog opens with all of them and the user deletes text. Unticking threads is hidden |
| 3 | **Pull request changes pushed to the browser** | Without it every open panel polls every 20 s, and a closed panel never learns that checks failed | An event `pr` on `GET /events`: `{ ws, number, state, checks: { passing, failing, pending }, review, mergeState }`, sent when a background refresh sees a change; and a notice in the inbox for "checks failed" and "changes requested" | Polling while the view is open; no inbox notice; the next step is only as fresh as the last look |
| 4 | **Pull request summary on the workspace** | The sidebar chip `#12 ✕`, and "↳ Workspace" in the issue list | `pr: { number, state, checks, review }` and `source: { type, key, url, title }` on each workspace of `GET /workspaces`; `source` accepted by `POST /workspaces/create` | No chip in the sidebar; the issue list cannot say "already has a workspace"; the dialog's banner is cosmetic |
| 5 | **Start a workspace at a pull request's head** | Described by the backend author in `docs/pull-requests-and-issues.md` ("A workspace from a pull request") | `start` (a ref or sha) separate from `base` in `/workspaces/create`; reuse of a free local branch; fetch of `checkout.ref` | The table in "Starting a workspace from a pull request": several cases are disabled with a reason |
| 6 | **Paging past 100** | `more` says there are others; there is no cursor | `cursor` in and out of `/git/issues` and `/git/prs` | "Showing the first 100. Narrow the search." |
| 7 | **Mark ready, convert to draft** | A draft cannot be merged and the only way out is the forge's site | `POST /git/pr/ready { number, draft: false }` | A link |
| 8 | **Update the branch on the forge** | "Behind" is fixed locally (merge the base, push). That is fine for an agent's branch; it rewrites nothing | None needed | The local action |
| 9 | **Reply to and resolve a review thread** | After the agent fixes a comment, the reviewer should see an answer | `POST /git/pr/thread/reply`, `/resolve` | A link to the thread |
| 10 | **Who can merge, which methods the repository allows** | To hide methods before the click instead of after an error | `GET /git/forge` → `mergeMethods` per repository, `canMerge`, `autoMergeAllowed` | The error table: the method is removed after the first refusal |
| 11 | **Create an issue, comment on an issue** | Deska offers both | `POST /git/issue/create`, `/comment` | "Open on {provider}" |
| 12 | **Trackers other than GitHub** | The provider interface exists; Linear, Jira and GitLab do not | A provider each | The project select lists only GitHub projects |
| 13 | **The one failing check's log without building a prompt** | Expanding a row reuses the prompt route; it returns every failing check's log | `GET /git/pr/check/log?job=901` | The prompt route, cached 5 min |
| 14 | **Old and new shape of the pull request** | `GET /git/pr` and `/git/pr/status` differ in case and names | Retire `GET /git/pr` once the interface uses `/git/pr/status` | Two shapes handled in `web/js/diff/store.js` |

## Acceptance criteria

1. In a workspace whose branch has a pull request, the changes panel shows a fourth view tab `#N` with a status mark, and `Alt+Shift+P` opens it from anywhere.
2. With no forge the tab is absent; with `gh` missing or signed out the view says so and offers the copy action; none of these states shows an error toast.
3. The view lists checks failing first, folds passing ones, shows durations, and refreshes every 20 s only while checks are pending and the view is visible.
4. The next step line matches the table for each of these fixtures: failing checks; changes requested with 2 unresolved threads; conflicts; draft; behind; all green and approved; merged.
5. **Send failures to agent** never types into the agent before the dialog is confirmed; the dialog's text equals `text` of `/git/pr/prompt/checks` until edited; an edit is what gets sent; `Mod+Enter` sends; the section then shows "Sent {time}".
6. With the agent on a permission dialog the send button is disabled with the reason; with no agent session it offers to start one with the text.
7. Unticking a review thread leaves it out of the sent text (once data need 2 exists; before that the checkboxes are not rendered).
8. The merge button's wording follows the method menu and the auto-merge checkbox; a blocked pull request cannot be merged without the checkbox; the confirmation names method, branches and the 8-character head.
9. Each merge error code in the table shows its text and action inside the dialog, and the dialog stays open.
10. A second click on Merge while the first request runs sends nothing.
11. After a merge the view shows the merged state without a manual refresh, and "Archive this workspace afterwards" archives it.
12. The issue browser lists issues of the chosen project, searches 350 ms after typing stops, keeps the search text visible when a preset is toggled, and restores scroll and focus when returning from a detail on a phone.
13. **Start workspace** opens the new-workspace dialog with name, branch, base and prompt from `/git/issue/workspace`, all editable, with the author note; creating it produces a workspace whose first prompt is the dialog's text.
14. For pull requests, each row of the `checkout` table produces the action listed; disabled actions are focusable and expose their reason to assistive technology.
15. Issue and pull request bodies containing HTML, images or `javascript:` links render as text or plain links; nothing is fetched from another origin.
16. At 390 × 844 nothing scrolls sideways except code blocks and the view tabs; primary actions are 44 px high; the merge control stays visible while the view scrolls.
17. Keyboard only: every action in both surfaces can be reached and used; focus returns to the opener after each dialog; arrow keys move in every list.
18. All text comes from `git_pr…` and `fg_…` keys in the four languages; with French selected no label is clipped in a 400 px panel.

## Not seen working

The forge routes were read as documentation and code (`server/modules/git/forge/`, prompts in `prompts.js`); no request was made against GitHub, so the wording of real `conclusion` and `mergeState` values, the time `gh run view --log-failed` takes, and the behaviour of auto-merge on a repository without branch protection were not observed. The existing changes panel was seen running (three uncommitted files, no remote), so its pull request line was never visible: its current look is taken from `web/js/diff/pr.js` and `web/css/changes.css:337`.
