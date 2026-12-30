# ADR 0002: Remote access through a relay

| | |
|---|---|
| Status | Accepted, version 1 built |
| Date | 2026-12-29 |
| Code | `relay/` (relay and phone page), `server/modules/relay.js`, `server/modules/relay/`, `web/js/settings/relay.js` |
| For users | [remote-access.md](../remote-access.md) |

ghostdev listens on the machine it runs on. Reaching it from a phone used to need a VPN or a reverse proxy with a login. This adds a third way: ghostdev keeps one outbound websocket to a small relay, a phone is paired by scanning a QR code, and the two talk through the relay, which cannot read or alter what passes.

Limits set beforehand: no runtime dependencies on either side, no third-party service or account, off by default, a relay anybody can host.

## 1. Threat model

What is protected is a shell on the user's computer.

| Attacker | Can | Must not be able to | Answer |
|---|---|---|---|
| Relay operator, passive, or a copy of the relay's disk and memory | See metadata (section 8) | Read traffic, learn a key, get into a computer | End-to-end encryption; the relay has no key and writes nothing to disk |
| Relay operator, active on frames | Drop, delay, cut | Alter, repeat, reorder, invent, pretend to be either end | Noise handshake with both keys pinned; authenticated frames with implicit counters |
| Relay operator, active on **the page it serves** | **Serve changed JavaScript, which then acts as the phone** | | **Not solved by cryptography.** Section 2 |
| Network attacker | What TLS leaves visible | The above | TLS outside, the same encryption inside |
| Someone who photographs the QR code | Pair, if first and within 10 minutes | Use it later or twice | One use, 10 minutes, one code at a time; a notice and the device list show who paired |
| Stolen phone, unlocked | Everything the owner could | Go on after it is unpaired | Unpair on the computer: live connections close at once |
| Stolen phone storage | The browser refuses to export the key to scripts; it is still on the disk | | Phone encryption, and unpairing |
| Stolen ghostdev state folder | Pretend to be the computer; it does not contain phones' private keys | Read recorded traffic (fresh keys per connection) | "New keys" |
| Replay of recorded traffic | Send it again | Cause any action | Fresh keys per connection; the computer acts only after a message under them |
| Downgrade | | Choose something weaker | One suite, no negotiation; the version is mixed into the handshake |

Not defended: a compromised computer or phone, someone with a terminal (a paired phone has terminals, so it can do anything the ghostdev user can), and a relay that refuses to work.

## 2. Options

**(a) The relay serves a small fixed page; the app itself comes through the tunnel.** A page plus service worker holds the connection. HTML, scripts, API, events and websockets all come from the user's computer.
**(b) The relay serves the whole app as static files; only the API is encrypted.**
**(c) The relay forwards TCP; TLS ends on the user's computer,** which has a certificate for a name of its own, and the relay routes by SNI.

| | (a) small page | (b) whole app | (c) TLS passthrough |
|---|---|---|---|
| Passive relay, stolen relay | Safe | Safe | Safe |
| Relay serves changed JavaScript | Possible, a small page that changes rarely and can be hosted elsewhere | Possible, a large app that changes with every release | No JavaScript from the relay |
| Other ways in for the operator | | | If it controls the name or receives its port 80/443 it can obtain a certificate. Closing that needs the user's own domain and CAA records limited to their ACME account and DNS validation |
| Set-up | A relay | A relay | A domain, wildcard DNS, an ACME client and its credentials on the user's computer |
| Versions of app and server | Always the same | Drift apart | Always the same |
| Code | Largest: handshake, streams, service worker | Handshake, streams | Smallest |
| Who gets in | A key per phone | A key per phone | Needs client certificates or a login |
| iOS | Service worker needed; Home Screen app and Safari have separate storage | The same | No limits; Web Push works |

**Chosen: (a), with the page separable from the relay.** By default the relay serves it. `GHOSTDEV_RELAY_PAGE_URL` names another https address with a copy of `relay/shell/`, and then the relay has no part in the code the phone runs.

What this does and does not give:

- **You run the relay:** its operator is you. Someone who breaks into that server cannot use what is stored there, but can change the page and wait for a phone to load it.
- **Someone else runs the relay:** host the page elsewhere, or trust them not to change it. The settings screen says so and names the host.
- The service worker keeps the page in its cache, so an ordinary visit does not run what the relay serves at that moment. This is not a defence: browsers update service workers on their own.
- Keys are not extractable, so changed JavaScript can use a phone's key while it runs but not carry it away.

(c) is the better answer for someone who already has a domain and is comfortable with DNS validation. That person can also run a reverse proxy today ([reverse-proxy.md](../reverse-proxy.md)), so it was not built.

## 3. Cryptography

[Noise](https://noiseprotocol.org/noise.html), suite `25519_AESGCM_SHA256`: what both `node:crypto` and WebCrypto offer natively. The phone starts.

| | Pattern | Why |
|---|---|---|
| Pairing | `IKpsk1` | The QR code gives the computer's public key and a one-time secret; the phone's key travels encrypted |
| Connecting | `IK` | Both keys are known; one round trip |

- Prologue: `ghostdev-relay/1\n{pair|connect}\n{machine id}`. A message for another purpose, computer or version does not decrypt.
- Each connection has fresh ephemeral keys. Counters are implicit, so a frame that is dropped, repeated, reordered or altered fails to decrypt and ends the connection.
- The first message of `IK` can be recorded and sent again. The computer answers it but does nothing until the first message under the final keys (`HELLO`) decrypts, which a replay cannot produce.
- Both implementations are checked against published vectors.

**Identity of the computer:** an X25519 key for the handshake and an Ed25519 key for the relay, in the state folder. The machine id is the first 16 bytes of SHA-256 of the Ed25519 public key: random to the relay, and only the holder of the key can register it.

## 4. Relay protocol

Two websocket endpoints. Everything after the first messages is binary and opaque to the relay.

```
computer -> /v1/machine   relay:    {t:"challenge", v:1, nonce}
                          computer: {t:"register", v:1, key, host, sig, token}
                          relay:    {t:"registered", id}
                          then      [kind u8][phone u32][payload]   1 OPEN, 2 DATA, 3 CLOSE
phone    -> /v1/phone     phone:    {v:1, machine}
                          relay:    {t:"open"}
                          then      payloads
```

`sig` is Ed25519 over `ghostdev-relay-register-v1\n{host}\n{nonce}`; naming the host stops one relay from passing a challenge of another. Registering again replaces the old connection.

| Close code | |
|---|---|
| 4000 | The computer closed it |
| 4400, 4426 | Bad request; another protocol version |
| 4401, 4403 | Token refused; signature refused |
| 4404, 4410 | The computer is not connected; it disconnected or reconnected |
| 4408, 4413, 4429 | Timeout; too slow; too many |

Between phone and computer the first byte says what follows: `01` connect, `02` pair, `03` accept, `10` encrypted message, `7f` refused with a hint. A refusal is not authenticated, so a phone never forgets its pairing because of one. It does so only when told under the computer's key.

## 5. Inside the encryption

One connection carries many streams (`mux.mjs`, the same file on both ends).

| Frames | |
|---|---|
| `HELLO` 1, `WELCOME` 2, `ACK` 3, `PING` 4, `PONG` 5, `BYE` 6 | About the connection. Not counted |
| `OPEN` 10, `HEAD` 11, `DATA` 12, `END` 13, `RESET` 14, `WINDOW` 15 (hex) | About streams. Counted, and kept until acknowledged |

- **HTTP and events:** `OPEN` has method, path and headers; `HEAD` the status and headers; `DATA` the bodies. An event stream is a response that does not end.
- **Websockets:** the same frames; flags on `DATA` mark the end of a message and text.
- **Flow control:** 32 KB per frame and 256 KB of credit per stream, returned as the reader consumes. Of a session, 256 KB may be unacknowledged before ordinary responses wait and 1 MB for terminals and events, so a download does not hold up typing. 256 streams at once.
- **Resuming:** the computer keeps a session for 2 minutes after a cut. The phone makes a new handshake and names the session and the last frame it received; each side sends again what the other lacks. Terminals and requests go on without noticing. After that time streams end and the app reconnects as it would after a server restart.
- **Versions:** the version is in the relay messages, the prologue and `HELLO`. Another version is refused with its own message. There is no fallback.

## 6. In the browser

The page connects, reads `/` through the tunnel and writes it into its own document, so the app runs in the top window and the connection survives the change. A frame would have been simpler, but on phones the keyboard and the viewport misbehave inside one.

- `sw.js` passes the app's requests to the page, which asks the computer. Static files are kept by ETag, so later visits transfer little.
- Service workers do not see `EventSource` or `WebSocket`: both are replaced by versions with the same interface, also in the terminals' frames.
- A top-level address always shows the page, never content of the computer without it.

## 7. Pairing, devices and the sign-in

**The code** is `{page}/#pair=` and 81 bytes in base64url: version, machine id, computer's public key, 32-byte secret; plus `&relay=` when the page is hosted elsewhere. The part after `#` is not sent to any server, and the page removes it from the address at once. The secret is in memory only, for 10 minutes, one at a time, and is spent when used.

**Devices:** name, public key, when paired and last seen. At most 20; one not seen for 30 days is removed. Unpairing closes its connections at once. "New keys" replaces the computer's identity and unpairs everybody. A paired phone cannot pair, unpair or change keys. Every pairing raises a notice.

**With `GHOSTDEV_AUTH=password`** a phone's key stands for a sign-in, and can only be obtained from one:

- Making a code needs a session.
- The computer opens a server-side session for each phone session and ends it with it. The cookie never reaches the phone.
- Signing out on the phone unpairs it. Signing everybody out, or changing the password, unpairs every phone, also if the server was stopped meanwhile.

**Without the sign-in** ghostdev has no login on its own machine, and whoever can open it there can pair a phone. There is still no unauthenticated way in from outside: the relay only reaches a computer that completes a handshake with a key from its list.

**What a phone may ask for:** only the web app on the same machine, with a list of accepted request headers. Routes for agents, hooks and local entry are refused however the path is spelled. Websockets go only to terminals.

## 8. The relay: limits and what it sees

Tokens (`RELAY_TOKENS`) decide which computers may use it; without one it does not start unless told to be open. Limits: 50 computers, 8 phones each, 60 connections a minute per address, 4 MB a second per connection, 64 KB per frame, bounded buffers, and time limits on the first messages. All are settings.

It sees the addresses of both ends, the machine id, when they connect, and the size and timing of frames. Timing can reveal that somebody is typing. It does not see names, keys, paths or the number of phones paired. It logs only how many computers are connected.

A public relay run by the project is possible with this design (`RELAY_OPEN=1` and these limits), and is not assumed. Such a relay should not serve the page, or should say clearly what that means.

## 9. Not in version 1

- Push notifications through the relay's page. A subscription belongs to the page's address, and showing it needs work in its service worker.
- Previews of dev servers, which use an origin of their own.
- Several computers in one browser: pairing another replaces the first. Use a second relay name or browser.
- Compression, padding against traffic analysis, more than one relay at a time.
- Limiting what a paired phone may do.
- Protection from changed JavaScript when the relay serves the page (section 2).

## 10. Not verified

Safari, iOS, Android and Firefox; a real mobile network; a relay on a public server with a certificate; the Docker files. No outside review of the cryptographic code has been made.
