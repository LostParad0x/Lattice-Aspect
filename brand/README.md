# Lattice Aspect brand assets

The mark and everything made from it. What the name and the mark are, and what kept the earlier name, is in
`docs/BRAND.md`; the pictures the mark was drawn against are in `docs/design/lattice-aspect/` (references, never
production files).

## Make everything again

```bash
node scripts/brand-assets.mjs
```

It needs Edge or Chrome on the PC for the PNG and ICO files (`BRAND_BROWSER` names another executable) and writes only
what changed. `node scripts/brand-assets.mjs --check` draws nothing and says whether the text outputs are current.

## What is here

| File | What it is |
|---|---|
| `lattice-aspect-mark.svg` | **Source.** The full-colour ribbon mark, for 64 px and over |
| `lattice-aspect-mark-small.svg` | **Source.** The mark for 48 px and under: fuller ribbons, plain light, a larger star |
| `lattice-aspect-orbit.svg` | **Source.** The ring, five nodes and glow that may sit behind the large mark on a dark surface |
| `lattice-aspect-mark-mono.svg` | The weave in `currentColor`: inline in a page, or coloured by its host |
| `lattice-aspect-mark-light.svg`, `lattice-aspect-mark-dark.svg` | The weave in one fixed colour: light for a dark surface, dark for a light one |
| `lattice-aspect-lockup.svg`, `lattice-aspect-lockup-on-light.svg` | The mark with the name on one line, for a dark and for a light surface |
| `lattice-aspect-lockup-stacked.svg`, `lattice-aspect-lockup-stacked-on-light.svg` | The mark with LATTICE over ASPECT; on a dark surface the mark sits in its orbit |
| `png/` | Transparent PNGs: the mark at 64 to 1024 px, the mark in its orbit at 256 and 512 px, the small mark at 16 to 48 px, the lockups 256 and 512 px high |
| `manifest.json` | Every file the command writes, with its role, size and SHA-256 |

Made by the same command, in the places the app reads them from: `desktop/assets/icon.ico` and `icon.png`,
`desktop/assets/tray-on-dark.ico` and `tray-on-light.ico`, `client/public/icon-192.png`, `icon-512.png` and
`apple-touch-icon.png` (opaque tiles, since a Home Screen has no alpha), the favicon inline in `client/index.html` and
`client/touch.html`, and `client/src/brand/mark-art.ts` for the page's `<LatticeMark>`.

## Rules

- Edit only the three sources. Every other file is written by the command and is never edited by hand.
- A source holds shapes and gradients only: no image, no filter, no link, no text. Every id starts with the file's
  prefix (`la-`, `las-`, `lao-`). Shapes are painted back to front, and that order is the weave.
- The transparent files have no background or shadow. Obsidian `#0B0912` is painted only into the opaque Home Screen
  tiles. The orbit and its glow are for a dark surface.
- The name in the lockups is drawn as paths by the command, so the files need no font. In the interface the name is
  always real text beside the mark.
