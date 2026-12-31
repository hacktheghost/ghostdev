# Releasing

Two things are released from this repository, each with a tag of its own. [`release.yml`](../.github/workflows/release.yml) makes the GitHub release; nobody uploads files by hand.

| | Server and interface | Desktop application |
|---|---|---|
| Tag | `v3.0.0` | `desktop-v0.1.0`, `desktop-v0.1.0-preview.30` |
| Version is in | `server/package.json` | `desktop/Cargo.toml`, `desktop/shell/src-tauri/tauri.conf.json` |
| Checked by | `ci.yml` | `desktop.yml`, which also builds the packages |
| Files | Source, `SHA256SUMS` | Installer for Windows, `.deb`, `.rpm`, AppImage, `SHA256SUMS` |
| Notes | The version's section of `CHANGELOG.md` | What to download and how to check it |

A tag with a suffix (`-preview.30`, `-rc.1`) makes a pre-release.

> How desktop versions are counted and how the application learns of them is being changed. The step marked `SEAM` in `release.yml` is where that joins.

## The server

1. In `CHANGELOG.md`, take `(unreleased)` off the version and set the date. The next change starts a new section above it. The format is read by **Settings, About**: `## [x.y.z] - date`, `### Added`, `- one item`.
2. The version in `server/package.json` and the fallback in `server/index.js` are the same.
3. Read what the release will say: `node scripts/release-notes.mjs v3.0.0`.
4. On `main`, with `ci` green: `git tag -a v3.0.0 -m "ghostdev 3.0.0"`, `git push origin v3.0.0`.

## The desktop application

1. Tag: `git tag -a desktop-v0.1.0-preview.30 -m "ghostdev desktop 0.1.0 preview 30"`, then push the tag.
2. `desktop` builds, installs and photographs it, in up to an hour. When it passed, `release` publishes. Nothing is published from a run that failed.
3. Look at the artifact `installer-screens`, install one of the packages, open it.

## When it went wrong

- Publishing failed, the build passed: Actions, `release`, **Run workflow**, with the tag. It replaces files and never makes a second release.
- The version itself is bad: mark the release as a pre-release or delete it, and release a new version. Never move a tag that was published: people compare checksums.
