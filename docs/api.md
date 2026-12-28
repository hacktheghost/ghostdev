# HTTP API

The backend listens on `127.0.0.1:9090`. Through nginx it is under `/api/`, so `/sessions` below is `http://127.0.0.1:7680/api/sessions`. It is the interface between the frontend, the backend and the Telegram bot, and may change between major versions.

It has no authentication of its own; see [SECURITY.md](SECURITY.md).

## Conventions

- Responses are JSON, except file contents. Errors are `{ "error": "message" }`.
- Every request that is not `GET` or `HEAD` needs the header `X-Ghostdev: 1`.
- Requests with `Sec-Fetch-Site: cross-site` are refused.
- Request bodies are JSON objects, up to 64 KB (`/fs/save`: 8 MB; `/fs/upload`: raw bytes).
- Session names match `^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$`.

| Status | Meaning |
|---|---|
| 400 | Invalid input, or a failed URL fetch |
| 403 | Missing header, cross-site, explorer disabled or read-only, path outside the root, broken symlink, permission denied |
| 404 | Unknown route, path or session |
| 405 | Wrong method (see the `Allow` header) |
| 409 | Target already exists |
| 413 | Body or file too large |
| 416 | Unsatisfiable range |
| 500 | Internal error, or tmux unavailable |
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

`{ "ok": true, "version": "2.0.0" }`. Not covered by basic auth.

### GET /stats

```
{
  "label": "devbox",
  "version": "2.0.0",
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
  "since": 0 }                          // epoch ms of the last state change
```

See [claude-status.md](claude-status.md).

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
