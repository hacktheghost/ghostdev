# Pull requests and issues

**Status: the server side is complete; the interface is not built yet.** Use the [API](api.md#pull-requests-and-issues) until then.

ghostdev reads a workspace's pull request (checks, reviews, review comments), turns failing checks and unresolved comments into a prompt for the agent, merges, and lists the repository's issues so that a workspace can start from one. All of it goes through a *forge provider*. GitHub is the only provider today, through the [GitHub CLI](https://cli.github.com) (`gh`).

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

`GET /git/issue/workspace?id=42` returns `create: { name, branch, base, prompt }`. Add `projectId` and `agent` and post it to `/workspaces/create`:

- `name`: `#42` and the title.
- `branch`: `issue-42-` and the title as a slug, with a number added when that name is taken. `null` if no valid name was found; leave it out and the server picks one.
- `base`: the project's default base.
- `prompt`: title, link and description, said to be the author's text.

### A workspace from a pull request

`GET /git/pr/workspace?number=12` returns the same `create` (the branch is the pull request's, the base is its base branch) and a `checkout` object. **`/workspaces/create` cannot use it fully yet**, for three reasons that need a change in `server/lib`:

1. It starts a new branch at `base`. A pull request's branch must start at the pull request's head while `base` stays the base branch, so that the changes panel compares against the right thing. This needs a separate start point (`checkout.trackingRef` or `checkout.headSha`).
2. It refuses a branch name that already exists (`workspace.branchExists`), although the worktree code can reuse a local branch that is not checked out (`checkout.branchExists`, `branchCheckedOut`).
3. It never fetches. When `checkout.headPresent` is false the commits must be fetched first: `git fetch <checkout.remote> <checkout.ref>`. For a fork (`crossRepository`) that is the only place they are, and pushing back needs the fork as a remote.

Until then an interface can offer the case that already works: when `trackingRef` is set and `branchExists` is false, create with `base: trackingRef`. The workspace is then on the right commits, with the limitation of point 1.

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
