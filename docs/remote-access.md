# Remote access

Open your ghostdev from a phone anywhere, without opening a port, a VPN or a reverse proxy. ghostdev keeps one outgoing connection to a **relay**, a small server that you host. The phone connects to the same relay and is paired by scanning a code. Everything between phone and computer is encrypted end to end.

It is off by default. There is no public relay: you need a server with a public address and a domain name.

> A paired phone can use everything in ghostdev, terminals included. Treat it like an SSH key. Version 1 has been tested with desktop Chromium imitating a phone, not yet with real phones ([what is not verified](adr/0002-remote-access-relay.md#10-not-verified)).

## 1. Put up a relay

You need a small server (the relay is one Node process), a name such as `relay.example.com` pointing to it, and ports 80 and 443. Make a token first; it decides which computers may use the relay:

```sh
openssl rand -hex 24
```

**With Docker.** Copy the `relay/` folder of this repository to the server:

```sh
cd relay
cp relay.env.example .env      # set RELAY_DOMAIN and RELAY_TOKENS
docker compose up -d
```

Caddy, included, obtains the certificate.

**With systemd.** Node.js 20 or newer; no packages to install:

```sh
sudo cp -r relay /opt/ghostdev-relay
sudo install -m 600 relay/relay.env.example /etc/ghostdev-relay.env    # set RELAY_TOKENS
sudo cp relay/ghostdev-relay.service.example /etc/systemd/system/ghostdev-relay.service
sudo systemctl enable --now ghostdev-relay
```

It listens on `127.0.0.1:8787`. Put your web server in front with HTTPS and websockets, keeping the `Host` header and adding the client to `X-Forwarded-For`. With Caddy: `caddy reverse-proxy --from relay.example.com --to 127.0.0.1:8787`.

Check it: `https://relay.example.com/healthz` answers `{"ok":true,"v":1}`.

## 2. Connect ghostdev

In `/etc/ghostdev.env` (native install) or `.env` (Docker):

```sh
GHOSTDEV_RELAY_URL=https://relay.example.com
GHOSTDEV_RELAY_TOKEN=the token
```

Restart: `sudo systemctl restart ghostdev-stats`, or `docker compose up -d`. **Settings, Remote access** then says "Connected to relay.example.com". Other variables: [configuration.md](configuration.md#remote-access).

Turn on the [built-in sign-in](configuration.md#built-in-sign-in) too if others can open ghostdev on your network: without it, whoever can open it can pair a phone.

## 3. Pair a phone

1. On the computer: Settings, Remote access and machines, **Remote access**, **Pair a phone**.
2. Scan the code with the phone's camera, open the link, give the phone a name and press **Pair**.

The code works once, for 10 minutes. The phone stays paired until you unpair it or it goes 30 days without connecting.

**As an app on iPhone or iPad:** the Home Screen app and Safari do not share storage. Copy the link on the pairing page, add that page to the Home Screen, open it from there, and paste the link. Do not press Pair in Safari first: the code works once.

Needs a browser with X25519 in WebCrypto: iOS 17, Chrome 133, Firefox 130, or newer. Private windows may not work.

## Unpair

- **A lost phone:** Settings, Remote access, **Unpair**. What it has open closes at once.
- **All of them:** "Sign out everywhere" or a new password, when the sign-in is on.
- **New keys** also changes this computer's own keys. Use it if somebody may have copied ghostdev's state folder.
- On the phone, signing out unpairs it.

Unpairing does not undo what was done before. If a phone was stolen unlocked, look for changes on the computer as you would after a stolen SSH key.

## What the relay can see

Addresses, times, sizes, and a random id for your computer. Not what you type, your files, or names. It writes nothing to disk, and holds nothing that would let someone into your computer.

**One exception matters:** the relay also serves the small page the phone opens. Whoever controls the relay could change that page and act as your phone. With your own relay that is you, so keep the server up to date. To use someone else's relay, put a copy of `relay/shell/` on another static https host, at the root of its own name, and set `GHOSTDEV_RELAY_PAGE_URL` to it. If that host sends a Content-Security-Policy, `connect-src` must allow `wss://` and the relay's name.

## Limits

<<<<<<< HEAD
- Folders cannot be allowed through the relay: do it on the computer, in Settings > Files > Allowed folders ([SECURITY.md](SECURITY.md#allowed-folders)).
=======
- Files of any size ghostdev allows go through, in pieces; see [files-drop.md](files-drop.md#limits).
>>>>>>> main-ghost-desarrollar-y-mejorar-ghost-dev-con-f
- No push notifications and no dev server previews through the relay.
- One computer per relay name in each browser; pairing another replaces it.
- After a cut of up to 2 minutes, terminals and requests go on where they were. After more, the app reconnects.
- 20 paired phones, 8 connected at once.

## If it does not work

| It says | |
|---|---|
| "refused this ghostdev" | The token is not in `RELAY_TOKENS`, or the proxy changes the `Host` header |
| "Connecting" and never connects | Is `/healthz` reachable from the computer? Does the proxy pass websockets? |
| On the phone, "not connected to the relay" | The computer is off, asleep or offline |
| On the phone, "does not recognise this phone" | The computer has new keys: pair again |

Design, protocol and threat model: [ADR 0002](adr/0002-remote-access-relay.md).
