# WIP notes: editor search/replace, three-way conflicts, image diff (task vzdzh9gu)

Paused on 2026-12-29 before a machine restart. Nothing here is reported as finished. Delete this file before the final report.

## Done

**Server (tests pass: `cd server && node --test test/git-search.test.js test/git-conflict.test.js`, 12/12)**

- `server/modules/git/search-core.js`: pattern, matches and rewriting (pure).
- `server/modules/git/search-worker.js`: worker thread that reads and matches files; the route terminates it on timeout.
- `server/modules/git/search.js`: `POST /git/search` and `POST /git/replace` (mutation, needs `X-Ghostdev` like every non-GET route; refused when `cfg.filesRw === false`). Files come from `git grep -l` (plain text) or `git ls-files --cached --others --exclude-standard`, so `.gitignore` is respected. Limits: 2000 matches, 200 per file, 2 MB per file, 10 s search, 30 s replace. Each file carries a `rev`; replace skips a file whose content changed since the search.
- `server/modules/git/conflict.js`: `GET /git/conflict` (base/ours/theirs blocks through `git merge-file --diff3` over the index stages) and `POST /git/resolve` (writes the file and `git add`s it).
- Routes registered in `server/modules/git.js`.

**Web, feature 1 (search panel): written, unit tests pass, NOT yet seen in a browser**

- `web/js/search/` (`index.js` panel, `model.js`, `strings.js` EN/ES/PT/FR, `test/model.test.js` 6/6), `web/css/search.css`, linked in `web/index.html`, registered in `web/js/panels/index.js`.
- Command `view.search` (Alt+Shift+F) in `web/js/app/commands.js`, string `searchInFiles` in `web/js/i18n/shell.js`.
- `web/js/panels/files/viewer.js`: `diskChanged(rel)` reloads an open clean editor after a replacement.
- `scripts/ui-editor-check.mjs`: QA script (search part only so far). Its first run was interrupted by the pause, so its result is unknown.

## Missing

1. Run the browser check and fix what it shows:
   `scripts/ui-stack.sh --open --demo -- node scripts/ui-editor-check.mjs --out docs/qa/img/editor`
   Look at the screenshots at 1440 and 390 px. The selectors in the script (`.sr-group:nth-child(2) .sr-item:nth-child(3) .sr-skip`, the dialog's OK button) were never exercised.
2. Feature 2, web side of the three-way conflict view: new `web/js/diff/merge.js` (per block: base / ours / theirs columns, buttons ours / theirs / both, result preview, "save and mark resolved" calling `POST /git/resolve`), hooked into `renderConflict` in `web/js/diff/view.js` (fall back to the current marker view when `blocks` is null), a `conflict(path)` reader and a `resolve` action in `web/js/diff/store.js`, strings in `web/js/panels/changes.i18n.js` (its i18n test requires every key used and none left over), styles in `web/css/changes.css`. Show a note for rebases (ours/theirs are swapped); the server returns `operation` and `labels`.
3. Feature 3, image diff: `renderBinary` in `web/js/diff/view.js` already shows before/after figures side by side. Add a mode switch (side by side | slider) with a before/after slider (range input, `clip-path` set through CSSOM), only when both sides exist.
4. Extend `scripts/ui-editor-check.mjs` with the conflict and image steps (the repository it builds already has a conflicted `settings.ini` and a changed `assets/logo.png`; the header comment lists the planned screenshots), save screenshots in `docs/qa/img/`.
5. Docs in English: `docs/api.md` (the four new routes), a short `docs/search.md` (referenced from `web/js/search/index.js`), `docs/qa/README.md` entry for the new script, CHANGELOG if the project keeps one per feature.
6. Full suite (`cd server && node --test`), the web tests touched (`node --test web/js/search/test web/js/diff/test`), clean tree, then `ghostdev report`.

## Known limits to mention in the report

- Search needs the workspace to be a git repository.
- Matching is per line (no multi-line patterns); regular expressions are JavaScript's, `$1`, `$&`, `$<name>` work in the replacement only in regex mode.
- The three-way view is built from the index stages, so edits already made by hand in the conflicted file are not carried over.
