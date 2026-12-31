# File explorer

The folder button (or `Alt`+`E`) opens a panel next to the terminal. Drag its edge to resize it.

## What it does

- Browse with breadcrumbs, filter by name, sort by name, size or date, show or hide dotfiles.
- Create files and folders, rename, delete (with confirmation; folders are removed with their contents, and there is no trash).
- Move by dragging an item onto a folder or a breadcrumb (mouse only).
- Upload with the button, by dropping files or folders on the panel (or on a folder in it), or by pasting an image while the panel has focus. Uploads show progress and can be cancelled. An existing name is not overwritten: the new file gets `-1`, `-2`, and so on.
- Download a file, or fetch one from a URL into the current folder.
- Preview images. Edit text files; `Ctrl`/`Cmd`+`S` saves, and closing with unsaved changes asks first.
- From an item's menu: copy its path, type the path into the active terminal, or `cd` into a folder (only when the active tab is at a shell, not inside Claude).
- In the desktop application: **Show in folder** opens the system's file manager with the item selected (on Linux, the folder it is in).

The editor opens UTF-8 text up to 2 MB and keeps CRLF line endings. Larger or binary files are offered as downloads.

## Limits

| What | Limit |
|---|---|
| Upload size | `GHOSTDEV_MAX_UPLOAD_MB`, default 2048 |
| Download from URL | 4 GB, 30 minutes, 5 redirects, `http` and `https` only |
| Save from the editor | 2 MB files (the API accepts request bodies up to 8 MB) |

A reverse proxy in front needs matching body size and timeout settings; see [reverse-proxy.md](reverse-proxy.md).

## Scope

The panel is confined to `GHOSTDEV_FILES_ROOT` (default: the home of the user running ghostdev). Paths are checked after resolving symlinks. A symlink that points outside is listed but cannot be opened.

More folders can be allowed, with `GHOSTDEV_EXTRA_ROOTS` or in **Settings > Files > Allowed folders** ([SECURITY.md](SECURITY.md#allowed-folders)). **All files** then has a list to choose which one to browse.

This confines the panel only. The terminal has the same user's full access.

"Download from URL" refuses loopback, link-local and the machine's own addresses but allows other private addresses on your network. See [SECURITY.md](SECURITY.md).

| Variable | Default | Effect |
|---|---|---|
| `GHOSTDEV_FILES_ENABLED` | `true` | `false` hides the button and disables `/api/fs/*` |
| `GHOSTDEV_FILES_ROOT` | user's home | Directory the panel is confined to |
| `GHOSTDEV_EXTRA_ROOTS` | none | More folders the panel may use, separated by `:` (`;` on Windows) |
| `GHOSTDEV_FILES_READONLY` | `false` | `true` allows browsing and downloading only |
| `GHOSTDEV_MAX_UPLOAD_MB` | `2048` | Largest upload |
| `GHOSTDEV_FETCH_URL` | `true` | `false` disables "Download from URL" |

The endpoints are described in [api.md](api.md).
