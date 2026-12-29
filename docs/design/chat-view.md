# Design: chat view

**Status: specification. Nothing here is built.** The server side is described in `docs/chat.md` (branch `ingeniero-de-machine-learning-backend-de-vista-d`, commit `21aa4d6`); this document designs on that contract and lists what it still lacks in [Data the design needs](#data-the-design-needs).

The chat view shows an agent session as a conversation: what was asked, what the agent said, and what it did, as rows that can be opened. It is another face of the same session, switchable with the terminal, never a replacement for it.

## Who uses it and what goes wrong today

- The person supervising several agents. Today the only record of a turn is the terminal: tool output scrolls past, a permission dialog is a box drawn with characters, and on a 390 px phone a 120-column screen wraps into noise (seen in the running app: the prompt alone takes four wrapped lines).
- The questions they ask are: *what is it doing now, what did it change, does it need me, how much did it cost*. The terminal answers each one only by reading scrollback.
- Both competitors answer them with a structured thread (Orca's native chat, Deska's tasks). ghostdev's advantage to keep: the real terminal is always one key away, and nothing is hidden behind an account.

## Decisions

| # | Decision | Reason |
|---|---|---|
| 1 | Chat is a **face of a session tab** in the center, not a right-panel tab and not a separate tab | The session is one thing. A second tab would double every tab strip and split attention state. The right panel must stay free for the diff while reading the thread |
| 2 | The terminal stays mounted while chat shows | Switching back is instant and nothing is re-attached; the terminal remains the source of truth and the way out for anything the chat cannot do |
| 3 | Requests that need the user are **docked above the composer** and also shown in place in the thread | A permission request must be reachable without scrolling a long thread, and at 390 px |
| 4 | A turn's tool steps fold into **one summary row** when the turn ends; they are open while it runs | A finished turn of 40 tool calls is one line to scan; a running one shows progress |
| 5 | Number keys answer cards, mirroring the agent's own numbering | The same keys work in the terminal and in Peek (`web/js/sessions/peek.js`), so there is one habit, not two |
| 6 | Destructive requests are answered by pointer or by focusing the button, never by a bare number key | A stray keypress must not approve `git push --force` |
| 7 | No token-by-token streaming is faked | `docs/chat.md` says replies arrive block by block. The thread shows a live activity line instead, taken from the session's state |
| 8 | Long threads rely on CSS containment (`content-visibility`) plus paging, not a virtual list | The codebase has no framework and no build; containment gives most of the benefit with no scroll-position bugs |

## Where it lives

```
web/js/chat/            index.js (mount per session), store.js (cursor, merge by id), thread.js, steps.js,
                        cards.js, composer.js, usage.js, markdown.js, i18n.js, package.json, test/
web/css/chat.css        prefix cv-
```

- `web/js/workbench/index.js` owns the tab. A session tab gets a face: `terminal` or `chat`. The face is stored per session in the workbench's persisted state (`web/js/workbench/persist.js`), with a default per agent in Settings (`chatDefault`: `chat` or `terminal`; initial value `terminal` until the feature leaves beta).
- The chat is mounted in the content layer as a sibling of the terminal frame, same rectangle, `visibility` toggled the way `.content.on` already works (`web/css/workbench.css:8`).
- Strings come through `addStrings` like the changes panel does (`web/js/panels/changes.i18n.js`), keys prefixed `chat_`.

## Anatomy

### Desktop (center pane ≥ 640 px wide)

```
┌ group-bar ──────────────────────────────────────────────────────────────────────────────┐
│ ● Claude Code  ×   ○ Shell  ×   +                                                    ⋯ │
├ cv-head (32px) ─────────────────────────────────────────────────────────────────────────┤
│ [ Chat | Terminal ]   Greeting in app.js           claude-sonnet · ctx 41%   $0.12 ▾  ⋯ │
├ cv-thread (scrolls; column max 820px, centered) ────────────────────────────────────────┤
│                                                                                         │
│   ┌ cv-turn ──────────────────────────────────────────────────────────────────────────┐ │
│   │ You · 14:02                                                                        │ │
│   │ Add a greeting to app.js and run the tests                                         │ │
│   │                                                                                    │ │
│   │ ▸ Thought for 1.2 s                                                                │ │
│   │ I will read `app.js` first.                                                        │ │
│   │ ▾ 4 steps · 1 file · 6.8 s                                              (summary)  │ │
│   │   ✓ Read    app.js                                                      0.2 s   ▸  │ │
│   │   ✓ Edit    app.js                        +2 −1   [Diff]                1.5 s   ▸  │ │
│   │   ✕ Bash    npm test                                    exit 1          4.1 s   ▸  │ │
│   │   ⊘ Bash    git push                                    denied                  ▸  │ │
│   │ The test fails because `greet` is not exported. I will fix the export.            │ │
│   │                                                    1m 42s · 3.4k tokens · Copy     │ │
│   └────────────────────────────────────────────────────────────────────────────────────┘ │
│                                                                                         │
│   ┌ cv-turn (running) ────────────────────────────────────────────────────────────────┐ │
│   │ You · 14:05                                                                        │ │
│   │ Export it and push                                                                 │ │
│   │   ✓ Edit    app.js                        +1 −0   [Diff]                0.9 s   ▸  │ │
│   │   ◌ Bash    Push                                               waiting for you     │ │
│   │ ● Working · Running tests… 12 s                               (live activity line) │ │
│   └────────────────────────────────────────────────────────────────────────────────────┘ │
│                                                              [ ↓ Latest · 3 new ]       │
├ cv-dock (requests that need you; hidden when empty) ────────────────────────────────────┤
│ ▍Permission · Bash                                                            1 of 2  ‹ ›│
│  git push origin fix-login                                                              │
│  [1 Allow once] [2 Allow for this session] [3 Deny]      Tell it what to do instead… ⏎  │
├ cv-queue (hidden when empty) ───────────────────────────────────────────────────────────┤
│ Up next  ≡ Also update the README                               [Send now] [Edit] [×]   │
├ cv-composer ────────────────────────────────────────────────────────────────────────────┤
│ ┌───────────────────────────────────────────────────────────────────────────────────┐   │
│ │ Message Claude Code…                                                              │   │
│ └───────────────────────────────────────────────────────────────────────────────────┘   │
│ [Ask before acting ▾] [Plan first]                              [Stop]  [Queue ⏎]       │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

### Phone (390 px)

```
┌──────────────────────────────────────┐
│ ☰  Fix login redirect loop     ✉  ⋯ │  top bar (existing)
│ ● Claude Code ×   ○ Shell ×   +      │  tabs row (existing)
├──────────────────────────────────────┤
│ [Chat|Terminal]         $0.12 ▾   ⋯ │  cv-head: title and model move into the ⋯ menu
├──────────────────────────────────────┤
│ You · 14:02                          │
│ Add a greeting to app.js and run     │
│ the tests                            │
│                                      │
│ ▸ 4 steps · 1 file · 6.8 s           │
│ The test fails because `greet` is    │
│ not exported. I will fix the export. │
│                 1m 42s · 3.4k · Copy │
│ ──────────────────────────────────── │
│ You · 14:05                          │
│ Export it and push                   │
│ ✓ Edit  app.js        +1 −0      ▸   │  step rows: two lines when needed,
│   [Diff]                       0.9 s │  40px minimum height
│ ◌ Bash  Push    waiting for you  ▸   │
│ ● Working · 12 s                     │
├──────────────────────────────────────┤
│ ▍Permission · Bash          1 of 2 › │  dock: at most 45% of the height,
│ git push origin fix-login            │  scrolls inside
│ [ Allow once                       ] │  buttons stacked, full width, 44px
│ [ Allow for this session           ] │
│ [ Deny                             ] │
├──────────────────────────────────────┤
│ Message Claude Code…            [➤] │  one line, grows to 5; mode chips sit in
│ [Ask ▾] [Plan]              [Stop]   │  a second row only while focused
└──────────────────────────────────────┘
```

At 390 px the on-screen key bar (`#keybar`) is hidden while the chat face is showing: its keys are for terminals. It returns with the terminal face.

## Sizes and tokens

All colours are existing tokens of `web/app.css`. No new colour is introduced.

| Element | Class | Values |
|---|---|---|
| Header | `.cv-head` | height `var(--tabs)` (32 / 40 coarse); padding `0 8px`; `border-bottom: 1px solid var(--line)`; background `var(--chrome-bg)` |
| Face switch | `.segmented-buttons` + `.seg` (existing) | unchanged; `aria-pressed` on the active one |
| Thread | `.cv-thread` | `overflow-y: auto; overscroll-behavior: contain; padding: 12px 16px 24px` (phone `8px 12px 16px`); `scrollbar-width: thin` |
| Column | `.cv-col` | `max-width: 820px; margin: 0 auto` |
| Turn | `.cv-turn` | `padding: 12px 0; border-bottom: 1px solid var(--line)`; `content-visibility: auto; contain-intrinsic-size: auto 160px` |
| User text | `.cv-user` | `background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px`; text `13px/1.5 var(--ui)`; `white-space: pre-wrap; overflow-wrap: anywhere` |
| Speaker line | `.cv-who` | `11.5px`, `var(--text-3)`; name in `var(--text-2)`, weight 600 |
| Agent text | `.cv-text` | `13px/1.55 var(--ui)`, `var(--text)`; no bubble; `overflow-wrap: anywhere`; code spans `var(--mono)` 12.5px on `var(--surface-2)`, radius 3px, padding `0 4px` |
| Code block | `.cv-code` | `font: 12px/1.5 var(--mono); background: var(--chrome); border: 1px solid var(--line); border-radius: var(--radius); padding: 8px 10px; overflow-x: auto; max-height: 360px`; copy button `.iconbtn` 24px top right, visible on hover and on focus within |
| Step row | `.cv-step` | grid `16px 64px minmax(0,1fr) auto auto 20px`; `min-height: 26px` (40 coarse); `font-size: 12px`; `border-left: 1px solid var(--line-strong); padding-left: 10px` (the rail of `.in-step`, `web/css/insight.css:48`) |
| Step tool name | `.cv-tool` | `var(--mono)` 12px, `var(--text-2)` |
| Step title | `.cv-title` | `var(--text)`; one line, ellipsis; `<bdi>` around paths |
| Step meta | `.cv-meta` | `11.5px`, `var(--text-3)`, `font-variant-numeric: tabular-nums` |
| Summary row | `.cv-summary` | same height as a step; `var(--text-2)`; twisty rotates like `.item .twisty` |
| Card | `.cv-card` | `background: var(--surface); border: 1px solid var(--line-strong); border-radius: 6px; padding: 10px 12px; box-shadow: inset 2px 0 0 var(--warn)` for permission and question, `inset 2px 0 0 var(--accent)` for a plan, `inset 2px 0 0 var(--danger)` for a destructive request |
| Dock | `.cv-dock` | `border-top: 1px solid var(--line-strong); background: var(--chrome); max-height: 45%; overflow-y: auto` |
| Queue | `.cv-queue` | `border-top: 1px solid var(--line); padding: 4px 8px`; each item `min-height: var(--hit)` |
| Composer | `.cv-composer` | `border-top: 1px solid var(--line); padding: 8px; background: var(--chrome-bg)`; textarea min 1 line, max 8 lines (5 on phones), `resize: none` |
| Jump button | `.cv-latest` | `.btn`, positioned `right: 16px; bottom: 12px` inside the thread; `background: var(--surface-2)` |

Status marks in a step row are 14 px icons plus a visually hidden word, never colour alone:

| `status` | Mark | Colour | Hidden text |
|---|---|---|---|
| `running` | spinner ring (`.step-mark` of `web/css/workbench.css:140`, static under `prefers-reduced-motion`) | `var(--text-2)` | Running |
| `ok` | `#i-check` | `var(--text-3)` (success is the quiet case) | Done |
| `error` | `#i-x` | `var(--danger)` | Failed |
| `denied` | new symbol `#i-blocked` (circle with a diagonal) | `var(--warn)` | Denied |
| waiting for the user | hollow dot | `var(--warn)` | Waiting for you |

One new icon is needed in `web/index.html`: `i-blocked`. `i-external`, `i-arrowUp`, `i-arrowDown` are already used by `web/js/diff/` through its own `icon()`; the chat uses `web/js/core/dom.js`'s.

## What each step type becomes

| Step (`docs/chat.md`) | Rendering |
|---|---|
| `user`, `kind: prompt` | Starts a turn. `.cv-who` "You · 14:02", then `.cv-user`. `images: n` adds a chip "2 images" |
| `user`, `kind: queued` | Same, with chip "Sent while working" |
| `user`, `kind: message` | Speaker is the sending agent: "From Main Ghost" (needs the sender's name, see data needs); same bubble with `border-style: dashed` |
| `user`, `kind: notification` | One muted row: "Background task reported back", expandable |
| `user`, `kind: command` / `command-output`, `shell` / `shell-output` | One step-like row: tool name `/compact` or `!`, title the command, output on expand |
| `user`, `kind: compact-summary` | Collapsed row "Summary of the earlier conversation", expandable |
| `user`, `kind: meta` | Hidden. The header menu has "Show context notes"; then each is a muted collapsed row "Context added by Claude Code" |
| `assistant` | `.cv-text`, rendered by the safe markdown subset below. `truncated: true` adds a "Show all" button that calls the step route |
| `thinking` | Collapsed row "Thought for 1.2 s". Expandable only when `chars > 0`; otherwise it is plain text, not a button |
| `tool` | `.cv-step`. Details in [Tool steps](#tool-steps) |
| `tool` with `file` | Step row plus `+2 −1` (`.add` / `.del`) and a **Diff** button. Details in [File edits](#file-edits) |
| `tool: Agent` | Step row "Subagent · *title*"; when `agent` is present, meta "14 tools · 21k tokens · 48 s". Steps with `sidechain: true` are nested under it, collapsed |
| `question`, `kind: question` | Question card. Answered: collapses to "Asked: *header* → *answer*" |
| `question`, `kind: plan` | Plan card. Answered: collapses to "Plan approved" or "Plan sent back", expandable to the plan |
| `system`, `turn_duration` | Not a row: feeds the turn footer |
| `system`, `compact_boundary` | Divider across the column: "Conversation compacted · 5,000 → 800 tokens" |
| `system`, `api-error` | Row with `#i-x` in `var(--danger)`, the message as text, `role="alert"` when it arrives live |
| `system`, others | Muted row with `text` |
| `unknown` | Muted row "An entry ghostdev could not read (unknown-type)" with "Show raw" calling the step route. See [States](#states) for the banner |

### Turn grouping

A turn is every step with the same `turn`. Inside it, consecutive `tool` and `thinking` steps between two pieces of agent text form a **run**.

- While the turn is the last one and the session is working, every run is open.
- When the turn ends (a `turn_duration` step arrives, or the session leaves the working state), each run of 3 or more steps collapses into one `.cv-summary`: "*n* steps · *f* files · *duration*". Runs of 1 or 2 steps stay as rows. A run holding an `error` or `denied` step shows that mark and count on the summary ("4 steps · 1 failed").
- The user's own toggling wins: a run they opened stays open, one they closed stays closed, for the life of the page.
- Turn footer, right aligned, `11.5px var(--text-3)`: duration (from `turn_duration`, else last step's `at` minus first), tokens (sum of `usage.outputTokens` of the turn's steps), and a **Copy** link that copies the agent's text of the turn as markdown, without tool rows.

### Tool steps

Collapsed row: mark, tool name, title, an optional result word, duration, twisty.

- Result word: `exit 1` style is not in the data; the row shows "failed" for `error`, "denied" for `denied`, "interrupted" when `interrupted`, nothing for `ok`.
- `permission` present: a small chip after the title, "allowed by you", "allowed by a rule", "always allowed", from `decision` and `source`.
- Duration: `durationMs` formatted by `span()` of `web/js/core/format.js`; while running, a counter from `startedAt` that updates once a second (not animated per frame).

Expanded (button `aria-expanded`, region below the row):

```
  ✕ Bash    npm test                                         failed    4.1 s   ▾
  ┌ Input ─────────────────────────────────────────────────────────────────────┐
  │ command      npm test                                                      │
  │ description  Run the tests                                                 │
  ├ Output ─────────────────────────────────────────────── [Copy] [Show all] ──┤
  │ > demo@1.0.0 test                                                          │
  │ FAIL test/app.test.js …                                                    │
  └────────────────────────────────────────────────────────────────────────────┘
```

- Input: a two-column list of `input` (keys `var(--text-3)`, values `var(--mono)`), reusing `.fact` from `web/css/info.css`.
- Output: `.cv-code`, the 600 characters the list returned. "Show all" calls `GET /chat/step` and replaces the block; above 65 536 characters the block says so and offers "Open in terminal".
- `stderr` from the detail route is a second block titled "Errors".
- Expanding fetches the detail once and caches it by `id` + `rev`.

### File edits

`tool` steps with `file`:

- The row shows `rel` (or the last two segments of `path` when `rel` is null, full path in `title`), then `+added −removed`.
- **Diff** button (text, not an icon; `.btn` 22 px high in the row, 36 px coarse):
  1. If the file still has changes in the workspace, it opens the changes panel on that file: `panels.open('changes')` then the diff of `rel` (the same call the files list makes, `web/js/panels/changes.js`). On screens under 1200 px the panel is an overlay or sheet as it is today.
  2. If the file has no pending change (committed since), the button reads **Edit** and expands the step in place.
- Expanding the row shows the hunk this call made (`detail.diff.text`), drawn with the unified diff renderer of `web/js/diff/body.js` in its read-only mode, under the caption "What this step changed. The file may have changed since."
- `op: create` shows the chip "new file". An edit outside the session folder (`rel: null`) shows the chip "outside the workspace" in `.chip.warn`.
- The turn footer adds "*f* files changed" as a link that opens the changes panel on "Uncommitted".

### Question card

```
┌ ▍Question · Greeting ─────────────────────────────────────────── 1 of 2 ┐
│ Which greeting should the app print?                                    │
│ ( ) 1  Hello     Plain                                                  │
│ ( ) 2  Howdy     Informal                                               │
│ ( ) 3  Something else:  [______________________________]                │
│                                              [Skip]  [Next] / [Answer]  │
└─────────────────────────────────────────────────────────────────────────┘
```

- One question at a time, "1 of 2" when `questions.length > 1`. `multiSelect: true` uses checkboxes, otherwise radios, in a `fieldset` whose `legend` is the question.
- Number keys 1–9 choose an option while focus is inside the card and not in the text field. Enter activates the primary button.
- "Answer" sends every answer together. "Skip" dismisses (the agent receives a dismissal).
- Answered: one row "Asked: Greeting → Hello". Dismissed: "Asked: Greeting → skipped".

### Permission card

```
┌ ▍Permission · Bash ──────────────────────────────────────────────────────┐
│ Push                                                    (step title)     │
│ ┌──────────────────────────────────────────────────────────────────────┐ │
│ │ git push origin fix-login                                            │ │  the request, verbatim,
│ └──────────────────────────────────────────────────────────────────────┘ │  .cv-code, max 8 lines + Show all
│ [1 Allow once] [2 Allow for this session] [3 Deny]                       │
│ Tell it what to do instead…                                        [Send]│
└──────────────────────────────────────────────────────────────────────────┘
```

- Buttons, left to right: **Allow once** (`.btn.primary`), **Allow for this session** (`.btn`), **Deny** (`.btn`). The digit is a `kbd` inside the button, hidden on coarse pointers.
- The text field denies and sends the text as guidance in one action.
- For an edit, the body is the hunk (as in [File edits](#file-edits)) instead of a code block, so the user approves what they can read.
- **Destructive requests** (`pending.destructive: true`, see data needs; until then a client-side match on the command: `rm -r`, `git push --force`/`-f`, `git reset --hard`, `git clean -f`, `git branch -D`, `drop table`, `mkfs`, `dd of=`): the card's rail is `var(--danger)`, a line reads "This can delete work. Read it before allowing.", "Allow for this session" is not offered, the primary style moves to **Deny**, and number keys do nothing. The buttons still work by click, tap, or Tab + Enter.
- A request from a subagent (`subagent: true`) adds the chip "from a subagent".
- When `stepId` is null the card says which tool and title it is about and offers only **Open terminal** next to the three answers, because the call could not be matched.
- After an answer the card collapses into the step row, whose chip reads "allowed by you" or "denied".

### Plan card

```
┌ ▍Plan ───────────────────────────────────────────────────────────────────┐
│ 1. Export `greet` from app.js                                            │  markdown, max-height 50vh, scrolls
│ 2. Update the test import                                                │
│ 3. Run the tests                                                         │
│ [Approve and build]   [Keep planning]      What should change?…   [Send] │
└──────────────────────────────────────────────────────────────────────────┘
```

- **Approve and build** leaves plan mode with the permission mode the composer shows. **Keep planning** needs text in the field; the button is disabled while it is empty and the field's `aria-describedby` says why.
- The newest plan of the session is also reachable from the header menu ("Show plan"), which scrolls to it.

### The dock

- Holds every entry of `pending`, oldest first, one visible at a time with "1 of 2" and previous / next buttons (`‹ ›`, `aria-label` "Previous request" / "Next request").
- The same card is also in the thread at its step. Answering either removes both.
- The dock never takes focus by itself. A visually hidden `role="alert"` region announces "Permission requested: Bash, Push". `Alt+A` (the existing "next session that needs you") lands on the dock's primary button when the session on screen is the one waiting.
- When the dock opens and the thread was at the bottom, the thread stays at the bottom (the dock takes height from the thread, the scroll position is corrected in the same frame).

## The composer

| State of the session | Primary button | Other controls |
|---|---|---|
| Idle, waiting for input | **Send** (`.btn.primary`) | Mode menu, Plan first |
| Working | **Queue** | **Send now** appears next to it once there is text; **Stop** (`.btn.danger`) |
| Waiting for a permission or an answer | **Queue** | A hint line: "Answer the request above first, or queue this for later." |
| Stopped (agent exited, shell) | disabled | Banner in place of the composer: "The agent is not running." **Restart agent** · **Open terminal** |
| Unknown or offline | disabled | The existing `#offline` chip explains |

- **Enter** sends or queues; **Shift+Enter** inserts a line. On coarse pointers Enter inserts a line and only the button sends, because phone keyboards have no Shift+Enter. `enterkeyhint="send"` is set only on fine pointers.
- **Mod+Enter** is "Send now": it interrupts the running turn and delivers the text. While idle it is the same as Enter.
- **Esc** with focus in an empty composer while the agent works arms Stop: the Stop button gets focus styling and a status line says "Press Esc again to stop". A second Esc within 2 s stops the turn. With text in the field, Esc does nothing (it never clears text).
- **↑** in an empty composer recalls the previous prompt of this session; **↓** goes forward.
- **Mode menu** (`.btn` with caret, opens a `.menu`): the session's permission modes from the agent definition (`permissionModes` of `GET /agents`), labelled with the existing strings for `manual`, `auto`, `yolo`. The current one comes from `meta.permissionMode`. A mode the agent cannot switch to while running is shown disabled with the reason in `aria-describedby`.
- **Plan first** (`.btn.toggle`, `aria-pressed`): the next message starts a read-only planning turn that ends in a plan card. It turns itself off after that message. When pressed, the placeholder reads "Describe the change. The agent will plan it and wait for your approval."
- Pasting an image or files reuses `web/js/terminal/paste-image.js` and `paste-files.js`: the upload lands in the workspace and its path is inserted, exactly as in the terminal. Attachments appear as chips above the textarea, each with a remove button.
- Draft text is kept per session in memory and in `sessionStorage`, so switching tabs or faces never loses it.
- The textarea's label is "Message to *agent name*" (visually hidden `label`); the placeholder is not the label.

### Queue ("Up next")

- A message sent while the agent works becomes a row in `.cv-queue`: drag handle, the first line of the text, **Send now**, **Edit**, **Remove**.
- Rows are a list (`role="list"`). Reordering works by drag and by keyboard: with a row's handle focused, **Alt+↑ / Alt+↓** moves it, announced as "Moved to position 2 of 3".
- **Edit** moves the text back into the composer and removes the row; **Send now** interrupts and delivers that row first.
- When the turn ends the first row is delivered automatically, then the next after that turn ends.
- Until the server has a queue (see data needs) the first release ships the **simple form**: Queue types the message into the agent straight away (Claude Code keeps its own queue and the step later appears as `kind: queued`), the row is shown read-only as "Sent, waiting for the agent" until that step arrives, and Edit, Remove and reordering are not offered.

## Header

- **Face switch**: `Chat | Terminal`. `Alt+C` toggles (new command `session.face`, `passthrough` so that Alt+C reaches the shell when the tab has no chat).
- **Title**: `meta.title`, else the workspace name; one line, ellipsis, `title` attribute with the full text.
- **Model and context**: `meta.model` shortened, and `ctx 41%` from the session's `usage.contextPct` (already in the store, `web/js/sessions/labels.js:66`). 65 % and above uses `var(--warn)`, 85 % and above `var(--danger)`, the thresholds of `web/js/topbar/usage.js`.
- **Usage button**: `$0.12` when `usage.costUsd` is a number, else the output tokens ("3.4k out"). Opens a `.pop`:

```
┌ Usage of this session ───────────────────┐
│ Cost (Claude Code's estimate)     $0.12  │
│ Input tokens                        365  │
│ Output tokens                       305  │
│ Read from cache                  22,000  │
│ Written to cache                  1,100  │
│ Model responses                      11  │
│ Context window                      41%  │
│ ──────────────────────────────────────── │
│ With a subscription the cost is an       │
│ estimate, not a charge.                  │
└──────────────────────────────────────────┘
```

  It reuses `#status-body dl` styling (`web/css/topbar.css:69`). Numbers use `Intl.NumberFormat(lang())`.
- **Menu (⋯)**: Open terminal beside (splits right with the terminal face), Show plan, Show context notes (checkbox item), Expand all steps, Collapse all steps, Copy conversation as markdown, Jump to start.

## Safe markdown subset

`web/js/chat/markdown.js` builds DOM nodes; it never sets `innerHTML`.

- Paragraphs, line breaks, `**bold**`, `*italic*`, `` `code` ``, fenced code (language label, highlighted by `web/js/diff/highlight.js`), ordered and unordered lists (two levels), headings (rendered as bold paragraphs of 13 px: a reply must not out-shout the interface), block quotes, horizontal rules, tables as a real `table` with `overflow-x: auto` on a wrapper.
- Links: only `http:` and `https:`, opened through `web/js/core/external.js`, with the host shown in `title`. Anything else is plain text.
- Raw HTML is shown as text. Images are not loaded; `![alt](url)` becomes a link.
- `path/to/file.js:42` patterns inside code spans that resolve inside the workspace become buttons that open the file panel at that line.

## Flow

1. The user opens a workspace. Its agent tab shows the face stored for the session (or the default).
2. `GET /chat/steps?s=…` loads the newest 100 steps. The thread renders and scrolls to the end.
3. Each `chat` event for the session triggers `GET /chat/steps?after=<cursor>`; steps are merged by `id`, the list stays sorted by `seq`.
4. The user reads. A run can be opened; a step can be opened; a Diff button opens the changes panel.
5. The agent asks for permission: the dock appears with the card, the tab and sidebar already show the amber state. The user presses 1, or clicks. The card collapses.
6. The user types the next message. If the agent is working it is queued; Mod+Enter redirects the turn instead.
7. The user scrolls up: at 400 px from the top the previous page loads (`before=<lowest seq>`), and the scroll position is held on the same row.
8. At any time `Alt+C` shows the terminal with the same session, and `Alt+C` again returns to the same scroll position.

## Scrolling and long threads

- **Stick to bottom**: when the thread is within 48 px of the end, new steps keep it at the end. Otherwise the position holds and `.cv-latest` appears: "Latest" plus a count of new steps ("Latest · 3 new"); it becomes amber-bordered (`var(--warn)`) when one of them needs the user.
- **Paging**: 100 steps a page. Older pages load on reaching the top, with a row "Loading earlier steps…" (`role="status"`). When `first > 1` and the oldest loaded step is `first`, the top shows "Earlier steps are no longer kept (the newest 5,000 are). The terminal's scrollback may still have them."
- **Memory bound**: at most 1,500 steps are kept in the page. Loading older pages beyond that drops the newest ones that are off screen and shows `.cv-latest`; pressing it reloads the newest page. Loading newer drops the oldest in the same way.
- **Rendering cost**: `.cv-turn` uses `content-visibility: auto`. Collapsed runs render no step rows at all (the rows are created on first opening). Expanded details are removed from the DOM when their turn is more than 30 turns away from the viewport, and restored from the cache on return.
- **A single turn with thousands of steps** (a long autonomous run): the open run of the running turn shows only its last 50 steps under a row "Show 1,240 earlier steps of this turn", which pages in 200 at a time.
- **Updates**: at most one render per animation frame and one fetch per `chat` event (the server already limits those to one every 400 ms). The running-duration counters share one 1 s timer and stop while the document is hidden.
- **Find**: `Mod+F` with focus in the chat opens a find bar (the pattern of `.df-bar`) that searches the loaded steps' text and titles, reports "*n* matches in the loaded part", opens the runs that hold matches, and offers "Search earlier steps" which pages back until a match or the start.

## States

| State | When | What shows |
|---|---|---|
| Loading | First request pending | `.state-loading` text "Loading…" in the thread after 300 ms; the composer is enabled (typing does not depend on the transcript) |
| Empty | `total: 0` and the agent is running | `.state-card`: "Nothing here yet" · "Ask *agent* for something below. The conversation appears as it works." Focus goes to the composer |
| No transcript yet | 404 `chat.noTranscript` for a Claude Code session started by ghostdev less than 30 s ago | Same as Empty, with the line "Waiting for *agent* to start…" and a retry every 2 s, at most 15 times |
| Session without a transcript | 404 `chat.noTranscript` otherwise (started by hand, hooks missing) | `.state-card`: "This session has no conversation record" · "ghostdev reads the record of sessions it starts itself. This one was started by hand, so only the terminal can show it." · **Show terminal** (primary) · **How sessions are tracked** (opens `docs/claude-status.md` on the web) |
| Transcript missing | 404 `chat.transcriptMissing` | `.state-card`: "The conversation record is gone" · "*agent* deletes old records (after 30 days by default). The terminal still works." · **Show terminal** |
| Agent without support | The session's agent has no adapter (`adapter` absent for it; today Codex, Gemini CLI, opencode, custom agents, shells) | The face switch is not rendered for that tab. `Alt+C` shows a toast: "*agent* has no chat view yet. It works in the terminal." The setting "Open sessions as chat" lists which agents it applies to |
| Error | Network failure or 5xx | Banner `.view-banner.error` above the thread: "Could not load the conversation." · **Retry**. The steps already loaded stay visible and are marked stale by `opacity: .7` on the thread |
| Offline | `#offline` is showing | The thread stays; the composer's buttons are disabled with the hint "No connection to the server." |
| Reset | An answer with `reset: true` | The thread is replaced; a divider "New conversation" is the first row, and a toast is not shown (it is not an error) |
| Unreadable entries | `transcript.lines.unknown / total lines > 5 %` or 10 unknown steps in a row | Banner `.in-banner` style, calm: "This version of *agent* writes entries ghostdev cannot read yet. The terminal shows everything." · **Show terminal** · dismiss (per session) |
| Partial text | A step with `truncated: true` | "Show all" on that step |
| Long text | Any | User bubbles clamp at 12 lines with "Show more"; code blocks scroll; titles ellipsize with the full text in `title` and reachable by expanding |
| Stopped | The agent process ended | Composer banner (see [The composer](#the-composer)); the thread stays readable |
| Stale after reboot | `available: false` in `GET /chat/sessions` | Same as "Transcript missing" |

## Keyboard

| Keys | Where | Action |
|---|---|---|
| `Alt+C` | anywhere, a session tab focused | Switch between chat and terminal |
| `Tab` / `Shift+Tab` | chat | Header → thread → dock → queue → composer |
| `↑` `↓` | thread focused | Previous / next row (roving `tabindex`) |
| `→` `←` | on a run or a step | Open / close |
| `Enter` or `Space` | on a row | Toggle open |
| `Home` `End` | thread | First loaded row / latest |
| `[` `]` | thread | Previous / next turn |
| `D` | on a file step | Open its diff |
| `C` | on a turn or a code block | Copy |
| `1`–`9` | focus inside a card, not in a field | Choose that option (not for destructive requests) |
| `Enter` | card | Primary button |
| `Esc` | card's text field | Leave the field, keep the text |
| `Enter` / `Shift+Enter` | composer | Send or queue / new line |
| `Mod+Enter` | composer | Send now (redirect the running turn) |
| `Esc` `Esc` | empty composer, agent working | Stop the turn |
| `↑` `↓` | empty composer | Prompt history |
| `Alt+↑` `Alt+↓` | queue row handle | Reorder |
| `Mod+F` | chat | Find in conversation |
| `/` | thread focused | Focus the composer |

Single-letter keys act only while focus is on a thread row (WCAG 2.1.4): never from a text field, and they can be turned off with the existing shortcuts setting pattern. All of them are listed in the settings' shortcut list (`shortcutList()` in `web/js/app/commands.js`) under a "Chat" heading, and the palette gets: "Show chat / Show terminal", "Stop the agent", "Copy conversation", "Show plan".

## Accessibility

| Element | Markup |
|---|---|
| Chat root | `section` with `aria-label` "Conversation with *agent*" |
| Face switch | `div role="group"` labelled "View"; two buttons with `aria-pressed` |
| Thread | `div role="feed"` with `aria-busy` while a page loads; each turn `article` with `aria-posinset`, `aria-setsize="-1"`, `aria-labelledby` its speaker line |
| Run summary and step row | `button` with `aria-expanded` and `aria-controls`; the row's accessible name is "*status*, *tool*, *title*, *duration*" in that order |
| Step detail | `div role="region"` labelled by its row |
| Status mark | icon `aria-hidden="true"` plus a `.offscreen` word |
| Live activity line | `role="status"`, `aria-live="polite"`, updated at most every 5 s for assistive technology (the visible counter updates each second in an `aria-hidden` span) |
| New agent text while the user is elsewhere | Not announced step by step. One polite message when the turn ends: "*agent* finished: *first 120 characters*" |
| Card | `section` with `aria-labelledby` its title; options in `fieldset` + `legend`; destructive warning linked with `aria-describedby` on the Allow button |
| Request announcement | one `.offscreen` `role="alert"` region per chat |
| Dock navigation | buttons with `aria-label`; the position "1 of 2" is `aria-live="polite"` |
| Queue | `ul`; each handle is a `button` with `aria-label` "Reorder: *first line*", `aria-describedby` the reorder instructions |
| Composer | `form`; `label` for the textarea; Stop has `aria-keyshortcuts="Escape Escape"`; the send button's name changes with state ("Send", "Queue") |
| Usage button | `aria-label` "Usage of this session: $0.12, context 41 percent" |

Focus order follows the visual order, top to bottom. Opening or closing a row never moves focus. After answering a card, focus goes to the next pending card's primary button, or to the composer when none is left. Switching face puts focus in the composer (chat) or the terminal (terminal).

Contrast, measured on the tokens: body text `--text` on `--bg` 15.3:1; `--text-2` on `--surface` 8.8:1; `--text-3` on `--bg` 5.97:1 and on `--surface` 5.62:1, so `--text-3` is allowed for 11.5 px meta text and not smaller. Card borders use `--line-strong` only as decoration; the card is told apart by its `--surface` fill and its coloured rail (`--warn` on `--surface` 9.8:1). Focus uses the global `:focus-visible` ring (`--accent` on `--bg` 11.8:1).

Targets: 26 px rows with a pointer, 40 px on coarse pointers (the app's `--hit`); card buttons 44 px high and full width under 480 px.

Motion: the only animations are the spinner and the twisty rotation (120 ms); both are off under `prefers-reduced-motion`. Scrolling to the latest is instant, not smooth.

Translated text: buttons in cards wrap onto more rows (`flex-wrap: wrap`) and never truncate; "Allow for this session" is 31 characters in Spanish and 33 in French. The face switch labels stay one word in the four languages. Step rows give the title the flexible column, so longer status words shorten the title, not the other way round.

## Interface text

Keys are proposed for `web/js/chat/i18n.js`; Portuguese and French are written with the implementation, following these two.

| Key | English | Spanish |
|---|---|---|
| `chat_faceChat` | Chat | Chat |
| `chat_faceTerminal` | Terminal | Terminal |
| `chat_view` | View | Vista |
| `chat_with` | Conversation with {agent} | Conversación con {agent} |
| `chat_you` | You | Tú |
| `chat_from` | From {name} | De {name} |
| `chat_queuedChip` | Sent while working | Enviado mientras trabajaba |
| `chat_images1` / `chat_images` | 1 image / {n} images | 1 imagen / {n} imágenes |
| `chat_thought` | Thought for {time} | Pensó durante {time} |
| `chat_steps1` / `chat_steps` | 1 step / {n} steps | 1 paso / {n} pasos |
| `chat_files1` / `chat_files` | 1 file / {n} files | 1 archivo / {n} archivos |
| `chat_failed1` / `chat_failed` | 1 failed / {n} failed | 1 falló / {n} fallaron |
| `chat_stRunning` | Running | En curso |
| `chat_stDone` | Done | Hecho |
| `chat_stFailed` | Failed | Falló |
| `chat_stDenied` | Denied | Denegado |
| `chat_stWaiting` | Waiting for you | Te espera |
| `chat_interrupted` | interrupted | interrumpido |
| `chat_allowedYou` | allowed by you | lo permitiste |
| `chat_allowedRule` | allowed by a rule | permitido por una regla |
| `chat_allowedAlways` | always allowed | permitido siempre |
| `chat_input` | Input | Entrada |
| `chat_output` | Output | Salida |
| `chat_errors` | Errors | Errores |
| `chat_showAll` | Show all | Mostrar todo |
| `chat_showMore` | Show more | Mostrar más |
| `chat_diff` | Diff | Diff |
| `chat_edit` | Edit | Edición |
| `chat_editCaption` | What this step changed. The file may have changed since. | Lo que cambió este paso. El archivo puede haber cambiado después. |
| `chat_newFile` | new file | archivo nuevo |
| `chat_outside` | outside the workspace | fuera del espacio de trabajo |
| `chat_subagent` | Subagent | Subagente |
| `chat_subagentMeta` | {tools} tools · {tokens} tokens · {time} | {tools} herramientas · {tokens} tokens · {time} |
| `chat_fromSubagent` | from a subagent | de un subagente |
| `chat_compacted` | Conversation compacted · {before} → {after} tokens | Conversación compactada · {before} → {after} tokens |
| `chat_summaryRow` | Summary of the earlier conversation | Resumen de la conversación anterior |
| `chat_metaRow` | Context added by {agent} | Contexto añadido por {agent} |
| `chat_unknownRow` | An entry ghostdev could not read ({reason}) | Una entrada que ghostdev no pudo leer ({reason}) |
| `chat_showRaw` | Show raw | Ver sin procesar |
| `chat_working` | Working | Trabajando |
| `chat_latest` | Latest | Lo último |
| `chat_latestNew` | Latest · {n} new | Lo último · {n} nuevos |
| `chat_turnFooter` | {time} · {tokens} tokens | {time} · {tokens} tokens |
| `chat_copyTurn` | Copy | Copiar |
| `chat_permTitle` | Permission · {tool} | Permiso · {tool} |
| `chat_allowOnce` | Allow once | Permitir una vez |
| `chat_allowSession` | Allow for this session | Permitir en esta sesión |
| `chat_deny` | Deny | Denegar |
| `chat_instead` | Tell it what to do instead… | Dile qué hacer en su lugar… |
| `chat_destructive` | This can delete work. Read it before allowing. | Esto puede borrar trabajo. Léelo antes de permitirlo. |
| `chat_unmatched` | {agent} is asking to use {tool}: {title}. The request itself is in the terminal. | {agent} pide usar {tool}: {title}. La petición completa está en la terminal. |
| `chat_openTerminal` | Open terminal | Abrir terminal |
| `chat_questionTitle` | Question · {header} | Pregunta · {header} |
| `chat_other` | Something else: | Otra cosa: |
| `chat_skip` | Skip | Omitir |
| `chat_next` | Next | Siguiente |
| `chat_answer` | Answer | Responder |
| `chat_asked` | Asked: {header} → {answer} | Preguntó: {header} → {answer} |
| `chat_skipped` | skipped | omitida |
| `chat_planTitle` | Plan | Plan |
| `chat_planApprove` | Approve and build | Aprobar y construir |
| `chat_planKeep` | Keep planning | Seguir planificando |
| `chat_planChange` | What should change? | ¿Qué debe cambiar? |
| `chat_planNeedText` | Say what should change first. | Indica primero qué debe cambiar. |
| `chat_planApproved` | Plan approved | Plan aprobado |
| `chat_planReturned` | Plan sent back | Plan devuelto |
| `chat_reqOf` | {i} of {n} | {i} de {n} |
| `chat_reqPrev` / `chat_reqNext` | Previous request / Next request | Petición anterior / Petición siguiente |
| `chat_alertPerm` | Permission requested: {tool}, {title} | Permiso solicitado: {tool}, {title} |
| `chat_alertQuestion` | {agent} has a question | {agent} tiene una pregunta |
| `chat_alertPlan` | {agent} has a plan to approve | {agent} tiene un plan por aprobar |
| `chat_finished` | {agent} finished: {text} | {agent} terminó: {text} |
| `chat_placeholder` | Message {agent}… | Mensaje para {agent}… |
| `chat_label` | Message to {agent} | Mensaje para {agent} |
| `chat_planPlaceholder` | Describe the change. The agent will plan it and wait for your approval. | Describe el cambio. El agente lo planificará y esperará tu aprobación. |
| `chat_send` | Send | Enviar |
| `chat_queue` | Queue | Poner en cola |
| `chat_sendNow` | Send now | Enviar ahora |
| `chat_sendNowHint` | Interrupts the current turn and delivers this message. | Interrumpe el turno actual y entrega este mensaje. |
| `chat_stop` | Stop | Detener |
| `chat_stopArmed` | Press Esc again to stop | Pulsa Esc otra vez para detener |
| `chat_planFirst` | Plan first | Planificar primero |
| `chat_answerFirst` | Answer the request above first, or queue this for later. | Responde antes a la petición de arriba, o deja esto en cola. |
| `chat_notRunning` | The agent is not running. | El agente no está en marcha. |
| `chat_restart` | Restart agent | Reiniciar agente |
| `chat_upNext` | Up next | A continuación |
| `chat_queuedWaiting` | Sent, waiting for the agent | Enviado, a la espera del agente |
| `chat_reorder` | Reorder: {text} | Reordenar: {text} |
| `chat_reorderHelp` | Alt and the arrow keys move this message. | Alt y las flechas mueven este mensaje. |
| `chat_moved` | Moved to position {i} of {n} | Movido a la posición {i} de {n} |
| `chat_usageTitle` | Usage of this session | Uso de esta sesión |
| `chat_cost` | Cost ({agent}'s estimate) | Coste (estimación de {agent}) |
| `chat_costNote` | With a subscription the cost is an estimate, not a charge. | Con una suscripción el coste es una estimación, no un cargo. |
| `chat_tokIn` / `chat_tokOut` | Input tokens / Output tokens | Tokens de entrada / Tokens de salida |
| `chat_cacheRead` / `chat_cacheWrite` | Read from cache / Written to cache | Leídos de caché / Escritos en caché |
| `chat_responses` | Model responses | Respuestas del modelo |
| `chat_context` | Context window | Ventana de contexto |
| `chat_emptyTitle` | Nothing here yet | Aún no hay nada |
| `chat_emptyText` | Ask {agent} for something below. The conversation appears as it works. | Pídele algo a {agent} abajo. La conversación aparece a medida que trabaja. |
| `chat_waitingStart` | Waiting for {agent} to start… | Esperando a que {agent} arranque… |
| `chat_noRecordTitle` | This session has no conversation record | Esta sesión no tiene registro de conversación |
| `chat_noRecordText` | ghostdev reads the record of sessions it starts itself. This one was started by hand, so only the terminal can show it. | ghostdev lee el registro de las sesiones que inicia él mismo. Esta se inició a mano, así que solo la terminal puede mostrarla. |
| `chat_goneTitle` | The conversation record is gone | El registro de la conversación ya no existe |
| `chat_goneText` | {agent} deletes old records (after 30 days by default). The terminal still works. | {agent} borra los registros antiguos (a los 30 días por defecto). La terminal sigue funcionando. |
| `chat_showTerminal` | Show terminal | Mostrar terminal |
| `chat_unsupported` | {agent} has no chat view yet. It works in the terminal. | {agent} aún no tiene vista de chat. Funciona en la terminal. |
| `chat_loadFailed` | Could not load the conversation. | No se pudo cargar la conversación. |
| `chat_loadingEarlier` | Loading earlier steps… | Cargando pasos anteriores… |
| `chat_earlierGone` | Earlier steps are no longer kept (the newest {n} are). The terminal's scrollback may still have them. | Los pasos anteriores ya no se conservan (solo los {n} más recientes). Puede que sigan en el historial de la terminal. |
| `chat_earlierInTurn` | Show {n} earlier steps of this turn | Mostrar {n} pasos anteriores de este turno |
| `chat_newConversation` | New conversation | Conversación nueva |
| `chat_unreadable` | This version of {agent} writes entries ghostdev cannot read yet. The terminal shows everything. | Esta versión de {agent} escribe entradas que ghostdev aún no sabe leer. La terminal lo muestra todo. |
| `chat_menuBeside` | Open terminal beside | Abrir terminal al lado |
| `chat_menuPlan` | Show plan | Mostrar plan |
| `chat_menuMeta` | Show context notes | Mostrar notas de contexto |
| `chat_menuExpand` / `chat_menuCollapse` | Expand all steps / Collapse all steps | Desplegar todos los pasos / Plegar todos los pasos |
| `chat_menuCopy` | Copy conversation as markdown | Copiar conversación como markdown |
| `chat_find` | Find in conversation | Buscar en la conversación |
| `chat_findCount` | {n} matches in the loaded part | {n} coincidencias en la parte cargada |
| `chat_findEarlier` | Search earlier steps | Buscar en pasos anteriores |
| `chat_setDefault` | Open sessions as chat | Abrir las sesiones como chat |
| `chat_setDefaultHint` | For agents with a chat view: {agents}. | Para agentes con vista de chat: {agents}. |
| `sc_chat` | Switch between chat and terminal | Cambiar entre chat y terminal |

## Data the design needs

What `docs/chat.md` already gives is enough for a **read-only** chat: thread, steps, details, diffs of edits, usage, pending requests. The interactive parts need the following. Until each exists, the fallback in the last column ships.

| # | Need | Why | Proposed shape | Fallback in the first release |
|---|---|---|---|---|
| 1 | **Answer a request** | "Answering is not part of this API" (`docs/chat.md`). Cards must not guess which key means what in each agent version | `POST /chat/answer { s, stepId, kind: "permission", decision: "allow" \| "allow_session" \| "deny", text? }`; for questions `{ kind: "question", answers: [{ question, answer \| answers[] }], dismiss? }`; for plans `{ kind: "plan", approve: true \| false, text? }`. 409 when the request is no longer pending | Cards send keys through `POST /sessions/send` the way Peek does: `1`, `2`, `3`, `Escape`, text + Enter. The mapping lives in one table per agent (`web/js/chat/keys.js`) with a test fixture, and every card keeps an **Open terminal** link. A card whose `stepId` is null offers only that link |
| 2 | **The options of a permission dialog** | Claude Code's dialog does not always offer the same three choices (some tools have no "for this session") | `pending[i].options: [{ id: "allow" \| "allow_session" \| "deny", label }]` | Assume the three; when the session state leaves "permission" without the step getting a result, show "Answer it in the terminal" |
| 3 | **Destructive flag** | Decision 6. The server sees the full input; the list is cut to 200 characters | `pending[i].destructive: boolean` and the matched reason | Client-side pattern match on `title` and `input.command` (list above) |
| 4 | **Queue on the server** | A queue must survive a reload and be the same on the phone | `GET /chat/queue?s=`, `POST /chat/queue { s, text }`, `/chat/queue/update { id, text?, position? }`, `/chat/queue/remove { id }`, `/chat/queue/send { id }`; event `chat` carries `queue: n` | The simple form: type straight into the agent |
| 5 | **Redirect a running turn as one action** | Interrupt then type is two requests; the second can land before the agent is ready | `POST /chat/steer { s, text }` (interrupt, wait for the prompt with the typing guard, deliver) | `keys: ["Escape"]`, wait for the session state to become "input", then send; give up after 5 s with a toast |
| 6 | **Change permission mode and enter plan mode** | "Plan first" and the mode menu | `POST /chat/mode { s, mode }` with the modes the agent supports; `plan` added to Claude Code's `permissionModes` in `server/lib/agents.js` | Plan first prefixes nothing and is hidden; the mode menu is read-only and shows `meta.permissionMode` |
| 7 | **Stop a turn** | Stop button | `POST /chat/stop { s }` | `keys: ["Escape"]` |
| 8 | **Sender of an agent message** | `kind: message` has no name | `from: { name, session }` on the step | "From another agent" |
| 9 | **Exit code of shell tools** | "exit 1" tells more than "failed" | `exitCode` on `tool` steps of shell tools | "failed" |
| 10 | **Whether the file of an edit still has changes** | Diff button label (Diff or Edit) | Already derivable from `GET /git/status`; no change | Read it from the changes store |
| 11 | **Adapter per agent in `GET /agents`** | To hide the face switch before any request | `chat: true \| false` on each agent | Try once per session and remember the 404 |
| 12 | **Per-turn totals** | Turn footer without summing in the client across pages | `turns: [{ turn, steps, files, durationMs, outputTokens }]` for the turns in the page | Sum what is loaded; show "≥" when the turn's first step is not loaded |
| 13 | **Search across the whole transcript** | Find beyond the loaded steps | `GET /chat/search?s=&q=` → `[{ seq, id, snippet }]` | Page back in the client |
| 14 | **Images** | Transcripts count images but do not serve them | Not requested for the first release | "2 images" chip only |

## Acceptance criteria

1. A session tab of a Claude Code session started by ghostdev shows a `Chat | Terminal` switch; `Alt+C` toggles it; switching to the terminal and back keeps the thread's scroll position and the composer's draft.
2. A session of an agent without an adapter shows no switch, and `Alt+C` shows the toast `chat_unsupported`.
3. With the fixture `server/test/fixtures/chat/session.jsonl`, the thread shows every step type in the order of `seq`, and the `Edit` step shows `+2 −1` and a working Diff button.
4. A `tool` step that arrives `running` and later gets a result updates in place (same DOM row, no flicker), its duration stops counting, and its mark changes.
5. A finished turn with 3 or more consecutive tool steps shows one summary row; opening it shows the steps; the choice survives new steps arriving.
6. A pending permission shows a card in the dock within 1 s of the `chat` event, with the request verbatim; pressing `1` with focus in the card allows it; the card collapses into the step row.
7. A request matching the destructive list ignores number keys, shows the warning, has Deny as the primary button, and can still be allowed with Tab + Enter.
8. A question with two questions and a free-text option can be answered with the keyboard only, and the answered card reads `chat_asked`.
9. Typing while the agent works and pressing Enter queues; `Mod+Enter` redirects; pressing Esc twice in the empty composer stops the turn; Esc never clears typed text.
10. With 5,000 steps (generate by repeating the fixture), opening the chat renders in under 500 ms on a mid-range laptop, scrolling stays above 50 frames per second, the DOM never holds more than 1,500 step rows, and loading an earlier page keeps the row under the pointer in place.
11. Each state in [States](#states) can be reached and shows the text listed, with a working primary action.
12. At 390 × 844: no horizontal scrolling of the page; every button is at least 40 px high; the dock never covers more than 45 % of the height; the composer stays visible above the on-screen keyboard (`interactive-widget=resizes-content` is already set).
13. With a screen reader: a new permission request is announced once; a finished turn is announced once; opening a step does not move focus; every icon-only button has a name.
14. All text comes from `chat_` keys in the four languages; with French selected no button text is clipped at 390 px.
15. Transcript text containing `<script>`, an `<img>` tag or a `javascript:` link is shown as text and nothing is loaded or run.
16. The usage popover shows the numbers of the `usage` object and says the cost is an estimate; with `costUsd: null` the button shows output tokens.

## Not seen working

The chat API was read as documentation and code on its branch; no request was made against a live Claude Code session, and the key mapping for answering dialogs (fallback 1) was not tried against a real permission dialog. The transcript format is internal to Claude Code and checked by the backend author against 2.1.358 only.
