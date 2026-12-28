# Security

ghostdev gives a browser a shell on the host, and Claude Code with whatever that user can do. Treat access to it like SSH access to that account.

Do not expose it to a network you do not trust without authentication and TLS in front of it.

## Defaults

- Docker publishes the port on `127.0.0.1` (`GHOSTDEV_HOST_ADDR`). The native install makes nginx listen on `127.0.0.1` (`--bind`).
- ttyd and the backend listen on `127.0.0.1` behind nginx.
- There is **no authentication** until you add it.
- The container runs as the unprivileged user `ghost` (uid 1000). The native install runs as the user given with `--user`. Do not use root.

## Exposing it

1. VPN or overlay network (WireGuard, Tailscale and similar). Nothing is public.
2. A reverse proxy with TLS and a login (SSO, forward auth or basic auth). See [reverse-proxy.md](reverse-proxy.md).
3. Built-in basic auth: `GHOSTDEV_BASIC_AUTH=user:password`. It covers the UI, the API and the terminal; only `/api/healthz` is open. Without TLS the password is sent in clear text. There is no rate limiting or lockout, so use a long random password. After changing it, run the installer again or recreate the container (`docker compose up -d`).

## What the app does to protect the browser session

- The terminal websocket is refused when the page's `Origin` does not match the `Host` header (`ttyd -O`, `GHOSTDEV_CHECK_ORIGIN`).
- Every state-changing API request needs the header `X-Ghostdev: 1`, and requests the browser marks as cross-site are refused.
- Only the first `?arg=` of a terminal URL is used, and it must be a valid session name.
- File paths are resolved, symlinks included, and must stay inside `GHOSTDEV_FILES_ROOT`.
- Files are served with `nosniff`. HTML, JavaScript and other text are sent as plain text, SVG is sandboxed, unknown types are downloads.
- "Download from URL" refuses loopback, link-local, unspecified, multicast and NAT64 addresses and the machine's own addresses, on each redirect. Private LAN addresses are **allowed**, so it can reach services on your network. Set `GHOSTDEV_FETCH_URL=false` to turn it off.
- nginx sends a same-origin Content Security Policy for the UI, `X-Frame-Options: SAMEORIGIN` and `Referrer-Policy: no-referrer`.

## Limits you should know

- **Anyone who passes authentication has a shell.** `GHOSTDEV_FILES_ROOT` and `GHOSTDEV_FILES_READONLY` restrict the file panel, not the terminal. They are not a sandbox.
- **Other local users.** The backend on port 9090 has no authentication, even when basic auth is set, and it can type into sessions. Any account on the same machine can reach it. Do not run the native install on a shared multi-user host.
- **No host name check.** nginx answers for any `Host`. A malicious web page could use DNS rebinding to reach an unauthenticated instance on localhost or your LAN. Turn on authentication if that matters to you.
- **Secrets are not hidden from the same user.** The Telegram token, basic auth password and Proxmox token are removed from the environment of terminal sessions and of Claude runs started by the bot, but processes of the same user can still read them from `/proc/<pid>/environ`. ttyd also receives the basic auth credential on its command line.
- **Outbound requests.** With `GHOSTDEV_SHOW_PUBLIC_IP=true` (default) the backend asks api.ipify.org for the public IP. The optional Telegram bridge sends messages, and screen excerpts, to Telegram.
- The Proxmox host stats provider does not verify the TLS certificate. See [host-stats.md](host-stats.md).

## Reporting

Please report vulnerabilities through a private security advisory on the GitHub repository, not a public issue.
