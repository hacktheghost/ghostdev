# Where things are: audit of the crowded places

Each feature of the last weeks added its own entry to the same few places. This is what those places held, what is wrong with them, and the structure that replaces it. Measured in a demo stack (one workspace, four services with limits, a hot host) with `scripts/ui-stack.sh --demo --open --fake-clis --fake-usage --fake-host --preview`.

| | 1440×900 | 1280×800 | 1100×700 | 820×1180 touch | 390×844 touch |
|---|---|---|---|---|---|
| Settings: shown / whole height | 846 / 1706 px | 746 / 1706 | 646 / 1706 | 1114 / 2242 | 778 / 2242 |
| Panel tabs: room / needed | 339 / 465 px | 339 / 465 | 339 / 465 | 766 / 766 | 336 / 536 |
| Panel tabs cut off | Ports, Messages | Ports, Messages | Ports, Messages | none | Browser, Ports, Messages |
| Search field | 284 px | 371 px | 191 px | in the menu | in the menu |

## Settings

**There:** one popover, 36 controls (38 on touch) in the order they were written: language, font, layout, effects, five backgrounds, two sliders, five kinds of notification, key bar, hidden files, Ctrl+K, accounts, Ghost (6), agent browser (5), agents, machines, relay, sign out, status dots, shortcuts.

**Needed.** First visit: language, sign in to an agent, connect the phone. Daily: one setting whose name is half remembered.

**Wrong:** half of it or more is always below the fold, "Sign out" last. No headings, no search. Modules insert themselves "before `#set-agents`", so the order depends on which loads first. Nothing can link to one setting. A popover closes when a terminal takes the focus, half way through a change.

**Proposed:** a dialog with a list of sections, a full-screen sheet with one page per section on a phone.

| Section | Holds |
|---|---|
| General | language, default layout |
| Appearance | effects, background, translucency, dim |
| Terminal and keys | font size, key bar and its editor, vibration, Ctrl+K |
| Notifications | browser, sound, finished, push and its test |
| Agents and accounts | AI accounts, installed agents |
| Models and limits | every limit of every service in use |
| Ghost | the assistant |
| Agent browser | where it may go, scripts |
| Remote access and machines | phones through the relay, other machines |
| Files | hidden files, what may be given to agents, allowed folders |
| Security | who is signed in, sign out |
| Keyboard shortcuts | the list |
| About | versions, what the status dots mean |

A search field filters every setting by its name in the current language. A section is one `registerSection` call; the palette lists sections and single settings and opens them in place. The dialog comes back to the section it was left on. No separate quick popover: language is on the first page, everything else is one click or a few letters away, and a second copy of a control is one more thing to keep in step.

## Side panel tabs

**There:** 7: Changes, Files, Search, Details, Browser, Ports, Messages, in the order the modules happened to load after the first four.

**Needed.** First visit: what panels exist. Daily: Changes, Files and the preview in one click, and which one is open.

**Wrong:** two or three of seven are past the edge of a list that scrolls sideways with its scrollbar hidden: nothing says they exist.

**Proposed:** an icon and a name for each. When the names do not all fit, only the open panel keeps its name, the others become icons with a tooltip, and a "more" button lists every panel by name. What still does not fit is in that menu; the open tab never leaves the bar. A fixed default order (Changes, Files, Search, Ports, Browser, Messages, Details) that a right click changes.

## Top bar

**There:** 14 buttons: sidebar, machine, search, four service meters, machine meters (VM and host, 6 values), two layouts, inbox, files, panel, settings.

**Needed.** First visit: search, settings. Daily: what needs me, whether a limit is about to stop me, whether the machine is in trouble.

**Wrong:** nothing gives way except by fixed widths that know nothing of how many services there are, so the search pays: 191 px at 1100. Under 1360 px a host at 91% CPU disappears without a trace. A phone shows a reached limit, a tablet does not. A phone's "cpu 91%" does not say whose.

**Proposed:** the bar measures itself and folds in this order until the search has 300 px:

1. the host's meters into the trouble indicator (nothing while calm, else the worst value and whose it is);
2. this machine's meters into the same indicator;
3. the service meters into one "limits" button with the one that will stop you first, and a panel with all of them;
4. the machine's name into its icon.

Services fold after machines because they decide what to do next. On phones and tablets the indicator and a reached limit stay in the bar.

## The foot of the sidebar

**There:** up to 6 entries (Crews, Tasks, Issues, Overview, Automations, Agent setup), one per line: 174 px, 270 px on touch, a third of a phone's drawer.

**Wrong:** it takes the room of the workspaces on short screens; the order is that of arrival.

**Proposed:** order by use (Overview, Tasks, Crews, Issues, Automations, Agent setup); two columns on short screens and on touch.

## Command palette

**There:** 77 commands, 44 of them at once under one heading, "Actions", in load order.

**Wrong:** no groups. Mixed naming ("Toggle sidebar", "Show or hide files", "Project overview", "AI accounts", "Ghost: talk"). "Right panel" and "side panel" are the same thing. "Show Files" and "Show or hide files" both appear.

**Proposed:** groups: Create, Open, This workspace, Agents, Panels, Windows and tabs, Settings. Every name starts with a verb: New, Open, Show, Show or hide. "Side panel" everywhere. One entry per panel.

## Menus

- **Terminal tab** (up to 16 entries): the agent's entries (show chat, continue, review, model) run into those of the tab. They get a group of their own.
- **More, on a phone** (9 entries): four of them are one limit each. One "Usage limits" entry with the worst value; 6 entries.
