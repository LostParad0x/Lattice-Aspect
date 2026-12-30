# Modules and configuration contracts

Upgrade plan packages 1.10 (2026-11-10: the contracts, two modules wired) and 5.2 (2026-11-11: every module wired, the
Settings section, a new install's defaults). The app was built for one person on one PC and is now meant to be shared
. Two things follow: a feature must be able to be off without breaking the
rest, and nothing personal may be built in. This note sets the contracts for both and says how far the code follows them.

## The core

The core is the smallest set that gives a working app. None of it can be switched off.

| Part | Where |
|---|---|
| The service: one loopback listener, the host guard, the page key on every change, path scoping | `server/start.ts`, `server/app.ts`, `server/lib/` |
| Settings: `data/config.json`, its schema, version and migrations, per-user paths, Settings › Modules | `server/config.ts`, `server/config/`, `server/lib/user-paths.ts`, `server/modules/routes.ts` |
| The workspace frame: workspaces, the dock, the Panel Library, the palette, the navigation, Home without news | `server/workspaces/`, `server/spatial/routes.ts`, `client/src/workspaces/`, `client/src/panels/registry.ts` |
| Projects: the registry, vault discovery, the overview, summaries | `server/projects/`, `server/store.ts`, `server/vault.ts`, `server/seed.ts` |
| Conversations with at least one runtime: observed sessions, managed agents, rooms and teams (a team's own map included), the runner and its slots, pause | `server/agents/`, `server/providers/`, `server/orchestration/`, `server/pause/` |
| What a conversation needs around it: files, the terminal, attachments, notes and tasks, drafts, memory proposals, which conversations have been seen | `server/files/`, `server/terminal/`, `server/attachments/`, `server/notes/`, `server/drafts/`, `server/memory.ts`, `server/notifications/seen.ts` |
| Health in one place, connections and skills, the trust model and the vault's own tools, the first-run setup, starters, the usage readings | `server/health/`, `server/connections/`, `server/trust/`, `server/vault/`, `server/setup/`, `server/starters/`, `server/platform/` |

Judged core, and why: the **seen marks** (which turns the owner has seen) moved out of Notifications in 5.2, because the
conversation list and Home read them; **a team's map** (the Canvas panel scoped to a team) is the Team Workspace's and
reads the teams API, so it stays when the Canvas is off; **an agent's runtime activity, requests, context and changes**
(the `managed-*` panels) are the managed conversation's own records, not Live Activity; **Connections, skills and the
trust model** decide what every agent may use, so they are not optional; **the usage readings and their history** feed the
navigation and the alerts (with Notifications off the history keeps its own five-minute timer in `server/start.ts`); the
**outbox and handoffs** already have `orchestration.enabled`, and the **system readings** are small. Any of the last two
could become a module later; nothing asked for it.

## The optional modules

`shared/modules.ts` is the list, with each module's sentence on what it does and what turning it off stops (Settings
shows both). A module is on unless something switches it off:

```json
{ "modules": { "news": false, "voice": false } }
```

`AGENTIC_OS_MODULES_OFF=news,graph` (or `all`) does the same for one run (a stand-in, a test). A name that is not a module
and a value that is not `true` or `false` are each said once at start, by key, and change nothing. `GET /api/health`
reports every module with `on`, `wired` and, when it is not running, why (`why`: `file`, `env` or `new-install` for one
switched off; none for one that did not start). The off answer names what to undo: Settings and `data/config.json`, or,
for a module the variable switched off, `AGENTIC_OS_MODULES_OFF` itself, since the switch in Settings cannot undo that.

| Module | Off stops | New install |
|---|---|---|
| `voice` Voice | No call can start; the microphone, the Voice panel and its settings are gone; nothing of `data/voice/` is read at start. | on |
| `voice-talk` Voice talk | Calls are held on GPT-Live only; its routes (`/api/voice/talk/*`) and its audio socket (`/api/voice/calls/<id>/talk`) answer 404; the talk settings, speech engines and brain checks are gone; a speech server it started is stopped at the next start (recovery of what a crash left still runs while Voice is on). Its settings stay in `voice/settings.json`. Needs Voice. Off on every setup until turned on (`optIn`). | **off** |
| `remote` Remote door | The second listener never opens whatever `remote.json` says; its routes, settings and pairing requests are gone. | **off** |
| `graph` Graph | The Graph panel, the nine graph routes and the start-time rebuild of the vault's link map. | on |
| `canvas` Canvas | The Canvas panel and the ten `/api/canvas/*` routes; the export leaves the canvas out. A team's map still shows, without its "Agents canvas" button. | on |
| `news` AI news | The news service, its timer and its feeds; Home's news region. | on |
| `local-models` Local models | The twenty `/api/local/*` routes, launch profiles, the model manager, Local in every form and starter, a new Local agent (refused) and an existing one (not activated), a summary set to Local (refused at once with the reason; nothing is queued), the usage row's Local rows. | on |
| `local-media` Image and video (2026-11-22, cockpit plan M1 and the Generate tab of M3, with Creative Studio and the Advanced Workflow Editor, `docs/LOCAL-MEDIA.md`) | Its twenty-five `/api/local-media/*` routes, the Image and video panel and its place in the navigation, every ComfyUI start, health read, workflow or recipe sent and the memory guard's and the run follower's timers; nothing of `data/local-media/` is read (its installs, profiles, workflows, runs and logs stay). Takes the card tag from Local models' servers while that module is on (`uses`); off, launch profiles and endpoints stop asking about ComfyUI. | on |
| `mcp-gateway` MCP gateway | Everything under `/api/platform/mcp/`, the readiness list, setting an agent up for the gateway, Assistants in Connections, the gateway's three health checks and its port probe, the delivery key. The gateway's key opens no read. | **off** |
| `previews` Previews | The 3D and PDF viewers in the Media panel (never loaded); those files get the media size limit and an "open it outside" note. | on |
| `notifications` Notifications | The notification center and its 15-second check, its five routes, reminders in Tasks, Settings › Windows notifications; the desktop app stops asking. | on |
| `activity` Live Activity | The transcript collector, its two routes, the Live Activity and Change preview panels, the Graph's and the Canvas's activity marks, a conversation's Sources tab. | on |
| `issues` Issues and Releases (2026-11-19, `docs/ISSUES-RELEASES.md`) | Its 63 routes (`/api/issues/*`), the issues drop folder (not read; its files stay where they are), the Issues and Releases panels, the palette's issue commands and rows, the issue chips on tasks, "File an issue" on messages, the agents' issue tools, voice's three issue actions (`list_issues`, `get_issue`, `file_issue`: not offered at all, to GPT-Live, the talk brain or Hermes, rather than listed and refusing), the start-time recovery of Work on this, the reading of the release controller's records with the service's own observation (at start, 30 s later and every five minutes), the export and import; through the gateway the issue tools and `issue.changed`/`release.changed` answer `MODULE_OFF`; no notice. The touch view still loads through the door and says the module is off. Its data (`data/issues/`, the evidence under the attachments root) stays. **Stays core:** the build manifest, the loaded identity in `/api/health`, the Build check and the installer's identity confirmation and receipts. | on |
| `collaboration` Shared projects (2026-11-22, `docs/collab/ARCHITECTURE.md`; on the work branch only, `docs/collab/USER-GUIDE.md`) | Its engine process (and with it the peer listener, nearby discovery and relay connections) is never made or started; every `/api/collab/*` route and the live document socket answer 404; the Shared projects and Shared call panels, their navigation entry and palette commands are gone, and the page does not listen for join links. Its Settings row still says it is not usable (the text in `shared/modules.ts` predates the page). Its data (`data/collab/`: the identity, project stores, side tables, settings, backups and `processes.json`) stays as it is. Off on every setup until turned on (`optIn`). | **off** |

### A new install, an existing setup, a rollback

- **A new install** is a data folder with no `config.json`. It starts with the Remote door and the MCP gateway off: both
  are for reaching this PC from outside (Tailscale; external assistants) and both need something set up outside the app
  (the gateway's own program is not started by this install yet). Every other module is on, because none of them reaches
  the network or opens a listener by itself: AI news reads no feed until `news.enabled`, voice makes no call until a key
  and a click, Local models starts no server until asked. The remote door stays shut until its owner turns it on even
  with its module on, as before.
- **The first `config.json` the app writes** (the first-run setup, a feed, a usage switch, an account route) carries
  `"modules": { "remote": false, "mcp-gateway": false }`, so the install reads the same once it has a file
  (`config/file.ts` `freshConfig`). With `AGENTIC_OS_MODULE_DEFAULTS=all` a new install starts with every module on and
  its first file names none; the test suite sets it (`server/__tests__/temp-sandbox.ts`), so a test's empty data folder
  is not a newcomer's.
- **A module marked `optIn`** (Voice talk, 2026-11-17; Shared projects, 2026-11-22) is off on every setup until it is turned on: a `config.json` that
  does not name it has it off (why: `opt-in`), so an existing setup does not gain it by updating, and the first file the
  app writes leaves it out. With `AGENTIC_OS_MODULE_DEFAULTS=all` a new install has it on like every other module.
- **An existing setup** is any `config.json`, of any version, written before 5.2: it names no module, so every module is
  on, as it was (but an `optIn` module). Nothing is rewritten: the version stays where it was (`CONFIG_VERSION` is still 1; no migration was
  added), and the owner's version 0 file is still read with what version 0 implied. A switch made in Settings adds the
  one key under `"modules"` through the config writer (the file it replaces is kept as `config.json.modules-<time>.bak`)
  and leaves the version as it is.
- **Which folder is an existing setup** (2026-11-26, outside-tester readiness): the data folder decides, not the file.
  The first real start of a build from that date records it once in `data/config-origin.json` (`server/config/origin.ts`):
  an existing setup is a folder that already held the app's own state beside a `config.json`. "The app's own state" is a
  list of names the app writes (`APP_STATE_NAMES`: `page.key`, `workspace.json`, `orchestration/`, `managed*` and the
  like), so a stray file beside a hand-written `config.json` (an editor's `config.json~`, `desktop.ini`) does not count.
  A folder with no `config.json` at that start, or with only a `config.json` and files the app does not write, is a new
  install for good, and that start writes it a versioned `config.json` (`freshConfig`). Only an existing setup reads a
  module its file leaves out as on, and only its version 0 file is read with the two local model servers version 0
  implied; in a new install's folder a hand-written file with no `"configVersion"` or no `"modules"` brings neither
  (before, the setup notes' `{ "ownerName": "Sam" }` brought the owner's servers with Start buttons and the Remote door
  on). With `AGENTIC_OS_MODULE_DEFAULTS=all` (the suite, a stand-in) the reading by file is kept and no first file is
  written.
- **Who is recorded as what.** The record cannot tell the owner from anyone else who ran an earlier build, and does not
  guess. Recorded as an **earlier install** (the reading it had before, unchanged): the owner's own folder, and any other
  install that ran a build from before 2026-11-26 and has a `config.json` there at its first start of this build, such as
  someone who installed an earlier share packet or installer and wrote `{ "ownerName": "…" }` by hand as the old setup
  notes said. Such a folder keeps what it already had: a version 0 file's two model servers (whose Start buttons fail on a
  PC without them), and the Remote door and MCP gateway modules on (the door itself stays off until turned on). Recorded
  as a **new install**: a folder with no `config.json` at that start, or with only a `config.json` and files the app does
  not write. So a tester who installs this build on a clean PC is never given the owner's setup; one who installed an
  earlier copy keeps what it gave them until they correct the record.
- **Correcting the record.** The one supported way: close Lattice Aspect, open `data/config-origin.json` and set
  `"legacy"` to `false` (or to `true` for the reverse), then start it again. The next start reads the record as written
  and never judges the folder again: with `false`, a version 0 file brings no model servers and a module the file does
  not name takes a new install's switch (the Remote door and MCP gateway off); with `true`, the earlier reading. The
  `config.json` itself is not touched. Deleting `config-origin.json` is not a correction: the next start judges the folder
  again, the same way. (For a copy built for someone else the data folder is `%APPDATA%\Agentic OS Shared\data`.)
- **A rollback** to a build before 5.2 reads the same file. That build honours `graph` and `news` switches, says once at
  start that it cannot switch the others off and leaves them on, and ignores nothing else. A new install's first file
  read by such a build has its door and gateway modules on, with the door itself still off.

### Dependencies

Each module says what it needs (`needs`) and what it takes one part from (`uses`). A module that needs one that is off is
off too, said once at start; in Settings, turning off a module others need names them in the confirmation and the
service switches them off with it; turning one on while a module it needs is off is refused with the reason. **One module
needs another**: Voice talk needs Voice (2026-11-17); the mechanism is also tested on a list made for the test. What one takes from another, listed in
Settings, steps back while the other is off: Image and video uses Local models (the card tag shared with its servers,
2026-11-22); Voice uses the MCP gateway (Hermes acting on the app during a call) and the
Remote door (calls from a paired device); the Graph and the Canvas use Live Activity (their activity marks);
Notifications uses the Remote door (notices of a device asking to pair) and the MCP gateway (notices that a gateway key is
due); Issues and Releases uses the MCP gateway (issue tools and events for assistants) and Notifications (its four
notices); managed agents keep their issue tools with the gateway off. With the gateway off, Hermes is not told to act through it: its prompt leaves `voice_action` out and says Agentic OS
cannot be read or changed from the call, and the call's first answer says so and why (`server/voice/hermes.ts`).

### Settings › Modules

`client/src/workspaces/ModuleSettings.tsx`, at the end of Settings: every module with its switch, what it does and what
off stops. `GET /api/modules` says, for each, whether it runs now and whether it will at the next start (from the file as
it is on disk and the environment). `POST /api/modules/:id { on }` saves the switch for the next start; it holds what
every change holds (the page key, the app's own Origin, this start's approval token), is recorded in the history
(`module.on`, `module.off`), and says truthfully whether a restart is needed: every module's routes and background work
are set up when the service starts, so a change takes effect at the next start, and switching one back to what runs now
needs none. Through the remote door the door and the gateway are turned on only on the PC (each opens a way into the
app): the page does not offer it there and says why, and the service refuses it. Turning the door module off from a
device through the door says first that the device is cut off at the next start. A module that
`AGENTIC_OS_MODULES_OFF` names cannot be turned on here, and says so. A module that is switched on but did not start says
why on its row, in amber, and is not counted as a change waiting for a restart: nothing was changed.

### What "off" means

The same for every module:

- **Service.** `server/modules/registry.ts`. A module hands the registry what it starts and the routes it owns
  (`ServerModule`, in each module's `module.ts`); the services the core holds for it are made through `modules.make`,
  which returns nothing while the module is off (`server/app.ts`, `createContext`), so the core holds them as optional.
  For a module that is off, `start` is never called, nothing of it is made, and its handlers are never registered. Each
  path it would have answered says so instead: `404 { code: "MODULE_OFF", module, error }`, where `error` says how to turn
  it back on. The off answers are read from the module's own `routes`, so a route added to a module is covered the day it
  is written. A change to an off module's path still needs the page key first, as every change does, with one exception:
  the gateway's own paths (`/api/platform/mcp/`) never took the page key, because they answer only to the gateway's
  delivery key, so while that module is off any caller on this PC gets its off answer, which says nothing but that it is
  off. A read without the page key is refused before routing as every read is, and the gateway's key opens nothing while
  its module is off. A caller outside a module that needs it (a
  Local agent, the gateway's voice actions, a Local summary) is told the same words, coded `MODULE_OFF`.
- **Background work.** Nothing of an off module is made in `createContext` (no voice call recovery, no transcript
  collector, no read of `remote.json`, no delivery key), and `server/start.ts` opens no door and starts no notification
  check for it; the health list leaves out an off module's checks (`health/checks.ts`), so the gateway's port is not
  probed; the usage row asks no model server.
- **A module that fails to start** (its `start` or a service `make` builds throws) is off for that run, says why (`503`,
  the same code) and does not take the service down. Settings › Modules shows the reason on its row, the Health list's
  Modules check is a warning naming it, and its own checks are not listed: the health list is made after every module has
  started or failed (`server/app.ts`).
- **Page.** `client/src/modules.ts` keeps the service's answer, set when the page loads. The frame (the top bar and the
  navigation) renders before that, so what it starts for a module asks `useModuleOn`, which says off until the answer
  has come and re-renders with it (the stand-in run found the voice's and the door's status asked in that first moment
  before it did); everything that renders later asks `moduleOn`. The Panel Library, the
  palette, the "+" menus, the navigation's places, Settings' sections, the runtimes a form offers (`offeredRuntimes`) and
  the starting points' choices (`offeredChoices`) list only what belongs to modules that are on. Polls of an off module
  never start (`useRemoteStatus`, `useSharedActivityFeed`, `SessionActivity`, `useLocalServers`, the palette's servers,
  the first-run setup's hardware reading). Code that is costly to load is loaded only while its module is on: the voice
  call and its dock, and each module's settings section, are `lazy`; three.js, pdf.js and @xyflow were already lazy and
  stay behind their panels. `dock.open` opens no tool of a module that is off, whoever asked; a built-in starting point
  leaves such a tool out without a word. A panel of it already in a saved workspace, or named by a workspace an agent
  proposed, keeps its record and place and shows one line saying the module is off, with "Turn it on in Settings".
- **Desktop shell.** `desktop/main.ts` stops asking a module that answered `MODULE_OFF` (the door's status, the
  notifications it collects) for the rest of its run.
- **Install.** `scripts/release.mjs install --restart` does not wait for the gateway on its port when the install's
  gateway module is off (`AGENTIC_OS_MODULES_OFF`, or `data/config.json`, or a new install with no file), and says so in
  its summary.
- **Data.** Nothing is deleted. What a module wrote stays on disk and is there again when it is switched back on.

A per-feature switch that already existed is a different thing and stays: `news.enabled` (the feeds are not read, the
module still answers and tells the page how to turn them on), `activity.enabled`, `orchestration.enabled`, voice and the
remote door being off until set up. `issues.dropFolder` (2026-11-20) is one more inside the `issues` module: the issues
drop folder, **on** on a new install and on every existing setup while the module is on (the owner chose the channel knowing
any program on this PC could then file issues; `"issues": { "dropFolder": false }` or Settings › Issues and Releases turns
it off, at once). Off, the folder is not read and is left as it is; the module's other parts are unchanged.

### Where each module lives

| Module | Service | Page |
|---|---|---|
| `news` | `server/home/news.ts`, `news-module.ts` | Home's news region (`workspaces/Home.tsx`), Connections' feeds |
| `graph` | `server/graph/`, `graph/module.ts`; `GraphStore` is still made (Live Activity and Projects hold it, read only on request) | `panels/GraphPanel.tsx`, `command/` |
| `voice` | `server/voice/`, `voice/module.ts`; `ctx.voice` | `voice/`, the `voice` panel and place, `voice/calling.ts` (the one flag the navigation reads) |
| `voice-talk` | `server/voice/talk/` (`module.ts`, `talk-api.ts`, `session.ts`, `socket.ts`, ears, brains, mouth, speech engines and host), the socket's route in `server/start.ts`'s upgrade router; `ctx.voice` holds the session and the speech server host; its settings are `ctx.voice.settings` (`path`, `talk`) | `voice/VoiceTalkSettings.tsx` (inside Settings › Voice), `voice/talk.ts` and the worklets `client/public/voice/talk-mic.js`, `talk-player.js`; the Voice panel, orb and dock show a talk call |
| `remote` | `server/remote/`, `remote/module.ts`; `ctx.remote`; the listener and `createRemoteApp` only while on | `remote/`, Settings › Remote access, Needs you's pairing rows; `client/public/remote-pair.*` |
| `canvas` | `server/canvas/`, `canvas/module.ts`; `ctx.canvas` | `canvas/`, the `canvas` panel (`moduleFor`: a team's scope is the core's) |
| `local-models` | `server/local/`, `local/module.ts`; `ctx.localProfiles`, `ctx.localModels`; `runtimeOff` in the managed service | The Local models panel and its place in the navigation (a section of System until 2026-11-22), the navigation's Local servers, New agent, team forms, Start here and its setup guide, starters, first-run setup |
| `local-media` | `server/local-media/` (`comfyui.ts`, `service.ts`, `generate.ts`, `routes.ts`, `module.ts`); `ctx.localMedia`; the card tag across it, launch profiles and endpoints is `ctx.cards` (`server/local/card-tags.ts`, core wiring in `server/app.ts`) | The Image and video panel (`panels/ImageVideoPanel.tsx`, `LocalMedia.tsx`, `LocalMediaGenerate.tsx`) and its place in the navigation after Local models |
| `mcp-gateway` | `server/platform/mcp-*.ts`, `platform/mcp-module.ts` (`registerGatewayRoutes`, the proposal route, the assistants routes); `ctx.assistants` | Agents on this PC's gateway parts, Integrations' remote agents, Connections' assistants, an external Orchestrator |
| `previews` | none of its own; `files/service.ts` allows its larger files only while on | `panels/preview/`, inside `MediaPanel.tsx` |
| `notifications` | `server/notifications/`, `notifications/module.ts`; `ctx.notifications` (the seen marks are `ctx.seen`, core) | Settings › Windows notifications, reminders in Tasks, `desktop/main.ts` |
| `activity` | `server/activity/`, `activity/module.ts`; `ctx.activity` | `activity/`, the `activity` and `changes` panels, Sources, the Graph's marks |
| `issues` | `server/issues/`, `issues/module.ts`; `ctx.issues`, `ctx.issuesWiring`; the gateway's side in `server/platform/mcp-issues.ts`; notices wired in `server/app.ts` only while Notifications runs | `issues/`, `releases/`, the `issues` and `releases` panels, the palette's issue rows, `touch/` (the touch view, through the door) |
| `collaboration` | `server/collab/` (`module.ts`, `service.ts`, `supervisor.ts`, `engine-client.ts`, `routes.ts`, each area's routes; the engine process's own code in `engine/` and the area folders), `shared/collab/`; `ctx.collab`; started by the module's start in the real service only, stopped explicitly in `server/start.ts`; the document socket in `server/start.ts`'s upgrade router; where each part lives: `docs/collab/DEVELOPER-GUIDE.md` | `client/src/collab/` and the `shared-projects` and `shared-call` panels (`panels/SharedProjectsPanel.tsx`, `collab/call/CallPanel.tsx`), the Shared projects place, palette commands, join links (`collab/JoinLinks.tsx`) |

## Configuration

`data/config.json` holds every setting the service reads from a file. Its shape is `server/config/schema.ts` (zod,
already a dependency). `server/config.ts` builds the running configuration from, in order: what the caller sets (a
test, the desktop shell), the environment, the file, the defaults.

- **Software updates.** In the installed release, `releaseUpdateChecks` is a boolean saved by System. It defaults to
  on for a valid configuration. Off cancels a running check and prevents both scheduled and manual requests.
  A build without a public verification key makes no request. The service rechecks the signature of cached results
  in `release-check.json`. The setting cannot supply an address, a verification key or an installer.
- **Checked key by key.** A value that is not what its setting takes is said once at start, by key and with what was
  expected, and left out: the setting reads as not written. The service still starts. A message never repeats a value
  from the file, and a file that is not JSON is said with where the error is, never the text around it. A key this
  version does not read is said and ignored. The lines are also in `GET /api/health` (`config.problems`).
- **Four sections keep their own checkers**, which already say what is wrong entry by entry: `local.endpoints`
  (`local/endpoints.ts`), `news` (`home/news.ts`), `modules` (`shared/modules.ts`), and the managed runtimes' routes and
  profiles under `providers`, which each runtime's preflight reads and fails closed on.
- **Version.** `"configVersion"` (`server/config/migrations.ts`, `CONFIG_VERSION` is 1). A file with none is version 0:
  every file written before 2026-11-10.
- **Migrations.** One step per version, in `CONFIG_MIGRATIONS`. Every read runs the chain in memory, so a file of any
  earlier version loads. `upgradeConfigFile` (called once when the service starts, after it owns the data folder)
  rewrites the file only when a step changed something in it, and first copies the file it replaces to
  `config.json.v<version>-<time>.bak`. A file from a newer build is read as it is and never rewritten.
- **Version 0 is read as it was written.** The step from 0 to 1 adds the version and nothing else, so a file with no
  version is never rewritten today. A file the app itself creates (the first account route chosen on a new install, the
  first-run setup, a feed, a usage switch) carries the version and, since 5.2, the modules a new install has off
  (`freshConfig`).

Adding a setting: add it to the schema with its expectation text, read it in `server/config.ts`, and add a migration
only if an existing file would mean something else afterwards.

## Per-user paths

`server/lib/user-paths.ts` answers where every per-user thing is. `loadConfig` returns the answers as `config.paths`,
with where each came from.

| What | Setting | Environment | Default |
|---|---|---|---|
| Data folder | (none: the file lives in it) | `AGENTIC_OS_DATA`, `--data` | `<repository>/data` |
| Vault | `vaultPath` | `AGENTIC_OS_VAULT` | none |
| Graph indexes | | `AGENTIC_OS_INDEXES` | `<app>/indexes` |
| Per-user folder | (not a setting) | | `<home>/.agentic-os` |
| Heavy-job leases | | `AOS_LEASES_DIR` | `<home>/.agentic-os/leases` |
| "Updating" marker | | `AOS_UPDATE_MARKER` | `<home>/.agentic-os/updating.json` |
| Gateway's files | | `AOS_MCP_*` | `<home>/.agentic-os/mcp` |
| Issues drop folder (2026-11-20) | | `AOS_ISSUES_INBOX` (a full path) | `<home>/.agentic-os/issues-inbox`, read only by the service on `<app>/data` unless the variable names one |
| Teammates' worktrees | `teams.worktreeRoot` | `AGENTIC_OS_WORKTREES` | `%USERPROFILE%\Lattice Aspect\worktrees` in the released app (2026-12-30: Codex's write sandbox does not start under AppData; copies made before stay where they are), `%LOCALAPPDATA%\Agentic OS\worktrees` in the earlier one |
| Work of agents without a project | none | `AGENTIC_OS_WORK` | `%LOCALAPPDATA%\Agentic OS\work` |
| Attachments | `attachments.root` | `AGENTIC_OS_ATTACHMENTS` | `%LOCALAPPDATA%\Agentic OS\attachments` |
| Backups | `paths.backups` | `AGENTIC_OS_BACKUPS` | beside the app's folder, named `<folder>-Backups` |
| Temp | `paths.temp` | `AGENTIC_OS_TEMP` | the system's temp folder |
| Voice setup scan (test switch, 2026-11-27) | (not a setting) | `AGENTIC_OS_VOICE_SETUP_ROOTS` | fixed drives and user folders; set `none` to skip scanning drives on a populated PC (clean newcomer trial) |
| Voice setup download folder (test switch, 2026-11-27) | (not a setting) | `AGENTIC_OS_VOICE_SETUP_DIR` | `<home>\Lattice Aspect\Voice`, or `<data>/voice-downloads` automatically when `AGENTIC_OS_VOICE_SETUP_ROOTS=none` so a trial copy never writes to the user's home folder |

`<home>/.agentic-os` is not a setting on purpose: `scripts/job-lease.mjs` and `scripts/release-restart.mjs` are plain
Node that runs without the app and works the folder out the same way, and the two must agree.

Routed through the module in this package: the data folder, the vault, the indexes, the worktree and attachment roots
(`server/config.ts`, `server/orchestration/worktrees.ts`, `server/attachments/store.ts`), the update marker's default
(`server/mcp-gateway/updating.ts`) and the `%LOCALAPPDATA%` fallback that named a user folder
(`server/config/legacy-v0.ts`). `paths.backups` and `paths.temp` are answered and checked but nothing reads them yet:
the scripts that make backups and check copies are listed next.

