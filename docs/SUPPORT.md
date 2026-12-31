# Support

<!-- publisher:support -->
**A support contact has not been published yet.** The source code is at <https://github.com/hacktheghost/ghostdev>.
<!-- /publisher -->

Security problems have their own way: [SECURITY.md](../SECURITY.md).

## The desktop application

<!-- publisher:installers -->
**Unsigned preview.** The installers carry no code-signing signature, so Windows may warn before running one and cannot say who made it. Take them only from where the source code is.
<!-- /publisher -->

## Before you write

- Look at **Settings, About**: the version, and what is new in it.
- [Configuration](configuration.md), [upgrading](upgrading.md) and the guide of the feature often have the answer.
- On a server install, `journalctl -u ghostdev-stats` has what the server said. Read it before sending any of it: it can contain paths of your projects.

## What to send

**Settings, About, Report a problem** prepares a text and shows it before you copy it. For the Owner it has the versions of ghostdev, the desktop application and Node, the system, how terminals and the interface are served, the kind of sign-in, and which agent CLIs were found, with their versions. For Editors and Viewers it has only the versions of ghostdev. It never has names or paths of projects, addresses, the name of the machine, passwords, tokens or values of settings.

Add what you did, what you expected and what happened.
