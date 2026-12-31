# Push notifications

ghostdev can wake a phone or a desktop when an agent asks for approval, asks a question or stops with an error, even with the tab closed. It uses standard Web Push: the server posts an encrypted message to the push service of the browser, and the browser hands it to the app's service worker, which shows the notification.

There is no account, no third-party SDK and no dependency. Encryption (RFC 8291, `aes128gcm`) and the server's identity (VAPID, RFC 8292) are implemented with `node:crypto` in `server/modules/push/`.

## Requirements

- **HTTPS, or `localhost`.** Browsers offer service workers and push only in a secure context. See [reverse-proxy.md](reverse-proxy.md). Over plain HTTP on a LAN address the switch is disabled and says so.
- **The server must reach the internet**, over HTTPS, to post to the push service: `fcm.googleapis.com` (Chrome, Edge, most Android browsers), `updates.push.services.mozilla.com` (Firefox), `web.push.apple.com` (Safari), `*.notify.windows.com` (older Edge). The phone does not need to reach the server for a push to arrive, only to open the app afterwards.
- **iPhone and iPad:** push works only for an app added to the Home Screen (iOS 16.4 or later). In a Safari tab the switch reports that push is not available.
- Push does not work in private or incognito windows.

## Turning it on

Settings → Notifications → **Push notifications on this device**. The browser asks for permission; after that **Send a test push** sends one to this device. Each browser or installed app is a device of its own and is turned on separately. Turning the switch off removes the subscription from the browser and from the server.

The switch reports why push is unavailable: no HTTPS, a browser without push, notifications blocked for the site, or push turned off on the server.

"Also notify when an agent finishes" applies to push too: without it only notices of level `attention` and `error` are pushed.

## What leaves the machine, and where it goes

Each push is one HTTPS `POST` from the ghostdev server to the endpoint URL the browser gave when it subscribed. That URL belongs to the browser vendor's push service (Google, Mozilla, Apple, Microsoft).

**The push service sees:**

- that this server sent a push to that subscription, when, and its size (padded to a multiple of 128 bytes);
- the server's IP address;
- the headers `TTL` (60 s for a test, 1 h for finished work, 4 h otherwise), `Urgency` (`high` or `normal`) and `Topic` (an opaque keyed hash that lets the service replace an undelivered push about the same session);
- the VAPID token: the origin of the push service itself, an expiry time and a contact URI (`GHOSTDEV_PUSH_SUBJECT`, by default the placeholder `mailto:push@ghostdev.invalid`), signed with the server's VAPID key, plus the public half of that key.

**The push service cannot read the message.** It is encrypted for the browser's own key pair; only that browser can decrypt it.

**The encrypted message contains only:**

| Field | Content |
|---|---|
| `kind` | The notice code, such as `session.approval`, `session.question`, `session.notice`, `session.error`, `session.finished`, or `summary`, `test` |
| `level` | `attention`, `error` or `info` |
| `name` | The workspace name, or the session name of a loose session |
| `session`, `workspaceId` | Which session to open when the notification is clicked |
| `id`, `ts`, `count` | The notice id, its time, and how many notices this push stands for |
| `lang` | The language the device asked for |

It never contains the notice's title or body, terminal output, prompts, file names, commands or secrets. The words of the notification ("Needs your approval") are in the service worker, not in the push. The notification is shown by the operating system, so the workspace name and the kind of notice are visible on a lock screen like any other notification.

Nothing is sent when no device is subscribed, and nothing else in ghostdev talks to the push services.

## What is stored

In `state.json` in the state directory (`~/.ghostdev`, directory mode 0700, file mode 0600):

- `mod:push:vapid`: the server's VAPID key pair, generated on first use. The private key never leaves the machine. If it is lost or replaced, every device has to subscribe again (the app does that by itself the next time the switch is turned on).
- `mod:push:subscriptions`: at most 20 devices, each with its endpoint URL, the browser's public key and authentication secret, its language and whether it wants finished work. Anyone who can read this file can send notifications to those devices until they unsubscribe, so treat it like the rest of the state directory.

## Behaviour

- **Grouping.** Notices are held for 1.5 s and merged per session (or workspace): one push with a `count` and the most urgent kind. After a push about a session, the next one about the same session waits until 15 s have passed and then reports only the latest state. More than four sessions at once become a single summary push.
- **Expired subscriptions.** A push service answering `404` or `410` means the subscription is gone; it is deleted.
- **Timeouts and retries.** Each request has 10 s. `429`, `5xx` and network errors are retried after 1 s and 5 s (or the service's `Retry-After`, capped at 30 s), then dropped. Other refusals are not retried. The test button does not retry.
- **Endpoint validation.** The endpoint comes from the page, so the server treats it as untrusted: it must be `https`, without credentials, at most 2048 characters, and it must not be, or resolve to, a loopback, link-local, unspecified, multicast or NAT64 address or one of this machine's own addresses (the same filter as "Download from URL"). The check runs again on every connection, and redirects are not followed.
- **The open page.** A page that is open keeps showing its own notifications; they use the same tag as the pushed one, so a notice is one notification, not two. A push is sent even when the session is on screen in some tab.
- **Clicking** a notification focuses the app's window and opens that session; if the app is closed it is opened on that session.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `GHOSTDEV_PUSH` | `true` | `false` turns push off: nothing is sent and devices cannot subscribe |
| `GHOSTDEV_PUSH_SUBJECT` | `mailto:push@ghostdev.invalid` | Contact URI in the VAPID token (`mailto:` or `https:`), where a push service could reach the operator. Some services may refuse a placeholder; set a real address if pushes are rejected with `403` |

## Limits

- Delivery is the push service's job and is best effort. A device that is off for longer than the TTL does not get the push.
- A push is sent whether or not the session is on someone's screen.
- Notifications are plain: no action buttons to approve from the notification.
- The API is in [api.md](api.md#push-notifications).
