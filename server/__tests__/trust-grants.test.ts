import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tmpDir } from './helpers.js';
import { loadConfig } from '../config.js';
import { TrustService, networkCapable, ownerOf, type TrustDeps } from '../trust/service.js';
import { GrantStore } from '../trust/grants.js';
import { DEFAULT_VAULT_LAYOUT } from '../../shared/vault-areas.js';
import { GRANT_LIMITS, TRUST_SCHEMA_VERSION, type Grant, type GrantInput, type Principal } from '../../shared/trust.js';
import type { ManagedSession } from '../../shared/unified.js';

// The grants the owner gave (upgrade plan 1.0, docs/TRUST-MODEL.md): the store in the app's own state, and the service
// that makes principals and decides with the grants as they stand. Disposable data folders; no vault is read.
const A = 'a'.repeat(32), B = 'b'.repeat(32), C = 'c'.repeat(32), TEAM = 'd'.repeat(32);
const START = Date.parse('2026-11-10T12:00:00.000Z');
const USER: Principal = { kind: 'user' }, DEVICE: Principal = { kind: 'device', id: 'rd0123456789abcdef', name: 'iPad' };
const B_NOTE = '03 - Projects/Project B/plan.md', OTHER_NOTE = '05 - Timeline/2026-11.md';

type Session = Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'>;
const session = (id = A, over: Partial<ManagedSession['config']> = {}, more: Partial<Session> = {}): Session => ({ id, provider: 'claude', projectId: 'proj_a', config: { model: 'm', policy: 'review', trustRuntime: true, ...over }, ...more });

function make(over: Partial<TrustDeps> = {}, dir = tmpDir()) {
  let now = START;
  const changes: Array<{ kind: string; id: string; by: string }> = [];
  const teams = new Map<string, { id: string; role: 'teammate' | 'orchestrator' }>();
  const trust = new TrustService({
    dataDir: dir, layout: DEFAULT_VAULT_LAYOUT, now: () => now,
    projects: () => [{ id: 'proj_a', vaultNotePath: '03 - Projects/Project A.md' }, { id: 'proj_b', vaultNotePath: '03 - Projects/Project B.md' }, { id: 'proj_loose', vaultNotePath: '90 - Archive/Loose.md' }, { id: 'proj_none' }],
    teamOf: (id) => teams.get(id),
    exists: { agent: (id) => [A, B, C].includes(id), project: (id) => id.startsWith('proj_'), team: (id) => id === TEAM },
    onChange: (c) => changes.push({ kind: c.kind, id: c.grant.id, by: c.by.kind }),
    ...over,
  });
  const reads = (who: Principal, note = B_NOTE, tool?: string) => trust.vault({ principal: who, path: note, action: 'read', ...(tool ? { tool } : {}) }).decision.allow;
  return { dir, trust, changes, teams, reads, file: path.join(dir, 'trust', 'grants.json'), tick: (ms: number) => { now += ms; } };
}
const forAgent = (id = A, over: Partial<GrantInput> = {}): GrantInput => ({ subject: { level: 'agent', holder: { kind: 'agent', id } }, scopes: [{ area: 'project', key: 'Project B' }], actions: ['read'], ...over });
const coded = (fn: () => unknown): string | undefined => { try { fn(); } catch (error) { return (error as { code?: string }).code ?? 'NO_CODE'; } return undefined; };

describe('a principal is made by the service, from the app\'s own records', () => {
  it('reads an agent\'s project, team and network from its record', () => {
    const t = make();
    expect(t.trust.agent(session())).toEqual({ kind: 'agent', id: A, runtime: 'claude', projectId: 'proj_a', projectKeys: ['project a'], network: false });
    t.teams.set(A, { id: TEAM, role: 'orchestrator' });
    expect(t.trust.agent(session())).toMatchObject({ team: { id: TEAM, role: 'orchestrator' } });
    // a project whose note is not in a projects folder of the layout, or that has none, has no notes by default
    expect(t.trust.agent(session(B, {}, { projectId: 'proj_loose' }))).toMatchObject({ projectId: 'proj_loose', projectKeys: [] });
    expect(t.trust.agent(session(B, {}, { projectId: 'proj_none' })).projectKeys).toEqual([]);
    expect(t.trust.agent(session(B, {}, { projectId: undefined }))).toEqual({ kind: 'agent', id: B, runtime: 'claude', projectKeys: [], network: false });
    expect(t.trust.agent(session(B, {}, { projectId: 'proj_gone' })).projectKeys).toEqual([]);
  });

  it('counts an agent as on the network unless its runtime is confined and its network is off', () => {
    const online = (provider: ManagedSession['provider'], config: Partial<ManagedSession['config']>) => networkCapable(provider, { model: 'm', policy: 'review', trustRuntime: true, ...config });
    expect(online('claude', {})).toBe(false);
    expect(online('claude', { access: 'restricted', network: 'off' })).toBe(false);
    expect(online('claude', { network: 'ask' })).toBe(true);
    expect(online('claude', { network: 'on' })).toBe(true);
    // Standard Local cannot be kept offline, whatever its network setting says
    expect(online('claude', { access: 'standard', network: 'off' })).toBe(true);
    expect(online('codex', {})).toBe(true);
    expect(online('codex', { access: 'restricted' })).toBe(false);
    expect(online('codex', { access: 'restricted', network: 'on' })).toBe(true);
    expect(online('grok', {})).toBe(true);
    expect(online('cursor', { network: 'off' })).toBe(false);
    expect(online('local', {})).toBe(false);
    expect(online('local', { localRuntime: 'hermes' })).toBe(true);
    // a record that cannot be read counts as on
    expect(networkCapable(undefined, undefined)).toBe(true);
    expect(make().trust.agent(session(A, { network: 'on' })).network).toBe(true);
  });

  it('names an external assistant only by a gateway client id, and the owner only from the listener', () => {
    const t = make();
    expect(t.trust.external('aura')).toEqual({ kind: 'external', id: 'aura' });
    for (const bad of ['Aura', 'a', '', 'aura!', '../x', A.repeat(2)]) expect(coded(() => t.trust.external(bad)), bad).toBe('BAD_REQUEST');
    expect(ownerOf({ door: false })).toEqual({ kind: 'user' });
    expect(ownerOf({ door: true, device: { id: 'rd1', name: 'iPad' } })).toEqual({ kind: 'device', id: 'rd1', name: 'iPad' });
    // through the door without a paired device, and with no listener at all, there is no owner
    expect(ownerOf({ door: true })).toBeUndefined();
    expect(ownerOf(undefined)).toBeUndefined();
  });
});

describe('the layout from data/config.json', () => {
  const configured = (vaultLayout?: unknown) => {
    const root = tmpDir(), dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    if (vaultLayout !== undefined) fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ vaultLayout }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // no vault is named here, and none the environment names is looked at either: only the layout is read
    vi.stubEnv('AGENTIC_OS_VAULT', '');
    try { return { config: loadConfig({ repoRoot: root, dataDir, vaultPath: null, roots: [root] }), warned: warn.mock.calls.map((c) => String(c[0])) }; } finally { warn.mockRestore(); vi.unstubAllEnvs(); }
  };

  it('is today\'s layout when the file names none', () => {
    const { config, warned } = configured();
    expect(config.vaultLayout).toEqual(DEFAULT_VAULT_LAYOUT);
    expect(config.vaultLayoutProblems).toBeUndefined();
    expect(warned).toEqual([]);
  });

  it('decides what an agent\'s default scope is: the same agent under another layout reads other folders', () => {
    const { config, warned } = configured({ essentials: [{ path: 'About me', part: 'personal' }], projects: [{ folder: 'Work' }] });
    expect(config.vaultLayout).toEqual({ essentials: [{ path: 'About me', part: 'personal' }], projects: [{ folder: 'Work' }] });
    expect(warned).toEqual([]);
    const trust = new TrustService({ dataDir: tmpDir(), layout: config.vaultLayout!, projects: () => [{ id: 'proj_a', vaultNotePath: 'Work/Website.md' }, { id: 'proj_old', vaultNotePath: '03 - Projects/Project A.md' }] });
    const a = trust.agent(session()), reads = (note: string, who = a) => trust.vault({ principal: who, path: note, action: 'read' }).decision.allow;
    expect(a.projectKeys).toEqual(['website']);
    expect([reads('About me/Style.md'), reads('Work/Website.md'), reads('Work/Website/pages/home.md')]).toEqual([true, true, true]);
    // another project's notes, and every folder today's layout names, are outside it
    expect([reads('Work/Shop.md'), reads('01 - Personal/Working Style.md'), reads('00 - Start Here/Home.md'), reads('03 - Projects/Project A.md'), reads('Loose.md')]).toEqual([false, false, false, false, false]);
    // a project whose note the layout does not place has the essentials only
    const old = trust.agent(session(B, {}, { projectId: 'proj_old' }));
    expect(old.projectKeys).toEqual([]);
    expect([reads('About me/Style.md', old), reads('03 - Projects/Project A.md', old)]).toEqual([true, false]);
    // a grant names a project as this layout spells it
    trust.give(USER, { subject: { level: 'agent', holder: { kind: 'agent', id: A } }, scopes: [{ area: 'project', key: 'Shop' }], actions: ['read'] });
    expect([reads('Work/Shop.md'), reads('Work/Shop/prices.md'), reads('Loose.md')]).toEqual([true, true, false]);
  });

  it('with a mistake in it never falls back to a wider layout, and says what it dropped once at start', () => {
    const { config, warned } = configured({ essentials: [{ path: '../outside', part: 'shared' }, { path: 'About me', part: 'personal' }], project: [{ folder: 'Work' }] });
    expect(config.vaultLayout).toEqual({ essentials: [{ path: 'About me', part: 'personal' }], projects: [] });
    expect(config.vaultLayoutProblems).toHaveLength(2);
    expect(warned).toEqual(config.vaultLayoutProblems!.map((p) => `[config] ${p}`));
    const none = configured('03 - Projects').config;
    expect(none.vaultLayout).toEqual({ essentials: [], projects: [] });
    const trust = new TrustService({ dataDir: tmpDir(), layout: none.vaultLayout!, layoutProblems: none.vaultLayoutProblems, projects: () => [{ id: 'proj_a', vaultNotePath: '03 - Projects/Project A.md' }] });
    const a = trust.agent(session());
    for (const note of ['01 - Personal/Working Style.md', '03 - Projects/Project A.md', '00 - Start Here/Home.md']) expect(trust.vault({ principal: a, path: note, action: 'read' }).decision.allow, note).toBe(false);
    expect(trust.status()).toMatchObject({ layout: { essentials: [], projects: [] }, layoutProblems: [expect.stringMatching(/is not an object/)] });
  });
});

describe('giving a grant', () => {
  it('keeps it in the app\'s own state, with a schema version, and it holds from the next decision', () => {
    const t = make(), a = t.trust.agent(session());
    expect(fs.existsSync(t.file)).toBe(false);
    expect(t.reads(a)).toBe(false);
    const g = t.trust.give(USER, forAgent(A, { note: 'for the migration' }));
    expect(g).toMatchObject({ id: expect.stringMatching(/^tg_[a-f0-9]{16}$/), revision: 1, subject: { level: 'agent', holder: { kind: 'agent', id: A } }, scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: false, note: 'for the migration', givenBy: { kind: 'user' }, givenAt: '2026-11-10T12:00:00.000Z' });
    expect(g.history).toEqual([{ at: '2026-11-10T12:00:00.000Z', by: { kind: 'user' }, change: 'given', detail: expect.stringContaining('project "project b"') }]);
    expect(t.reads(a)).toBe(true);
    expect(t.trust.vault({ principal: a, path: B_NOTE, action: 'read' }).decision).toMatchObject({ allow: true, basis: 'grant', grantId: g.id, level: 'agent' });
    const stored = JSON.parse(fs.readFileSync(t.file, 'utf8'));
    expect(stored).toMatchObject({ schemaVersion: 1, revision: 1, grants: [{ id: g.id }] });
    expect(path.relative(t.dir, t.file).split(path.sep)).toEqual(['trust', 'grants.json']);
    expect(t.trust.status()).toMatchObject({ schemaVersion: TRUST_SCHEMA_VERSION, defaults: { actions: ['read', 'search'] }, layout: DEFAULT_VAULT_LAYOUT, layoutProblems: [], grants: [{ id: g.id, state: 'live', summary: expect.stringMatching(/^The agent aaaaaaaa may read: project "project b"'s notes, not with the network on\.$/) }] });
    expect(t.changes).toEqual([{ kind: 'given', id: g.id, by: 'user' }]);
    // the earlier good file is kept beside it once there is one
    t.trust.give(DEVICE, forAgent(B));
    expect(fs.existsSync(`${t.file}.bak`)).toBe(true);
    expect(t.trust.status().grants.map((x) => x.givenBy)).toEqual([{ kind: 'device', id: 'rd0123456789abcdef' }, { kind: 'user' }]);
  });

  it('is refused for every principal but the owner: an agent, a teammate, an Orchestrator and a gateway client cannot give one to themselves or to anyone', () => {
    const t = make();
    t.teams.set(B, { id: TEAM, role: 'teammate' }); t.teams.set(C, { id: TEAM, role: 'orchestrator' });
    const others: Array<[string, Principal | undefined]> = [['an agent', t.trust.agent(session(A))], ['a teammate', t.trust.agent(session(B))], ['an Orchestrator', t.trust.agent(session(C))], ['an agent with the network on', t.trust.agent(session(A, { network: 'on' }))], ['a gateway client', t.trust.external('aura')], ['an observed session', { kind: 'observed', id: 'claude:1', runtime: 'claude' }], ['no one', undefined], ['a device with no id', { kind: 'device' } as Principal], ['a look-alike', { kind: 'User' } as unknown as Principal], ['text', 'user' as unknown as Principal]];
    const targets: GrantInput[] = [forAgent(A), forAgent(B), forAgent(C), { subject: { level: 'agent', holder: { kind: 'external', id: 'aura' } }, scopes: [{ area: 'all' }], actions: ['read', 'search', 'propose'], network: true }, { subject: { level: 'project', projectId: 'proj_a' }, scopes: [{ area: 'all' }], actions: ['read'] }, { subject: { level: 'workspace', teamId: TEAM }, scopes: [{ area: 'other' }], actions: ['read'] }, { subject: { level: 'tool', holder: { kind: 'external', id: 'aura' }, tool: 'vault_search' }, scopes: [{ area: 'essentials' }], actions: ['search'], network: true }];
    for (const [name, who] of others) for (const input of targets) {
      expect(coded(() => t.trust.give(who, input)), name).toBe('FORBIDDEN');
      // the store itself refuses too, whoever calls it
      expect(coded(() => t.trust.grants.give(who as Principal, input)), name).toBe('FORBIDDEN');
    }
    expect(fs.existsSync(t.file)).toBe(false);
    expect(t.trust.grants.all()).toEqual([]);
    // and they cannot narrow or withdraw the owner's
    const g = t.trust.give(USER, forAgent(A, { scopes: [{ area: 'all' }], actions: ['read', 'search'] }));
    const before = fs.readFileSync(t.file, 'utf8');
    for (const [name, who] of others) {
      expect(coded(() => t.trust.narrow(who, g.id, { scopes: [{ area: 'other' }], actions: ['read'], network: false })), name).toBe('FORBIDDEN');
      expect(coded(() => t.trust.withdraw(who, g.id)), name).toBe('FORBIDDEN');
      expect(coded(() => t.trust.grants.narrow(who as Principal, g.id, { scopes: [{ area: 'other' }], actions: ['read'], network: false })), name).toBe('FORBIDDEN');
      expect(coded(() => t.trust.grants.withdraw(who as Principal, g.id)), name).toBe('FORBIDDEN');
    }
    expect(fs.readFileSync(t.file, 'utf8')).toBe(before);
    expect(t.changes).toEqual([{ kind: 'given', id: g.id, by: 'user' }]);
  });

  it('refuses what the model refuses, and a subject that does not exist', () => {
    const t = make();
    expect(coded(() => t.trust.give(USER, forAgent(A, { actions: ['read', 'write' as never] })))).toBe('BAD_REQUEST');
    expect(coded(() => t.trust.give(USER, { subject: { level: 'agent', holder: { kind: 'external', id: 'aura' } }, scopes: [{ area: 'essentials' }], actions: ['read'] }))).toBe('BAD_REQUEST');
    expect(coded(() => t.trust.give(USER, forAgent(A, { expiresAt: '2026-11-10T11:00:00.000Z' })))).toBe('BAD_REQUEST');
    expect(coded(() => t.trust.give(USER, forAgent('f'.repeat(32))))).toBe('NOT_FOUND');
    expect(coded(() => t.trust.give(USER, { subject: { level: 'project', projectId: 'missing' }, scopes: [{ area: 'other' }], actions: ['read'] }))).toBe('NOT_FOUND');
    expect(coded(() => t.trust.give(USER, { subject: { level: 'workspace', teamId: 'e'.repeat(32) }, scopes: [{ area: 'other' }], actions: ['read'] }))).toBe('NOT_FOUND');
    expect(coded(() => t.trust.give(USER, { subject: { level: 'tool', holder: { kind: 'agent', id: 'f'.repeat(32) }, tool: 'vault.read' }, scopes: [{ area: 'other' }], actions: ['read'] }))).toBe('NOT_FOUND');
    expect(t.trust.grants.all()).toEqual([]);
    // an external assistant's id is not the service's to check: the gateway's registry is another program's
    expect(t.trust.give(USER, { subject: { level: 'agent', holder: { kind: 'external', id: 'someone-new' } }, scopes: [{ area: 'essentials', part: 'shared' }], actions: ['read'], network: true }).subject).toEqual({ level: 'agent', holder: { kind: 'external', id: 'someone-new' } });
  });

  it('answers the same grant again with the grant it made, and keeps the note short and free of credentials', () => {
    const t = make();
    const first = t.trust.give(USER, forAgent(A, { scopes: [{ area: 'project', key: 'Project B' }, { area: 'other' }], actions: ['search', 'read'] }));
    const again = t.trust.give(USER, forAgent(A, { scopes: [{ area: 'other' }, { area: 'project', key: 'PROJECT B ' }, { area: 'other' }], actions: ['read', 'search'] }));
    expect(again.id).toBe(first.id);
    expect(t.trust.grants.all()).toHaveLength(1);
    expect(t.changes).toHaveLength(1);
    // anything different is another grant
    expect(t.trust.give(USER, forAgent(A, { scopes: [{ area: 'other' }], actions: ['read'] })).id).not.toBe(first.id);
    // the same end written another way is the same grant; another end is another grant
    const ending = t.trust.give(USER, forAgent(A, { scopes: [{ area: 'other' }], actions: ['search'], expiresAt: '2026-12-01T00:00:00Z' }));
    expect(ending.expiresAt).toBe('2026-12-01T00:00:00.000Z');
    expect(t.trust.give(USER, forAgent(A, { scopes: [{ area: 'other' }], actions: ['search'], expiresAt: '2026-12-01T00:00:00Z' })).id).toBe(ending.id);
    expect(t.trust.give(USER, forAgent(A, { scopes: [{ area: 'other' }], actions: ['search'], expiresAt: '2026-11-30T19:00:00-05:00' })).id).toBe(ending.id);
    expect(t.trust.give(USER, forAgent(A, { scopes: [{ area: 'other' }], actions: ['search'], expiresAt: '2026-12-02T00:00:00Z' })).id).not.toBe(ending.id);
    const noted = t.trust.give(USER, forAgent(B, { note: `  why:\u0000\n token sk-ant-${'x'.repeat(40)} ${'long '.repeat(60)}` }));
    expect(noted.note!.length).toBeLessThanOrEqual(GRANT_LIMITS.noteChars);
    expect(noted.note).toMatch(/^why: token \[redacted api key\] long/);
    expect(fs.readFileSync(t.file, 'utf8')).not.toContain('sk-ant-');
  });

  it('stops at the limit on grants in force', () => {
    // the writes themselves are not what is tested here
    const t = make({ writer: () => undefined });
    for (let i = 0; i < GRANT_LIMITS.live; i++) t.trust.give(USER, { subject: { level: 'project', projectId: `proj_${i}` }, scopes: [{ area: 'other' }], actions: ['read'] });
    expect(coded(() => t.trust.give(USER, forAgent(A)))).toBe('CONFLICT');
    t.trust.withdraw(USER, t.trust.status().grants[0]!.id);
    expect(t.trust.give(USER, forAgent(A)).subject.level).toBe('agent');
  });
});

describe('each level, through the service', () => {
  it('widens exactly who it names', () => {
    const t = make();
    t.teams.set(B, { id: TEAM, role: 'teammate' });
    const a = () => t.trust.agent(session(A)), b = () => t.trust.agent(session(B)), c = () => t.trust.agent(session(C, {}, { projectId: 'proj_b' })), aura = t.trust.external('aura');
    const who = () => [t.reads(a(), OTHER_NOTE), t.reads(b(), OTHER_NOTE), t.reads(c(), OTHER_NOTE), t.reads(aura, OTHER_NOTE)];
    const other = { scopes: [{ area: 'other' as const }], actions: ['read' as const] };
    expect(who()).toEqual([false, false, false, false]);
    const one = t.trust.give(USER, { subject: { level: 'agent', holder: { kind: 'agent', id: A } }, ...other });
    expect(who()).toEqual([true, false, false, false]);
    t.trust.withdraw(USER, one.id);
    const proj = t.trust.give(USER, { subject: { level: 'project', projectId: 'proj_a' }, ...other });
    expect(who()).toEqual([true, true, false, false]);
    t.trust.withdraw(USER, proj.id);
    const team = t.trust.give(USER, { subject: { level: 'workspace', teamId: TEAM }, ...other });
    expect(who()).toEqual([false, true, false, false]);
    // membership is read at the moment of the decision: an agent that leaves the team is no longer covered
    t.teams.delete(B);
    expect(who()).toEqual([false, false, false, false]);
    t.trust.withdraw(USER, team.id);
    const tool = t.trust.give(USER, { subject: { level: 'tool', holder: { kind: 'external', id: 'aura' }, tool: 'vault_read' }, ...other, network: true });
    expect(who()).toEqual([false, false, false, false]);
    expect(t.reads(aura, OTHER_NOTE, 'vault_read')).toBe(true);
    expect(t.reads(aura, OTHER_NOTE, 'vault_search')).toBe(false);
    expect(t.reads(aura, B_NOTE, 'vault_read')).toBe(false);
    expect(t.reads(a(), OTHER_NOTE, 'vault_read')).toBe(false);
    t.trust.withdraw(USER, tool.id);
    expect(t.reads(aura, OTHER_NOTE, 'vault_read')).toBe(false);
    // the default scope was the same throughout
    expect([t.reads(a(), '01 - Personal/Working Style.md'), t.reads(a(), '03 - Projects/Project A/x.md'), t.reads(c(), '03 - Projects/Project B/x.md'), t.reads(c(), '03 - Projects/Project A/x.md')]).toEqual([true, true, true, false]);
  });
});

describe('narrowing and withdrawing', () => {
  it('a withdrawal holds from the very next decision, and after a restart', () => {
    const t = make(), a = t.trust.agent(session());
    const g = t.trust.give(USER, forAgent(A));
    expect(t.reads(a)).toBe(true);
    const gone = t.trust.withdraw(DEVICE, g.id);
    expect(gone).toMatchObject({ id: g.id, revision: 2, withdrawnAt: '2026-11-10T12:00:00.000Z', withdrawnBy: { kind: 'device', id: 'rd0123456789abcdef' } });
    expect(t.reads(a)).toBe(false);
    expect(t.trust.status().grants[0]).toMatchObject({ id: g.id, state: 'withdrawn' });
    // withdrawing it again changes nothing
    expect(t.trust.withdraw(USER, g.id).revision).toBe(2);
    expect(t.changes.map((c) => c.kind)).toEqual(['given', 'withdrawn']);
    const again = make({}, t.dir);
    expect(again.reads(again.trust.agent(session()))).toBe(false);
    expect(again.trust.status().grants[0]).toMatchObject({ id: g.id, state: 'withdrawn', history: [{ change: 'given' }, { change: 'withdrawn' }] });
    expect(coded(() => again.trust.narrow(USER, g.id, { scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: false }))).toBe('CONFLICT');
    expect(coded(() => again.trust.withdraw(USER, 'tg_0000000000000000'))).toBe('NOT_FOUND');
  });

  it('a narrowing holds from the very next decision, and never widens', () => {
    const t = make(), a = t.trust.agent(session());
    const g = t.trust.give(USER, forAgent(A, { scopes: [{ area: 'project', key: 'project b' }, { area: 'other' }], actions: ['read', 'search'] }));
    expect([t.reads(a, B_NOTE), t.reads(a, OTHER_NOTE)]).toEqual([true, true]);
    const smaller = t.trust.narrow(USER, g.id, { scopes: [{ area: 'project', key: 'Project B' }], actions: ['read'], network: false, expiresAt: '2026-11-11T00:00:00.000Z' });
    expect(smaller).toMatchObject({ revision: 2, scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], expiresAt: '2026-11-11T00:00:00.000Z' });
    expect([t.reads(a, B_NOTE), t.reads(a, OTHER_NOTE)]).toEqual([true, false]);
    expect(t.trust.vault({ principal: a, path: B_NOTE, action: 'search' }).decision.allow).toBe(false);
    // the same again is the grant as it stands
    expect(t.trust.narrow(USER, g.id, { scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: false }).revision).toBe(2);
    for (const wider of [{ scopes: [{ area: 'project' as const, key: 'project b' }, { area: 'other' as const }], actions: ['read' as const], network: false }, { scopes: [{ area: 'all' as const }], actions: ['read' as const], network: false }, { scopes: [{ area: 'project' as const, key: 'project b' }], actions: ['read' as const, 'search' as const], network: false }, { scopes: [{ area: 'project' as const, key: 'project b' }], actions: ['read' as const], network: true }, { scopes: [{ area: 'project' as const, key: 'project b' }], actions: ['read' as const], network: false, expiresAt: '2026-12-01T00:00:00.000Z' }]) expect(coded(() => t.trust.narrow(USER, g.id, wider)), JSON.stringify(wider)).toBe('BAD_REQUEST');
    expect(t.trust.grants.get(g.id)).toMatchObject({ revision: 2, scopes: [{ area: 'project', key: 'project b' }], actions: ['read'] });
    expect(t.changes.map((c) => c.kind)).toEqual(['given', 'narrowed']);
    // its end is its end, with no restart and nothing to withdraw
    t.tick(12 * 3600_000);
    expect(t.reads(a, B_NOTE)).toBe(false);
    expect(t.trust.status().grants[0]).toMatchObject({ state: 'expired' });
    expect(coded(() => t.trust.narrow(USER, g.id, { scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: false }))).toBe('CONFLICT');
  });

  it('taking access away holds even when it cannot be saved; giving access does not', () => {
    let fail = false;
    const writes: string[] = [];
    const t = make({ writer: (file, text) => { if (fail) throw new Error('disk full'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); writes.push(text); } });
    const a = t.trust.agent(session()), g = t.trust.give(USER, forAgent(A, { scopes: [{ area: 'project', key: 'project b' }, { area: 'other' }] }));
    fail = true;
    expect(coded(() => t.trust.give(USER, forAgent(B)))).toBe('UNAVAILABLE');
    expect(t.trust.grants.all()).toHaveLength(1);
    expect(t.reads(t.trust.agent(session(B)))).toBe(false);
    expect(coded(() => t.trust.narrow(USER, g.id, { scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: false }))).toBe('UNAVAILABLE');
    expect([t.reads(a, B_NOTE), t.reads(a, OTHER_NOTE)]).toEqual([true, false]);
    expect(coded(() => t.trust.withdraw(USER, g.id))).toBe('UNAVAILABLE');
    expect(t.reads(a, B_NOTE)).toBe(false);
    expect(t.trust.status().unsaved).toMatch(/could not be saved/);
    expect(writes).toHaveLength(1);
    // once the folder can be written, the next save carries it
    fail = false;
    t.trust.give(USER, forAgent(C));
    expect(t.trust.status().unsaved).toBeUndefined();
    expect(JSON.parse(writes.at(-1)!).grants.find((x: Grant) => x.id === g.id).withdrawnAt).toBeTruthy();
  });
});

describe('the stored file', () => {
  const stored = (grants: unknown[], schemaVersion = 1) => JSON.stringify({ schemaVersion, revision: 3, grants, updatedAt: '2026-11-09T00:00:00.000Z' });
  const good = { id: 'tg_0123456789abcdef', revision: 1, subject: { level: 'agent', holder: { kind: 'agent', id: A } }, scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: false, givenBy: { kind: 'user' }, givenAt: '2026-11-09T00:00:00.000Z', history: [] };
  const write = (dir: string, text: string) => { const file = path.join(dir, 'trust', 'grants.json'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };

  it('is read back as it was written', () => {
    const dir = tmpDir();
    write(dir, stored([good]));
    const t = make({}, dir);
    expect(t.reads(t.trust.agent(session()))).toBe(true);
    expect(t.trust.status()).toMatchObject({ grants: [{ id: good.id, state: 'live' }] });
    expect(t.trust.status().recovery).toBeUndefined();
  });

  it('from a newer build is left untouched: nothing is granted from it and nothing is saved over it', () => {
    const dir = tmpDir(), text = stored([good], TRUST_SCHEMA_VERSION + 1), file = write(dir, text);
    const t = make({}, dir);
    expect(t.trust.status().unavailable).toMatch(new RegExp(`newer Lattice Aspect \\(schema ${TRUST_SCHEMA_VERSION + 1}\\)`));
    expect(t.trust.grants.all()).toEqual([]);
    expect(t.reads(t.trust.agent(session()))).toBe(false);
    expect(coded(() => t.trust.give(USER, forAgent(B)))).toBe('UNAVAILABLE');
    expect(coded(() => t.trust.withdraw(USER, good.id))).toBe('NOT_FOUND');
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    // the default scope still stands
    expect(t.reads(t.trust.agent(session()), '03 - Projects/Project A.md')).toBe(true);
  });

  it('that cannot be read is set aside, and no grant is in force', () => {
    for (const text of ['{ not json', '[]', '{"schemaVersion":"1","grants":[]}', '{"schemaVersion":1}']) {
      const dir = tmpDir(), file = write(dir, text);
      const t = make({}, dir);
      expect(t.trust.grants.all()).toEqual([]);
      expect(t.trust.status().recovery).toMatch(/could not be read .* so no grant is in force\. It was set aside as grants\.json\.unreadable-/);
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith('grants.json.unreadable-'))).toHaveLength(1);
      // and the store works again from empty
      expect(t.trust.give(USER, forAgent(A)).revision).toBe(1);
    }
  });

  it('holding a grant that is not well formed grants nothing from it', () => {
    const bad = [
      { ...good, id: 'tg_1111111111111111', actions: ['read', 'write'] },
      { ...good, id: 'tg_2222222222222222', subject: { level: 'everyone' } },
      { ...good, id: 'tg_3333333333333333', scopes: [{ area: 'everything' }] },
      { ...good, id: 'tg_4444444444444444', network: 'yes' },
      { ...good, id: 'tg_5555555555555555', givenBy: { kind: 'agent', id: A } },
      { ...good, id: 'tg_6666666666666666', subject: { level: 'agent', holder: { kind: 'external', id: 'aura' } } },
      { ...good, id: 'not-a-grant-id' },
      { ...good, id: 'tg_7777777777777777', expiresAt: 'never' },
      'tg_8888888888888888', null,
    ];
    const dir = tmpDir();
    write(dir, stored([...bad, { ...good, scopes: [{ area: 'other' }] }]));
    const t = make({}, dir), a = t.trust.agent(session()), aura = t.trust.external('aura');
    expect(t.trust.grants.all().map((g) => g.id)).toEqual([good.id]);
    expect(t.trust.status().recovery).toMatch(/10 stored grants were not well formed and grant nothing/);
    expect([t.reads(a, B_NOTE), t.reads(a, OTHER_NOTE), t.reads(aura, B_NOTE)]).toEqual([false, true, false]);
    expect(t.trust.vault({ principal: a, path: B_NOTE, action: 'write' }).decision.allow).toBe(false);
  });

  it('is the store\'s alone: a second store on the same folder reads what the first saved', () => {
    const dir = tmpDir(), first = new GrantStore(dir, () => START);
    const g = first.give(USER, forAgent(A));
    const second = new GrantStore(dir, () => START);
    expect(second.all()).toEqual([g]);
    expect(second.list()[0]).toMatchObject({ id: g.id, state: 'live' });
  });
});

describe('a grant for every agent Lattice Aspect runs (the owner\'s standing choice, schema 2)', () => {
  const everyAgent = (over: Partial<GrantInput> = {}): GrantInput => ({ subject: { level: 'agents' }, scopes: [{ area: 'all' }], actions: ['read', 'search', 'propose'], network: true, ...over });

  it('covers every agent the app runs, with the network on, and no one else', () => {
    const t = make(), offline = t.trust.agent(session()), online = t.trust.agent(session(B, { access: 'standard', network: 'on' }, { projectId: 'proj_b' }));
    expect(online.network).toBe(true);
    for (const who of [offline, online]) { expect(t.reads(who, OTHER_NOTE)).toBe(false); expect(t.trust.vault({ principal: who, path: OTHER_NOTE, action: 'propose' }).decision.allow).toBe(false); }
    const g = t.trust.give(USER, everyAgent());
    expect(g).toMatchObject({ subject: { level: 'agents' }, scopes: [{ area: 'all' }], actions: ['read', 'search', 'propose'], network: true });
    for (const who of [offline, online]) for (const action of ['read', 'search', 'propose'] as const) expect(t.trust.vault({ principal: who, path: OTHER_NOTE, action }).decision).toMatchObject({ allow: true, basis: 'grant', grantId: g.id, level: 'agents' });
    // an agent made after the grant was given is covered too: the grant names no one by id
    expect(t.reads(t.trust.agent(session(C, { network: 'on' }, { projectId: undefined })), B_NOTE)).toBe(true);
    // never a write, never an external assistant, never a session the app only observes, never a path that is no note
    expect(t.trust.vault({ principal: online, path: OTHER_NOTE, action: 'write' }).decision).toMatchObject({ allow: false, code: 'never' });
    expect(t.reads(t.trust.external('aura'), OTHER_NOTE)).toBe(false);
    expect(t.reads({ kind: 'observed', id: 'x', runtime: 'claude' }, OTHER_NOTE)).toBe(false);
    expect(t.reads(online, '../outside.md')).toBe(false);
    expect(t.trust.status().grants[0]).toMatchObject({ state: 'live', summary: 'Every agent Lattice Aspect runs may read, search, propose: all your notes, also with the network on.' });
  });

  it('given without the network, it holds only for an agent that is kept offline', () => {
    const t = make(), offline = t.trust.agent(session()), online = t.trust.agent(session(B, { network: 'on' }));
    t.trust.give(USER, everyAgent({ network: false, actions: ['read'] }));
    expect(t.reads(offline, OTHER_NOTE)).toBe(true);
    expect(t.trust.vault({ principal: online, path: OTHER_NOTE, action: 'read' }).decision).toMatchObject({ allow: false, code: 'outside-scope', grantable: true });
  });

  it('is the last level the record names: a narrower grant that covers the request is named first', () => {
    const t = make(), a = t.trust.agent(session());
    t.trust.give(USER, everyAgent());
    const own = t.trust.give(USER, forAgent(A));
    expect(t.trust.vault({ principal: a, path: B_NOTE, action: 'read' }).decision).toMatchObject({ allow: true, grantId: own.id, level: 'agent' });
  });

  it('only the owner gives it, and withdrawing it holds from the next decision', () => {
    const t = make(), a = t.trust.agent(session(A, { network: 'on' }));
    expect(coded(() => t.trust.give(a, everyAgent()))).toBe('FORBIDDEN');
    expect(coded(() => t.trust.give(t.trust.external('aura'), everyAgent()))).toBe('FORBIDDEN');
    const g = t.trust.give(DEVICE, everyAgent());
    expect(t.reads(a, OTHER_NOTE)).toBe(true);
    t.trust.withdraw(USER, g.id);
    expect(t.reads(a, OTHER_NOTE)).toBe(false);
    // the default scope is what is left
    expect(t.reads(a, '03 - Projects/Project A/plan.md')).toBe(true);
  });

  it('writes the file as schema 2 only while it holds such a grant, and reads it back', () => {
    const t = make();
    t.trust.give(USER, forAgent(A));
    expect(JSON.parse(fs.readFileSync(t.file, 'utf8')).schemaVersion).toBe(1);
    const g = t.trust.give(USER, everyAgent());
    expect(JSON.parse(fs.readFileSync(t.file, 'utf8')).schemaVersion).toBe(2);
    const again = make({}, t.dir);
    expect(again.trust.status()).toMatchObject({ grants: [{ id: g.id, state: 'live', subject: { level: 'agents' } }, { state: 'live', subject: { level: 'agent' } }] });
    expect(again.reads(again.trust.agent(session(B, { network: 'on' })), OTHER_NOTE)).toBe(true);
    expect(again.trust.status().unavailable).toBeUndefined();
  });
});
