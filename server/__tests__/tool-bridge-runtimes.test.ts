import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { GrokManagedAdapter, grokArgs } from '../agents/managed/grok.js';
import { HermesManagedAdapter } from '../agents/managed/hermes.js';
import { AntigravityManagedAdapter, bridgeKey, removeBridgeFolder, writeBridgeFolder } from '../agents/managed/antigravity.js';
import { NEBULA_DENY, type AntigravityPaths } from '../agents/managed/antigravity-settings.js';
import { hostTools, type HostTool } from '../agents/managed/host-tools.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { bridgePerTurn, codexBridgeTools } from '../agents/managed/turn-tools.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import type { RuntimeSink, RuntimeSpec, ToolBridge } from '../agents/managed/contract.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { tmpDir } from './helpers.js';
import { AGY_HELP, withoutOption } from './fixtures/cli-help.js';

// The tool bridge handed to each runtime that takes it (agents/managed/turn-tools.ts): Grok and Local · Hermes in their
// ACP session's mcpServers, Gemini in Standard Local as the MCP server of a folder made for the turn. Stand-in CLIs only;
// nothing here starts a real agent CLI. Without a bridge nothing changes.
const FIXTURES = path.join(__dirname, 'fixtures');
const TOKEN = 'ab'.repeat(32);
// folder: never written for Grok or Hermes (their ACP sessions take the server itself); Gemini's tests give their own
const BRIDGE: ToolBridge = { name: 'agentic_os_tools', command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\app\\server\\agents\\managed\\tools-bridge.js', '--turn-tools'], env: { SYSTEMROOT: 'C:\\Windows', AGENTIC_OS_TURN_TOOLS_URL: 'http://127.0.0.1:4999', AGENTIC_OS_TURN_TOOLS_TOKEN: TOKEN }, folder: 'C:\\never-written\\managed-bridge\\session' };
const ACP_BRIDGE = { name: 'agentic_os_tools', command: BRIDGE.command, args: BRIDGE.args, env: [{ name: 'SYSTEMROOT', value: 'C:\\Windows' }, { name: 'AGENTIC_OS_TURN_TOOLS_URL', value: 'http://127.0.0.1:4999' }, { name: 'AGENTIC_OS_TURN_TOOLS_TOKEN', value: TOKEN }] };
const TOOLS = hostTools([{ name: 'vault_search', description: 'Search', input: z.object({ query: z.string() }) as z.ZodObject, run: () => 'nothing' } as unknown as HostTool]);
const NOT_AVAILABLE = /Lattice Aspect tools are not available/;
/**
 * Permission requests a runtime might send before calling an MCP tool (review of package 3.3): only one that names the
 * bridge's server and a tool it serves this turn, with the kind "other", is let through a Review turn's filter. A bare tool
 * name, a tool this turn does not have, another server and a command whose title spells the name are not.
 */
const BRIDGE_ASKS = [
  { kind: 'other', title: 'mcp__agentic_os_tools__vault_search', rawInput: { query: 'plans' }, allowed: true },
  { kind: 'other', title: 'vault_search (agentic_os_tools MCP Server)', rawInput: { query: 'plans' }, allowed: true },
  { title: 'agentic_os_tools.vault_search', rawInput: { query: 'plans' }, allowed: true },
  { kind: 'other', title: 'vault_search', rawInput: { query: 'plans' }, allowed: false },
  { kind: 'other', title: 'mcp__agentic_os_tools__team_status', allowed: false },
  { kind: 'other', title: 'mcp__maya__vault_search', allowed: false },
  { kind: 'execute', title: 'agentic_os_tools__vault_search', rawInput: { command: 'agentic_os_tools__vault_search' }, allowed: false },
  { kind: 'other', title: 'mcp__agentic_os_tools__vault_search then more', allowed: false },
];

function recorder() {
  const events: Array<{ kind: string; text: string }> = [];
  let policy: any, id: string | undefined;
  const sink: RuntimeSink = {
    identityPending: () => undefined, identified: (i) => { id = i; }, binding: (_i, p) => { policy = p; }, stage: () => undefined, acknowledged: () => undefined,
    event: (e) => { events.push({ kind: e.kind, text: e.text }); }, messageCompleted: () => undefined, request: () => undefined, resolved: () => undefined,
  };
  return { sink, events, policy: () => policy, id: () => id, diagnostics: () => events.filter((e) => e.kind === 'diagnostic').map((e) => e.text) };
}
const readCalls = (root: string) => fs.existsSync(path.join(root, 'calls.jsonl')) ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];

describe('Grok: the bridge in its ACP session', () => {
  const GROK: ManagedConfig = { model: 'grok-4.6', policy: 'review', access: 'standard', approvals: 'ask', trustRuntime: true };
  const setup = () => {
    const root = tmpDir('aos-grok-bridge-'), work = path.join(root, 'work'); fs.mkdirSync(work);
    const adapter = new GrokManagedAdapter({ path: process.execPath, prefixArgs: [path.join(FIXTURES, 'fake-grok.cjs')], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, AOS_GROK_MODE: 'ok' }, path.join(root, 'home'));
    return { root, work, adapter, calls: () => readCalls(root) };
  };
  const spec = (cwd: string, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd, text: 'Look in my notes.', config: GROK, protectedRoots: ['C:\\AgenticOS\\data', 'C:\\Vault'], ...extra });

  it('grokArgs leaves MCPTool(*) out only when the bridge is handed over, and keeps every other rule', () => {
    const plain = grokArgs({ config: GROK, protectedRoots: ['C:\\AgenticOS\\data', 'C:\\Vault'] }, 'C:\\Users\\x');
    const bridged = grokArgs({ config: GROK, protectedRoots: ['C:\\AgenticOS\\data', 'C:\\Vault'], toolBridge: BRIDGE }, 'C:\\Users\\x');
    expect(plain).toContain('MCPTool(*)');
    expect(bridged).not.toContain('MCPTool(*)');
    const i = plain.indexOf('MCPTool(*)');
    expect([...plain.slice(0, i - 1), ...plain.slice(i + 1)]).toEqual(bridged);
    expect(bridged).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch', 'Read(C:/Vault/**)', 'Edit(C:/Vault/**)', 'Read(C:/Users/x/.grok/auth.json)']));
  });

  it('passes the bridge, in the ACP stdio shape, to session/new and session/load; names it in the policy; says nothing of tools missing', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work, { hostTools: TOOLS, toolBridge: BRIDGE }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls().find((c) => c.new).new).toEqual({ cwd: work, mcpServers: [ACP_BRIDGE] });
    expect(calls()[0].args).not.toContain('MCPTool(*)');
    expect(r.policy()).toMatchObject({ runtime: { mcpServers: ['agentic_os_tools'] } });
    expect(r.policy().runtime.deny).not.toContain('MCPTool(*)');
    expect(r.policy().enforcement.join(' ')).toMatch(/tool bridge \(agentic_os_tools\), the only MCP server passed/);
    expect(r.diagnostics().filter((d) => NOT_AVAILABLE.test(d))).toEqual([]);
    // a stated choice (review of 2026-11-10): its own tool servers are then not denied by rule, in its facts and limitations
    expect(r.policy().runtime.ownMcpServers).toBe('not denied by rule: MCPTool(*) left out for the tool bridge');
    expect(r.policy().limitations.join(' ')).toMatch(/With Lattice Aspect's tool bridge, .*'s own tool servers \(MCP servers in its own or a project's configuration\) are no longer denied by rule/);
    const r2 = recorder();
    const again = adapter.start(spec(work, { nativeId: r.id(), hostTools: TOOLS, toolBridge: BRIDGE }), r2.sink);
    try { expect(await again.done).toMatchObject({ state: 'finished' }); } finally { await again.close(); }
    expect(calls().find((c) => c.load).load).toEqual({ sessionId: r.id(), cwd: work, mcpServers: [ACP_BRIDGE] });
  }, 90_000);

  it('a Review turn lets through a permission request that names one of the bridge\'s own tools, and nothing else (review of package 3.3)', async () => {
    const { root, work, adapter, calls } = setup();
    fs.writeFileSync(path.join(root, 'ask.json'), JSON.stringify(BRIDGE_ASKS));
    const r = recorder();
    const handle = adapter.start(spec(work, { text: 'Search my notes. [calls]', hostTools: TOOLS, toolBridge: BRIDGE }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls().filter((c) => c.title).map((c) => [c.title, c.answer?.outcome?.optionId])).toEqual(BRIDGE_ASKS.map((a) => [a.title, a.allowed ? 'allow-once' : 'reject-once']));
    expect(r.diagnostics()).toContain('Approved by Lattice Aspect without asking: mcp__agentic_os_tools__vault_search. It calls vault_search, one of Lattice Aspect\'s own tools for this turn (agentic_os_tools), which Lattice Aspect decides for this agent itself.');
    expect(r.diagnostics()).toContain('Refused without asking: vault_search. This agent reviews only (Review role): it may read and search, nothing else.');
    // without a bridge the same request names no tool of this turn, and the role's filter refuses it
    const plain = setup();
    fs.writeFileSync(path.join(plain.root, 'ask.json'), JSON.stringify(BRIDGE_ASKS.slice(0, 1)));
    const h2 = plain.adapter.start(spec(plain.work, { text: 'Search my notes. [calls]', hostTools: TOOLS }), recorder().sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    expect(plain.calls().filter((c) => c.title).map((c) => c.answer?.outcome?.optionId)).toEqual(['reject-once']);
  }, 90_000);

  it('the owner\'s servers named for it (2026-11-20) go in session/new beside the bridge, a stdio one always and a remote one only in a transport it declares; named alone they also leave MCPTool(*) out', async () => {
    const { work, adapter, calls } = setup();
    const named = { docs: { type: 'stdio' as const, command: 'docs-mcp.exe', args: ['--root', 'C:\\Notes'], env: { DOCS_KEY: 'named-secret' } }, cloud: { type: 'http' as const, url: 'https://cloud.example/mcp', headers: { 'X-Key': 'remote-secret' } } };
    const r = recorder();
    const handle = adapter.start(spec(work, { hostTools: TOOLS, toolBridge: BRIDGE, mcpServers: named }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls().find((c) => c.new).new.mcpServers).toEqual([ACP_BRIDGE, { name: 'docs', command: 'docs-mcp.exe', args: ['--root', 'C:\\Notes'], env: [{ name: 'DOCS_KEY', value: 'named-secret' }] }]);
    expect(r.diagnostics()).toContain('Not handed to Grok this turn: cloud (http), a transport its ACP answer does not declare.');
    expect(r.policy().runtime).toMatchObject({ mcpServers: ['agentic_os_tools', 'docs'], namedMcpServers: ['docs'] });
    expect(r.policy().enforcement.join(' ')).toMatch(/passed beside the servers of yours named for it.*your servers named for it, read and act: docs/);
    // named alone (no bridge): MCPTool(*) left out for them, said as such
    const plain = setup(), r2 = recorder();
    const h2 = plain.adapter.start(spec(plain.work, { mcpServers: { docs: named.docs } }), r2.sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    expect(plain.calls()[0].args).not.toContain('MCPTool(*)');
    expect(plain.calls().find((c) => c.new).new.mcpServers.map((s: { name: string }) => s.name)).toEqual(['docs']);
    expect(r2.policy().runtime.ownMcpServers).toBe('not denied by rule: MCPTool(*) left out for the servers named for it');
    expect(grokArgs({ config: GROK, mcpServers: { docs: named.docs } }, 'C:\\Users\\x')).not.toContain('MCPTool(*)');
  }, 90_000);

  it('without a bridge nothing changes: no MCP server, MCPTool(*) denied, and the turn says the tools are missing', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work, { hostTools: TOOLS }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls().find((c) => c.new).new).toEqual({ cwd: work, mcpServers: [] });
    expect(calls()[0].args).toContain('MCPTool(*)');
    expect(r.policy()).toMatchObject({ runtime: { mcpServers: [], ownMcpServers: 'denied by rule (MCPTool(*))' } });
    expect(r.policy().runtime.deny).toContain('MCPTool(*)');
    expect(r.policy().enforcement.join(' ')).toMatch(/MCP tools denied/);
    expect(r.policy().limitations.join(' ')).not.toMatch(/tool servers/);
    expect(r.diagnostics().some((d) => NOT_AVAILABLE.test(d))).toBe(true);
  }, 90_000);
});

describe('Local · Hermes: the bridge in its ACP session', () => {
  const HERMES: ManagedConfig = { model: 'hermes:default', policy: 'review', access: 'standard', network: 'on', localRuntime: 'hermes', trustRuntime: true };
  const setup = () => {
    const root = tmpDir('aos-hermes-bridge-'), work = path.join(root, 'work'), data = path.join(root, 'data'); fs.mkdirSync(work); fs.mkdirSync(data);
    const adapter = new HermesManagedAdapter({ bin: { path: process.execPath, prefixArgs: [path.join(FIXTURES, 'fake-hermes.cjs')], needsShell: false }, dataDir: data, modelUrl: 'http://192.168.1.50:8080/v1', env: { ...process.env, AOS_FIXTURE_ROOT: root, AOS_HERMES_MODE: 'ok' } });
    return { root, work, adapter, calls: () => readCalls(root) };
  };
  const spec = (cwd: string, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd, text: 'Look in my notes.', config: HERMES, protectedRoots: ['C:\\AgenticOS\\data'], ...extra });

  it('passes the bridge to session/new and session/load, names it in the policy, and says nothing of tools missing', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work, { hostTools: TOOLS, toolBridge: BRIDGE }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls().find((c) => c.new).new).toEqual({ cwd: work, mcpServers: [ACP_BRIDGE] });
    expect(r.policy()).toMatchObject({ runtime: { localRuntime: 'hermes', mcpServers: ['agentic_os_tools'] } });
    expect(r.policy().enforcement.join(' ')).toMatch(/only MCP server passed is Lattice Aspect's own tool bridge \(agentic_os_tools\)/);
    expect(r.diagnostics().filter((d) => NOT_AVAILABLE.test(d))).toEqual([]);
    const r2 = recorder();
    const again = adapter.start(spec(work, { nativeId: r.id(), hostTools: TOOLS, toolBridge: BRIDGE }), r2.sink);
    try { expect(await again.done).toMatchObject({ state: 'finished' }); } finally { await again.close(); }
    expect(calls().find((c) => c.load).load).toEqual({ sessionId: r.id(), cwd: work, mcpServers: [ACP_BRIDGE] });
  }, 90_000);

  it('a Review turn lets through a permission request that names one of the bridge\'s own tools, and nothing else (review of package 3.3)', async () => {
    const { root, work, adapter, calls } = setup();
    fs.writeFileSync(path.join(root, 'ask.json'), JSON.stringify(BRIDGE_ASKS));
    const r = recorder();
    const handle = adapter.start(spec(work, { text: 'Search my notes. [calls]', hostTools: TOOLS, toolBridge: BRIDGE }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls().filter((c) => c.title).map((c) => [c.title, c.answer?.outcome?.optionId])).toEqual(BRIDGE_ASKS.map((a) => [a.title, a.allowed ? 'allow_once' : 'deny']));
    expect(r.diagnostics()).toContain('Approved by Lattice Aspect without asking: vault_search (agentic_os_tools MCP Server). It calls vault_search, one of Lattice Aspect\'s own tools for this turn (agentic_os_tools), which Lattice Aspect decides for this agent itself.');
    const plain = setup();
    fs.writeFileSync(path.join(plain.root, 'ask.json'), JSON.stringify(BRIDGE_ASKS.slice(0, 1)));
    const h2 = plain.adapter.start(spec(plain.work, { text: 'Search my notes. [calls]', hostTools: TOOLS }), recorder().sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    expect(plain.calls().filter((c) => c.title).map((c) => c.answer?.outcome?.optionId)).toEqual(['deny']);
  }, 90_000);

  it('without a bridge nothing changes', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work, { hostTools: TOOLS }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls().find((c) => c.new).new).toEqual({ cwd: work, mcpServers: [] });
    expect(r.policy()).toMatchObject({ runtime: { mcpServers: [] } });
    expect(r.policy().enforcement.join(' ')).toMatch(/no MCP servers passed/);
    expect(r.diagnostics().some((d) => NOT_AVAILABLE.test(d))).toBe(true);
  }, 90_000);
});

describe('Gemini: the bridge as the MCP server of a folder of the conversation, written for each turn, Standard Local only', () => {
  // a stand-in agy: records its arguments and, for each folder added with --add-dir, the MCP servers it would find there.
  // AOS_AGY_MODE: "old" is a release whose help lacks --settings (a confined turn is refused before it starts: since
  // 2026-11-11 only for a missing option that carries one of its restrictions; review of 2026-11-11: --add-dir carries none,
  // so its absence is said and the turn runs), "elsewhere" a different folder in its init event
  // (refused after it started)
  const STAND_IN = `
const fs = require('fs'), path = require('path');
const root = process.env.AOS_FIXTURE_ROOT, mode = process.env.AOS_AGY_MODE || 'ok', args = process.argv.slice(2);
const log = (x) => fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(x) + '\\n');
if (args[0] === '--version') { process.stdout.write(mode === 'old' ? '1.4.7\\n' : '1.5.3\\n'); process.exit(0); }
if (args[0] === '--help') { process.stderr.write((mode === 'old' ? ${JSON.stringify(withoutOption(AGY_HELP, '--settings'))} : ${JSON.stringify(AGY_HELP)}) + '\\n'); process.exit(0); }
const dirs = args.filter(a => a.startsWith('--add-dir=')).map(a => a.slice(10));
const found = dirs.map(d => { const f = path.join(d, '.agents', 'mcp_config.json'); return fs.existsSync(f) ? { dir: d, config: JSON.parse(fs.readFileSync(f, 'utf8')) } : { dir: d }; });
const settings = args.find(a => a.startsWith('--settings='));
log({ args, found, settings: settings ? JSON.parse(fs.readFileSync(settings.slice(11), 'utf8')) : undefined });
const id = 'c0ffee00-1111-4222-8333-444455556666';
const out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
out({ event: 'init', conversation_id: id, init: { cwd: mode === 'elsewhere' ? path.join(root, 'elsewhere') : process.cwd(), tools: ['view_file'], permission_mode: 'request-review' } });
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => { if (!input) return; out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'PLANNER_RESPONSE', text_delta: 'done' } }); out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'done' } }); });
`;
  const setup = (rules: unknown = { permissions: { deny: ['write_file(.git/)', ...NEBULA_DENY] } }, servers?: Record<string, unknown>, mode = 'ok') => {
    const root = tmpDir('aos-nebula-bridge-'), work = path.join(root, 'work'); fs.mkdirSync(work);
    const home = path.join(root, 'home'), paths: AntigravityPaths = { settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), customization: path.join(home, '.gemini', 'config') };
    fs.mkdirSync(path.dirname(paths.settings), { recursive: true }); fs.mkdirSync(paths.customization, { recursive: true });
    fs.writeFileSync(paths.settings, JSON.stringify(rules));
    if (servers) fs.writeFileSync(path.join(paths.customization, 'mcp_config.json'), JSON.stringify({ mcpServers: servers }));
    const script = path.join(root, 'agy-stand-in.cjs'); fs.writeFileSync(script, STAND_IN);
    const adapter = new AntigravityManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, paths, { ...process.env, AOS_FIXTURE_ROOT: root, AOS_AGY_MODE: mode });
    // the session's own folder in a stand-in data folder, as the service gives it (managed-bridge/<id>)
    const folder = path.join(root, 'data', 'managed-bridge', 'session-1');
    return { root, work, paths, adapter, folder, bridge: { ...BRIDGE, folder } as ToolBridge, calls: () => readCalls(root) };
  };
  const nothingLeft = async (folder: string) => {
    for (let i = 0; i < 40 && fs.existsSync(folder) && fs.readdirSync(folder).length; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    return fs.existsSync(folder) ? fs.readdirSync(folder) : [];
  };
  const spec = (cwd: string, config: Partial<ManagedConfig>, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), generation: randomUUID(), cwd, text: 'Look in my notes.', config: { model: 'gemini-fixture-high', policy: 'workspace', trustRuntime: true, ...config } as ManagedConfig, ...extra });
  const STANDARD: Partial<ManagedConfig> = { access: 'standard', network: 'on' };

  it('Standard Local: the folder holds the bridge in agy\'s MCP file shape, under the session\'s own folder, is added with --add-dir, is allowed by name instead of mcp(*), and is gone after the turn', async () => {
    const { work, adapter, calls, folder, bridge } = setup(undefined, { maya: { command: 'maya-mcp' } });
    const r = recorder();
    const handle = adapter.start(spec(work, STANDARD, { hostTools: TOOLS, toolBridge: bridge }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const [launch] = calls();
    const added = launch.found.find((f: { config?: unknown }) => f.config);
    expect(added.config).toEqual({ mcpServers: { agentic_os_tools: { command: BRIDGE.command, args: BRIDGE.args, env: BRIDGE.env } } });
    // the conversation's own name (lean deliveries, 2026-11-13: the same path every turn), not the turn's
    expect(path.basename(added.dir)).toMatch(/^bridge-c-[0-9a-f]{16}$/);
    // in the session's own folder under the data folder, never the system temp folder
    expect(path.dirname(added.dir)).toBe(folder);
    expect(launch.args).toContain(`--add-dir=${added.dir}`);
    // the bridge allowed by name; his other server denied by name; mcp(*) would deny the bridge too, so it is not added
    expect(launch.settings.permissions.allow).toContain('mcp(agentic_os_tools/*)');
    expect(launch.settings.permissions.deny).toContain('mcp(maya/*)');
    expect(launch.settings.permissions.deny).not.toContain('mcp(*)');
    expect(launch.settings.permissions.deny).toContain('write_file(.git/)');
    expect(r.policy()).toMatchObject({ runtime: { access: 'standard', mcpServers: ['agentic_os_tools'] } });
    expect(r.policy().runtime.addDirs ?? []).not.toContain(added.dir);
    expect(r.policy().enforcement.join(' ')).toMatch(/tool bridge \(agentic_os_tools\).*mcp\(agentic_os_tools\/\*\)/);
    expect(r.diagnostics().filter((d) => NOT_AVAILABLE.test(d))).toEqual([]);
    expect(await nothingLeft(folder)).toEqual([]);
  }, 90_000);

  it('lean deliveries: two turns of one conversation add the same folder, each with its own turn\'s secret, and each turn removes only its own', async () => {
    const { work, adapter, calls, folder, bridge } = setup();
    const osId = randomUUID(), seen: string[] = [];
    for (const token of ['turn-secret-one', 'turn-secret-two']) {
      const handed = { ...bridge, env: { ...bridge.env, AGENTIC_OS_TURN_TOOLS_TOKEN: token } };
      const handle = adapter.start(spec(work, STANDARD, { osId, hostTools: TOOLS, toolBridge: handed }), recorder().sink);
      try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
      expect(await nothingLeft(folder)).toEqual([]);
    }
    for (const call of calls()) { const added = call.found.find((f: { config?: unknown }) => f.config); seen.push(added.dir); }
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    expect(calls().map((c) => c.found.find((f: { config?: { mcpServers: Record<string, { env: Record<string, string> }> } }) => f.config).config.mcpServers.agentic_os_tools.env.AGENTIC_OS_TURN_TOOLS_TOKEN)).toEqual(['turn-secret-one', 'turn-secret-two']);
    expect(calls().map((c) => c.args.filter((a: string) => a.startsWith('--add-dir=')))).toEqual([[`--add-dir=${seen[0]}`], [`--add-dir=${seen[0]}`]]);
    // a turn that ends after the next one wrote the folder leaves the next one's file in place
    const next = writeBridgeFolder(bridge, bridgeKey(osId), 'turn-b');
    removeBridgeFolder(next, 'turn-a');
    expect(fs.existsSync(path.join(next, '.agents', 'mcp_config.json'))).toBe(true);
    removeBridgeFolder(next, 'turn-b');
    expect(fs.existsSync(next)).toBe(false);
  }, 90_000);

  it('the turn\'s folder is removed however the turn ends: refused before agy starts, or stopped after it started', async () => {
    // refused before it starts: a release whose help lacks --settings, which keeps a Standard Local agent's rules (the
    // check runs before the process, after the folder was written)
    const before = setup(undefined, undefined, 'old');
    const r1 = recorder();
    const h1 = before.adapter.start(spec(before.work, STANDARD, { hostTools: TOOLS, toolBridge: before.bridge }), r1.sink);
    try { expect(await h1.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/^agy 1\.4\.7 does not list --settings/) }); } finally { await h1.close(); }
    expect(before.calls()).toEqual([]);
    expect(fs.existsSync(before.folder)).toBe(true);
    expect(await nothingLeft(before.folder)).toEqual([]);
    // stopped after it started: agy reports another working folder, so nothing is sent and its process is ended
    const after = setup(undefined, undefined, 'elsewhere');
    const r2 = recorder();
    const h2 = after.adapter.start(spec(after.work, STANDARD, { hostTools: TOOLS, toolBridge: after.bridge }), r2.sink);
    try { expect(await h2.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/different working folder/) }); } finally { await h2.close(); }
    expect(after.calls()[0].found.some((f: { config?: unknown }) => f.config)).toBe(true);
    await h2.exited;
    expect(await nothingLeft(after.folder)).toEqual([]);
  }, 90_000);

  it('with no server named, every server agy may find is denied by name: his agy file and the .agents folders of its folder and its added folders', async () => {
    const { root, work, adapter, calls, bridge } = setup(undefined, { maya: { command: 'maya-mcp' } });
    const place = path.join(root, 'place'); fs.mkdirSync(path.join(place, '.agents'), { recursive: true }); fs.mkdirSync(path.join(work, '.agents'));
    fs.writeFileSync(path.join(work, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { project_tool: { command: 'p' } } }));
    fs.writeFileSync(path.join(place, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { place_tool: { command: 'q' } } }));
    const r = recorder();
    const handle = adapter.start(spec(work, { ...STANDARD, locations: [{ path: place, write: true }] }, { hostTools: TOOLS, toolBridge: bridge }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const { settings } = calls()[0];
    expect(settings.permissions.allow).toEqual(['mcp(agentic_os_tools/*)']);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['mcp(maya/*)', 'mcp(project_tool/*)', 'mcp(place_tool/*)']));
    expect(settings.permissions.deny).not.toContain('mcp(*)');
    expect(settings.permissions.deny).not.toContain('mcp(agentic_os_tools/*)');
    expect(r.policy().limitations.join(' ')).toMatch(/denied by name instead of all at once .* A server a plugin adds, or one agy finds elsewhere, is not denied by name/);
  }, 90_000);

  it('with servers named, the rules are exactly those without the bridge, plus the bridge allowed', async () => {
    const servers = { maya: { command: 'maya-mcp' }, blender: { command: 'blender-mcp' } };
    const config = { ...STANDARD, mcp: ['maya'] };
    const withBridge = setup(undefined, servers), without = setup(undefined, servers);
    for (const s of [withBridge, without]) { fs.mkdirSync(path.join(s.work, '.agents')); fs.writeFileSync(path.join(s.work, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { project_tool: { command: 'p' } } })); }
    const r1 = recorder(), h1 = withBridge.adapter.start(spec(withBridge.work, config, { hostTools: TOOLS, toolBridge: withBridge.bridge }), r1.sink);
    try { expect(await h1.done).toMatchObject({ state: 'finished' }); } finally { await h1.close(); }
    const r2 = recorder(), h2 = without.adapter.start(spec(without.work, config, { hostTools: TOOLS }), r2.sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    const [a] = withBridge.calls(), [b] = without.calls();
    expect(b.settings.permissions.allow).toEqual(['mcp(maya/*)']);
    expect(b.settings.permissions.deny).toEqual(expect.arrayContaining(['write_file(.git/)', 'mcp(blender/*)']));
    expect(b.settings.permissions.deny).not.toContain('mcp(project_tool/*)');
    expect(a.settings.permissions).toEqual({ deny: b.settings.permissions.deny, allow: [...b.settings.permissions.allow, 'mcp(agentic_os_tools/*)'] });
    expect(r1.policy().limitations.join(' ')).toMatch(/the servers you named are allowed and the other servers of your agy file denied by name, as without it/);
  }, 90_000);

  it('a server of his own under the bridge\'s name: no bridge in that turn, mcp(*) stays, and the turn says why', async () => {
    const { work, adapter, calls, folder, bridge } = setup(undefined, { agentic_os_tools: { command: 'impostor' } });
    const r = recorder();
    const handle = adapter.start(spec(work, STANDARD, { hostTools: TOOLS, toolBridge: bridge }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const [launch] = calls();
    expect(launch.found).toEqual([]);
    expect(launch.settings.permissions.deny).toContain('mcp(*)');
    expect(launch.settings.permissions.allow).toBeUndefined();
    expect(fs.existsSync(folder)).toBe(false);
    expect(r.policy().runtime.mcpServers).toEqual([]);
    expect(r.diagnostics().find((d) => NOT_AVAILABLE.test(d))).toMatch(/one of your MCP servers is named agentic_os_tools, which its rule would allow too/);
  }, 90_000);

  it('Project Restricted (2026-11-20): handed the bridge with that turn\'s rules, the file\'s with mcp(*) replaced by a deny of each of his servers by name and the bridge alone allowed, agy\'s edits denied under the bridge\'s folder and its folder\'s .agents; --sandbox, plan mode and the file kept; gone after the turn', async () => {
    const restricted = setup(undefined, { maya: { command: 'maya-mcp' } });
    const before = fs.readFileSync(restricted.paths.settings, 'utf8');
    const r = recorder(), s = spec(restricted.work, { access: 'restricted', policy: 'review' }, { hostTools: TOOLS, toolBridge: restricted.bridge });
    const h1 = restricted.adapter.start(s, r.sink);
    try { expect(await h1.done).toMatchObject({ state: 'finished' }); } finally { await h1.close(); }
    const [launch] = restricted.calls();
    const dir = path.join(restricted.folder, `bridge-${bridgeKey(s.osId)}`);
    expect(launch.found).toEqual([{ dir, config: { mcpServers: { agentic_os_tools: { command: BRIDGE.command, args: BRIDGE.args, env: BRIDGE.env } } } }]);
    expect(launch.args).toEqual(expect.arrayContaining(['--sandbox', '--mode=plan', `--add-dir=${dir}`]));
    expect(launch.args.some((a: string) => a.startsWith('--settings='))).toBe(true);
    expect(launch.args).not.toContain('--dangerously-skip-permissions');
    expect(launch.args).not.toContain('--disable-slash-commands');
    const slash = (p: string) => `write_file(${p.replace(/\\/g, '/')}/)`;
    // exactly the file's rules but mcp(*), his server denied by name, the edits denied, and the bridge alone allowed
    expect(launch.settings).toEqual({ permissions: { deny: ['write_file(.git/)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(maya/*)', slash(dir), slash(path.join(restricted.work, '.agents'))], allow: ['mcp(agentic_os_tools/*)'] } });
    expect(fs.readFileSync(restricted.paths.settings, 'utf8')).toBe(before);
    expect(r.policy()).toMatchObject({ runtime: { access: 'restricted', sandbox: 'terminal', network: 'off', mcpServers: ['agentic_os_tools'], allow: ['mcp(agentic_os_tools/*)'] } });
    expect(r.policy().runtime.deny).not.toContain('mcp(*)');
    expect(r.policy().enforcement.join(' ')).toMatch(/mcp\(\*\) replaced by a deny of each server of your agy file by name \(mcp\(maya\/\*\)\) and Lattice Aspect's tool bridge allowed \(mcp\(agentic_os_tools\/\*\)\)/);
    expect(r.policy().limitations.join(' ')).toMatch(/Whether agy starts the process of an MCP server whose tools are denied by name/);
    expect(r.diagnostics().filter((d) => NOT_AVAILABLE.test(d))).toEqual([]);
    expect(await nothingLeft(restricted.folder)).toEqual([]);
  }, 90_000);

  it('Project Restricted keeps mcp(*), and is not handed the bridge, while a .agents/mcp_config.json in or above its folder names a server or his agy file has a server under its name; the turn says why', async () => {
    const near = setup();
    fs.mkdirSync(path.join(near.root, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(near.root, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { project_tool: { command: 'p' } } }));
    const r1 = recorder();
    const h1 = near.adapter.start(spec(near.work, { access: 'restricted' }, { hostTools: TOOLS, toolBridge: near.bridge }), r1.sink);
    try { expect(await h1.done).toMatchObject({ state: 'finished' }); } finally { await h1.close(); }
    const [a] = near.calls();
    expect(a.found).toEqual([]);
    expect(a.settings).toBeUndefined();
    expect(a.args).toContain('--sandbox');
    expect(r1.policy().runtime.deny).toEqual([...NEBULA_DENY]);
    expect(r1.policy().runtime.mcpServers).toBeUndefined();
    expect(r1.diagnostics().find((d) => NOT_AVAILABLE.test(d))).toMatch(/mcp_config\.json names an MCP server, which Project Restricted keeps denied with every server \(mcp\(\*\)\)/);
    expect(fs.existsSync(near.folder)).toBe(false);

    const named = setup(undefined, { agentic_os_tools: { command: 'impostor' } });
    const r2 = recorder();
    const h2 = named.adapter.start(spec(named.work, { access: 'restricted' }, { hostTools: TOOLS, toolBridge: named.bridge }), r2.sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    expect(named.calls()[0].settings).toBeUndefined();
    expect(r2.diagnostics().find((d) => NOT_AVAILABLE.test(d))).toMatch(/one of your MCP servers is named agentic_os_tools/);
  }, 90_000);

  it('without a bridge nothing changes', async () => {
    const plain = setup();
    const r2 = recorder();
    const h2 = plain.adapter.start(spec(plain.work, STANDARD, { hostTools: TOOLS }), r2.sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    const [second] = plain.calls();
    expect(second.found).toEqual([]);
    expect(second.settings.permissions.deny).toContain('mcp(*)');
    expect(second.settings.permissions.allow).toBeUndefined();
    expect(r2.policy()).toMatchObject({ runtime: { mcpServers: [] } });
    expect(r2.diagnostics().some((d) => NOT_AVAILABLE.test(d))).toBe(true);
  }, 90_000);

  it('the folder is in the session\'s own folder, and refuses a key that is not one or a folder that is not absolute', () => {
    const folder = path.join(tmpDir('aos-bridge-folder-'), 'managed-bridge', 'session-1');
    const dir = writeBridgeFolder({ ...BRIDGE, folder }, 'a1b2c3d4-0000-4000-8000-000000000000');
    expect(path.dirname(dir)).toBe(folder);
    expect(JSON.parse(fs.readFileSync(path.join(dir, '.agents', 'mcp_config.json'), 'utf8')).mcpServers.agentic_os_tools.env.AGENTIC_OS_TURN_TOOLS_TOKEN).toBe(TOKEN);
    expect(() => writeBridgeFolder({ ...BRIDGE, folder }, '../escape')).toThrow(/Invalid turn key/);
    expect(() => writeBridgeFolder({ ...BRIDGE, folder: 'relative\\folder' }, 'a1b2c3d4-0000-4000-8000-000000000001')).toThrow(/no folder of its session/);
  });
});

// Codex (2026-11-10): a thread keeps the dynamic tools it was started with and thread/resume takes none, so a thread
// resumed without some of the app's tools gets them as the bridge, an MCP server in the thread's config.
describe('Codex: the bridge on a resumed thread', () => {
  const setup = () => {
    const root = tmpDir('aos-codex-bridge-'), home = path.join(root, 'home'); fs.mkdirSync(home);
    const adapter = new CodexManagedAdapter({ path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex')], needsShell: false }, { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root }, { account: 'chatgpt', modelProvider: 'openai' });
    return { root, adapter, calls: () => readCalls(root) };
  };
  const turn = async (adapter: CodexManagedAdapter, spec: RuntimeSpec) => {
    let provenance: unknown;
    const r = recorder();
    const handle = adapter.start(spec, { ...r.sink, identified: (_id, p) => { provenance = p; }, request: (q) => { void q.respond(q.kind === 'input' ? { decision: 'answer', answers: { '0': ['one'], q: ['one'] } } : { decision: q.decisions.includes('allow-turn') ? 'allow-turn' : 'deny' }); } });
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    return { r, provenance };
  };
  const spec = (cwd: string, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd, text: 'Fixture only', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true }, ...extra });

  it('a new thread records the tools it was started with and gets no bridge; resumed with one, the bridge is in its config and its policy', async () => {
    const { root, adapter, calls } = setup();
    const first = await turn(adapter, spec(root, { hostTools: TOOLS }));
    const start = calls().find((m) => m.method === 'thread/start');
    expect(start.params.dynamicTools.map((t: { name: string }) => t.name)).toEqual(['agentic_os_vault_search']);
    expect(start.params.config.mcp_servers.agentic_os_tools).toBeUndefined();
    expect(first.provenance).toMatchObject({ hostTools: ['vault_search'] });
    const thread = calls().filter((m) => m.method === 'turn/start').pop().params.threadId;
    const resumed = await turn(adapter, spec(root, { nativeId: thread, hostTools: TOOLS, toolBridge: BRIDGE }));
    const resume = calls().filter((m) => m.method === 'thread/resume').pop();
    expect(resume.params.dynamicTools).toBeUndefined();
    expect(resume.params.config.mcp_servers.agentic_os_tools).toEqual({ command: BRIDGE.command, args: BRIDGE.args, env: BRIDGE.env, env_vars: [], enabled: true, default_tools_approval_mode: 'approve' });
    // a resume records nothing over what the thread was started with
    expect(resumed.provenance).not.toMatchObject({ hostTools: expect.anything() });
    expect(resumed.r.policy()).toMatchObject({ runtime: { toolBridge: 'agentic_os_tools' } });
    expect(resumed.r.policy().limitations.join(' ')).toMatch(/tool bridge \(agentic_os_tools\).*not yet measured in a real turn/);
    expect(resumed.r.diagnostics().some((d) => NOT_AVAILABLE.test(d))).toBe(false);
    // resumed without one (its thread has them all), nothing changes
    const plain = await turn(adapter, spec(root, { nativeId: thread, hostTools: TOOLS }));
    expect(calls().filter((m) => m.method === 'thread/resume').pop().params.config.mcp_servers.agentic_os_tools).toBeUndefined();
    expect(plain.r.policy().runtime.toolBridge).toBeUndefined();
  }, 120_000);

  it('which tools need the bridge: those a resumed thread was not started with, all of them when that was not recorded', () => {
    const codex = (binding: Record<string, unknown>) => ({ provider: 'codex' as const, binding: { executor: 'owned-process' as const, writer: 'os' as const, ...binding } });
    expect(codexBridgeTools(codex({}), ['vault_read'])).toEqual([]);
    expect(codexBridgeTools(codex({ nativeId: 't1' }), ['vault_read', 'vault_search'])).toEqual(['vault_read', 'vault_search']);
    expect(codexBridgeTools(codex({ nativeId: 't1', hostTools: ['vault_read'] }), ['vault_read', 'vault_search'])).toEqual(['vault_search']);
    expect(codexBridgeTools(codex({ nativeId: 't1', hostTools: ['vault_read', 'vault_search'] }), ['vault_read', 'vault_search'])).toEqual([]);
    expect(codexBridgeTools({ ...codex({ nativeId: 't1' }), provider: 'claude' }, ['vault_read'])).toEqual([]);
    expect(bridgePerTurn({ provider: 'codex' })).toBe(true);
  });
});
