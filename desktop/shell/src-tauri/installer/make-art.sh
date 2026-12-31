#!/usr/bin/env bash
# Draws the panel at the left of the Windows installer (panel.png) from the brand files. It is
# drawn once, at three times its size on a 100 % screen (248x460): ui.nsh scales it down with
# GDI+ to the exact pixels of the user's display, so it is sharp at any scale. Buttons and check
# boxes are drawn by ui.nsh itself and need no pictures.
#
# Needs ImageMagick 7 and no font: wordmark.svg holds the name as outlines, made from Selawik
# Semibold and Regular (Microsoft, SIL Open Font License 1.1). Run it again after the brand
# changes; the result is committed, so a build needs neither.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
brand="$here/../../../../web/brand"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
W=744 H=1380

# ImageMagick's own SVG reader drops gradients, so the body is a mask over a gradient of ours and
# the eyes are laid on top.
sed 's/<g fill.*<\/g>//; s/fill="url(#g)"/fill="#fff"/' "$brand/ghost.svg" > "$tmp/body.svg"
sed 's/<path[^>]*\/>//; s/<defs>.*<\/defs>//' "$brand/ghost.svg" > "$tmp/eyes.svg"
for part in body eyes; do magick -background none -density 900 "$tmp/$part.svg" -resize 366x366 "$tmp/$part.png"; done
magick -size 366x366 -define gradient:angle=135 gradient:'#FFF4CC-#F6DC86' \
  \( "$tmp/body.png" -alpha extract \) -alpha off -compose CopyOpacity -composite \
  "$tmp/eyes.png" -compose over -composite "$tmp/ghost.png"
magick -background none -density 300 "$here/wordmark.svg" -resize x138 "$tmp/word.png"

# Terminals side by side, barely there: what the product is.
pane() { # x y w h butter-width grey-widths...
  local x=$1 y=$2 w=$3 h=$4; shift 4
  printf 'fill #FFFFFF09 stroke #FFFFFF14 stroke-width 2 roundrectangle %d,%d %d,%d 18,18 stroke none ' "$x" "$y" $((x + w)) $((y + h))
  printf 'fill #F6DC8666 roundrectangle %d,%d %d,%d 5,5 ' $((x + 30)) $((y + 36)) $((x + 30 + $1)) $((y + 46)); shift
  local line=$((y + 72)) n
  for n in "$@"; do printf 'fill #FFFFFF1C roundrectangle %d,%d %d,%d 5,5 ' $((x + 30)) "$line" $((x + 30 + n)) $((line + 10)); line=$((line + 36)); done
}
panes="$(pane 72 1010 290 250 88 200 150 214 96) $(pane 382 1010 290 250 60 170 210 120 188) $(pane 72 1280 600 240 120 380 460 300)"

magick -size "${W}x${H}" gradient:'#2A2D37-#16181D' \
  \( -size 1240x1240 radial-gradient:'rgba(246,220,134,0.17)-rgba(246,220,134,0)' \) -gravity north -geometry +0-110 -compose over -composite \
  -gravity northwest -draw "$panes" \
  \( -size "${W}x480" gradient:'rgba(22,24,29,0)-rgba(22,24,29,1)' \) -gravity south -geometry +0+0 -composite \
  "$tmp/ghost.png" -gravity north -geometry +0+318 -composite \
  "$tmp/word.png" -gravity north -geometry +0+726 -composite \
  -gravity northwest -fill '#FFFFFF12' -draw "rectangle $((W - 3)),0 $W,$H" \
  -alpha off -depth 8 -strip -define png:compression-level=9 "PNG24:$here/panel.png"
magick identify "$here/panel.png"
