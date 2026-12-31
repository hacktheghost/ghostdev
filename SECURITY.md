# Security policy

## Reporting a vulnerability

<!-- publisher:security -->
**A private contact for security reports has not been published yet.** Until there is one, open an issue at <https://github.com/hacktheghost/ghostdev> that says only that you have found a security problem and need a private way to send it. Leave the details out: issues are public.
<!-- /publisher -->

Say which version you use (Settings, About), what an attacker needs, what they get, and how to see it happen. Leave out passwords, tokens and other people's data.

## Versions

Fixes go to the newest version. Older ones are not maintained.

## What counts

ghostdev is a remote shell: whoever is let in as Owner or Editor can run commands, and an agent works with the rights of its user. That is what it is for. Getting in without being let in, reading what a role or a share link does not allow, or making the server do something from a page or a file it only shows, are vulnerabilities.

What is protected, what is not, and why: [docs/SECURITY.md](docs/SECURITY.md).
