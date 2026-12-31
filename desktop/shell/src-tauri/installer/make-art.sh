#!/usr/bin/env bash
# Draws the pictures of the Windows installer from the brand files: sidebar.bmp (welcome and
# finish pages, 164x314) and header.bmp (the other pages, 150x57). NSIS takes 24-bit BMP only.
# Needs ImageMagick 7 and DejaVu Sans. Run it again after the brand changes; the results are
# committed, so a build needs neither.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
brand="$here/../../../../web/brand"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
bold=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf
plain=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf
# ImageMagick's own SVG reader drops gradients: the mark is drawn in one butter tone.
sed 's/fill="url(#g)"/fill="#F8E39A"/' "$brand/ghost.svg" > "$tmp/ghost.svg"
magick -background none -density 600 "$tmp/ghost.svg" -resize 400x400 "$tmp/ghost.png"
magick -background none -font "$bold" -pointsize 84 -kerning -3 -fill '#FCEDB1' label:ghost "$tmp/a.png"
magick -background none -font "$plain" -pointsize 84 -kerning -3 -fill '#9AA0AD' label:dev "$tmp/b.png"
magick "$tmp/a.png" "$tmp/b.png" -background none -gravity south +append "$tmp/word.png"

# Drawn at four times the size and scaled down, for clean edges.
magick -size 656x1256 gradient:'#2A2D37-#131519' \
  \( -size 900x900 radial-gradient:'rgba(246,220,134,0.20)-rgba(246,220,134,0)' \) -gravity north -geometry +0-20 -compose over -composite \
  \( "$tmp/ghost.png" -resize 300x300 \) -gravity north -geometry +0+280 -composite \
  "$tmp/word.png" -gravity north -geometry +0+640 -composite \
  -fill '#F6DC86' -draw 'roundrectangle 288,790 368,796 3,3' \
  -resize 164x314! -type TrueColor "BMP3:$here/sidebar.bmp"

magick -size 600x228 xc:white \
  \( -size 180x180 xc:none -fill '#1B1D23' -draw 'roundrectangle 0,0 179,179 40,40' \) -gravity east -geometry +28+0 -composite \
  \( "$tmp/ghost.png" -resize 124x124 \) -gravity east -geometry +56+0 -composite \
  -resize 150x57! -type TrueColor "BMP3:$here/header.bmp"
magick identify "$here/sidebar.bmp" "$here/header.bmp"
