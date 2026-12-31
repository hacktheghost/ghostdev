# Updates of the desktop application

How ghostdev for Windows and Linux finds, checks and installs its own newer versions; how to run the server they come from; how a version is released; and what the signing key protects. A server installation (`install.sh`) is not part of this: it is updated with `install.sh` on its machine.

- [For whoever uses it](#for-whoever-uses-it)
- [For whoever runs the update server](#for-whoever-runs-the-update-server)
- [Releasing a version](#releasing-a-version)
- [The signing key](#the-signing-key)
- [What this protects against](#what-this-protects-against)
- [What has been tried](#what-has-been-tried)

## For whoever uses it

ghostdev looks for a newer version 20 to 40 seconds after it starts and then about every six hours, at a different moment on each computer, and not on a connection Windows or NetworkManager calls metered. It downloads what it finds in the background, checks it, and shows **Update ready** in the top bar. Nothing is installed until you say so.

| In the notice | What happens |
|---|---|
| **Update and restart** | The window closes and opens again as the new version. When sessions are open you are told first what happens to them |
| **Later** | The mark stays, without colour |
| **Skip this version** | Nothing more about it until there is a newer one. **Settings > About > Show** brings it back |
| **Or install it when I quit ghostdev** | It is installed, without a window, the next time you choose Quit |

**Your sessions go on.** Terminals and agents belong to a separate program, the session host, which is not stopped; the new version finds it and continues. Only when a version cannot take over what is running does the question say that open sessions end; ghostdev then offers to resume them afterwards. An update never starts while a file has unsaved changes or files are being sent.

Settings, projects, workspaces and history stay, and so do shortcuts, the start with Windows and the command in PATH.

| Your copy | How it is updated |
|---|---|
| Windows installer | By itself |
| AppImage | By itself: the file is replaced where it is. It has to be in a folder you can write to |
| `.deb`, `.rpm` | ghostdev says that there is a new one and opens the download; you install it: `sudo apt install ./file.deb`, `sudo dnf install ./file.rpm`. Replacing it needs an administrator |
| Server installation | `install.sh`, on its machine |

**Settings > About** says which of these yours is, and has the switches: look for new versions, download them in the background, install them when you quit, and which versions: *Stable*, or *Previews*, which come sooner and are less tried. A preview build starts on Previews. Changing the channel never brings an older version back.

**When it fails**, the notice says why, and offers to try again and the full installer. Until the installer has replaced the program, the version you have stays as it is. A package whose signature is wrong is deleted, and no link to that server is offered.

**With the installer instead.** Run a newer installer over the one you have: it says what it found, and **Update** does it all, without uninstalling and without questions. **More options** leads to the folder, the shortcuts and a clean installation. An older installer over a newer version asks first; without a window it refuses (exit code 3) unless it is given `/DOWNGRADE`.

Coming from a build before the versions had numbers of their own (every `desktop-v0.1.0-preview.N` up to 29 called itself 0.1.0):

- Windows: run the new installer once. It knows them, and treats them as older.
- Debian and Ubuntu: `sudo apt install --allow-downgrades ./file.deb`, once: for `apt`, `0.1.0~preview.30` comes before `0.1.0`. On Fedora, `sudo dnf downgrade ./file.rpm`.

## For whoever runs the update server

The server is a folder of files. There is no program that decides anything, and nothing to know about who asks.

```
stable/latest.json                 what is offered in each channel
preview/latest.json
releases/0.2.0/…setup.exe          the packages; a version never changes once it is there
releases/0.2.0/…AppImage
releases/0.2.0/…deb
releases/0.2.0/…rpm
releases/0.2.0/SHA256SUMS
```

`scripts/publish-update.mjs` makes it, and CI makes it for every tag as the artifact `ghostdev-updates`.

### Served by ghostdev

A ghostdev server you already run can hand it out. In `/etc/ghostdev.env`:

```
GHOSTDEV_UPDATES_DIR="/srv/ghostdev-updates"
```

Restart the service. The folder is then at `https://your-ghostdev/updates/`, and the address for the application is `https://your-ghostdev/updates`. Only the names above are answered; anything else in the folder, links that lead out of it included, is a 404. It is for everybody, without signing in: the application has no account to sign in with, and the packages are public. With an identity proxy (SSO) in front, let `/updates/` through without sign-in, and nothing else.

### Served by anything else

Any static file server. For nginx:

```nginx
server {
    listen 443 ssl;
    server_name updates.example.com;
    # ssl_certificate …
    root /srv/ghostdev-updates;
    location ~ ^/(stable|preview)/latest\.json$ { add_header Cache-Control "no-cache"; }
    location /releases/ { add_header Cache-Control "public, max-age=31536000, immutable"; }
}
```

- `https`, with a certificate that computers trust without help.
- The packages have to be on the same address as `latest.json`; anything else is refused.
- A redirect to another address is not followed.
- Behind a CDN, do not let `latest.json` be cached for more than minutes.
- About 150 MB per version for each kind of package. A package is asked for once per installation; `Range` is supported, so a broken download goes on where it stopped.

### Putting a version there

The packages first, then what offers them, so that nobody is offered what is not there yet:

```sh
rsync -a ghostdev-updates/releases/ updates-host:/srv/ghostdev-updates/releases/
rsync -a --exclude releases ghostdev-updates/ updates-host:/srv/ghostdev-updates/
```

No `--delete`: older versions may be downloading. The artifact of a preview has only `preview/latest.json`; the one of a stable version has both.

### A little at a time, and stopping

```sh
node scripts/publish-update.mjs --out /srv/ghostdev-updates --channel stable --rollout 10     # one in ten
node scripts/publish-update.mjs --out /srv/ghostdev-updates --channel stable --rollout 100
node scripts/publish-update.mjs --out /srv/ghostdev-updates --channel stable --rollout 0      # stop
```

Each installation draws a number once and tells nobody, so the same ones come first while the share grows. **Check now** ignores the share. Stopping keeps the version from being offered to anybody else, and those who fetched it and have not installed it are no longer offered it either; who has it, has it: fix it with a higher version.

`--minimum 0.2.0` sends installations older than that to the full installer, for the day a version cannot be put over any older one.

### On a local network

The address has to be `https`. Plain `http` is accepted for this computer (`127.0.0.1`, `localhost`), and for a network only with `GHOSTDEV_UPDATE_ALLOW_HTTP=1` beside the address. The signature is checked all the same, but whoever is on the network can then hide a new version, or see which one you fetch.

### Which address the application asks

`updates.url` in [`server/data/publisher.json`](publisher.md), which goes into every build. It is `null` until there is a server, and About then says so. `GHOSTDEV_UPDATE_URL` on one computer overrides it, with an address or `off`.

## Releasing a version

1. Write what is new, for the people who use it, in `desktop/release-notes.json` (`en`, `es`, `pt`, `fr`; English is required).
2. Tag: `desktop-v0.2.0-preview.1` or `desktop-v0.2.0`. The version is the tag's, everywhere: installer, packages, About, what Windows lists, AppStream. No file has to be changed for it.
3. CI builds and tests it, updates an older version to it with a session running, and leaves `ghostdev-windows-x64-unsigned`, `ghostdev-linux-x64-unsigned` and `ghostdev-updates`. When only the older version updating itself failed, the folder is called `ghostdev-updates-UNPROVEN`: for trying by hand, never for the server. It offers the version to 0 %.
4. Try the packages.
5. Put `ghostdev-updates` on the server ([above](#putting-a-version-there)). For a stable version begin with a small share: lay the folder out again with `node scripts/publish-update.mjs --from <releases/0.2.0 of the artifact> --out DIR --version 0.2.0 --rollout 10`.

A tag with a hyphen is a preview and goes to `preview`. One without goes to `stable`, and to `preview` too unless that already has something newer, so that nobody on previews is left behind.

Versions are compared as [Semantic Versioning](https://semver.org) says: `0.2.0-preview.2` < `0.2.0-preview.10` < `0.2.0`. Debian and Fedora write `0.2.0~preview.2` for the same order. A build without a tag is `0.1.0-dev`, older than any that was published.

### The manifest

`latest.json` is what Tauri's updater reads, with ghostdev's own part in `ghostdev`:

```json
{
  "version": "0.2.0",
  "notes": "What changed, in a few lines.",
  "pub_date": "2027-01-15T10:00:00Z",
  "platforms": {
    "windows-x86_64-nsis": { "url": "../releases/0.2.0/ghostdev_0.2.0_x64-setup.exe", "signature": "the content of the .sig file" }
  },
  "ghostdev": {
    "notes": { "en": "…", "es": "…", "pt": "…", "fr": "…" },
    "rollout": 100,
    "minimumVersion": null,
    "hostProtocol": 1,
    "files": { "windows-x86_64-nsis": { "size": 81234567, "sha256": "…" } }
  }
}
```

`hostProtocol` is the protocol of the session host of that version: when it differs from the running one, sessions cannot go on, and the application says so before.

## The signing key

Every package is signed with a key of ghostdev's own ([minisign](https://jedisct1.github.io/minisign/), as Tauri's updater uses it). It has nothing to do with a code-signing certificate: Windows still calls the installer unsigned.

The public keys are in `updates.keys` of `server/data/publisher.json` and are compiled into the application. **Without one the application installs nothing by itself**; it only says that there is a new version. The private key and its password exist as two secrets of the repository, `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, which one step of one job sees, and in the owner's safe. Without the secrets CI still makes `ghostdev-updates`, unsigned, with a warning.

### Making it, once

On a computer you trust, outside the repository:

```sh
cargo install tauri-cli --version 2.13.1 --locked
umask 077 && mkdir -p ~/ghostdev-keys
cargo tauri signer generate -w ~/ghostdev-keys/updater.key          # asks for a password: a long one
cargo tauri signer generate -w ~/ghostdev-keys/updater-spare.key    # another password

gh secret set TAURI_SIGNING_PRIVATE_KEY -R hacktheghost/ghostdev < ~/ghostdev-keys/updater.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD -R hacktheghost/ghostdev      # asks for it
```

Then, in the repository, the two public keys, the one in use first:

```sh
node -e '
  const fs = require("fs"), file = "server/data/publisher.json", facts = JSON.parse(fs.readFileSync(file, "utf8"));
  facts.updates.keys = process.argv.slice(1).map((f) => fs.readFileSync(f, "utf8").trim());
  fs.writeFileSync(file, JSON.stringify(facts, null, 2) + "\n");' ~/ghostdev-keys/updater.key.pub ~/ghostdev-keys/updater-spare.key.pub
node scripts/publisher.mjs
git diff server/data/publisher.json desktop/shell/src-tauri/tauri.conf.json     # public keys only
```

Commit that, and tag. The first version that has the keys has to be installed by hand; from then on they update themselves.

Keep both `.key` files and both passwords offline, in two places. **Whoever has a private key and its password, and can also change the update server, can run a program on every computer that has ghostdev. Without either private key no installed copy can be updated by itself again.**

### Changing it

- **Planned**: sign with the spare. Set the two secrets to the spare key and its password, put its public key first and a new spare second, and release. Copies that have the old pair accept it, because they know the spare; from that version on they know the new one.
- **The key in use has leaked**: the same, at once. Take what is offered off the server until the new version is there (`--rollout 0`). A copy that has not updated yet still accepts the leaked key: the update server is what stands between, so check who can write to it.
- **Both are lost**: a new pair, and everybody installs once by hand.

## What this protects against

What an update can do is run a program as the user, so the question is who could make one run.

**Whoever controls the network** cannot change anything: `https`, and packages only from the address of the manifest. **Whoever takes over the update server**, or the CDN before it, can offer things, and none is run: the signature is made with a key that is not there, and is checked twice, by ghostdev's server when the download ends and again by the application, on the bytes it is about to run and against the keys compiled into it. The version is inside the signature, so a genuine old package cannot be passed off as a new one, and nothing that is not newer than what is installed is installed. Such a person can keep new versions from arriving, show false notes, and offer a link to an installer to those whose copy does not update itself (`.deb`, `.rpm`); the link always leads to the same server. The notes are shown as text. **A program that already runs as the user** can do all that ghostdev can, with or without updates; a changed file in the state folder still does not get past the second check. **A page or agent inside ghostdev** cannot install anything of its own: the application is only told a version, which has to be the one that is waiting, by the page of the server it started. An agent that can reach the server's API could at most turn updates off or press a button for a genuine one. **Whoever has the signing key and the server** can do everything: hence one step that sees the key, and the spare.

Limits: a manifest of 256 KB, a package of 600 MB and never more than the manifest says, notes of 4000 characters, three redirects on the same address, 15 seconds without an answer.

The packages carry no code-signing certificate, so the first installation rests on where it was downloaded from.

What the server learns: the IP address, the time, and which file was asked for. The request says `ghostdev` and no version, system or number ([data-flows.md](legal/data-flows.md)).

## How it works

| | |
|---|---|
| `server/modules/desktop.js`, `desktop/` | looks, compares, fetches, checks; the state the interface shows |
| `<state>/updates/` | the package, `ready.json` (what is waiting), `attempt.json` (how the last installation ended) |
| `desktop/shell/supervisor/src/update.rs` | the second check, with the keys compiled in |
| `desktop/shell/src-tauri/src/main.rs` | stops the server, keeps the session host, runs the installer |
| `desktop/shell/src-tauri/installer/handover.ps1` | Windows: moves the running session host and Node aside so that their files can be replaced; they are deleted when nothing runs from them |
| `web/js/app/update.js` | the notice and the settings |
| `server/modules/updates.js` | `GHOSTDEV_UPDATES_DIR` |
| `scripts/publish-update.mjs`, `scripts/desktop-version.mjs` | the folder; the version |

## What has been tried

- On Linux, automatically: the server's part against a stand-in update server (a broken connection, wrong sizes, wrong signatures, an old package under a new number, redirects, channels, shares), the application's check of packages, the session host surviving a change of version, the folder and its server, and the interface in a browser at the sizes of a desktop and a phone (`scripts/ui-update-check.mjs`).
- In CI, on Windows: an older version is updated to the new one by the installer and by itself, with a session running (`desktop/shell/smoke/windows-update.js`), and the installer is walked through page by page. The installer's part has passed there (0.1.0-preview.31). **The older version updating itself has not passed yet**: its window could not be reached in that run.
- Not tried by anybody: an update on a real person's Windows, an AppImage that replaces itself, and anything over a real update server.
