# Sharing with other people

Other people can sign in to your ghostdev with a user and password of their own, and work in, or look at, the projects you choose. It needs the built-in sign-in ([configuration.md](configuration.md#built-in-sign-in)); without it, nothing on this page exists.

**Read this first.** Every terminal and every agent runs as the operating system user ghostdev runs as. An Editor has terminals, so an Editor can do everything that user can: read other projects, your SSH keys and the accounts your agents are signed in with, change ghostdev's own files, and give themselves any role. Make an Editor only of somebody you would give a shell on this computer to. The Viewer is the role that is enforced.

## Roles

| | Owner | Editor | Viewer |
|---|---|---|---|
| Which projects | all | the ones shared with them, **in the interface**; a terminal reaches everything | the ones shared with them |
| See terminals, chats, changes, history, files, tasks, messages, checks | yes | yes | yes |
| Type in a terminal, start and end sessions and workspaces | yes | yes | no |
| Change files, commit, push, pull requests, checkpoints, run checks, tasks, messages | yes | yes | no |
| Add or remove projects, sessions outside a workspace, settings, accounts, agents, machines, phones, people | yes | no | no |
| Crews, fan-out, handoff, automations, Ghost, preview, agent browser, file drop, notifications to a device, usage limits | yes | no | no |

There is one Owner: the account of `ghostdev auth set-password`, as before. There can be 50 other people.

The interface hides or disables what a role cannot do. That is a convenience; the server decides.

## Inviting somebody

Settings, People, Invite someone: a user name, a role and the projects. You get a link; send it over a channel you trust, because whoever opens it first becomes that person. It works once, for 72 hours unless you say otherwise (1 hour to 14 days), and lets them choose a password. ghostdev does not send it and cannot show it again: it keeps only its SHA-256.

The secret is in the part of the address after `#`, which browsers do not send to servers or proxies, and the page takes it out of the address bar.

From there you can change the role and projects, sign somebody out, or remove them. Changing the role or projects ends their sessions, so nothing goes on under the old ones. There is no way to reset a password: remove the person and invite them again.

The same from a shell on the server, as ghostdev's user:

```bash
ghostdev auth people
ghostdev auth invite ada --role viewer --project shop,docs --hours 24
ghostdev auth role ada editor
ghostdev auth sign-out ada
ghostdev auth revoke ada
ghostdev auth audit
```

The running server notices within a second for requests, and within 15 seconds for terminals and live updates that are open. From the interface it is immediate.

**Behind nginx**, run the installer again after upgrading (or recreate the container). A site rendered before does not pass the websocket of shared terminals, and other people see no terminal until it does.

## What a Viewer sees

Everything in the shared projects, secrets included: any file in the folder, `.env` and `.git/config` too, the whole history, what is on the screen of its terminals and what was before, chats with agents, tasks and messages. A project inside the folder of a shared project is shared with it. Do not share a project that has something in it the person should not read.

A project whose folder contains ghostdev's state directory cannot be shared, because it would show the password hashes and tokens.

## How it is enforced

- **One table** (`server/lib/access.js`) names every browser route with the least role it needs. The router asks it before any handler runs. A route that is missing from the table is the Owner's, and `server/test/access.test.js` walks the real routes and fails when one is not declared.
- **One question about whose it is.** Below the Owner a request has to name a workspace, session, project or task, and it has to belong to a shared project. "Not shared" and "does not exist" get the same answer. File routes see only the shared folders, after resolving symbolic links. Lists and the live event stream are cut to what is shared, and an event type that is not in the list is not sent.
- **Terminals.** ttyd gives a shell to whoever reaches it, so other people never do: `GET /auth/check`, which nginx asks before `/tty`, says yes to the Owner only. Their terminals go through the server (`/api/shared/tty`), with a ticket that works once, for 30 seconds, with the cookie that asked for it. For a Viewer:
  - the server reads the role from the session, never from the request;
  - it throws away everything they send except the size of their window, which it writes again itself, so no byte of theirs reaches the terminal;
  - the terminal is attached read-only (`tmux attach -r`) besides.
- **Passwords and sessions** are those of the Owner's sign-in: scrypt, random tokens kept as SHA-256, the same cookies and expiry. People are in `<state>/auth-people.json`, their sessions in `<state>/auth-people-sessions.json`, both 0600. Attempts are limited per address and also per user name.

## Where there are no shared terminals

- **Windows and the desktop application** (the session host) have no read-only client, so other people get no terminal there, Editors included (`501`). The rest of the interface follows the roles.
- **Phones through the relay, and other machines.** A paired phone and a machine that is let in act as the Owner, with everything that means. Only the Owner can pair them. They are not a way to share with a person.

## Who did what

Settings, People, "Who did what", or `ghostdev auth audit`: time, person, action, what it was about and the answer, for every request that changes something, refused ones included, the Owner's too. Never what was typed or written. It is `<state>/auth-audit.jsonl`, about 2 MB at most.

It does not have: what is done inside a terminal, terminals the Owner opens through nginx, failed sign-ins, what agents and the Telegram bridge do. Anybody with a terminal can edit the file. It is a record for people who trust each other, not evidence.

## Threat model

| Somebody who | Is stopped by | Is not stopped from |
|---|---|---|
| finds the server | the sign-in, limits on attempts | guessing a weak password slowly; making sign-ins from new addresses wait up to a minute by failing on purpose |
| gets an invitation link meant for another | single use, expiry | using it first. Then the real person's link fails: remove that user |
| is a Viewer | the role table and the terminal path above | reading and copying everything in the shared projects; setting the size of a terminal nobody else has open (while somebody who may type has it open, theirs counts, and a small screen shows part of it) |
| is an Editor | nothing that matters: see the top of this page | everything the operating system user can do. Removing them ends their sessions, not what they left behind (keys, cron jobs, processes) |
| was a Viewer and is removed | the end of their sessions, terminals and live updates | keeping what they already read |
| is a process of ghostdev's own user, an agent included | nothing | reading and changing all of it |

Other limits:

- A site without the `auth_request` lines leaves `/tty` open to everybody who reaches nginx, whatever their role. The interface warns the Owner about it.
- When a workspace is deleted, everybody signed in is told its id (random letters), and nothing else about it.
- A session somebody else watches gets tmux's `detach-on-destroy on`, so that the end of it cannot move the watcher to another session.
- Over plain HTTP, passwords and cookies can be read on the way. Use HTTPS or a VPN before inviting anybody.

If an Editor should not have your whole account, give them a ghostdev of their own under another operating system user, or in a virtual machine.
