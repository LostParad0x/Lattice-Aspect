import fs from 'node:fs';
import path from 'node:path';
import * as childProcess from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tmpDir, testApp, call } from './helpers.js';
import { detectAgents, scanAgents, setupMcp, snippetFor, writeAgentConfig, type Places } from '../platform/agent-detect.js';
import { agentPlaces } from '../platform/routes.js';

// detection must never start anything
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, spawn: vi.fn(actual.spawn), spawnSync: vi.fn(actual.spawnSync), exec: vi.fn(actual.exec), execSync: vi.fn(actual.execSync), execFile: vi.fn(actual.execFile), execFileSync: vi.fn(actual.execFileSync) };
});
beforeEach(() => vi.clearAllMocks());

/** A stand-in machine: its own home, LocalAppData, AppData, PATH and credentials folder. */
function machine(o: { platform?: NodeJS.Platform; bins?: string[]; dirs?: string[]; registry?: boolean } = {}): Places {
  const root = tmpDir('aos-agents-');
  const home = path.join(root, 'home'), localAppData = path.join(root, 'local'), appData = path.join(root, 'roaming'), bin = path.join(root, 'bin');
  for (const d of [home, localAppData, appData, bin]) fs.mkdirSync(d, { recursive: true });
  const platform = o.platform ?? 'win32';
  for (const b of o.bins ?? []) fs.writeFileSync(path.join(bin, platform === 'win32' ? `${b}.cmd` : b), '');
  for (const d of o.dirs ?? []) fs.mkdirSync(path.join(root, d), { recursive: true });
  const registryDir = path.join(home, '.agentic-os', 'mcp');
  if (o.registry !== false) fs.mkdirSync(registryDir, { recursive: true });
  return { home, localAppData, appData, env: { PATH: bin }, platform, registryFile: path.join(registryDir, 'clients.json'), gatewayPort: 4875 };
}

const byId = (pl: Places) => Object.fromEntries(detectAgents(pl).map((a) => [a.id, a]));

describe('agent detection', () => {
  it('finds agents from PATH and install folders, with their tiers', () => {
    const pl = machine({ bins: ['claude', 'gemini'], dirs: ['home/.codex', 'local/Programs/cursor', 'home/.codeium/windsurf'] });
    const a = byId(pl);
    expect(a['claude-code']).toMatchObject({ installed: true, tier: 'native', runtime: 'claude' });
    expect(a['claude-code'].evidence).toContain('claude');
    expect(a.codex).toMatchObject({ installed: true, tier: 'native', runtime: 'codex' });
    expect(a.cursor).toBeUndefined();
    expect(a['gemini-cli']).toMatchObject({ installed: true, tier: 'mcp' });
    expect(a.windsurf.installed).toBe(true);
    expect(a.antigravity.installed).toBe(false);
    expect(a['copilot-cli'].installed).toBe(false);
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync'] as const) expect(vi.mocked(childProcess[name])).not.toHaveBeenCalled();
  });

  it('finds the Claude desktop app where its conversations are read from (Claude-Data), not only its older AppData folder', () => {
    const none = byId(machine())['claude-desktop'];
    expect(none.installed).toBe(false);
    const pl = machine({ dirs: ['local/Claude-Data/claude_pzs8sxrjxfjjc/claude-code-sessions', 'local/Claude-Data/not-a-claude-folder'] });
    const a = byId(pl)['claude-desktop'];
    expect(a.installed).toBe(true);
    expect(a.evidence).toBe(path.join(pl.localAppData, 'Claude-Data', 'claude_pzs8sxrjxfjjc'));
    // a Claude-Data folder with no claude_<id> child is not the app
    expect(byId(machine({ dirs: ['local/Claude-Data/other'] }))['claude-desktop'].installed).toBe(false);
    // the older layouts still count
    expect(byId(machine({ dirs: ['roaming/Claude'] }))['claude-desktop'].installed).toBe(true);
    expect(byId(machine({ dirs: ['local/Packages/Claude_pzs8sxrjxfjjc'] }))['claude-desktop'].installed).toBe(true);
  });

  it('works on macOS and Linux paths too', () => {
    const pl = machine({ platform: 'linux', bins: ['codex', 'copilot'] });
    const a = byId(pl);
    expect(a.codex.installed).toBe(true);
    expect(a['copilot-cli'].installed).toBe(true);
    expect(a.vscode.mcp?.configPath).toBe(path.join(pl.home, '.config', 'Code', 'User', 'mcp.json'));
  });

  it('OR-26 lists Grok as a managed runtime and explains a beta gateway that has not started', async () => {
    const pl = machine({ bins: ['grok'] });
    pl.env.LATTICE_INSTALL_CHANNEL = 'v2';
    expect(byId(pl)['grok-cli']).toMatchObject({ tier: 'native', installed: true, runtime: 'grok' });
    const scan = await scanAgents(pl, async () => false);
    expect(scan.gateway.detail).toContain('beta does not start');
    expect(scan.gateway.detail).not.toContain('docs/');
  });

  it('reports the gateway and the credentials folder', async () => {
    const scan = await scanAgents(machine({ registry: false }), async () => false);
    expect(scan.gateway).toMatchObject({ running: false, registryReady: false, endpoint: 'http://127.0.0.1:4875/mcp' });
    expect(scan.tools).not.toContain('send_message');
  });
});

describe('guided MCP setup', () => {
  it('writes the agent config, keeping other settings, with a backup', () => {
    const pl = machine({ dirs: ['home/.gemini'] });
    const file = path.join(pl.home, '.gemini', 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { other: { url: 'http://x' } }, extra: 1 }));
    const r = setupMcp(pl, 'gemini-cli', { tools: ['get_system_status', 'list_agents'], hours: 24, write: true });
    expect(r.written).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(cfg.extra).toBe(1);
    expect(cfg.mcpServers.other).toEqual({ url: 'http://x' });
    const auth = String(cfg.mcpServers['agentic-os']?.headers?.Authorization ?? '');
    expect(auth).toMatch(/^Bearer \S{20,}$/);
    const token = auth.slice('Bearer '.length);
    expect(cfg.mcpServers['agentic-os']).toEqual({ httpUrl: 'http://127.0.0.1:4875/mcp', headers: { Authorization: `Bearer ${token}` } });
    // the key is in the agent's own config now: the copy the gateway wrote beside its registry is gone (security review 6.3, L4)
    expect(fs.existsSync(r.tokenFile)).toBe(false);
    // added by hand, the file is how the owner gets the key: it stays (a machine of its own, so the registry checked below
    // still holds the one client this setup issued)
    const manual = setupMcp(machine({ dirs: ['home/.gemini'] }), 'gemini-cli', { tools: ['list_agents'], hours: 1, write: false });
    expect(manual.written).toBe(false);
    expect(fs.readFileSync(manual.tokenFile, 'utf8').trim().length).toBeGreaterThan(20);
    expect(JSON.parse(fs.readFileSync(r.backupPath!, 'utf8')).extra).toBe(1);
    // the result shown on the page never carries the token
    expect(JSON.stringify(r)).not.toContain(token);
    const registry = JSON.parse(fs.readFileSync(pl.registryFile, 'utf8'));
    expect(registry.clients).toHaveLength(1);
    expect(registry.clients[0]).toMatchObject({ id: r.clientId, scopes: ['get_system_status', 'list_agents'] });
    expect(JSON.stringify(registry)).not.toContain(token);
  });

  it('creates a missing config in each layout', () => {
    const pl = machine();
    setupMcp(pl, 'gemini-cli', { tools: ['list_teams'], hours: 1, write: true });
    expect(JSON.parse(fs.readFileSync(path.join(pl.home, '.gemini', 'settings.json'), 'utf8')).mcpServers['agentic-os'].httpUrl).toBe('http://127.0.0.1:4875/mcp');
    setupMcp(pl, 'vscode', { tools: ['list_teams'], hours: 1, write: true });
    expect(JSON.parse(fs.readFileSync(path.join(pl.appData, 'Code', 'User', 'mcp.json'), 'utf8')).servers['agentic-os'].type).toBe('http');
  });

  it('refuses a config that is not plain JSON before issuing anything', () => {
    const pl = machine({ dirs: ['home/.codeium/windsurf'] });
    const file = path.join(pl.home, '.codeium', 'windsurf', 'mcp_config.json');
    const before = '{ // mine\n "mcpServers": {} }';
    fs.writeFileSync(file, before);
    expect(() => setupMcp(pl, 'windsurf', { tools: ['list_agents'], hours: 1, write: true })).toThrow(/not plain JSON/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.existsSync(pl.registryFile)).toBe(false);
  });

  it('grants read-only tools only, and needs the credentials folder', () => {
    const pl = machine();
    expect(() => setupMcp(pl, 'gemini-cli', { tools: ['send_message'], hours: 1, write: false })).toThrow(/read-only/);
    expect(() => setupMcp(pl, 'gemini-cli', { tools: ['list_agents'], hours: 721, write: false })).toThrow(/Expiry/);
    expect(() => setupMcp(pl, 'claude-code', { tools: ['list_agents'], hours: 1, write: false })).toThrow(/Unknown/);
    expect(() => setupMcp(machine({ registry: false }), 'gemini-cli', { tools: ['list_agents'], hours: 1, write: false })).toThrow(/not set up/);
  });

  it('shows a snippet without the token for manual agents', () => {
    const pl = machine();
    expect(() => setupMcp(pl, 'grok-cli', { tools: ['list_agents'], hours: 1, write: true })).toThrow(/by hand/);
    const r = setupMcp(pl, 'grok-cli', { tools: ['list_agents'], hours: 1, write: false });
    expect(r.written).toBe(false);
    expect(r.snippet).toContain('http://127.0.0.1:4875/mcp');
    expect(r.snippet).not.toContain(fs.readFileSync(r.tokenFile, 'utf8').trim());
    expect(snippetFor('mcpServers-serverUrl', 'http://127.0.0.1:4875/mcp')).toContain('serverUrl');
  });

  it('refuses a servers key that is not an object', () => {
    const file = path.join(tmpDir('aos-agents-'), 'mcp.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: [] }));
    expect(() => writeAgentConfig(file, 'mcpServers-url', {})).toThrow(/not an object/);
  });
});

describe('agent routes', () => {
  it('serves the scan and the setup on the stand-in machine', async () => {
    const { app, ctx } = testApp();
    const pl = machine({ bins: ['claude'] });
    agentPlaces.set(ctx, { ...pl, gatewayPort: 1 });
    const scan = await call(app, 'GET', '/api/platform/agents/detected');
    expect(scan.status).toBe(200);
    expect(scan.json.agents.find((a: { id: string }) => a.id === 'claude-code').installed).toBe(true);
    expect(scan.json.gateway.running).toBe(false);
    // it issues a gateway key, so it needs the app's own origin and this start's approval token (4b.3), not the page key alone
    const page = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': ctx.orchestration.approvalToken }, setup = { tools: ['list_agents'], hours: 1, write: false };
    expect((await call(app, 'POST', '/api/platform/agents/gemini-cli/mcp-setup', setup)).status).toBe(403);
    expect((await call(app, 'POST', '/api/platform/agents/gemini-cli/mcp-setup', setup, { origin: page.origin, 'x-agentic-os-approval': 'from-an-earlier-start' })).status).toBe(403);
    expect((await call(app, 'POST', '/api/platform/agents/gemini-cli/mcp-setup', setup, { origin: 'http://evil.example', 'x-agentic-os-approval': page['x-agentic-os-approval'] })).status).toBe(403);
    expect(fs.existsSync(pl.registryFile)).toBe(false);
    const bad = await call(app, 'POST', '/api/platform/agents/gemini-cli/mcp-setup', { ...setup, extra: 1 }, page);
    expect(bad.status).toBe(400);
    const ok = await call(app, 'POST', '/api/platform/agents/gemini-cli/mcp-setup', setup, page);
    expect(ok.status).toBe(200);
    expect(ok.json.written).toBe(false);
  });
});
