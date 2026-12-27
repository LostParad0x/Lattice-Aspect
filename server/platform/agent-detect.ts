import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AgentScan, AgentTier, DetectedAgent, GatewayState, McpConfigFormat, McpSetupRequest, McpSetupResult } from '../../shared/agent-detect.js';
import { TOOL_NAMES, type ToolName } from '../mcp-gateway/contracts.js';
import { updateClient } from '../mcp-gateway/clients.js';
import { coded } from '../lib/http.js';
import { CLAUDE_APP_PACKAGE, claudeDataRoots } from '../agents/transcripts.js';
import { V1_MCP_SERVER_NAME, V1_RESERVED_PORTS, V2_GATEWAY_PORT, V2_MCP_SERVER_NAME, assertV2RuntimeIsolation, resolveInstallChannel, v2ChannelPaths, type InstallChannel } from '../../shared/install-channel.js';

/**
 * Agents on this computer (2026-10-27, the owner: detect the user's AI agents, add the ones the OS supports natively and
 * offer a guided MCP setup for the rest). Written for any user's machine, not one PC: every place is derived from the
 * home folder, LocalAppData, AppData, PATH and the platform, which a test replaces.
 *
 * - Detection reads folder and file existence only. It starts no process and opens no sign-in file.
 * - Setup issues a read-only gateway credential with the gateway's own owner code (mcp-gateway/clients.ts), in the
 *   private folder the owner prepared. It never creates that folder (its permissions are the owner's step).
 * - "Write it for me" merges one `agentic-os` entry into the agent's own user-level MCP config, after saving a dated
 *   backup next to it. A file that is not plain JSON (comments, trailing commas) is refused, never rewritten.
 */

export interface Places {
  home: string;
  localAppData: string;
  appData: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** The gateway's client registry (clients.json); its folder holds the credentials. */
  registryFile: string;
  gatewayPort: number;
  /** MCP server entry key written into external tool configs ('agentic-os' for v1, 'lattice-aspect' for v2). */
  serverName?: string;
}

export const SERVER_NAME = V1_MCP_SERVER_NAME;
export const V2_SERVER_NAME = V2_MCP_SERVER_NAME;
const TOKEN_PLACEHOLDER = '<token saved in the credentials folder>';

export function serverNameForChannel(channel: InstallChannel): string {
  return channel === 'v2' ? V2_SERVER_NAME : SERVER_NAME;
}

export function serverNameOf(pl?: Pick<Places, 'serverName' | 'env'>): string {
  if (pl?.serverName) return pl.serverName;
  return serverNameForChannel(resolveInstallChannel({ env: pl?.env ?? {} }));
}

export function defaultPlaces(env: NodeJS.ProcessEnv = process.env): Places {
  const home = os.homedir();
  const channel = resolveInstallChannel({ env });
  const isV2 = channel === 'v2';
  const v2 = isV2 ? v2ChannelPaths(env, home) : undefined;
  const registry = envValue(env, 'AOS_MCP_CLIENTS_FILE');
  const gatewayDir = envValue(env, 'AOS_GATEWAY_DIR');
  const defaultPort = isV2 ? V2_GATEWAY_PORT : 4875;
  const port = Number(envValue(env, 'AOS_MCP_PORT') ?? defaultPort);
  const fallbackRegistry = gatewayDir && path.isAbsolute(gatewayDir)
    ? path.join(gatewayDir, 'clients.json')
    : v2
      ? path.join(v2.gateway, 'clients.json')
      : path.join(home, '.agentic-os', 'mcp', 'clients.json');
  return {
    home,
    localAppData: envValue(env, 'LOCALAPPDATA') ?? path.join(home, 'AppData', 'Local'),
    appData: envValue(env, 'APPDATA') ?? path.join(home, 'AppData', 'Roaming'),
    env,
    platform: process.platform,
    registryFile: registry && path.isAbsolute(registry) ? registry : fallbackRegistry,
    gatewayPort: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : defaultPort,
    serverName: serverNameForChannel(channel),
  };
}

const exists = (p: string) => { try { fs.statSync(p); return true; } catch { return false; } };

/** A command on PATH, on Windows by its PATHEXT extensions, elsewhere by its bare name. */
export function onPath(pl: Places, name: string): string | undefined {
  const dirs = (envValue(pl.env, 'PATH') ?? '').split(pl.platform === 'win32' ? ';' : ':').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const exts = pl.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com'] : [''];
  for (const dir of dirs) for (const ext of exts) {
    const file = path.join(dir, name + ext);
    try { if (fs.statSync(file).isFile()) return file; } catch { /* not here */ }
  }
  return undefined;
}

interface Marker { kind: 'path'; name: string } // a command on PATH
interface DirMarker { kind: 'dir'; at: (pl: Places) => string | undefined }

interface CatalogEntry {
  id: string;
  name: string;
  tier: AgentTier;
  runtime?: DetectedAgent['runtime'];
  markers: (Marker | DirMarker)[];
  mcp?: { format: McpConfigFormat; at?: (pl: Places) => string | undefined; note?: string };
}

const win = (pl: Places, p: string | undefined) => (pl.platform === 'win32' ? p : undefined);
const mac = (pl: Places, p: string | undefined) => (pl.platform === 'darwin' ? p : undefined);
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

const vscodeUser = (pl: Places) => pl.platform === 'win32' ? path.join(pl.appData, 'Code', 'User') : pl.platform === 'darwin' ? path.join(pl.home, 'Library', 'Application Support', 'Code', 'User') : path.join(pl.home, '.config', 'Code', 'User');

/**
 * What is looked for. Config locations and formats are the agents' documented user-level MCP files as of 2026-10;
 * an agent whose format is not known with confidence is 'manual' (the snippet is shown, nothing is written).
 */
export const CATALOG: CatalogEntry[] = [
  { id: 'claude-code', name: 'Claude Code', tier: 'native', runtime: 'claude', markers: [{ kind: 'path', name: 'claude' }, { kind: 'dir', at: (pl) => path.join(pl.home, '.claude') }] },
  { id: 'codex', name: 'Codex', tier: 'native', runtime: 'codex', markers: [{ kind: 'path', name: 'codex' }, { kind: 'dir', at: (pl) => path.join(pl.home, '.codex') }] },
  { id: 'antigravity', name: 'Antigravity CLI (Gemini)', tier: 'native', runtime: 'antigravity', markers: [{ kind: 'path', name: 'agy' }, { kind: 'dir', at: (pl) => path.join(pl.home, '.gemini', 'antigravity-cli') }] },
  {
    id: 'claude-desktop', name: 'Claude desktop app', tier: 'observed',
    // Where the conversation reader finds it (agents/transcripts.ts, 2026-11-05): the Windows app's Claude-Data folder
    // first, then the older MSIX package folder and %APPDATA%\Claude, then the macOS folder.
    markers: [
      { kind: 'dir', at: (pl) => win(pl, claudeDataRoots({ LOCALAPPDATA: pl.localAppData })[0]) },
      { kind: 'dir', at: (pl) => win(pl, path.join(pl.localAppData, 'Packages', CLAUDE_APP_PACKAGE)) },
      { kind: 'dir', at: (pl) => win(pl, path.join(pl.appData, 'Claude')) ?? mac(pl, path.join(pl.home, 'Library', 'Application Support', 'Claude')) },
    ],
    mcp: { format: 'manual', note: 'Its config file takes local command servers only; its conversations are already listed.' },
  },
  {
    id: 'gemini-cli', name: 'Gemini CLI', tier: 'mcp',
    markers: [{ kind: 'path', name: 'gemini' }],
    mcp: { format: 'mcpServers-httpUrl', at: (pl) => path.join(pl.home, '.gemini', 'settings.json') },
  },
  {
    id: 'windsurf', name: 'Windsurf', tier: 'mcp',
    markers: [{ kind: 'dir', at: (pl) => win(pl, path.join(pl.localAppData, 'Programs', 'Windsurf')) ?? mac(pl, '/Applications/Windsurf.app') }, { kind: 'dir', at: (pl) => path.join(pl.home, '.codeium', 'windsurf') }],
    mcp: { format: 'mcpServers-serverUrl', at: (pl) => path.join(pl.home, '.codeium', 'windsurf', 'mcp_config.json') },
  },
  {
    id: 'copilot-cli', name: 'GitHub Copilot CLI', tier: 'mcp',
    markers: [{ kind: 'path', name: 'copilot' }, { kind: 'dir', at: (pl) => path.join(pl.home, '.copilot') }],
    mcp: { format: 'mcpServers-http', at: (pl) => path.join(pl.home, '.copilot', 'mcp-config.json') },
  },
  {
    id: 'vscode', name: 'VS Code (Copilot agent mode)', tier: 'mcp',
    markers: [{ kind: 'dir', at: (pl) => win(pl, path.join(pl.localAppData, 'Programs', 'Microsoft VS Code')) ?? mac(pl, '/Applications/Visual Studio Code.app') }, { kind: 'path', name: 'code' }],
    mcp: { format: 'vscode-servers', at: (pl) => path.join(vscodeUser(pl), 'mcp.json') },
  },
  {
    id: 'grok-cli', name: 'Grok CLI', tier: 'native', runtime: 'grok',
    markers: [{ kind: 'path', name: 'grok' }, { kind: 'dir', at: (pl) => path.join(pl.home, '.grok') }],
    mcp: { format: 'manual', note: 'Add the server with the CLI’s own MCP command, using the address and header shown.' },
  },
];

function readJsonObject(file: string): Record<string, unknown> | undefined {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 2_000_000) return undefined;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const serversKey = (format: McpConfigFormat) => (format === 'vscode-servers' ? 'servers' : 'mcpServers');

function isConfigured(format: McpConfigFormat, file: string | undefined, serverName: string = SERVER_NAME): boolean {
  if (!file || format === 'manual') return false;
  const servers = readJsonObject(file)?.[serversKey(format)];
  return !!servers && typeof servers === 'object' && serverName in (servers as object);
}

export function detectAgents(pl: Places): DetectedAgent[] {
  const entryName = serverNameOf(pl);
  return CATALOG.map((e) => {
    let evidence = '';
    for (const m of e.markers) {
      if (m.kind === 'path') {
        const found = onPath(pl, m.name);
        if (found) { evidence = `\`${m.name}\` on PATH (${found})`; break; }
      } else {
        const dir = m.at(pl);
        if (dir && exists(dir)) { evidence = dir; break; }
      }
    }
    const configPath = e.mcp?.at?.(pl);
    return {
      id: e.id, name: e.name, tier: e.tier, installed: !!evidence, evidence: evidence || 'Not found in its usual places.',
      ...(e.runtime ? { runtime: e.runtime } : {}),
      ...(e.mcp ? { mcp: { format: e.mcp.format, ...(configPath ? { configPath } : {}), configured: isConfigured(e.mcp.format, configPath, entryName), ...(e.mcp.note ? { note: e.mcp.note } : {}) } } : {}),
    };
  });
}

/** Any HTTP reply on the gateway's loopback port means it runs: it refuses this unauthenticated call. */
export function probeGateway(port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false, timeout: timeoutMs, headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': 2 } }, (res) => { res.resume(); resolve(true); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end('{}');
  });
}

export async function gatewayState(pl: Places, probe = probeGateway): Promise<GatewayState> {
  const endpoint = `http://127.0.0.1:${pl.gatewayPort}/mcp`;
  const registryDir = path.dirname(pl.registryFile);
  const running = await probe(pl.gatewayPort);
  const registryReady = exists(registryDir);
  const detail = !running && serverNameOf(pl) === V2_SERVER_NAME
    ? 'This beta does not start the MCP gateway. The switch lets a separately running gateway connect.'
    : !registryReady ? 'The private credentials folder is not set up on this PC.'
      : running ? 'The gateway is running.' : 'The gateway is not running. Start it separately before connecting an agent.';
  return { running, endpoint, registryReady, registryDir, detail, serverName: serverNameOf(pl) };
}

export async function scanAgents(pl: Places, probe = probeGateway): Promise<AgentScan> {
  return { checkedAt: new Date().toISOString(), platform: pl.platform, agents: detectAgents(pl), gateway: await gatewayState(pl, probe), tools: TOOL_NAMES };
}

/** The entry this agent's config needs, in its own layout. */
export function serverEntry(format: McpConfigFormat, endpoint: string, token: string): Record<string, unknown> {
  const headers = { Authorization: `Bearer ${token}` };
  switch (format) {
    case 'mcpServers-serverUrl': return { serverUrl: endpoint, headers };
    case 'mcpServers-httpUrl': return { httpUrl: endpoint, headers };
    case 'mcpServers-http': return { type: 'http', url: endpoint, headers, tools: ['*'] };
    case 'vscode-servers': return { type: 'http', url: endpoint, headers };
    default: return { url: endpoint, headers };
  }
}

export function snippetFor(format: McpConfigFormat, endpoint: string, serverName: string = SERVER_NAME): string {
  if (format === 'manual') return `Address: ${endpoint}\nHeader:  Authorization: Bearer ${TOKEN_PLACEHOLDER}`;
  return JSON.stringify({ [serversKey(format)]: { [serverName]: serverEntry(format, endpoint, TOKEN_PLACEHOLDER) } }, null, 2);
}

/** Merges the channel's MCP server entry into the config, keeping every other entry (including v1's agentic-os) intact. Backs the old file up first. */
export function writeAgentConfig(file: string, format: McpConfigFormat, entry: Record<string, unknown>, now = new Date(), serverName: string = SERVER_NAME): { backupPath?: string } {
  if (format === 'manual') throw coded('This agent’s config is added by hand.', 'UNSUPPORTED');
  let config: Record<string, unknown> = {};
  let backupPath: string | undefined;
  if (exists(file)) {
    const parsed = readJsonObject(file);
    if (!parsed) throw coded(`${file} is not plain JSON (it may have comments). Nothing was changed; add the snippet by hand.`, 'CONFLICT');
    config = parsed;
    backupPath = `${file}.before-${serverName}-${now.toISOString().replace(/[:.]/g, '-')}.bak`;
    fs.copyFileSync(file, backupPath, fs.constants.COPYFILE_EXCL);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  const key = serversKey(format);
  const current = config[key];
  if (current !== undefined && (typeof current !== 'object' || current === null || Array.isArray(current))) throw coded(`${file} has a "${key}" that is not an object. Nothing was changed.`, 'CONFLICT');
  config[key] = { ...(current as Record<string, unknown> | undefined), [serverName]: entry };
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try { fs.renameSync(temp, file); } catch (error) { fs.rmSync(temp, { force: true }); throw error; }
  return { backupPath };
}

/** A new client id per setup: the gateway refuses reusing one, which is how rotation works. */
export function newClientId(agentId: string, now = Date.now()): string {
  return `${agentId.replace(/[^a-z0-9-]/g, '').slice(0, 20)}-${now.toString(36)}`.slice(0, 40);
}

export function setupMcp(pl: Places, agentId: string, req: McpSetupRequest, now = new Date()): McpSetupResult {
  const entry = CATALOG.find((e) => e.id === agentId);
  if (!entry?.mcp) throw coded('Unknown agent.', 'NOT_FOUND');
  const tools = [...new Set(req.tools)];
  if (!tools.length || tools.some((t) => !(TOOL_NAMES as readonly string[]).includes(t))) throw coded('Choose one or more of the read-only gateway tools.', 'BAD_REQUEST');
  if (!Number.isInteger(req.hours) || req.hours < 1 || req.hours > 720) throw coded('Expiry must be 1 to 720 hours.', 'BAD_REQUEST');
  const channel = resolveInstallChannel({ env: pl.env });
  const entryName = serverNameOf(pl);
  if (channel === 'v2') {
    if (entryName === SERVER_NAME) throw coded('Side-by-side v2 refuses to write v1\'s MCP config entry name.', 'CONFLICT');
    if (V1_RESERVED_PORTS.includes(pl.gatewayPort)) throw coded(`Side-by-side v2 refuses to write an MCP config targeting v1 port ${pl.gatewayPort}.`, 'CONFLICT');
    try {
      assertV2RuntimeIsolation({
        channel: 'v2',
        env: pl.env,
        home: pl.home,
        gatewayPort: pl.gatewayPort,
        gatewayDir: path.dirname(path.resolve(pl.registryFile)),
        clientsFile: path.resolve(pl.registryFile),
      });
    } catch (error) {
      throw coded((error as Error).message, 'CONFLICT');
    }
  }
  const dir = path.dirname(pl.registryFile);
  if (!exists(dir)) throw coded('The private credentials folder is not set up yet (docs/MCP-GATEWAY.md, "Local setup").', 'CONFLICT');
  const format = entry.mcp.format;
  const configPath = entry.mcp.at?.(pl);
  if (req.write && (format === 'manual' || !configPath)) throw coded('This agent’s config is added by hand.', 'UNSUPPORTED');
  // a file that would be refused is refused before a credential is issued for it
  if (req.write && configPath && exists(configPath) && !readJsonObject(configPath)) throw coded(`${configPath} is not plain JSON (it may have comments). Nothing was changed; add the snippet by hand.`, 'CONFLICT');

  const clientId = newClientId(agentId, now.getTime());
  const tokenFile = path.join(dir, `${clientId}.token`);
  updateClient(pl.registryFile, { action: 'issue', id: clientId, scopes: tools as ToolName[], hours: req.hours, tokenFile });
  const expiresAt = new Date(now.getTime() + req.hours * 3_600_000).toISOString();
  const endpoint = `http://127.0.0.1:${pl.gatewayPort}/mcp`;
  let written = false;
  let backupPath: string | undefined;
  if (req.write && configPath) {
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    ({ backupPath } = writeAgentConfig(configPath, format, serverEntry(format, endpoint, token), now, entryName));
    written = true;
    // the key now lives in the agent's own config; the copy the gateway wrote beside its registry goes, as Connections'
    // keys do (connections/assistants.ts; security review 6.3, L4). Added by hand, the file is how the owner gets the key.
    try { fs.rmSync(tokenFile, { force: true }); } catch { /* the gateway's own note covers an orphan */ }
  }
  return { clientId, expiresAt, snippet: snippetFor(format, endpoint, entryName), ...(configPath ? { configPath } : {}), written, ...(backupPath ? { backupPath } : {}), tokenFile };
}
