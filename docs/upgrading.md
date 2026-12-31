# Upgrading from 1.x to 2.0

This page is about 2.0. To go on to 3.0, also read [upgrading-v2-to-v3.md](upgrading-v2-to-v3.md); the current installer does both steps in one run.

## Breaking changes

| Area | 1.x | 2.0 |
|---|---|---|
| Session state | `ended` | `shell` |
| Ending a session over HTTP | `GET /kill?s=` | `POST /sessions/kill` with `{ "s": "..." }` |
| State-changing API calls | no header | need `X-Ghostdev: 1` |
| Uploads | `POST /fs/upload` with base64 JSON, 256 MB | `PUT /fs/upload?path=&name=` with the raw body, 2048 MB by default |
| Basic auth | terminal (`/tty`) only | whole app, except `/api/healthz` |
| Terminal websocket | any origin | `Origin` must match `Host` (`GHOSTDEV_CHECK_ORIGIN`) |
| Native settings | written into the systemd units | `/etc/ghostdev.env` |
| Telegram with no permission mode set | Claude's configured default | `default` is passed explicitly |

Scripts that use the API need the first four changes. See [api.md](api.md).

**If you have a reverse proxy**, make sure it passes the original `Host` header including the port (`proxy_set_header Host $http_host;` in nginx), and allows large request bodies. See [reverse-proxy.md](reverse-proxy.md).

Saved tabs and the language choice in the browser carry over.

## Docker

Upgrading rebuilds the image and recreates the container, so **running sessions end**. Finish or note your work first.

```bash
cd ghostdev
git pull
docker compose build --pull --no-cache
docker compose up -d
```

`--no-cache` is also how you get a newer Claude Code: it does not update itself inside the image. Requires Compose 2.24 or newer.

### Old files in the home volume

1.x copied its tmux and bash settings into the home directory, which lives in the `ghostdev-home` volume. They take precedence over the new system-wide files (`/etc/tmux.conf`, `/etc/ghostdev/bashrc.sh`).

If you never edited `~/.tmux.conf`, remove it:

```bash
docker compose exec ghostdev rm /home/ghost/.tmux.conf
```

If you did, compare it with `config/tmux.conf` and keep only your own lines.

For bash, open `~/.bashrc` in a terminal tab, delete the block between `# >>> ghostdev shell tweaks >>>` and `# <<< ghostdev shell tweaks <<<`, and add:

```bash
. /etc/ghostdev/bashrc.sh
```

Then restart: `docker compose restart`.

## Native

```bash
cd ghostdev
git pull
sudo ./install/install.sh --dry-run     # review
sudo ./install/install.sh
```

The installer:

- reads user, address, port, label and basic auth from your 1.x units and nginx site, and writes settings to `/etc/ghostdev.env`;
- makes the app files owned by root;
- replaces `~/.tmux.conf`, the block in `~/.bashrc` and the nginx site only if you never changed them. Otherwise it writes the new version next to the file (`*.ghostdev-new`, or points to the snippet) and warns;
- backs up what it replaces to `/var/backups/ghostdev/<timestamp>/`;
- restarts the services. The tmux server and its sessions keep running.

**If it warned about your nginx site**, merge `ghostdev.conf.ghostdev-new` now. Until you do, basic auth does not cover `/api/`, and the terminal may not connect.

It refuses to replace a `ttyd.service` that ghostdev did not create, unless you pass `--force`.

## Telegram

The native installer updates the bot when it is already configured. New in 2.0: `/sessions`, `/peek`, attachments and optional notifications. In allowlisted groups, only allowlisted senders can run commands. If you relied on a permission mode set in your Claude settings, set `GHOSTDEV_TELEGRAM_PERMISSION_MODE`. See [telegram-bridge.md](telegram-bridge.md).
