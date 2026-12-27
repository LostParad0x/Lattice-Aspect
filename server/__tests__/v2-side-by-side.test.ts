import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as tsChannel from '../../shared/install-channel.js';
import * as mjsChannel from '../../scripts/install-channel.mjs';
import { writeCheckReceipt } from '../../scripts/build-identity.mjs';
import { joinLinkRegistration } from '../../desktop/join-link.js';
import { profileFolder, shellAppName, shellAppUserModelId, windowTitle } from '../../desktop/identity.js';
import { enforceDesktopStartupOrAbort, resolveDesktopRepoCandidate, shouldPersistV2RepoPath } from '../../desktop/startup-guard.js';
import { fallbackRepo, hasSwitch } from '../../desktop/policy.js';
import { dataFolder, localDir, userPaths } from '../lib/user-paths.js';
import { updateMarkerFile as serverUpdateMarkerFile } from '../mcp-gateway/updating.js';
import { gatewayStatusFile } from '../mcp-gateway/status.js';
import { gatewayBackendFile as serverGatewayBackendFile } from '../mcp-gateway/backend-state.js';
import { resolveGatewayStartupConfig } from '../mcp-gateway/startup.js';
import { SERVER_NAME, V2_SERVER_NAME, defaultPlaces, detectAgents, gatewayState, setupMcp, type Places } from '../platform/agent-detect.js';
import { AssistantsService } from '../connections/assistants.js';
import { ConnectionsRegistry } from '../connections/registry.js';
import { gatewayEndpoint, mcpReadiness, NO_EVIDENCE } from '../platform/mcp-readiness.js';
import { gatewayBackendFile as scriptGatewayBackendFile, updateMarkerFile as scriptUpdateMarkerFile } from '../../scripts/release-restart.mjs';
import { loadConfig } from '../config.js';
import { bestEffortStop, startServer } from '../start.js';
import { DEFAULT_NATIVE_HOST_FLAGS, isAgentRegistryReadEnabled, readNativeHostFlags } from '../native-hosts/flags.js';
import { resolveRustBrokerBinaryPath } from '../process/rust-broker-client.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best-effort cleanup */ }
  }
});

function makeTempRoot(prefix = 'lattice-v2-sbs-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface StandInWorld {
  root: string;
  home: string;
  localAppData: string;
  appData: string;
  fakeMain: string;
  fakeMainData: string;
  fakeMainBackups: string;
  fakeWorktree: string;
  v1InstallDir: string;
  v1LocalDir: string;
  v1ProfileDir: string;
  v2InstallDir: string;
  v2LocalDir: string;
  v2DataDir: string;
  v2BackupsDir: string;
  v2ProfileDir: string;
  env: Record<string, string>;
}

/**
 * Builds a 100% isolated temporary stand-in world: fake home, fake AppData/LocalAppData,
 * a real temporary git primary checkout on `main`, and a real temporary linked git worktree on `feature/v2`.
 * Never touches the real home folder, C:\Dev\Agentic-OS, C:\Dev\Agentic-OS-Backups, or real %LOCALAPPDATA%.
 */
function makeStandInWorld(): StandInWorld {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const localAppData = path.join(home, 'AppData', 'Local');
  const appData = path.join(home, 'AppData', 'Roaming');
  const fakeMain = path.join(root, 'standin-main');
  const fakeMainData = path.join(fakeMain, 'data');
  const fakeMainBackups = path.join(root, 'standin-main-Backups');
  const fakeWorktree = path.join(root, 'standin-worktree');
  const v1InstallDir = path.join(localAppData, 'Programs', 'Agentic OS');
  const v1LocalDir = path.join(localAppData, 'Agentic OS');
  const v1ProfileDir = path.join(appData, 'Agentic OS');
  const v2InstallDir = path.join(localAppData, 'Programs', 'Lattice Aspect');
  const v2LocalDir = path.join(localAppData, 'Lattice Aspect');
  const v2DataDir = path.join(v2LocalDir, 'data');
  const v2BackupsDir = path.join(v2LocalDir, 'backups');
  const v2ProfileDir = path.join(appData, 'Lattice Aspect');

  for (const d of [home, localAppData, appData, fakeMain, fakeMainData, fakeMainBackups, v1InstallDir, v1LocalDir, v1ProfileDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const gitEnv = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    GIT_CEILING_DIRECTORIES: root,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'StandIn',
    GIT_AUTHOR_EMAIL: 'standin@example.test',
    GIT_COMMITTER_NAME: 'StandIn',
    GIT_COMMITTER_EMAIL: 'standin@example.test',
  };
  const git = (cwd: string, args: string[]) => execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
    windowsHide: true,
    env: gitEnv,
  });

  git(fakeMain, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(fakeMain, 'package.json'), JSON.stringify({ name: 'agentic-os', version: '0.1.0' }));
  git(fakeMain, ['add', 'package.json']);
  git(fakeMain, ['commit', '-m', 'init standin']);
  git(fakeMain, ['worktree', 'add', '-b', 'feature/v2', fakeWorktree]);

  const env: Record<string, string> = {
    USERPROFILE: home,
    HOME: home,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    AOS_LEASES_DIR: path.join(home, '.agentic-os', 'leases'),
    AOS_UPDATE_MARKER: path.join(home, '.agentic-os', 'release', 'updating.json'),
    AOS_ISSUES_INBOX: path.join(home, '.agentic-os', 'release', 'issues-inbox'),
    AOS_GATEWAY_DIR: path.join(home, '.agentic-os', 'release', 'mcp'),
    AOS_GATEWAY_STATUS: path.join(home, '.agentic-os', 'release', 'gateway-status.json'),
    AOS_GATEWAY_BACKEND: path.join(home, '.agentic-os', 'release', 'gateway-backend.json'),
    AGENTIC_OS_BACKUPS: v2BackupsDir,
    AGENTIC_OS_LOCAL_DIR: v2LocalDir,
    GIT_CEILING_DIRECTORIES: root,
  };

  return {
    root, home, localAppData, appData,
    fakeMain, fakeMainData, fakeMainBackups, fakeWorktree,
    v1InstallDir, v1LocalDir, v1ProfileDir,
    v2InstallDir, v2LocalDir, v2DataDir, v2BackupsDir, v2ProfileDir,
    env,
  };
}

function runReleaseIsolated(world: StandInWorld, args: string[], extraEnv: Record<string, string> = {}) {
  // Stage scripts/*.mjs into the stand-in linked worktree so release.mjs's invokerCheckout is world.fakeWorktree
  // (whose primary checkout is world.fakeMain), keeping every subprocess 100% isolated from the real repository.
  const stagedScripts = path.join(world.fakeWorktree, 'scripts');
  if (!fs.existsSync(path.join(stagedScripts, 'release.mjs'))) {
    fs.mkdirSync(stagedScripts, { recursive: true });
    for (const file of ['release.mjs', 'install-channel.mjs', 'release-restart.mjs', 'release-prune.mjs', 'build-identity.mjs', 'job-lease.mjs', 'service-proof.mjs']) {
      fs.copyFileSync(path.join(REPO, 'scripts', file), path.join(stagedScripts, file));
    }
  }
  const env: NodeJS.ProcessEnv = { ...process.env, ...world.env, ...extraEnv };
  delete env.LATTICE_INSTALL_CHANNEL;
  if (extraEnv.LATTICE_INSTALL_CHANNEL !== undefined) env.LATTICE_INSTALL_CHANNEL = extraEnv.LATTICE_INSTALL_CHANNEL;
  return spawnSync(process.execPath, [path.join(stagedScripts, 'release.mjs'), ...args], {
    cwd: world.fakeWorktree,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
    env,
  });
}

function runPs1Isolated(world: StandInWorld, scriptRel: string, args: string[], extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...world.env, ...extraEnv };
  return spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO, scriptRel), ...args], {
    cwd: world.fakeWorktree,
    encoding: 'utf8',
    timeout: 25_000,
    windowsHide: true,
    env,
  });
}

async function freeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') { srv.close(); reject(new Error('no port')); return; }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('WP-2.5 side-by-side v2 isolation & correction pass (I1–I14, J1–J9)', () => {
  describe('channel contract parity (shared/install-channel.ts <-> scripts/install-channel.mjs)', () => {
    it('matches constants, path env list, MCP server names, profiles, and paths across TS and ESM modules', () => {
      expect(mjsChannel.INSTALL_CHANNEL_ENV).toBe(tsChannel.INSTALL_CHANNEL_ENV);
      expect(mjsChannel.V1_DESKTOP_PACKAGE_NAME).toBe(tsChannel.V1_DESKTOP_PACKAGE_NAME);
      expect(mjsChannel.V2_DESKTOP_PACKAGE_NAME).toBe(tsChannel.V2_DESKTOP_PACKAGE_NAME);
      expect(mjsChannel.V2_ISOLATED_PATH_ENV_VARS).toEqual([...tsChannel.V2_ISOLATED_PATH_ENV_VARS]);
      expect(mjsChannel.V1_RESERVED_PORTS).toEqual([...tsChannel.V1_RESERVED_PORTS]);
      expect(tsChannel.V1_RESERVED_PORTS).toEqual([4870, 4871, 4872, 4873, 4874, 4875]);
      expect(mjsChannel.V1_MCP_SERVER_NAME).toBe(tsChannel.V1_MCP_SERVER_NAME);
      expect(mjsChannel.V2_MCP_SERVER_NAME).toBe(tsChannel.V2_MCP_SERVER_NAME);
      expect(mjsChannel.V2_APP_ID).toBe(tsChannel.V2_APP_ID);
      expect(mjsChannel.V2_SERVICE_PORT).toBe(tsChannel.V2_SERVICE_PORT);
      expect(mjsChannel.V2_CLIENT_DEV_PORT).toBe(tsChannel.V2_CLIENT_DEV_PORT);
      expect(mjsChannel.V2_GATEWAY_PORT).toBe(tsChannel.V2_GATEWAY_PORT);
      expect(mjsChannel.V2_ARTIFACT_PREFIX).toBe(tsChannel.V2_ARTIFACT_PREFIX);
      expect(mjsChannel.channelProfile('v1')).toEqual(tsChannel.channelProfile('v1'));
      expect(mjsChannel.channelProfile('v2')).toEqual(tsChannel.channelProfile('v2'));

      const fakeHome = path.join('C:', 'Users', 'someone');
      const fakeEnv: NodeJS.ProcessEnv = { LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'), USERPROFILE: fakeHome };
      expect(mjsChannel.v2ChannelPaths(fakeEnv, fakeHome)).toEqual(tsChannel.v2ChannelPaths(fakeEnv, fakeHome));
    });
  });

  describe('I1: release guard refuses delivering v2 or worktree-invoked v1 into a primary checkout', () => {
    it('I1: refuses --channel v2 --repo <primaryMain> and worktree-invoked --channel v1 --repo <primaryMain>', () => {
      const world = makeStandInWorld();
      const mainInfo = mjsChannel.detectCheckoutInfo(world.fakeMain);
      const wtInfo = mjsChannel.detectCheckoutInfo(world.fakeWorktree);

      expect(mainInfo.isGit && !mainInfo.isWorktree && mainInfo.branch === 'main').toBe(true);
      expect(wtInfo.isGit && wtInfo.isWorktree && wtInfo.branch === 'feature/v2').toBe(true);

      // Unit guard: v2 targeting primary checkout is refused
      const v2IntoMain = mjsChannel.evaluateReleaseGuard({
        command: 'install',
        channel: 'v2',
        channelExplicit: true,
        shell: false,
        invokerCheckout: wtInfo,
        checkout: mainInfo,
        repoDir: world.fakeMain,
        installDir: world.v2InstallDir,
        port: 4921,
        gatewayPort: 0,
        dataDir: world.v2DataDir,
        backupsDir: world.v2BackupsDir,
        env: world.env,
        home: world.home,
      });
      expect(v2IntoMain.ok).toBe(false);
      expect(v2IntoMain.reasons.join(' ')).toMatch(/primary git checkout/i);

      // Unit guard: v1 invoked from a linked worktree targeting primary checkout is refused
      const v1FromWtIntoMain = mjsChannel.evaluateReleaseGuard({
        command: 'install',
        channel: 'v1',
        channelExplicit: true,
        shell: false,
        invokerCheckout: wtInfo,
        checkout: mainInfo,
        repoDir: world.fakeMain,
        installDir: world.v1InstallDir,
        port: 4871,
        gatewayPort: 4875,
        dataDir: world.fakeMainData,
        backupsDir: world.fakeMainBackups,
        env: world.env,
        home: world.home,
      });
      expect(v1FromWtIntoMain.ok).toBe(false);
      expect(v1FromWtIntoMain.reasons.join(' ')).toMatch(/primary checkout/i);

      // Unit guard: v1 invoked FROM primary main targeting primary main stays allowed
      const v1FromMain = mjsChannel.evaluateReleaseGuard({
        command: 'install',
        channel: 'v1',
        channelExplicit: false,
        shell: true,
        invokerCheckout: mainInfo,
        checkout: mainInfo,
        repoDir: world.fakeMain,
        installDir: world.v1InstallDir,
        port: 4871,
        gatewayPort: 4875,
        dataDir: world.fakeMainData,
        backupsDir: world.fakeMainBackups,
        env: world.env,
        home: world.home,
      });
      expect(v1FromMain.ok).toBe(true);

      // Subprocess check against stand-in fakeMain using stand-in non-v1 ports (never touches real checkout or 4871/4875)
      const subV2 = runReleaseIsolated(world, ['install', '--channel', 'v2', '--no-shell', '--repo', world.fakeMain, '--data', world.v2DataDir, '--backups', world.v2BackupsDir, '--port', '54891', '--gateway-port', '0']);
      expect(subV2.status).toBe(2);
      expect(subV2.stderr).toMatch(/primary git checkout/i);

      const subV1 = runReleaseIsolated(world, ['install', '--channel', 'v1', '--no-shell', '--repo', world.fakeMain, '--data', world.fakeMainData, '--backups', world.fakeMainBackups, '--port', '54891', '--gateway-port', '0']);
      expect(subV1.status).toBe(2);
      expect(subV1.stderr).toMatch(/primary checkout/i);
    });
  });

  describe('I2, I10 & J5: fixed v2 NSIS installation destination, uninstaller guard, and /D= rejection', () => {
    it('unregisters join links on removal only while this exact installation owns the Windows command', () => {
      const source = fs.readFileSync(path.join(REPO, 'desktop', 'installer-v2.nsh'), 'utf8');
      const macro = source.match(/!macro customUnInstall\s+([\s\S]*?)!macroend/)?.[1] ?? '';
      expect(macro).toContain('${IfNot} ${isUpdated}');
      expect(macro).toContain('ReadRegStr $0 HKCU "Software\\Classes\\lattice-aspect\\shell\\open\\command" ""');
      expect(macro).toContain(`\${If} $0 == '"$INSTDIR\\\${APP_EXECUTABLE_FILENAME}" "%1"'`);
      expect(macro).toContain('${AndIf} $INSTDIR == "$LOCALAPPDATA\\Programs\\Lattice Aspect"');
      expect(macro).toMatch(/DeleteRegKey HKCU "Software\\Classes\\lattice-aspect"\s+\$\{EndIf\}/);
      expect(macro.match(/DeleteRegKey/g)).toHaveLength(1);
    });

    it('I2, I10 & J5: locks electron-builder.v2.json to a fixed folder, guards installer-v2.nsh against BUILD_UNINSTALLER, and refuses custom --install-dir in release.mjs', () => {
      const builder = JSON.parse(fs.readFileSync(path.join(REPO, 'electron-builder.v2.json'), 'utf8')) as {
        nsis: { allowToChangeInstallationDirectory: boolean; include: string };
      };
      expect(builder.nsis.allowToChangeInstallationDirectory).toBe(false);
      expect(builder.nsis.include).toBe('desktop/installer-v2.nsh');

      const nsh = fs.readFileSync(path.join(REPO, 'desktop', 'installer-v2.nsh'), 'utf8');
      expect(nsh).toMatch(/!ifndef\s+BUILD_UNINSTALLER[\s\S]*!include\s+"StrContains\.nsh"[\s\S]*!macro\s+customInit[\s\S]*!endif/);

      // Behavioural checks (unit + subprocess): custom --install-dir with --channel v2 --shell is refused by release.mjs
      const world = makeStandInWorld();
      const customDir = path.join(world.root, 'custom-dir');
      const wtInfo = mjsChannel.detectCheckoutInfo(world.fakeWorktree);
      const customShellDir = mjsChannel.evaluateReleaseGuard({
        command: 'install',
        channel: 'v2',
        channelExplicit: true,
        shell: true,
        invokerCheckout: wtInfo,
        checkout: wtInfo,
        repoDir: world.fakeWorktree,
        installDir: customDir,
        port: 54891,
        gatewayPort: 0,
        dataDir: world.v2DataDir,
        backupsDir: world.v2BackupsDir,
        env: world.env,
        home: world.home,
      });
      expect(customShellDir.ok).toBe(false);
      expect(customShellDir.reasons.join(' ')).toMatch(/fixed installation directory/i);

      const subCustomShell = runReleaseIsolated(world, [
        'install', '--channel', 'v2', '--shell',
        '--repo', world.fakeWorktree,
        '--install-dir', customDir,
        '--data', world.v2DataDir,
        '--backups', world.v2BackupsDir,
        '--port', '54891',
        '--gateway-port', '0',
      ]);
      expect(subCustomShell.status).toBe(2);
      expect(subCustomShell.stderr).toMatch(/fixed installation directory/i);
    });
  });

  describe('I3: v2 uses its own MCP config entry name (lattice-aspect) and never overwrites or claims v1', () => {
    it('I3: preserves v1 agentic-os entries in Gemini, Windsurf, Copilot, and VS Code configs while writing lattice-aspect', () => {
      const world = makeStandInWorld();
      const v2RegistryDir = path.join(world.home, '.agentic-os', 'release', 'mcp');
      fs.mkdirSync(v2RegistryDir, { recursive: true });

      const v1Gemini = { mcpServers: { [SERVER_NAME]: { httpUrl: 'http://127.0.0.1:4875/mcp', headers: { Authorization: 'Bearer v1-token' } } } };
      const v1Windsurf = { mcpServers: { [SERVER_NAME]: { serverUrl: 'http://127.0.0.1:4875/mcp', headers: { Authorization: 'Bearer v1-token' } } } };
      const v1Copilot = { mcpServers: { [SERVER_NAME]: { type: 'http', url: 'http://127.0.0.1:4875/mcp', headers: { Authorization: 'Bearer v1-token' }, tools: ['*'] } } };
      const v1Vscode = { servers: { [SERVER_NAME]: { type: 'http', url: 'http://127.0.0.1:4875/mcp', headers: { Authorization: 'Bearer v1-token' } } } };

      const geminiPath = path.join(world.home, '.gemini', 'settings.json');
      const windsurfPath = path.join(world.home, '.codeium', 'windsurf', 'mcp_config.json');
      const copilotPath = path.join(world.home, '.copilot', 'mcp-config.json');
      const vscodePath = path.join(world.appData, 'Code', 'User', 'mcp.json');
      for (const [file, data] of [[geminiPath, v1Gemini], [windsurfPath, v1Windsurf], [copilotPath, v1Copilot], [vscodePath, v1Vscode]] as const) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(data, null, 2));
      }

      const v2Env: NodeJS.ProcessEnv = { ...world.env, LATTICE_INSTALL_CHANNEL: 'v2' };
      const v2Places: Places = {
        home: world.home,
        localAppData: world.localAppData,
        appData: world.appData,
        env: v2Env,
        platform: 'win32',
        registryFile: path.join(v2RegistryDir, 'clients.json'),
        gatewayPort: 4925,
        serverName: V2_SERVER_NAME,
      };
      expect(defaultPlaces(v2Env).serverName).toBe('lattice-aspect');

      // Before v2 setup, v2 detection MUST NOT claim v1's agentic-os entry as configured
      const before = Object.fromEntries(detectAgents(v2Places).map((a) => [a.id, a]));
      expect(before['gemini-cli']?.mcp?.configured).toBe(false);
      expect(before.windsurf?.mcp?.configured).toBe(false);
      expect(before['copilot-cli']?.mcp?.configured).toBe(false);
      expect(before.vscode?.mcp?.configured).toBe(false);

      // Run v2 setup against all four temp tool configs
      for (const agentId of ['gemini-cli', 'windsurf', 'copilot-cli', 'vscode']) {
        const res = setupMcp(v2Places, agentId, { tools: ['get_system_status'], hours: 24, write: true });
        expect(res.written).toBe(true);
        expect(res.snippet).toContain(V2_SERVER_NAME);
      }

      // v1 entries (4875) must remain completely untouched beside v2 entries (4925)
      const gAfter = JSON.parse(fs.readFileSync(geminiPath, 'utf8'));
      expect(gAfter.mcpServers[SERVER_NAME]).toEqual(v1Gemini.mcpServers[SERVER_NAME]);
      expect(gAfter.mcpServers[V2_SERVER_NAME].httpUrl).toBe('http://127.0.0.1:4925/mcp');

      const wAfter = JSON.parse(fs.readFileSync(windsurfPath, 'utf8'));
      expect(wAfter.mcpServers[SERVER_NAME]).toEqual(v1Windsurf.mcpServers[SERVER_NAME]);
      expect(wAfter.mcpServers[V2_SERVER_NAME].serverUrl).toBe('http://127.0.0.1:4925/mcp');

      const cAfter = JSON.parse(fs.readFileSync(copilotPath, 'utf8'));
      expect(cAfter.mcpServers[SERVER_NAME]).toEqual(v1Copilot.mcpServers[SERVER_NAME]);
      expect(cAfter.mcpServers[V2_SERVER_NAME].url).toBe('http://127.0.0.1:4925/mcp');

      const vAfter = JSON.parse(fs.readFileSync(vscodePath, 'utf8'));
      expect(vAfter.servers[SERVER_NAME]).toEqual(v1Vscode.servers[SERVER_NAME]);
      expect(vAfter.servers[V2_SERVER_NAME].url).toBe('http://127.0.0.1:4925/mcp');

      // Now v2 detection sees its own lattice-aspect entry
      const after = Object.fromEntries(detectAgents(v2Places).map((a) => [a.id, a]));
      expect(after['gemini-cli']?.mcp?.configured).toBe(true);
      expect(after.vscode?.mcp?.configured).toBe(true);

      // Defense-in-depth: v2 refuses if forced to use v1 entry name, v1 port, or v1 registry folders (I3 & J4)
      expect(() => setupMcp({ ...v2Places, serverName: SERVER_NAME }, 'gemini-cli', { tools: ['get_system_status'], hours: 1, write: true })).toThrow(/refuses to write v1/i);
      expect(() => setupMcp({ ...v2Places, gatewayPort: 4875 }, 'gemini-cli', { tools: ['get_system_status'], hours: 1, write: true })).toThrow(/v1 port 4875/i);

      const v1McpUserDir = path.join(world.home, '.agentic-os', 'mcp');
      const v1McpLocalDir = path.join(world.localAppData, 'Agentic OS MCP');
      fs.mkdirSync(v1McpUserDir, { recursive: true });
      fs.mkdirSync(v1McpLocalDir, { recursive: true });
      expect(() => setupMcp({ ...v2Places, registryFile: path.join(v1McpUserDir, 'clients.json') }, 'gemini-cli', { tools: ['get_system_status'], hours: 1, write: false })).toThrow(/v2 runtime isolation blocked/i);
      expect(() => setupMcp({ ...v2Places, registryFile: path.join(v1McpLocalDir, 'clients.json') }, 'gemini-cli', { tools: ['get_system_status'], hours: 1, write: false })).toThrow(/v2 runtime isolation blocked/i);
      expect(() => setupMcp({ ...v2Places, env: { ...v2Env, AOS_MCP_CLIENTS_FILE: path.join(v1McpUserDir, 'clients.json') } }, 'gemini-cli', { tools: ['get_system_status'], hours: 1, write: false })).toThrow(/v2 runtime isolation blocked/i);
    });

    it('J3: AssistantsService emits lattice-aspect in pasted MCP config, refuses v1 registries, and gatewayState reports serverName', async () => {
      const world = makeStandInWorld();
      const v2RegistryDir = path.join(world.home, '.agentic-os', 'release', 'mcp');
      const v1McpUserDir = path.join(world.home, '.agentic-os', 'mcp');
      const v1McpLocalDir = path.join(world.localAppData, 'Agentic OS MCP');
      for (const d of [v2RegistryDir, v1McpUserDir, v1McpLocalDir]) fs.mkdirSync(d, { recursive: true });

      const v2Env: NodeJS.ProcessEnv = { ...world.env, LATTICE_INSTALL_CHANNEL: 'v2' };
      const v2Places: Places = {
        home: world.home,
        localAppData: world.localAppData,
        appData: world.appData,
        env: v2Env,
        platform: 'win32',
        registryFile: path.join(v2RegistryDir, 'clients.json'),
        gatewayPort: 4925,
        serverName: V2_SERVER_NAME,
      };
      const v1Places: Places = {
        ...v2Places,
        env: { ...world.env },
        gatewayPort: 4875,
        serverName: SERVER_NAME,
      };

      const v2GwState = await gatewayState(v2Places, async () => false);
      expect(v2GwState.serverName).toBe(V2_SERVER_NAME);
      const v1GwState = await gatewayState(v1Places, async () => false);
      expect(v1GwState.serverName).toBe(SERVER_NAME);

      const regDir = path.join(world.root, 'connections-reg');
      fs.mkdirSync(regDir, { recursive: true });
      const registry = new ConnectionsRegistry(regDir);
      const statusFile = path.join(world.home, '.agentic-os', 'release', 'gateway-status.json');
      const stubIssue: Parameters<typeof AssistantsService>[0] extends never ? never : NonNullable<ConstructorParameters<typeof AssistantsService>[0]['issue']> = (_file, input) => {
        if ('tokenFile' in input && input.tokenFile) {
          fs.writeFileSync(input.tokenFile, 'aos_mcp_V2TESTTOKEN1234567890abcd\n', { flag: 'wx' });
        }
      };

      const svc = new AssistantsService({
        places: () => ({ registryFile: path.join(v2RegistryDir, 'clients.json'), gatewayPort: 4925, env: v2Env, home: world.home }),
        statusFile,
        registry,
        issue: stubIssue,
      });
      const issued = svc.issue({ name: 'Nebula Helper', scopes: ['get_system_status'], hours: 24 }, 'owner');
      const parsedConfig = JSON.parse(issued.config) as { mcpServers: Record<string, { url: string }> };
      expect(Object.keys(parsedConfig.mcpServers)).toEqual([V2_SERVER_NAME]);
      expect(parsedConfig.mcpServers[SERVER_NAME]).toBeUndefined();
      expect(parsedConfig.mcpServers[V2_SERVER_NAME]?.url).toBe('http://127.0.0.1:4925/mcp');

      // Refuses v1 ~/.agentic-os/mcp and %LOCALAPPDATA%\Agentic OS MCP registries in v2
      const badUserSvc = new AssistantsService({
        places: () => ({ registryFile: path.join(v1McpUserDir, 'clients.json'), gatewayPort: 4925, env: v2Env, home: world.home }),
        statusFile,
        registry,
        issue: stubIssue,
      });
      expect(() => badUserSvc.issue({ name: 'Bad User', scopes: ['get_system_status'], hours: 24 }, 'owner')).toThrow(/v2 runtime isolation blocked/i);

      const badLocalSvc = new AssistantsService({
        places: () => ({ registryFile: path.join(v1McpLocalDir, 'clients.json'), gatewayPort: 4925, env: v2Env, home: world.home }),
        statusFile,
        registry,
        issue: stubIssue,
      });
      expect(() => badLocalSvc.issue({ name: 'Bad Local', scopes: ['get_system_status'], hours: 24 }, 'owner')).toThrow(/v2 runtime isolation blocked/i);
    });
  });

  describe('I4, I13, J1 & J2: dual packaged v2 markers fail closed and hard-abort desktop startup before any locks or registration', () => {
    it('J1 & I13: refuses missing, unreadable, invalid, or disagreeing channel.json on a packaged v2 shell (lattice-aspect-desktop)', () => {
      const fakeAppRoot = makeTempRoot('lattice-v2-pkg-');
      fs.writeFileSync(path.join(fakeAppRoot, 'package.json'), JSON.stringify({ name: tsChannel.V2_DESKTOP_PACKAGE_NAME, version: '0.1.0' }));

      // J1: missing app-dist/channel.json MUST throw ChannelConflictError (never silently fall back to v1)
      expect(() => tsChannel.resolveStrictInstallChannel({ appRoot: fakeAppRoot, env: {} })).toThrow(tsChannel.ChannelConflictError);
      expect(tsChannel.resolveInstallChannel({ appRoot: fakeAppRoot, env: {} })).toBe('v2');

      // J1: unreadable app-dist/channel.json (directory at file path triggers EISDIR) MUST throw ChannelConflictError
      const manifestPath = path.join(fakeAppRoot, 'app-dist', 'channel.json');
      fs.mkdirSync(manifestPath, { recursive: true });
      expect(() => tsChannel.resolveStrictInstallChannel({ appRoot: fakeAppRoot, env: {} })).toThrow(tsChannel.ChannelConflictError);
      fs.rmSync(manifestPath, { recursive: true, force: true });

      // J1: corrupt JSON in channel.json MUST throw ChannelConflictError
      fs.writeFileSync(manifestPath, '{ not valid json');
      expect(() => tsChannel.resolveStrictInstallChannel({ appRoot: fakeAppRoot, env: {} })).toThrow(tsChannel.ChannelConflictError);

      // J1: disagreeing channel.json ("v1" inside lattice-aspect-desktop) MUST throw ChannelConflictError
      fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, channel: 'v1' }));
      expect(() => tsChannel.resolveStrictInstallChannel({ appRoot: fakeAppRoot, env: {} })).toThrow(tsChannel.ChannelConflictError);

      // Matching packaged v2 markers succeed and still reject disagreeing --channel or LATTICE_INSTALL_CHANNEL
      fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, channel: 'v2' }));
      expect(tsChannel.resolveStrictInstallChannel({ appRoot: fakeAppRoot, env: {} })).toBe('v2');
      expect(tsChannel.resolveInstallChannel({ appRoot: fakeAppRoot, explicit: 'v1', env: { LATTICE_INSTALL_CHANNEL: 'v1' } })).toBe('v2');
      expect(() => tsChannel.resolveStrictInstallChannel({ appRoot: fakeAppRoot, explicit: 'v1', env: {} })).toThrow(tsChannel.ChannelConflictError);
      expect(() => tsChannel.resolveStrictInstallChannel({ appRoot: fakeAppRoot, env: { LATTICE_INSTALL_CHANNEL: 'v1' } })).toThrow(tsChannel.ChannelConflictError);

      // Packaged v1 shell (agentic-os-desktop) with disagreeing channel.json ("v2") also refuses
      const fakeV1Root = makeTempRoot('lattice-v1-pkg-');
      fs.mkdirSync(path.join(fakeV1Root, 'app-dist'), { recursive: true });
      fs.writeFileSync(path.join(fakeV1Root, 'package.json'), JSON.stringify({ name: tsChannel.V1_DESKTOP_PACKAGE_NAME, version: '0.1.0' }));
      fs.writeFileSync(path.join(fakeV1Root, 'app-dist', 'channel.json'), JSON.stringify({ version: 1, channel: 'v2' }));
      expect(() => tsChannel.resolveStrictInstallChannel({ appRoot: fakeV1Root, env: {} })).toThrow(tsChannel.ChannelConflictError);

      // I13: unpackaged run refuses disagreeing --channel v2 vs inherited LATTICE_INSTALL_CHANNEL=v1
      expect(() => tsChannel.resolveStrictInstallChannel({ explicit: 'v2', env: { LATTICE_INSTALL_CHANNEL: 'v1' } })).toThrow(tsChannel.ChannelConflictError);
      expect(() => tsChannel.resolveStrictInstallChannel({ explicit: 'v1', env: { LATTICE_INSTALL_CHANNEL: 'v2' } })).toThrow(tsChannel.ChannelConflictError);
    });

    it('J2 & J7 (I4 real startup order): desktop refusal hard-aborts before setName, setPath, AppUserModelId, single-instance lock, or protocol registration', () => {
      const world = makeStandInWorld();
      const missingManifestPkg = makeTempRoot('lattice-v2-missing-');
      fs.writeFileSync(path.join(missingManifestPkg, 'package.json'), JSON.stringify({ name: tsChannel.V2_DESKTOP_PACKAGE_NAME, version: '0.1.0' }));

      // Unit behavioral proof: even if BOTH appExit and processExit return synchronously without exiting,
      // enforceDesktopStartupOrAbort still throws so no subsequent Electron call runs and nothing defaults to v1.
      const events: string[] = [];
      let reachedAfter = false;
      expect(() => {
        enforceDesktopStartupOrAbort(
          { explicit: undefined, env: world.env, appRoot: missingManifestPkg, appDataDir: world.appData, profile: undefined, shared: false, home: world.home },
          {
            writeError: () => events.push('stderr'),
            appExit: (code) => events.push(`app.exit:${code}`),
            processExit: (code) => events.push(`process.exit:${code}`),
          },
        );
        reachedAfter = true;
      }).toThrow(tsChannel.ChannelConflictError);
      expect(events).toEqual(['stderr', 'app.exit:2', 'process.exit:2']);
      expect(reachedAfter).toBe(false);

      // Real child-process execution of desktop/main.ts with a stubbed 'electron' module whose app.exit()
      // returns synchronously (simulating Electron not halting module evaluation). Proves desktop/main.ts
      // exits with code 2 and NEVER calls setName, setPath, setAppUserModelId, requestSingleInstanceLock,
      // or setAsDefaultProtocolClient on channel conflict OR v2->v1 profile collision.
      const harnessDir = makeTempRoot('lattice-main-harness-');
      const callsFile = path.join(harnessDir, 'electron-calls.jsonl');
      const stubLoader = path.join(harnessDir, 'register-electron-stub.mjs');
      const stubSource = `
        import fs from 'node:fs';
        const log = (name, args) => fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ name, args }) + '\\n');
        export const app = {
          getPath: (k) => k === 'appData' ? ${JSON.stringify(world.appData)} : ${JSON.stringify(world.root)},
          exit: (code) => { log('exit', [code]); /* intentionally does NOT terminate process to prove J2 */ },
          setName: (...a) => log('setName', a),
          setPath: (...a) => log('setPath', a),
          setAppUserModelId: (...a) => log('setAppUserModelId', a),
          setToastActivatorCLSID: () => {},
          enableSandbox: (...a) => log('enableSandbox', a),
          requestSingleInstanceLock: (...a) => { log('requestSingleInstanceLock', a); return true; },
          setAsDefaultProtocolClient: (...a) => log('setAsDefaultProtocolClient', a),
          on: () => {},
          whenReady: () => new Promise(() => {}),
          isPackaged: false,
        };
        export const BrowserWindow = class {};
        export const WebContentsView = class {};
        export const Menu = {};
        export const Notification = class {};
        export const Tray = class {};
        export const desktopCapturer = {};
        export const dialog = {};
        export const ipcMain = { handle: () => {}, on: () => {} };
        export const nativeTheme = { shouldUseDarkColorsForSystemIntegratedUI: true, on: () => {} };
        export const screen = { getAllDisplays: () => [] };
        export const shell = {};
        export const session = {};
      `;
      const hookUrl = `data:text/javascript;base64,${Buffer.from(`
        export async function resolve(specifier, context, nextResolve) {
          if (specifier === 'electron') return { url: 'stub:electron', shortCircuit: true };
          return nextResolve(specifier, context);
        }
        export async function load(url, context, nextLoad) {
          if (url === 'stub:electron') return { format: 'module', source: ${JSON.stringify(stubSource)}, shortCircuit: true };
          return nextLoad(url, context);
        }
      `).toString('base64')}`;
      fs.writeFileSync(stubLoader, `import { register } from 'node:module'; register(${JSON.stringify(hookUrl)});\n`);

      const tsxBin = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const runMainRefusal = (cliArgs: string[], envOverrides: Record<string, string>) => {
        try { fs.rmSync(callsFile, { force: true }); } catch { /* absent */ }
        const res = spawnSync(
          process.execPath,
          [tsxBin, '--import', pathToFileURL(stubLoader).href, path.join(REPO, 'desktop', 'main.ts'), ...cliArgs],
          {
            cwd: REPO,
            encoding: 'utf8',
            timeout: 20_000,
            windowsHide: true,
            env: { ...process.env, ...world.env, ...envOverrides },
          },
        );
        const logged = fs.existsSync(callsFile)
          ? fs.readFileSync(callsFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as { name: string })
          : [];
        return { res, logged };
      };

      const conflict = runMainRefusal(['--channel', 'v2'], { LATTICE_INSTALL_CHANNEL: 'v1' });
      expect(conflict.res.status, conflict.res.stderr).toBe(2);
      expect(conflict.res.stderr).toMatch(/Refused:/);
      expect(conflict.logged.map((c) => c.name)).toEqual(['exit']);

      const v1ProfileCollision = runMainRefusal(['--channel', 'v2', '--profile', world.v1ProfileDir], { LATTICE_INSTALL_CHANNEL: 'v2' });
      expect(v1ProfileCollision.res.status, v1ProfileCollision.res.stderr).toBe(2);
      expect(v1ProfileCollision.res.stderr).toMatch(/Refused:/);
      expect(v1ProfileCollision.logged.map((c) => c.name)).toEqual(['exit']);
    });
  });

  describe('I5 & I6: omitting --channel on a worktree refuses; all release commands go through the guard', () => {
    it('I5: omitting --channel refuses install, snapshot, rollback, restore, prune, and pin on a linked worktree', () => {
      const world = makeStandInWorld();
      const wtInfo = mjsChannel.detectCheckoutInfo(world.fakeWorktree);

      for (const cmd of ['install', 'snapshot', 'rollback', 'restore', 'prune', 'pin']) {
        const verdict = mjsChannel.evaluateReleaseGuard({
          command: cmd,
          channel: 'v1',
          channelExplicit: false,
          shell: false,
          invokerCheckout: wtInfo,
          checkout: wtInfo,
          repoDir: world.fakeWorktree,
          dataDir: world.v2DataDir,
          backupsDir: world.v2BackupsDir,
          env: world.env,
          home: world.home,
        });
        expect(verdict.ok, cmd).toBe(false);
        expect(verdict.reasons.join(' '), cmd).toMatch(/--channel is required/i);
      }

      // Real subprocess refusal when omitting --channel against stand-in worktree (stand-in ports, never 4871/4875)
      for (const args of [
        ['install', '--no-shell', '--repo', world.fakeWorktree, '--port', '54891', '--gateway-port', '0'],
        ['snapshot', '--label', 'test', '--repo', world.fakeWorktree, '--port', '54891', '--gateway-port', '0'],
        ['prune', '--repo', world.fakeWorktree, '--port', '54891', '--gateway-port', '0'],
        ['rollback', '--to', world.v2BackupsDir, '--repo', world.fakeWorktree, '--port', '54891', '--gateway-port', '0'],
        ['restore', '--from', world.v2BackupsDir, '--repo', world.fakeWorktree, '--port', '54891', '--gateway-port', '0'],
        ['pin', 'some-snap', '--repo', world.fakeWorktree, '--port', '54891', '--gateway-port', '0'],
      ]) {
        const res = runReleaseIsolated(world, args);
        expect(res.status, args.join(' ')).toBe(2);
        expect(res.stderr, args.join(' ')).toMatch(/pass --channel v2 explicitly/i);
      }
    });

    it('I6 & J7: prune, rollback, restore, snapshot, pin, and install all refuse v1 backups, data, app-exe, and reserved ports', () => {
      const world = makeStandInWorld();

      // Prune --apply targeting fakeMainBackups must be refused before deleting anything
      fs.mkdirSync(path.join(world.fakeMainBackups, '20261201-010101-pre-install'), { recursive: true });
      const badPrune = runReleaseIsolated(world, ['prune', '--channel', 'v2', '--repo', world.fakeWorktree, '--backups', world.fakeMainBackups, '--port', '54891', '--gateway-port', '0', '--apply']);
      expect(badPrune.status).toBe(2);
      expect(badPrune.stderr).toMatch(/overlaps v1's backups directory/i);
      expect(fs.existsSync(path.join(world.fakeMainBackups, '20261201-010101-pre-install'))).toBe(true);

      const badRollback = runReleaseIsolated(world, ['rollback', '--channel', 'v2', '--repo', world.fakeWorktree, '--backups', world.fakeMainBackups, '--to', world.fakeMainBackups, '--port', '54891', '--gateway-port', '0']);
      expect(badRollback.status).toBe(2);
      expect(badRollback.stderr).toMatch(/overlaps v1's backups directory/i);

      const badRestore = runReleaseIsolated(world, ['restore', '--channel', 'v2', '--repo', world.fakeWorktree, '--data', world.fakeMainData, '--from', world.v2BackupsDir, '--port', '54891', '--gateway-port', '0']);
      expect(badRestore.status).toBe(2);
      expect(badRestore.stderr).toMatch(/overlaps v1's primary checkout data directory/i);

      const badPin = runReleaseIsolated(world, ['pin', 'snap1', '--channel', 'v2', '--repo', world.fakeWorktree, '--backups', world.fakeMainBackups, '--port', '54891', '--gateway-port', '0']);
      expect(badPin.status).toBe(2);
      expect(badPin.stderr).toMatch(/overlaps v1's backups directory/i);

      const badSnap = runReleaseIsolated(world, ['snapshot', '--channel', 'v2', '--label', 'bad', '--repo', world.fakeWorktree, '--data', world.fakeMainData, '--port', '54891', '--gateway-port', '0']);
      expect(badSnap.status).toBe(2);
      expect(badSnap.stderr).toMatch(/overlaps v1's primary checkout data directory/i);

      // J7 (I6 real install subprocesses): install --channel v2 refuses --backups, --data, --app-exe, --port, --gateway-port (using unused 4874, never 4871/4875)
      const baseInstall = ['install', '--channel', 'v2', '--no-shell', '--repo', world.fakeWorktree];
      const badInstallBackups = runReleaseIsolated(world, [...baseInstall, '--data', world.v2DataDir, '--backups', world.fakeMainBackups, '--port', '54891', '--gateway-port', '0']);
      expect(badInstallBackups.status).toBe(2);
      expect(badInstallBackups.stderr).toMatch(/overlaps v1's backups directory/i);

      const badInstallData = runReleaseIsolated(world, [...baseInstall, '--data', world.fakeMainData, '--backups', world.v2BackupsDir, '--port', '54891', '--gateway-port', '0']);
      expect(badInstallData.status).toBe(2);
      expect(badInstallData.stderr).toMatch(/overlaps v1's primary checkout data directory/i);

      const badInstallExe = runReleaseIsolated(world, [...baseInstall, '--data', world.v2DataDir, '--backups', world.v2BackupsDir, '--app-exe', path.join(world.v1InstallDir, 'Agentic OS.exe'), '--port', '54891', '--gateway-port', '0']);
      expect(badInstallExe.status).toBe(2);
      expect(badInstallExe.stderr).toMatch(/overlaps v1's install directory/i);

      const badInstallPort = runReleaseIsolated(world, [...baseInstall, '--data', world.v2DataDir, '--backups', world.v2BackupsDir, '--port', '4874', '--gateway-port', '0']);
      expect(badInstallPort.status).toBe(2);
      expect(badInstallPort.stderr).toMatch(/reserved port range/i);

      const badInstallGwPort = runReleaseIsolated(world, [...baseInstall, '--data', world.v2DataDir, '--backups', world.v2BackupsDir, '--port', '54891', '--gateway-port', '4874']);
      expect(badInstallGwPort.status).toBe(2);
      expect(badInstallGwPort.stderr).toMatch(/reserved port range/i);
    });

    it('J9: --channel v1 from a worktree refuses v1 ports, --app-exe, --install-dir, --from, and --to; v2 also refuses v1 --from and --to', () => {
      const world = makeStandInWorld();
      const fakeSnap = path.join(world.fakeMainBackups, '20261201-010101-pre-install');
      fs.mkdirSync(fakeSnap, { recursive: true });
      const v1Exe = path.join(world.v1InstallDir, 'Agentic OS.exe');
      const safeV1Base = ['--channel', 'v1', '--repo', world.fakeWorktree, '--data', world.v2DataDir, '--backups', world.v2BackupsDir];

      const badPort = runReleaseIsolated(world, ['install', '--no-shell', ...safeV1Base, '--port', '4874', '--gateway-port', '0']);
      expect(badPort.status).toBe(2);
      expect(badPort.stderr).toMatch(/reserved port/i);

      const badGwPort = runReleaseIsolated(world, ['install', '--no-shell', ...safeV1Base, '--port', '54891', '--gateway-port', '4874']);
      expect(badGwPort.status).toBe(2);
      expect(badGwPort.stderr).toMatch(/reserved gateway port/i);

      const badAppExe = runReleaseIsolated(world, ['install', '--no-shell', ...safeV1Base, '--port', '54891', '--gateway-port', '0', '--app-exe', v1Exe]);
      expect(badAppExe.status).toBe(2);
      expect(badAppExe.stderr).toMatch(/overlaps v1's install directory/i);

      const badInstallDir = runReleaseIsolated(world, ['install', '--no-shell', ...safeV1Base, '--port', '54891', '--gateway-port', '0', '--install-dir', world.v1InstallDir]);
      expect(badInstallDir.status).toBe(2);
      expect(badInstallDir.stderr).toMatch(/overlaps v1's install directory/i);

      const badV1From = runReleaseIsolated(world, ['restore', ...safeV1Base, '--port', '54891', '--gateway-port', '0', '--from', fakeSnap]);
      expect(badV1From.status).toBe(2);
      expect(badV1From.stderr).toMatch(/--from path.*overlaps v1's backups directory/i);

      const badV1To = runReleaseIsolated(world, ['rollback', ...safeV1Base, '--port', '54891', '--gateway-port', '0', '--to', fakeSnap]);
      expect(badV1To.status).toBe(2);
      expect(badV1To.stderr).toMatch(/--to path.*overlaps v1's backups directory/i);

      const badV2From = runReleaseIsolated(world, ['restore', '--channel', 'v2', '--repo', world.fakeWorktree, '--data', world.v2DataDir, '--backups', world.v2BackupsDir, '--port', '54891', '--gateway-port', '0', '--from', fakeSnap]);
      expect(badV2From.status).toBe(2);
      expect(badV2From.stderr).toMatch(/--from path.*overlaps v1's backups directory/i);

      const badV2To = runReleaseIsolated(world, ['rollback', '--channel', 'v2', '--repo', world.fakeWorktree, '--data', world.v2DataDir, '--backups', world.v2BackupsDir, '--port', '54891', '--gateway-port', '0', '--to', fakeSnap]);
      expect(badV2To.status).toBe(2);
      expect(badV2To.stderr).toMatch(/--to path.*overlaps v1's backups directory/i);
    });
  });

  describe('I7 & I11: bidirectional path overlap, junction realpath resolution, and LOCALAPPDATA spoofing protection', () => {
    it('I7: refuses parent install directory (%LOCALAPPDATA%\\Programs) containing v1 as well as subpaths inside v1', () => {
      const world = makeStandInWorld();
      const wtInfo = mjsChannel.detectCheckoutInfo(world.fakeWorktree);
      const programsParent = path.join(world.localAppData, 'Programs');

      // v1 inside v2 (parent dir)
      const parentAttempt = mjsChannel.evaluateReleaseGuard({
        command: 'install',
        channel: 'v2',
        channelExplicit: true,
        shell: false,
        invokerCheckout: wtInfo,
        checkout: wtInfo,
        repoDir: world.fakeWorktree,
        installDir: programsParent,
        port: 4921,
        gatewayPort: 0,
        dataDir: world.v2DataDir,
        backupsDir: world.v2BackupsDir,
        env: world.env,
        home: world.home,
      });
      expect(parentAttempt.ok).toBe(false);
      expect(parentAttempt.reasons.join(' ')).toMatch(/overlaps v1's install directory/i);

      // Subprocess check against stand-in Programs parent
      const sub = runReleaseIsolated(world, ['install', '--channel', 'v2', '--no-shell', '--repo', world.fakeWorktree, '--install-dir', programsParent, '--data', world.v2DataDir, '--backups', world.v2BackupsDir, '--port', '54891', '--gateway-port', '0']);
      expect(sub.status).toBe(2);
      expect(sub.stderr).toMatch(/overlaps v1's install directory/i);
    });

    it('resolves a repeated candidate once per check and sees a new junction on the next check', () => {
      const world = makeStandInWorld();
      const junction = path.join(world.root, 'new-junction');
      const candidate = path.join(junction, 'data');
      const options = { channel: 'v2' as const, env: world.env, home: world.home, repoDir: world.fakeWorktree, dataDir: candidate, indexesDir: candidate };
      const real = vi.spyOn(fs.realpathSync, 'native');
      try {
        expect(tsChannel.evaluateV2RuntimeIsolation(options).ok).toBe(true);
        expect(real.mock.calls.filter(([p]) => p === candidate)).toHaveLength(1);
        fs.symlinkSync(world.fakeMainData, junction, process.platform === 'win32' ? 'junction' : 'dir');
        const next = tsChannel.evaluateV2RuntimeIsolation(options);
        expect(next.ok).toBe(false);
        expect(next.reasons.join(' ')).toMatch(/overlaps v1's primary checkout data directory/i);
        expect(real.mock.calls.filter(([p]) => p === candidate)).toHaveLength(2);
      } finally { real.mockRestore(); }
    });

    it('I11: resolves junctions for non-existent leaf paths and protects home AppData even when LOCALAPPDATA is changed', () => {
      const world = makeStandInWorld();
      const junction = path.join(world.root, 'v1-data-junction');
      fs.symlinkSync(world.fakeMainData, junction, process.platform === 'win32' ? 'junction' : 'dir');
      const nonExistentLeaf = path.join(junction, 'nested', 'not-created-yet');

      // Both TS and ESM resolveRealPath must see through the junction even though nested/not-created-yet does not exist
      expect(tsChannel.pathsOverlap(nonExistentLeaf, world.fakeMainData)).toBe(true);
      expect(mjsChannel.pathsOverlap(nonExistentLeaf, world.fakeMainData)).toBe(true);

      // Runtime isolation catches junction + non-existent leaf
      const verdict = tsChannel.evaluateV2RuntimeIsolation({
        channel: 'v2',
        env: world.env,
        home: world.home,
        repoDir: world.fakeWorktree,
        dataDir: nonExistentLeaf,
      });
      expect(verdict.ok).toBe(false);
      expect(verdict.reasons.join(' ')).toMatch(/overlaps v1's primary checkout data directory/i);

      // Changing LOCALAPPDATA to an alternate folder cannot hide <home>\AppData\Local\Programs\Agentic OS
      const spoofedEnv: NodeJS.ProcessEnv = { ...world.env, LOCALAPPDATA: path.join(world.root, 'spoofed-local') };
      const wtInfo = mjsChannel.detectCheckoutInfo(world.fakeWorktree);
      const spoofedCheck = mjsChannel.evaluateReleaseGuard({
        command: 'install',
        channel: 'v2',
        channelExplicit: true,
        shell: false,
        invokerCheckout: wtInfo,
        checkout: wtInfo,
        repoDir: world.fakeWorktree,
        installDir: world.v1InstallDir,
        port: 4921,
        gatewayPort: 0,
        dataDir: world.v2DataDir,
        backupsDir: world.v2BackupsDir,
        env: spoofedEnv,
        home: world.home,
      });
      expect(spoofedCheck.ok).toBe(false);
      expect(spoofedCheck.reasons.join(' ')).toMatch(/overlaps v1's install directory/i);
    });
  });

  describe('I8, I9, J4, J6 & J7: in-app runtime isolation (desktop, server, gateway, path env list) and safe repo fallback', () => {
    it('I9, J6 & J7: fallbackRepo never reads a built repo in process.cwd() for empty or null legacy, and v2 refuses primary & stand-in legacy checkouts', () => {
      const emptyDir = makeTempRoot('lattice-empty-');
      const builtCwd = makeTempRoot('lattice-built-cwd-');
      fs.writeFileSync(path.join(builtCwd, 'package.json'), JSON.stringify({ name: 'agentic-os', version: '0.1.0' }));
      fs.mkdirSync(path.join(builtCwd, 'dist', 'server', 'server'), { recursive: true });
      fs.writeFileSync(path.join(builtCwd, 'dist', 'server', 'server', 'config.js'), 'export {};\n');

      // J7: chdir into a temp repo containing dist/server/server/config.js (where old repoBuildAt('') returned cwd!)
      const origCwd = process.cwd();
      try {
        process.chdir(builtCwd);
        expect(fallbackRepo(emptyDir, undefined, null)).toBeUndefined();
        expect(fallbackRepo(emptyDir, undefined, '')).toBeUndefined();
      } finally {
        process.chdir(origCwd);
      }

      // J6: stand-in legacy checkout inside temp root (never touches C:\Dev\Agentic-OS\.git)
      const world = makeStandInWorld();
      const standInLegacy = path.join(world.root, 'standin-legacy-checkout');
      fs.mkdirSync(standInLegacy, { recursive: true });

      const primaryRefusal = tsChannel.evaluateV2RuntimeIsolation({
        channel: 'v2',
        env: world.env,
        home: world.home,
        repoDir: world.fakeMain,
        v1RepoDirs: [standInLegacy],
      });
      expect(primaryRefusal.ok).toBe(false);
      expect(primaryRefusal.reasons.join(' ')).toMatch(/primary git checkout/i);

      const legacyRefusal = tsChannel.evaluateV2RuntimeIsolation({
        channel: 'v2',
        env: world.env,
        home: world.home,
        repoDir: standInLegacy,
        v1RepoDirs: [standInLegacy],
      });
      expect(legacyRefusal.ok).toBe(false);
      expect(legacyRefusal.reasons.join(' ')).toMatch(/v1's checkout/i);
    });

    it('I8, J4 & J6: loadConfig, startServer (with stand-in reserved ports), gateway startup, and release-restart enforce centralized path env isolation including Agentic OS MCP', async () => {
      const world = makeStandInWorld();
      const standInV1Ports = [54870, 54871, 54872, 54873, 54874, 54875] as const;
      const v1McpUserTarget = path.join(world.home, '.agentic-os', 'mcp', 'item');
      const v1McpLocalTarget = path.join(world.localAppData, 'Agentic OS MCP', 'item');

      // J4: every single variable in V2_ISOLATED_PATH_ENV_VARS is refused when targeting ~/.agentic-os/mcp OR %LOCALAPPDATA%\Agentic OS MCP
      for (const varName of tsChannel.V2_ISOLATED_PATH_ENV_VARS) {
        const userCheck = tsChannel.evaluateV2RuntimeIsolation({
          channel: 'v2',
          env: { ...world.env, [varName]: v1McpUserTarget },
          home: world.home,
        });
        expect(userCheck.ok, `${varName} -> ~/.agentic-os/mcp`).toBe(false);
        expect(userCheck.reasons.join(' '), varName).toContain(varName);

        const localMcpCheck = tsChannel.evaluateV2RuntimeIsolation({
          channel: 'v2',
          env: { ...world.env, [varName]: v1McpLocalTarget },
          home: world.home,
        });
        expect(localMcpCheck.ok, `${varName} -> Agentic OS MCP`).toBe(false);
        expect(localMcpCheck.reasons.join(' '), varName).toContain(varName);
      }

      // J4: scripts/release-restart.mjs refuses v1 AOS_UPDATE_MARKER and AOS_GATEWAY_BACKEND under v2 (and stays unchanged under v1)
      const v1UpdateMarker = path.join(world.home, '.agentic-os', 'updating.json');
      const v1GatewayBackend = path.join(world.home, '.agentic-os', 'gateway-backend.json');
      expect(() => scriptUpdateMarkerFile({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_UPDATE_MARKER: v1UpdateMarker })).toThrow(/overlaps v1/i);
      expect(() => scriptUpdateMarkerFile({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_UPDATE_MARKER: v1McpLocalTarget })).toThrow(/overlaps v1/i);
      expect(() => scriptGatewayBackendFile({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_GATEWAY_BACKEND: v1GatewayBackend })).toThrow(/overlaps v1/i);
      expect(() => scriptGatewayBackendFile({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_GATEWAY_BACKEND: v1McpLocalTarget })).toThrow(/overlaps v1/i);
      expect(scriptUpdateMarkerFile({ ...world.env, AOS_UPDATE_MARKER: v1UpdateMarker })).toBe(path.resolve(v1UpdateMarker));
      expect(scriptGatewayBackendFile({ ...world.env, AOS_GATEWAY_BACKEND: v1GatewayBackend })).toBe(path.resolve(v1GatewayBackend));

      const prevEnv = {
        LATTICE_INSTALL_CHANNEL: process.env.LATTICE_INSTALL_CHANNEL,
        USERPROFILE: process.env.USERPROFILE,
        HOME: process.env.HOME,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        APPDATA: process.env.APPDATA,
        AGENTIC_OS_LOCAL_DIR: process.env.AGENTIC_OS_LOCAL_DIR,
        AGENTIC_OS_BACKUPS: process.env.AGENTIC_OS_BACKUPS,
        AGENTIC_OS_INDEXES: process.env.AGENTIC_OS_INDEXES,
        AOS_UPDATE_MARKER: process.env.AOS_UPDATE_MARKER,
        AOS_ISSUES_INBOX: process.env.AOS_ISSUES_INBOX,
        AOS_GATEWAY_DIR: process.env.AOS_GATEWAY_DIR,
        AOS_GATEWAY_STATUS: process.env.AOS_GATEWAY_STATUS,
        AOS_GATEWAY_BACKEND: process.env.AOS_GATEWAY_BACKEND,
      };
      try {
        Object.assign(process.env, world.env, { LATTICE_INSTALL_CHANNEL: 'v2' });

        // loadConfig refuses v1 reserved port (4874, never 4871), primary checkout data/repo, and AGENTIC_OS_INDEXES -> v1
        expect(() => loadConfig({ repoRoot: world.fakeWorktree, dataDir: world.v2DataDir, port: 4874 }, { ownerOnlyData: false })).toThrow(/v2 runtime isolation blocked/i);
        expect(() => loadConfig({ repoRoot: world.fakeWorktree, dataDir: world.fakeMainData, port: 4921 }, { ownerOnlyData: false })).toThrow(/v2 runtime isolation blocked/i);
        expect(() => loadConfig({ repoRoot: world.fakeMain, dataDir: world.v2DataDir, port: 4921 }, { ownerOnlyData: false })).toThrow(/v2 runtime isolation blocked/i);

        process.env.AGENTIC_OS_INDEXES = path.join(world.v1LocalDir, 'indexes');
        expect(() => loadConfig({ repoRoot: world.fakeWorktree, dataDir: world.v2DataDir, port: 4921 }, { ownerOnlyData: false })).toThrow(/AGENTIC_OS_INDEXES/i);
        delete process.env.AGENTIC_OS_INDEXES;

        // J6: startServer refuses a hand-constructed config targeting stand-in "v1" port 54871 (never names or probes 4871)
        const validCfg = loadConfig({ repoRoot: world.fakeWorktree, dataDir: world.v2DataDir, port: 4921 }, { ownerOnlyData: false });
        await expect(startServer({
          config: { ...validCfg, port: 54871 },
          reservedPorts: standInV1Ports,
          seedReal: false,
          discoverVault: false,
        })).rejects.toThrow(/v2 runtime isolation blocked/i);

        // MCP gateway startup refuses v1 ports, v1 registry, and J4's AOS_MCP_EVENTS_DIR / AOS_MCP_EVENTS_KEY_FILE / AOS_MCP_REMOTE_FILE
        const v2Clients = path.join(world.home, '.agentic-os', 'release', 'mcp', 'clients.json');
        const v1Clients = path.join(world.home, '.agentic-os', 'mcp', 'clients.json');
        const goodGw = resolveGatewayStartupConfig({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_MCP_CLIENTS_FILE: v2Clients }, world.home);
        expect(goodGw.port).toBe(4925);
        expect(goodGw.backendPort).toBe(4921);

        expect(() => resolveGatewayStartupConfig({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_MCP_CLIENTS_FILE: v2Clients, AOS_MCP_PORT: '4874' }, world.home)).toThrow(/v2 runtime isolation blocked/i);
        expect(() => resolveGatewayStartupConfig({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_MCP_CLIENTS_FILE: v2Clients, AOS_MCP_BACKEND: 'http://127.0.0.1:4874' }, world.home)).toThrow(/v2 runtime isolation blocked/i);
        expect(() => resolveGatewayStartupConfig({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_MCP_CLIENTS_FILE: v1Clients }, world.home)).toThrow(/v2 runtime isolation blocked/i);
        expect(() => resolveGatewayStartupConfig({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_MCP_CLIENTS_FILE: v2Clients, AOS_MCP_EVENTS_DIR: v1McpUserTarget }, world.home)).toThrow(/v2 runtime isolation blocked/i);
        expect(() => resolveGatewayStartupConfig({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_MCP_CLIENTS_FILE: v2Clients, AOS_MCP_EVENTS_KEY_FILE: v1McpLocalTarget }, world.home)).toThrow(/v2 runtime isolation blocked/i);
        expect(() => resolveGatewayStartupConfig({ ...world.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_MCP_CLIENTS_FILE: v2Clients, AOS_MCP_REMOTE_FILE: v1McpLocalTarget }, world.home)).toThrow(/v2 runtime isolation blocked/i);

        // Desktop profile isolation refuses v1 %APPDATA%\Agentic OS (and a junction pointing to it)
        const profileJunction = path.join(world.root, 'profile-junction');
        fs.symlinkSync(world.v1ProfileDir, profileJunction, process.platform === 'win32' ? 'junction' : 'dir');
        expect(() => tsChannel.assertV2RuntimeIsolation({ channel: 'v2', env: world.env, home: world.home, profileDir: profileJunction })).toThrow(/overlaps v1's Electron profile/i);
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
  });

  describe('I12: channel-aware MCP readiness endpoint and folder', () => {
    it('I12: defaults gatewayEndpoint and mcpReadiness to 4925 under v2 while keeping 4875 under v1', () => {
      expect(gatewayEndpoint({})).toBe('http://127.0.0.1:4875/mcp');
      expect(gatewayEndpoint({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe('http://127.0.0.1:4925/mcp');
      expect(mcpReadiness({ evidence: NO_EVIDENCE, env: { LATTICE_INSTALL_CHANNEL: 'v2' } }).gateway.endpoint).toBe('http://127.0.0.1:4925/mcp');
      expect(mcpReadiness({ evidence: NO_EVIDENCE, env: {} }).gateway.endpoint).toBe('http://127.0.0.1:4875/mcp');
    });
  });

  describe('desktop identity, join-link ownership, and server path isolation', () => {
    it('refuses each previous trial root, its parents and children, and all six old ports', () => {
      const world = makeStandInWorld();
      const base = { channel: 'v2' as const, env: world.env, home: world.home, repoDir: world.fakeWorktree, dataDir: world.v2DataDir, profileDir: world.v2ProfileDir, port: 4921 };
      expect(tsChannel.evaluateV2RuntimeIsolation(base).ok).toBe(true);
      expect([...tsChannel.TRIAL_PORTS]).toEqual([4890, 4891, 4892, 4893, 4894, 4895]);
      for (const port of tsChannel.TRIAL_PORTS) {
        for (const field of ['port', 'remotePort', 'gatewayPort', 'clientDevPort', 'backendPort']) {
          expect(tsChannel.evaluateV2RuntimeIsolation({ ...base, [field]: port }).ok, field).toBe(false);
        }
      }
      for (const root of [path.join(world.home, '.agentic-os', 'v2'), path.join(world.localAppData, 'Lattice Aspect v2'),
        path.join(world.appData, 'Lattice Aspect v2'), path.join(world.localAppData, 'Programs', 'Lattice Aspect v2')]) {
        for (const dir of [root, path.dirname(root), path.join(root, 'child')]) {
          expect(tsChannel.evaluateV2RuntimeIsolation({ ...base, dataDir: dir }).ok, dir).toBe(false);
          expect(tsChannel.evaluateV2RuntimeIsolation({ ...base, profileDir: dir }).ok, dir).toBe(false);
        }
      }
    });

    it('allows join links in the installed public channel only and isolates server paths while sharing leases', () => {
      expect(joinLinkRegistration({ packaged: true, profile: false, env: undefined, channel: 'v2' })).toBe(true);
      expect(joinLinkRegistration({ packaged: true, profile: true, env: 'register', channel: 'v2' })).toBe(false);
      expect(joinLinkRegistration({ packaged: true, profile: false, env: undefined, channel: 'v1' })).toBe(true);

      const world = makeStandInWorld();
      expect(shellAppName('v2')).toBe('Lattice Aspect');
      expect(windowTitle(false, 'v2')).toBe('Lattice Aspect');
      expect(shellAppUserModelId({ channel: 'v2' })).toBe('app.lattice-aspect');
      expect(profileFolder(world.appData, { shared: false, channel: 'v2' })).toBe(world.v2ProfileDir);

      const v1Env: NodeJS.ProcessEnv = { LOCALAPPDATA: world.localAppData, USERPROFILE: world.home };
      const v2Env: NodeJS.ProcessEnv = { LOCALAPPDATA: world.localAppData, USERPROFILE: world.home, LATTICE_INSTALL_CHANNEL: 'v2' };

      const p1 = userPaths({ appRoot: world.fakeWorktree, env: v1Env, home: world.home });
      const p2 = userPaths({ appRoot: world.fakeWorktree, env: v2Env, home: world.home });
      expect(p2.data).toBe(world.v2DataDir);
      expect(p2.localDir).toBe(world.v2LocalDir);
      expect(p2.indexes).toBe(path.join(world.v2LocalDir, 'indexes'));
      expect(localDir(v2Env, world.home)).toBe(world.v2LocalDir);
      expect(dataFolder({ appRoot: world.fakeWorktree, env: v2Env, home: world.home }).value).toBe(world.v2DataDir);
      expect(p2.backups).toBe(world.v2BackupsDir);
      expect(p2.leases).toBe(path.join(world.home, '.agentic-os', 'leases'));
      expect(p2.leases).toBe(p1.leases);

      expect(serverUpdateMarkerFile(v2Env)).toMatch(/\.agentic-os[\\/]release[\\/]updating\.json$/i);
      expect(scriptUpdateMarkerFile(v2Env)).toMatch(/\.agentic-os[\\/]release[\\/]updating\.json$/i);
      expect(gatewayStatusFile(v2Env)).toMatch(/\.agentic-os[\\/]release[\\/]gateway-status\.json$/i);
      expect(serverGatewayBackendFile(v2Env)).toMatch(/\.agentic-os[\\/]release[\\/]gateway-backend\.json$/i);
      expect(scriptGatewayBackendFile(v2Env)).toMatch(/\.agentic-os[\\/]release[\\/]gateway-backend\.json$/i);
    });
  });

  describe.skipIf(process.platform !== 'win32')('PowerShell v2 launcher and manual gateway scripts (100% temp stand-in home/repo)', () => {
    it('launch-v2.ps1 -DryRun stays inside stand-in home and refuses v1 collisions including junctions and parent dirs', () => {
      const world = makeStandInWorld();
      const ok = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree]);
      expect(ok.status, ok.stderr).toBe(0);
      const parsed = JSON.parse(ok.stdout.trim()) as { ok: boolean; dryRun: boolean; channel: string; env: Record<string, string> };
      expect(parsed.ok).toBe(true);
      expect(parsed.env.LATTICE_INSTALL_CHANNEL).toBe('v2');
      expect(parsed.env.AGENTIC_OS_PORT).toBe('4921');
      expect(parsed.env.AGENTIC_OS_DATA.toLowerCase()).toBe(world.v2DataDir.toLowerCase());
      expect(parsed.env.AOS_UPDATE_MARKER.toLowerCase()).toBe(path.join(world.home, '.agentic-os', 'release', 'updating.json').toLowerCase());

      // Refuses primary checkout, port 4871, parent Programs dir, and a junction pointing to fakeMainData
      expect(runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeMain]).status).toBe(2);
      expect(runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-Port', '4871']).status).toBe(2);
      expect(runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-Executable', path.join(world.v1InstallDir, 'Agentic OS.exe')]).status).toBe(2);

      const junction = path.join(world.root, 'ps-data-junction');
      fs.symlinkSync(world.fakeMainData, junction, 'junction');
      const juncRes = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-DataDir', path.join(junction, 'sub')]);
      expect(juncRes.status).toBe(2);
      expect(juncRes.stderr).toMatch(/overlaps v1/i);
    });

    it('launch-v2.ps1 leaves Provider V3 enabled by default in v2 and forwards --no-provider-v3 on -ProviderV3Off or LATTICE_NATIVE_PROVIDER_V3=off', () => {
      const world = makeStandInWorld();
      const def = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree], { LATTICE_NATIVE_PROVIDER_V3: '' });
      expect(def.status, def.stderr).toBe(0);
      const defParsed = JSON.parse(def.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(defParsed.ok).toBe(true);
      expect(defParsed.env.LATTICE_NATIVE_PROVIDER_V3).toBeUndefined();
      expect(defParsed.args).not.toContain('--no-provider-v3');

      const offSwitch = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-ProviderV3Off'], { LATTICE_NATIVE_PROVIDER_V3: '' });
      expect(offSwitch.status, offSwitch.stderr).toBe(0);
      const offParsed = JSON.parse(offSwitch.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(offParsed.ok).toBe(true);
      expect(offParsed.env.LATTICE_NATIVE_PROVIDER_V3).toBe('off');
      expect(offParsed.args).toContain('--no-provider-v3');

      const detachedEnvOff = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Detached', '-Repo', world.fakeWorktree], { LATTICE_NATIVE_PROVIDER_V3: 'off' });
      expect(detachedEnvOff.status, detachedEnvOff.stderr).toBe(0);
      const detachedParsed = JSON.parse(detachedEnvOff.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(detachedParsed.ok).toBe(true);
      expect(detachedParsed.detached).toBe(true);
      expect(detachedParsed.env.LATTICE_NATIVE_PROVIDER_V3).toBe('off');
      expect(detachedParsed.args).toContain('--no-provider-v3');

      expect(hasSwitch(['--channel', 'v2', '--no-provider-v3'], '--no-provider-v3')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--no-provider-v3'], '--no-provider-v3')).toBe(false);
    });

    it('launch-v2.ps1 quotes spaced repo and data paths so the real child process receives exact argv and verifies --data post-start', () => {
      const world = makeStandInWorld();
      const spacedRepo = path.join(world.root, 'My Spaced Repo v2');
      const spacedData = path.join(world.root, 'App Data', 'Lattice Aspect', 'data dir');
      const stubExe = path.join(world.root, 'stub-v2-app.exe');
      const argsOut = path.join(world.root, 'received-argv.txt');
      fs.mkdirSync(spacedRepo, { recursive: true });
      fs.mkdirSync(path.dirname(spacedData), { recursive: true });

      // Compile a tiny native .NET console executable that records Environment.GetCommandLineArgs()
      // (what CreateProcessW -> CommandLineToArgvW actually delivered to the process) and stays alive
      // briefly so launch-v2.ps1's live Win32_Process --data check inspects the running process.
      const compileScript = `
        $code = @"
using System;
using System.IO;
using System.Text;
using System.Threading;
public static class StubV2App {
  public static int Main(string[] args) {
    string outFile = Environment.GetEnvironmentVariable("STUB_ARGS_OUT");
    if (!string.IsNullOrEmpty(outFile)) {
      var lines = new string[args.Length + 1];
      Array.Copy(args, lines, args.Length);
      lines[args.Length] = "__DONE__";
      File.WriteAllLines(outFile, lines, new UTF8Encoding(false));
    }
    Thread.Sleep(2500);
    return 0;
  }
}
"@
        Add-Type -TypeDefinition $code -OutputAssembly ${JSON.stringify(stubExe)} -OutputType ConsoleApplication
      `;
      const built = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', compileScript], {
        cwd: world.root,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
      });
      expect(built.status, built.stderr).toBe(0);
      expect(fs.existsSync(stubExe)).toBe(true);

      let launchedPid = 0;
      try {
        // Real launch (no -DryRun!) with spaced repo AND spaced data dir
        const launchRes = runPs1Isolated(
          world,
          'scripts/launch-v2.ps1',
          ['-Executable', stubExe, '-Repo', spacedRepo, '-DataDir', spacedData, '-Port', '54891'],
          { STUB_ARGS_OUT: argsOut },
        );
        expect(launchRes.status, launchRes.stderr || launchRes.stdout).toBe(0);
        const summary = JSON.parse(launchRes.stdout.trim()) as { ok: boolean; pid: number; dataDir: string; commandLine: string };
        expect(summary.ok).toBe(true);
        expect(summary.pid).toBeGreaterThan(0);
        launchedPid = summary.pid;
        expect(summary.dataDir.toLowerCase()).toBe(spacedData.toLowerCase());

        // Wait briefly for the stub to finish writing its received argv[] file
        const deadline = Date.now() + 5000;
        let received: string[] = [];
        while (Date.now() < deadline) {
          if (fs.existsSync(argsOut)) {
            const lines = fs.readFileSync(argsOut, 'utf8').split(/\r?\n/).filter(Boolean);
            if (lines[lines.length - 1] === '__DONE__') {
              received = lines.slice(0, -1);
              break;
            }
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
        // Assert exact argv[] delivered to the child process (neither spaced path split at spaces!)
        expect(received).toEqual([
          '--channel', 'v2',
          '--repo', spacedRepo,
          '--data', spacedData,
          '--port', '54891',
        ]);

        // Negative check (Aura's addition): launch the same stub with an UNQUOTED spaced --data array
        // (the old buggy PowerShell 5.1 Start-Process pattern) and verify Assert-ProcessDataDir fails loudly.
        const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;
        const mismatchScript = `
          $ErrorActionPreference = 'Stop'
          . ${psQuote(path.join(REPO, 'scripts', 'launch-v2.ps1'))}
          $p = Start-Process -FilePath ${psQuote(stubExe)} -ArgumentList @('--channel', 'v2', '--data', ${psQuote(spacedData)}, '--port', '54891') -PassThru
          try {
            Start-Sleep -Milliseconds 300
            Assert-ProcessDataDir -ProcessId $p.Id -ExpectedDataDir ${psQuote(spacedData)}
            Write-Output 'UNEXPECTED_PASS'
            exit 0
          } catch {
            [Console]::Error.WriteLine($_.Exception.Message)
            exit 2
          } finally {
            if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
          }
        `;
        const mismatch = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', mismatchScript], {
          cwd: world.root,
          encoding: 'utf8',
          timeout: 20_000,
          windowsHide: true,
        });
        expect(mismatch.status).toBe(2);
        expect(mismatch.stderr).toMatch(/received wrong --data directory/i);
        expect(mismatch.stderr).toContain(`got '${path.join(world.root, 'App')}'`);
      } finally {
        if (launchedPid > 0) {
          try { process.kill(launchedPid); } catch { /* already exited */ }
        }
      }
    });

    it('start-mcp-v2.ps1 -DryRun stays inside stand-in home and refuses v1 ports, dirs, and junctions', () => {
      const world = makeStandInWorld();
      const ok = runPs1Isolated(world, 'scripts/start-mcp-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree]);
      expect(ok.status, ok.stderr).toBe(0);
      const parsed = JSON.parse(ok.stdout.trim()) as { ok: boolean; dryRun: boolean; scheduled: boolean; env: Record<string, string> };
      expect(parsed.ok).toBe(true);
      expect(parsed.scheduled).toBe(false);
      expect(parsed.env.AOS_MCP_PORT).toBe('4925');
      expect(parsed.env.AOS_MCP_BACKEND).toBe('http://127.0.0.1:4921');
      expect(parsed.env.AOS_GATEWAY_DIR.toLowerCase()).toBe(path.join(world.home, '.agentic-os', 'release', 'mcp').toLowerCase());

      expect(runPs1Isolated(world, 'scripts/start-mcp-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-Port', '4875']).status).toBe(2);
      expect(runPs1Isolated(world, 'scripts/start-mcp-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-BackendPort', '4871']).status).toBe(2);

      const v1GwDir = path.join(world.home, '.agentic-os', 'mcp');
      fs.mkdirSync(v1GwDir, { recursive: true });
      const gwJunction = path.join(world.root, 'ps-gw-junction');
      fs.symlinkSync(v1GwDir, gwJunction, 'junction');
      expect(runPs1Isolated(world, 'scripts/start-mcp-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-GatewayDir', gwJunction]).status).toBe(2);
      expect(runPs1Isolated(world, 'scripts/start-mcp-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree], { AOS_MCP_EVENTS_DIR: path.join(world.localAppData, 'Agentic OS MCP', 'events') }).status).toBe(2);
    });
  });

  describe('live isolated v2 config and server startup (100% temp stand-in home & ephemeral port)', () => {
    it('retries the first release storage setup after a crash at context creation and respects the store switches', async () => {
      const world = makeStandInWorld();
      try {
        for (const [name, value] of Object.entries(world.env)) vi.stubEnv(name, value);
        for (const name of ['AGENTIC_OS_DATA', 'AGENTIC_OS_DATA_DIR', 'AGENTIC_OS_PORT', 'AGENTIC_OS_VAULT', 'LATTICE_NATIVE_AGENTS_SQLITE', 'LATTICE_NATIVE_ROOMS_SQLITE']) vi.stubEnv(name, undefined);
        vi.stubEnv('LATTICE_INSTALL_CHANNEL', 'v2');
        vi.stubEnv('LATTICE_NATIVE_HOSTS', 'off');
        vi.stubEnv('LATTICE_NATIVE_SHADOW_DB', 'off');
        const inspect = async () => {
          const config = loadConfig({ repoRoot: world.fakeWorktree, dataDir: world.v2DataDir, port: await freeLoopbackPort() }, { ownerOnlyData: true });
          let selected: unknown;
          await expect(startServer({ config, discoverVault: false, contextFactory: (_config, opts) => {
            expect(fs.existsSync(path.join(world.v2DataDir, 'instance.json'))).toBe(true);
            selected = opts?.nativeHostFlags;
            throw new Error('simulated loss before opening stores');
          } })).rejects.toThrow('simulated loss');
          return selected;
        };
        expect(await inspect()).toMatchObject({ agentsSqlite: true, roomsSqlite: true });
        expect(await inspect()).toMatchObject({ agentsSqlite: true, roomsSqlite: true });
        vi.stubEnv('LATTICE_NATIVE_ROOMS_SQLITE', 'off');
        expect(await inspect()).toEqual({ agentsSqlite: true });
      } finally { vi.unstubAllEnvs(); }
    }, 60_000);

    it('keeps remote and mcp-gateway off on fresh data, allows deliberate opt-in, stays inside temp sandbox, and serves health', async () => {
      const world = makeStandInWorld();
      fs.mkdirSync(world.v2DataDir, { recursive: true });
      const keys = [
        'LATTICE_INSTALL_CHANNEL', 'AGENTIC_OS_MODULES_OFF', 'AGENTIC_OS_MODULE_DEFAULTS',
        'AGENTIC_OS_DATA', 'AGENTIC_OS_DATA_DIR', 'AGENTIC_OS_PORT', 'AGENTIC_OS_VAULT',
        'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA',
        'AGENTIC_OS_LOCAL_DIR', 'AGENTIC_OS_BACKUPS', 'AOS_UPDATE_MARKER',
        'AOS_ISSUES_INBOX', 'AOS_GATEWAY_DIR', 'AOS_GATEWAY_STATUS', 'AOS_GATEWAY_BACKEND',
      ] as const;
      const prevEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

      let service: Awaited<ReturnType<typeof startServer>> | undefined;
      try {
        Object.assign(process.env, world.env, { LATTICE_INSTALL_CHANNEL: 'v2' });
        delete process.env.AGENTIC_OS_MODULES_OFF;
        delete process.env.AGENTIC_OS_MODULE_DEFAULTS;
        delete process.env.AGENTIC_OS_DATA;
        delete process.env.AGENTIC_OS_DATA_DIR;
        delete process.env.AGENTIC_OS_PORT;
        delete process.env.AGENTIC_OS_VAULT;

        const port = await freeLoopbackPort();
        const cfg = loadConfig({ repoRoot: world.fakeWorktree, dataDir: world.v2DataDir, port }, { ownerOnlyData: false });
        expect(cfg.port).toBe(port);
        expect(cfg.clientDevPort).toBe(4920);
        expect(cfg.vaultPath).toBeNull();
        expect(cfg.modules.remote).toBe(false);
        expect(cfg.modules['mcp-gateway']).toBe(false);
        expect(cfg.paths.localDir.toLowerCase()).toBe(world.v2LocalDir.toLowerCase());

        service = await startServer({ config: cfg, seedReal: false, discoverVault: false });
        expect(service.config.modules.remote).toBe(false);
        expect(service.config.modules['mcp-gateway']).toBe(false);

        const health = await fetch(`http://127.0.0.1:${port}/api/health`);
        expect(health.status).toBe(200);
        const healthBody = (await health.json()) as { ok?: boolean };
        expect(healthBody.ok).toBe(true);

        const enter = await fetch(`http://127.0.0.1:${port}${service.entryPath}`, { redirect: 'manual' });
        const cookie = enter.headers.get('set-cookie')?.split(';')[0] ?? '';
        const authedRemote = await fetch(`http://127.0.0.1:${port}/api/remote/status`, { headers: { Cookie: cookie } });
        expect(authedRemote.status).toBe(404);
        const authedBody = (await authedRemote.json()) as { code?: string };
        expect(authedBody.code).toBe('MODULE_OFF');
        await service.stop();
        service = undefined;
        const file = path.join(world.v2DataDir, 'config.json');
        fs.writeFileSync(file, JSON.stringify({ configVersion: 1, modules: { remote: true, 'mcp-gateway': true } }));
        const enabled = loadConfig({ repoRoot: world.fakeWorktree, dataDir: world.v2DataDir, port }, { ownerOnlyData: false });
        expect(enabled.modules.remote).toBe(true);
        expect(enabled.modules['mcp-gateway']).toBe(true);
        process.env.AGENTIC_OS_MODULES_OFF = 'remote,mcp-gateway';
        const blocked = loadConfig({ repoRoot: world.fakeWorktree, dataDir: world.v2DataDir, port }, { ownerOnlyData: false });
        expect(blocked.modules.remote).toBe(false);
        expect(blocked.modules['mcp-gateway']).toBe(false);
      } finally {
        if (service) await service.stop().catch(() => undefined);
        for (const k of keys) {
          if (prevEnv[k] === undefined) delete process.env[k];
          else process.env[k] = prevEnv[k];
        }
      }
    });
  });

  describe('Pre-WP-3: packaged v2 defaultRepo resolution, persistence, and I9/J9 refusals', () => {
    it('reads defaultRepo only from valid v2 channel.json with an absolute path', () => {
      const world = makeStandInWorld();
      const appRoot = path.join(world.root, 'pkg-v2-read');
      const manifestFile = path.join(appRoot, 'app-dist', tsChannel.CHANNEL_MANIFEST_FILE);
      fs.mkdirSync(path.dirname(manifestFile), { recursive: true });

      // Missing manifest -> undefined
      expect(tsChannel.readChannelDefaultRepo(appRoot)).toBeUndefined();

      // Valid v2 with absolute defaultRepo -> returned
      fs.writeFileSync(manifestFile, JSON.stringify({ version: 1, channel: 'v2', defaultRepo: world.fakeWorktree }));
      expect(tsChannel.readChannelDefaultRepo(appRoot)).toBe(world.fakeWorktree);

      // Relative defaultRepo -> rejected (undefined)
      fs.writeFileSync(manifestFile, JSON.stringify({ version: 1, channel: 'v2', defaultRepo: 'relative/worktree' }));
      expect(tsChannel.readChannelDefaultRepo(appRoot)).toBeUndefined();

      // v1 manifest with defaultRepo -> ignored (undefined)
      fs.writeFileSync(manifestFile, JSON.stringify({ version: 1, channel: 'v1', defaultRepo: world.fakeWorktree }));
      expect(tsChannel.readChannelDefaultRepo(appRoot)).toBeUndefined();

      // Corrupt JSON -> undefined
      fs.writeFileSync(manifestFile, '{not json');
      expect(tsChannel.readChannelDefaultRepo(appRoot)).toBeUndefined();
    });

    it('resolves and persists a validated v2 worktree on first start while keeping I9/J9 refusals intact', () => {
      const world = makeStandInWorld();
      const appRoot = path.join(world.root, 'pkg-v2-shell');
      const manifestFile = path.join(appRoot, 'app-dist', tsChannel.CHANNEL_MANIFEST_FILE);
      fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
      fs.writeFileSync(manifestFile, JSON.stringify({ version: 1, channel: 'v2', defaultRepo: world.fakeWorktree }));

      // Cold Start-menu launch: empty desktop.json, no --repo, no env -> picks defaultRepo, passes isolation, persists
      const coldCandidate = resolveDesktopRepoCandidate({
        installChannel: 'v2',
        bundle: false,
        appRoot,
      });
      expect(coldCandidate).toBe(world.fakeWorktree);
      expect(() => tsChannel.assertV2RuntimeIsolation({
        channel: 'v2',
        repoDir: coldCandidate,
        v1RepoDirs: [path.join(world.root, 'standin-legacy-repo')],
        env: world.env,
        home: world.home,
      })).not.toThrow();
      expect(shouldPersistV2RepoPath({
        installChannel: 'v2',
        isPackaged: true,
        bundle: false,
      })).toBe(true);

      // Launch with --repo on empty desktop.json -> persists; with savedRepoPath already set -> does NOT overwrite
      const cliCandidate = resolveDesktopRepoCandidate({
        installChannel: 'v2',
        bundle: false,
        appRoot,
        cliRepo: world.fakeWorktree,
      });
      expect(cliCandidate).toBe(world.fakeWorktree);
      expect(shouldPersistV2RepoPath({
        installChannel: 'v2',
        isPackaged: true,
        bundle: false,
        savedRepoPath: world.fakeWorktree,
      })).toBe(false);

      // Explicit test profile or unpackaged run -> does not persist into user desktop.json
      expect(shouldPersistV2RepoPath({
        installChannel: 'v2',
        isPackaged: true,
        profile: path.join(world.root, 'custom-profile'),
        bundle: false,
      })).toBe(false);
      expect(shouldPersistV2RepoPath({
        installChannel: 'v2',
        isPackaged: false,
        bundle: false,
      })).toBe(false);

      // v1 channel ignores defaultRepo and never triggers v2 persistence
      expect(resolveDesktopRepoCandidate({
        installChannel: 'v1',
        bundle: false,
        appRoot,
      })).toBeUndefined();
      expect(shouldPersistV2RepoPath({
        installChannel: 'v1',
        isPackaged: true,
        bundle: false,
      })).toBe(false);

      // Forged defaultRepo or --repo pointing to primary git checkout, stand-in legacy repo, or v1 install dir -> refused BEFORE saving
      const standInLegacy = path.join(world.root, 'standin-legacy-repo');
      fs.mkdirSync(standInLegacy, { recursive: true });
      for (const forged of [world.fakeMain, standInLegacy, world.v1InstallDir]) {
        fs.writeFileSync(manifestFile, JSON.stringify({ version: 1, channel: 'v2', defaultRepo: forged }));
        const candidate = resolveDesktopRepoCandidate({
          installChannel: 'v2',
          bundle: false,
          appRoot,
        });
        expect(candidate).toBe(forged);
        expect(() => tsChannel.assertV2RuntimeIsolation({
          channel: 'v2',
          repoDir: candidate,
          v1RepoDirs: [standInLegacy],
          env: world.env,
          home: world.home,
        })).toThrow(/v2 runtime isolation blocked/i);
      }
    });

    it('desktop/package.mjs embeds validated AOS_V2_DEFAULT_REPO into channel.json and refuses primary checkout, v1 dirs, or relative paths', () => {
      const world = makeStandInWorld();
      const fakePkgRoot = path.join(world.root, 'fake-pkg-repo');
      fs.mkdirSync(path.join(fakePkgRoot, 'desktop', 'assets'), { recursive: true });
      fs.mkdirSync(path.join(fakePkgRoot, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(fakePkgRoot, 'app-dist', 'desktop'), { recursive: true });
      fs.copyFileSync(path.join(REPO, 'desktop', 'package.mjs'), path.join(fakePkgRoot, 'desktop', 'package.mjs'));
      fs.copyFileSync(path.join(REPO, 'scripts', 'install-channel.mjs'), path.join(fakePkgRoot, 'scripts', 'install-channel.mjs'));
      fs.copyFileSync(path.join(REPO, 'scripts', 'release-prune.mjs'), path.join(fakePkgRoot, 'scripts', 'release-prune.mjs'));
      fs.writeFileSync(path.join(fakePkgRoot, 'package.json'), JSON.stringify({ name: 'agentic-os', version: '0.1.0', type: 'module' }));
      fs.writeFileSync(path.join(fakePkgRoot, 'app-dist', 'desktop', 'main.js'), 'export {};\n');
      fs.writeFileSync(path.join(fakePkgRoot, 'desktop', 'assets', 'icon.txt'), 'icon\n');

      const runPackage = (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
        const env: NodeJS.ProcessEnv = {
          PATH: process.env.PATH ?? '',
          SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
          ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
          ...world.env,
          ...extraEnv,
        };
        for (const [k, v] of Object.entries(env)) {
          if (v === undefined) delete env[k];
        }
        return spawnSync(process.execPath, [path.join(fakePkgRoot, 'desktop', 'package.mjs'), ...args], {
          cwd: fakePkgRoot,
          env,
          encoding: 'utf8',
          timeout: 20_000,
          windowsHide: true,
        });
      };

      // Valid worktree via AOS_V2_DEFAULT_REPO -> exits 0 and writes defaultRepo into app-stage-v2/app-dist/channel.json
      const ok = runPackage(['--channel', 'v2'], { AOS_V2_DEFAULT_REPO: world.fakeWorktree });
      expect(ok.status, ok.stderr).toBe(0);
      const manifestPath = path.join(fakePkgRoot, 'app-stage-v2', 'app-dist', tsChannel.CHANNEL_MANIFEST_FILE);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { version?: number; channel?: string; defaultRepo?: string };
      expect(manifest).toEqual({
        version: 1,
        channel: 'v2',
        defaultRepo: path.resolve(world.fakeWorktree),
      });

      // Primary git checkout -> refused with exit 2
      const primaryRefusal = runPackage(['--channel', 'v2'], { AOS_V2_DEFAULT_REPO: world.fakeMain });
      expect(primaryRefusal.status).toBe(2);
      expect(primaryRefusal.stderr).toMatch(/primary git checkout/i);

      // v1 install directory -> refused with exit 2
      const v1InstallRefusal = runPackage(['--channel', 'v2'], { AOS_V2_DEFAULT_REPO: world.v1InstallDir });
      expect(v1InstallRefusal.status).toBe(2);
      expect(v1InstallRefusal.stderr).toMatch(/overlaps v1/i);

      // Relative path -> refused with exit 2
      const relRefusal = runPackage(['--channel', 'v2'], { AOS_V2_DEFAULT_REPO: 'relative/path' });
      expect(relRefusal.status).toBe(2);
      expect(relRefusal.stderr).toMatch(/absolute path/i);

      // v1 staging deletes any stale channel.json
      const v1StageChannel = path.join(fakePkgRoot, 'app-stage', 'app-dist', tsChannel.CHANNEL_MANIFEST_FILE);
      fs.mkdirSync(path.dirname(v1StageChannel), { recursive: true });
      fs.writeFileSync(v1StageChannel, JSON.stringify({ version: 1, channel: 'v2', defaultRepo: world.fakeWorktree }));
      const v1Ok = runPackage(['--channel', 'v1']);
      expect(v1Ok.status, v1Ok.stderr).toBe(0);
      expect(fs.existsSync(v1StageChannel)).toBe(false);
    });
  });

  describe('J10: channel-aware check-receipt destination isolation', () => {
    it('routes linked worktree and v2 check receipts into v2 backups while preserving v1 primary main destination', () => {
      const world = makeStandInWorld();
      const cleanEnv: NodeJS.ProcessEnv = { ...world.env };
      delete cleanEnv.AGENTIC_OS_BACKUPS;

      // Primary checkout on `main` -> keeps v1 `<main>-Backups` destination.
      const v1Dest = mjsChannel.checkReceiptsBackupsDir(world.fakeMain, cleanEnv, world.home);
      expect(mjsChannel.samePath(v1Dest, world.fakeMainBackups)).toBe(true);

      // Linked worktree (even without LATTICE_INSTALL_CHANNEL) -> routes into v2 backups directory.
      const wtDest = mjsChannel.checkReceiptsBackupsDir(world.fakeWorktree, cleanEnv, world.home);
      expect(mjsChannel.samePath(wtDest, world.v2BackupsDir)).toBe(true);

      // Explicit LATTICE_INSTALL_CHANNEL=v2 -> routes into v2 backups directory.
      const v2EnvDest = mjsChannel.checkReceiptsBackupsDir(world.fakeMain, { ...cleanEnv, LATTICE_INSTALL_CHANNEL: 'v2' }, world.home);
      expect(mjsChannel.samePath(v2EnvDest, world.v2BackupsDir)).toBe(true);

      // Explicit AGENTIC_OS_BACKUPS override -> honored for test sandboxes/CI.
      const customBackups = path.join(world.root, 'custom-check-backups');
      const overrideDest = mjsChannel.checkReceiptsBackupsDir(world.fakeWorktree, { ...cleanEnv, AGENTIC_OS_BACKUPS: customBackups }, world.home);
      expect(mjsChannel.samePath(overrideDest, customBackups)).toBe(true);

      // Behavioral write check: writing a receipt for the worktree lands ONLY in v2BackupsDir/records/checks, never fakeMainBackups.
      const written = writeCheckReceipt(wtDest, {
        collector: 'check-fast',
        command: 'node scripts/check-fast.mjs --label test',
        label: 'j10-receipt-isolation-test',
        startedAt: '2026-12-03T00:00:00.000Z',
        endedAt: '2026-12-03T00:00:01.000Z',
        exitCode: 0,
        result: 'passed',
        source: { clean: true },
        summary: 'ok',
      });
      expect(written.id).toBeTruthy();
      const expectedReceiptPath = path.join(world.v2BackupsDir, 'records', 'checks', `${written.id}.json`);
      expect(fs.existsSync(expectedReceiptPath)).toBe(true);
      expect(fs.existsSync(path.join(world.fakeMainBackups, 'records', 'checks'))).toBe(false);
    });
  });

  describe('Track A: packaged broker discovery, keep-alive stop(), quit-app v2 title, per-host opt-outs, and terminalColdPark preference', () => {
    it('resolveRustBrokerBinaryPath checks resourcesPath/native-bin, app-stage-v2/native-bin, and app-stage/native-bin in priority order', () => {
      const root = makeTempRoot('lattice-act-a-broker-');
      const exeName = process.platform === 'win32' ? 'lattice-process-broker.exe' : 'lattice-process-broker';
      const resourcesPath = path.join(root, 'resources');
      const resBin = path.join(resourcesPath, 'native-bin', exeName);
      const stageV2Bin = path.join(root, 'app-stage-v2', 'native-bin', exeName);
      const stageV1Bin = path.join(root, 'app-stage', 'native-bin', exeName);

      // Nothing present -> undefined
      expect(resolveRustBrokerBinaryPath(undefined, { resourcesPath, repoRoot: root, env: {} })).toBeUndefined();

      // Only app-stage/native-bin present -> resolves app-stage
      fs.mkdirSync(path.dirname(stageV1Bin), { recursive: true });
      fs.writeFileSync(stageV1Bin, 'stage-v1');
      expect(resolveRustBrokerBinaryPath(undefined, { resourcesPath, repoRoot: root, env: {} })).toBe(stageV1Bin);

      // Add app-stage-v2/native-bin -> takes precedence over app-stage
      fs.mkdirSync(path.dirname(stageV2Bin), { recursive: true });
      fs.writeFileSync(stageV2Bin, 'stage-v2');
      expect(resolveRustBrokerBinaryPath(undefined, { resourcesPath, repoRoot: root, env: {} })).toBe(stageV2Bin);

      // Add resourcesPath/native-bin -> packaged Electron resources win
      fs.mkdirSync(path.dirname(resBin), { recursive: true });
      fs.writeFileSync(resBin, 'packaged-resources');
      expect(resolveRustBrokerBinaryPath(undefined, { resourcesPath, repoRoot: root, env: {} })).toBe(resBin);
    });

    it('startServer(...).stop() completes promptly with an open HTTP keep-alive client connection and persists terminalColdPark preference', async () => {
      const world = makeStandInWorld();
      fs.mkdirSync(world.v2DataDir, { recursive: true });

      const keys = [
        'LATTICE_INSTALL_CHANNEL', 'AGENTIC_OS_MODULES_OFF', 'AGENTIC_OS_MODULE_DEFAULTS',
        'AGENTIC_OS_DATA', 'AGENTIC_OS_DATA_DIR', 'AGENTIC_OS_PORT', 'AGENTIC_OS_VAULT',
        'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA',
        'AGENTIC_OS_LOCAL_DIR', 'AGENTIC_OS_BACKUPS', 'AOS_UPDATE_MARKER',
        'AOS_ISSUES_INBOX', 'AOS_GATEWAY_DIR', 'AOS_GATEWAY_STATUS', 'AOS_GATEWAY_BACKEND',
      ] as const;
      const prevEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

      const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 60_000, maxSockets: 2 });
      let service: Awaited<ReturnType<typeof startServer>> | undefined;
      try {
        Object.assign(process.env, world.env, { LATTICE_INSTALL_CHANNEL: 'v2' });
        delete process.env.AGENTIC_OS_MODULES_OFF;
        delete process.env.AGENTIC_OS_MODULE_DEFAULTS;
        delete process.env.AGENTIC_OS_DATA;
        delete process.env.AGENTIC_OS_DATA_DIR;
        delete process.env.AGENTIC_OS_PORT;
        delete process.env.AGENTIC_OS_VAULT;

        const port = await freeLoopbackPort();
        const cfg = loadConfig({ repoRoot: world.fakeWorktree, dataDir: world.v2DataDir, port }, { ownerOnlyData: false });
        service = await startServer({ config: cfg, seedReal: false, discoverVault: false });

        // Exercise PATCH /api/preferences terminalColdPark off and on
        const enter = await fetch(`http://127.0.0.1:${port}${service.entryPath}`, { redirect: 'manual' });
        const cookie = enter.headers.get('set-cookie')?.split(';')[0] ?? '';
        const origin = `http://127.0.0.1:${port}`;
        const disableRes = await fetch(`${origin}/api/preferences`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
          body: JSON.stringify({ terminalColdPark: false }),
        });
        expect(disableRes.status).toBe(200);
        expect(((await disableRes.json()) as { terminalColdPark?: boolean }).terminalColdPark).toBe(false);

        const enableRes = await fetch(`${origin}/api/preferences`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
          body: JSON.stringify({ terminalColdPark: true }),
        });
        expect(enableRes.status).toBe(200);
        expect(((await enableRes.json()) as { terminalColdPark?: boolean }).terminalColdPark).toBe(true);

        // Open a persistent HTTP/1.1 keep-alive connection and leave it open while stop() runs
        const statusCode = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: '/api/health',
              method: 'GET',
              agent,
              headers: { Connection: 'keep-alive' },
            },
            (res) => {
              res.resume();
              res.on('end', () => resolve(res.statusCode ?? 0));
            },
          );
          req.on('error', reject);
          req.end();
        });
        expect(statusCode).toBe(200);
        expect(Object.keys(agent.freeSockets).length).toBeGreaterThan(0);

        const startedStopAt = Date.now();
        await service.stop();
        const elapsedMs = Date.now() - startedStopAt;
        service = undefined;
        expect(elapsedMs).toBeLessThan(3_000);
      } finally {
        agent.destroy();
        if (service) await service.stop().catch(() => undefined);
        for (const k of keys) {
          if (prevEnv[k] === undefined) delete process.env[k];
          else process.env[k] = prevEnv[k];
        }
      }
    });

    it('quit-app.ps1 default window titles include Lattice Aspect v2', () => {
      const quitScript = fs.readFileSync(path.join(REPO, 'scripts', 'quit-app.ps1'), 'utf8');
      expect(quitScript).toContain("@('Lattice Aspect', 'Agentic OS')");
      expect(quitScript).toContain("'Lattice Aspect v2'");
    });

    it.skipIf(process.platform !== 'win32')('launch-v2.ps1 -DryRun forwards all 6 per-host opt-out switches (and env=off in -Detached mode) with matching CLI flags', () => {
      const world = makeStandInWorld();
      const switches: ReadonlyArray<readonly [string, string, string, string?]> = [
        ['-ProcessHostOff', 'LATTICE_NATIVE_PROCESS_HOST', '--no-process-host'],
        ['-TerminalHostOff', 'LATTICE_NATIVE_TERMINAL_HOST', '--no-terminal-host'],
        ['-FsWatchOff', 'LATTICE_NATIVE_WATCHER', '--no-fs-watch'],
        ['-OrchestrationOff', 'LATTICE_NATIVE_ORCHESTRATION', '--no-orchestration'],
        ['-ShadowDbOff', 'LATTICE_NATIVE_SHADOW_DB', '--no-shadow-db'],
        ['-WorktreePoolOff', 'LATTICE_NATIVE_WORKTREE_POOL', '--no-worktree-pool', '--no-worktree-pool-only'],
      ];
      const clearEnv = Object.fromEntries(switches.map(([, envKey]) => [envKey, '']));

      // 1. Default launch leaves all opt-out flags absent.
      const base = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree], clearEnv);
      expect(base.status, base.stderr).toBe(0);
      const baseParsed = JSON.parse(base.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(baseParsed.ok).toBe(true);
      for (const [, envKey, cliFlag, envOffCli] of switches) {
        expect(baseParsed.env[envKey]).toBeUndefined();
        expect(baseParsed.args).not.toContain(cliFlag);
        if (envOffCli) expect(baseParsed.args).not.toContain(envOffCli);
        expect(hasSwitch(['--channel', 'v2', cliFlag], cliFlag)).toBe(true);
        expect(hasSwitch(['--channel', 'v2', '--', cliFlag], cliFlag)).toBe(false);
      }

      // 2. Passing all 6 PowerShell switches sets every env var to 'off' and forwards every CLI switch.
      const allPsFlags = switches.map(([psFlag]) => psFlag);
      const allOff = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, ...allPsFlags], clearEnv);
      expect(allOff.status, allOff.stderr).toBe(0);
      const allParsed = JSON.parse(allOff.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(allParsed.ok).toBe(true);
      for (const [, envKey, cliFlag] of switches) {
        expect(allParsed.env[envKey]).toBe('off');
        expect(allParsed.args).toContain(cliFlag);
      }

      // 3. Env=off with -Detached forwards every CLI switch so Explorer shortcut preserves opt-outs.
      const allEnvOff = Object.fromEntries(switches.map(([, envKey]) => [envKey, 'off']));
      const detached = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Detached', '-Repo', world.fakeWorktree], allEnvOff);
      expect(detached.status, detached.stderr).toBe(0);
      const detachedParsed = JSON.parse(detached.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(detachedParsed.ok).toBe(true);
      expect(detachedParsed.detached).toBe(true);
      for (const [, envKey, cliFlag, envOffCli] of switches) {
        expect(detachedParsed.env[envKey]).toBe('off');
        expect(detachedParsed.args).toContain(envOffCli ?? cliFlag);
      }
    });

    it.skipIf(process.platform !== 'win32')('launch-v2.ps1 -ProviderBrokerOn / -ProviderBrokerOff forwards one-launch CLI flags cleanly and leaves env unset for v2 default ON', () => {
      const world = makeStandInWorld();
      const clearEnv = { LATTICE_NATIVE_PROVIDER_BROKER: '' };

      // 1. Default launch leaves LATTICE_NATIVE_PROVIDER_BROKER unset and forwards neither CLI flag.
      const base = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree], clearEnv);
      expect(base.status, base.stderr).toBe(0);
      const baseParsed = JSON.parse(base.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(baseParsed.ok).toBe(true);
      expect(baseParsed.env.LATTICE_NATIVE_PROVIDER_BROKER).toBeUndefined();
      expect(baseParsed.args).not.toContain('--provider-broker');
      expect(baseParsed.args).not.toContain('--no-provider-broker');
      expect(hasSwitch(['--channel', 'v2', '--provider-broker'], '--provider-broker')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--provider-broker'], '--provider-broker')).toBe(false);
      expect(hasSwitch(['--channel', 'v2', '--no-provider-broker'], '--no-provider-broker')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--no-provider-broker'], '--no-provider-broker')).toBe(false);

      // 2. -ProviderBrokerOn sets env='on' and forwards --provider-broker (direct and -Detached).
      for (const extra of [[], ['-Detached']]) {
        const onRun = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-ProviderBrokerOn', ...extra], clearEnv);
        expect(onRun.status, onRun.stderr).toBe(0);
        const onParsed = JSON.parse(onRun.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
        expect(onParsed.ok).toBe(true);
        expect(onParsed.env.LATTICE_NATIVE_PROVIDER_BROKER).toBe('on');
        expect(onParsed.args).toContain('--provider-broker');
        expect(onParsed.args).not.toContain('--no-provider-broker');
      }

      // 3. -ProviderBrokerOff (and env='off' in -Detached mode) sets env='off' and forwards --no-provider-broker.
      const offRun = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-ProviderBrokerOff'], clearEnv);
      expect(offRun.status, offRun.stderr).toBe(0);
      const offParsed = JSON.parse(offRun.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(offParsed.ok).toBe(true);
      expect(offParsed.env.LATTICE_NATIVE_PROVIDER_BROKER).toBe('off');
      expect(offParsed.args).toContain('--no-provider-broker');
      expect(offParsed.args).not.toContain('--provider-broker');

      const envOffDetached = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Detached', '-Repo', world.fakeWorktree], { LATTICE_NATIVE_PROVIDER_BROKER: 'off' });
      expect(envOffDetached.status, envOffDetached.stderr).toBe(0);
      const envOffParsed = JSON.parse(envOffDetached.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(envOffParsed.ok).toBe(true);
      expect(envOffParsed.detached).toBe(true);
      expect(envOffParsed.env.LATTICE_NATIVE_PROVIDER_BROKER).toBe('off');
      expect(envOffParsed.args).toContain('--no-provider-broker');
      expect(envOffParsed.args).not.toContain('--provider-broker');

      // 4. Combining -ProviderBrokerOn and -ProviderBrokerOff is refused with exit code 2.
      const conflict = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-ProviderBrokerOn', '-ProviderBrokerOff'], clearEnv);
      expect(conflict.status).toBe(2);
      expect(conflict.stderr).toContain('Refused:');
      expect(conflict.stderr).toContain('-ProviderBrokerOn');

      // 5. desktop/main.ts scopes HOST_OPT_IN_SWITCHES to installChannel === 'v2' and applies them before HOST_OPT_OUT_SWITCHES so --no-provider-broker wins.
      const mainSrc = fs.readFileSync(path.join(REPO, 'desktop', 'main.ts'), 'utf8');
      expect(mainSrc).toContain("['--provider-broker', 'LATTICE_NATIVE_PROVIDER_BROKER']");
      expect(mainSrc).toContain("['--no-provider-broker', 'LATTICE_NATIVE_PROVIDER_BROKER']");
      const v2GuardIdx = mainSrc.indexOf("if (installChannel === 'v2') {");
      const optInApplyIdx = mainSrc.indexOf("for (const envKey of hostOptIns) process.env[envKey] = 'on';");
      const optOutApplyIdx = mainSrc.indexOf("for (const envKey of hostOptOuts) process.env[envKey] = 'off';");
      expect(v2GuardIdx).toBeGreaterThan(-1);
      expect(optInApplyIdx).toBeGreaterThan(v2GuardIdx);
      expect(optOutApplyIdx).toBeGreaterThan(optInApplyIdx);
      const betweenV2AndOptOut = mainSrc.slice(v2GuardIdx, optOutApplyIdx);
      expect(betweenV2AndOptOut).toContain("for (const envKey of hostOptIns) process.env[envKey] = 'on';");
    });

    it.skipIf(process.platform !== 'win32')('launch-v2.ps1 -RuntimeHostOn / -RuntimeHostOff keeps switches OFF by default (R3), couples explicit switches over env, and refuses conflict', () => {
      const world = makeStandInWorld();
      const clearEnv = {
        LATTICE_NATIVE_RUNTIME_HOST: '',
        LATTICE_NATIVE_RUNTIME_HOST_ROUTE: '',
      };

      // 1. Default launch leaves both runtime-host env vars unset and forwards neither CLI flag (switches stay OFF by default under R3).
      const base = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree], clearEnv);
      expect(base.status, base.stderr).toBe(0);
      const baseParsed = JSON.parse(base.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(baseParsed.ok).toBe(true);
      expect(baseParsed.env.LATTICE_NATIVE_RUNTIME_HOST).toBeUndefined();
      expect(baseParsed.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE).toBeUndefined();
      expect(baseParsed.args).not.toContain('--runtime-host');
      expect(baseParsed.args).not.toContain('--no-runtime-host');
      expect(baseParsed.args).not.toContain('--runtime-host-only');
      expect(baseParsed.args).not.toContain('--no-runtime-host-only');
      expect(baseParsed.args).not.toContain('--runtime-host-route');
      expect(baseParsed.args).not.toContain('--no-runtime-host-route');
      expect(hasSwitch(['--channel', 'v2', '--runtime-host'], '--runtime-host')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--runtime-host'], '--runtime-host')).toBe(false);
      expect(hasSwitch(['--channel', 'v2', '--no-runtime-host'], '--no-runtime-host')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--no-runtime-host'], '--no-runtime-host')).toBe(false);

      // 2. Explicit -RuntimeHostOn sets BOTH env vars='on' and forwards --runtime-host (direct and -Detached), overriding env='off'.
      for (const extra of [[], ['-Detached']]) {
        for (const baseEnv of [clearEnv, { LATTICE_NATIVE_RUNTIME_HOST: 'off', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'off' }]) {
          const onRun = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-RuntimeHostOn', ...extra], baseEnv);
          expect(onRun.status, onRun.stderr).toBe(0);
          const onParsed = JSON.parse(onRun.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
          expect(onParsed.ok).toBe(true);
          expect(onParsed.env.LATTICE_NATIVE_RUNTIME_HOST).toBe('on');
          expect(onParsed.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE).toBe('on');
          expect(onParsed.args).toContain('--runtime-host');
          expect(onParsed.args).not.toContain('--no-runtime-host');
        }
      }

      // 3. Explicit -RuntimeHostOff sets BOTH env vars='off' and forwards --no-runtime-host (direct and -Detached), overriding env='on'.
      for (const extra of [[], ['-Detached']]) {
        for (const baseEnv of [clearEnv, { LATTICE_NATIVE_RUNTIME_HOST: 'on', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'on' }]) {
          const offRun = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-RuntimeHostOff', ...extra], baseEnv);
          expect(offRun.status, offRun.stderr).toBe(0);
          const offParsed = JSON.parse(offRun.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
          expect(offParsed.ok).toBe(true);
          expect(offParsed.env.LATTICE_NATIVE_RUNTIME_HOST).toBe('off');
          expect(offParsed.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE).toBe('off');
          expect(offParsed.args).toContain('--no-runtime-host');
          expect(offParsed.args).not.toContain('--runtime-host');
        }
      }

      // 4. Combining -RuntimeHostOn and -RuntimeHostOff is refused with exit code 2.
      const conflict = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-RuntimeHostOn', '-RuntimeHostOff'], clearEnv);
      expect(conflict.status).toBe(2);
      expect(conflict.stderr).toContain('Refused:');
      expect(conflict.stderr).toContain('-RuntimeHostOn');
    }, 60_000);

    it.skipIf(process.platform !== 'win32')('launch-v2.ps1 preserves independent LATTICE_NATIVE_RUNTIME_HOST and LATTICE_NATIVE_RUNTIME_HOST_ROUTE env settings (with independent CLI flags for -Detached)', () => {
      const world = makeStandInWorld();
      const allRuntimeFlags = [
        '--runtime-host',
        '--no-runtime-host',
        '--runtime-host-only',
        '--no-runtime-host-only',
        '--runtime-host-route',
        '--no-runtime-host-route',
      ] as const;

      // Without explicit -RuntimeHostOn/-RuntimeHostOff, both settings stay strictly independent (no promotion or coupling)
      // and emit independent CLI flags so Explorer -Detached launches preserve each setting accurately.
      const independentMatrix: ReadonlyArray<{
        readonly label: string;
        readonly envIn: { readonly LATTICE_NATIVE_RUNTIME_HOST: string; readonly LATTICE_NATIVE_RUNTIME_HOST_ROUTE: string };
        readonly expectedHost: string | undefined;
        readonly expectedRoute: string | undefined;
        readonly expectedArgs: readonly string[];
      }> = [
        {
          label: 'host=on, route=unset',
          envIn: { LATTICE_NATIVE_RUNTIME_HOST: 'on', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: '' },
          expectedHost: 'on',
          expectedRoute: undefined,
          expectedArgs: ['--runtime-host-only'],
        },
        {
          label: 'host=unset, route=on',
          envIn: { LATTICE_NATIVE_RUNTIME_HOST: '', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'on' },
          expectedHost: undefined,
          expectedRoute: 'on',
          expectedArgs: ['--runtime-host-route'],
        },
        {
          label: 'host=on, route=off',
          envIn: { LATTICE_NATIVE_RUNTIME_HOST: 'on', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'off' },
          expectedHost: 'on',
          expectedRoute: 'off',
          expectedArgs: ['--runtime-host-only', '--no-runtime-host-route'],
        },
        {
          label: 'host=off, route=on',
          envIn: { LATTICE_NATIVE_RUNTIME_HOST: 'off', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'on' },
          expectedHost: 'off',
          expectedRoute: 'on',
          expectedArgs: ['--no-runtime-host-only', '--runtime-host-route'],
        },
        {
          label: 'host=on, route=on',
          envIn: { LATTICE_NATIVE_RUNTIME_HOST: 'on', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'on' },
          expectedHost: 'on',
          expectedRoute: 'on',
          expectedArgs: ['--runtime-host-only', '--runtime-host-route'],
        },
        {
          label: 'both unset',
          envIn: { LATTICE_NATIVE_RUNTIME_HOST: '', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: '' },
          expectedHost: undefined,
          expectedRoute: undefined,
          expectedArgs: [],
        },
      ];
      for (const extra of [[], ['-Detached']]) {
        const mode = extra.length ? 'detached' : 'normal';
        for (const row of independentMatrix) {
          const run = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, ...extra], row.envIn);
          expect(run.status, `${row.label} (${mode}): ${run.stderr}`).toBe(0);
          const parsed = JSON.parse(run.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
          expect(parsed.ok, `${row.label} (${mode})`).toBe(true);
          expect(parsed.env.LATTICE_NATIVE_RUNTIME_HOST, `${row.label} (${mode}) host`).toBe(row.expectedHost);
          expect(parsed.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE, `${row.label} (${mode}) route`).toBe(row.expectedRoute);
          for (const flag of allRuntimeFlags) {
            if (row.expectedArgs.includes(flag)) {
              expect(parsed.args, `${row.label} (${mode}) expects ${flag}`).toContain(flag);
            } else {
              expect(parsed.args, `${row.label} (${mode}) forbids ${flag}`).not.toContain(flag);
            }
          }
        }
      }
    }, 60_000);

    it.skipIf(process.platform !== 'win32')('desktop/main.ts --runtime-host / --no-runtime-host and independent switches opt in on v2 only, enforce --no-runtime-host dominance, and stop at -- and join links', () => {
      const world = makeStandInWorld();
      const mainSrc = fs.readFileSync(path.join(REPO, 'desktop', 'main.ts'), 'utf8');
      expect(mainSrc).toContain("['--runtime-host', 'LATTICE_NATIVE_RUNTIME_HOST']");
      expect(mainSrc).toContain("['--runtime-host', 'LATTICE_NATIVE_RUNTIME_HOST_ROUTE']");
      expect(mainSrc).toContain("['--runtime-host-only', 'LATTICE_NATIVE_RUNTIME_HOST']");
      expect(mainSrc).toContain("['--runtime-host-route', 'LATTICE_NATIVE_RUNTIME_HOST_ROUTE']");
      expect(mainSrc).toContain("['--no-runtime-host', 'LATTICE_NATIVE_RUNTIME_HOST']");
      expect(mainSrc).toContain("['--no-runtime-host', 'LATTICE_NATIVE_RUNTIME_HOST_ROUTE']");
      expect(mainSrc).toContain("['--no-runtime-host-only', 'LATTICE_NATIVE_RUNTIME_HOST']");
      expect(mainSrc).toContain("['--no-runtime-host-route', 'LATTICE_NATIVE_RUNTIME_HOST_ROUTE']");

      const harnessDir = makeTempRoot('lattice-rh-main-');
      const probeOut = path.join(harnessDir, 'env-probe.json');
      const stubLoader = path.join(harnessDir, 'register-electron-stub.mjs');
      fs.mkdirSync(path.join(world.fakeWorktree, 'dist', 'server', 'server'), { recursive: true });
      fs.mkdirSync(path.join(world.fakeWorktree, 'dist', 'client'), { recursive: true });
      fs.writeFileSync(path.join(world.fakeWorktree, 'dist', 'server', 'server', 'start.js'), 'export async function startServer() { throw new Error("not reached"); }\n');
      fs.writeFileSync(path.join(world.fakeWorktree, 'dist', 'client', 'index.html'), '<!doctype html>\n');
      fs.writeFileSync(
        path.join(world.fakeWorktree, 'dist', 'server', 'server', 'config.js'),
        `import fs from 'node:fs';
fs.writeFileSync(process.env.RH_PROBE_OUT, JSON.stringify({
  host: process.env.LATTICE_NATIVE_RUNTIME_HOST ?? null,
  route: process.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE ?? null,
}));
process.exit(0);
`,
      );
      const stubSource = `
        let userData = ${JSON.stringify(world.v2ProfileDir)};
        export const app = {
          getPath: (k) => k === 'appData' ? ${JSON.stringify(world.appData)} : k === 'userData' ? userData : ${JSON.stringify(world.root)},
          exit: (code) => process.exit(code ?? 0),
          setName: () => {},
          setPath: (k, v) => { if (k === 'userData') userData = v; },
          setAppUserModelId: () => {},
          setToastActivatorCLSID: () => {},
          enableSandbox: () => {},
          requestSingleInstanceLock: () => true,
          setAsDefaultProtocolClient: () => true,
          on: () => {},
          whenReady: () => Promise.resolve(),
          isPackaged: false,
        };
        export const BrowserWindow = class {};
        export const WebContentsView = class {};
        export const Menu = {};
        export const Notification = class {};
        export const Tray = class {};
        export const desktopCapturer = {};
        export const dialog = {};
        export const ipcMain = { handle: () => {}, on: () => {} };
        export const nativeTheme = { shouldUseDarkColorsForSystemIntegratedUI: true, on: () => {} };
        export const screen = { getAllDisplays: () => [] };
        export const shell = {};
        export const session = {};
      `;
      const hookUrl = `data:text/javascript;base64,${Buffer.from(`
        export async function resolve(specifier, context, nextResolve) {
          if (specifier === 'electron') return { url: 'stub:electron', shortCircuit: true };
          return nextResolve(specifier, context);
        }
        export async function load(url, context, nextLoad) {
          if (url === 'stub:electron') return { format: 'module', source: ${JSON.stringify(stubSource)}, shortCircuit: true };
          return nextLoad(url, context);
        }
      `).toString('base64')}`;
      fs.writeFileSync(stubLoader, `import { register } from 'node:module'; register(${JSON.stringify(hookUrl)});\n`);

      const tsxBin = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const probeMain = (channel: 'v1' | 'v2', extraArgs: string[], envOverrides: Record<string, string | undefined> = {}) => {
        try { fs.rmSync(probeOut, { force: true }); } catch { /* absent */ }
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          ...world.env,
          LATTICE_INSTALL_CHANNEL: channel,
          RH_PROBE_OUT: probeOut,
          ...envOverrides,
        };
        if (envOverrides.LATTICE_NATIVE_RUNTIME_HOST === undefined) delete env.LATTICE_NATIVE_RUNTIME_HOST;
        if (envOverrides.LATTICE_NATIVE_RUNTIME_HOST_ROUTE === undefined) delete env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE;
        const prof = channel === 'v2' ? world.v2ProfileDir : path.join(world.root, 'v1-probe-profile');
        const res = spawnSync(
          process.execPath,
          [
            tsxBin, '--import', pathToFileURL(stubLoader).href, path.join(REPO, 'desktop', 'main.ts'),
            '--channel', channel, '--repo', world.fakeWorktree, '--data', world.v2DataDir, '--port', '54891', '--profile', prof,
            ...extraArgs,
          ],
          { cwd: REPO, encoding: 'utf8', timeout: 20_000, windowsHide: true, env },
        );
        expect(res.status, res.stderr || res.stdout).toBe(0);
        return JSON.parse(fs.readFileSync(probeOut, 'utf8')) as { host: string | null; route: string | null };
      };

      // Coupled explicit switches & independent switches on v2
      expect(probeMain('v2', ['--runtime-host'])).toEqual({ host: 'on', route: 'on' });
      expect(probeMain('v2', ['--runtime-host-only'])).toEqual({ host: 'on', route: null });
      expect(probeMain('v2', ['--runtime-host-route'])).toEqual({ host: null, route: 'on' });
      expect(probeMain('v2', ['--runtime-host-only', '--no-runtime-host-route'])).toEqual({ host: 'on', route: 'off' });
      expect(probeMain('v2', ['--no-runtime-host-only', '--runtime-host-route'])).toEqual({ host: 'off', route: 'on' });
      expect(probeMain('v2', ['--runtime-host-only', '--runtime-host-route'])).toEqual({ host: 'on', route: 'on' });

      // --no-runtime-host dominates all opt-ins and env
      expect(probeMain('v2', ['--runtime-host', '--no-runtime-host'])).toEqual({ host: 'off', route: 'off' });
      expect(probeMain('v2', ['--runtime-host-only', '--runtime-host-route', '--no-runtime-host'])).toEqual({ host: 'off', route: 'off' });
      expect(probeMain('v2', ['--no-runtime-host'], { LATTICE_NATIVE_RUNTIME_HOST: 'on', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'on' })).toEqual({ host: 'off', route: 'off' });

      // Switch parsing stops at -- and join links
      expect(probeMain('v2', ['--', '--runtime-host'])).toEqual({ host: null, route: null });
      expect(probeMain('v2', ['lattice-aspect://join/lsi2.test', '--runtime-host-only'])).toEqual({ host: null, route: null });

      // v1 ignores all runtime-host opt-ins
      expect(probeMain('v1', ['--runtime-host', '--runtime-host-only', '--runtime-host-route'])).toEqual({ host: null, route: null });
    }, 60_000);

    it.skipIf(process.platform !== 'win32')('launch-v2.ps1 -WorktreePoolOn / -WorktreePoolOff keeps switches OFF by default (R3), couples explicit switches over env, and refuses conflict', async () => {
      const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
      const world = makeStandInWorld();
      const clearEnv = {
        LATTICE_NATIVE_WORKTREE_POOL: '',
        LATTICE_NATIVE_WORKTREE_POOL_USE: '',
      };

      // 1. Default launch leaves both worktree-pool env vars unset and forwards no worktree-pool CLI flags (switches stay OFF by default under R3).
      const base = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree], clearEnv);
      expect(base.status, base.stderr).toBe(0);
      const baseParsed = JSON.parse(base.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(baseParsed.ok).toBe(true);
      expect(baseParsed.env.LATTICE_NATIVE_WORKTREE_POOL).toBeUndefined();
      expect(baseParsed.env.LATTICE_NATIVE_WORKTREE_POOL_USE).toBeUndefined();
      expect(baseParsed.args).not.toContain('--worktree-pool');
      expect(baseParsed.args).not.toContain('--no-worktree-pool');
      expect(baseParsed.args).not.toContain('--worktree-pool-only');
      expect(baseParsed.args).not.toContain('--no-worktree-pool-only');
      expect(baseParsed.args).not.toContain('--worktree-pool-use');
      expect(baseParsed.args).not.toContain('--no-worktree-pool-use');
      expect(hasSwitch(['--channel', 'v2', '--worktree-pool'], '--worktree-pool')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--worktree-pool'], '--worktree-pool')).toBe(false);
      expect(hasSwitch(['--channel', 'v2', '--no-worktree-pool'], '--no-worktree-pool')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--no-worktree-pool'], '--no-worktree-pool')).toBe(false);

      // 2. Explicit -WorktreePoolOn sets BOTH env vars='on' and forwards --worktree-pool (direct and -Detached), overriding env='off'.
      for (const extra of [[], ['-Detached']]) {
        for (const baseEnv of [clearEnv, { LATTICE_NATIVE_WORKTREE_POOL: 'off', LATTICE_NATIVE_WORKTREE_POOL_USE: 'off' }]) {
          await yieldLoop();
          const onRun = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-WorktreePoolOn', ...extra], baseEnv);
          expect(onRun.status, onRun.stderr).toBe(0);
          const onParsed = JSON.parse(onRun.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
          expect(onParsed.ok).toBe(true);
          expect(onParsed.env.LATTICE_NATIVE_WORKTREE_POOL).toBe('on');
          expect(onParsed.env.LATTICE_NATIVE_WORKTREE_POOL_USE).toBe('on');
          expect(onParsed.args).toContain('--worktree-pool');
          expect(onParsed.args).not.toContain('--no-worktree-pool');
        }
      }

      // 3. Explicit -WorktreePoolOff sets BOTH env vars='off' and forwards --no-worktree-pool (direct and -Detached), overriding env='on'.
      for (const extra of [[], ['-Detached']]) {
        for (const baseEnv of [clearEnv, { LATTICE_NATIVE_WORKTREE_POOL: 'on', LATTICE_NATIVE_WORKTREE_POOL_USE: 'on' }]) {
          await yieldLoop();
          const offRun = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-WorktreePoolOff', ...extra], baseEnv);
          expect(offRun.status, offRun.stderr).toBe(0);
          const offParsed = JSON.parse(offRun.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
          expect(offParsed.ok).toBe(true);
          expect(offParsed.env.LATTICE_NATIVE_WORKTREE_POOL).toBe('off');
          expect(offParsed.env.LATTICE_NATIVE_WORKTREE_POOL_USE).toBe('off');
          expect(offParsed.args).toContain('--no-worktree-pool');
          expect(offParsed.args).not.toContain('--worktree-pool');
        }
      }

      // 4. Combining -WorktreePoolOn and -WorktreePoolOff is refused with exit code 2.
      const conflict = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-WorktreePoolOn', '-WorktreePoolOff'], clearEnv);
      expect(conflict.status).toBe(2);
      expect(conflict.stderr).toContain('Refused:');
      expect(conflict.stderr).toContain('-WorktreePoolOn');
    }, 60_000);

    it.skipIf(process.platform !== 'win32')('launch-v2.ps1 -RoomsCompareOn / -RoomsCompareOff keeps switch OFF by default (R3), overrides ambient env, and refuses conflict', async () => {
      const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
      const world = makeStandInWorld();
      const clearEnv = { LATTICE_NATIVE_ROOMS_COMPARE: '' };

      // 1. Default launch leaves LATTICE_NATIVE_ROOMS_COMPARE unset and forwards neither CLI flag (switch stays OFF by default under R3).
      const base = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree], clearEnv);
      expect(base.status, base.stderr).toBe(0);
      const baseParsed = JSON.parse(base.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(baseParsed.ok).toBe(true);
      expect(baseParsed.env.LATTICE_NATIVE_ROOMS_COMPARE).toBeUndefined();
      expect(baseParsed.args).not.toContain('--rooms-compare');
      expect(baseParsed.args).not.toContain('--no-rooms-compare');
      expect(hasSwitch(['--channel', 'v2', '--rooms-compare'], '--rooms-compare')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--rooms-compare'], '--rooms-compare')).toBe(false);
      expect(hasSwitch(['--channel', 'v2', '--no-rooms-compare'], '--no-rooms-compare')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--no-rooms-compare'], '--no-rooms-compare')).toBe(false);

      // 2. Explicit -RoomsCompareOn sets env='on' and forwards --rooms-compare (direct and -Detached), overriding env='off'.
      for (const extra of [[], ['-Detached']]) {
        for (const baseEnv of [clearEnv, { LATTICE_NATIVE_ROOMS_COMPARE: 'off' }]) {
          await yieldLoop();
          const onRun = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-RoomsCompareOn', ...extra], baseEnv);
          expect(onRun.status, onRun.stderr).toBe(0);
          const onParsed = JSON.parse(onRun.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
          expect(onParsed.ok).toBe(true);
          expect(onParsed.env.LATTICE_NATIVE_ROOMS_COMPARE).toBe('on');
          expect(onParsed.args).toContain('--rooms-compare');
          expect(onParsed.args).not.toContain('--no-rooms-compare');
        }
      }

      // 3. Explicit -RoomsCompareOff sets env='off' and forwards --no-rooms-compare (direct and -Detached), overriding env='on'.
      for (const extra of [[], ['-Detached']]) {
        for (const baseEnv of [clearEnv, { LATTICE_NATIVE_ROOMS_COMPARE: 'on' }]) {
          await yieldLoop();
          const offRun = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-RoomsCompareOff', ...extra], baseEnv);
          expect(offRun.status, offRun.stderr).toBe(0);
          const offParsed = JSON.parse(offRun.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
          expect(offParsed.ok).toBe(true);
          expect(offParsed.env.LATTICE_NATIVE_ROOMS_COMPARE).toBe('off');
          expect(offParsed.args).toContain('--no-rooms-compare');
          expect(offParsed.args).not.toContain('--rooms-compare');
        }
      }

      // 4. Combining -RoomsCompareOn and -RoomsCompareOff is refused with exit code 2.
      const conflict = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-RoomsCompareOn', '-RoomsCompareOff'], clearEnv);
      expect(conflict.status).toBe(2);
      expect(conflict.stderr).toContain('Refused:');
      expect(conflict.stderr).toContain('-RoomsCompareOn');
    }, 60_000);

    it.skipIf(process.platform !== 'win32')('launch-v2.ps1 supports -AgentRegistryReadOn and -AgentRegistryReadOff (direct, -Detached, ambient env, and conflict exit 2) alongside desktop/main.ts switch parsing', async () => {
      const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
      const world = makeStandInWorld();
      const clearEnv = { LATTICE_NATIVE_AGENT_REGISTRY_READ: '' };

      // 1. Default dry run leaves LATTICE_NATIVE_AGENT_REGISTRY_READ unset (defaults ON in v2 when shadowDb is on; OFF in v1/main) and omits CLI flags.
      const base = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree], clearEnv);
      expect(base.status, base.stderr).toBe(0);
      const baseParsed = JSON.parse(base.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
      expect(baseParsed.ok).toBe(true);
      expect(baseParsed.env.LATTICE_NATIVE_AGENT_REGISTRY_READ).toBeUndefined();
      expect(baseParsed.args).not.toContain('--agent-registry-read');
      expect(baseParsed.args).not.toContain('--no-agent-registry-read');
      // Stage 3A flag resolution: v2 defaults agentRegistryRead ON (when shadowDb is on), opt-outs disable it, v1/main/DEFAULT stay false, and unapproved switches stay false.
      const v2Resolved = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' });
      expect(v2Resolved.agentRegistryRead).toBe(true);
      expect(v2Resolved.shadowDb).toBe(true);
      expect(v2Resolved.roomsSqlite).toBe(false);
      // the Swarm engine is on by default in v2 (the owner, 2026-12-10); Voice-to-Swarm, its own switch, stays off
      expect(v2Resolved.orchestrationV2).toBe(true);
      expect(v2Resolved.voiceSwarm).toBe(false);
      expect(v2Resolved.headlessHost).toBe(false);
      expect(v2Resolved.compute).toBe(false);
      expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(true);
      expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_AGENT_REGISTRY_READ: 'off' })).toBe(false);
      expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_AGENT_REGISTRY_READ: 'off' }).shadowDb).toBe(true);
      expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_SHADOW_DB: 'off' })).toBe(false);
      expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v1' })).toBe(false);
      expect(isAgentRegistryReadEnabled({})).toBe(false);
      expect(DEFAULT_NATIVE_HOST_FLAGS.agentRegistryRead).toBe(false);
      expect(hasSwitch(['--channel', 'v2', '--agent-registry-read'], '--agent-registry-read')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--agent-registry-read'], '--agent-registry-read')).toBe(false);
      expect(hasSwitch(['--channel', 'v2', '--no-agent-registry-read'], '--no-agent-registry-read')).toBe(true);
      expect(hasSwitch(['--channel', 'v2', '--', '--no-agent-registry-read'], '--no-agent-registry-read')).toBe(false);

      // Verify desktop/main.ts maps both CLI switches cleanly.
      const desktopSrc = fs.readFileSync(path.join(REPO, 'desktop', 'main.ts'), 'utf8');
      expect(desktopSrc).toContain("['--agent-registry-read', 'LATTICE_NATIVE_AGENT_REGISTRY_READ']");
      expect(desktopSrc).toContain("['--no-agent-registry-read', 'LATTICE_NATIVE_AGENT_REGISTRY_READ']");

      // 2. Explicit -AgentRegistryReadOn sets env='on' and forwards --agent-registry-read (direct and -Detached), overriding env='off'.
      for (const extra of [[], ['-Detached']]) {
        for (const baseEnv of [clearEnv, { LATTICE_NATIVE_AGENT_REGISTRY_READ: 'off' }]) {
          await yieldLoop();
          const onRun = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-AgentRegistryReadOn', ...extra], baseEnv);
          expect(onRun.status, onRun.stderr).toBe(0);
          const onParsed = JSON.parse(onRun.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
          expect(onParsed.ok).toBe(true);
          expect(onParsed.env.LATTICE_NATIVE_AGENT_REGISTRY_READ).toBe('on');
          expect(onParsed.args).toContain('--agent-registry-read');
          expect(onParsed.args).not.toContain('--no-agent-registry-read');
        }
      }

      // 3. Explicit -AgentRegistryReadOff sets env='off' and forwards --no-agent-registry-read (direct and -Detached), overriding env='on'.
      for (const extra of [[], ['-Detached']]) {
        for (const baseEnv of [clearEnv, { LATTICE_NATIVE_AGENT_REGISTRY_READ: 'on' }]) {
          await yieldLoop();
          const offRun = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-AgentRegistryReadOff', ...extra], baseEnv);
          expect(offRun.status, offRun.stderr).toBe(0);
          const offParsed = JSON.parse(offRun.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
          expect(offParsed.ok).toBe(true);
          expect(offParsed.env.LATTICE_NATIVE_AGENT_REGISTRY_READ).toBe('off');
          expect(offParsed.args).toContain('--no-agent-registry-read');
          expect(offParsed.args).not.toContain('--agent-registry-read');
        }
      }

      // 4. Ambient LATTICE_NATIVE_AGENT_REGISTRY_READ=on|off forwards cleanly in both direct and -Detached modes.
      for (const extra of [[], ['-Detached']]) {
        await yieldLoop();
        const ambOn = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, ...extra], { LATTICE_NATIVE_AGENT_REGISTRY_READ: 'on' });
        expect(ambOn.status, ambOn.stderr).toBe(0);
        const ambOnParsed = JSON.parse(ambOn.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
        expect(ambOnParsed.env.LATTICE_NATIVE_AGENT_REGISTRY_READ).toBe('on');
        expect(ambOnParsed.args).toContain('--agent-registry-read');

        await yieldLoop();
        const ambOff = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, ...extra], { LATTICE_NATIVE_AGENT_REGISTRY_READ: 'off' });
        expect(ambOff.status, ambOff.stderr).toBe(0);
        const ambOffParsed = JSON.parse(ambOff.stdout.trim()) as { ok: boolean; args: string[]; env: Record<string, string | undefined> };
        expect(ambOffParsed.env.LATTICE_NATIVE_AGENT_REGISTRY_READ).toBe('off');
        expect(ambOffParsed.args).toContain('--no-agent-registry-read');
      }

      // 5. Combining -AgentRegistryReadOn and -AgentRegistryReadOff is refused with exit code 2.
      const conflict = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, '-AgentRegistryReadOn', '-AgentRegistryReadOff'], clearEnv);
      expect(conflict.status).toBe(2);
      expect(conflict.stderr).toContain('Refused:');
      expect(conflict.stderr).toContain('-AgentRegistryReadOn');
    }, 60_000);

    it.skipIf(process.platform !== 'win32')('launch-v2.ps1 preserves independent LATTICE_NATIVE_WORKTREE_POOL, LATTICE_NATIVE_WORKTREE_POOL_USE, and LATTICE_NATIVE_ROOMS_COMPARE ambient env settings in both normal and -Detached modes', async () => {
      const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
      const world = makeStandInWorld();
      const allStage2Flags = [
        '--worktree-pool',
        '--no-worktree-pool',
        '--worktree-pool-only',
        '--no-worktree-pool-only',
        '--worktree-pool-use',
        '--no-worktree-pool-use',
        '--rooms-compare',
        '--no-rooms-compare',
      ] as const;

      const independentMatrix: ReadonlyArray<{
        readonly label: string;
        readonly envIn: {
          readonly LATTICE_NATIVE_WORKTREE_POOL: string;
          readonly LATTICE_NATIVE_WORKTREE_POOL_USE: string;
          readonly LATTICE_NATIVE_ROOMS_COMPARE: string;
        };
        readonly expectedPool: string | undefined;
        readonly expectedPoolUse: string | undefined;
        readonly expectedRoomsCompare: string | undefined;
        readonly expectedArgs: readonly string[];
      }> = [
        {
          label: 'pool=on, use=unset, rooms=unset',
          envIn: { LATTICE_NATIVE_WORKTREE_POOL: 'on', LATTICE_NATIVE_WORKTREE_POOL_USE: '', LATTICE_NATIVE_ROOMS_COMPARE: '' },
          expectedPool: 'on',
          expectedPoolUse: undefined,
          expectedRoomsCompare: undefined,
          expectedArgs: ['--worktree-pool-only'],
        },
        {
          label: 'pool=unset, use=on, rooms=unset',
          envIn: { LATTICE_NATIVE_WORKTREE_POOL: '', LATTICE_NATIVE_WORKTREE_POOL_USE: 'on', LATTICE_NATIVE_ROOMS_COMPARE: '' },
          expectedPool: undefined,
          expectedPoolUse: 'on',
          expectedRoomsCompare: undefined,
          expectedArgs: ['--worktree-pool-use'],
        },
        {
          label: 'pool=on, use=off, rooms=unset',
          envIn: { LATTICE_NATIVE_WORKTREE_POOL: 'on', LATTICE_NATIVE_WORKTREE_POOL_USE: 'off', LATTICE_NATIVE_ROOMS_COMPARE: '' },
          expectedPool: 'on',
          expectedPoolUse: 'off',
          expectedRoomsCompare: undefined,
          expectedArgs: ['--worktree-pool-only', '--no-worktree-pool-use'],
        },
        {
          label: 'pool=off, use=on, rooms=unset',
          envIn: { LATTICE_NATIVE_WORKTREE_POOL: 'off', LATTICE_NATIVE_WORKTREE_POOL_USE: 'on', LATTICE_NATIVE_ROOMS_COMPARE: '' },
          expectedPool: 'off',
          expectedPoolUse: 'on',
          expectedRoomsCompare: undefined,
          expectedArgs: ['--no-worktree-pool-only', '--worktree-pool-use'],
        },
        {
          label: 'pool=on, use=on, rooms=on',
          envIn: { LATTICE_NATIVE_WORKTREE_POOL: 'on', LATTICE_NATIVE_WORKTREE_POOL_USE: 'on', LATTICE_NATIVE_ROOMS_COMPARE: 'on' },
          expectedPool: 'on',
          expectedPoolUse: 'on',
          expectedRoomsCompare: 'on',
          expectedArgs: ['--worktree-pool-only', '--worktree-pool-use', '--rooms-compare'],
        },
        {
          label: 'pool=off, use=off, rooms=off',
          envIn: { LATTICE_NATIVE_WORKTREE_POOL: 'off', LATTICE_NATIVE_WORKTREE_POOL_USE: 'off', LATTICE_NATIVE_ROOMS_COMPARE: 'off' },
          expectedPool: 'off',
          expectedPoolUse: 'off',
          expectedRoomsCompare: 'off',
          expectedArgs: ['--no-worktree-pool-only', '--no-worktree-pool-use', '--no-rooms-compare'],
        },
        {
          label: 'pool=unset, use=unset, rooms=on',
          envIn: { LATTICE_NATIVE_WORKTREE_POOL: '', LATTICE_NATIVE_WORKTREE_POOL_USE: '', LATTICE_NATIVE_ROOMS_COMPARE: 'on' },
          expectedPool: undefined,
          expectedPoolUse: undefined,
          expectedRoomsCompare: 'on',
          expectedArgs: ['--rooms-compare'],
        },
        {
          label: 'pool=unset, use=unset, rooms=off',
          envIn: { LATTICE_NATIVE_WORKTREE_POOL: '', LATTICE_NATIVE_WORKTREE_POOL_USE: '', LATTICE_NATIVE_ROOMS_COMPARE: 'off' },
          expectedPool: undefined,
          expectedPoolUse: undefined,
          expectedRoomsCompare: 'off',
          expectedArgs: ['--no-rooms-compare'],
        },
        {
          label: 'all unset',
          envIn: { LATTICE_NATIVE_WORKTREE_POOL: '', LATTICE_NATIVE_WORKTREE_POOL_USE: '', LATTICE_NATIVE_ROOMS_COMPARE: '' },
          expectedPool: undefined,
          expectedPoolUse: undefined,
          expectedRoomsCompare: undefined,
          expectedArgs: [],
        },
      ];

      for (const extra of [[], ['-Detached']]) {
        const mode = extra.length ? 'detached' : 'normal';
        for (const row of independentMatrix) {
          await yieldLoop();
          const run = runPs1Isolated(world, 'scripts/launch-v2.ps1', ['-DryRun', '-Repo', world.fakeWorktree, ...extra], row.envIn);
          expect(run.status, `${row.label} (${mode}): ${run.stderr}`).toBe(0);
          const parsed = JSON.parse(run.stdout.trim()) as { ok: boolean; detached: boolean; args: string[]; env: Record<string, string | undefined> };
          expect(parsed.ok, `${row.label} (${mode})`).toBe(true);
          expect(parsed.env.LATTICE_NATIVE_WORKTREE_POOL, `${row.label} (${mode}) pool`).toBe(row.expectedPool);
          expect(parsed.env.LATTICE_NATIVE_WORKTREE_POOL_USE, `${row.label} (${mode}) poolUse`).toBe(row.expectedPoolUse);
          expect(parsed.env.LATTICE_NATIVE_ROOMS_COMPARE, `${row.label} (${mode}) roomsCompare`).toBe(row.expectedRoomsCompare);
          for (const flag of allStage2Flags) {
            if (row.expectedArgs.includes(flag)) {
              expect(parsed.args, `${row.label} (${mode}) expects ${flag}`).toContain(flag);
            } else {
              expect(parsed.args, `${row.label} (${mode}) forbids ${flag}`).not.toContain(flag);
            }
          }
        }
      }
    }, 60_000);

    it.skipIf(process.platform !== 'win32')('desktop/main.ts --worktree-pool / --rooms-compare and independent switches opt in on v2 only, enforce opt-out dominance, and stop at -- and join links', () => {
      const world = makeStandInWorld();
      const mainSrc = fs.readFileSync(path.join(REPO, 'desktop', 'main.ts'), 'utf8');
      expect(mainSrc).toContain("['--worktree-pool', 'LATTICE_NATIVE_WORKTREE_POOL']");
      expect(mainSrc).toContain("['--worktree-pool', 'LATTICE_NATIVE_WORKTREE_POOL_USE']");
      expect(mainSrc).toContain("['--worktree-pool-only', 'LATTICE_NATIVE_WORKTREE_POOL']");
      expect(mainSrc).toContain("['--worktree-pool-use', 'LATTICE_NATIVE_WORKTREE_POOL_USE']");
      expect(mainSrc).toContain("['--rooms-compare', 'LATTICE_NATIVE_ROOMS_COMPARE']");
      expect(mainSrc).toContain("['--no-worktree-pool', 'LATTICE_NATIVE_WORKTREE_POOL']");
      expect(mainSrc).toContain("['--no-worktree-pool', 'LATTICE_NATIVE_WORKTREE_POOL_USE']");
      expect(mainSrc).toContain("['--no-worktree-pool-only', 'LATTICE_NATIVE_WORKTREE_POOL']");
      expect(mainSrc).toContain("['--no-worktree-pool-use', 'LATTICE_NATIVE_WORKTREE_POOL_USE']");
      expect(mainSrc).toContain("['--no-rooms-compare', 'LATTICE_NATIVE_ROOMS_COMPARE']");

      const harnessDir = makeTempRoot('lattice-s2-main-');
      const probeOut = path.join(harnessDir, 'env-probe.json');
      const stubLoader = path.join(harnessDir, 'register-electron-stub.mjs');
      fs.mkdirSync(path.join(world.fakeWorktree, 'dist', 'server', 'server'), { recursive: true });
      fs.mkdirSync(path.join(world.fakeWorktree, 'dist', 'client'), { recursive: true });
      fs.writeFileSync(path.join(world.fakeWorktree, 'dist', 'server', 'server', 'start.js'), 'export async function startServer() { throw new Error("not reached"); }\n');
      fs.writeFileSync(path.join(world.fakeWorktree, 'dist', 'client', 'index.html'), '<!doctype html>\n');
      fs.writeFileSync(
        path.join(world.fakeWorktree, 'dist', 'server', 'server', 'config.js'),
        `import fs from 'node:fs';
fs.writeFileSync(process.env.S2_PROBE_OUT, JSON.stringify({
  pool: process.env.LATTICE_NATIVE_WORKTREE_POOL ?? null,
  poolUse: process.env.LATTICE_NATIVE_WORKTREE_POOL_USE ?? null,
  roomsCompare: process.env.LATTICE_NATIVE_ROOMS_COMPARE ?? null,
}));
process.exit(0);
`,
      );
      const stubSource = `
        let userData = ${JSON.stringify(world.v2ProfileDir)};
        export const app = {
          getPath: (k) => k === 'appData' ? ${JSON.stringify(world.appData)} : k === 'userData' ? userData : ${JSON.stringify(world.root)},
          exit: (code) => process.exit(code ?? 0),
          setName: () => {},
          setPath: (k, v) => { if (k === 'userData') userData = v; },
          setAppUserModelId: () => {},
          setToastActivatorCLSID: () => {},
          enableSandbox: () => {},
          requestSingleInstanceLock: () => true,
          setAsDefaultProtocolClient: () => true,
          on: () => {},
          whenReady: () => Promise.resolve(),
          isPackaged: false,
        };
        export const BrowserWindow = class {};
        export const WebContentsView = class {};
        export const Menu = {};
        export const Notification = class {};
        export const Tray = class {};
        export const desktopCapturer = {};
        export const dialog = {};
        export const ipcMain = { handle: () => {}, on: () => {} };
        export const nativeTheme = { shouldUseDarkColorsForSystemIntegratedUI: true, on: () => {} };
        export const screen = { getAllDisplays: () => [] };
        export const shell = {};
        export const session = {};
      `;
      const hookUrl = `data:text/javascript;base64,${Buffer.from(`
        export async function resolve(specifier, context, nextResolve) {
          if (specifier === 'electron') return { url: 'stub:electron', shortCircuit: true };
          return nextResolve(specifier, context);
        }
        export async function load(url, context, nextLoad) {
          if (url === 'stub:electron') return { format: 'module', source: ${JSON.stringify(stubSource)}, shortCircuit: true };
          return nextLoad(url, context);
        }
      `).toString('base64')}`;
      fs.writeFileSync(stubLoader, `import { register } from 'node:module'; register(${JSON.stringify(hookUrl)});\n`);

      const tsxBin = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const probeMain = (channel: 'v1' | 'v2', extraArgs: string[], envOverrides: Record<string, string | undefined> = {}) => {
        try { fs.rmSync(probeOut, { force: true }); } catch { /* absent */ }
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          ...world.env,
          LATTICE_INSTALL_CHANNEL: channel,
          S2_PROBE_OUT: probeOut,
          ...envOverrides,
        };
        if (envOverrides.LATTICE_NATIVE_WORKTREE_POOL === undefined) delete env.LATTICE_NATIVE_WORKTREE_POOL;
        if (envOverrides.LATTICE_NATIVE_WORKTREE_POOL_USE === undefined) delete env.LATTICE_NATIVE_WORKTREE_POOL_USE;
        if (envOverrides.LATTICE_NATIVE_ROOMS_COMPARE === undefined) delete env.LATTICE_NATIVE_ROOMS_COMPARE;
        const prof = channel === 'v2' ? world.v2ProfileDir : path.join(world.root, 'v1-probe-profile');
        const res = spawnSync(
          process.execPath,
          [
            tsxBin, '--import', pathToFileURL(stubLoader).href, path.join(REPO, 'desktop', 'main.ts'),
            '--channel', channel, '--repo', world.fakeWorktree, '--data', world.v2DataDir, '--port', '54892', '--profile', prof,
            ...extraArgs,
          ],
          { cwd: REPO, encoding: 'utf8', timeout: 20_000, windowsHide: true, env },
        );
        expect(res.status, res.stderr || res.stdout).toBe(0);
        return JSON.parse(fs.readFileSync(probeOut, 'utf8')) as { pool: string | null; poolUse: string | null; roomsCompare: string | null };
      };

      // Coupled explicit switches & independent switches on v2
      expect(probeMain('v2', ['--worktree-pool'])).toEqual({ pool: 'on', poolUse: 'on', roomsCompare: null });
      expect(probeMain('v2', ['--worktree-pool-only'])).toEqual({ pool: 'on', poolUse: null, roomsCompare: null });
      expect(probeMain('v2', ['--worktree-pool-use'])).toEqual({ pool: null, poolUse: 'on', roomsCompare: null });
      expect(probeMain('v2', ['--worktree-pool-only', '--no-worktree-pool-use'])).toEqual({ pool: 'on', poolUse: 'off', roomsCompare: null });
      expect(probeMain('v2', ['--no-worktree-pool-only', '--worktree-pool-use'])).toEqual({ pool: 'off', poolUse: 'on', roomsCompare: null });
      expect(probeMain('v2', ['--rooms-compare'])).toEqual({ pool: null, poolUse: null, roomsCompare: 'on' });
      expect(probeMain('v2', ['--worktree-pool-only', '--worktree-pool-use', '--rooms-compare'])).toEqual({ pool: 'on', poolUse: 'on', roomsCompare: 'on' });

      // --no-worktree-pool & --no-rooms-compare dominate all opt-ins and env
      expect(probeMain('v2', ['--worktree-pool', '--no-worktree-pool'])).toEqual({ pool: 'off', poolUse: 'off', roomsCompare: null });
      expect(probeMain('v2', ['--worktree-pool-only', '--worktree-pool-use', '--no-worktree-pool'])).toEqual({ pool: 'off', poolUse: 'off', roomsCompare: null });
      expect(probeMain('v2', ['--no-worktree-pool'], { LATTICE_NATIVE_WORKTREE_POOL: 'on', LATTICE_NATIVE_WORKTREE_POOL_USE: 'on' })).toEqual({ pool: 'off', poolUse: 'off', roomsCompare: null });
      expect(probeMain('v2', ['--rooms-compare', '--no-rooms-compare'])).toEqual({ pool: null, poolUse: null, roomsCompare: 'off' });
      expect(probeMain('v2', ['--no-rooms-compare'], { LATTICE_NATIVE_ROOMS_COMPARE: 'on' })).toEqual({ pool: null, poolUse: null, roomsCompare: 'off' });

      // Switch parsing stops at -- and join links
      expect(probeMain('v2', ['--', '--worktree-pool', '--rooms-compare'])).toEqual({ pool: null, poolUse: null, roomsCompare: null });
      expect(probeMain('v2', ['lattice-aspect://join/lsi2.test', '--worktree-pool-only', '--rooms-compare'])).toEqual({ pool: null, poolUse: null, roomsCompare: null });

      // v1 ignores all Stage 2 opt-ins (installChannel === 'v2' gate)
      expect(probeMain('v1', ['--worktree-pool', '--worktree-pool-only', '--worktree-pool-use', '--rooms-compare'])).toEqual({ pool: null, poolUse: null, roomsCompare: null });
    }, 60_000);

    it('bestEffortStop bounds a stalled non-custody shutdown hook and continues teardown', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await bestEffortStop('fast-hook', Promise.resolve(), 50);
        expect(warn).not.toHaveBeenCalled();

        const startedAt = Date.now();
        await bestEffortStop('stalled-hook', new Promise(() => undefined), 40);
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[shutdown] stalled-hook timed out after 40ms'));
      } finally {
        warn.mockRestore();
      }
    });

    it('service.stop() closes an open local /api/live SSE stream and exits promptly', async () => {
      const world = makeStandInWorld();
      const keys = [
        'LATTICE_INSTALL_CHANNEL', 'AGENTIC_OS_MODULES_OFF', 'AGENTIC_OS_MODULE_DEFAULTS',
        'AGENTIC_OS_DATA', 'AGENTIC_OS_DATA_DIR', 'AGENTIC_OS_PORT', 'AGENTIC_OS_VAULT',
        'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA',
        'AGENTIC_OS_LOCAL_DIR', 'AGENTIC_OS_BACKUPS', 'AOS_UPDATE_MARKER',
        'AOS_ISSUES_INBOX', 'AOS_GATEWAY_DIR', 'AOS_GATEWAY_STATUS', 'AOS_GATEWAY_BACKEND',
      ] as const;
      const prevEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

      let service: Awaited<ReturnType<typeof startServer>> | undefined;
      let sseReq: http.ClientRequest | undefined;
      try {
        Object.assign(process.env, world.env, { LATTICE_INSTALL_CHANNEL: 'v2' });
        delete process.env.AGENTIC_OS_MODULES_OFF;
        delete process.env.AGENTIC_OS_MODULE_DEFAULTS;
        delete process.env.AGENTIC_OS_DATA;
        delete process.env.AGENTIC_OS_DATA_DIR;
        delete process.env.AGENTIC_OS_PORT;
        delete process.env.AGENTIC_OS_VAULT;

        const port = await freeLoopbackPort();
        const cfg = loadConfig({ repoRoot: world.fakeWorktree, dataDir: world.v2DataDir, port }, { ownerOnlyData: false });
        service = await startServer({ config: cfg, seedReal: false, discoverVault: false });

        const enter = await fetch(`http://127.0.0.1:${port}${service.entryPath}`, { redirect: 'manual' });
        const cookie = enter.headers.get('set-cookie')?.split(';')[0] ?? '';

        let streamClosed = false;
        const streamEnded = new Promise<void>((resolve) => {
          sseReq = http.request({
            host: '127.0.0.1',
            port,
            path: '/api/live?th=1',
            method: 'GET',
            headers: { Cookie: cookie, Accept: 'text/event-stream' },
          }, (res) => {
            res.setEncoding('utf8');
            res.on('end', () => { streamClosed = true; resolve(); });
            res.on('close', () => { streamClosed = true; resolve(); });
            res.resume();
          });
          sseReq.on('error', () => { streamClosed = true; resolve(); });
          sseReq.end();
        });

        await new Promise<void>((resolve) => setTimeout(resolve, 150));

        const startedStopAt = Date.now();
        await service.stop();
        const elapsedMs = Date.now() - startedStopAt;
        service = undefined;
        await streamEnded;
        expect(streamClosed).toBe(true);
        expect(elapsedMs).toBeLessThan(3_000);
      } finally {
        try { sseReq?.destroy(); } catch { /* ignore */ }
        if (service) await service.stop().catch(() => undefined);
        for (const k of keys) {
          if (prevEnv[k] === undefined) delete process.env[k];
          else process.env[k] = prevEnv[k];
        }
      }
    });
  });
});
