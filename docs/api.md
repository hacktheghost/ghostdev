# HTTP API

The backend listens on `127.0.0.1:9090`. Through nginx it is under `/api/`, so `/sessions` below is `http://127.0.0.1:7680/api/sessions`. It is the interface between the frontend, the server, the Telegram bot and agents, and may change between major versions.

Browser routes have **no authentication of their own**; see [SECURITY.md](SECURITY.md). [Agent](#agent-routes) and [hook](#hooks) routes take per-session tokens.

## Conventions

- Responses are JSON, except file contents and the event stream. Errors are `{ "error": "message", "code": "area.reason", "params": {} }`; `code` and `params` are not on every error. Some carry extra flags, such as `dirty` or `stale`.
- Every browser request that is not `GET` or `HEAD` needs the header `X-Ghostdev: 1`.
- Requests with `Sec-Fetch-Site: cross-site` are refused.
- Request bodies are JSON objects, up to 64 KB. Larger: `/fs/save` 8 MB; harness writes 3 MB; prompts (`/workspaces/create`, `/workspaces/terminal`, `/fanout/create`) and `/crews/*` 512 KB; `/checkpoints/*` 256 KB. `/fs/upload` takes raw bytes.
- Session names match `^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$`.

| Status | Meaning |
|---|---|
| 400 | Invalid input, or a failed URL fetch |
| 403 | Missing header, cross-site, explorer disabled or read-only, path outside the root, broken symlink, permission denied |
| 404 | Unknown route, path or session |
| 405 | Wrong method (see the `Allow` header) |
| 409 | Refused by the current state: target exists, unsaved work, stale diff, a limit |
| 413 | Body or file too large |
| 416 | Unsatisfiable range |
| 429 | Sending too fast |
| 500 | Internal error, or tmux unavailable |
| 501 | Not available in this setup |
| 507 | No space left |

```bash
curl http://127.0.0.1:7680/api/healthz
curl -X POST -H 'X-Ghostdev: 1' -d '{"s":"g-main","text":"ls","enter":true}' \
     http://127.0.0.1:7680/api/sessions/send
curl -X PUT -H 'X-Ghostdev: 1' --data-binary @notes.txt \
     'http://127.0.0.1:7680/api/fs/upload?path=&name=notes.txt'
```

## Status

### GET /healthz

`{ "ok": true, "version": "3.0.0" }`. Not covered by basic auth.

### GET /stats

```
{
  "label": "devbox",
  "version": "3.0.0",
  "files": true,              // explorer enabled
  "filesRw": true,            // explorer enabled and writable
  "fetchUrl": true,           // "From URL" downloads enabled (GHOSTDEV_FETCH_URL)
  "ct": {                     // the machine ghostdev runs on
    "cpu": 12,                // percent
    "mem":  { "used": 0, "total": 0 },   // bytes
    "disk": { "used": 0, "total": 0 },
    "load": [0.4, 0.6, 0.5],  // 1, 5, 15 minutes
    "uptime": 3600            // seconds
  },
  "host": { "cpu": 0, "mem": {}, "disk": {}, "node": "pve" },  // only with a host provider; { "error": true } if it fails
  "ips": { "ct": "192.0.2.5", "host": "192.0.2.10", "public": "203.0.113.7" },
  "claudeVersion": "2.1.358", // or null
  "ts": 0                     // epoch ms
}
```

`ips.host` is present when a host provider gives one. `ips.public` is present unless `GHOSTDEV_SHOW_PUBLIC_IP=false`, and is `–` until known.

## Sessions

### GET /sessions

One object per tmux session:

```
{ "name": "g-api", "windows": 1, "attached": true,
  "created": 0, "activity": 0,          // epoch seconds
  "cwd": "/home/ghost/projects/api",    // active pane
  "cmd": "claude",                      // active pane's command
  "claude": "busy",                     // busy | input | perms | shell
  "since": 0,                           // epoch ms of the last state change
  "workspaceId": null, "agent": "claude",
  "state": "busy",                      // busy | input | perms | shell | done | error
  "source": "hooks",                    // hooks | screen | activity
  "attention": null,                    // needs-you | finished | error | null
  "asked": false,                       // perms: a question rather than a permission
  "quietFinish": false,                 // a finish here is not news to the user
  "detail": "", "usage": null, "background": 0 }
```

See [claude-status.md](claude-status.md). Sessions of workspaces cannot be renamed (409).

### GET /sessions/peek?s=NAME&lines=N

`{ "name": "g-api", "text": "..." }`. The last `N` lines of the active pane (default 40, maximum 200), without trailing blank lines or colour codes.

### POST /sessions/kill

`{ "s": "g-api" }` returns `{ "ok": true }`.

### POST /sessions/rename

`{ "s": "g-api", "to": "g-backend" }` returns `{ "ok": true, "name": "g-backend" }`. tmux does not allow `.`, so it becomes `_`; use the returned name.

### POST /sessions/send

`{ "s": "g-api", "text": "yes", "keys": ["Escape"], "enter": true }`

All fields except `s` are optional. They are sent in that order: text, keys, Enter.

- `text` is typed literally, at most 4096 characters.
- `keys` is at most 64 entries from: `Enter Escape Tab BTab Space BSpace Up Down Left Right Home End PPage NPage DC C-c C-d C-z C-l C-a C-e C-r C-u C-w C-b`.
- If the pane is in tmux copy mode, it leaves it first.
- `paste: true` puts `text` in as a paste (bracketed when the program asked for that), even a single line.

### Sessions lost in a reboot

Agent sessions whose tmux session disappeared while the server was down (see [configuration.md](configuration.md#sessions-after-a-reboot)).

| Endpoint | Body | Returns |
|---|---|---|
| `GET /sessions/restore` | | `{ mode, pending }`. `mode` is `off`, `ask` or `auto`; each pending entry is `{ session, workspaceId, workspace, agent, agentName, resume, lostAt }`: the lost session name, the workspace name, and whether the agent will resume its conversation |
| `POST /sessions/restore` | `{ sessions? }` | Starts the pending sessions again (all, or the lost session names given). `{ restored: [{ was, session, workspaceId, agent, resumed }], failed: [{ session, workspaceId, agent, error, code }], pending }`. A failure also raises a `session.restoreFailed` notice and is not offered again |
| `POST /sessions/restore/dismiss` | `{ sessions? }` | Forgets them without starting anything. `{ ok, pending }` |

A `restore` event with the same payload as the `GET` follows every change.

## Files

Paths are relative to `GHOSTDEV_FILES_ROOT`; an empty path is the root. All of these return 403 when the explorer is disabled, and all but `list` and `read` return 403 in read-only mode.

### GET /fs/list?path=

```
{ "root": "/home/ghost", "path": "projects", "atRoot": false, "rw": true,
  "entries": [ { "name": "api", "type": "dir", "size": 4096, "mtime": 0, "link": false } ] }
```

Folders come first, dotfiles are included, `mtime` is in milliseconds. A symlink pointing outside the root is listed with `"type": "file"` and `"link": true`.

### GET /fs/read?path=[&dl=1]

The file's bytes. Supports `HEAD` and single `Range` requests. `dl=1` sends it as an attachment. Images get their image type (SVG with a sandbox policy), known text files are `text/plain; charset=utf-8`, everything else is `application/octet-stream`.

### PUT /fs/upload?path=DIR&name=FILE[&overwrite=1]

The request body is the file. It is written to a temporary file and renamed into place. Without `overwrite=1`, an existing name gets a `-1`, `-2` suffix. Returns `{ "ok": true, "name": "...", "size": 0 }`.

### POST endpoints

| Path | Body | Returns | Notes |
|---|---|---|---|
| `/fs/save` | `{ path, content }` | `{ ok }` | Atomic; keeps the file mode; creates the file if missing |
| `/fs/create` | `{ path, name }` | `{ ok, name }` | Empty file; 409 if it exists |
| `/fs/mkdir` | `{ path, name }` | `{ ok, name }` | |
| `/fs/rename` | `{ path, to }` | `{ ok, name }` | `to` is a name, not a path |
| `/fs/move` | `{ path, toDir }` | `{ ok }` | 409 if the target exists |
| `/fs/delete` | `{ path }` | `{ ok }` | Recursive; removes symlinks without following them |
| `/fs/fetch-url` | `{ path, url }` | `{ ok, name, size }` | See [file-explorer.md](file-explorer.md) for limits |

## Pasted images

Images pasted or dropped on a terminal. Refused for agent tokens (403 `pastes.agent`) and when the file explorer is disabled or read-only.

| Path | Body | Returns |
|---|---|---|
| `POST /pastes/upload?s=SESSION` or `?ws=ID` | the image bytes | `{ id, path, name, size, type, width?, height? }` |
| `POST /pastes/insert` | `{ s, ids }` | `{ inserted: true, text }` or `{ inserted: false, reason }` |
| `POST /pastes/remove` | `{ id }` | `{ ok, path }` |

- Only PNG, JPEG, GIF and WebP, told by their first bytes (415 `pastes.notImage`), up to 32 MB and `GHOSTDEV_MAX_UPLOAD_MB` (413 `pastes.tooLarge`).
- Stored in `<workspace>/.ghostdev/pastes/`, which is added to the repository's `.git/info/exclude`; sessions without a workspace use `<state dir>/pastes/<session>/`. Deleted after 7 days, or with their workspace.
- `insert` pastes the escaped paths into the session as one bracketed paste, without Enter. It does not paste into a permission or approval dialog (`reason` is `approval`, `perms` or `dialog`).

## Events and notices

`GET /events` is a server-sent event stream (at most 64 clients, a ping every 20 s). Event names: `sessions`, `usage`, `workspace`, `workspace-removed`, `project`, `project-removed`, `notice`, `git`, `task`, `task-removed`, `message`, `fanout`, `fanout-removed`, `automation`, `automation-removed`, `automation-run`, `crew`, `crew-removed`, `mission`, `mission-removed`, `mission-activity`, `check-run`, `checks`, `checkpoint`, `timeline`, `harness`, `restore`.

| Path | Notes |
|---|---|
| `GET /notices?since&limit` | Notice history. `level`: `attention` (something needs you), `error`, or `info` (finished turns, `session.finished`) |
| `POST /sessions/watching` `{client, sessions}` | A page says which sessions it has on screen (`[]` when hidden); lasts 45 s (`ttlMs`). A turn that finishes in one of them raises no notice |
| `GET /usage` | Context, cost and usage limits reported by Claude Code |

## Agents, projects, workspaces

Permission is `manual`, `auto` or `yolo`. Prompts are at most 64 KB.

| Endpoint | Query or body | Notes |
|---|---|---|
| `GET /agents` | | Built-in and custom agents, and which are installed |
| `POST /agents/save`, `/agents/delete` | agent definition, `{ id }` | Custom agents, at most 50 |
| `GET /projects`, `/projects/discover`, `/projects/refs` | `refs`: `id` | Discover searches three levels under the files root |
| `POST /projects/add` | `{ path, name? }` | |
| `POST /projects/update` | `{ id, name?, defaultBase?, setup? }` | `setup` is a shell command, at most 4096 characters |
| `POST /projects/remove` | `{ id, force? }` | 409 if it has workspaces; deletes no files |
| `GET /workspaces` | | |
| `POST /workspaces/create` | `{ projectId, name, base?, branch?, agent?, prompt?, permission?, model?, parentId?, kind?, path? }` | `kind`: `worktree` (default), `main`, `dir` (with `path`) |
| `POST /workspaces/terminal` | `{ id, agent?, prompt?, permission?, model?, resume? }` | Returns `{ session }` |
| `POST /workspaces/update` | `{ id, name?, note?, unread?, parentId? }` | |
| `POST /workspaces/retry`, `/archive`, `/restore` | `{ id }` | |
| `POST /workspaces/delete` | `{ id, force?, forceUnmerged?, deleteBranch? }` | 409 with `dirty`, `unmerged`, `commits` when work would be lost |

## Git

All take `ws=ID` (query for `GET`, field for `POST`); `fresh=1` skips caches.

| `GET` | Query |
|---|---|
| `/git/status` | |
| `/git/diff` | `path`, `staged=1`, or `commit`, or `base`; `context`, `w=1` (ignore space), `force=1` (larger limit) |
| `/git/file` | `path`, `ref` (default `worktree`) |
| `/git/log` | `limit` (50, max 500), `skip`, `all=1` |
| `/git/commit` | `sha` |
| `/git/branches`, `/git/pr` | |

| `POST` | Body |
|---|---|
| `/git/stage`, `/unstage`, `/discard` | `{ paths }` or `{ all: true }` |
| `/git/stage-hunk`, `/unstage-hunk`, `/discard-hunk` | `{ path, hunk, lines?, context?, id }`: `hunk` is the header line, `lines` indexes in it; `id` is required to discard; 409 if stale |
| `/git/commit` | `{ message, amend?, noVerify? }` |
| `/git/checkout` | `{ branch, create? }` |
| `/git/merge-base-update`, `/abort`, `/continue` | Bring the base into the branch; end a merge or rebase |
| `/git/pull` | `{ rebase? }` |
| `/git/push` | `{ setUpstream?, forceWithLease? }`; never a plain force |
| `/git/fetch` | |
| `/git/pr/create` | `{ title, body?, base?, draft? }`; needs `gh` |
| `/git/ai/commit-message` | Returns `{ message, truncated }` from the staged diff |

## Preview

| Endpoint | Query or body | Returns |
|---|---|---|
| `GET /preview/ports` | `ws` | `{ ws, proxy, ports: [{ port, pid, command, address, url, keepPrefix }] }`; `url` is null without the proxy |
| `POST /preview/ticket` | `{ ws, port }` | `{ url }`, single use, 60 s; 409 `preview.sameOrigin` |
| `POST /preview/options` | `{ ws, port, keepPrefix }` | |

## Fan-out, tasks, messages

| Endpoint | Query or body |
|---|---|
| `GET /fanout`, `/fanout/get` | `project`; `id` |
| `POST /fanout/create` | `{ project, prompt, name?, base?, permission?, variants: [{ agent, model?, permission? }] }`, 2 to 8 variants |
| `POST /fanout/pick` | `{ id, ws }`: archives the others |
| `POST /fanout/remove` | `{ id }` |
| `GET /tasks`, `/tasks/get` | `project`; `id` |
| `POST /tasks/create`, `/update` | task fields; marking `done` is refused by failing required checks unless `force: true` |
| `POST /tasks/claim`, `/release` | `{ id, ws, version? }`; `{ id }` |
| `POST /tasks/complete` | `{ id, result?, version?, force? }` |
| `POST /tasks/approve` | `{ id, reject?, note?, version? }`, for tasks in `review` |
| `POST /tasks/delete` | `{ id }` |
| `GET /messages` | `project`, `ws`, `since`, `limit` |
| `POST /messages/send` | `{ to, project?, body }`, body at most 4000 characters |
| `POST /messages/read` | `{ ids }` or `{ all: true, project? }` |

## Automations

| Endpoint | Query or body |
|---|---|
| `GET /automations`, `/automations/runs` | `id` for runs |
| `POST /automations/save` | `{ id?, name, project, agent, prompt, trigger, model?, base?, permission?, enabled?, limits? }` |
| `POST /automations/delete`, `/enable`, `/disable`, `/run` | `{ id }` |
| `POST /automations/preview-schedule` | `{ trigger }` |

`agent` cannot be `shell`. `trigger` is `{ type: "manual" }`, `{ type: "interval", minutes }` (5 or more), `{ type: "schedule", cron, tz? }` or `{ type: "event", on, filter? }` with `on` one of `workspace-ready`, `workspace-archived`, `notice` and `filter` of `project`, `agent`, `contains`, `level`. `limits`: `maxConcurrent` (1, max 10), `maxPerDay` (10, max 100). At most 100 automations.

## Crews

See [crews.md](crews.md).

| Endpoint | Query or body |
|---|---|
| `GET /crews`, `/crews/get`, `/crews/roster` | `id` |
| `GET /crews/roles`, `/crews/templates` | |
| `POST /crews/create`, `/update`, `/delete` | crew definition; `{ id }` |
| `POST /crews/assign` | `{ crew, project, title, body?, base?, gate? }` or `{ crew, project, task }` |
| `GET /crews/missions`, `/missions/get`, `/missions/activity` | `crew`, `project`; `id`; `id`, `since`, `limit` |
| `POST /crews/missions/stop`, `/resume`, `/remove` | `{ id }` |
| `GET /crews/requests` | `mission` |
| `POST /crews/requests/approve`, `/deny` | `{ mission, id }`, `note?` when denying |

## Checks

See [checks-and-history.md](checks-and-history.md#checks).

| Endpoint | Query or body |
|---|---|
| `GET /checks` | `project` |
| `POST /checks/save` | `{ project, id?, name, command, timeoutSec?, when?, required? }` |
| `POST /checks/delete` | `{ project, id }` |
| `POST /checks/settings` | `{ project, feedback }` |
| `GET /checks/status` | `ws` |
| `POST /checks/run` | `{ ws, id? }` or `{ ws, name? }` |
| `POST /checks/cancel` | `{ ws, run }` |
| `GET /checks/runs`, `/checks/run` | `ws`, `check`, `limit`; `ws` with `id` or `name` |

## Checkpoints

| Endpoint | Query or body |
|---|---|
| `GET /checkpoints` | `ws` |
| `GET /checkpoints/diff` | `ws`, `id`, `to`, `path`, `context` |
| `POST /checkpoints/create` | `{ ws, label? }`, label at most 80 characters |
| `POST /checkpoints/restore` | `{ ws, id, paths?, force? }`; returns `undo`; 409 `checkpoint.busy`, `checkpoint.inProgress` |
| `GET /checkpoints/settings` | `project`; returns `{ project, includeSecrets }` |
| `POST /checkpoints/settings` | `{ project, includeSecrets }`: whether untracked files that look like secrets are saved |

## Push notifications

Web Push to the browser's push service; see [push.md](push.md) for what is sent. `GHOSTDEV_PUSH=false` turns it off (`enabled: false`, and subscribing answers `403`, `push.disabled`).

| Endpoint | Body | Notes |
|---|---|---|
| `GET /push/key` | | `{enabled, publicKey, subscriptions}`: the VAPID public key (base64url, the `applicationServerKey` for `pushManager.subscribe`) and how many devices are subscribed |
| `POST /push/subscribe` | `{subscription, info?, lang?}` | `subscription` is `PushSubscription.toJSON()` (`endpoint`, `keys.p256dh`, `keys.auth`). `info: true` also pushes `info` notices; `lang` is `en`, `es`, `pt` or `fr`. Idempotent per endpoint; at most 20 devices, the oldest is dropped. `400` `push.badEndpoint` (not https, credentials, too long), `push.notAllowed` (an internal address) or `push.badSubscription` (keys) |
| `POST /push/unsubscribe` | `{endpoint}` | `{ok, removed}` |
| `POST /push/test` | `{endpoint?}` | Pushes a test to that device, or to all, and waits for the push services: `{ok, sent, failed, removed, results: [{id, ok, status, error}]}`. `404` `push.notSubscribed` |

A push is sent for every notice of level `attention` or `error`, and for `info` to the devices that asked, grouped per session. Subscriptions a service reports as gone (`404`, `410`) are deleted. Keys and endpoints are never returned by the API.

## Timeline

| Endpoint | Query |
|---|---|
| `GET /timeline` | `ws` or `s`; `since`, `limit` (max 1000), `types` |
| `GET /timeline/summary` | `ws` |
| `GET /timeline/overview` | `project` (an id or `all`) |

`waitingNow` and `waitingMs.reply` count only when the user is the one to act. A crew member at its prompt is not; its idle time is in `idleMs`. `waitingFor` is `human`, `none` (idle, nothing owed) or `null`.

## Harness

See [harness.md](harness.md). `POST` requests with an `X-Ghostdev-Agent` header are refused (`harness.agent`); 403 `harness.disabled` without the file explorer.

| Endpoint | Query or body |
|---|---|
| `GET /harness`, `/harness/starters`, `/harness/trash`, `/harness/audit` | `project` |
| `GET /harness/file` | `project`, `path` |
| `POST /harness/file/save` | `{ project, path, content, hash, scope? }` |
| `POST /harness/item/create` | `{ project, kind, name, starter?, description?, scope? }`; `kind`: `skill`, `agent`, `command`, `rule` |
| `POST /harness/item/delete` | `{ project, path, hash?, scope? }` |
| `POST /harness/item/restore` | `{ project, id, scope? }` |
| `POST /harness/settings/patch` | `{ project, path, hash, ops, scope? }`; ops: `permission.add`, `permission.remove`, `permission.defaultMode`, `hook.add`, `hook.replace`, `hook.remove`, `hooks.disableAll`, `mcp.approval`, `mcp.set`, `mcp.remove` |

`scope: "user"` is required to write under `~/.claude`, which also needs `GHOSTDEV_HARNESS_USER_WRITE=true`.

## Agent routes

Used by the [`ghostdev` command](agent-cli.md). They need `X-Ghostdev-Agent: <token>`, work only from the same machine without forwarding headers, and are limited to the token's workspace and project.

| `GET` | `POST` |
|---|---|
| `/agent/status`, `/agent/peers` | |
| `/agent/tasks`, `/agent/tasks/get` | `/agent/tasks/add`, `/claim`, `/done`, `/block`, `/release` |
| `/agent/inbox` (`unread=1`, `peek=1`) | `/agent/inbox/read`, `/agent/msg/send` |
| `/agent/crew` | `/agent/crew/delegate`, `/spawn`, `/report`, `/say` |
| `/agent/checks`, `/agent/checks/run` | `/agent/checks/run` |

## Hooks

`POST /hooks/claude?s=SESSION` and `POST /hooks/statusline?s=SESSION` receive Claude Code's events and status line. They need the session's `X-Ghostdev-Hook` token and accept only direct requests from the same machine. They are configured by ghostdev and are not meant for other clients.
