# Critique of the v3 interface

A review of the interface of ghostdev 3.0.0 as it is at commit `cafc69a`: hierarchy, density, consistency, contrast and focus against WCAG 2.1 AA, and wording. It ends with the 15 changes that would help most, in order, each with the file and the exact change.

Usability defects (something a user cannot do, cannot see, or will get wrong) are kept apart from preferences (a judgement that another designer could reasonably make differently). Each finding is labelled.

## How it was reviewed

- **Seen running.** An isolated instance of this branch (its own state directory, tmux server and ports) with one project, two workspaces with a shell as agent, and three uncommitted files. Screens were captured with headless Chromium at 1440 × 900, 1100 × 800 and 390 × 844, in English, Spanish and French: home, a workspace with its terminal, the changes panel, settings, command palette, inbox (empty), new-workspace dialog, sessions sheet, node status, crews, task board, overview, automations, agent setup, windows mode, the sidebar drawer and the new-workspace dialog on a phone width.
- **Read in code.** `web/index.html`, `web/app.css`, every file in `web/css/`, and the modules of `web/js/` that build the shell, sidebar, tabs, panels, palette, toasts, menus and dialogs.
- **Measured.** Contrast ratios were computed from the colour tokens in `web/app.css` with the WCAG formula.
- **Not done.** See [What was not seen](#what-was-not-seen). In short: no real agent ran, so the amber, red and working states were read in code and not watched; no touch device; no screen reader; keyboard focus was placed by script, not walked by hand.

No user research exists for ghostdev that I could find, and none is invented here. Where a finding rests on a comparison, the source is the competitor's public page cited in `docs/research/competitive-matrix.md`.

## What works and should be kept

These are deliberate and good; changes below must not undo them.

- **A calm state language.** Idle is grey, finished is a ring, and the warm colour is reserved for "needs you" (`web/app.css:133`). This is more disciplined than either competitor's four-colour minimap.
- **One set of tokens and components.** Buttons, chips, menus, popovers, dialogs and forms are defined once in `web/app.css` and reused; area styles build on them. New surfaces can be designed without new primitives.
- **Text contrast.** Every text colour passes AA on every surface it is used on (table below). `--text-3`, the weakest, is 5.05:1 at worst.
- **A visible focus ring.** `:focus-visible` is a 2 px `--accent` outline (11.8:1 on the app background), inset so it is never clipped (`web/app.css:70`).
- **Real semantics.** A skip link, `role="tree"` with arrow keys in the sidebar, `role="tablist"` with arrow keys, `Home` and `End` on tab strips, named icon buttons, `lang` on the document and on each language option, `role="alert"` for error toasts.
- **Phones are designed, not shrunk.** Under 800 px the sidebar is a drawer, the right panel a full sheet, dialogs are full screen, targets grow to 40 px on coarse pointers, and inputs are 16 px so iOS does not zoom.
- **Translation was thought about.** Rows that need a second line in longer languages get one (`web/css/sidebar.css:67`); the Spanish new-workspace dialog at 390 px fits without clipping.
- **Reduced motion and forced colours** are handled where animation and background images exist.
- **Failures say what to do.** The changes panel turns each git failure into a sentence and the next actions (`web/js/diff/failures.js`). This is the standard the rest of the app should meet.

## Findings by theme

### Hierarchy

1. **The top bar gives its best space to the least actionable information.** At 1440 px, `cpu mem disk │ Host cpu mem disk` takes about 435 px; what needs the user is a 14 px badge on one of six identical 28 px icon buttons at the far right. *Usability defect:* the product's main question, "does an agent need me", has the weakest signal in the bar.
2. **Nothing in the sidebar ranks by urgency.** Workspaces are grouped by project and each carries an 8 px dot. With a dozen workspaces the user scans dots. Both competitors lead with a "needs you" grouping (Deska's inbox bands; Orca's feed). *Usability defect at scale; a preference with three workspaces.*
3. **Three stacked tab bars look alike.** The center tab strip, the right panel's tabs (Changes, Files, Details, Ports, Messages) and the changes panel's own views (Uncommitted, Since main, History) are all 12 px text with an underline or border for the active one, within 100 px of height. The inner two are indistinguishable in kind. *Usability defect:* seen in the 1100 px capture, where "History" (a view of Changes) reads as a sibling of "Files".
4. **Selection is the faintest thing on screen.** The selected sidebar row, the active tab, the pressed segment and the highlighted palette row differ from their neighbours by a fill of 1.04:1 to 1.23:1. *Usability defect* (also an accessibility finding, below).
5. **The home screen has no primary path once a project exists.** With projects added and nothing open, the center is a grey terminal area and the sidebar a list. The empty state exists (`web/js/workbench/states.js`) but only when no tab is open; a default "main" session opens a tab, so a new user lands in a shell prompt. *Preference:* a first-use home that offers "New workspace" in the center would explain the product.

### Density

6. **Information is dense in the right places and too small in a few.** 13 px body text and 28 px rows suit a tool used all day. But 135 declarations set text at 10 to 11.5 px, and some of it is information: branch names (11 px), diff stats (11 px), meters (11 px), counts in badges (10 and 10.5 px). *Preference, bordering on defect for older eyes;* it passes WCAG because text can be zoomed.
7. **Some targets are under 24 px with a mouse.** Tab close buttons are 20 × 20, copy buttons in the details panel 22 × 22, the mini buttons of the changes panel 22 × 22. *Not a WCAG 2.1 failure* (target size is AAA there); it fails WCAG 2.2's 2.5.8 (AA, 24 px), which is the standard new work should meet.
8. **On coarse pointers targets are 40 px and on-screen keys 36 px.** Platform guidance is 44 to 48 px. *Preference.*
9. **Settings is one long popover.** About twenty controls in a 340 px column with no groups: language, font, layout, a background picker with two sliders, five checkboxes, "Manage agents", then two disclosures. "Show hidden files" (a files panel option) sits between the key bar and Ctrl+K. *Usability defect:* things are hard to find, the popover covers the panel being configured, and the desktop app will add shell, start-up, notification and update settings to it.
10. **The overview table is cut by the right panel.** At 1440 px with the panel open, the columns end at "Idle after finish" mid-word. Whether it scrolls sideways could not be judged (scrollbars were hidden in the captures). *To verify.*

### Consistency

11. **Two buttons open the same panel.** The folder icon and the panel icon in the top bar both toggle the right panel (one selects "Files"). *Preference:* one of them is enough; `Alt+E` already goes to files.
12. **One dialog has a different backdrop from all the others.** New workspace and Add project replace the dimmed app with the background picture at about half brightness (`web/css/background.css:55`); every other dialog dims the app (`web/app.css:223`). *Preference:* the picture competes with the form and hides where the workspace will appear.
13. **Navigation lives in three places with no rule.** Top bar (inbox, panels, settings), the bottom of the sidebar (Crews, Tasks, Overview, Automations, Agent setup) and the right panel's tabs (Changes, Files, Details, Ports, Messages). The rule that seems intended is: sidebar tools are about the project, panel tabs about the workspace. It is not stated anywhere a user can see. *Preference:* a small heading over each group ("Project", "Workspace") would state it.
14. **Names differ between places.** See [Wording](#wording).
15. **Five states share one glyph.** At 8 px, a shell (1.5 px ring), idle (1.5 px ring, darker), archived (same), unknown (dotted ring) and finished (2 px accent ring) are all "a small circle". In every capture, every row shows the same hollow dot. *Usability defect:* the legend exists, but in a disclosure at the bottom of Settings.
16. **Working and idle differ only by motion.** Busy is a `--text-2` dot that pulses; idle is a `--text-3` dot that does not. With reduced motion on, the pulse is removed (`web/app.css:144`) and the two are two shades of grey 1.6:1 apart. *Usability defect for users who turn motion off.*

### Contrast and focus (WCAG 2.1 AA)

Text, measured:

| Pair | Ratio | Needed | Result |
|---|---|---|---|
| `--text` on `--bg` | 15.3:1 | 4.5:1 | pass |
| `--text-2` on `--chrome` / `--surface-2` | 9.7:1 / 7.9:1 | 4.5:1 | pass |
| `--text-3` on `--chrome` / `--bg` / `--surface` / `--surface-2` | 6.2 / 6.0 / 5.6 / 5.1:1 | 4.5:1 | pass |
| `--accent-ink` on `--accent` (primary button) | 11.4:1 | 4.5:1 | pass |
| `--warn` on `--surface` | 9.8:1 | 4.5:1 | pass |
| `--danger` on `--surface` / `--surface-2` | 7.1 / 6.4:1 | 4.5:1 | pass |
| Syntax comment on added-line background | 5.3:1 | 4.5:1 | pass |
| Disabled controls (`opacity: .45`) | about 3.8:1 | exempt | n/a |

Not text (1.4.11 needs 3:1 for the boundary of a control and for a state indicator):

| Pair | Where | Ratio | Result |
|---|---|---|---|
| `--line-strong` on `--bg` | Borders of inputs, selects, textareas (`web/app.css:74`) | 1.96:1 | **fail** |
| `--line-strong` on `--chrome` / `--surface` | Borders of `.btn`, segmented controls, chips | 2.04 / 1.85:1 | **fail** for the controls |
| `--line` on `--bg` | Border of the search button, dividers | 1.37:1 | fail for the search button; fine for dividers |
| `--surface-2` on `--chrome` | Selected sidebar row | 1.23:1 | **fail** as the only sign of selection |
| `--bg` on `--chrome` | Active tab fill (plus a `--line` border) | 1.04:1 | **fail** |
| `--surface-2` on `--surface` | Pressed segment, focused menu item, highlighted palette row | 1.11:1 | **fail** |
| `--accent` on `--bg` | Focus ring, checked controls | 11.8:1 | pass |

Other accessibility findings:

| # | Finding | Criterion | Kind | Where |
|---|---|---|---|---|
| A1 | Form control borders are 1.96:1 | 1.4.11 Non-text Contrast | defect | `web/app.css:9`, `:74`, `:103`, `:172`, `:276` |
| A2 | Selected and active states are shown by a 1.04–1.23:1 fill alone | 1.4.11 | defect | `web/css/sidebar.css:50`, `web/css/workbench.css:71`, `web/app.css:176`, `web/css/palette.css:8` |
| A3 | A focused menu item removes the outline and shows a 1.11:1 fill | 2.4.7 Focus Visible | defect | `web/app.css:188` |
| A4 | The search button's accessible name is "Command palette"; its visible text is "Search or jump to…". Speech-input users who say what they see will not activate it | 2.5.3 Label in Name | defect | `web/index.html:93` |
| A5 | Toasts dismiss themselves after 3.2 s (7 s for errors, 8 s with an action) and pause only under a pointer. A keyboard or screen-reader user cannot reach "Undo" in time | 2.2.1 Timing Adjustable | defect | `web/js/ui/toast.js:22` |
| A6 | Working and idle differ only by animation, which reduced-motion removes | 1.4.1 Use of Color (in spirit: one visual channel) | defect | `web/app.css:132`, `:144` |
| A7 | Icon buttons show their name only through `title` (241 uses), which does not appear on keyboard focus or on touch | 3.3.2 / 1.3.1 are met through `aria-label`; this is a usability defect for sighted keyboard users | defect | `web/js/core/dom.js` (`iconButton`), `web/js/i18n/index.js:53` |
| A8 | The page has no `h1`; landmarks are `header`, `nav`, `main`, `aside`, which is good, but headings start at `h2` | 1.3.1 Info and Relationships (advisory) | minor | `web/index.html` |
| A9 | Single-character shortcuts do not exist today (all use Alt or Ctrl), so 2.1.4 is met. Keep it that way when adding list keys: see chat-view.md | 2.1.4 | note | |
| A10 | `Alt+B` (sidebar) is also "back one word" in bash and PowerShell line editing, `Alt+N` and `Alt+W` exist in some shells too. Only Ctrl+K has a setting to give the key back to the terminal | 2.1.1 is met; usability defect for terminal users | defect | `web/js/app/keys.js`, `web/js/app/commands.js` |
| A11 | With a background picture and translucency above 15 %, terminal text sits on the picture. Its contrast was not measured and depends on the picture | 1.4.3 | to verify | `web/css/background.css` |
| A12 | Fixed-height single-line buttons (`height: var(--hit); white-space: nowrap`) cannot grow when a user raises text spacing | 1.4.12 Text Spacing | to verify | `web/app.css:96` |
| A13 | There is only a dark theme (`color-scheme: dark`) | none (not required) | preference | `web/index.html:6` |

### Wording

The interface text is plain and mostly consistent. The exceptions:

| Where | Now | Problem | Proposed |
|---|---|---|---|
| Page title (`web/index.html:9`), manifest, boot error | "GHOST.dev — terminal", "ghostdev", "ghostdev" | Three spellings of the product (a fourth, "Ghost Dev", in conversation) | "ghostdev" everywhere in running text; the wordmark may stay stylised in the logo only. Title: "ghostdev" |
| Sidebar section, palette group, sheet | "Sessions" | The same things are "terminals" inside a workspace ("New terminal", "No terminals open") and "tabs" when none is open ("No open tabs") | "Terminals" for what the user opens; keep "session" only where the tmux name is shown. "No open tabs" → "No terminals open" |
| Right panel tab / palette command | "Details" / "Show workspace details" / module name `info` | Fine for users; the tab could say what it is about | Keep "Details" |
| Sidebar tool | "Overview" | An overview of what? It is activity and cost per workspace | "Activity" (the workspace view is already "Activity"; this is the same data across workspaces) |
| Sidebar tool / view | "Tasks" / "Task board" | Two names | "Tasks" in both |
| Sidebar tool | "Agent setup" | Good. The code calls it "harness"; never show that word | Keep |
| Status legend | "Idle" for the state that means "waiting for your message" | "Idle" reads as "nothing to do"; an agent at its prompt is waiting for input | "Waiting for your message" (legend), "waiting" (short) |
| Changes panel chip | "Not published" | Git users know "no upstream" or "not pushed" | "Not pushed yet" |
| Settings | "Browser notifications" | Wrong in the desktop app | "Notifications" (see desktop-surfaces.md) |
| Settings | "Send Ctrl+K to the terminal" with the hint "Alt+K still opens the command palette." | Good pattern; it is the only key with it | Generalise (item 14 below) |
| Inbox, empty | "Nothing yet. You hear here when an agent finishes, stops or needs you." | "You hear here" is not idiomatic | "Nothing yet. Agents that finish, stop or need you appear here." |
| Top bar | "Node status", "This node", "Host" | Server words. Right for a self-hosted server, wrong on a PC | Keep in the browser; "This PC" in the desktop app |
| Offline chip | "Backend unreachable" | "Backend" is a developer's word for the user's own server | "Cannot reach the server" (the string `networkError` already says it this way) |
| New workspace | "First prompt" with the placeholder "What should Claude Code do? Leave empty to start without a prompt." | Good |  Keep |
| Buttons with an ellipsis | "Run with several agents…" | Correct use: it opens a dialog. Check that every button that opens a dialog has it and none that acts at once does | Audit `web/js/i18n/` once |

## The 15 changes with most impact

Ordered by how much they help the most people for the least risk. "Defect" and "Preference" as defined at the top.

### 1. Give form controls a border that can be seen

- **Kind:** defect (WCAG 1.4.11, A1).
- **Evidence:** `--line-strong` (#41454e) is 1.96:1 on `--bg`. In the new-workspace capture the fields are visible mainly because their fill differs from the dialog's.
- **File:** `web/app.css`.
- **Change:** add a token and use it for the boundary of anything the user can type in or press; leave `--line-strong` for decoration.
  - `:root { --control: #6a6f7b; }` (3.75:1 on `--bg`, 3.89:1 on `--chrome`, 3.53:1 on `--surface`, 3.17:1 on `--surface-2`).
  - Line 74: `border: 1px solid var(--control);` for `input, select, textarea`.
  - Line 103 (`.btn`), line 172 (`.segmented-buttons`), line 174 (`.seg + .seg`), line 258 (`.key`), line 276 (`fieldset.segmented label`): `var(--line-strong)` → `var(--control)`.
  - `web/css/topbar.css:30` (`.search`): `border: 1px solid var(--control)`.
  - `.chip` (line 119) stays: it is not a control.
  - `web/css/changes.css` `.ch-seg` and `.ch-seg-btn + .ch-seg-btn`: same replacement.

### 2. Make "selected", "active" and "focused in a menu" visible

- **Kind:** defect (WCAG 1.4.11 and 2.4.7; A2, A3).
- **Evidence:** ratios in the table above; in the 1440 px capture the selected workspace is told apart only by a slightly lighter slab.
- **Files and changes:**
  - `web/css/sidebar.css:50`: `.item.selected { background: var(--surface-2); box-shadow: inset 2px 0 0 var(--accent); }`
  - `web/css/workbench.css:71`: `.tab.active { … box-shadow: inset 0 2px 0 var(--text-3); }` and line 72: `.group.focused .tab.active { color: var(--text); box-shadow: inset 0 2px 0 var(--accent); }`
  - `web/app.css:176`: `.seg[aria-pressed="true"] { background: var(--surface-2); color: var(--text); font-weight: 600; box-shadow: inset 0 -2px 0 var(--accent); }`
  - `web/app.css:188`: `.menu button:focus-visible { background: var(--surface-2); outline: 2px solid var(--accent); outline-offset: -2px; }` (remove `outline: none`).
  - `web/css/palette.css:8`: `.palette-item[aria-selected="true"] { background: var(--surface-2); box-shadow: inset 2px 0 0 var(--accent); }`
  - `web/app.css:284` (`.combo-item.active`) and `web/css/sessions.css:6` (`.sheet-row.cursor`): the same inset bar.
  - `web/css/right.css:20`: `.panel-tab-button.active { border-bottom-color: var(--accent); }` (now `--text-2`).

### 3. Put "needs you" first, in the bar and in the sidebar

- **Kind:** defect (hierarchy 1 and 2).
- **Files:** `web/index.html:105`, `web/js/topbar/inbox.js`, `web/css/topbar.css`, `web/js/sidebar/model.js`, `web/js/sidebar/rows.js`, `web/css/sidebar.css`.
- **Change, bar:** when one or more sessions need the user, the inbox button becomes a labelled chip: icon + "2 need you", `height: 24px; padding: 0 8px; border: 1px solid var(--warn); border-radius: var(--radius); color: var(--warn); font-size: 12px` (the existing `.offline` look). With none waiting it is the icon button it is today. Under 800 px it stays an icon with the count badge. Strings: `needYou1` "1 needs you" / "1 te necesita", `needYou` "{n} need you" / "{n} te necesitan".
- **Change, sidebar:** a section above "Workspaces", rendered only when it has rows: heading "Needs you" with the count, then one row per waiting session: state dot, workspace name, and the reason on the second line ("Permission: Bash, Push" / "Question" / "Stopped with an error"), with **Peek** as its inline action. Rows are the existing `.item` at level 1. The workspace keeps its own row below; nothing is reordered under the pointer.
- **Acceptance:** with two sessions waiting, both are reachable in one click from any screen and the count is readable without hovering.

### 4. Turn Settings into a dialog with sections

- **Kind:** defect (density 9).
- **Files:** `web/index.html:187-230`, `web/js/settings/popover.js`, `web/js/settings/agents.js`, `web/css/dialogs.css`, `web/js/app/commands.js`.
- **Change:** a `.modal.form-dialog` 720 px wide (full screen under 800 px) with a 180 px section list at the left (`role="tablist"`, vertical; a `select` on phones) and the section's fields at the right:
  - **General:** language, default layout.
  - **Appearance:** terminal font size, background, translucency, dim.
  - **Notifications:** notifications, sound, also when an agent finishes.
  - **Terminal:** on-screen key bar, keys the terminal keeps (item 14).
  - **Agents:** the content of today's "Manage agents" dialog, inline.
  - **Shortcuts:** the list, always open.
  - **Desktop** (app only): shell, start-up, close behaviour, updates.
  - **About:** version, status legend, links to documentation.
  - "Show hidden files" moves to the files panel's own toolbar.
  - `Mod+,` opens it; the palette command "Open settings" stays. The last section is remembered.

### 5. Tell the two levels of tabs in the right panel apart

- **Kind:** defect (hierarchy 3).
- **Files:** `web/css/changes.css:141-158`, `web/js/panels/changes.js:87`.
- **Change:** the changes panel's views become a segmented control in the row of the file filter, instead of a second underlined tab row: `.ch-tabs` uses the `.segmented-buttons` look (`border: 1px solid var(--control); border-radius: var(--radius)`, pressed fill `--surface-2` with the accent underline of item 2), height 24 px, placed at the left of `.ch-toolbar`, the filter taking the rest. Roles stay `tablist` / `tab`. This also returns 30 px of height to the file list. The same rule applies to any future panel with inner views (the pull request view adds a fourth).

### 6. Make working, idle and finished different shapes

- **Kind:** defect (consistency 15 and 16; A6).
- **File:** `web/app.css:131-147`.
- **Change:**
  - Size 8 → 9 px (`.dot { width: 9px; height: 9px; }`).
  - Working: a ring with a gap that turns, not a pulsing fill: `.dot.st-busy { background: transparent; border: 2px solid var(--text-2); border-right-color: transparent; animation: turn 1s linear infinite; }`. Under reduced motion: `animation: none; border-right-color: transparent;` (a static three-quarter ring, still unlike every other state).
  - Waiting for a message (`st-input`): stays a filled `--text-3` dot.
  - Finished (`st-done`): `border: 2px solid var(--accent)` stays, and gains a 3 px accent centre: `background: radial-gradient(circle, var(--accent) 0 1.5px, transparent 2px)`.
  - Shell: `border-radius: 2px` (a small square ring), so a plain terminal is never mistaken for an agent.
  - Creating keeps the thin turning ring (1.5 px), told from working by weight.
  - The workspace row's second line always carries the state word for agents ("working", "waiting", "finished"), not only for permission and error (`web/js/sidebar/rows.js`).

### 7. Raise the smallest text

- **Kind:** preference (density 6).
- **Files and changes:** a floor of 11.5 px for anything that carries information, 12 px for monospace.
  - `web/app.css`: add `--fs-meta: 11.5px; --fs-code-small: 12px;`. `.chip` 11 → `var(--fs-meta)`; `.badge` font 10 → 11 px with `min-width: 16px; height: 16px; line-height: 16px; border-radius: 8px`; `kbd` 11 → 11.5 px.
  - `web/css/sidebar.css:62-63`: `.item-stats`, `.item-sub` 11 px → `var(--fs-meta)`; `.item.is-session .item-name` stays 12 px.
  - `web/css/topbar.css:53-54`: `.meter-group`, `.meter` 11 → 11.5 px.
  - `web/css/right.css:21`: `.tab-badge` 10.5 → 11 px.
  - `web/css/changes.css`: `.ch-kind` 10.5 → 11 px.
  - Sweep the remaining 10–11 px declarations (135 in all) and keep any exception only for decoration.

### 8. Bring every target to 24 px with a mouse and 44 px with a finger

- **Kind:** preference under WCAG 2.1; defect under WCAG 2.2 (2.5.8).
- **Files and changes:**
  - `web/css/workbench.css:81`: `.tab-btn { width: 24px; height: 24px; }` (20 now); tabs keep their height.
  - `web/css/info.css:17`: `.fact-copy { width: 24px; height: 24px; }` (22 now).
  - `web/css/changes.css`: `.ch .ch-mini, .rv-mini { width: 24px; height: 24px; }` (22 now).
  - `web/app.css:37`: coarse pointers `--bar: 48px; --tabs: 44px; --row: 44px; --hit: 44px;` (46, 40, 40, 40 now); line 258 `.key { height: 40px; }` (36 now).
  - `web/css/sidebar.css:109`: `.item-actions .iconbtn { width: 44px; height: 44px; }` on coarse pointers.

### 9. Let toasts be read and their action reached

- **Kind:** defect (A5).
- **Files:** `web/js/ui/toast.js:22-23`, `web/index.html:232`.
- **Change:** pause the timer on `focusin` as well as `pointerenter`, and resume on `focusout` / `pointerleave`; do not start it while `document.hidden`; a toast with an action stays 20 s; an error toast stays until dismissed. The container becomes `role="region"` with `aria-label` "Notifications" (`toastsLabel`: "Notifications" / "Notificaciones") and `F6` moves focus to the newest toast's action or close button.

### 10. Show the names of icon buttons on focus, with their shortcut

- **Kind:** defect (A7, and the discoverability half of A10).
- **Files:** `web/js/core/dom.js` (`iconButton`), `web/js/i18n/index.js:51-55` (`data-i18n-label`), new `web/js/ui/tooltip.js`, `web/app.css`.
- **Change:** one tooltip element (`.tip`: `position: fixed; background: var(--surface-2); border: 1px solid var(--line-strong); border-radius: 4px; padding: 3px 7px; font-size: 12px; box-shadow: var(--shadow); pointer-events: none; z-index: 60`), shown 500 ms after hover and at once on `:focus-visible`, hidden on `Esc`, blur and pointer leave, placed below the element (above when there is no room). Text: the element's `aria-label`, plus the command's `hint` in a `kbd` when the button runs a command ("Toggle sidebar  Alt B"). The `title` attribute is no longer set where the tooltip is. The tooltip is `aria-hidden`: the name is already in `aria-label`. Add a shortcuts sheet on `Mod+/` listing `shortcutList()`.

### 11. Fix the name of the search button

- **Kind:** defect (A4, WCAG 2.5.3, level A).
- **File:** `web/index.html:93`.
- **Change:** remove `data-i18n-label="commandPalette"` so the accessible name is the visible text "Search or jump to…", and add `aria-keyshortcuts="Control+K"` (set per platform in `web/js/topbar/index.js`). The same check applies to `#offline` (visible "Backend unreachable", label from `offlineHint`): move the hint to `aria-describedby`.

### 12. Move the machine meters out of the bar's prime space

- **Kind:** defect (hierarchy 1); the exact form is a preference.
- **Files:** `web/css/topbar.css:50-62`, `:85-87`, `web/js/topbar/status.js`, `web/index.html:97-100`.
- **Change:** `#stats` shows one meter: the worst of cpu, memory and disk across node and host, as `mem 68%` with its bar (about 70 px instead of about 435 px). All six stay in the status popover it already opens. The breakpoint that hides it drops from 1100 to 900 px. The freed width goes to the search field (`flex: 0 1 480px`) and to the labelled inbox chip of item 3. In the desktop app the meter shows only when `high` (desktop-surfaces.md).
- Remove `#files-toggle` (`web/index.html:106`): the right panel's "Files" tab and `Alt+E` cover it (consistency 11).

### 13. On phones, keep review one tap away

- **Kind:** defect on phones.
- **Evidence:** at 390 px the bar shows menu, title, inbox and "more"; the right panel (changes, files, details) is inside "more". Reviewing and committing an agent's work is the main thing a person does from a phone.
- **Files:** `web/css/topbar.css:92` and `:108-109`, `web/js/topbar/index.js`.
- **Change:** under 800 px, when a workspace is selected, show `#right-toggle` between the inbox and "more" (`order: 5`), 46 px wide, with the changes count as its `.badge` (the count the Changes tab already has). Remove it from the `display: none` list on line 92 and from the "more" menu. Loose sessions (no workspace) keep today's bar.

### 14. Let the terminal keep its keys

- **Kind:** defect for people who live in the shell (A10).
- **Files:** `web/js/app/keys.js`, `web/js/app/commands.js`, `web/js/core/settings.js`, settings UI.
- **Change:** replace the single "Send Ctrl+K to the terminal" setting with a list "Keys the terminal keeps" (`terminalKeys`, an array of command ids): each `Alt` shortcut of `COMMANDS` gets a checkbox; a ticked one is not intercepted while focus is in a terminal and still works elsewhere and from the palette. Default ticked: none (today's behaviour), except Ctrl+K as now. The hint under the list: "Ticked shortcuts go to the shell while you type in a terminal. The command palette still runs them." Show the conflict where it is known: `Alt+B` "also: back one word in bash and PowerShell".

### 15. One name for each thing, and one backdrop for every dialog

- **Kind:** preference (consistency 12 and 14, wording).
- **Files:** `web/js/i18n/shell.js`, `web/js/i18n/workspaces.js`, `web/js/i18n/insight.js`, `web/index.html:9`, `web/css/background.css:55-62`.
- **Change:** apply the "Proposed" column of the [Wording](#wording) table in the four languages; set `<title>` and `BASE_TITLE` (`web/js/app/attention.js:14`) to "ghostdev"; delete the eight `#new-workspace::backdrop` / `#add-project::backdrop` rules so both dialogs use `dialog::backdrop { background: rgba(4, 5, 7, .65) }` like the rest.

### Order and effort

| # | Change | Kind | Effort | Risk |
|---|---|---|---|---|
| 1 | Control borders | defect | small (one token, about ten rules) | low |
| 2 | Selected, active, focused | defect | small | low |
| 3 | "Needs you" first | defect | medium | medium (sidebar model) |
| 4 | Settings dialog | defect | medium | low |
| 5 | Two tab levels | defect | small | low |
| 6 | State shapes | defect | small | low; touches a recognised visual |
| 7 | Smallest text | preference | small, wide | low; check truncation in French |
| 8 | Target sizes | 2.2 defect | small | low; check tab strip height on phones |
| 9 | Toasts | defect | small | low |
| 10 | Tooltips and shortcut sheet | defect | medium | low |
| 11 | Search button name | defect | trivial | none |
| 12 | Meters | defect | small | low |
| 13 | Review on phones | defect | small | low |
| 14 | Terminal keys | defect | medium | medium (key handling) |
| 15 | Names and backdrop | preference | small, four languages | low |

Items 1, 2, 5, 9, 11 are a day's work together and remove every WCAG failure found.

## Other observations, not in the 15

- **No home for a new user** (hierarchy 5). Worth doing with the desktop first run, which leads into it.
- **Navigation groups are unlabelled** (consistency 13). A 10.5 px uppercase heading would break the type floor of item 7; use the sidebar's existing `h2` style ("Project tools").
- **The overview table** (density 10): give the first column `position: sticky; left: 0` and let the table scroll inside `.in-view` with a visible edge shadow; under 720 px of container width show one card per workspace (the view already declares a container).
- **Heading structure** (A8): add a visually hidden `h1` with the product name in `header.bar`.
- **A light theme** (A13): the tokens make it feasible; it needs the diff and syntax palettes redone. Not urgent for a terminal product.
- **The "more" menu on phones** holds settings, panels and layout together; once item 13 takes the panel out, group the rest under two labels.
- **Model field in the new-workspace dialog** is free text with the placeholder "Default". A combobox of the agent's known models (the component exists, `web/js/ui/combobox.js`) would prevent typos.

## What was not seen

- **Agent states.** No Claude Code, Codex, Gemini or opencode session ran in the test instance, so permission, question, working, finished and error states, the peek dialog with a live agent, inbox notices, unread markers and the usage meter were reviewed in code only.
- **Touch.** The 390 px captures were taken with a fine pointer, so they show 28 px rows; the 40 px coarse-pointer sizes were read in CSS.
- **Keyboard walk-through.** Focus was placed by script on chosen elements to see the ring. Tab order, focus return after dialogs, and focus trapping in popovers were not walked by hand.
- **Screen readers.** None was used. Roles and names were read in code.
- **Scrolling.** Captures hid scrollbars, so "this is cut off" findings (the overview table) need a look in a real browser.
- **Terminal sizing.** In some captures the terminal did not fill its pane; this looks like a headless artefact (the frame was measured before layout settled) and is not reported as a finding.
- **Background translucency.** Captures used the default (15 %); contrast of terminal text over a picture at higher values was not measured.
- **Safari and Firefox.** Only Chromium.
- **Windows mode, crews office, fan-out compare, checkpoints, harness editors.** Opened or captured once at most; not reviewed in depth.
- **Portuguese.** Not captured. French and Spanish were, on three screens.
