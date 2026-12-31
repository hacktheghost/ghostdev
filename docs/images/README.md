# The pictures of the README

They are the real interface on a throwaway server ([how that works](../qa/README.md)). The project, its code and its numbers are made up, the agents are the stand-in of the tests, and the terminal really ran the tests it shows. No picture comes from anybody's own ghostdev.

To make them again after the interface changed, on Linux with ttyd, Chromium and ImageMagick with WebP:

```sh
scripts/ui-stack.sh --open --ttyd --fake-agent --fake-clis --calm-usage --fake-load --label devbox \
  -- node scripts/readme-shots.mjs --out /tmp/readme
scripts/ui-stack.sh --open --ttyd --fake-provider --label devbox \
  -- node scripts/readme-shots.mjs --providers --out /tmp/readme
```

**Look at every one** for the name of your machine, your folders and your accounts. Then:

```sh
for name in workspace review crew company machine providers phone-list phone-terminal phone-crew; do
  convert /tmp/readme/$name-*.png -quality 86 docs/images/$name.webp
done
```

`social-preview.png` (1280 by 640) is what a link to the repository shows on other sites. GitHub takes it only by hand: Settings, General, Social preview.
