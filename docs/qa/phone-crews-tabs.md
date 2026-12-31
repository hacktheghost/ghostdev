# Crews and tabs at phone size

Checked on 2026-12-30 with headless Chromium at 390x844 (touch, mobile viewport) against throwaway stacks (`scripts/ui-stack.sh`), with the stand-in agent. Real phones and Safari were not used.

```sh
scripts/ui-stack.sh --open --demo --fake-clis --fake-agent -- node scripts/ui-tabs-check.mjs
scripts/ui-stack.sh --open --demo --fake-clis -- node scripts/ui-crew-assign-check.mjs
```

## What was tried

- Crews: the list of missions and of crews, both filters, a new crew from a template, editing one, the role picker, the assign dialog (from a crew, a project, the board; a crew outside the project; a paused crew; no projects), in English and Spanish.
- A mission: its office with a delegation waiting for approval, approved, stopped, removed; activity; a member's terminal and changes; the task link; the lead's workspace deleted.
- Tabs: every caller of `openPanelTab`, `openView` and `openCrewView`; the "+" menu, a tab's menu, more tabs than fit, closing a view, reloading with a view in front, windows mode refused, a layout of two panes left by a wide screen, a workspace archived with a view open and restored from elsewhere.

## Found and fixed

| Defect | Cause |
|---|---|
| Task board, messages, checks, agent setup, issues and comparison of project B opened among the tabs of project A | They opened in whatever workspace was on screen. They now name their project, and `placeOf` (`workbench/place.js`) picks the view |
| The office of a mission whose lead was deleted did the same | It fell back to the workspace on screen |
| Crews, a crew's editor or an office open in two workspaces; saving or removing closed only the last one | One handle was kept per view. A crew view is now open once and moves |
| Checks, overview or issues asked for something in one workspace could change the copy in another | The view opened last was taken for the one on screen |
| Editing a crew could take back a project added to it, or a pause, meanwhile | Closing the tab kept the draft, and saving sent every field. The draft now follows the crew, and only what was changed is saved |
| A crew could not be saved after one of its projects was removed while its draft was open | The removed project had no box to untick |
| "Only these" lost the chosen projects after trying "All projects" | The list was emptied |
| The missions list stayed empty with "All projects" shown | The filter still held a project or crew that was gone |
| "Assign a mission" on a crew started on a project the crew does not have | The project filter applied although the crews list hides it |
| A tap on a mission, or an open filter, could be lost while a mission was running | Every event rebuilt the rows and the options |
| Assign dialog without projects: an empty list and a refusal. With a paused crew: no way on. After a failed load: "There are no crews yet" | None of the three was handled. It now offers to add a project, to unpause, to retry |
| "Falta name." when a crew has no name | The field was named by its identifier |
| "Terminal" of a member with no session, or in a deleted workspace, did nothing or went to the loose sessions | The card was followed without looking. It now shows another terminal of the workspace, or says it was deleted |
| The board opened from a link to a deleted task said nothing | The request was dropped |
| Tapping an inbox notice "Approve delegation" opened the lead's terminal, and "Mission failed" nothing | Notices only knew sessions and workspaces. They open the office |
| Mission titles and facts cut after one line | One line with an ellipsis, and no pointer to hover |
| "Close other tabs" missing, or closing only some | It looked at one pane, while a narrow screen shows the tabs of all as one strip |
| After a reload with a view in front, the first tab was shown | The view is not restored, and nothing said what was behind it. It is now the terminal the view was opened from |
| Closing a view said "the session keeps running" | One text for terminals and views |
| An archived workspace with a view open did not say it was archived | The state is only drawn without tabs. There is now a banner with "Restore" |
| Terminals of a workspace archived here and restored on another device stayed blank until a reload | They were detached until restored from this page |
| The menu of a new terminal, opened from the palette, was not at "+" | The button was looked for by the pane's id, which the strip does not have |

`ui-tabs-check.mjs` covers most of these, and `workbench/test/place.test.js` and `orch/test/crews.test.js` the rules. Not covered by a test, only by reading the code or a screenshot: the shared copies of checks, overview and issues, the comparison and issues views' place, the removed project in a draft, "Only these", the project filter on a crew, the deleted task, the failed load, the dialog without projects and the place of the "+" menu.

## Seen and left

- **Crews, overview and automations open where the user is.** They list every project, so they belong to none.
- **Asking for another project's board changes workspace**, also from the project list inside the board. The alternative is a place for project views outside workspaces: a product decision.
- **A project without workspaces shows its views among the loose sessions**, the only place that is no project's.
- **Views are not restored after a reload.** They hold live content; iOS reloads an installed app often, so this may be worth doing.
- **A crew draft whose tab is closed is kept without saying so**, until the page reloads.
- **A failed mission offers "Resume" when its lead's workspace is deleted.** The server refuses and says why; "Remove mission" is beside it.
- **System and push notifications of a mission open its workspace**, not its office: they do not carry the mission.
- **Deleting the workspace on screen goes to the loose sessions**, not to another workspace of the project.
- **A toast covers the tab strip for a few seconds** at this width.
