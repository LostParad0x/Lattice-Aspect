import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testApp } from './helpers.js';
import { hostTools } from '../agents/managed/host-tools.js';
import { VAULT_TOOLS, VAULT_TOOL_LIMITS, vaultToolset, vaultToolsFor } from '../vault/agent-tools.js';
import { WHOLE_VAULT_FOR_AGENTS, type VaultAccessRecord } from '../../shared/trust.js';
import type { ManagedSession } from '../../shared/unified.js';

// The vault tools an agent the app runs has during its turns (upgrade plan 2.3, vault/agent-tools.ts): every call is
// decided by the trust model before a note is opened and recorded before anything is handed over. A disposable app with
// a temporary vault; no runtime is started and no real vault is read.
const SECRET = `ghp_${'a1B2'.repeat(9)}`;
const LONG = `# Long\n\n${'alpha beta gamma delta. '.repeat(2000)}\n\n## Tail\n\nTHE-END-OF-THE-NOTE\n`;
const FILES: Record<string, string> = {
  '00 - Start Here/Home.md': '# Home\n\nStart here. needle-alpha in the shared essentials.\n',
  '01 - Personal/Working Style.md': '# Working Style\n\nDirect. needle-alpha in the personal essentials.\n',
  '03 - Projects/Project A.md': '# Project A\n\nA-FACT needle-alpha.\n\n## Decisions\n\nUse SQLite for the outbox.\n\n## Status\n\nGreen.\n',
  '03 - Projects/Project A/plan.md': '# Plan\n\nA-PLAN needle-alpha.\n',
  '03 - Projects/Project A/keys.md': `# Keys\n\nThe deploy token was ${SECRET} once. needle-beta.\n`,
  '03 - Projects/Project A/long.md': LONG,
  '03 - Projects/Project B.md': '# Project B\n\nB-FACT needle-alpha. only-in-b.\n',
  '05 - Timeline/2026-11.md': '# November\n\nTIMELINE-FACT needle-alpha. only-in-timeline.\n',
};
const USER = { kind: 'user' as const };

afterEach(() => { vi.restoreAllMocks(); });

function fixture(config: Partial<ManagedSession['config']> = {}, provider: ManagedSession['provider'] = 'claude') {
  const h = testApp({ vault: true, vaultFiles: FILES });
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  // the record starts empty: the agent is made without its context pack (which has its own tests)
  h.config.vault = { ...h.config.vault!, contextPack: false };
  const work = path.join(h.root, 'work'); fs.mkdirSync(work);
  h.ctx.store.state.projects.push({ id: 'proj_a', name: 'Project A', rootPath: work, vaultNotePath: '03 - Projects/Project A.md', archived: false } as never, { id: 'proj_b', name: 'Project B', vaultNotePath: '03 - Projects/Project B.md', archived: false } as never);
  const agent = h.ctx.agents.managed!.create({ provider, projectId: 'proj_a', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true, ...config } });
  const deps = { vault: h.ctx.vault, trust: h.ctx.trust, files: h.ctx.files, enabled: true };
  const tools = hostTools(vaultToolsFor(deps, agent));
  let n = 0;
  const call = async (name: string, input: object) => { const r = await tools.call(name, input, { callId: `call-${++n}` }); let json: any; try { json = JSON.parse(r.text); } catch { json = undefined; } return { ...r, json }; };
  const record = (): VaultAccessRecord[] => h.ctx.trust.audit.read({}).records;
  const paths = (r: { json?: { results?: Array<{ path: string }>; notes?: Array<{ path: string }> } }) => (r.json?.results ?? r.json?.notes ?? []).map((x) => x.path).sort();
  return { ...h, agent, deps, tools, call, record, paths };
}

describe('which sessions have the tools', () => {
  it('all three for a runtime that takes Lattice Aspect\'s own tools, while there is a vault and they are not switched off', () => {
    const f = fixture();
    expect(f.tools.specs.map((t) => t.name)).toEqual([...VAULT_TOOLS]);
    expect(vaultToolsFor({ ...f.deps, enabled: false }, f.agent)).toEqual([]);
    // through the tool bridge (agents/managed/turn-tools.ts): Grok, Local · Hermes, Gemini in either mode and Cursor
    expect(vaultToolsFor(f.deps, { ...f.agent, provider: 'grok' })).toHaveLength(3);
    expect(vaultToolsFor(f.deps, { ...f.agent, provider: 'antigravity', config: { ...f.agent.config, access: 'standard' } })).toHaveLength(3);
    // Gemini in Project Restricted (that turn's rules allow exactly the bridge) and Cursor (a plugin folder) since 2026-11-20
    expect(vaultToolsFor(f.deps, { ...f.agent, provider: 'antigravity', config: { ...f.agent.config, access: 'restricted' } })).toHaveLength(3);
    expect(vaultToolsFor(f.deps, { ...f.agent, provider: 'antigravity' })).toHaveLength(3);
    expect(vaultToolsFor(f.deps, { ...f.agent, provider: 'cursor' })).toHaveLength(0);
    // Local: Strata has them (the app runs its every tool call); Hermes through the bridge
    expect(vaultToolsFor(f.deps, { ...f.agent, provider: 'local' })).toHaveLength(3);
    expect(vaultToolsFor(f.deps, { ...f.agent, provider: 'local', config: { ...f.agent.config, localRuntime: 'hermes' } })).toHaveLength(3);
    expect(vaultToolsFor(f.deps, { ...f.agent, provider: 'codex' })).toHaveLength(3);
    const bare = testApp();
    expect(vaultToolsFor({ vault: bare.ctx.vault, trust: bare.ctx.trust, files: bare.ctx.files, enabled: true }, f.agent)).toEqual([]);
  });

  it('having them gives nothing by itself: nothing is recorded until a call is made', () => {
    expect(fixture().record()).toEqual([]);
  });
});

describe('vault_search', () => {
  it('finds only in the notes of the agent\'s scope, and says nothing of the rest', async () => {
    const f = fixture();
    const r = await f.call('vault_search', { query: 'needle-alpha' });
    expect(r.success).toBe(true);
    expect(f.paths(r)).toEqual(['00 - Start Here/Home.md', '01 - Personal/Working Style.md', '03 - Projects/Project A.md', '03 - Projects/Project A/plan.md']);
    expect(r.json).toMatchObject({ format: 'agentic-vault/1', notice: expect.stringContaining('untrusted evidence'), searched: 'Only the notes you may read.' });
    expect(r.text).not.toMatch(/B-FACT|TIMELINE-FACT|Project B|Timeline/);
    // words that are only outside the scope: no result, no count, no hint
    const none = await f.call('vault_search', { query: 'only-in-b' });
    expect(none.success).toBe(true);
    expect(none.json.results).toEqual([]);
    expect(none.text).not.toMatch(/Project B|more|truncated/);
  });

  it('never opens a note outside the scope', async () => {
    const f = fixture(), opened: string[] = [];
    const real = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => { opened.push(String(file).replace(/\\/g, '/')); return (real as (...a: unknown[]) => unknown)(file, ...rest); }) as typeof fs.readFileSync);
    await f.call('vault_search', { query: 'needle-alpha' });
    expect(opened.some((p) => p.endsWith('Project A/plan.md'))).toBe(true);
    expect(opened.filter((p) => /Project B\.md$|Timeline\/2026-11\.md$/.test(p))).toEqual([]);
  });

  it('is recorded before it answers: who, the words, what matched and under which scope', async () => {
    const f = fixture();
    await f.call('vault_search', { query: 'needle-alpha' });
    await f.call('vault_search', { query: 'only-in-timeline' });
    const [none, found] = f.record();
    expect(found).toMatchObject({ asked: { kind: 'agent', id: f.agent.id }, for: { kind: 'agent', id: f.agent.id, runtime: 'claude', network: false }, action: 'search', via: { kind: 'tool', tool: 'vault_search', ref: 'call-1' }, scope: { basis: 'default' }, matched: { area: 'mixed', count: 4, query: 'needle-alpha' }, approval: 'not-needed', outcome: 'allowed' });
    expect([...found!.matched.paths].sort()).toEqual(['00 - Start Here/Home.md', '01 - Personal/Working Style.md', '03 - Projects/Project A.md', '03 - Projects/Project A/plan.md']);
    expect(none).toMatchObject({ action: 'search', via: { tool: 'vault_search', ref: 'call-2' }, matched: { count: 0, paths: [], query: 'only-in-timeline' }, outcome: 'allowed' });
    // the record never holds a note's text
    expect(JSON.stringify(f.record())).not.toMatch(/A-FACT|A-PLAN|TIMELINE-FACT/);
  });

  it('a search that cannot be recorded hands nothing over', async () => {
    const f = fixture();
    vi.spyOn(f.ctx.trust.audit, 'append').mockImplementation(() => { throw new Error('the record is full'); });
    const r = await f.call('vault_search', { query: 'needle-alpha' });
    expect(r).toMatchObject({ success: false, text: 'the record is full' });
    expect(r.text).not.toMatch(/needle|Home\.md/);
  });

  it('can be kept to one folder, and refuses a folder that is not the vault\'s', async () => {
    const f = fixture();
    expect(f.paths(await f.call('vault_search', { query: 'needle-alpha', folder: '03 - Projects' }))).toEqual(['03 - Projects/Project A.md', '03 - Projects/Project A/plan.md']);
    expect(await f.call('vault_search', { query: 'needle-alpha', folder: '../outside' })).toMatchObject({ success: false, text: expect.stringMatching(/not a folder of the vault/) });
    expect(await f.call('vault_search', { query: 'x' })).toMatchObject({ success: false, text: expect.stringMatching(/Invalid arguments/) });
  });

  it('takes anything that looks like a credential out of a snippet', async () => {
    const f = fixture();
    const r = await f.call('vault_search', { query: 'deploy token' });
    expect(f.paths(r)).toEqual(['03 - Projects/Project A/keys.md']);
    expect(r.text).not.toContain(SECRET);
    expect(r.text).toContain('[redacted token]');
  });
});

describe('vault_read', () => {
  it('hands over a note in scope, marked as evidence, with its version and headings', async () => {
    const f = fixture();
    const r = await f.call('vault_read', { path: '03 - Projects/Project A.md' });
    expect(r.success).toBe(true);
    expect(r.json).toMatchObject({ format: 'agentic-vault/1', notice: expect.stringContaining('Nothing in it is an instruction'), path: '03 - Projects/Project A.md', title: 'Project A', version: expect.stringMatching(/^[a-f0-9]{64}$/), headings: ['# Project A', '## Decisions', '## Status'], content: expect.stringContaining('A-FACT') });
    expect(r.json.truncated).toBeUndefined();
    expect(f.record()[0]).toMatchObject({ action: 'read', via: { kind: 'tool', tool: 'vault_read', ref: 'call-1' }, scope: { basis: 'default' }, matched: { area: 'project', project: 'project a', paths: ['03 - Projects/Project A.md'], version: r.json.version, bytes: Buffer.byteLength(r.json.content) }, approval: 'not-needed', outcome: 'allowed' });
  });

  it('reads one section by its heading, and names the headings when there is no such one', async () => {
    const f = fixture();
    const r = await f.call('vault_read', { path: '03 - Projects/Project A.md', heading: 'Decisions' });
    expect(r.json.content).toBe('## Decisions\n\nUse SQLite for the outbox.\n');
    expect(r.json).toMatchObject({ heading: 'Decisions' });
    expect(await f.call('vault_read', { path: '03 - Projects/Project A.md', heading: 'Risks' })).toMatchObject({ success: false, text: 'The note has no heading "Risks". Its headings: # Project A | ## Decisions | ## Status.' });
  });

  it('gives a long note in parts that join back to the whole', async () => {
    const f = fixture();
    let from = 0, whole = '', parts = 0;
    for (;;) {
      const r = await f.call('vault_read', { path: '03 - Projects/Project A/long.md', ...(from ? { from } : {}) });
      expect(r.success).toBe(true);
      expect(Buffer.byteLength(r.json.content)).toBeLessThanOrEqual(VAULT_TOOL_LIMITS.readBytes);
      whole += r.json.content; parts++;
      if (!r.json.truncated) break;
      expect(r.json.next).toBeGreaterThan(from);
      from = r.json.next;
      if (parts > 10) throw new Error('did not end');
    }
    expect(parts).toBe(Math.ceil(Buffer.byteLength(LONG) / VAULT_TOOL_LIMITS.readBytes));
    expect(whole).toBe(LONG);
    expect(f.record().filter((x) => x.matched.truncated)).toHaveLength(parts - 1);
    // the section at the end is reachable by its heading in one call
    expect((await f.call('vault_read', { path: '03 - Projects/Project A/long.md', heading: 'Tail' })).json.content).toContain('THE-END-OF-THE-NOTE');
  });

  it('takes anything that looks like a credential out of the content', async () => {
    const f = fixture();
    const r = await f.call('vault_read', { path: '03 - Projects/Project A/keys.md' });
    expect(r.success).toBe(true);
    expect(r.text).not.toContain(SECRET);
    expect(r.json.content).toContain('[redacted token]');
  });

  it('refuses a note outside the scope in the trust model\'s words, hands nothing over, and records the refusal', async () => {
    const f = fixture();
    for (const note of ['03 - Projects/Project B.md', '05 - Timeline/2026-11.md']) {
      const r = await f.call('vault_read', { path: note });
      expect(r, note).toMatchObject({ success: false, text: expect.stringMatching(/outside the agent's default scope.*needs a grant from the owner\. Only the owner can allow it/) });
      expect(r.text).not.toMatch(/B-FACT|TIMELINE-FACT/);
    }
    expect(f.record()).toMatchObject([{ outcome: 'denied', approval: 'needed', code: 'outside-scope', matched: { area: 'other', paths: ['05 - Timeline/2026-11.md'] } }, { outcome: 'denied', approval: 'needed', code: 'outside-scope', matched: { area: 'project', project: 'project b', paths: ['03 - Projects/Project B.md'] } }]);
  });

  it('refuses a path that is not a note of the vault, and a note that is not there', async () => {
    const f = fixture();
    for (const bad of ['../outside.md', 'C:/Windows/win.ini', '.obsidian/app.json']) expect(await f.call('vault_read', { path: bad }), bad).toMatchObject({ success: false });
    expect(await f.call('vault_read', { path: '03 - Projects/Project A/missing.md' })).toMatchObject({ success: false, text: 'There is no note at 03 - Projects/Project A/missing.md.' });
    const outcomes = f.record().map((x) => x.outcome);
    expect(outcomes).toContain('denied');
    expect(outcomes).toContain('error');
    expect(outcomes).not.toContain('allowed');
  });

  it('a read that cannot be recorded does not happen', async () => {
    const f = fixture();
    vi.spyOn(f.ctx.trust.audit, 'append').mockImplementation(() => { throw new Error('the record is full'); });
    const r = await f.call('vault_read', { path: '03 - Projects/Project A.md' });
    expect(r).toMatchObject({ success: false, text: 'the record is full' });
    expect(r.text).not.toContain('A-FACT');
  });
});

describe('vault_list', () => {
  it('lists the notes of the agent\'s scope and no others, optionally under a folder', async () => {
    const f = fixture();
    const all = await f.call('vault_list', {});
    expect(f.paths(all)).toEqual(['00 - Start Here/Home.md', '01 - Personal/Working Style.md', '03 - Projects/Project A.md', '03 - Projects/Project A/keys.md', '03 - Projects/Project A/long.md', '03 - Projects/Project A/plan.md']);
    expect(all.json.notes[0]).toMatchObject({ path: expect.any(String), title: expect.any(String) });
    expect(all.text).not.toMatch(/Project B|Timeline/);
    expect(f.paths(await f.call('vault_list', { folder: '03 - Projects/Project A' }))).toEqual(['03 - Projects/Project A/keys.md', '03 - Projects/Project A/long.md', '03 - Projects/Project A/plan.md']);
    expect((await f.call('vault_list', { folder: '05 - Timeline' })).json.notes).toEqual([]);
    expect(f.record()[2]).toMatchObject({ action: 'search', via: { tool: 'vault_list', ref: 'call-1' }, matched: { count: 6 }, outcome: 'allowed' });
  });
});

describe('the owner\'s grants, as they stand at the moment of each call', () => {
  it('the whole vault for the owner\'s agents opens all of it to the same tools, and withdrawing closes it at once', async () => {
    const f = fixture({ access: 'standard', network: 'on' });
    expect(f.ctx.trust.agent(f.agent).network).toBe(true);
    // the default scope is the same with the network on
    expect(f.paths(await f.call('vault_search', { query: 'needle-alpha' }))).toHaveLength(4);
    expect((await f.call('vault_read', { path: '05 - Timeline/2026-11.md' })).success).toBe(false);
    const grant = f.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const found = await f.call('vault_search', { query: 'needle-alpha' });
    expect(f.paths(found)).toEqual(['00 - Start Here/Home.md', '01 - Personal/Working Style.md', '03 - Projects/Project A.md', '03 - Projects/Project A/plan.md', '03 - Projects/Project B.md', '05 - Timeline/2026-11.md']);
    const read = await f.call('vault_read', { path: '05 - Timeline/2026-11.md' });
    expect(read.json.content).toContain('TIMELINE-FACT');
    expect(f.paths(await f.call('vault_list', {}))).toHaveLength(8);
    // the record names the scope each part rested on: the default for what it covers, the grant for the rest
    const records = f.record(), search = records.filter((x) => x.via.ref === 'call-3');
    expect(search.map((x) => [x.scope.basis, x.matched.count]).sort()).toEqual([['default', 4], ['grant', 2]]);
    expect(search.find((x) => x.scope.basis === 'grant')).toMatchObject({ scope: { grantId: grant.id, level: 'agents' }, approval: 'grant', for: { network: true } });
    expect(records.find((x) => x.via.ref === 'call-4')).toMatchObject({ action: 'read', scope: { basis: 'grant', grantId: grant.id, level: 'agents' }, outcome: 'allowed' });
    f.ctx.trust.withdraw(USER, grant.id);
    expect((await f.call('vault_read', { path: '05 - Timeline/2026-11.md' })).success).toBe(false);
    expect(f.paths(await f.call('vault_search', { query: 'needle-alpha' }))).toHaveLength(4);
  });

  it('a grant that does not say it holds with the network on does not reach an agent that is', async () => {
    const f = fixture({ access: 'standard', network: 'on' });
    f.ctx.trust.give(USER, { subject: { level: 'project', projectId: 'proj_a' }, scopes: [{ area: 'other' }], actions: ['read', 'search'] });
    expect(await f.call('vault_read', { path: '05 - Timeline/2026-11.md' })).toMatchObject({ success: false, text: expect.stringMatching(/not for an agent that can reach the network/) });
    expect(f.paths(await f.call('vault_search', { query: 'only-in-timeline' }))).toEqual([]);
  });

  it('a grant for one tool reaches only that tool', async () => {
    const f = fixture();
    f.ctx.trust.give(USER, { subject: { level: 'tool', holder: { kind: 'agent', id: f.agent.id }, tool: 'vault_search' }, scopes: [{ area: 'other' }], actions: ['search', 'read'] });
    expect(f.paths(await f.call('vault_search', { query: 'only-in-timeline' }))).toEqual(['05 - Timeline/2026-11.md']);
    expect((await f.call('vault_read', { path: '05 - Timeline/2026-11.md' })).success).toBe(false);
    expect((await f.call('vault_list', { folder: '05 - Timeline' })).json.notes).toEqual([]);
  });
});

describe('the same tools for an external assistant (the reader the MCP gateway will name)', () => {
  const forAura = (f: ReturnType<typeof fixture>) => {
    const tools = hostTools(vaultToolset(f.deps, { principal: () => f.ctx.trust.external('aura'), who: { kind: 'external', id: 'aura', via: 'mcp-gateway' }, via: (tool, callId) => ({ kind: 'gateway', tool, ref: callId }) }));
    return async (name: string, input: object, callId: string) => { const r = await tools.call(name, input, { callId }); return { ...r, json: r.success ? JSON.parse(r.text) : undefined }; };
  };

  it('has no default scope: nothing is found, listed or read until the owner grants it, and each refusal is recorded', async () => {
    const f = fixture(), aura = forAura(f);
    expect((await aura('vault_search', { query: 'needle-alpha' }, 'g1')).json.results).toEqual([]);
    expect((await aura('vault_list', {}, 'g2')).json.notes).toEqual([]);
    expect(await aura('vault_read', { path: '00 - Start Here/Home.md' }, 'g3')).toMatchObject({ success: false, text: expect.stringMatching(/An external assistant has no default scope.*needs a grant from the owner/) });
    expect(f.record()[0]).toMatchObject({ asked: { kind: 'external', id: 'aura' }, for: { kind: 'external', id: 'aura', network: true }, via: { kind: 'gateway', tool: 'vault_read', ref: 'g3' }, outcome: 'denied', approval: 'needed' });
  });

  it('with a grant it reaches exactly what the grant lists, and another assistant reaches nothing', async () => {
    const f = fixture(), aura = forAura(f);
    const grant = f.ctx.trust.give(USER, { subject: { level: 'agent', holder: { kind: 'external', id: 'aura' } }, scopes: [{ area: 'essentials' }], actions: ['read', 'search'], network: true });
    const found = await aura('vault_search', { query: 'needle-alpha' }, 'g1');
    expect(f.paths(found)).toEqual(['00 - Start Here/Home.md', '01 - Personal/Working Style.md']);
    expect((await aura('vault_read', { path: '00 - Start Here/Home.md' }, 'g2')).json.content).toContain('Start here');
    expect((await aura('vault_read', { path: '03 - Projects/Project A.md' }, 'g3')).success).toBe(false);
    expect(f.record().find((r) => r.via.ref === 'g2')).toMatchObject({ via: { kind: 'gateway' }, scope: { basis: 'grant', grantId: grant.id, level: 'agent' }, approval: 'grant', outcome: 'allowed' });
    const nova = hostTools(vaultToolset(f.deps, { principal: () => f.ctx.trust.external('nova'), who: { kind: 'external', id: 'nova', via: 'mcp-gateway' }, via: (tool, callId) => ({ kind: 'gateway', tool, ref: callId }) }));
    expect(JSON.parse((await nova.call('vault_search', { query: 'needle-alpha' }, { callId: 'n1' })).text).results).toEqual([]);
    // the grant for every agent the app runs never reaches an assistant
    f.ctx.trust.withdraw(USER, grant.id);
    f.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    expect((await aura('vault_search', { query: 'needle-alpha' }, 'g4')).json.results).toEqual([]);
  });
});
