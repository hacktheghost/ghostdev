# Search and replace, the conflict view and the image diff, looked at in a browser

Checked on 2026-12-29, and the further image cases on 2026-12-30, with headless Chromium, at 1440 and 390 px, against a throwaway stack (`scripts/ui-stack.sh`: private tmux socket, temporary state and files root).

```sh
scripts/ui-stack.sh --open --demo -- node scripts/ui-editor-check.mjs --out docs/qa/img/editor
```

`scripts/ui-editor-check.mjs` fills `demo/` with three files that mention "session", one ignored file that does too (`dist/bundle.js`), an image that changed since the last commit and a merge that stops on two conflicts in `settings.ini`. It creates a workspace on it, drives `scripts/ui-shot.mjs`, and afterwards reads the files and asks git what the replacement and the resolution left on disk. The run ended with exit status 0: no console error, no failed request, no uncaught exception, and every check on disk held.

| Step | What was seen |
|---|---|
| Search panel, "session" typed | "13 results in 3 files", grouped by file with line numbers and the match marked; nothing from the ignored `dist/` ([1440](img/editor-search-1440.png), [390](img/editor-search-390.png)) |
| A result of `router.js`, line 4, clicked | The file opens in the editor with the cursor on line 4 ([1440](img/editor-search-open-1440.png), [390](img/editor-search-open-390.png)) |
| Match case and whole word on, replacement "visit", one file unchecked, one match left out | Each row shows the old text struck through and "visit" next to it; the status says "6 results in 2 files selected" ([1440](img/editor-search-replace-1440.png), [390](img/editor-search-replace-390.png)) |
| Replace… | A question naming 6 results in 2 files, with what becomes what ([1440](img/editor-search-confirm-1440.png), [390](img/editor-search-confirm-390.png)) |
| Confirmed (390 only, it changes the files) | "Replaced 6 results in 2 files."; the list is searched again and shows what is left; the editor tab that had `router.js` open shows the new text ([390](img/editor-search-done-390.png)). On disk: both files rewritten, the match left out and the unchecked file untouched, the ignored file untouched |
| Changed image, side by side | Before and after with dimensions and size ([1440](img/editor-image-side-1440.png), [390](img/editor-image-side-390.png)) |
| Slider, divider moved to 35% | The old image left of the divider, the new one right of it; the clip follows the divider (`inset(0px 65% 0px 0px)`) ([1440](img/editor-image-slider-1440.png), [390](img/editor-image-slider-390.png)) |
| Added, deleted | The one side there is, with dimensions and size, and nothing to compare |
| Damaged PNG, PNG over 5 MB, `data.bin` | "cannot be shown", "too large to show here", and "Binary file." with 4 B → 6 B |
| SVG with a script and an `onload` | Both sides as `<img>`, the script did not run; **Picture** shows its text and comes back |
| Conflicted `settings.ini` | Two conflicts, each with base, ours and theirs in three columns (stacked at 390), "Conflicts decided: 0 of 2", save disabled ([1440](img/editor-conflict-1440.png), [390](img/editor-conflict-390.png)) |
| Theirs for the first, both for the second | Each block shows its result, "2 of 2", save enabled ([1440](img/editor-conflict-chosen-1440.png), [390](img/editor-conflict-chosen-390.png)) |
| File with markers, then Three-way view | The file with its markers and both buttons; coming back keeps the two choices ([1440](img/editor-conflict-markers-1440.png), [390](img/editor-conflict-markers-390.png)) |
| Save and mark resolved (390 only) | The file leaves the conflicts and shows as a staged change ([390](img/editor-conflict-saved-390.png)). On disk: the chosen lines, the lines git merged from both branches, no markers; not unmerged any more, and staged |

## Not looked at in a browser

- Real phones, Firefox and Safari; dragging the slider with a pointer or a finger (the script sets the range input and reads the clip).
- A rebase, cherry-pick or revert (only the note for a rebase differs), and conflicts that cannot be shown as blocks (deleted on one side, binary, submodule): those are covered by `server/test/git-conflict.test.js` on the server side only, and in the interface they keep the marker view that existed before.
- The search limits (2000 results, timeouts, large and binary files) and the `include` field: covered by `server/test/git-search.test.js`, not by this run. The notes the panel shows for them were not seen.
- Images of different proportions in the slider, and the Spanish, Portuguese and French strings on screen (their presence and placeholders are checked by the unit tests).
- Saving with the confirmation for a file that no longer has markers.
