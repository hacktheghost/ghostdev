# Pull requests and issues

ghostdev reads a workspace's pull request (checks, reviews, review comments), turns failing checks and unresolved comments into a prompt for the agent, merges, and lists the repository's issues and pull requests so that a workspace can start from one. All of it goes through a *forge provider*. GitHub is the only provider today, through the [GitHub CLI](https://cli.github.com) (`gh`).

## Requirements

- A remote on `github.com`, or on the host named by `GH_HOST` for GitHub Enterprise.
- `gh` on the server's `PATH`, signed in as the user the server runs as (`gh auth login`). ghostdev stores no token of its own: it can do what that login can do.

`GET /git/forge` tells which of these hold (`provider`, `available`, and `signedIn` with `session=1`) and never fails because one is missing, so an interface can hide or explain the feature. The other routes answer 409 `forge.none`, 503 `forge.cliMissing` or 401 `forge.auth`; the rest of the git panel is not affected.

## Pull request status

`GET /git/pr/status` returns the pull request of the checked out branch, or of `number`:

- **Checks**: check runs and commit statuses in one list, each `passing`, `failing` or `pending`, with its name, workflow, the forge's status and conclusion, and a link. When a check was rerun, only the newest run counts.
- **Review**: the decision (`approved`, `changes_requested`, `review_required`) and the latest review of each reviewer.
- **Mergeable**: `mergeable`, `conflicts` and `mergeState`. GitHub computes these in the background; `unknown` means "ask again in a moment".
- **Review threads**: file, line, whether resolved or outdated, and the comments. They come from a second request; if it fails, the rest is returned and `partial` says so.

Results are cached for 15 seconds per repository. Ask with `fresh=1` after a push, or when the user presses refresh. Creating a pull request and merging one drop the cache.

## Sending failures and comments to the agent

Two routes build a prompt. They only return text: the interface sends it to the session with `POST /sessions/send`, as it does with any prompt.

- `GET /git/pr/prompt/checks`: the failing checks, each with its link and the end of the failed job's log. The log is read with `gh run view --log-failed` for GitHub Actions jobs only, for at most five checks, and cut to the 80 lines (6000 characters) before the job's last error, without timestamps or the clean-up steps that follow. Other CI systems get the link alone.
- `GET /git/pr/prompt/comments`: every unresolved review thread (file and line, the comments, a link) and every review that requests changes with a text of its own.

A prompt is at most 32 000 characters; `truncated` says when something was left out. `count: 0` comes with an empty `text`.

Logs and comments are written by other people and by programs. The prompts mark them as quoted material, but an agent can still be misled by what they say: treat a pull request from someone you do not trust accordingly.

## Merging

`POST /git/pr/merge` takes `method` (`merge`, `squash` or `rebase`) and optionally `auto: true`, which asks GitHub to merge once the required checks and reviews are in.

- The pull request is read first. A closed one, a draft, or one with conflicts is refused with a 409 and a code (`pr.closed`, `pr.draft`, `pr.conflicts`) before anything is attempted.
- The merge is tied to the head commit that was read (`--match-head-commit`). Send `sha`, the head the user was looking at, to refuse the merge when commits arrived since (`pr.headChanged`).
- Repeating the request is safe: a pull request that is already merged answers `merged: true, already: true`.
- The answer says what happened: `merged`, `auto` (waiting for requirements) or `queued` (in a merge queue).
- Branches are never deleted, here or on the remote, and nothing is pulled into the workspace. Run `POST /git/fetch` afterwards if the base should move.
- Administrator overrides (`gh pr merge --admin`) are not offered.

`POST /git/pr/auto-merge/disable` turns auto-merge off again.

## Issues

`GET /git/issues` lists the repository's issues; `q` is passed to the forge's search as written (`label:bug crash`, `author:@me`). `GET /git/issue` returns one with its description (64 KB at most) and its newest 30 comments. Both accept `project=ID` instead of `ws`, for the moment before a workspace exists.

### A workspace from an issue

`POST /git/issue/workspace { id, agent }` creates it in one call; the `GET` form of the same route returns what would be created, as `create: { name, branch, base, prompt }`:

- `name`: `#42` and the title.
- `branch`: `issue-42-` and the title as a slug, with a number added when that name is taken. `null` if no valid name was found; the server then picks one from the name.
- `base`: the project's default base.
- `prompt`: title, link and description, said to be the author's text.

The caller chooses `agent`, `permission` and `model`, and may send its own `name` and `prompt`.

### A workspace from a pull request

`POST /git/pr/workspace { number, agent }` creates a workspace on the pull request's branch:

- The head is fetched from the ref the forge keeps for every pull request (`refs/pull/12/head` on GitHub), so pull requests from forks work too. If the fetch fails and the commit is already in the repository, that commit is used; otherwise the workspace ends in the error `workspace.fetchFailed` and can be retried.
- The new branch starts at that head. `base` stays the pull request's base branch, so the changes panel shows what the pull request changes.
- A pull request of the repository itself gets its own branch name and tracks the remote branch, so pull and push work. One from a fork gets the name `pr-12-<branch>` and no upstream: to push to the fork, add it as a remote from a terminal.
- A local branch of that name that nothing has checked out is taken over **as it is**, even when it is not at the pull request's head (`checkout.branchAtHead` in the `GET` form says so beforehand). A branch that is checked out in a folder or belongs to a workspace is refused with `pr.branchCheckedOut`: open that workspace instead.

The `GET` form returns the same plan without creating anything: `create` (the body for `/workspaces/create`), `blocked` and `checkout`.

Behind it, `/workspaces/create` takes four optional fields, usable on their own: `start`, `fetch`, `upstream` and `reuseBranch` (see [api.md](api.md#agents-projects-workspaces)). The remote must be one of the project's remotes and the ref a branch or a forge's pull request ref; anything else is refused before git runs. Without `reuseBranch`, an existing branch name is refused as before.

## User interface

The interface has two surfaces, built from plain ES modules without a build step:

- **Pull request view** (`web/js/diff/prview.js`, `prsend.js`, `prmerge.js`, `pr.js`): a fourth tab (`#N` with a status mark, or *Pull request*) inside the **Changes** right panel, also reachable from the footer summary line, the command palette, or `Alt+Shift+P`. It shows:
  - Header (title, state chip, `head → base`, author, relative update time, external link) and a computed single-line **next step** banner.
  - **Checks** ordered with failures first, durations, expandable failed GitHub Actions job logs loaded on demand, folded passing checks, and automatic 20 s refresh while checks are pending and the view is visible.
  - **Review** decision, reviewer cards, and unresolved/resolved review threads with **Show in diff** for non-outdated threads.
  - **Send to agent** editable modal for failing checks and unresolved review comments: previews the quoted text, lets the user pick a running agent session (or start a new agent with the text), warns about external logs/comments and fork PRs, and sends only on explicit confirmation.
  - Sticky **Merge** split button (method menu remembered per project, auto-merge checkbox when blocked or checks are running, confirmation dialog showing method, branches and 8-character head commit, optional workspace archive, and inline recovery actions for merge error codes).
  - Clear empty and error states without error toasts: missing `gh` CLI (with install link), signed-out CLI (with copy `gh auth login`), no pull request yet (with *Create pull request*), rate limiting, partial thread load failures, and offline state.
- **Issues and pull requests browser** (`web/js/forge/`): a center view opened from the **Issues** sidebar tool, the command palette, `Alt+Shift+I`, or *Start from an issue or pull request…* in the new-workspace dialog. It provides a project selector, *Issues | Pull requests* toggle, search box with 350 ms debounce and *Assigned to me* / *Mine* presets, state filter, keyboard-navigable list with labels and existing workspace links, safe markdown reading pane (via `web/js/chat/markdown.js`), and **Start workspace** which prefills the new-workspace dialog (or opens an existing workspace / explains why a PR branch is blocked).

## Limits

| What | Limit |
|---|---|
| Time | 20 s for a read, 30 s for a job log, 60 s for a merge |
| Output read from `gh` | 8 MB |
| Checks | 200, failing first |
| Review threads | the first 100, 20 comments each, 8000 characters a comment |
| Lists | 30 by default, 100 at most; `more` says there are others |
| Search text | 256 characters, one line |

Input is validated before anything runs, and `gh` is started with an argument list, never through a shell.

## Adding a provider

A provider is one file under `server/modules/git/forge/` that exports the functions listed at the top of `index.js`, and one entry in the `PROVIDERS` list there. The routes, prompts and workspace data work on the normalised shapes in [api.md](api.md#pull-requests-and-issues), so they do not change. `capabilities` lets a provider leave parts out: an issue tracker such as Linear or Jira has `issues` and `issueSearch` only, takes its own identifiers (`ENG-12`) through `issueId`, and decides in `matches` whether a repository is one of its own.
