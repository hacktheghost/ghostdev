# Visual review: butter accent, usage meters, Antigravity version, icons

Done on 2026-12-29 with `scripts/ui-stack.sh` and `scripts/ui-shot.mjs` ([how](README.md)): a throwaway ghostdev (`--fake-usage --fake-agent --demo --open`), headless Chromium at 1440×900 and at 390×844 (touch). Every pass recorded console errors, failed requests and uncaught exceptions; apart from the two noted below (the terminal ticket, expected in that stack, and the chat request of finding 5) there were none.

What was looked at in the browser: top bar, sidebar, tabs, changes panel (1440), add-project and new-workspace dialogs (1440), command palette (1440), settings (1440 and 390), crews list and templates, usage popovers, node status, the overflow menu at 390. What was only read in the CSS: the mission view of a crew, the task board, checks, the chat view with a conversation. Their status colours were rendered with the app's own classes in a specimen ([before](img/review-states-before-1440.png), [after](img/review-states-after-1440.png)), not on the real screens.

## (a) The butter accent

Numbers first (WCAG contrast, CIE76 distance; `--bg` `#0f1117`):

| Pair | Butter `#fcedb1` | Mint `#3de3a0` (before) |
|---|---|---|
| Ink `--accent-ink` on the accent | 14.7:1 | |
| Accent on `--bg` | 16.1:1 | |
| Distance to `--warn` `#f5b544` | 40 | 82 |
| Distance to `--text` `#e6e7ea` | 33 | 63 |

Text on the accent is fine everywhere it is used (primary buttons, badges, pressed keys, the skip link: all use `--accent-ink`). What butter lost is distance: it is half as far from the amber of `--warn` as mint was, and half as far from plain text. So it works as a fill and as a focus ring, and fails where a small mark or a coloured word has to mean something on its own.

![The status marks before](img/review-states-before-1440.png)

### Fixed

| # | What | Commit |
|---|---|---|
| 1 | The ring of a finished turn (sidebar, tabs, crew cards) was butter next to the amber dot of "needs permission". `web/app.css` even says "the warm colour is only for needs you". It is green again: a new token `--ok` (`#6fd79d`, the green the tab icon already uses for "done", see `docs/design/brand.md`) | "Finished is a green ring again, not a butter one" |
| 2 | "Passed" on a check could not be told from the white "Running" next to it; the check mark of a finished start-up step looked like text; the border of an uploaded paste. All `--ok` now | "Passed checks, finished steps and uploaded pastes are green" |

![The status marks after](img/review-states-after-1440.png)

### Open, with a proposal

| # | Where | What is wrong | Proposal |
|---|---|---|---|
| 3 | Crew mission view: the dot and the ring on the portrait of a working agent (`.cr-state.is-work`, `.cr-card.tone-work`, `.cr-state.is-background` in `web/css/crews.css`) | Butter ring next to the amber ring of "needs you": on a board of six portraits the one that needs the user does not stand out (third row of the specimen). With mint it did | Working is not a call for attention: make it calm, as the sidebar does (`--text-2`, with the pulse), and leave amber alone on the board. Not done because it changes the look of the board, which is the designer's |
| 4 | Mission status chips `Running`, `Planning` against `In review` (`.cr-status`) | Same pair: butter text and border against amber text and border | Plain text colour for running and planning, amber only for review |
| 5 | Chat view on a plain session (not a workspace's): [screenshot](img/review-chat-1440.png) | The **Chat** switch is offered, the request `GET /api/chat/steps?s=g-main` is answered 400 "invalid session name" (`server/modules/chat.js` only takes workspace sessions) and the view shows that English server text as an error with a retry button. A contract mismatch, not a colour problem; found on the way. `web/js/chat/` is outside this task | Do not offer the switch for a session that is not a workspace's, or show the existing "agent without a chat" state |
| 6 | Unread badge (butter, `.badge`) against the permission badge (amber, `.badge.perms`) on the inbox button | Two warm 14 px discs; the number is the only difference | Keep butter for unread, give the permission badge a shape of its own (a ring or `!`), or make unread neutral (`--text-2` on `--surface-2`) |
| 7 | Accent as a text colour: matches in the palette, links in the chat, `.cr-status`, the "winner" of a comparison (`.or-winner`) | Butter is 33 away from plain text (mint was 63): a butter word in a white sentence is hardly marked. Links survive because they are underlined; palette matches because they are bold | Never rely on the accent colour alone for text: keep underline or weight wherever it is used, and review `.or-winner` |
| 8 | Pressed key of the on-screen key bar (`.key[aria-pressed="true"]`) | Filled with the accent, and the focus ring is the accent drawn inside the element (`outline-offset: -2px`): no visible focus on it. Not new with butter | `outline-offset: 2px` for filled elements, as `.btn` has |
| 9 | Crew template portraits | The helmets still have a mint visor ([crews](img/review-crews-1440.png)); they are pictures, not CSS | Redraw with the brand, or leave: they are characters, not chrome |

Seen and fine: primary buttons, the focus ring on inputs and buttons, the selected background in settings, sliders, the selected tab, the drop markers, the unread dot, palette selection ([palette](img/review-palette-1440.png), [settings](img/review-settings-1440.png), [home](img/review-home-1440.png), [sidebar at 390](img/review-sidebar-390.png)).

## (b) Usage meters

![Top bar and Antigravity popover](img/review-usage-antigravity-1440.png)

- Both marks are there at 14 px and readable; the bar shows the five-hour value alone ("5h 88%", "5h 72%"), red from 85% and amber from 65%.
- The weekly value is in the popover and in the tooltip, with the reset times ([Claude](img/review-usage-claude-1440.png)). The accessible name says both: "Antigravity usage limits: 5-hour limit 72%, Weekly limit 9%".
- The Antigravity meter comes a moment after the page (the first `agy usage` runs when a browser connects); the Claude one is there at once.
- At 390 px the meters are not in the bar (below 800 px there is no room), which is as designed: they are in the overflow menu, and the popover fits the screen ([popover at 390](img/review-usage-antigravity-390.png)).

Fixed: the two menu entries had the same gauge icon and no number, so on a phone the value took two taps. They now carry the five-hour value ("5h 88%") as the hint of the entry ([menu at 390](img/review-more-390.png)). Commit "Narrow screens: the usage entries of the menu say the five-hour value".

Open: in the menu the two entries still share one icon; the menu takes icon names of the sprite, not images, so the service marks would need `web/js/ui/menu.js` to accept one.

## (c) Antigravity CLI version

Node status shows "Antigravity CLI 1.4.2" below "Claude Code" with the stand-in `agy` ([screenshot](img/review-status-1440.png)); `/api/stats` carries it as `antigravityVersion`. Without `agy` on `PATH` the row was not looked at.

## (d) Favicon and icons

![Icons at their sizes](img/review-icons-1440.png)

- `ghost-mark.png` (the favicon link, the brand in the top bar, notifications) reads at 16 px on dark and on light.
- `icons/icon-192.png`, `apple-touch-icon.png` and the maskable icon under a circle and a squircle: the ghost stays inside the safe zone.
- The manifest lists the four icons; all files load (no broken image, no 404).
- Open, small: `web/brand/favicon.svg` is sharper at 16 px than the 250 px PNG scaled down, but the page cannot simply link it: `web/js/app/attention.js` redraws the favicon from `ghost-mark.png` to add the state dot. Leave as is.

## Not verified

- The mission view, the task board, checks and the chat view with a real conversation, in the browser (no mission or hook-reporting agent was started): their colours were judged from the CSS and the specimen.
- The changes panel with content at 390 px, and the dialogs at 390 px.
- A real `agy`: the meter was fed by the stand-in of `ui-stack.sh --fake-usage`.
- Light theme: there is none.
