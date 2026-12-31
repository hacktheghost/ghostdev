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

This alone keeps strangers out; everybody the provider lets in is the same person to ghostdev, with everything. To tell people apart, with [roles](sharing.md), go on:

## Sign-in by the proxy

With `GHOSTDEV_AUTH=proxy` ghostdev takes the user name from a header the proxy sets after its own login. The Owner is the user name you configure; other people are those the Owner added.

### What it relies on

A request header is only text, and anybody can send one. A user name counts when **all** of this is true:

1. **The address.** The request comes from an address in `GHOSTDEV_TRUSTED_PROXIES`. ghostdev's nginx looks at the address of the connection and removes the name and the secret from everybody else; the server looks at the address nginx saw.
2. **The secret.** It carries `X-Ghostdev-Proxy-Secret`, once, with the value only your proxy and ghostdev have.
3. **The name.** The header with the user name is there once and holds a valid name.

Otherwise the answer is `401`. The address alone would not be enough: containers of one Docker host, or programs behind the same NAT, can share it. The server refuses to start without an owner or a secret, or with a range of addresses that is nearly everybody; the installer also refuses without the address of the proxy, and when the nginx site has local changes that would let a client name itself.

**What you have to get right**, because ghostdev cannot see it:

- **Your proxy must set both headers itself, on every request it passes on**, from the answer of the identity provider. If it lets the client's own `X-authentik-username` through on some path, that client is whoever it says: your proxy adds the secret to it.
- **Whoever can choose or change user names at the provider chooses who is the Owner.** Turn off open registration with a free choice of name, and changing one's own name, or use a header with an id that never changes: Authentik sends `X-authentik-uid`. Names are compared exactly, capitals included.
- **The hop from your proxy to ghostdev is plain HTTP.** Somebody who can read it has the secret, and somebody with the secret and the proxy's address is anybody they like. Keep it on a trusted network.
- **An Editor can read the secret**: they have a shell as ghostdev's user. Editors can become the Owner in any mode; see [sharing.md](sharing.md).

### Authentik and nginx-proxy-manager, step by step

Three machines in the example: the proxy `192.0.2.10`, Authentik `http://192.0.2.30:9000`, ghostdev `192.0.2.5:8080`, published as `term.example.com`. Do it in this order: between steps 2 and 4 nobody gets in, and nobody gets in who should not.

1. **Authentik.** Make a proxy provider of the type "Forward auth (single application)" with the external host `https://term.example.com`, an application for it, and assign it to the embedded outpost. Bind the application to the people who may use it. Look up your own user name.
2. **ghostdev.** On its server:

   ```bash
   sudo ./install/install.sh --bind 192.0.2.5 --allow 192.0.2.10 \
     --auth proxy --sso-owner YOUR-USER-NAME --sso-proxy 192.0.2.10 \
     --sso-logout-url /outpost.goauthentik.io/sign_out
   sudo grep GHOSTDEV_AUTH_PROXY_SECRET /etc/ghostdev.env
   ```

   The first run makes the secret; later runs keep it. `--allow` is optional and closes the port to everybody but the proxy. For another header, `--sso-header Remote-User`.
3. **nginx-proxy-manager.** Edit the proxy host `term.example.com`: forward to `http://192.0.2.5:8080`, "Websockets Support" on, and in the "Advanced" tab, with your secret in the marked line:

   ```nginx
   proxy_buffers 8 16k;
   proxy_buffer_size 32k;
   port_in_redirect off;

   location / {
       proxy_pass $forward_scheme://$server:$port;
       proxy_http_version 1.1;
       proxy_set_header Host $http_host;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection "upgrade";
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
       client_max_body_size 0;
       proxy_request_buffering off;
       proxy_read_timeout 86400s;
       proxy_send_timeout 3600s;

       auth_request /outpost.goauthentik.io/auth/nginx;
       error_page 401 = @goauthentik_proxy_signin;
       auth_request_set $auth_cookie $upstream_http_set_cookie;
       add_header Set-Cookie $auth_cookie;

       # Who it is, from Authentik's answer and never from the browser; and the proof it was us.
       auth_request_set $authentik_username $upstream_http_x_authentik_username;
       proxy_set_header X-authentik-username $authentik_username;
       proxy_set_header X-Ghostdev-Proxy-Secret "PUT-THE-SECRET-HERE";
   }

   location /outpost.goauthentik.io {
       proxy_pass http://192.0.2.30:9000/outpost.goauthentik.io;
       proxy_set_header Host $host;
       proxy_set_header X-Original-URL $scheme://$http_host$request_uri;
       add_header Set-Cookie $auth_cookie;
       auth_request_set $auth_cookie $upstream_http_set_cookie;
       proxy_pass_request_body off;
       proxy_set_header Content-Length "";
   }

   location @goauthentik_proxy_signin {
       internal;
       add_header Set-Cookie $auth_cookie;
       return 302 /outpost.goauthentik.io/start?rd=$scheme://$http_host$request_uri;
   }
   ```

   The Authentik part follows its documentation for nginx-proxy-manager; compare it with the one your version of Authentik shows next to the provider. The three lines under "Who it is" are what ghostdev needs. With them in `location /`, a custom location you add in the interface has neither the login nor the headers: do not add one.
4. **Try it.** Open `https://term.example.com`: Settings shows your name and "Owner". `ghostdev auth status` on the server says the mode and the owner. Then try to get in without the proxy, from another computer; it must be refused:

   ```bash
   curl -i -H 'X-authentik-username: YOUR-USER-NAME' http://192.0.2.5:8080/api/sessions     # 401, or 403 with --allow
   ```

   And through the proxy with a forged name while signed in as somebody else: the page must still show who you are.
5. **Other people.** Settings, People, Add someone: their Authentik user name, a role and projects. Whoever you have not added gets a page that says so. With `--sso-new-users viewer` they are added when they first come, as Viewer without projects, up to 50 people, except a name that differs from a known one only in capitals.

If nobody gets in, `journalctl -u ghostdev-stats` says why a name was ignored: the address it came from, or the secret. Nothing there means that no name arrived: look at the proxy, and at whether the address in `--sso-proxy` is the one it connects from. To go back: `sudo ./install/install.sh --auth off`; the nginx site is then what it was.

**Docker.** `GHOSTDEV_AUTH=proxy` with the variables in [configuration.md](configuration.md#sign-in-by-a-reverse-proxy), then `docker compose up -d`. The address nginx sees may be the one of Docker's network and not the proxy's; the access log of nginx says which. All clients may then share it, so the secret is what protects you; publish the port only where the proxy reaches it (`GHOSTDEV_HOST_ADDR`).

**Other providers.** Anything that puts the user name in a header works: Authelia and oauth2-proxy (`Remote-User`, `X-Forwarded-User`, `X-Auth-Request-User`), Traefik or Caddy with forward auth. The proxy has to set the header itself and add the secret. In Caddy, inside `reverse_proxy`: `header_up X-Ghostdev-Proxy-Secret "…"`.

### What each path does in this mode

| | |
|---|---|
| The interface, the API, uploads and downloads | Need the name on every request |
| Live updates (`/api/events`) | The name when it connects. The server ends it when the person is removed, changed or signed out by the Owner |
| The Owner's terminal (`/tty`, websocket included) | nginx asks the server (`/auth/check`), with the name; only the Owner passes. ttyd never sees the name or the secret |
| Other people's terminals (`/api/shared/tty`) | As in [sharing.md](sharing.md#how-it-is-enforced): a ticket that works once, plus the name on the websocket's own request |
| Previews | Opened with a ticket the API gives to a signed-in Owner or Editor. The previewed program never sees the name or the secret |
| `/api/peer/`, `/api/artifacts/page/` | Never signed in by the header, because your proxy may leave them open. They have [secrets of their own](SECURITY.md#what-needs-a-session-and-what-does-not) |
| Agents, hooks, webhooks | Ignore the header; each has its own secret |
| Paired phones, other machines | Act as the Owner with their own keys, as in the other modes. Only the Owner can pair one |
| `ghostdev` and the Telegram bridge on the server | The local token, only from the machine itself |

ghostdev sets **no cookie** for people here: every request carries the name already, and a cookie would go on working after the provider ended the login. In its place the server remembers in memory who is there, for lists such as "signed in" and to end what is open; that lapses 30 minutes after the last request. The header `X-Ghostdev: 1` on changes is still required, so another web site cannot use the browser's login.

**Sign out** leads to `GHOSTDEV_AUTH_PROXY_LOGOUT_URL`. Without it there is no such button: the next request would carry the name again. "Sign out" for another person in People closes what they have open, and they can come back; to keep somebody out, remove them, or end their account at the provider.

### Ways around it, and what stops them

| Attempt | |
|---|---|
| Send the header to ghostdev's nginx directly | Removed: not the address of the proxy |
| The same from the proxy's address, or from a program on the server | No secret: 401 |
| Add `X-Forwarded-For: <address of the proxy>` | Only the entry nginx itself added counts |
| Send the header twice, or with `_` for `-` | Two are refused; nginx drops names with underscores |
| Write the path so that the proxy sees an open one and ghostdev another (`/api/peer/../sessions`, `%2e`, `//`) | nginx passes no name on such addresses |
| An old or edited nginx site | Without the lines the server gets no name and refuses; the installer refuses to go on |
| A `real_ip` rule in nginx | The connection's own address is what counts there. The server may then see another address than the proxy's and refuse: remove the rule for this site |
| A look-alike name (`Ada`, `ada`) | Exact names only; look-alikes are not added by themselves |
| **The proxy passes the client's header on, on any path** | **Not stopped.** Step 4 tests it |
| **Somebody becomes the Owner's name at the provider** | **Not stopped.** See above |
| **Reading the secret** on the wire, in the proxy's settings, or as an Editor | **Not stopped.** It still needs the proxy's address. To change it, put another value in both places and restart the server |
| **A terminal that was open when the login ended** | **The Owner's stays open** until its page closes, as with a password |

[Share links](artifacts.md#share-links) of artifacts, if you turn them on, meet the provider's login too. To let people without an account open them, exempt exactly the path `/api/artifacts/page/`.

Notifications and clipboard access in the browser only work over HTTPS (or on `localhost`).

## Other machines

Another ghostdev that uses this one ([machines.md](machines.md)) connects to `/api/peer/`. It cannot fill in a login page, so exempt that prefix, **and only that one**, from the proxy's login. ghostdev checks a token of its own on every request there, and answers `404` while nobody is let in. The proxy must forward websockets and must not buffer.

- **Authentik:** in the proxy provider, "Unauthenticated Paths": `^/api/peer/`. With forward auth for a whole domain the expression is matched against the full address: `^https://term\.example\.com/api/peer/`.
- **nginx** with `auth_basic` or `auth_request`: a `location ^~ /api/peer/` with `auth_basic off; auth_request off;` and everything else as in `location /`, headers included, since a location that sets one inherits none.
- **Caddy:** `basic_auth` with a matcher, `@login not path /api/peer/*`.

These follow each product's documentation and have not been run. ghostdev's own basic auth already leaves the prefix out.

## Updates of desktop applications

Only with `GHOSTDEV_UPDATES_DIR`: `/updates/` is read by desktop applications, which have no account. Behind an identity proxy it needs an exception from sign-in, for that path and no other. See [desktop-updates.md](desktop-updates.md#served-by-ghostdev).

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
