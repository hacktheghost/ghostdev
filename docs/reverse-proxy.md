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

Notifications and clipboard access in the browser only work over HTTPS (or on `localhost`).

## If the terminal stays blank or keeps reconnecting

Check the `Host` header first. `GHOSTDEV_CHECK_ORIGIN=false` confirms whether that is the cause, but it lets any web page open the terminal websocket, so fix the proxy and turn the check back on.
