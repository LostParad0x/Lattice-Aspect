import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCESS_CONTRACT, accessCompatibility, accessContractFor, describeAccess, mcpProblem, permissionProblem, widens, type McpServerInfo } from '../../shared/access.js';
import { claudeMcpDefinitions, discoverMcp, type McpSources } from '../agents/managed/mcp-servers.js';
import { claudeAutoAllowed, claudeLaunchFlags, claudeToolAllowed, ClaudeManagedAdapter, grantedMcpServer } from '../agents/managed/claude.js';
import { CodexManagedAdapter, codexListsPluginSkills } from '../agents/managed/codex.js';
import { catalogWithoutSubagents, noSubagentArgs, noSubagentDepth } from '../agents/managed/codex-profile.js';
import { NetworkGrants } from '../agents/managed/network-grants.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * MCP servers per agent (2026-10-13, the owner’s daily-driver plan, gap 1): servers from the user's own Claude or Codex
 * configuration, off unless named for an agent; discovered by name without reading secrets; enabled only for that agent;
 * audited; refused by builds that predate them (access contract 4).
 */
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanup.splice(0)) await c(); });
const tmp = (name: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `aos-mcp-${name}-`)); cleanup.push(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const SECRET = 'SYNTHETIC-SECRET-VALUE-0042';

/** A stand-in user configuration for both runtimes, with secrets where real ones would sit. */
function sources(): McpSources {
  const dir = tmp('sources'), claude = path.join(dir, '.claude.json'), codex = path.join(dir, 'config.toml');
  fs.writeFileSync(claude, JSON.stringify({
    oauthAccount: { emailAddress: SECRET }, primaryApiKey: SECRET, projects: { 'C:\\w': { mcpServers: { project_only: { command: 'x' } } } },
    mcpServers: {
      maya: { type: 'stdio', command: 'C:\\Tools\\maya-mcp\\.venv\\Scripts\\python.exe', args: ['-m', 'maya_mcp', `--token=${SECRET}`], env: { MAYA_TOKEN: SECRET } },
      fusion_360: { type: 'http', url: 'http://127.0.0.1:27182/mcp' },
      remote: { type: 'http', url: `https://user:${SECRET}@api.example.com/mcp?key=${SECRET}`, headers: { Authorization: `Bearer ${SECRET}` } },
      odd: { type: 'ws', url: 'ws://x' },
      'bad__name': { command: 'x' },
    },
  }));
  fs.writeFileSync(codex, [
    'model = "gpt-x"',
    '[mcp_servers.blender]',
    `command = "C:\\\\Users\\\\me\\\\.codex\\\\blender\\\\python.exe"`,
    `args = ["--secret", "${SECRET}"]`,
    'enabled = true',
    '[mcp_servers.blender.env]',
    `BLENDER_KEY = "${SECRET}"`,
    '[mcp_servers."3dsmax"]',
    `command = 'C:\\Tools\\max.exe'`,
    '[mcp_servers.pixellab]',
    `url = "https://api.pixellab.ai/mcp?token=${SECRET}"`,
    'enabled = false',
    '[mcp_servers.maya]',
    'command = "python"',
    '[profiles.other]',
    'command = "not a server"',
  ].join('\n'));
  return { claude, codex };
}

describe('discovery reads names and non-secret facts only', () => {
  it('Claude: user-scope servers with their transport, a clean URL or the command name; nothing secret comes back', () => {
    const servers = discoverMcp('claude', sources());
    expect(JSON.stringify(servers)).not.toContain(SECRET);
    expect(servers.map(s => s.name)).toEqual(['bad__name', 'fusion_360', 'maya', 'odd', 'remote']);
    expect(servers.find(s => s.name === 'maya')).toMatchObject({ transport: 'stdio', endpoint: 'python.exe', local: true, available: true });
    expect(servers.find(s => s.name === 'fusion_360')).toMatchObject({ transport: 'http', endpoint: 'http://127.0.0.1:27182/mcp', local: true, available: true });
    expect(servers.find(s => s.name === 'remote')).toMatchObject({ endpoint: 'https://api.example.com/mcp', local: false, available: true });
    expect(servers.find(s => s.name === 'odd')).toMatchObject({ available: false, reason: expect.stringMatching(/not supported/) });
    expect(servers.find(s => s.name === 'bad__name')).toMatchObject({ available: false });
    expect(discoverMcp('claude', { claude: path.join(tmp('none'), 'missing.json'), codex: '' })).toEqual([]);
  });
  it('Codex: [mcp_servers.<name>] tables only, sub-tables and other keys skipped; a server switched off stays off', () => {
    const servers = discoverMcp('codex', sources());
    expect(JSON.stringify(servers)).not.toContain(SECRET);
    expect(servers.map(s => s.name)).toEqual(['3dsmax', 'blender', 'maya', 'pixellab']);
    expect(servers.find(s => s.name === 'blender')).toMatchObject({ transport: 'stdio', endpoint: 'python.exe', available: true });
    expect(servers.find(s => s.name === '3dsmax')).toMatchObject({ endpoint: 'max.exe', available: true });
    expect(servers.find(s => s.name === 'pixellab')).toMatchObject({ transport: 'http', endpoint: 'https://api.pixellab.ai/mcp', local: false, available: false, reason: expect.stringMatching(/switched off in your Codex configuration/) });
  });
  it('hands Claude exactly the named definitions for a turn, and stops when one is gone', () => {
    const src = sources();
    const defs = claudeMcpDefinitions(src.claude, ['maya', 'fusion_360']);
    expect(Object.keys(defs)).toEqual(['maya', 'fusion_360']);
    expect(defs.maya).toMatchObject({ type: 'stdio', env: { MAYA_TOKEN: SECRET } }); // passed through unread
    expect(defs.fusion_360).toEqual({ type: 'http', url: 'http://127.0.0.1:27182/mcp' });
    expect(claudeMcpDefinitions(src.claude, [])).toEqual({});
    expect(() => claudeMcpDefinitions(src.claude, ['gone'])).toThrow(/no longer in your Claude configuration/);
    expect(() => claudeMcpDefinitions(src.claude, ['odd'])).toThrow(/not a stdio, http or sse definition/);
    expect(() => claudeMcpDefinitions(src.claude, ['project_only'])).toThrow(/no longer/); // project scope is not read
  });
});

describe('the permission model', () => {
  const base: ManagedConfig = { model: 'm', policy: 'workspace', trustRuntime: true };
  it('stamps contract 4 only when a server is named, and earlier contracts refuse it rather than run without it', () => {
    expect(ACCESS_CONTRACT).toBe(11);
    expect(accessContractFor('claude', { ...base, mcp: ['maya'] })).toBe(4);
    expect(accessContractFor('codex', { ...base, network: 'on' })).toBe(3);
    expect(accessContractFor('codex', { ...base, access: 'standard' })).toBe(2);
    expect(accessContractFor('codex', base)).toBeUndefined();
    expect(accessCompatibility({ ...base, mcp: ['maya'], accessContract: 3 })).toMatch(/require access contract 4/);
    expect(accessCompatibility({ ...base, mcp: ['maya'], accessContract: 4 })).toBeUndefined();
    expect(accessCompatibility({ ...base, mcp: ['maya'], accessContract: 12 })).toMatch(/permission rules 12/);
    expect(accessCompatibility({ ...base, mcp: ['a__b'], accessContract: 4 })).toMatch(/can't read/);
  });
  it('validates names, counts a new server as a widening, and describes what it means', () => {
    expect(permissionProblem('claude', { ...base, mcp: ['agentic_os'] })).toMatch(/Lattice Aspect's own servers/);
    expect(permissionProblem('claude', { ...base, mcp: ['Maya', 'maya'] })).toMatch(/listed once/);
    expect(permissionProblem('claude', { ...base, mcp: ['maya'] })).toBeUndefined();
    expect(widens('claude', base, { ...base, mcp: ['maya'] })).toEqual(['uses the MCP server maya (it runs as you, outside its sandbox)']);
    expect(widens('claude', { ...base, mcp: ['maya'] }, { ...base, mcp: ['3dsmax', 'maya'] })).toEqual(['uses the MCP server 3dsmax (it runs as you, outside its sandbox)']);
    expect(widens('claude', { ...base, mcp: ['maya'] }, base)).toEqual([]);
    const summary = describeAccess({ provider: 'claude', config: { ...base, mcp: ['maya'], accessContract: 4 }, cwd: 'C:\\w' });
    expect(summary).toMatchObject({ mcp: ['maya'], mcpDetail: 'Each call to their tools waits for your approval.' });
    expect(summary.limits.at(-1)).toMatch(/maya\) runs as you, outside its sandbox/);
    expect(describeAccess({ provider: 'claude', config: { ...base, accessContract: 2 }, cwd: 'C:\\w' }).mcp).toBeUndefined();
  });
  it('checks names against the user\'s configuration: found, usable, and a remote one only with network On', () => {
    const servers: McpServerInfo[] = [
      { name: 'maya', source: 's', transport: 'stdio', local: true, available: true },
      { name: 'remote', source: 's', transport: 'http', local: false, available: true },
      { name: 'off', source: 's', transport: 'stdio', local: true, available: false, reason: 'Switched off.' },
    ];
    expect(mcpProblem({ ...base, mcp: ['maya'] }, servers)).toBeUndefined();
    expect(mcpProblem({ ...base, mcp: ['gone'] }, servers)).toMatch(/isn't set up in your AI tools/);
    expect(mcpProblem({ ...base, mcp: ['gone', 'maya'] }, servers, [])).toBeUndefined(); // removed since: other edits still apply
    expect(mcpProblem({ ...base, mcp: ['off'] }, servers)).toMatch(/Switched off/);
    expect(mcpProblem({ ...base, mcp: ['remote'] }, servers)).toMatch(/Turn this agent's network On/);
    expect(mcpProblem({ ...base, mcp: ['remote'], network: 'ask' }, servers)).toMatch(/Turn this agent's network On/);
    expect(mcpProblem({ ...base, mcp: ['remote'], network: 'on' }, servers)).toBeUndefined();
  });
});

describe('Claude: only the named servers\' tools, asked or not by its approvals', () => {
  const spec = (config: Partial<ManagedConfig>): RuntimeSpec => ({ osId: 's', actionId: 'a', cwd: 'C:\\w', text: '', protectedRoots: [], config: { model: 'm', policy: 'workspace', trustRuntime: true, ...config } });
  it('allows mcp__<named>__* and nothing that only looks like it', () => {
    const s = spec({ mcp: ['maya'] });
    expect(grantedMcpServer(s, 'mcp__maya__scene_info')).toBe('maya');
    expect(grantedMcpServer(s, 'mcp__maya__')).toBeUndefined();
    expect(grantedMcpServer(s, 'mcp__maya_x__scene_info')).toBeUndefined();
    expect(claudeToolAllowed(s, 'mcp__maya__scene_info', {})).toBeUndefined();
    expect(claudeToolAllowed(s, 'mcp__3dsmax__render', {})).toMatch(/outside the session tool policy/);
    expect(claudeToolAllowed(spec({}), 'mcp__maya__scene_info', {})).toMatch(/outside the session tool policy/);
    expect(claudeAutoAllowed(s, 'mcp__maya__scene_info', {})).toBe(false); // approvals "ask": every call waits
    expect(claudeAutoAllowed(spec({ mcp: ['maya'], approvals: 'scoped' }), 'mcp__maya__scene_info', {})).toBe(true);
    expect(claudeAutoAllowed(spec({ approvals: 'scoped' }), 'mcp__maya__scene_info', {})).toBe(false);
  });
  it('waits for a named server still connecting before it sends the message (fixture runtime)', async () => {
    const root = tmp('claude-slow'), home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'claude', 'slow-mcp')], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root };
    const adapter = new ClaudeManagedAdapter(binary, env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
    const sink: RuntimeSink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r) => { void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { '0': ['one'] } } : { decision: 'allow-once' }); } };
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, mcp: ['maya'], accessContract: 4 }, mcpServers: { maya: { type: 'stdio', command: 'python.exe' } } }, sink);
    expect(await handle.done).toEqual({ state: 'finished', error: undefined }); await handle.close();
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(calls.find(c => c.fixture === 'mcp-at-input').statusCalls).toBeGreaterThanOrEqual(3);
  }, 60000);
  it('passes the named definitions in its strict MCP configuration and reports them (fixture runtime)', async () => {
    const root = tmp('claude-run'), home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'claude')], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root };
    const adapter = new ClaudeManagedAdapter(binary, env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
    let effective: Record<string, any> | undefined, limitations: string[] = [];
    const sink: RuntimeSink = {
      binding: (_id, policy) => { effective = policy.runtime; limitations = policy.limitations; }, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined,
      request: (r) => { void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { '0': ['one'] } } : { decision: 'allow-once' }); },
    };
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, mcp: ['maya'], accessContract: 4 }, mcpServers: { maya: { type: 'stdio', command: 'python.exe', env: { MAYA_TOKEN: 'fixture' } } } }, sink);
    expect(await handle.done).toEqual({ state: 'finished', error: undefined }); await handle.close();
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const argv: string[] = calls.find(c => c.fixture === 'argv').args, config = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]!);
    expect(Object.keys(config.mcpServers)).toEqual(['maya']);
    expect(argv).toContain('--strict-mcp-config');
    // the fixture's policy probes (an unnamed mcp__foreign__write among them) were all refused, or the turn would have failed
    expect(calls.filter(c => c.fixture === 'policy-probe').map(c => c.tool)).toContain('mcp__foreign__write');
    expect(effective?.mcpServers).toEqual([{ name: 'maya', status: 'not reported' }]);
    expect(limitations[0]).toMatch(/MCP servers you named run as you/);
    // a named server whose definition could not be read stops the turn before anything is sent
    const missing = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, mcp: ['maya'], accessContract: 4 } }, sink);
    expect(await missing.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/could not be read from your Claude configuration/) }); await missing.close();
  }, 60000);
});

describe('Codex: named servers stay on, every other one is switched off (fixture runtime)', () => {
  it('enables only the named server in the thread overrides and reports its status', async () => {
    const root = tmp('codex-run'), home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', 'user-mcp')], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
    const adapter = new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' });
    let effective: Record<string, any> | undefined;
    const sink: RuntimeSink = {
      binding: (_id, policy) => { effective = policy.runtime; }, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined,
      request: (r) => { void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { q: ['one'] } } : { decision: r.decisions.includes('allow-turn') ? 'allow-turn' : 'deny' }); },
    };
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, mcp: ['maya'], accessContract: 4 } }, sink);
    const result = await handle.done; await handle.close();
    expect(result).toMatchObject({ state: 'finished' });
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(calls.find(m => m.method === 'thread/start').params.config.mcp_servers).toEqual({ blender: { enabled: false }, maya: { enabled: true } });
    expect(effective?.mcpServers).toEqual([{ name: 'maya', status: 'connected' }]);
    // without it, both stay off and the thread reports nothing enabled
    const off = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, sink);
    expect(await off.done).toMatchObject({ state: 'finished' }); await off.close();
    const again = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(m => m.method === 'thread/start');
    expect(again.at(-1).params.config.mcp_servers).toEqual({ blender: { enabled: false }, maya: { enabled: false } });
    // a named server gone from the Codex configuration stops the turn before any thread or input
    const starts = again.length;
    const gone = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, mcp: ['3dsmax', 'maya'], accessContract: 4 } }, sink);
    expect(await gone.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/3dsmax named for this agent is no longer in your Codex configuration\. No message was sent/) }); await gone.close();
    const after = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(after.filter(m => m.method === 'thread/start')).toHaveLength(starts);
    expect(after.filter(m => m.method === 'turn/start')).toHaveLength(2);
  }, 60000);
});

describe('Codex: a plugin\'s own MCP server under the plugins grant (fixture runtime)', () => {
  it('stays off with a transport, because a bare enabled: false makes Codex refuse thread/start', async () => {
    const root = tmp('codex-plugin-mcp'), home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', 'plugin-mcp')], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
    const adapter = new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' });
    const sink: RuntimeSink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r) => { void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { q: ['one'] } } : { decision: r.decisions.includes('allow-turn') ? 'allow-turn' : 'deny' }); } };
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, grants: ['plugins'], accessContract: 5 } }, sink);
    const result = await handle.done; await handle.close();
    expect(result.error).toBeUndefined();
    expect(result.state).toBe('finished');
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(calls.find(m => m.method === 'thread/start').params.config.mcp_servers.codex_app).toEqual({ enabled: false, command: 'agentic-os-disabled' });
  }, 60000);
});

describe('launch switches for what an agent was granted', () => {
  it('Claude drops --safe-mode only for an agent with a named server', () => {
    expect(claudeLaunchFlags({ chrome: false, customized: false, profile: true, namedMcp: false })).toEqual({ restricted: null, 'disable-slash-commands': null, 'safe-mode': null });
    expect(claudeLaunchFlags({ chrome: false, customized: false, profile: true, namedMcp: true })).toEqual({ restricted: null, 'disable-slash-commands': null });
  });
  it('Codex keeps subagents off without the grant, with both controls', () => {
    const out = JSON.parse(catalogWithoutSubagents(JSON.stringify({ models: [{ slug: 'a', multi_agent_version: 'v2', other: 1 }, { slug: 'b' }] })));
    expect(out.models).toEqual([{ slug: 'a', multi_agent_version: 'v1', other: 1 }, { slug: 'b', multi_agent_version: 'v1' }]);
    for (const bad of ['{}', '{"models":[]}', 'not json']) expect(() => catalogWithoutSubagents(bad)).toThrow();
    expect(noSubagentArgs(['skills'], 'c.json')).toEqual(['-c', 'model_catalog_json="c.json"', '-c', 'agents.max_depth=0']);
    expect(noSubagentArgs(['subagents', 'skills'], 'c.json')).toEqual([]);
    expect(noSubagentDepth([])).toEqual({ max_depth: 0 });
    expect(noSubagentDepth(['subagents'])).toBeUndefined();
  });
  it('Codex lists plugin skills for the model under the plugins grant', () => {
    expect(codexListsPluginSkills(['plugins'], [])).toBe(true);
    expect(codexListsPluginSkills(['browser'], ['browser@openai-bundled'])).toBe(true);
    expect(codexListsPluginSkills(['images'], [])).toBe(false);
  });
});

describe('the service: checked against the configuration, audited, resolved per turn', () => {
  class Capture implements RuntimeAdapter {
    id = 'capture'; specs: RuntimeSpec[] = [];
    start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      this.specs.push(spec);
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
      sink.process?.({ pid: 700501, createdAt: '133700000000000501', executable: 'C:\\synthetic\\runtime.exe' });
      // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
      // follows waits for that submission
      const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
      setTimeout(() => void submitted.then((ok) => { if (!ok) return; finish({ state: 'finished' }); exit(); }), 5);
      return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => 'fixture' };
    }
  }
  it('creates, widens with confirmation, removes, audits each change and hands Claude the definitions', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const capture = new Capture(), grants = new NetworkGrants(path.join(h.root, 'grants')), src = sources();
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: capture, codex: capture }, grants, mcpSources: src, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    expect(managed.mcpServers('claude').map(s => s.name)).toContain('maya');
    expect(JSON.stringify(managed.mcpServers('codex'))).not.toContain(SECRET);
    expect(() => managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', trustRuntime: true, mcp: ['gone'] } })).toThrow(/isn't set up in your AI tools/);
    expect(() => managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', trustRuntime: true, mcp: ['remote'] } })).toThrow(/network On/);
    const s = managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', trustRuntime: true, mcp: ['maya', 'maya'] } });
    expect(s.config).toMatchObject({ mcp: ['maya'], accessContract: 4 });
    expect(managed.network(s.id).audit.map(a => [a.kind, a.detail])).toEqual([['mcp-enabled', 'MCP server enabled by you: maya (from its next turn).']]);
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'first' });
    await waitFor(() => capture.specs.length === 1 && managed.get(s.id).execution === 'finished', 5000);
    expect(Object.keys(capture.specs[0]!.mcpServers ?? {})).toEqual(['maya']);
    expect(managed.get(s.id).config).not.toHaveProperty('mcpServers'); // definitions are never stored
    expect(JSON.stringify(h.ctx.orchestration.store.state)).not.toContain(SECRET);
    // adding a server is a widening: it needs its own confirmation
    const next = { ...managed.get(s.id).config, mcp: ['fusion_360', 'maya'] };
    expect(() => managed.configure(s.id, managed.get(s.id).configVersion, next)).toThrow(/uses the MCP server fusion_360/);
    managed.configure(s.id, managed.get(s.id).configVersion, next, true);
    const narrowed = { ...managed.get(s.id).config }; delete narrowed.mcp;
    const after = managed.configure(s.id, managed.get(s.id).configVersion, narrowed);
    expect(after.config.mcp).toBeUndefined(); expect(after.config.accessContract).toBeUndefined(); // back to what any earlier build runs
    expect(managed.network(s.id).audit.map(a => a.kind)).toEqual(['mcp-enabled', 'mcp-enabled', 'mcp-removed']);
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'second' });
    await waitFor(() => capture.specs.length === 2, 5000);
    expect(capture.specs[1]!.mcpServers).toBeUndefined();
    // Codex agents get no definitions: Codex reads its own configuration
    const c = managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', network: 'on', trustRuntime: true, mcp: ['blender'] } });
    await managed.send(c.id, { idempotencyKey: randomUUID(), text: 'codex' });
    await waitFor(() => capture.specs.length === 3, 5000);
    expect(capture.specs[2]!.config.mcp).toEqual(['blender']); expect(capture.specs[2]!.mcpServers).toBeUndefined();
    expect(() => managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', network: 'on', trustRuntime: true, mcp: ['pixellab'] } })).toThrow(/switched off in your Codex configuration/);
  });
});
