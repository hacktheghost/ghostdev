# Machines

Use several ghostdev servers from one: the laptop's interface also shows the workspaces, sessions and notices of the server in the closet, and opens its terminals.

Nothing of this is on until you add a machine or let one in.

> Whoever is let in has a shell on that machine as the user ghostdev runs as. Treat it like an SSH key.

## Add a machine

Two ways: with a code, for a machine that already runs ghostdev, or [by SSH](#by-ssh), for one you only have a key for. Afterwards both look and work the same.

### With a code

Both need a ghostdev with this feature, and the one you sit at must be able to reach the other: same network, a VPN, or a [reverse proxy](reverse-proxy.md#other-machines).

1. On the **other** machine: Settings, Remote access and machines, **Machines**, **Let another machine in**. It shows a line like `https://dev.example.com/#gd-…`.
2. On **this** one: Settings, Machines, **Add a machine**, and paste the line.

The line works once, for 10 minutes. If the other machine was opened as `localhost`, replace that part with the address this one reaches it at, and keep what follows the `#`.

With a plain `http` address ghostdev asks first: anybody who can listen on that network could read what you type and take over the access. Inside a VPN such as WireGuard or Tailscale that is covered by the VPN.

The command palette has **Machines** and **Add a machine** too.

## By SSH

Settings, Machines, **Add a machine**, **By SSH**, and the address: `ada@dev.example.com`, `ada@dev.example.com:2222`, `ada@[2001:db8::1]`, or a name from your `~/.ssh/config`.

**The other machine needs:** Linux or macOS, Node.js 20 or newer, tmux, and the `script` and `stty` commands (every usual Linux has them). ghostdev does not have to be installed there. **This one needs** the `ssh` command, and a key that lets you in without questions.

The checks show one by one: the machine answers, it is the right one, it lets you in, it has Node.js and tmux, ghostdev runs there, the connection carries it. The one that fails says what to do.

**Keys and passwords.** ghostdev uses your `ssh`, with your configuration and your agent. It never asks for, sees or stores a key, a password or a passphrase; where ssh would ask, it stops. `ssh-copy-id` puts a key on the machine, and `ssh-add` loads one with a passphrase. A ghostdev that runs as a system service usually does not see the agent of your desktop: give it one with `IdentityAgent` in `~/.ssh/config`. To check, as the user ghostdev runs as: `ssh -o BatchMode=yes ada@dev.example.com true`.

**A machine ssh does not know yet** shows its key's fingerprint. Compare it with what the machine itself prints; accepting is your decision, and the only protection of a first connection. The key is then written to your `known_hosts`, and ssh refuses any other. When a known key has *changed*, ghostdev stops and never offers to replace it. Behind a `ProxyJump` the key cannot be asked for from here: connect once with `ssh` in a terminal.

**What is put there:** a copy of this ghostdev's server in `~/.ghostdev/remote/app`, and its state and log beside it. Nothing else is changed, no service is installed and nothing needs root. It has its own tmux socket and its own list of workspaces: **a ghostdev installed on that machine is not touched, and its workspaces do not show here**; pair with a code to see those.

**When the connection drops** ghostdev connects again by itself, from 1 to 60 seconds apart. The server and the sessions there keep running meanwhile. If the machine restarted, the server is started again. If something needs you (the key is not accepted any more, Node.js is gone), the machine says **Needs your attention** and why, and is tried every 5 minutes or with the button.

**Versions.** An older copy there is replaced when this ghostdev connects; sessions survive. A newer one, put there by another computer of yours, stays; if the two no longer understand each other, the machine asks you to update this one. Of two different builds of the same version, the one that is there stays while somebody else uses it.

**Remove** takes back the access, ends the connection and, if nobody else uses it, stops the server there. Sessions in tmux go on. To delete everything: end them, then `rm -r ~/.ghostdev/remote` there; worktrees of its workspaces are in it, so look first.

Settings for the copy, if you need any, go in `~/.ghostdev/remote/env` there, one `GHOSTDEV_NAME=value` per line ([configuration.md](configuration.md)); they are read when its server starts.

### How it works, and why this way

```
page -> this ghostdev -> 127.0.0.1:A ==ssh -L==> 127.0.0.1:B -> its ghostdev -> tmux
```

Two designs were possible: (A) run a ghostdev there and reach it through a forwarded port, or (B) run `ssh host tmux ...` from here for each terminal. **A was chosen.** Projects, worktrees, agents and their state, changes, chat and notices all work on files and processes of the machine they are on, so B would show terminals and little else, and need a second model of a machine. With A an SSH machine *is* a paired machine whose address is a local port. The price is Node.js on the other side. B is not offered as a fallback: without Node.js the check says so and how to get it.

- **One ssh connection** looks for Node.js, starts the server or finds it, and carries the port. So `ControlMaster` is not used (and is switched off for these connections, whatever the configuration says), and the same code can run with `ssh.exe` on Windows, which lacks it. Adding a machine makes three or four connections, coming back makes one.
- **Terminals** there do not need ttyd: `script` makes the pty.
- **Commands** sent over ssh are fixed texts. The address is checked by shape, passed as separate arguments after `--`, and never reaches a shell. The copy and the key's hash travel through standard input.

## What you get

- **Sidebar:** a group per machine, with its initial in a colour, its projects, workspaces and sessions.
- **Inbox, "needs you" and the palette** include them, with the machine's name.
- **Terminals:** typing, resizing, and going on by themselves after a cut.
- **Chat view, changes, search and details** of a workspace.
- **New workspace** asks on which machine.

If a terminal is open in two places, it takes the size of the one used last, as always.

## When a machine is not there

It stays in the list with the reason, its workspaces stay in the sidebar, and everything else keeps working. ghostdev tries again by itself, at most a minute apart.

| It says | What to do |
|---|---|
| Does not answer, took too long | It is off or asleep, or the network does not lead there |
| The name is not found | Check the address |
| The certificate is not accepted | Use a certificate this machine trusts |
| A sign-in page answers | A proxy asks for a login: [exempt `/api/peer/`](reverse-proxy.md#other-machines) |
| No longer lets this one in | It was removed there, or its password changed. Pair again; the machine keeps its place here |
| Nothing answers for machines there | It lets nobody in, or its version is too old |
| Needs your attention | Only machines added by SSH: the reason is below it, in Settings, Machines |
| Older or newer version | Update the older one. Smaller differences only disable what one of them lacks |

## Remove

- **Here:** Settings, Machines, the bin next to it. Its terminals close and the other machine is told. If it is off, remove this one there as well.
- **There:** Settings, Machines, "Machines that may use this one". Access ends at once, open terminals included. "Sign everybody out" or a new password does the same for all.

What was done before stays done. If a machine that had access was stolen or broken into, check the others as you would after losing an SSH key.

## What it protects, and what it does not

- A machine you add cannot reach this one, nor your other machines, through ghostdev.
- Access tokens are never shown, sent to the browser or logged. They are in ghostdev's state folder, readable by its user only; the other side keeps only a hash.
- **Whoever controls the machine you sit at controls every machine it was let into.**
- **A machine that itself has machines is a bridge.** Someone with a shell on it can read its tokens. Use one machine as the centre, and do not add machines from the others.
- Without the [built-in sign-in](configuration.md#built-in-sign-in), anybody who can open a ghostdev can also add machines and let them in.

By SSH, in addition:

| Who | Can | Cannot |
|---|---|---|
| Somebody between the two at the **first** connection | Pass for the machine, if you accept their fingerprint without comparing it. Trust on first use is your decision | Pass for it later: ssh checks strictly |
| Another user of the **other** machine | See that a port of loopback listens. If they take that port in the moment its server is down, get the key of the pair when this ghostdev calls; it opens that server later, from that machine | Use the server: everything but `/api/peer/` wants a cookie nobody has, and `/api/peer/` the key of the pair |
| Another user of **this** computer | Connect to the forwarded port, and find the same closed doors | |
| The other machine, if hostile | Send false data and terminal output | Use your SSH agent (never forwarded), or reach back |
| Whoever controls this ghostdev | Everything your ssh keys and agent open | |

Nothing listens beyond loopback on either side.

## Limits of this version

- Folders are allowed on each machine, in its own Settings > Files > Allowed folders ([SECURITY.md](SECURITY.md#allowed-folders)); from here you are only told that a path is outside.
- Workspaces do not move between machines. Crews, missions, fan-out and hand-offs stay on one.
- Ghost only sees the machine it runs on.
- The file explorer, previews, the Browser panel and messages show this machine only. Files can be [given](files-drop.md) to sessions on other machines.
- Machines do not connect through the [relay](remote-access.md). From a phone paired through it you see other machines and their chats, but not their terminals.
- The desktop app can add machines but cannot be added.
- Push notifications come from each machine, for the devices subscribed there.
- 20 machines each way.
- By SSH: no Windows on the other side, no machine without Node.js, and no command line for adding one (ghostdev has no machines command).
- Forwards that `~/.ssh/config` defines for the host are opened too, and one that cannot be opened stops the connection.

With a code: tested with two servers on one computer. Not yet with two real computers, a login proxy or Docker: [what is not verified](adr/0003-machines.md#7-verified-and-not).

By SSH: tested with a **stand-in for `ssh`** (`server/test/helpers/fake-ssh.js`) that runs the commands on the same computer, in `server/test/ssh-machines.test.js` and `scripts/ui-ssh-machines-check.mjs`. **It has never carried a session over real SSH.** The real OpenSSH 10.0 client was only run against this computer's own sshd up to the refusals (unknown key, changed key, no permission) and to a closed port, to read what it says. Not run either: Windows or macOS on either side, other versions of OpenSSH, slow networks, `ProxyJump`, keys that want a touch.
