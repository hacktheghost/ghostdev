# Upgrading from 2.0 to 3.0

3.0.0 is not released yet. Coming from 1.x, read [upgrading.md](upgrading.md) too.

## What changes

| Area | 2.0 | 3.0 |
|---|---|---|
| Node.js | 18 or newer | **20 or newer** |
| Packages | | also needs `git` and `bash` |
| Backend source | `stats/server.js` | `server/index.js` |
| Installed backend | `/opt/ghostdev-stats/` | `/opt/ghostdev-server/` |
| New programs | | `/usr/local/bin/ghostdev`, `/usr/local/bin/ghostdev-statusline`, `/usr/local/share/ghostdev/skill/` |
| State | none on disk for the backend | `~/.ghostdev` of the session user (mode 0700) |
| Service names | `ghostdev-stats`, `ttyd`, `ghostdev-telegram` | unchanged |
| systemd hardening | | weaker on `ghostdev-stats`; see [SECURITY.md](SECURITY.md#systemd-units-native-install) |
| Session names starting with `gw-` | ordinary | reserved for workspaces: a tab only attaches to an existing one |

The 2.0 API routes are still there; responses gained fields. See [api.md](api.md). Scripts that relied on the backend running with `NoNewPrivileges` or restricted address families should read the security page.

## Native

```bash
cd ghostdev
git pull
sudo ./install/install.sh --dry-run     # review
sudo ./install/install.sh
```

Check first that `node --version` in `/usr/bin` or `/usr/local/bin` is 20 or newer. The installer remembers your earlier options. It:

- installs missing packages;
- keeps `/etc/ghostdev.env` and `/etc/ghostdev-telegram.env`;
- copies the server to `/opt/ghostdev-server/` and removes `server.js` and `package.json` from `/opt/ghostdev-stats/` (other files you put there are kept, with a warning);
- installs the new UI and removes the old `app.js`, `files.js`, `i18n.js` and `ui.js`;
- creates the state directory;
- replaces the systemd units (put your own changes in `systemctl edit` overrides);
- replaces the nginx site only if you never changed it, otherwise writes `*.ghostdev-new` next to it;
- leaves `~/.tmux.conf` and the block in `~/.bashrc` alone if you edited them;
- backs up what it replaces or removes to `/var/backups/ghostdev/<timestamp>/`;
- restarts the services and reports any tmux session that disappeared.

**If it warned about your nginx site, merge the new one.** The old site lets browsers cache scripts for seven days, and 3.0 has many script files that must be revalidated; it also lacks the unbuffered `/api/events` location.

New optional flags: `--allow`, `--no-allow`, `--preview-port`, `--preview-origin`, `--no-preview`, `--public-origin`. See [configuration.md](configuration.md#installer-options).

## What survives

- Running tmux sessions, and what runs in them. They appear under "Sessions". Claude Code started before the upgrade has no hooks, so its state is still read from the screen.
- Settings, basic auth, the bot's state and your dotfiles.
- In the browser: saved tabs move to the "Sessions" layout, and the language choice is kept.

Reload open browser tabs after the upgrade.

## Docker

The 3.0 image has not been built or tested yet. Upgrading recreates the container, so **running sessions end**.

```bash
cd ghostdev
git pull
docker compose build --pull --no-cache
docker compose up -d
```

- The build needs BuildKit.
- A second volume, `ghostdev-state`, is mounted at `/home/ghost/.ghostdev`.
- Compose now also publishes port 7690 (previews) on `GHOSTDEV_HOST_ADDR`. Nothing answers there until `GHOSTDEV_PREVIEW_ORIGIN` is set. If the port is taken, set `GHOSTDEV_PREVIEW_HOST_PORT`.

## Rolling back

This procedure follows from the installer's code; it has not been tried end to end. There is no `v2.0.0` tag, so use the 2.0.0 commit (`git log --oneline main` shows it: "ghostdev 2.0.0", `0bb8e89`).

```bash
sudo ./install/install.sh --uninstall      # run from the 3.0 checkout
git checkout 0bb8e89
sudo ./install/install.sh --user youruser  # repeat --port, --bind, --label as before
```

- Uninstalling keeps `/etc/ghostdev.env`, the Telegram settings, dotfiles, the state directory and backups, and does not stop tmux. It removes `/etc/ghostdev/`, so **the installer forgets your options**: pass them again.
- **2.0 has no `--allow`.** If you used it with a non-localhost `--bind`, restrict access with a firewall or bind to `127.0.0.1` before installing 2.0.
- Edits you had made to the nginx site are in `/var/backups/ghostdev/`.
- Workspace sessions (`gw-...`) show up in 2.0 as ordinary sessions. Worktrees and branches stay (`git worktree list` in each project). Checkpoint refs stay; list them with `git for-each-ref refs/ghostdev`.
- `~/.ghostdev` is ignored by 2.0 and used again if you upgrade later. Delete it if you will not.

Docker: `git checkout 0bb8e89`, then build and `up -d` as above. The `ghostdev-state` volume is left unused.
