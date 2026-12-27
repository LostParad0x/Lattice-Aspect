import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ManagedSessions } from '../agents/managed/service.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { claudeAutoAllowed, claudeToolAllowed } from '../agents/managed/claude.js';
import { NEBULA_DENY, allowReachesBeyond, nebulaSessionSettings } from '../agents/managed/antigravity-settings.js';
import { AntigravityManagedAdapter } from '../agents/managed/antigravity.js';
import { RuntimeNotStarted, type RuntimeAdapter, type RuntimeHandle, type RuntimeSink, type RuntimeSpec } from '../agents/managed/contract.js';
import { mcpGroup } from '../connections/routes.js';
import { TurnToolRegistry } from '../agents/managed/turn-tools.js';
import { LEVEL_NOTE } from '../connections/assistants.js';
import { ConnectionChoices } from '../trust/connections.js';
import { REFUSAL_EVERY_MS, TrustService } from '../trust/service.js';
import { DEFAULT_VAULT_LAYOUT } from '../../shared/vault-areas.js';
import { deliveryKey } from '../platform/mcp-inbox.js';
import { GATEWAY_ROUTES } from '../app.js';
import { WRITE_TOOL_NAMES } from '../mcp-gateway/contracts.js';
import { call, submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { RUNTIME_NAME } from '../../shared/identity.js';
import { LOCAL_RUNTIMES, type LocalRuntime } from '../../shared/local-runtimes.js';
import { ACCESS_CONTRACT, MCP_EVERY, accessCompatibility, accessContractFor, describeAccess, describeConfigChange, mcpReadProblem, permissionOptions, permissionProblem, startingConnections, takesNamedMcp, widens, type AccessMode } from '../../shared/access.js';
import { CONNECTION_LEVELS, connectionLevel, decide, mcpConnectionId, type AgentPrincipal, type Principal } from '../../shared/trust.js';
import { ASSISTANT_ACTING_SCOPES, connectionWords, mcpRuntimeNote } from '../../shared/connections.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';

// What each agent may see (upgrade plan 4b.5): per connection and per agent, off, read, or read and act, decided by the trust
// model, recorded in its record, enforced where the app hands a connection over, and set only by the owner. Stand-ins only:
// temporary data folders, MCP configurations written by the test (with nothing real in them), stand-in runtimes; no real
// agent, gateway, key or vault is touched.
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });
const USER = { kind: 'user' as const };
const ORIGIN = 'http://127.0.0.1:4871';

const agent = (over: Partial<AgentPrincipal> = {}): AgentPrincipal => ({ kind: 'agent', id: 'a'.repeat(32), runtime: 'claude', projectKeys: [], network: true, ...over });
const external = (id = 'nova'): Principal => ({ kind: 'external', id });

describe('the rule: one level per connection and per agent, decided by the trust model', () => {
  it('the owner reads and acts; an observed session gets nothing; anything unknown is off', () => {
    expect(connectionLevel(USER, { id: 'mcp:claude:github', of: 'mcp' })).toMatchObject({ level: 'act', basis: 'owner' });
    expect(connectionLevel({ kind: 'device', id: 'd1' }, { id: 'skill:claude:user:x', of: 'skill' }).level).toBe('act');
    expect(connectionLevel({ kind: 'observed', id: 'o1', runtime: 'claude' }, { id: 'mcp:claude:github', of: 'mcp' }).level).toBe('off');
    expect(decide({ principal: { kind: 'observed', id: 'o1', runtime: 'claude' }, resource: { kind: 'connection', id: 'mcp:claude:github', of: 'mcp' }, action: 'read' }, { grants: [], now: 0 })).toMatchObject({ allow: false, code: 'no-channel' });
    expect(connectionLevel(agent(), { id: 'mcp:claude:github', of: 'nope' as never }).level).toBe('off');
    expect(connectionLevel({ kind: 'agent', id: 'x' } as never, { id: 'mcp:claude:github', of: 'mcp' }).level).toBe('off');
  });

  it('an agent: what its own permissions name, at that level; "every server" covers its own runtime only; never an assistant or a feed', () => {
    const own = agent({ connections: { 'mcp:claude:github': 'act', 'mcp:claude:docs': 'read', 'skill:claude:user:writer': 'act' } });
    expect(connectionLevel(own, { id: 'mcp:claude:github', of: 'mcp' })).toMatchObject({ level: 'act', basis: 'own-permissions' });
    expect(connectionLevel(own, { id: 'mcp:claude:docs', of: 'mcp' })).toMatchObject({ level: 'read', basis: 'own-permissions' });
    expect(connectionLevel(own, { id: 'mcp:claude:other', of: 'mcp' })).toMatchObject({ level: 'off', basis: 'none' });
    expect(connectionLevel(own, { id: 'skill:claude:user:writer', of: 'skill' }).level).toBe('act');
    const every = agent({ connections: { 'mcp:claude:*': 'act' } });
    expect(connectionLevel(every, { id: 'mcp:claude:anything', of: 'mcp' }).level).toBe('act');
    expect(connectionLevel(every, { id: 'mcp:codex:anything', of: 'mcp' }).level).toBe('off');
    for (const of of ['assistant', 'source'] as const) {
      const d = decide({ principal: { ...own, connections: { 'assistant:nova': 'act', 'source:feed:x': 'act' } }, resource: { kind: 'connection', id: of === 'assistant' ? 'assistant:nova' : 'source:feed:x', of }, action: 'read' }, { grants: [], now: 0 });
      expect(d).toMatchObject({ allow: false, grantable: false });
    }
    // reading needs read; acting needs read and act, and a refused act says why
    const read = (action: 'read' | 'act') => decide({ principal: own, resource: { kind: 'connection', id: 'mcp:claude:docs', of: 'mcp' }, action }, { grants: [], now: 0 });
    expect(read('read')).toMatchObject({ allow: true, basis: 'user-selection' });
    expect(read('act')).toMatchObject({ allow: false, code: 'outside-scope', grantable: true, reason: expect.stringMatching(/This call acts, so it was refused/) });
    expect(decide({ principal: own, resource: { kind: 'connection', id: 'mcp:claude:docs', of: 'mcp' }, action: 'write' }, { grants: [], now: 0 })).toMatchObject({ allow: false, code: 'not-covered' });
  });

  it('an external assistant: its own key only, as its scopes allow until the owner sets a level', () => {
    expect(connectionLevel(external(), { id: 'assistant:nova', of: 'assistant' })).toMatchObject({ level: 'act', basis: 'key' });
    expect(connectionLevel(external(), { id: 'assistant:orion', of: 'assistant' }).level).toBe('off');
    expect(connectionLevel(external(), { id: 'mcp:claude:github', of: 'mcp' }).level).toBe('off');
    for (const level of CONNECTION_LEVELS) expect(connectionLevel(external(), { id: 'assistant:nova', of: 'assistant' }, { connections: { assistants: { nova: level } } })).toMatchObject({ level, basis: 'owner-level' });
    // a level for another client, or an inherited key, never reaches it
    expect(connectionLevel(external(), { id: 'assistant:nova', of: 'assistant' }, { connections: { assistants: { orion: 'off' } } }).level).toBe('act');
    expect(connectionLevel(external('constructor'), { id: 'assistant:constructor', of: 'assistant' }, { connections: { assistants: {} } }).basis).toBe('key');
  });

  it('decides from the records alone: text that came with the request is never read', () => {
    const untrusted = { get text() { throw new Error('the decision read the untrusted text'); } };
    expect(decide({ principal: external(), resource: { kind: 'connection', id: 'assistant:nova', of: 'assistant' }, action: 'act', untrusted }, { grants: [], now: 0, connections: { assistants: { nova: 'read' } } })).toMatchObject({ allow: false });
    expect(decide({ principal: agent({ connections: { 'mcp:claude:github': 'act' } }), resource: { kind: 'connection', id: 'mcp:claude:github', of: 'mcp' }, action: 'act', untrusted }, { grants: [], now: 0 })).toMatchObject({ allow: true });
  });

  it('read against act for the gateway is the gateway\'s own list of tools that change something', () => {
    expect([...ASSISTANT_ACTING_SCOPES].sort()).toEqual([...WRITE_TOOL_NAMES].sort());
    expect(connectionWords('assistant', 'read', { scopes: ['list_teams', 'send_message'] })).toMatch(/refuses those that act \(send_message\)/);
    expect(connectionWords('mcp', 'read', { reads: [] })).toMatch(/none marked yet, so none of its tools runs/);
    expect(connectionWords('skill', 'read')).toBe(connectionWords('skill', 'act'));
    expect(connectionWords('source', 'act')).toMatch(/No agent is handed a feed/);
  });
});

describe('the agent\'s own permissions: read only, and every server (access contract 7)', () => {
  const base: ManagedConfig = { model: 'm', policy: 'workspace', trustRuntime: true };
  it('stamps 7 only for a server held to reading or every server; earlier contracts refuse it rather than run it otherwise', () => {
    // 8 since 2026-11-11: Local · Strata in Standard Local (local-command.test.ts); 9: a Local · Strata agent that names MCP servers
    // (local-mcp.test.ts); 10: a Local · Hermes agent's MCP servers (hermes-mcp.test.ts)
    expect(ACCESS_CONTRACT).toBe(11);
    expect(accessContractFor('claude', { ...base, mcpRead: ['docs'] })).toBe(7);
    expect(accessContractFor('claude', { ...base, mcp: [MCP_EVERY] })).toBe(7);
    expect(accessContractFor('claude', { ...base, mcp: ['docs'] })).toBe(4);
    expect(accessContractFor('codex', { ...base, access: 'standard', approvals: 'trusted', mcp: ['docs'] })).toBe(6);
    expect(accessCompatibility({ ...base, mcpRead: ['docs'], accessContract: 6 })).toMatch(/require access contract 7/);
    expect(accessCompatibility({ ...base, mcp: [MCP_EVERY], accessContract: 4 })).toMatch(/require access contract 7/);
    expect(accessCompatibility({ ...base, mcpRead: ['docs'], accessContract: 7 })).toBeUndefined();
    expect(accessCompatibility({ ...base, mcpRead: [MCP_EVERY], accessContract: 7 })).toMatch(/can't read/);
  });
  it('one level per server; every server stands alone; read and act from off or read is a widening said plainly', () => {
    expect(permissionProblem('claude', { ...base, mcp: ['docs'], mcpRead: ['docs'] })).toMatch(/listed once/);
    expect(permissionProblem('claude', { ...base, mcp: [MCP_EVERY, 'docs'] })).toMatch(/Choose either every server or single servers, not both/);
    expect(permissionProblem('claude', { ...base, mcp: [MCP_EVERY], mcpRead: ['docs'] })).toMatch(/Choose either every server or single servers, not both/);
    expect(widens('claude', base, { ...base, mcpRead: ['docs'] })).toEqual(['reads through the MCP server docs, only with the tools you marked as reading (it runs as you, outside its sandbox)']);
    expect(widens('claude', { ...base, mcpRead: ['docs'] }, { ...base, mcp: ['docs'] })).toEqual(['uses the MCP server docs (it runs as you, outside its sandbox)']);
    expect(widens('claude', { ...base, mcp: ['docs'] }, { ...base, mcpRead: ['docs'] })).toEqual([]);
    expect(widens('claude', base, { ...base, mcp: [MCP_EVERY] })).toEqual([expect.stringMatching(/^uses every MCP server set up in its AI tool/)]);
    expect(widens('claude', { ...base, mcp: [MCP_EVERY] }, { ...base, mcpRead: ['docs'] })).toEqual([]);
    expect(describeConfigChange('claude', { ...base, mcp: ['docs'] }, { ...base, mcpRead: ['docs'] })).toEqual(['MCP servers +docs (read only)']);
    expect(describeAccess({ provider: 'claude', config: { ...base, mcp: ['github'], mcpRead: ['docs'], accessContract: 7 }, cwd: 'C:\\w' })).toMatchObject({ mcp: ['github', 'docs (read only)'], mcpDetail: expect.stringMatching(/refuses any of its tools you didn't mark as reading/) });
  });
  it('a runtime that cannot hold a server to reading refuses Read, and says why', () => {
    expect(permissionProblem('codex', { ...base, access: 'standard', network: 'on', approvals: 'trusted', mcpRead: ['docs'] })).toMatch(/Trusted Codex runs your own Codex setup/);
    expect(permissionProblem('codex', { ...base, access: 'standard', network: 'on', approvals: 'scoped', mcpRead: ['docs'] })).toBeUndefined();
    // the reason is the app's, not agy's (review of 4b.5): it knows only the tools marked as reading
    const gemini = permissionProblem('antigravity', { ...base, access: 'standard', network: 'on', approvals: 'trusted', mcpRead: ['docs'] });
    expect(gemini).toMatch(/The app only knows the tools you marked as reading, not the server's other tools, so it can't block them/);
    expect(gemini).not.toMatch(/agy's rules cannot/);
    expect(permissionProblem('antigravity', { ...base, access: 'standard', network: 'on', mcpRead: ['docs'] })).toBeUndefined();
    // (2026-11-12: "its MCP servers stay off" was false for a Trusted one, which runs those of its own configuration)
    // Grok and Cursor are handed named servers since 2026-11-20, read and act; Read is refused for each, saying why
    expect(permissionProblem('grok', { ...base, mcpRead: ['docs'] })).toMatch(/^Grok gets the server directly, so the app only sees a tool call when Grok asks/);
    expect(permissionProblem('cursor', { ...base, network: 'on', mcpRead: ['docs'] })).toBe('Cursor (removed)');
    // Local · Hermes (2026-11-11) is handed named servers, read and act, but Agentic OS sees one of its tool calls only when
    // Hermes chooses to ask, so Read is refused
    expect(permissionProblem('grok', { ...base, mcp: ['docs'] })).toBeUndefined();
    expect(permissionProblem('cursor', { ...base, network: 'on', mcp: ['docs'] })).toBe('Cursor (removed)');
    const hermes = { ...base, model: 'hermes:x', localRuntime: 'hermes' as const, access: 'standard' as const, network: 'on' as const };
    expect(permissionProblem('local', { ...hermes, mcpRead: ['docs'] })).toMatch(/^Hermes gets the server directly, so the app only sees a tool call when Hermes asks\. It can't refuse the tools you didn't mark as reading/);
    for (const approvals of ['ask', 'scoped', 'trusted'] as const) expect(mcpReadProblem('local', { access: 'standard', localRuntime: 'hermes', approvals }), approvals).toMatch(/can't limit Hermes to reading/);
    expect(permissionProblem('local', { ...hermes, mcp: ['docs'] })).toBeUndefined();
    expect(permissionProblem('local', { ...hermes, mcp: [MCP_EVERY] })).toBeUndefined();
  });
  it('the owner\'s starting point "every connection": every server and Your skills where the runtime takes them; nothing without it', () => {
    expect(startingConnections('claude', 'restricted', undefined)).toEqual({ mcp: [], grants: [] });
    expect(startingConnections('claude', 'restricted', { connections: 'all' })).toEqual({ mcp: [MCP_EVERY], grants: ['skills'] });
    expect(startingConnections('codex', 'standard', { connections: 'all' })).toEqual({ mcp: [MCP_EVERY], grants: ['skills'] });
    expect(startingConnections('antigravity', 'standard', { connections: 'all' })).toEqual({ mcp: [MCP_EVERY], grants: ['skills'] });
    expect(startingConnections('antigravity', 'restricted', { connections: 'all' })).toEqual({ mcp: [], grants: [] });
    // Grok and Cursor (2026-11-20) are handed every server too, in every mode; Your skills is a Claude and Codex tool group
    for (const provider of ['grok'] as const) for (const access of ['standard', 'restricted'] as const) expect(startingConnections(provider, access, { connections: 'all' }), `${provider} ${access}`).toEqual({ mcp: [MCP_EVERY], grants: [] });
    // Local · Hermes (2026-11-11) is handed every server in its only mode; Local · Strata in Standard Local too, Agentic OS
    // being its MCP client, and none in Project Restricted (each keyed on its sub-runtime by its own rule); neither takes
    // Your skills
    expect(startingConnections('local', 'standard', { connections: 'all' }, 'hermes')).toEqual({ mcp: [MCP_EVERY], grants: [] });
    expect(startingConnections('local', 'standard', { connections: 'all' }, 'strata')).toEqual({ mcp: [MCP_EVERY], grants: [] });
    expect(startingConnections('local', 'restricted', { connections: 'all' }, 'strata')).toEqual({ mcp: [], grants: [] });
    expect(startingConnections('local', 'standard', undefined, 'hermes')).toEqual({ mcp: [], grants: [] });
  });
});

describe('the owner\'s choices store (data/trust/connections.json)', () => {
  it('only the owner sets a level or marks tools; nothing is written for anyone else', () => {
    const dir = tmpDir(), store = new ConnectionChoices(dir);
    for (const who of [agent(), external(), { kind: 'observed', id: 'o', runtime: 'claude' } as Principal, undefined]) {
      expect(() => store.setAssistant(who, 'nova', 'off')).toThrow(/Only the owner/);
      expect(() => store.setReadTools(who, 'mcp:claude:github', ['search'])).toThrow(/Only the owner/);
    }
    expect(fs.existsSync(path.join(dir, 'trust', 'connections.json'))).toBe(false);
    expect(store.setAssistant(USER, 'nova', 'read')).toEqual({ from: 'act', to: 'read' });
    expect(store.levels()).toEqual({ nova: 'read' });
    // act clears it: as its key allows, where every assistant starts
    expect(store.setAssistant({ kind: 'device', id: 'ipad' }, 'nova', 'act')).toEqual({ from: 'read', to: 'act' });
    expect(store.levels()).toEqual({});
    expect(() => store.setReadTools(USER, 'mcp:grok:x', ['a'])).toThrow(/Not an MCP server/);
    expect(() => store.setReadTools(USER, 'mcp:claude:github', ['search*'])).toThrow(/no patterns/);
    store.setReadTools(USER, 'mcp:claude:github', ['search', 'get_issue', 'search']);
    expect(store.readTools('mcp:claude:github')).toEqual(['get_issue', 'search']);
    expect(new ConnectionChoices(dir).readTools('mcp:claude:github')).toEqual(['get_issue', 'search']);
  });
  it('a newer build\'s file is left untouched and nothing is read from it; one that cannot be read is set aside', () => {
    const dir = tmpDir(), file = path.join(dir, 'trust', 'connections.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, assistants: { nova: { level: 'off' } } }));
    const before = fs.readFileSync(file, 'utf8'), newer = new ConnectionChoices(dir);
    expect(newer.levels()).toEqual({});
    expect(newer.status().unavailable).toMatch(/newer Lattice Aspect/);
    expect(() => newer.setAssistant(USER, 'nova', 'off')).toThrow(/newer Lattice Aspect/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    fs.writeFileSync(file, '{ not json');
    const broken = new ConnectionChoices(dir);
    expect(broken.levels()).toEqual({});
    expect(broken.status().recovery).toMatch(/could not be read/);
    expect(fs.readdirSync(path.dirname(file)).some((n) => n.startsWith('connections.json.unreadable-'))).toBe(true);
  });
  it('a lower level holds even when it cannot be saved; a higher one that cannot be saved is not given', () => {
    const dir = tmpDir();
    let fail = false;
    const store = new ConnectionChoices(dir, Date.now, (file, text) => { if (fail) throw new Error('disk full'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); });
    store.setAssistant(USER, 'nova', 'read');
    fail = true;
    expect(() => store.setAssistant(USER, 'nova', 'off')).toThrow(/could not be saved/);
    expect(store.levels()).toEqual({ nova: 'off' });
    expect(store.status().unsaved).toMatch(/lower level holds for now/);
    expect(() => store.setAssistant(USER, 'nova', 'act')).toThrow(/nothing more was given/);
    expect(store.levels()).toEqual({ nova: 'off' });
    fail = false;
    store.setReadTools(USER, 'mcp:codex:docs', ['read_page']);
    fail = true;
    expect(() => store.setReadTools(USER, 'mcp:codex:docs', ['read_page', 'write_page'])).toThrow(/nothing more was given/);
    expect(store.readTools('mcp:codex:docs')).toEqual(['read_page']);
    expect(() => store.setReadTools(USER, 'mcp:codex:docs', [])).toThrow(/could not be saved/);
    expect(store.readTools('mcp:codex:docs')).toEqual([]);
  });
});

describe('the record stays bounded: an assistant that keeps calling is counted, not written again and again', () => {
  it('writes the same refusal at most once a minute, and the next one says how many were not written', () => {
    let now = Date.parse('2026-11-11T12:00:00Z');
    const trust = new TrustService({ dataDir: tmpDir(), layout: DEFAULT_VAULT_LAYOUT, projects: () => [], now: () => now });
    trust.setAssistantLevel(USER, 'nova', 'off');
    for (let i = 0; i < 3; i++) { expect(trust.gatewayCall('nova', 'list_teams', 'read').allow).toBe(false); now += 1000; }
    expect(trust.connectionRecords().records).toHaveLength(1);
    // another tool is its own refusal
    trust.gatewayCall('nova', 'send_message', 'act');
    expect(trust.connectionRecords().records).toHaveLength(2);
    now += REFUSAL_EVERY_MS;
    trust.gatewayCall('nova', 'list_teams', 'read');
    const records = trust.connectionRecords().records;
    expect(records).toHaveLength(3);
    expect(records[0]!.reason).toMatch(/\(2 more like it refused since the last one written\)/);
    // in their own record, never the vault's (review of 4b.5)
    expect(trust.audit.readConnections().records).toEqual([]);
    expect(trust.refusalRecord.readConnections().records).toHaveLength(3);
  });

  it('refused calls have their own bounded record: an assistant that keeps calling never pushes the vault\'s records or the hand-overs out', async () => {
    let now = Date.parse('2026-11-11T12:00:00Z');
    const dir = tmpDir(), trust = new TrustService({ dataDir: dir, layout: DEFAULT_VAULT_LAYOUT, projects: () => [], now: () => now, auditLimits: { fileRecords: 3 } });
    const handed = trust.recordHandOver({ id: 'b'.repeat(32), runtime: 'claude' }, 'act-1', 'mcp', [{ id: 'mcp:claude:github', level: 'act', basis: 'own-permissions' }]);
    expect(handed).toBeDefined();
    trust.setAssistantLevel(USER, 'nova', 'off');
    for (let i = 0; i < 40; i++) { now += REFUSAL_EVERY_MS; trust.gatewayCall('nova', 'list_teams', 'read'); }
    // the refusals turned their own files over, within their own bound: 2 closed files and the open one
    const files = fs.readdirSync(trust.audit.dir);
    expect(files.filter((f) => f.startsWith('connection-refusals')).length).toBeLessThanOrEqual(3);
    expect(trust.refusalRecord.kept().files).toBeLessThanOrEqual(3);
    // the vault's record holds only the hand-over, written once, and it is still read back first among the hand-overs
    expect(files.filter((f) => f.startsWith('vault-access'))).toEqual(['vault-access.jsonl']);
    expect(trust.audit.readConnections().records.map((r) => r.id)).toEqual([handed!.id]);
    expect(trust.audit.read().records).toEqual([]);
    // both are read together, newest first: the refusals, then the older hand-over once they run out
    const all = trust.connectionRecords({ limit: 500 }).records;
    expect(all[0]).toMatchObject({ outcome: 'denied', code: 'TURNED_OFF', for: { kind: 'external', id: 'nova' } });
    expect(all.at(-1)).toMatchObject({ id: handed!.id, action: 'hand' });
    expect(all.slice(0, -1).every((r) => r.outcome === 'denied')).toBe(true);
    // and the page's record of connections reads both
    const h = testApp(); void h.ctx.rooms.stop();
    h.ctx.trust.recordHandOver({ id: 'c'.repeat(32), runtime: 'codex' }, 'act-2', 'mcp', [{ id: 'mcp:codex:docs', level: 'act', basis: 'own-permissions' }]);
    h.ctx.trust.setAssistantLevel(USER, 'nova', 'off');
    h.ctx.trust.gatewayCall('nova', 'list_teams', 'read');
    const page = await call(h.app, 'GET', '/api/trust/audit?kind=connection');
    expect(page.status).toBe(200);
    expect(page.json.records.map((r: { action: string; outcome: string }) => `${r.action}:${r.outcome}`).sort()).toEqual(['hand:allowed', 'read:denied']);
    expect(page.json.refusalsKept.files).toBe(1);
  });
});

describe('the owner\'s routes and an assistant\'s calls through the gateway', () => {
  function app() {
    const h = testApp(); void h.ctx.rooms.stop();
    const page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const gateway = { 'x-agentic-os-mcp-delivery': deliveryKey(h.config.dataDir) };
    return { ...h, page, gateway };
  }
  it('setting a level needs the page key, the app\'s Origin and this start\'s approval token; each change is in the history', async () => {
    const h = app();
    for (const headers of [{}, { origin: ORIGIN }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }, { origin: 'http://evil.example', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }, { ...h.page, cookie: '' }]) {
      expect((await call(h.app, 'POST', '/api/trust/connections/assistant', { clientId: 'nova', level: 'off' }, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/trust/connections/mcp-reads', { id: 'mcp:claude:github', tools: ['search'] }, headers)).status).toBe(403);
    }
    expect(h.ctx.trust.connections.levels()).toEqual({});
    const set = await call(h.app, 'POST', '/api/trust/connections/assistant', { clientId: 'nova', level: 'read' }, h.page);
    expect(set.status).toBe(200);
    expect(set.json.assistants.nova).toMatchObject({ level: 'read', setBy: { kind: 'user' } });
    expect((await call(h.app, 'POST', '/api/trust/connections/mcp-reads', { id: 'mcp:claude:github', tools: ['search'] }, h.page)).status).toBe(200);
    expect((await call(h.app, 'GET', '/api/trust/grants')).json.connections).toMatchObject({ assistants: { nova: { level: 'read' } }, reads: { 'mcp:claude:github': { tools: ['search'] } } });
    expect(h.ctx.store.readEvents({ entityType: 'preference' }).filter((e) => e.type.startsWith('trust.connection.')).map((e) => [e.type, e.summary, e.actor])).toEqual([['trust.connection.assistant', 'nova: Read and act → Read.', { kind: 'user', name: 'You' }], ['trust.connection.reads', 'mcp:claude:github: tools marked as reading search.', { kind: 'user', name: 'You' }]]);
    // nothing of the gateway's reaches these, and no gateway route sets a level
    expect(h.app.routes.some((r) => r.path.startsWith(GATEWAY_ROUTES) && /trust|connection/.test(r.path))).toBe(false);
  });

  it('an assistant held to reading has its tools that act refused, recorded, and nothing done; Off refuses its reads too', async () => {
    const h = app();
    const send = (from: string) => call(h.app, 'POST', '/api/platform/mcp/messages', { from, teamId: 'a'.repeat(32), text: 'hello', requestId: 'req-00000001' }, h.gateway);
    // as its key allows: the call goes on to the route itself (there is no such team)
    expect((await send('nova')).status).toBe(404);
    h.ctx.trust.setAssistantLevel(USER, 'nova', 'read');
    const refused = await send('nova');
    expect(refused).toMatchObject({ status: 403, json: { code: 'TURNED_OFF', error: expect.stringMatching(/holds this assistant to reading.*Nothing was sent, started or read/) } });
    // another assistant is not touched by nova's level
    expect((await send('orion')).status).toBe(404);
    const record = h.ctx.trust.connectionRecords({ for: 'external:nova' }).records;
    expect(record[0]).toMatchObject({ kind: 'connection', action: 'act', outcome: 'denied', code: 'TURNED_OFF', via: { kind: 'gateway', tool: 'send_message', ref: 'req-00000001' }, connections: [{ id: 'assistant:nova', level: 'read', basis: 'owner-level' }] });
    // the vault's record is not mixed with these
    expect(h.ctx.trust.audit.read().records).toEqual([]);
    // a gateway read names its assistant: read is allowed at Read, refused at Off; a read naming no one goes on as before
    const read = (client?: string) => call(h.app, 'GET', '/api/agents', undefined, { cookie: '', ...h.gateway, ...(client ? { 'x-agentic-os-mcp-client': client, 'x-agentic-os-mcp-tool': 'list_agents' } : {}) });
    expect((await read('nova')).status).toBe(200);
    h.ctx.trust.setAssistantLevel(USER, 'nova', 'off');
    expect(await read('nova')).toMatchObject({ status: 403, json: { code: 'TURNED_OFF' } });
    expect((await read('orion')).status).toBe(200);
    expect((await read()).status).toBe(200);
    expect((await read('Bad Name')).status).toBe(403);
    // its note reads are refused as an ordinary answer, before the vault is asked
    const notes = await call(h.app, 'POST', '/api/platform/mcp/vault/search', { from: 'nova', requestId: 'req-00000002', query: 'plan' }, h.gateway);
    expect(notes.status).toBe(200);
    expect(notes.json).toMatchObject({ ok: false });
    // workspace proposals act; and a refusal says so plainly
    const proposed = await call(h.app, 'POST', '/api/platform/mcp/workspace-proposals', { from: 'nova', proposal: { name: 'x', reason: 'y', layout: { panel: 'notes' } } }, h.gateway);
    expect(proposed).toMatchObject({ status: 403, json: { code: 'TURNED_OFF' } });
    // back to as its key allows: nothing of the level is left
    h.ctx.trust.setAssistantLevel(USER, 'nova', 'act');
    expect((await read('nova')).status).toBe(200);
  });
});

// ---------------------------------------------------------------- every runtime alike

type Runtime = { name: string; provider: Backend; localRuntime?: LocalRuntime };
const RUNTIMES: Runtime[] = [
  ...(Object.keys(RUNTIME_NAME) as Backend[]).filter((b) => b !== 'local' && b !== 'cursor').map((b) => ({ name: b, provider: b })),
  ...LOCAL_RUNTIMES.map((r) => ({ name: `local:${r}`, provider: 'local' as const, localRuntime: r })),
];
const OPENCODE_MODEL = 'lattice-local-fixture/model';
const MODEL: Record<string, string> = { claude: 'claude-fixture', codex: 'codex-fixture', antigravity: 'gemini-fixture-high', grok: 'grok-4.6', cursor: 'cursor-fixture', opencode: OPENCODE_MODEL, 'local:strata': 'strata:fixture', 'local:hermes': 'hermes:default' };
/** The mode each runtime is walked in: the one where it is handed the most (Standard Local, Strata's too since 2026-11-11;
 * its Project Restricted, handed none, is checked beside it). */
const ACCESS: Record<string, AccessMode> = { claude: 'standard', codex: 'standard', antigravity: 'standard', grok: 'standard', cursor: 'standard', opencode: 'standard', 'local:strata': 'standard', 'local:hermes': 'standard' };
/**
 * How each runtime is handed named MCP servers, as the table in docs/TRUST-MODEL.md section 15 says: 'none', or Read held
 * ('held') or refused (with the reason), the contract a server at Read and act stamps, and, for Local · Hermes (2026-11-11),
 * the configuration whose server it is handed (the record names that one) and the definitions in its turn. Local · Strata
 * (2026-11-11, Agentic OS its MCP client) stamps 9 at every level (readContract, everyContract) and is told the reading tools
 * of a server it acts through too (marks). A runtime with no row here fails the walk by name.
 */
type McpRow = 'none' | { read: 'held' | RegExp; contract: number; readContract?: number; everyContract?: number; marks?: boolean; from?: Backend; definitions?: boolean; remote?: RegExp };
const MCP_ROWS: Record<string, McpRow> = {
  claude: { read: 'held', contract: 4, definitions: true },
  codex: { read: 'held', contract: 4 },
  antigravity: { read: 'held', contract: 4 },
  // Grok and Cursor (2026-11-20): handed the servers of the three configurations they name, read and act, as Local · Hermes
  grok: { read: /^Grok gets the server directly, so the app only sees a tool call when Grok asks/, contract: 4, from: 'claude', definitions: true, remote: /Grok is handed remote \(http\) only if its ACP answer declares that transport/ },
  opencode: { read: /^OpenCode can use an MCP server you name, but it doesn't tell the app which of the server's tools it calls/, contract: 4, from: 'claude', definitions: true, remote: /OpenCode is handed remote \(http\) only if its ACP answer declares that transport/ },
  'local:strata': { read: 'held', contract: 9, readContract: 9, everyContract: 9, marks: true, definitions: true },
  'local:hermes': { read: /^Hermes gets the server directly, so the app only sees a tool call when Hermes asks/, contract: 10, from: 'claude', definitions: true, remote: /Local · Hermes is handed remote \(http\) only if its ACP answer declares that transport/ },
};

/** The runtimes' own MCP configurations, as a stand-in: three servers each, one of them remote, and nothing secret. Grok's
 * own config.toml (read only for the look at its local servers before a turn, grokMcpServers) is named too, with none:
 * a source left out falls back to the PC's real file (mcp-servers.ts, `sources.grok ?? grokConfigFile()`). */
function mcpSources(root: string) {
  const claude = path.join(root, '.claude.json'), codex = path.join(root, 'config.toml'), antigravity = path.join(root, 'mcp_config.json'), grok = path.join(root, 'grok-config.toml');
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { github: { type: 'stdio', command: 'github-mcp.exe' }, docs: { type: 'stdio', command: 'docs-mcp.exe' }, remote: { type: 'http', url: 'https://mcp.example.com/mcp' } } }));
  fs.writeFileSync(codex, ['[mcp_servers.github]', 'command = "github-mcp.exe"', '[mcp_servers.docs]', 'command = "docs-mcp.exe"', '[mcp_servers.remote]', 'url = "https://mcp.example.com/mcp"'].join('\n'));
  fs.writeFileSync(antigravity, JSON.stringify({ mcpServers: { github: { command: 'github-mcp.exe' }, docs: { command: 'docs-mcp.exe' }, remote: { serverUrl: 'https://mcp.example.com/mcp' } } }));
  fs.writeFileSync(grok, '');
  return { claude, codex, antigravity, grok };
}
/** Every MCP source a ManagedSessions reads, named as files under `root` that are not there (each lists none), with the ones
 * given in place: a source left out falls back to the PC's real Gemini or Grok file (mcp-servers.ts). */
const missingSources = (root: string, given: Partial<Record<'claude' | 'codex' | 'antigravity' | 'grok', string>>) => ({ claude: path.join(root, 'none.json'), codex: path.join(root, 'none.toml'), antigravity: path.join(root, 'none-mcp_config.json'), grok: path.join(root, 'none-grok.toml'), ...given });

function walk() {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.local = { ...(h.config.local ?? {}), endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:9/v1', healthPath: '/v1/models', startTimeoutSec: 30 }] };
  const specs: RuntimeSpec[] = [];
  const stand = (provider: Backend): RuntimeAdapter => ({ id: `stand-in-${provider}`, start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    specs.push(s);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    sink.process?.({ pid: 700645, createdAt: '133700000000000645', executable: 'C:\\synthetic\\runtime.exe' });
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
    // follows waits for that submission
    const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
    setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
    return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
  } });
  const adapters = Object.fromEntries((Object.keys(RUNTIME_NAME) as Backend[]).map((b) => [b, stand(b)]));
  const sources = mcpSources(path.join(h.root));
  // turn tools as the app has them (no tools of the app's here): the bridge a Hermes conversation is kept on once it was
  // handed a server (review of 2026-11-11)
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters, trust: h.ctx.trust, mcpSources: sources, checkWriter: async () => undefined, turnTools: { registry: new TurnToolRegistry() } });
  cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
  const turn = async (id: string) => { const n = specs.length; await managed.send(id, { idempotencyKey: randomUUID(), text: 'Go.' }); await waitFor(() => (specs.length === n + 1 && managed.get(id).execution === 'finished') || undefined, 10_000); return specs[n]!; };
  const networkFor = (r: Runtime) => { const o = permissionOptions(r.provider, ACCESS[r.name]!).network; return (o.find((c) => c.available && c.value === 'on') ?? o.find((c) => c.available))?.value; };
  const make = (r: Runtime, config: Partial<ManagedConfig> = {}) => { const net = networkFor(r); return managed.create({ provider: r.provider, title: `${r.name} agent`, idempotencyKey: randomUUID(), config: { model: MODEL[r.name]!, policy: 'workspace', trustRuntime: true, access: ACCESS[r.name], ...(net && net !== 'off' ? { network: net } : {}), ...(r.provider === 'opencode' ? { localEndpoint: 'fixture' } : {}), ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}), ...config } as ManagedConfig }); };
  return { ...h, managed, specs, turn, make };
}

/**
 * The limit for one runtime's walk. Measured on 2026-12-02 (instrumented copy, quiet PC): a runtime's walk takes 6.8 to
 * 8.6 s, about six real turns of about 1.2 s each (two git looks at the agent's scratch repository, before and after the
 * turn, about 0.5 s each) and four agents made (a scratch repository each, about 0.15 s); all seven, 54.7 s. The same walk
 * took 64.7 to 79.7 s in by-name runs of this file and more than 90 s in the full gate of 8cc8e590 (cut off at its limit):
 * at least 1.65 times. 40 s is 4.6 times the slowest runtime, about 2.8 times that slowdown, and well under the old 90 s
 * that covered all seven at once.
 */
const RUNTIME_WALK_MS = 40_000;
/** A walk with the tools the owner marked as reading, for each configuration's github. */
function markedWalk() {
  const w = walk();
  for (const runtime of ['claude', 'codex', 'antigravity']) w.ctx.trust.setMcpReads(USER, mcpConnectionId(runtime, 'github'), ['search_issues', 'get_issue']);
  return w;
}

describe('every runtime alike: each level through the real services, with a stand-in for each runtime', () => {
  it('the table: every runtime has its row, and exactly the runtimes whose row hands servers take named servers', () => {
    const seen: Record<string, boolean> = {};
    for (const r of RUNTIMES) {
      expect(MCP_ROWS[r.name], `${r.name}: every runtime needs a row in MCP_ROWS (docs/TRUST-MODEL.md section 15)`).toBeDefined();
      seen[r.name] = takesNamedMcp(r.provider, ACCESS[r.name]!, r.localRuntime);
    }
    expect(Object.entries(seen).filter(([, takes]) => takes).map(([name]) => name).sort()).toEqual(Object.entries(MCP_ROWS).filter(([, row]) => row !== 'none').map(([name]) => name).sort());
  });

  // one test per runtime (2026-12-02): the walk of all seven in one test was the sum of about forty real turns under one limit
  it.each(RUNTIMES.map((r) => [r.name, r] as const))('walks %s: where named servers are handed, each level reaches the turn as decided and is recorded; elsewhere the level is refused with the reason', async (_name, r) => {
    const w = markedWalk();
    { // the body the walk of all seven ran for each runtime, unchanged but for its `continue`
      // a runtime added later is walked here without anyone listing it, and fails by name until it has its row
      const row = MCP_ROWS[r.name];
      expect(row, `${r.name}: every runtime needs a row in MCP_ROWS (docs/TRUST-MODEL.md section 15)`).toBeDefined();
      const takes = takesNamedMcp(r.provider, ACCESS[r.name]!, r.localRuntime);
      // Strata is handed none in Project Restricted (it starts no server program there): Local is keyed on its sub-runtime
      if (r.localRuntime === 'strata') expect(takesNamedMcp('local', 'restricted', 'strata'), 'local:strata in Project Restricted').toBe(false);
      expect(takes, `${r.name}: takesNamedMcp against its row`).toBe(row !== 'none');
      if (row === 'none') {
        // a runtime handed no named server refuses every level but Off, in its own words, and starts with none
        for (const config of [{ mcp: ['github'] }, { mcpRead: ['github'] }, { mcp: [MCP_EVERY] }]) expect(() => w.make(r, config), `${r.name} ${JSON.stringify(config)}`).toThrow(/MCP|no MCP servers/);
        const plain = await w.turn(w.make(r).id);
        expect(plain.config.mcp, r.name).toBeUndefined();
        expect(plain.mcpReadTools, r.name).toBeUndefined();
        return;
      }
      // the server it is handed is the one its row names (Local · Hermes: Claude's, the first of the three that lists it)
      const idOf = (name: string) => mcpConnectionId(row.from ?? r.provider, name);
      const off = await w.turn(w.make(r).id);
      expect(off.config.mcp, `${r.name} off`).toBeUndefined();
      expect(off.config.mcpRead, `${r.name} off`).toBeUndefined();
      expect(off.mcpReadTools, `${r.name} off`).toBeUndefined();
      expect(off.mcpServers, `${r.name} off`).toBeUndefined();
      if (row.read === 'held') {
        const reader = w.make(r, { mcpRead: ['github'] });
        expect(reader.config.accessContract, r.name).toBe(row.readContract ?? 7);
        const read = await w.turn(reader.id);
        expect(read.config.mcpRead, `${r.name} read`).toEqual(['github']);
        expect(read.config.mcp, `${r.name} read`).toBeUndefined();
        expect(read.mcpReadTools, `${r.name} read`).toEqual({ github: ['get_issue', 'search_issues'] });
        // what each turn was handed is in the trust model's record, with the level, for that agent
        const handed = w.ctx.trust.audit.readConnections({ for: `agent:${reader.id}` }).records;
        expect(handed[0], r.name).toMatchObject({ kind: 'connection', action: 'hand', outcome: 'allowed', via: { kind: 'turn', ref: read.actionId }, connections: [{ id: idOf('github'), level: 'read', basis: 'own-permissions', tools: ['get_issue', 'search_issues'] }] });
      } else {
        // Read cannot be held: refused with the reason, nothing made
        expect(() => w.make(r, { mcpRead: ['github'] }), `${r.name} read`).toThrow(row.read);
      }
      const actor = w.make(r, { mcp: ['github'] });
      expect(actor.config.accessContract, r.name).toBe(row.contract);
      const act = await w.turn(actor.id);
      expect(act.config.mcp, `${r.name} act`).toEqual(['github']);
      // Local · Strata is told the reading tools of a server it acts through too: its tools that act ask first unless it is
      // Trusted, and a reviewer is offered only those (local-mcp.ts)
      expect(act.mcpReadTools, `${r.name} act`).toEqual(row.marks ? { github: ['get_issue', 'search_issues'] } : undefined);
      if (row.definitions) expect(act.mcpServers, `${r.name} act`).toEqual({ github: { type: 'stdio', command: 'github-mcp.exe' } });
      expect(w.ctx.trust.audit.readConnections({ for: `agent:${actor.id}` }).records[0], r.name).toMatchObject({ action: 'hand', via: { ref: act.actionId }, connections: [{ id: idOf('github'), level: 'act', basis: 'own-permissions' }] });
      // a turn handed the same as the last recorded adds nothing: the record reads from that turn on
      await w.turn(actor.id);
      expect(w.ctx.trust.audit.readConnections({ for: `agent:${actor.id}` }).records, r.name).toHaveLength(1);
      // every server: read out of its runtime's configuration at the turn (Hermes: the three configurations, each name once);
      // the remote one only with the network On
      const every = w.make(r, { mcp: [MCP_EVERY] });
      expect(every.config.accessContract, `${r.name} every`).toBe(row.everyContract ?? (row.contract === 10 ? 10 : 7));
      const all = await w.turn(every.id);
      const on = w.managed.get(all.osId).config.network === 'on';
      expect(all.config.mcp, `${r.name} every`).toEqual(on ? ['docs', 'github', 'remote'] : ['docs', 'github']);
      if (row.from) expect(all.mcpServers, `${r.name} every`).toEqual({ docs: { type: 'stdio', command: 'docs-mcp.exe' }, github: { type: 'stdio', command: 'github-mcp.exe' }, remote: { type: 'http', url: 'https://mcp.example.com/mcp' } });
      if (row.from) expect(w.ctx.trust.audit.readConnections({ for: `agent:${every.id}` }).records[0], `${r.name} every`).toMatchObject({ connections: ['docs', 'github', 'remote'].map((n) => ({ id: idOf(n), level: 'act' })), reason: expect.stringMatching(row.remote!) });
      // a level taken back holds from the next turn: off, nothing handed and nothing recorded for it
      w.managed.configure(actor.id, w.managed.get(actor.id).configVersion, { ...w.managed.get(actor.id).config, mcp: undefined } as ManagedConfig);
      const after = await w.turn(actor.id);
      expect(after.config.mcp, `${r.name} taken back`).toBeUndefined();
      expect(after.mcpServers, `${r.name} taken back`).toBeUndefined();
      // a Hermes conversation that was handed one keeps the tool bridge alone, so the list it is sent is never empty (Hermes
      // keeps a resumed conversation's servers on an empty one); every other runtime is handed none, as before
      expect(after.toolBridge?.name, `${r.name} taken back`).toBe(r.localRuntime === 'hermes' ? 'agentic_os_tools' : undefined);
      // and the record says the hand-over ended, from that turn on
      expect(w.ctx.trust.audit.readConnections({ for: `agent:${actor.id}` }).records[0], r.name).toMatchObject({ action: 'hand', via: { ref: after.actionId }, connections: [] });
    }
  }, RUNTIME_WALK_MS);

  it('a runtime that cannot hold a server to reading is refused Read, in the same service', () => {
    const w = walk();
    const codex = RUNTIMES.find((r) => r.name === 'codex')!, gemini = RUNTIMES.find((r) => r.name === 'antigravity')!;
    expect(() => w.make(codex, { approvals: 'trusted', mcpRead: ['github'] })).toThrow(/Trusted Codex runs your own Codex setup/);
    expect(() => w.make(gemini, { approvals: 'trusted', mcpRead: ['github'] })).toThrow(/Trusted says yes to everything/);
    expect(w.make(codex, { approvals: 'trusted', mcp: ['github'] }).config.mcp).toEqual(['github']);
    // and an Orchestrator's change can never reach a server's level (teams.ts beyondEnvelope names it the user's)
    expect(w.make(codex, { mcpRead: ['github'] }).config.mcpRead).toEqual(['github']);
  });

  it('enforced where the app runs the check: Claude refuses a tool not marked as reading; Gemini allows only those by rule', () => {
    const spec = (over: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: 'o', actionId: 'a', cwd: tmpDir(), text: 't', config: { model: 'm', policy: 'workspace', trustRuntime: true, approvals: 'trusted', mcp: ['github'], mcpRead: ['docs'], accessContract: 7 }, mcpReadTools: { docs: ['read_page'] }, ...over });
    expect(claudeToolAllowed(spec(), 'mcp__github__create_issue', {})).toBeUndefined();
    expect(claudeToolAllowed(spec(), 'mcp__docs__read_page', {})).toBeUndefined();
    expect(claudeToolAllowed(spec(), 'mcp__docs__write_page', {})).toMatch(/docs is held to reading for this agent, and write_page is not one of the tools you marked as reading/);
    expect(claudeAutoAllowed(spec(), 'mcp__docs__write_page', {})).toBe(false);
    expect(claudeAutoAllowed(spec(), 'mcp__docs__read_page', {})).toBe(true);
    // with nothing marked, none of its tools runs
    expect(claudeToolAllowed(spec({ mcpReadTools: { docs: [] } }), 'mcp__docs__read_page', {})).toMatch(/held to reading/);
    const root = tmpDir(), paths = { settings: path.join(root, 'settings.json') } as never;
    const s = nebulaSessionSettings(paths, { mcp: ['github'], mcpRead: { docs: ['read_page'], wiki: [] }, knownServers: ['github', 'docs', 'wiki', 'other'] });
    expect(s.allow).toEqual(expect.arrayContaining(['mcp(github/*)', 'mcp(docs/read_page)']));
    expect(s.allow).not.toContain('mcp(docs/*)');
    expect(s.deny).toEqual(expect.arrayContaining(['mcp(wiki/*)', 'mcp(other/*)']));
    expect(s.deny).not.toContain('mcp(docs/*)');
    expect(s.deny).not.toContain('mcp(*)');
    // only a server held to reading, with nothing else named: the others are still denied by name, never all at once
    const only = nebulaSessionSettings(paths, { mcp: [], mcpRead: { docs: ['read_page'] }, knownServers: ['github', 'docs'] });
    expect(only.deny).toEqual(expect.arrayContaining(['mcp(github/*)']));
    expect(only.deny).not.toContain('mcp(*)');
  });

  it('Codex switches on only the tools marked as reading, and keeps a server with none marked off (fixture runtime)', async () => {
    const root = tmpDir('aos-ca-codex-'), home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', 'user-mcp')], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
    const adapter = new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' });
    const sink: RuntimeSink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r) => { void r.respond({ decision: 'deny' }); } };
    const run = async (config: Partial<ManagedConfig>, mcpReadTools?: Record<string, string[]>) => {
      const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, ...config } as ManagedConfig, ...(mcpReadTools ? { mcpReadTools } : {}) }, sink);
      const result = await handle.done; await handle.close();
      const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.method === 'thread/start');
      return { result, servers: calls.at(-1).params.config.mcp_servers };
    };
    const read = await run({ mcpRead: ['maya'], accessContract: 7 }, { maya: ['inspect_scene'] });
    expect(read.result).toMatchObject({ state: 'finished' });
    expect(read.servers).toEqual({ blender: { enabled: false }, maya: { enabled: true, enabled_tools: ['inspect_scene'] } });
    const none = await run({ mcpRead: ['maya'], accessContract: 7 }, { maya: [] });
    expect(none.servers).toEqual({ blender: { enabled: false }, maya: { enabled: false } });
    const act = await run({ mcp: ['maya'], accessContract: 4 });
    expect(act.servers).toEqual({ blender: { enabled: false }, maya: { enabled: true } });
  }, 60_000);
});

describe('skills: on or off per agent, decided by the trust model and recorded', () => {
  it('a Claude agent with Your skills on is handed the skills on for it, as the registry has them; one without the tool group gets none', () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const home = path.join(h.config.dataDir, 'stand-in-tools', 'claude', 'skills');
    for (const name of ['plain', 'writer']) { fs.mkdirSync(path.join(home, name), { recursive: true }); fs.writeFileSync(path.join(home, name, 'SKILL.md'), `---\nname: ${name}\n---\nShort.\n`); }
    const narrow = (h.ctx.agents.managed as unknown as { deps: { userSkills: (s: unknown, a: unknown) => (names: string[]) => string[] } }).deps.userSkills;
    const session = (grants: string[]) => ({ id: 'b'.repeat(32), provider: 'claude', config: { model: 'm', policy: 'workspace', trustRuntime: true, grants } });
    expect(narrow(session(['skills']), { id: 'act-1' })(['plain', 'writer'])).toEqual(['plain', 'writer']);
    expect(h.ctx.trust.connectionFor(session(['skills']) as never, { id: 'skill:claude:user:writer', of: 'skill' })).toMatchObject({ level: 'act', basis: 'own-permissions' });
    expect(h.ctx.trust.connectionFor(session([]) as never, { id: 'skill:claude:user:writer', of: 'skill' }).level).toBe('off');
    // narrowed to one team: off for this agent's own turn, on for a turn of that team, exactly as the registry says
    h.ctx.connections.add({ ...h.ctx.skills.discover().find((x) => x.id === 'skill:claude:user:writer')!.manifest }, 'test', { on: true, scope: { everyone: false, agents: [], teams: ['t'.repeat(32)], projects: [] } });
    expect(narrow(session(['skills']), { id: 'act-2' })(['plain', 'writer'])).toEqual(['plain']);
    expect(narrow(session(['skills']), { id: 'act-3', scope: { teamId: 't'.repeat(32) } })(['plain', 'writer'])).toEqual(['plain', 'writer']);
    const handed = h.ctx.trust.audit.readConnections({ for: `agent:${'b'.repeat(32)}` }).records;
    expect(handed.map((r) => [r.via.ref, r.connections.map((c) => c.id)])).toEqual([['act-3', ['skill:claude:user:plain', 'skill:claude:user:writer']], ['act-2', ['skill:claude:user:plain']], ['act-1', ['skill:claude:user:plain', 'skill:claude:user:writer']]]);
    // the same again adds nothing
    narrow(session(['skills']), { id: 'act-4', scope: { teamId: 't'.repeat(32) } })(['plain', 'writer']);
    expect(h.ctx.trust.audit.readConnections({ for: `agent:${'b'.repeat(32)}` }).records).toHaveLength(3);
  });
});

// ---------------------------------------------------------------- the review's findings (4b.5, 2026-11-11)

describe('after the review: what it found, each held by a test', () => {
  /** A Claude stand-in that narrows (and so records) its skills synchronously inside start(), as claude.ts does. */
  function handOverWalk() {
    const h = testApp(); void h.ctx.rooms.stop();
    const userSkills = (h.ctx.agents.managed as unknown as { deps: { userSkills: unknown } }).deps.userSkills as never;
    const claudeJson = path.join(h.root, 'stand-in-claude.json');
    fs.writeFileSync(claudeJson, JSON.stringify({ mcpServers: { github: { type: 'stdio', command: 'github-mcp.exe' } } }));
    let started = 0;
    const stand: RuntimeAdapter = { id: 'stand-in-claude', start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      s.userSkills?.(['plain']);
      started++;
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
      sink.process?.({ pid: 700645, createdAt: '133700000000000645', executable: 'C:\\synthetic\\runtime.exe' });
      // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
      // follows waits for that submission
      const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
      setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
      return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
    } };
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: stand } as never, trust: h.ctx.trust, userSkills, mcpSources: missingSources(h.root, { claude: claudeJson }), checkWriter: async () => undefined });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const net = permissionOptions('claude', 'standard').network.find((c) => c.available && c.value === 'on')?.value;
    const make = (extra: Partial<ManagedConfig>) => managed.create({ provider: 'claude', title: 'hand-over', idempotencyKey: randomUUID(), config: { model: 'claude-fixture', policy: 'workspace', trustRuntime: true, access: 'standard', ...(net ? { network: net } : {}), ...extra } as ManagedConfig });
    const outcome = async (id: string) => {
      await managed.send(id, { idempotencyKey: randomUUID(), text: 'Go.' }).catch(() => undefined);
      await waitFor(() => (['failed', 'unknown', 'finished'].includes(managed.get(id).execution) || undefined), 10_000);
      const s = managed.get(id), action = (managed as unknown as { state: { actions: Array<{ sessionId: string; delivery: string; error?: string }> } }).state.actions.filter((a) => a.sessionId === id).at(-1)!, custody = managed.custody.get(id);
      return { execution: s.execution, active: s.activeAction, delivery: action.delivery, error: action.error ?? '', custody: custody?.state };
    };
    return { h, make, outcome, started: () => started };
  }

  it('must-fix 1: a hand-over that cannot be recorded ends the turn as not started, for skills as for MCP servers, saying in words what could not be written', async () => {
    const w = handOverWalk();
    const skills = w.make({ grants: ['skills'] }), mcp = w.make({ mcp: ['github'] });
    // the record cannot be written: a folder stands where its file should be
    fs.mkdirSync(w.h.ctx.trust.audit.file, { recursive: true });
    for (const [label, id] of [['MCP servers', mcp.id], ['skills', skills.id]] as const) {
      const r = await w.outcome(id);
      expect(r.execution, label).toBe('failed');
      expect(r.active, label).toBeFalsy();
      expect(r.delivery, label).toBe('failed');
      // custody released (or never reserved, for the MCP hand-over the service records before it): nothing to recover
      expect(r.custody === undefined || ['released', 'attested'].includes(r.custody), `${label} custody ${r.custody}`).toBe(true);
      expect(r.error, label).toMatch(/could not be written \(a folder stands where its file should be\), so nothing was handed over\. Nothing was started\./);
      expect(r.error, label).not.toMatch(/EISDIR/);
    }
    // the stand-in never went past the skills' narrowing
    expect(w.started()).toBe(0);
  }, 60_000);

  it('must-fix 2: a Gemini server held to reading is refused for a turn while one of the owner\'s own agy allow rules reaches its other tools', () => {
    const marked = ['get_issue', 'search_issues'];
    for (const rule of ['mcp(*)', 'mcp(github/*)', 'mcp(github/delete_repo)', 'mcp(github)', 'mcp(git*)', '*', 'mcp(github/get_*)', 'mcp( github / * )', 'mcp(*/delete_repo)', 'm*(*)', 'mcp(GitHub/*)', 'mcp(github/?et_issue)']) expect(allowReachesBeyond(rule, 'github', marked), rule).toBe(true);
    for (const rule of ['mcp(github/get_issue)', 'mcp(github/search_issues)', 'mcp(docs/*)', 'mcp(gitlab/*)', 'mcp(githubx/*)', 'command(*)', 'read_url(*)', 'mcp()']) expect(allowReachesBeyond(rule, 'github', marked), rule).toBe(false);
    const root = tmpDir(), settings = path.join(root, 'settings.json'), paths = { settings, customization: root };
    const write = (allow: string[]) => fs.writeFileSync(settings, JSON.stringify({ permissions: { allow, deny: [] } }));
    // the review's probe: the owner's file allows the whole server
    write(['mcp(github/*)']);
    expect(() => nebulaSessionSettings(paths, { mcp: [], mcpRead: { github: ['get_issue'] }, knownServers: ['github'] })).toThrow(/Your agy settings allow mcp\(github\/\*\), which lets github's other tools run, so Gemini cannot hold github to reading: remove that rule from .*settings\.json, or choose Read and act or Off for github\./);
    // a rule naming only a marked tool, a server at Read and act, or a server at Read with nothing marked (denied by name) is fine
    write(['mcp(github/get_issue)', 'command(git)']);
    expect(nebulaSessionSettings(paths, { mcp: [], mcpRead: { github: ['get_issue'] }, knownServers: ['github'] }).allow).toContain('mcp(github/get_issue)');
    write(['mcp(github/*)']);
    expect(nebulaSessionSettings(paths, { mcp: ['github'], knownServers: ['github'] }).allow).toContain('mcp(github/*)');
    // nothing marked and nothing else named: every server denied at once (deny beats his allow rule)
    expect(nebulaSessionSettings(paths, { mcp: [], mcpRead: { github: [] }, knownServers: ['github'] }).deny).toContain('mcp(*)');
    expect(nebulaSessionSettings(paths, { mcp: ['docs'], mcpRead: { github: [] }, knownServers: ['github', 'docs'] }).deny).toContain('mcp(github/*)');
    // through the adapter: the turn is refused as not started, in its own words, before anything runs
    fs.writeFileSync(path.join(root, 'mcp_config.json'), JSON.stringify({ mcpServers: { github: { command: 'github-mcp.exe' } } }));
    const adapter = new AntigravityManagedAdapter({ path: process.execPath, prefixArgs: [path.join(root, 'never-run.cjs')], needsShell: false }, paths, { ...process.env });
    const sink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: () => undefined } as unknown as RuntimeSink;
    const spec: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'go', config: { model: 'gemini-fixture-high', policy: 'workspace', trustRuntime: true, access: 'standard', network: 'on', mcpRead: ['github'], accessContract: 7 }, mcpReadTools: { github: ['get_issue'] } };
    let refused: unknown;
    try { adapter.start(spec, sink); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(RuntimeNotStarted);
    expect((refused as RuntimeNotStarted).code).toBe('FORBIDDEN');
    expect((refused as Error).message).toMatch(/^Your agy settings allow mcp\(github\/\*\), which lets github's other tools run.*Nothing was sent\.$/);
    expect(NEBULA_DENY).toContain('mcp(*)');
  });

  it('must-fix 3: Connections counts a Trusted Codex as a read-and-act user of every Codex server, whatever it names', () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const toml = path.join(h.root, 'stand-in-codex.toml');
    fs.writeFileSync(toml, ['[mcp_servers.github]', 'command = "github-mcp.exe"', '[mcp_servers.docs]', 'command = "docs-mcp.exe"'].join('\n'));
    const stand: RuntimeAdapter = { id: 'stand-in', start() { throw new Error('not started here'); } };
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { codex: stand } as never, trust: h.ctx.trust, mcpSources: missingSources(h.root, { codex: toml }), checkWriter: async () => undefined });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const codex = (title: string, extra: Partial<ManagedConfig>) => managed.create({ provider: 'codex', title, idempotencyKey: randomUUID(), config: { model: 'codex-fixture', policy: 'workspace', trustRuntime: true, access: 'standard', network: 'on', ...extra } as ManagedConfig });
    const open = codex('Trusted Codex', { approvals: 'trusted' }), naming = codex('Trusted Codex naming github', { approvals: 'trusted', mcp: ['github'] }), plain = codex('Codex', {});
    (h.ctx.agents as unknown as { managed: unknown }).managed = managed;
    const rows = mcpGroup(h.ctx).servers.filter((s) => s.runtime === 'codex');
    expect(rows.map((s) => s.name).sort()).toEqual(['docs', 'github']);
    for (const row of rows) {
      // never read as off for every agent while such an agent can call it
      expect(row.users.length, row.name).toBeGreaterThan(0);
      const users = Object.fromEntries(row.users.map((u) => [u.id, u]));
      expect(users[open.id], row.name).toMatchObject({ level: 'act', applies: true, note: 'A Trusted Codex runs your own Codex setup: every server of yours, whatever is named.' });
      expect(users[naming.id], row.name).toMatchObject({ level: 'act', applies: true });
      expect(row.users.filter((u) => u.id === naming.id), row.name).toHaveLength(1);
      expect(users[plain.id], row.name).toBeUndefined();
    }
  });

  it('must-fix 4 and 5, and the wording notes: what the owner is told is what the code does', () => {
    // an Off assistant is sent no event notice since S9 (2026-11-20), its subscriptions kept, and is told so
    expect(connectionWords('assistant', 'off')).toMatch(/stops telling it which conversations have new messages \(it never gets their text\), until you choose another level\. What it follows is kept and picks up again when you do/);
    expect(LEVEL_NOTE).toMatch(/Off refuses every call it makes and every event notice it would be sent/);
    // a Trusted Gemini's missing Read is the app's limit, said as such, in its Permissions and in Connections
    expect(mcpReadProblem('antigravity', { access: 'standard', approvals: 'trusted' })).toMatch(/The app only knows the tools you marked as reading, not the server's other tools, so it can't block them/);
    expect(mcpRuntimeNote('antigravity:trusted')).toMatch(/Lattice Aspect knows only the tools you marked as reading/);
    // Grok's reason; Local · Hermes (2026-11-11) is handed named servers, and its note says how, why Read cannot be held, that
    // Hermes's own servers are its own, and that no real turn has confirmed it
    expect(mcpRuntimeNote('grok')).toMatch(/^Grok gets the servers listed here that its permissions name, to read and act, when a reply starts/);
    expect(mcpRuntimeNote('cursor')).toBe('');
    expect(mcpRuntimeNote('local:hermes')).toMatch(/^Local · Hermes gets the servers listed here that its permissions name, to read and act, when a reply starts: a server that runs as a program always, one reached by a web address only when Hermes says it supports that\. The app can't limit it to reading, because it only sees a tool call when Hermes asks\. Hermes also loads the MCP servers in its own Hermes settings\. The app can't turn those off\. No real reply has confirmed yet/);
    expect(mcpRuntimeNote('local:hermes')).not.toMatch(/hands Hermes none|no MCP server/);
    // Gemini's summary names every server as such, and the ones held to reading (it said "the MCP servers *")
    const gemini = (over: Partial<ManagedConfig>) => describeAccess({ provider: 'antigravity', config: { model: 'm', policy: 'workspace', trustRuntime: true, access: 'standard', network: 'on', accessContract: 7, ...over } as ManagedConfig, cwd: 'C:\\w' }).tools;
    expect(gemini({ mcp: [MCP_EVERY] })).toContain(', every MCP server in your Gemini settings;');
    expect(gemini({ mcp: [MCP_EVERY] })).not.toContain('*');
    expect(gemini({ mcp: ['github'], mcpRead: ['docs'] })).toContain(', the MCP servers github, docs (read only);');
    expect(gemini({ mcpRead: ['docs'] })).toContain(', the MCP server docs (read only);');
    expect(describeAccess({ provider: 'antigravity', config: { model: 'm', policy: 'workspace', trustRuntime: true, access: 'standard', network: 'on', mcpRead: ['docs'], accessContract: 7 } as ManagedConfig, cwd: 'C:\\w' }).mcpDetail).toMatch(/a reply is refused while one of your own Gemini rules would let them run/);
  });
});

// ---------------------------------------------------------------- an existing setup, upgraded

describe('an existing data folder, read by this build, changes nothing', () => {
  /** What this package owns or reads in a data folder: the Connections registry and the trust model's files, by content. */
  const hashes = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const visit = (d: string) => { let entries: fs.Dirent[] = []; try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of entries) { const abs = path.join(d, e.name); if (e.isDirectory()) visit(abs); else out[path.relative(dir, abs)] = createHash('sha256').update(fs.readFileSync(abs)).digest('hex'); } };
    visit(path.join(dir, 'trust'));
    for (const f of ['connections.json']) if (fs.existsSync(path.join(dir, f))) out[f] = createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex');
    return out;
  };
  it('its agents keep the servers they named, read and act; its assistants read and act as their keys allow; nothing is written', async () => {
    // a data folder as the build before 4b.5 leaves it: agents whose permissions name servers (contract 4), a skill on for
    // one agent only, and an assistant whose 4b.3 switch was turned off (which revoked and decided nothing)
    const first = walk();
    const claude = first.make(RUNTIMES[0]!, { mcp: ['github'] });
    const codex = first.make(RUNTIMES.find((r) => r.name === 'codex')!, { mcp: ['docs', 'github'] });
    const plain = first.make(RUNTIMES[0]!);
    for (const s of [claude, codex]) expect(s.config.accessContract).toBe(4);
    const manifest = { schema: 1, kind: 'assistant', name: 'nova', version: 'gateway key', description: '', origin: { type: 'built-in' }, needs: { runtimes: [], tools: ['list_teams', 'send_message'], connectors: [] }, may: { reads: 'nothing', vaultAreas: [], scripts: false, network: true, acts: ['send'] }, assumed: [] };
    fs.writeFileSync(path.join(first.config.dataDir, 'connections.json'), JSON.stringify({ version: 1, records: [{ id: 'assistant:nova', manifest: { ...manifest, id: 'assistant:nova' }, on: false, scope: { everyone: true, agents: [], teams: [], projects: [] }, updatedAt: new Date().toISOString() }], changes: [] }));
    await first.managed.shutdown(); first.managed.detachForQuit(false);
    const before = hashes(first.config.dataDir);
    expect(Object.keys(before).some((f) => f.includes(`trust${path.sep}connections.json`))).toBe(false);

    // this build on the same folder
    const again = testApp({ dataDir: first.config.dataDir }); void again.ctx.rooms.stop();
    const trust = again.ctx.trust, get = (id: string) => again.ctx.agents.managed!.get(id);
    expect(trust.connectionFor(get(claude.id), { id: 'mcp:claude:github', of: 'mcp' })).toMatchObject({ level: 'act', basis: 'own-permissions' });
    expect(trust.connectionFor(get(codex.id), { id: 'mcp:codex:docs', of: 'mcp' }).level).toBe('act');
    expect(trust.connectionFor(get(plain.id), { id: 'mcp:claude:github', of: 'mcp' }).level).toBe('off');
    expect(trust.assistantLevel('nova')).toMatchObject({ level: 'act', basis: 'key' });
    expect(trust.gatewayCall('nova', 'send_message', 'act').allow).toBe(true);
    // reading what is in force, the Connections report and the grants, writes nothing anywhere in the data folder
    expect((await call(again.app, 'GET', '/api/trust/grants')).json.connections).toEqual({ assistants: {}, reads: {} });
    const report = (await call(again.app, 'GET', '/api/connections')).json;
    expect(report.rows.find((r: { id: string }) => r.id === 'assistant:nova')).toMatchObject({ on: true, assistant: { level: 'act', basis: 'key' } });
    expect(hashes(first.config.dataDir)).toEqual(before);
    // and the stored agents are as they were: no contract raised, nothing added or taken
    expect(get(claude.id).config).toEqual(claude.config);
    expect(get(codex.id).config).toEqual(codex.config);
  }, 60_000);
});
