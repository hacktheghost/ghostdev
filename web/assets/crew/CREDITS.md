# Crew role portraits

96 role portraits (`<role id>.webp`, 256 px) used as member avatars in crews. The ids match
`server/data/roles.json`. Original artwork for this project, generated with Google's Gemini
image model from the project's own style prompts and curated by hand. They carry identity
only: member state and activity are always drawn from live server data.

The software engineering family (`auditor`, `backend`, `database`, `frontend`, `lead`, `ml`,
`mobile`, `product`, `qa-automation`, `release`, `researcher`, `scrum`, `sre`, `treasury`) was
drawn with the mint accent of the previous brand (`#3de3a0`). Those fourteen were recoloured to
the butter of the current one: every pixel with a hue of 135 to 180 degrees took the hue of
`--accent-text` (`#f6dc86`), with its saturation and value scaled to that colour's.

The network family (`dns`, `firewall`, `net-architect`, `net-automation`, `net-engineer`, `noc`,
`vpn`, `wireless`) was drawn with a turquoise accent (about `#3fd0e0`) that read as the old
brand next to the rest of the interface. Those eight were recoloured the same way: every pixel
with a hue of 160 to 205 degrees took the hue of `--accent-text`, with its saturation and value
scaled from the turquoise to that colour's, and was saved again as WebP (quality 90).

The other families keep their own accent colour.
