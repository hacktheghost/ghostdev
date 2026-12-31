# ADR 0003: Several machines in one interface

| | |
|---|---|
| Status | Accepted, version 1 built |
| Date | 2026-12-29 |
| Code | `server/modules/machines.js`, `server/modules/machines/`, `web/js/machines/`, `web/term/` |
| For users | [machines.md](../machines.md) |

Someone with a laptop and a server runs a ghostdev on each, and today has two tabs that know nothing of each other. This lets one ghostdev, called **home** here, show and use the workspaces, sessions, terminals and notices of others, called **machines**.

Limits set beforehand: no runtime dependencies, nothing answers until the user adds or allows a machine, never a password in clear, and a compromised machine must not control the others.

## 1. Who connects to whom

**(a) Home's server connects to the machines.** The browser only talks to home.
**(b) The browser connects to each machine itself.**

| | (a) through home | (b) from the browser |
|---|---|---|
| Terminals | Home passes a websocket on. The browser sees its own origin | ttyd and the session host compare `Origin` with their own address; each would need a list of foreign origins |
| Content policy, CORS | Unchanged | `connect-src` and `frame-src` opened to every machine, CORS with credentials on every route |
| A proxy with a login of its own (Authentik, basic auth) | One path to exempt, `/api/peer/` | A login page per machine in third-party cookies, which Safari blocks and others limit; `fetch` cannot follow it |
| https home, http machine on the LAN | Works: the connection is between servers | Blocked as mixed content |
| Service worker, PWA, desktop app | Nothing changes | The desktop origin and each PWA origin have to be allowed on every machine |
| Where the credentials are | A file on home, 0600 | In the browser, readable by any script that gets into the page |
| A machine that turns hostile | Answers data to a server that filters it | Is a trusted origin of the page |
| Cost | Every byte passes home; home must reach the machine; if home is down, so is this view | None of those |

**Chosen: (a).** Its price is a detour, one more hop for each key typed, and that a phone away from home sees the machines only while home is up. Each machine still has its own address, which keeps working.

## 2. Pairing and trust

1. On the machine: Settings, Machines, "Let another machine in". It shows `address/#code`. The code has 100 bits, works once, for 10 minutes, is kept in memory only and dies after 10 wrong tries.
2. On home: "Add a machine", paste. Home sends the code to `POST /api/peer/pair` and gets a token of 256 bits, which is only for this pair.

No password is asked for or sent. A plain `http` address that is not this computer needs a second confirmation, since whoever listens on that network could take the token.

| Where | What | How |
|---|---|---|
| Home | Address, name and **token** of each machine | `<state>/machines/machines.json`, 0600 in a 0700 folder that the file explorer cannot read or move |
| Machine | Name of each home, **SHA-256 of the token** | The same file on that side |
| Browser | Nothing secret | A machine id, in names such as `<workspace>@<machine>` |

**Revoking** works from either side and cuts open requests, event streams and terminals at once. "Sign everybody out" and a new password on the machine revoke every home. If home removes a machine that is off, the machine cannot be told; home forgets the token, and the interface says that the other side still lists it.

## 3. What a paired home may do

A list of allowed areas, so that a module added later is closed until somebody opens it: `sessions`, `workspaces`, `projects`, `notices`, `events`, `stats`, `shells`, `git`, `chat`, `checks`, `checkpoints`, `timeline`, `harness`, `pastes`, and the names and models of `agents`. Events are filtered by a list of their own.

Not allowed: `/machines` and `/peer`, so no request leads to a third machine; `/auth`, `/relay`, `/accounts`, the file explorer, previews, the agent browser, automations, crews and Ghost. Paths are matched by shape before anything is decoded.

**This list is not a cage.** A terminal is a shell as the ghostdev user, and with a shell there is little the API could still refuse. The list keeps mistakes, confused requests and chains of machines out, not a hostile home.

| Attacker | Can | Cannot |
|---|---|---|
| A compromised **machine** | Send false data and terminal output to home's page; be used as what it is | Reach home or other machines: it has no token for them. Set cookies, redirect, or run script in home's page: only listed headers come back, under a policy that runs nothing |
| A compromised **home** | Everything on every machine it was let into, like a stolen SSH key | Survive being revoked, except for what it left behind through the shell |
| A machine that is **also a home** | Lead whoever has a shell on it to the machines whose tokens it stores | Do that through the API |
| Someone on the network | With `http`, read and take over. With `https`, see addresses and sizes | |
| Another web site in the user's browser | | Open a terminal: a ticket (one use, 30 seconds) is needed, and the origin is checked |
| A paired phone (relay) | See machines and use their API through home | Add, remove or allow machines; open their terminals in this version |

The third row is why the guide recommends a star: one home, and machines that are not homes.

## 4. Requests, events, terminals

- `/machines/call?machine=&call=/path` on home becomes `/api/peer/call?call=/path` on the machine, which repeats it to its own address with its own credentials. The routes, checks and sign-in of the machine apply unchanged. The token travels in a header and is never a browser session.
- Every answer of a machine carries `x-ghostdev-peer`. Without it, what answered is something else, usually a sign-in page, and the interface says so.
- Home keeps one event stream per machine while a page is open, and passes events on wrapped as `machine-event`. After about two minutes without a page it lets go.
- Terminals are websockets through both servers. The machine attaches to ttyd or to the session host, whichever it has. The page is `/term/`, the same as in the desktop app.

**A slow or dead machine costs nothing to the others.** Requests to one that is not online are answered at once from what home knows. At most 48 requests run per machine; reads end after 30 seconds. Back-off goes from 1 to 60 seconds, and is 5 minutes after a refusal. A stream that is silent for 50 seconds counts as dead.

## 5. Versions

Both ends state a protocol number and the oldest they still speak; if the ranges do not meet, the machine is listed as too old or too new. Otherwise everything both have works, and a route the other lacks answers `501` `machine.unsupported` with the name and version of the machine. New routes do not raise the number; a changed meaning does.

## 6. Not in version 1

- Moving a workspace from one machine to another.
- Crews, missions, fan-out and hand-off across machines.
- Ghost seeing or acting on other machines.
- The relay between machines: home must reach the machine by itself (LAN, VPN, reverse proxy).
- ~~SSH targets~~: added later, on the same model. A machine added by SSH is a paired one behind a forwarded port; design and threats are in [machines.md](../machines.md#how-it-works-and-why-this-way).
- The desktop app as a machine: it only answers its own window. It can be home.
- File explorer, previews, Browser panel and messages of other machines.

## 7. Verified and not

Two real servers on one computer, in `server/test/machines.test.js` and, in desktop Chromium at 1440 and 390 px, `scripts/ui-machines-check.mjs`: pairing, limits of what is shared, live events, terminals through ttyd and through the session host, a cut and the return, removal from both sides.

Argued, not run: two physical computers; a real nginx, since the tests imitate its site; Authentik or any other login proxy; https with a real certificate; Docker; the desktop app on Windows; real phones; two different released versions, which the tests imitate; latency over the internet.
