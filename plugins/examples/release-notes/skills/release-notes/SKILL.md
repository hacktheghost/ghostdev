---
name: release-notes
description: Write release notes from the commits since the last tag. Use when the user asks for release notes, a changelog entry or a summary of what changed since a version.
---

# Release notes

1. Find the last tag with `git describe --tags --abbrev=0`. Without tags, ask the user where to start.
2. Read what changed with `git log --no-merges --format='%h %s' <tag>..HEAD`. Open the diff of a commit when its subject does not say what a user would notice.
3. Leave out what nobody outside the project notices: refactoring, tests, formatting, internal tooling.
4. Group the rest under **Added**, **Changed**, **Fixed** and **Removed**, and drop empty groups. Put anything that breaks existing use first, under **Breaking**, with what to do about it.
5. Write one line per change, from the point of view of the person who uses it, with the short commit id in parentheses.
6. If the repository has a `CHANGELOG.md`, follow its style and show the entry before writing it there.

Do not create a tag, a commit or a release unless the user asks for it.
