# Themes

Agentic OS's look is a theme: data that says which colours, materials, corners and faces the app uses. Signal, the
violet on black glass the app has had since 2026-10-28, is the default theme and one of five that ship. This document is
for whoever changes the app's styling or the theme system. What the owner sees and does is in "Using themes"; the rest
is how it is built and the rules that keep every screen themable.

Status (2026-11-21): on `main` and installed with the rebuilt shell (build in `docs/UPGRADE-PROGRESS.md`); not yet tried by
the owner. What was checked and what was not is in "Checked, and not" at the end.

## Using themes

**Where.** Settings › Appearance › Theme shows which theme this window has and where that choice comes from, applies a
saved theme, turns on Follow system and Reduce transparency, and opens Theme Studio. Theme Studio is a tool in the Panel
Library (Add a tool, or the palette's "Open Theme Studio"): it docks, tabs, floats or opens in its own window like any
panel. The palette also has "Apply theme: …" for each saved theme, "Exit theme preview", "Restore the Signal theme here"
and "Safe appearance on or off".

**The five that ship.** Signal (the default: violet on black glass), Constellation (starlight, the crew as a network),
Ember (copper on dark metal), Paper (light) and Contrast (opaque dark, strong edges, least decoration). They cannot be
changed; editing one starts a copy.

**Three things that are kept apart.**

| Thing | What it is | What changes it |
| --- | --- | --- |
| A saved theme | A name and its saved versions, in your library | Save copy, Save & apply, Import, Rename, Delete |
| Where themes apply | For the application, a workspace or this device: one saved version, or a dark one and a light one that follow the system | Save & apply, Apply in the library or Settings, the palette's Apply theme |
| The draft | What Theme Studio is editing. Local and unapplied | Every control, Undo, Redo, Reset, Discard changes |

Opening Theme Studio, choosing a theme in its library and editing change only the draft. Nothing else on screen changes
until you press Preview in this window, Save & apply or Apply.

**Editing.** The Library lists the built-ins and yours; choosing one opens it in the editor. The Editor has Basics (dark
or light, the motif, the accent, background, panel and text), then Surfaces, Accent and controls, Material and depth,
Shape, Typography, Status and data, Code and Terminal. Each control shows its value, a tag (Set: this theme sets it; Auto:
it follows the theme's other values) and a reset to the theme the draft started from. Pressing Set lets a value follow the
others again. "Find a setting" searches every setting; "N changed" shows only what differs. A slider drag is one Undo
step. The Preview shows sample versions of the workspace, Home and Usage, Issues and Releases, a conversation, controls
and overlays, and code and a terminal, at desktop or narrow width. Nothing in a preview is live.

**Readability.** The editor checks text and controls on the surfaces they are drawn on (4.5:1 for text, 3:1 for marks,
focus and boundaries) and lists what is hard to read, each with a colour that would pass; the colour changes only when you
press it. A theme with warnings can still be saved and applied: the button says "Apply with readability warnings". Behind
see-through glass the check uses the background colour and says that it cannot see a bright backdrop scene.

**Trying and saving.**

| Button | What it does |
| --- | --- |
| Preview in this window | Lays the draft over this window only. A strip at the top, in colours of its own, has Exit preview and Save & apply; Escape also leaves it. Other windows, devices and anything saved are untouched. Closing the panel or the window ends it |
| Save copy | Saves the draft as a new theme in your library. Applies nothing |
| Save & apply | Saves the draft (a new version of your theme, or a new theme if it started from a built-in) and applies that version to the place chosen under "Apply to", as one step |
| Discard changes | Puts the draft back to the theme it started from and ends a preview |

Unsaved changes are kept on this device a moment after you stop editing and offered back the next time the studio opens.
They are never applied by themselves.

**Where a theme applies.** A window shows, in this order: this device's own choice, then its workspace's theme, then the
application default, then Signal. "This device" is as fine as the app can tell clients apart: This PC (the desktop app),
Browser tabs (all tabs share one choice) and each paired device. A workspace's theme goes with it into its own window and
into its panels' windows. Home keeps the theme of the last workspace shown in the main window, including after a restart.
If that workspace is gone or none has been opened, Home uses the device or application choice. If a choice you save is hidden by a nearer one, the studio and Settings say which, and offer to
clear it. A choice names the version you saved: saving a newer version of a theme for one workspace does not
change another workspace that uses the earlier one.

**Follow system.** For any of the three places, choose a theme for Windows dark mode and one for light mode (Signal and
Paper to begin with). The window changes when Windows does.

**Reduce transparency.** A setting for this device, never part of a theme: panels and menus become solid and nothing is
blurred. "As Windows" follows the system where the browser reports it.

**Files.** A saved version exports as `<name>.agentic-theme.json`: the theme's name, description and its own values, and
nothing about your workspaces, devices or settings. Import checks the file first (at most 256 KB, this format only, typed
colours and bounded numbers, no CSS, scripts, web addresses or fonts), shows what it is and whether it reads, and adds it
as a new theme without applying it. "Add & apply" applies it where the dialog says.

**Getting back.**

| Problem | Way back |
| --- | --- |
| A preview you cannot read | The strip's Exit preview, or Escape |
| A saved theme you cannot read | Ctrl+Alt+Shift+0 (the safe appearance: Signal whatever is saved, nothing changed), or open the app's address with `?theme=safe`. Its strip offers "Show the saved theme" and clearing this device's choice; Settings and the palette can then apply another theme |
| You want the look the app shipped with | The palette's "Restore the Signal theme here" |
| A theme's saved version is gone, or its data cannot be read | The window shows Signal and says so; the choice is left for you to change, and unreadable data is kept on disk beside the store |
| The service is not answering | The window keeps the look it last had. You can keep editing; saving waits |

**What a theme does not change.** Layouts, agents, tasks, messages, permissions, the interface and text sizes, the
navigation width, motion, the backdrop's kind, an agent's or a provider's own colour, web pages in the Browser panel,
images and 3D models, and dialogs that belong to Windows.

## How a theme reaches the screen

1. **The data** (`shared/themes.ts`). A theme's appearance is `{ schema, kind, motif, values, gradient? }`: dark or
   light, a motif (the decoration: Signal's traces, Constellation's network, Ember's heat, or none) and the values its
   author set. Every token the theme does not set is derived from the others, so changing the accent moves a derived
   button ink and never one that was set by hand. No CSS text, selector, `url()` or font file can come from a theme:
   colours are hex literals, numbers are bounded, faces are ids of the ones the app ships.
2. **The compiler** (`compileTheme`). One pure function turns an appearance into the `--th-*` custom properties, the
   colours the terminal, the editor and the desktop shell take, and the readability findings. Reduce transparency is an
   input to it, not part of a theme.
3. **The theme host** (`client/src/themes/runtime.ts`). Each document (the main window, a workspace window, a panel
   window, the touch page) has one. It works out which saved theme its document shows, compiles it and writes the
   properties, `data-theme` (dark or light), `data-identity` (the motif) and `color-scheme` on that document's root. It
   is the only writer of those. A preview is laid over one host only and is never saved.
4. **The token file** (`client/src/styles/theme-tokens.css`). Every `--th-*` property at its Signal value, generated
   from the built-in theme, so a page with no saved theme paints Signal with no script. A test fails when it drifts.
5. **The bridge** (the first block of `client/src/styles/ide-depth.css`). The names the stylesheets use
   (`--fg-*`, `--line-*`, `--ide-*`, `--hz-*`, `--dp-*`, `--fr-*`, `--sw-*`, `--bg-*`, `--ok`, `--warn`, `--danger`,
   radii, gaps, faces) are given there from `--th-*`. It applies to the workspace as it ships (the frame and an identity
   on). The token blocks in the earlier sheets are what `?frame=off` and `?identity=off` still show; they are not themed.

## Colouring a stylesheet

A rule never holds a colour literal. It uses a name from the bridge, or one of the four ideas below with an alpha. This
is what lets one stylesheet serve a dark and a light theme.

| You want | Write | Never |
| --- | --- | --- |
| Text | `var(--fg-0)` main, `--fg-1` secondary, `--fg-2` muted, `--fg-3` faint | `#fff`, `rgba(255, 255, 255, 0.7)` |
| Text on the filled accent button | `var(--dp-accent-ink)` | `#000`, `#fff` |
| A surface lifted off its panel (a card, a hover, a pressed key) | `var(--dp-raised)`, `var(--dp-raised-hi)`, or `rgb(var(--th-veil-rgb) / 0.05)` for another strength | `rgba(255, 255, 255, 0.05)` |
| A recess (a field, a code well, a track) | `var(--dp-well)` | `rgba(0, 0, 0, 0.3)` |
| A border or divider | `var(--line-1)` hairline, `--line-2` subtle, `--line-3` strong, or `rgb(var(--th-veil-rgb) / A)` | `rgba(255, 255, 255, 0.1)` |
| Light falling on a surface (a lit top edge, a gloss, a specular dot) | `rgb(var(--th-sheen-rgb) / A)` | the veil: on a light theme a veil is dark |
| A shadow | `rgb(var(--th-shade-rgb) / calc(A * var(--th-shade-k)))`, or `var(--dp-shadow)`, `var(--dp-shadow-overlay)` | `rgba(0, 0, 0, 0.5)` |
| A scrim behind a dialog | `rgb(var(--th-shade-rgb) / A)` (no `--th-shade-k`: a scrim dims by the same amount in any theme) | |
| An opaque surface (a sticky header, something that must hide what scrolls under it) | `var(--ide-panel)`, `var(--ide-raised)`, `var(--ide-raised-2)`, `var(--ide-bg)` the stage, `var(--ide-editor)` | `#0f0f12` |
| The accent | `rgb(var(--id-rgb) / A)`, `rgb(var(--id-2-rgb))`, `rgb(var(--id-hi-rgb))`, `rgb(var(--id-lo-rgb))`; `var(--accent)`, `var(--accent-strong)`; the wash `var(--dp-accent-wash)` | `#a970ff`, `rgba(169, 112, 255, 0.2)` |
| A signal | `var(--ok)`, `var(--warn)`, `var(--danger)`, `var(--info)`; with alpha `rgb(var(--th-status-ok-rgb) / A)` (`-warn-`, `-danger-`, `-info-`) | `#f5a623`, `rgba(245, 166, 35, 0.12)` |
| A chart series that is not an agent, a provider or a signal | `var(--th-series-1)` … `var(--th-series-8)` | the accent for every series |
| Corners | `var(--dp-r-panel)`, `--dp-r-card`, `--dp-r-ctl`, `--dp-r-tag` | `border-radius: 12px` on a themed surface |
| A face | `var(--font-ui)`, `var(--font-display)`, `var(--font-mono)` | a family name |

The veil and the shade can be told apart by asking what the colour is for. White at 5% behind a row is a veil (it lifts
the row; on paper the same row is lifted by a little ink). White at 7% along a panel's top edge is a sheen (light, white
on paper too). Black under a menu is a shade.

Three kinds of colour are **not** the theme's and keep their literals, each with a comment saying which kind it is:

- **Identity**: an agent's slot colour (`shared/identity.ts`, `--ident`), a provider's mark (`--claude`, `--codex`,
  `--pa-*`), a runtime's colour in Usage (`rt-*`). A theme never rewrites them. Where one is hard to read on a light
  surface it gets a backplate or an outline, or a documented light variant under `html[data-theme='light']`. Write a
  light variant as `:is(html, .th-scope)[data-theme='light'] .rt-grok { … }` (the `.th-scope` half makes Theme Studio's
  preview of a light draft take it too), keep the same hue, only deepened, and mark each declaration
  `/* identity: light variant */`. The variants so far: Grok's and Cursor's marks (`.ag-mark.p-grok`, `.ag-mark.p-cursor`
  in `styles/agents.css`) and the Codex, Grok and Cursor Usage series (`.rt-codex`, `.rt-grok`, `.rt-cursor` in
  `platform/usage-page.css`), stepped Grok darkest, then Codex, then Cursor so the three greys stay apart on white.
- **Masks**: a `mask-image` or a mask's SVG uses black and white as alpha, not as colour.
- **The mark**: the Lattice Aspect logo's violet, in `client/src/brand/mark-art.ts` (written from `brand/*.svg`), never
  in a stylesheet: the mark is the same in every theme (`docs/BRAND.md`).

The issue colours (`--is-st-*`, `--is-ty-*`, `--is-pr-*` in `issues/issue-colors.css`) are a semantic palette, one hue
per status, type and priority always beside its word: a theme does not recolour them, and a light theme takes their light
variant in that file (`:is(html, .th-scope)[data-theme='light']`, the same hues deepened to 4.5:1 as text on their own
tint).

Rules for whoever edits a sheet:

- Never define a `--th-*` property in a stylesheet, and never use a `--th-*` name the compiler does not give
  (`client/src/themes/__tests__/tokens-file.test.ts` checks both).
- A light theme is selected by `html[data-theme='light']`; a rule should need it only for an identity variant.
- `forced-colors` and reduced motion keep their existing rules. Reduce transparency arrives as values (`--th-panel-a`
  becomes 1, `--th-blur` becomes `0px`) and as `html[data-material='solid']`; do not test for it another way.
- Sizes stay on the type scale (`--fs-0` … `--fs-4`), as before.

## The token names

`shared/themes.ts` `TOKENS` is the list: each has a key (`surface.panel`), a group, a label, bounds and its derivation.
A key becomes a property by replacing dots and capitals with dashes (`accent.fillHi` is `--th-accent-fill-hi`); every
colour also has an `-rgb` twin holding `r g b` for use with an alpha. The compiler adds a few that no theme sets directly:

| Property | What it is |
| --- | --- |
| `--th-veil-rgb`, `--th-sheen-rgb`, `--th-shade-rgb`, `--th-shade-k`, `--th-glow-k` | The four ideas above and the strength of glows |
| `--th-solid-panel`, `-overlay`, `-raised`, `-raised-hi`, `-well`, `-nav` (each with `-rgb`) | The surfaces flattened onto what is behind them |
| `--th-panel-a`, `--th-overlay-a`, `--th-blur`, `--th-blur-overlay` | The material: 1 and `0px` when solid or when transparency is reduced |
| `--th-stage-deep`, `--th-stage-image` | The page behind the stage, and the theme's optional gradient over it |
| `--th-font-ui`, `--th-font-heading`, `--th-font-mono`, `--th-weight-ui`, `--th-weight-heading` | The faces |
| `--th-space-k`, `--th-scheme` | The spacing multiplier, and `dark` or `light` |

## Known limits

- **The window frame needs a rebuilt desktop shell.** The title bar, the caption buttons and the colour a window shows
  before its page loads follow the theme only in a shell that has `window.setAppearance` (`desktop/main.ts`,
  `parseAppearance` in `desktop/policy.ts`): three opaque hex colours, from the main window's own page, for that window.
  An older shell keeps Signal's frame colours and everything else works. At startup the frame shows Signal's colour
  until the page has run, in any shell: the shell cannot know the theme before the page does.
- **A panel window's first instant.** A workspace or panel window opens with the background the main window last
  reported and gets its own theme host in the same step its content arrives; a light theme can still show the dark
  fallback of `popout.html` for an instant before that.
- **`?frame=off` and `?identity=off` are not themed.** They show the older looks for comparison, dark only.
- **Motifs are decoration written for dark themes.** Constellation's and Ember's cores are mixes of the accent and a
  sheen; on a light theme they are faint. The motif still shows only real activity.
- **The 3D graph keeps its space look on a dark theme** and changes only on a light one (the theme's stage, no bloom,
  no night sky). Cluster colours keep their order and are darkened for display on a light stage.
- **Content is not recoloured**: web pages in the Browser panel, images, PDFs, 3D models, and Windows' own dialogs.
- **Identity colours have a light variant only where one was needed** (the Grok, Cursor and Codex marks and their Usage
  series, listed under "Colouring a stylesheet"). A new provider or runtime colour needs its own.
- **The issue colours are the owner's own palette**, not the theme's (2026-11-20: one hue per status, type and priority,
  always beside its word; `client/src/issues/issue-colors.css`). A theme does not change which hue means what. They have
  a light variant so they read on a light theme; Inbox's violet is fixed and does not follow a theme's accent.

## Checked, and not

Checked on a stand-in (fake data, no providers), in headless Edge, from this branch's build:

- Signal, Constellation and Ember against 46 screenshots of the app before the change (Home, the busy team workspace,
  the palette, Settings at 1920 and 3440, and 15 tools at 1920): the same apart from the deliberate differences in
  `docs/DECISIONS.md`. Screenshots differ by a few pixels between any two loads, so this was by eye, region by region.
- Paper and Contrast on the busy workspace, the palette, four Settings pages, a menu, toasts, every tool panel and
  Theme Studio with its six scenes.
- The whole workflow in a browser, 16 steps (open, edit, undo, readability repair, preview in one window, Save & apply
  to a workspace, switching workspaces, Settings, Follow system, export and import, a second client profile, two
  editors in conflict, deleting a theme in use, the safe appearance, the service going away, the keyboard).
- While dragging a slider with the preview on, the page made no theme request and nothing in the dock was remounted
  (the same 13 dock, panel and editor elements before and after).

Not checked:

- **The installed desktop app.** Nothing was installed, so the real window frame, real workspace windows and panel
  windows on real monitors, and the first paint in the shell have not been seen.
- **A real paired device.** The touch view's theme choice was exercised with a second browser profile only.
- **A live terminal.** Its colours follow the theme by setting the terminal's theme option; a terminal that had been
  started was not on screen during a theme change, because starting one launches a real shell.
- **Windows' forced colours and its reduced-transparency setting**: the rules and the setting exist; neither was turned
  on in Windows to look.
- **Motion and pointer effects** under each theme: stills only.
