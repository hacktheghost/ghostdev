# Reverse proxy

ghostdev speaks plain HTTP on `127.0.0.1:7680`. To use it from elsewhere, put a proxy in front that:

1. terminates TLS,
2. requires a login,
3. forwards websocket upgrades (the terminal is under `/tty`),
4. **passes the original `Host` header unchanged, including a non-default port.** ttyd compares it with the browser's `Origin`. If they differ, the page loads but the terminals do not connect.

Serve it at the root of its own host name; the examples assume `term.example.com`.

## Caddy

```caddy
term.example.com {
    basic_auth {
        # hash with: caddy hash-password
        youruser $2a$14$replace-with-your-bcrypt-hash
    }
    reverse_proxy 127.0.0.1:7680
}
```

Caddy gets a certificate on its own, keeps `Host` and forwards websockets.

## nginx

```nginx
server {
    listen 443 ssl;
    server_name term.example.com;
    ssl_certificate     /etc/letsencrypt/live/term.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/term.example.com/privkey.pem;

    auth_basic           "ghostdev";
    auth_basic_user_file /etc/nginx/.htpasswd;

    location / {
        proxy_pass http://127.0.0.1:7680;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;          # not $host: keeps the port
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        client_max_body_size 0;                    # the backend enforces the upload limit
        proxy_request_buffering off;               # stream uploads
        proxy_read_timeout 86400s;                 # idle terminals
        proxy_send_timeout 3600s;                  # large uploads
    }
}
```

Without the upload settings, nginx rejects files over 1 MB.

## Single sign-on

With Authentik, Authelia, oauth2-proxy or Cloudflare Access, protect the whole host name. Everything, including the websocket and the API, is on one origin, so one rule covers it. Follow your provider's forward-auth instructions, and check that:

- the original `Host` still reaches ghostdev,
- websockets are forwarded,
- request body limits and timeouts allow your uploads. CDNs and tunnels may impose their own limits.

[Share links](artifacts.md#share-links) of artifacts, if you turn them on, meet the provider's login too. To let people without an account open them, exempt exactly the path `/api/artifacts/page/`.

Notifications and clipboard access in the browser only work over HTTPS (or on `localhost`).

## Other machines

Another ghostdev that uses this one ([machines.md](machines.md)) connects to `/api/peer/`. It cannot fill in a login page, so exempt that prefix, **and only that one**, from the proxy's login. ghostdev checks a token of its own on every request there, and answers `404` while nobody is let in. The proxy must forward websockets and must not buffer.

- **Authentik:** in the proxy provider, "Unauthenticated Paths": `^/api/peer/`. With forward auth for a whole domain the expression is matched against the full address: `^https://term\.example\.com/api/peer/`.
- **nginx** with `auth_basic` or `auth_request`: a `location ^~ /api/peer/` with `auth_basic off; auth_request off;` and everything else as in `location /`, headers included, since a location that sets one inherits none.
- **Caddy:** `basic_auth` with a matcher, `@login not path /api/peer/*`.

These follow each product's documentation and have not been run. ghostdev's own basic auth already leaves the prefix out.

## Live updates

The app receives updates from `/api/events` (server-sent events). The server asks proxies not to buffer it (`X-Accel-Buffering: no`). If the app only updates every few seconds, check that your proxy does not buffer or time out that request.

## Panels of plugins

The page of a [plugin's panel](plugins.md) is `/api/plugins/page`. ghostdev sends it with a policy that lets it run its own script in a sandbox and reach nothing. A `Content-Security-Policy` that your proxy adds applies as well: one that forbids inline scripts, or has `sandbox` without `allow-scripts`, leaves the panel empty. Leave that path out of it, or send `frame-ancestors 'self'; sandbox allow-scripts` there. An nginx site made by an earlier ghostdev has the stricter rule for all of `/api`: run the installer again.

## Previews

The optional [preview proxy](workspaces.md#preview) listens on its own port and **must be published as a separate origin**, preferably its own host name. Never mount it under a path of the app's host name: the programs it serves could then control your terminals. It needs the same login as the app.

```caddy
preview.example.com {
    basic_auth {
        youruser $2a$14$replace-with-your-bcrypt-hash
    }
    reverse_proxy 127.0.0.1:7690
}
```

`7690` is the port given with `--preview-port` (or the Docker preview port). With nginx, use a second `server` block with the same `proxy_pass`, `Host`, `Upgrade` and `Connection` settings as above. Set `--preview-origin https://preview.example.com` and `--public-origin https://term.example.com` so the server can refuse an overlap. The preview proxy removes `Authorization` and common identity headers before the request reaches the dev server.

## Proxy on another machine

Bind nginx to the network address and name the proxy as the only client: `sudo ./install/install.sh --bind 192.0.2.5 --allow 192.0.2.10`. The hop between them is plain HTTP, so use a trusted network.

## If the terminal stays blank or keeps reconnecting

Check the `Host` header first. `GHOSTDEV_CHECK_ORIGIN=false` confirms whether that is the cause, but it lets any web page open the terminal websocket, so fix the proxy and turn the check back on.
