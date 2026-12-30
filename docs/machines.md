# Machines

Use several ghostdev servers from one: the laptop's interface also shows the workspaces, sessions and notices of the server in the closet, and opens its terminals.

Nothing of this is on until you add a machine or let one in.

> Whoever is let in has a shell on that machine as the user ghostdev runs as. Treat it like an SSH key.

## Add a machine

Both need a ghostdev with this feature, and the one you sit at must be able to reach the other: same network, a VPN, or a [reverse proxy](reverse-proxy.md#other-machines).

1. On the **other** machine: Settings, Remote access and machines, **Machines**, **Let another machine in**. It shows a line like `https://dev.example.com/#gd-…`.
2. On **this** one: Settings, Machines, **Add a machine**, and paste the line.

The line works once, for 10 minutes. If the other machine was opened as `localhost`, replace that part with the address this one reaches it at, and keep what follows the `#`.

With a plain `http` address ghostdev asks first: anybody who can listen on that network could read what you type and take over the access. Inside a VPN such as WireGuard or Tailscale that is covered by the VPN.

The command palette has **Machines** and **Add a machine** too.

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

## Limits of this version

- Folders are allowed on each machine, in its own Settings > Files > Allowed folders ([SECURITY.md](SECURITY.md#allowed-folders)); from here you are only told that a path is outside.
- Workspaces do not move between machines. Crews, missions, fan-out and hand-offs stay on one.
- Ghost only sees the machine it runs on.
- The file explorer, previews, the Browser panel and messages show this machine only. Files can be [given](files-drop.md) to sessions on other machines.
- Machines do not connect through the [relay](remote-access.md). From a phone paired through it you see other machines and their chats, but not their terminals.
- The desktop app can add machines but cannot be added.
- Push notifications come from each machine, for the devices subscribed there.
- 20 machines each way.

Tested with two servers on one computer. Not yet with two real computers, a login proxy or Docker: [what is not verified](adr/0003-machines.md#7-verified-and-not).
