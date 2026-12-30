# Search, conflicts and image diffs

Three tools for small fixes without leaving ghostdev: search and replace across the files of a workspace, a three-way view of a merge conflict, and a comparison of two versions of an image. The routes are in [api.md](api.md#search-and-replace).

## Search in files

The **Search** panel (`Alt`+`Shift`+`F`, or "Search in files" in the command palette) searches the files of the selected workspace as you type. Results are grouped by file, each with its line number and the line around the match; a click opens the file in the editor at that line.

- **Aa**, **ab**, **.\*** switch on case sensitivity, whole words and regular expressions (JavaScript syntax).
- The folder button adds a field that limits the search: names or globs separated by commas, `!` to leave something out, for example `src, *.js, !dist`. A name without a slash matches at any depth.
- Files that git ignores are not searched, and neither are `.git`, binary files, files that are not UTF-8 and files over 2 MB. The panel says how many were skipped for size or content.

The workspace must be a git repository: git is what names the files (tracked ones, and untracked ones that `.gitignore` does not exclude).

### Replace

The pencil button adds the replacement field. Every result then shows what it would become, the old text struck through and the new text next to it. Nothing is written yet.

- The checkbox of a file leaves the whole file out; the × of a row leaves that one match out.
- **Replace…** asks for confirmation, with the number of matches and files, and then rewrites the files. There is no undo of its own: use git (`git diff`, `git checkout -- file`) or a [checkpoint](checks-and-history.md#checkpoints).
- In a regular expression search the replacement understands `$1`…`$99`, `$<name>`, `$&` and `$$`. In a plain search it is taken literally.
- A file that changed between the preview and the confirmation is left alone and reported, so a replacement never lands on text you have not seen. A file open in the editor is reloaded, unless it has unsaved changes; then the panel says so.
- With `GHOSTDEV_FILES_READONLY=true` the server refuses replacements.

### Limits

| | |
|---|---|
| Results described in one answer | 2000, and 200 per file (the totals are still counted per file searched) |
| File size | 2 MB |
| Time | 10 s for a search, 30 s for a replacement; a regular expression that backtracks without end is stopped, and a replacement that runs out of time changes nothing |
| Files in one replacement | 1000, 64 MB of rewritten text |
| Matching | Line by line: a pattern cannot span lines |

When a search is cut short the panel says the results are incomplete, and a replacement then touches only the files listed.

## Three-way conflict view

A conflicted file opened from the changes panel (`Alt`+`G`) shows every conflict as three columns, **base** (the common ancestor), **ours** and **theirs**, each named after its branch or commit. On a narrow pane the columns are stacked.

1. For each conflict choose **Ours**, **Theirs** or **Both** (ours first, then theirs). The block shows the lines that the choice leaves.
2. When every conflict is decided, **Save and mark resolved** writes the file with those choices and stages it, which is what tells git the conflict is over. Then continue the merge or rebase from the changes panel.

The lines between conflicts are the ones git merged on its own; a few are shown around each conflict for orientation.

**File with markers** shows the working-tree file with its `<<<<<<<` markers, as before, with **Mark resolved** for a file you fixed in the editor, and **Three-way view** to come back.

Good to know:

- The three sides are read from git's index, not from the working-tree file. Edits already made by hand in the conflicted file are not carried over, and saving replaces them. When the file no longer has markers the view asks before it does.
- During a rebase git swaps the sides: "ours" is the branch being rebased onto and "theirs" is your own commit. The view says so.
- A conflict where one side deleted the file, a binary file or a submodule cannot be shown as blocks: those keep the marker view and are resolved from a terminal.
- For anything finer than a whole side (a mix of lines), choose the closest side, save, and edit the file; or edit the file with its markers.

## Image diffs

A changed image (PNG, JPEG, GIF, WebP, SVG, BMP, ICO, AVIF) in the diff viewer is shown **side by side**, before and after, each with its dimensions and size. When both versions exist, **Slider** lays one over the other with a divider: the old image to its left, the new one to its right. Drag the divider, click anywhere in the image, or use the arrow keys while it has the focus. The choice of mode is remembered.

An added or deleted image shows the one side there is. An SVG is shown as a picture too, always through `<img>`, where its scripts do not run and nothing it links to is loaded; **Picture** in the header switches between the drawing and its text, which is where single hunks are staged and notes are left. An image over 5 MB, or one the browser cannot read, says so in its place. A binary file that is no image says that it is binary, with the size before and after.

Both images are scaled to the same box, so the slider compares positions faithfully only when the two versions have the same proportions.
