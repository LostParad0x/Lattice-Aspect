# Lattice Aspect: the name, the mark and what kept the old name

On 2026-11-21 the product's name changed from Agentic OS to **Lattice Aspect** (the owner’s brief of that day, kept as
`docs/design/lattice-aspect/brief-2026-11-21.md` beside the two reference pictures). Both words, this capitalisation.
Lattice is the connected structure of agents, projects, tools and knowledge; Aspect is the views a person works with it
through. An optional line for an introduction: "A personal workspace for your agents, projects, and knowledge."
(`PRODUCT_LINE` in `shared/brand.ts`). It is not a tagline that must appear anywhere.

Agents keep their names, marks and colours. Feature names did not change. This is a local change of identity: it is no
claim of trademark clearance, and the repository, its licence and its remote keep their names.

## What changed and what did not

**What a person reads says Lattice Aspect:** the top bar, window titles, the tray, the app menu and dialogs, Windows
notifications, the installer, the uninstall entry and the shortcuts, the Home Screen app's name, the pairing page, the
tour, Settings, every message the service and the page show, and what the app tells the agents it runs.

**What a program reads kept its name,** so a build with the new name opens the same data and installs over the same
installation. `scripts/check-brand.mjs` (part of `npm run lint`) holds the line between the two: the earlier name may
stand in the app's strings only where its `KEPT` list names the place and why.

| Kept | Where | Why |
|---|---|---|
| The repository, its folder and remote (`Agentic-OS`), the package (`agentic-os`) | `package.json`, git | Paths, scripts and the desktop shell's repository check name them |
| The Windows app id `local.lattice.agentic-os` | `electron-builder.json`, `desktop/identity.ts` | The installer's GUID is derived from it (`1065a324-6bcf-5553-84c5-ab519aed7d54`), and Windows files the taskbar button, notifications and shortcut under it |
| The program: `%LOCALAPPDATA%\Programs\Agentic OS\Agentic OS.exe`, `Uninstall Agentic OS.exe` | `executableName` in `electron-builder.json` | `release.mjs`, `quit-app.ps1` and `open-app.ps1` name the path; the single-instance lock and an in-place upgrade follow it |
| The installer file `Agentic-OS-Setup-<version>.exe` | `electron-builder.json` | `release.mjs` finds it by that name, in snapshots too |
| The desktop shell's profile `%APPDATA%\Agentic OS` (and `Agentic OS Shared` for a copy) | `desktop/identity.ts` | Electron would derive it from the app's name: it is named outright, before the single-instance lock, so `desktop.json`, the page's storage and the sign-in cookie stay |
| Per-user folders: `~/.agentic-os`, `%LOCALAPPDATA%\Agentic OS`, `%LOCALAPPDATA%\Agentic OS MCP`, `Documents\Agentic OS` | `server/lib/user-paths.ts`, `server/platform/mcp-readiness.ts`, `server/starters/routes.ts` | Data, leases, keys and projects are already there |
| `AGENTIC_OS_*` and `AOS_*` variables, `x-agentic-os-*` headers, `aos.*` storage keys and cookies, `agentic-os` ids in files and formats (`agentic-os.issue-bundle`, origin `agentic-os`), issue key prefixes | throughout | Configuration, stored data and files other tools write |
| The Claude relay's session name, the relay and handoff lines, the summary session's name | `server/agents/relay-note.ts`, `runner.ts`, `server/projects/summary.ts`, `shared/orchestration.ts` | Claude Code and Codex record them with each message and the app recognises its own messages by them. To change with a real round trip watched, not before |
| The git author of integrations (`Agentic OS <agentic-os@localhost>`) | `server/orchestration/worktrees.ts` | A repository's history already holds it |
| The MCP gateway's instructions, tool descriptions and log line | `server/mcp-gateway/` | Its contract with assistants outside the app, which were shown and approved those words |

**What is read under both names.** Text the app writes into agents' conversations and reads back out of saved ones is
written with the new name and read with either: a team or room delivery's opening words and its open-floor line
(`shared/rooms.ts`), the notes a local model's saved conversation carries (`server/agents/managed/local-context.ts`),
and the reason a restart leaves on a paused Team Run (`server/notifications/center.ts`). `scripts/quit-app.ps1` finds
the app's window titled "Lattice Aspect" or "Agentic OS", so an install made from this source closes a build from
before the change.

**Records keep the name they were written with:** transcripts, notes, the event log, receipts, snapshots, issue
evidence, release records, and the dated documents under `docs/`. Comments in the code say "Agentic OS" where they were
written before the change; they are not a product surface and were left.

## The mark

Three ribbons woven round a four-point star (the owner’s brand board of 2026-11-23, kept as
`docs/design/lattice-aspect/brand-direction-2026-11-23.webp`; his "Yes, roll it out" on the first vector proof that
day). A violet ribbon sweeps in from the left, a periwinkle one stands over the top, and a third runs along the bottom
from violet to a cyan end; each passes over one and under another, and the darker strands are their far sides. The
board reads it as people, agents and the workspace they share, joined into one. It replaced the swept violet L of
2026-11-21, whose sources are in the repository's history.

- **Sources**, drawn against the board: `brand/lattice-aspect-mark.svg` (64 px and over: the ribbons with their rims,
  shade and glass edges), `brand/lattice-aspect-mark-small.svg` (48 px and under: fuller ribbons, plain light, a larger
  star) and `brand/lattice-aspect-orbit.svg` (a ring, five nodes and the star's glow, which may sit behind the large
  mark on a dark surface at 128 px and over). In a source, shapes are painted back to front and that order is the
  weave; the shapes marked `data-weave` are the ones the one-colour mark is cut from.
- **Everything else is made from them** by `node scripts/brand-assets.mjs`: the one-colour marks and lockups in
  `brand/`, the PNGs in `brand/png/`, the Windows icons in `desktop/assets/`, the Home Screen tiles in `client/public/`
  (the mark in its orbit on Obsidian), the pages' favicon and `client/src/brand/mark-art.ts`. `brand/manifest.json`
  lists each with its hash. `--check` (run by `server/__tests__/brand-assets.test.ts`) says whether the text outputs
  are current.
- **In the page** it is `<LatticeMark>` (`client/src/brand/LatticeMark.tsx`): `variant="color"` is the fixed artwork,
  `variant="mono"` the weave in the text colour around it. It picks the small drawing up to 48 px. The colour artwork
  has a near-white star, drawn for a dark surface; on a light one the ribbons hold and the star does not.
- **Colour.** The mark's colours are its own and the same in every theme, as an agent's hue is: a theme never recolours
  it, and it recolours nothing. The board's palette: Obsidian `#0B0912`, Void `#141022`, Amethyst `#35245A`, Iris
  `#7E4DFF`, Lilac `#B992FF`, Nova `#D7C4FF`, Starlight `#F4EEFF`, Cyan `#4CC9FF`. It is the brand's palette, not a
  theme: Signal, the default theme, is unchanged.
- **The name beside it** is real text in the interface's display face. In the lockup files it is drawn as paths, after
  the board's wide capitals with their open A (`GLYPH` in the script), so a lockup needs no font: on one line
  (`lattice-aspect-lockup*.svg`) and stacked, LATTICE over ASPECT (`lattice-aspect-lockup-stacked*.svg`).
- **The tray** takes the small mark for the taskbar it sits on: `tray-on-dark.ico` or `tray-on-light.ico` (the same
  ribbons with a deep star), by Windows' own light or dark (`nativeTheme.shouldUseDarkColorsForSystemIntegratedUI`),
  which is not the app's theme.
- **Not taken from the board yet:** its line "Think freely. Build together." (`PRODUCT_LINE` is unchanged), its palette
  as an app theme, and the five-step animation of the mark assembling. The mark in the interface never moves.

The A marks of the earlier name (the gold A and the three motif versions of it) are retired. The motifs themselves
(Signal, Constellation, Ember) are unchanged apart from the mark and the name no longer being set in capitals.

## When the name appears in new work

Use `PRODUCT_NAME` from `shared/brand.ts` where a name is assembled, or write Lattice Aspect in a sentence. A branch
written before the change brings "Agentic OS" back in its strings: `npm run lint` lists each one at landing.
