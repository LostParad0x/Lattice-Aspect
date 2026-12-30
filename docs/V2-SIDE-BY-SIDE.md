# Lattice Aspect release installation and isolation

The 1.0 release keeps the internal channel `v2`. Its Windows identity and folders are separate from both the daily app and the earlier trial. Setup leaves both copies in place. Future updates for this channel apply to the release installation only.

## Side-by-side isolation

| Surface | v1 (`channel=v1`) | v2 (`channel=v2`) |
|---|---|---|
| Electron `appId` / `AppUserModelId` | `local.lattice.agentic-os` | `app.lattice-aspect` |
| Display name / window title / shortcut | `Lattice Aspect` | `Lattice Aspect` |
| Install folder & executable | `%LOCALAPPDATA%\Programs\Agentic OS\Agentic OS.exe` | Fixed: `%LOCALAPPDATA%\Programs\Lattice Aspect\Lattice Aspect.exe` (`allowToChangeInstallationDirectory: false` + `desktop/installer-v2.nsh` rejects `/D=`) |
| Electron `userData` profile | `%APPDATA%\Agentic OS` | `%APPDATA%\Lattice Aspect` |
| Operational data | `<main-checkout>\data` | `%LOCALAPPDATA%\Lattice Aspect\data` |
| Worktrees / attachments / backups | `%LOCALAPPDATA%\Agentic OS\*`, `<repo>-Backups` | `%LOCALAPPDATA%\Lattice Aspect\{attachments,backups,indexes}`; worktrees in `%USERPROFILE%\Lattice Aspect\worktrees` since 2026-12-30 |
| Per-user markers & MCP registry | `<home>\.agentic-os\*` | `<home>\.agentic-os\release\*` |
| External tool MCP entry name | `agentic-os` | `lattice-aspect` across external tool configs (`server/platform/agent-detect.ts`), pasted assistant snippets (`server/connections/assistants.ts`), and `AgentSetupPanel` confirmation copy (never claims or overwrites v1's `agentic-os` entry) |
| Heavy-job leases | `<home>\.agentic-os\leases` | `<home>\.agentic-os\leases` (shared by design) |
| Service / dev / remote / gateway ports | `4871` / `4870` / `4873` / `4875` | `4921` / `4920` / `4923` (initially off) / `4925` (initially off) |
| Packaging config / staging / installer | `electron-builder.json`, `app-stage/`, `release/Agentic-OS-Setup-*.exe` | `electron-builder.v2.json`, `app-stage-v2/`, `release/v2/Lattice-Aspect-Setup-*.exe` |
| `lattice-aspect://` join links | Existing handler stays in place | The installed app checks ownership first. It can register an unclaimed scheme. Shared projects reports the result. Test profiles never register. |
| Remote door (`remote` module) | User-controlled | Off on a fresh install. Enable it in settings. |
| Updates | Bundle-controlled | The legacy GitHub updater stays off. Once a day the app reads a signed file at latticeaspect.com and says when a newer version is out; it installs nothing (since beta.18). |
| MCP gateway | Scheduled task on `4875` | Off on a fresh install. The gateway uses `4925` and the entry name `lattice-aspect`. |
| Native hosts | Off by default | The process, terminal and runtime hosts and filesystem watcher start by default. Use `--no-process-host`, `--no-terminal-host`, `--no-runtime-host` or `--no-fs-watch` to opt out. |
| Option 3 Provider V3 (`LATTICE_NATIVE_PROVIDER_V3`) | Off by default (`v1` and `main` unchanged) | **On by default in `v2`**; turn off by quitting v2 and relaunching with `scripts/launch-v2.ps1 -ProviderV3Off`, `Lattice Aspect.exe --no-provider-v3`, or `LATTICE_NATIVE_PROVIDER_V3=off` |
| Persistence and Swarm | Existing markers govern cutovers | Fresh data folders use SQLite for agents and rooms. Existing folders retain their authority. `shadowDb`, `worktreePool` and `orchestrationV2` default on. Voice-to-Swarm, headless hosting and compute default off. |

## Channel identity and runtime guards

1. The packaged app requires both `lattice-aspect-desktop` in `package.json` and channel `v2` in `app-dist/channel.json`. The standalone build uses `runtime: installed` and checks its own stamped service under `resources/runtime`. A missing or conflicting marker stops startup before any lock, protocol or data access. A developer shell can still carry a validated `defaultRepo` for its separate checkout.
2. Runtime isolation checks both containment directions on resolved paths, including junctions and missing leaf folders. Protected locations include the daily folders and the trial’s `Programs\Lattice Aspect v2`, local and roaming `Lattice Aspect v2`, and `.agentic-os\v2`. The `V2_ISOLATED_PATH_ENV_VARS` list covers path overrides. These checks run in the following places.
   - `desktop/main.ts` (via `desktop/startup-guard.ts` pre-lock `--profile` check, `chooseRepository()`, and `launch()` before importing server code, attaching, or opening data; v2 never falls back to `LEGACY_REPO` or `process.cwd()`),
   - `server/config.ts` (`loadConfig`, before creating/opening `dataDir` and again on full resolved paths/ports/indexes),
   - `server/start.ts` before probing a port or locking data. The daily and trial port ranges remain reserved.
   - `server/mcp-gateway/startup.ts` (`resolveGatewayStartupConfig`, before opening `Credentials` or binding a port, covering `AOS_MCP_EVENTS_DIR`, `AOS_MCP_EVENTS_KEY_FILE`, and `AOS_MCP_REMOTE_FILE`),
   - `server/platform/agent-detect.ts` (`setupMcp`) and `server/connections/assistants.ts` (`AssistantsService`) before issuing/rotating/revoking credentials, and `scripts/release-restart.mjs` (`updateMarkerFile`, `gatewayBackendFile`).

## Release and installer guard

`scripts/install-channel.mjs` (`evaluateReleaseGuard` / `assertSafeReleaseTarget`) runs across **every** mutating `scripts/release.mjs` operation (`install`, `snapshot`, `rollback`, `restore`, `prune`, `pin`), before acquiring leases or touching files, and again before running any NSIS setup executable:

1. **Missing `--channel` on a linked worktree or non-`main` branch:** Refused with exit code `2` for all mutating commands so forgetting `--channel` cannot resolve v1's backups (`<main>-Backups`) or data. On the primary `main` checkout, omitting `--channel` remains `v1`.
2. **Worktree / non-`main` invoker with `--channel v1`:** Refused if targeting the primary checkout (`--repo`), its `data/`, its `-Backups` folder, v1 reserved ports (`--port` / `--gateway-port`), v1 `--app-exe` or `--install-dir`, v1 `--from` / `--to` snapshot folders, or `--shell`.
3. **v1 `--shell` installs:** Refused unless both the invoker and target repository are the primary git checkout on branch `main`.
4. **v2 operations (`--channel v2`):** Refused if:
   - `--repo` targets a primary git checkout;
   - an install, executable, checkout or data path overlaps a protected daily or trial root, including the standard and redirected AppData locations,
   - `--shell` is combined with a non-default `--install-dir` (v2 uses a fixed destination; `release.mjs` passes `/S` only, and `desktop/installer-v2.nsh` aborts on `/D=` or any non-v2 `$INSTDIR`);
   - `--port` or `--gateway-port` collides with `4870`–`4875` or `4890`–`4895`,
   - `--data` or `--backups` overlaps (in either direction) v1's primary checkout `data/`, primary `-Backups`, install dir, local dir, or Electron profile dir;
   - the Setup name falls outside `Lattice-Aspect-Setup-*.exe`.

The release uses `package.json` for its version. A beta such as `1.0.0-beta.1` has Windows file version `1.0.0.1`. Setup refuses a newer installed version, including the stable version of the same release. It also refuses an alternate destination or an earlier executable in the destination. When both apps use the name Lattice Aspect, preserve the daily shortcuts under distinct names before any approved installation. This requires the owner’s approval.

## Running v2 manually

- Build the v2 shell package only (without installing): `npm run app:build:v2`
- Launch v2 with all isolation variables set together (supports `-Dev`, `-Detached`, `-ProviderV3Off`, and `-DryRun`):
  `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/launch-v2.ps1 -DryRun`
- Launch v2 with Provider V3 switched off (legacy v1 adapters; quit any running v2 first so the shell starts a fresh service):
  `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/launch-v2.ps1 -Detached -ProviderV3Off`
  (or `"%LOCALAPPDATA%\Programs\Lattice Aspect\Lattice Aspect.exe" --no-provider-v3`, or `LATTICE_NATIVE_PROVIDER_V3=off`). Check **System › Provider layer** (or the quiet `Provider V3` indicator beside the status-bar health dot when active) to see which layer is running.
- Preview gateway settings without scheduling anything or opening a port.
  `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-mcp-v2.ps1 -DryRun`
- Check receipts from linked worktrees, non-`main` branches, or `LATTICE_INSTALL_CHANNEL=v2` route to `%LOCALAPPDATA%\Lattice Aspect\backups\records\checks` (`scripts/install-channel.mjs` `checkReceiptsBackupsDir`). See V1-VISIBLE-CHANGE-REGISTER-J10.md for the maintained J10 register.
