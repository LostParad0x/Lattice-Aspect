import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DirectVaultWrites, directNote, type ReportedEvent } from '../vault/direct-writes.js';
import { VaultService } from '../vault.js';
import { MemoryService } from '../memory.js';
import { VAULT_WHO } from '../vault/types.js';
import { AcpUpdates } from '../agents/managed/acp-turn.js';
import type { RuntimeSink } from '../agents/managed/contract.js';
import { WHOLE_VAULT_FOR_AGENTS, decide, grantProblem, type AgentPrincipal } from '../../shared/trust.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';
import { testApp } from './helpers.js';

// Direct writes to the vault by Trusted agents (the owner, 2026-11-10): the trust model decides (Trusted approvals and a grant to propose), and what such an agent changes is kept
// and listed after its turn from a shadow taken before it. Temporary vaults only; no runtime is started here.
const USER = { kind: 'user' as const };
const FILES: Record<string, string> = {
  '00 - Start Here/Home.md': '# Home\n\nStart here.\n',
  '03 - Projects/Project A.md': '# Project A\n\nIntro.\n',
  '05 - Timeline/2026-11.md': '# November\n\n- 1st: started.\n',
  '.obsidian/app.json': '{"theme":"dark"}',
  'assets/diagram.png': 'not really a png',
};
const cleanup: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });

const session = (provider: ManagedSession['provider'], config: Partial<ManagedConfig> = {}): Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'> & { title: string } => ({ id: randomUUID().replace(/-/g, ''), provider, projectId: 'proj_a', title: `${provider} agent`, config: { model: 'm', policy: 'workspace', access: 'standard', network: 'on', trustRuntime: true, ...config } as ManagedConfig });

function fixture() {
  const h = testApp({ vault: true, vaultFiles: FILES });
  h.ctx.store.state.projects.push({ id: 'proj_a', name: 'Project A', vaultNotePath: '03 - Projects/Project A.md', archived: false } as never);
  const vault = h.config.vaultPath!, dw = h.ctx.directWrites;
  const abs = (rel: string) => path.join(vault, ...rel.split('/'));
  const read = (rel: string) => fs.readFileSync(abs(rel), 'utf8');
  const write = (rel: string, text: string) => { fs.mkdirSync(path.dirname(abs(rel)), { recursive: true }); fs.writeFileSync(abs(rel), text); };
  // a later modified time, as a real save a moment later would have
  let tick = Date.now() / 1000 + 10;
  const save = (rel: string, text: string) => { write(rel, text); tick += 5; fs.utimesSync(abs(rel), tick, tick); };
  const turnOf = (s: ReturnType<typeof session>, actionId = randomUUID()) => ({ sessionId: s.id, actionId, runtime: s.provider, title: s.title, projectId: 'proj_a', principal: h.ctx.trust.agent(s) });
  const direct = () => h.ctx.memory.list().filter((p) => p.appliedBy === 'direct');
  // what an ACP runtime (Grok here) reports for its own edit, deletion or move of these notes, through its adapter's mapping:
  // the only ground for saying a change was that agent's (review of 2026-11-10)
  const reports = (turn: { actionId: string }, rels: string[], kind: 'edit' | 'delete' = 'edit') => {
    const events: ReportedEvent[] = [];
    const updates = new AcpUpdates({ event: (e: ReportedEvent) => events.push(e) } as unknown as RuntimeSink, () => 'turn', 'Grok');
    rels.forEach((rel, i) => { updates.update({ sessionUpdate: 'tool_call', toolCallId: `${kind}-${i}`, title: `${kind} ${rel}`, kind, status: 'pending', locations: [{ path: abs(rel) }] }); updates.update({ sessionUpdate: 'tool_call_update', toolCallId: `${kind}-${i}`, status: 'completed' }); });
    for (const e of events) dw.observe(turn.actionId, 'grok', vault, e);
  };
  return { ...h, vault, dw, abs, read, write, save, turnOf, direct, reports, open: () => h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS) };
}

describe('the trust model: an agent writes notes itself only when Trusted and a grant lets it propose there', () => {
  const area = { kind: 'other' as const };
  const agent = (trusted: boolean): AgentPrincipal => ({ kind: 'agent', id: 'a'.repeat(32), runtime: 'grok', projectKeys: [], network: true, ...(trusted ? { trusted: true } : {}) });
  const grant = { id: 'tg_abcdef', revision: 1, subject: { level: 'agents' as const }, scopes: [{ area: 'all' as const }], actions: ['read' as const, 'search' as const, 'propose' as const], network: true, givenBy: { kind: 'user' as const }, givenAt: '2026-11-10T00:00:00.000Z', history: [] };

  it('decides "write" through decide(): not Trusted never; Trusted needs the grant; a grant without propose does not cover it', () => {
    const ask = (p: AgentPrincipal, grants: typeof grant[]) => decide({ principal: p, resource: { kind: 'vault', area }, action: 'write' }, { grants, now: Date.parse('2026-11-10T12:00:00Z') });
    expect(ask(agent(false), [grant])).toMatchObject({ allow: false, code: 'never', grantable: false });
    expect(ask(agent(true), [])).toMatchObject({ allow: false, code: 'outside-scope', grantable: true });
    expect(ask(agent(true), [grant])).toMatchObject({ allow: true, basis: 'grant', grantId: 'tg_abcdef', level: 'agents' });
    expect(ask(agent(true), [{ ...grant, actions: ['read', 'search'] as never }])).toMatchObject({ allow: false });
    // the network rule holds for writes as for reads: a grant not holding with the network on covers no online agent
    expect(ask(agent(true), [{ ...grant, network: false }])).toMatchObject({ allow: false, code: 'outside-scope' });
    // an external assistant and an observed session never write; the owner does
    expect(decide({ principal: { kind: 'external', id: 'aura' }, resource: { kind: 'vault', area }, action: 'write' }, { grants: [grant], now: 0 })).toMatchObject({ allow: false, code: 'never' });
    expect(decide({ principal: { kind: 'observed', id: 'x', runtime: 'claude' }, resource: { kind: 'vault', area }, action: 'write' }, { grants: [grant], now: 0 })).toMatchObject({ allow: false });
    expect(decide({ principal: USER, resource: { kind: 'vault', area }, action: 'write' }, { grants: [], now: 0 })).toMatchObject({ allow: true, basis: 'owner' });
  });

  it('no grant names "write" itself', () => {
    expect(grantProblem({ subject: { level: 'agents' }, scopes: [{ area: 'all' }], actions: ['write'], network: true }, 0)).toMatch(/give "propose"/);
  });

  it('writesVaultDirectly: Trusted in Standard Local, with or without a grant; not Within scope; Trusted held to its project only where a grant lets it propose', () => {
    const f = fixture(), trusted = session('grok', { approvals: 'trusted' }), scoped = session('grok', { approvals: 'scoped' });
    // Trusted approvals on an agent held to its project (Project Restricted): not open, so the owner's grant still decides
    const held = session('claude', { approvals: 'trusted', access: 'restricted' });
    // 2026-11-12: Trusted in Standard Local has the whole vault, no grant needed (the owner's Trusted Gemini agent was refused a note)
    expect(f.ctx.trust.writesVaultDirectly(trusted)).toBe(true);
    expect(f.ctx.trust.agent(trusted).open).toBe(true);
    expect(f.ctx.trust.agent(held).open).toBeUndefined();
    expect(f.ctx.trust.writesVaultDirectly(held)).toBe(false);
    const g = f.open();
    expect(f.ctx.trust.agent(trusted).trusted).toBe(true);
    expect(f.ctx.trust.writesVaultDirectly(trusted)).toBe(true);
    expect(f.ctx.trust.writesVaultDirectly(held)).toBe(true);
    expect(f.ctx.trust.writesVaultDirectly(scoped)).toBe(false);
    // Codex and Local Strata at their default approvals (Within scope, Ask) are not covered; their Trusted is (trusted-every-runtime.test.ts)
    expect(f.ctx.trust.writesVaultDirectly(session('codex'))).toBe(false);
    expect(f.ctx.trust.writesVaultDirectly(session('local', { access: 'restricted', localRuntime: 'strata' }))).toBe(false);
    // Trusted turned off on the same agent: closed at the next ask
    expect(f.ctx.trust.writesVaultDirectly({ ...trusted, config: { ...trusted.config, approvals: 'scoped' } })).toBe(false);
    f.ctx.trust.withdraw(USER, g.id);
    expect(f.ctx.trust.writesVaultDirectly(trusted)).toBe(true);
    expect(f.ctx.trust.writesVaultDirectly(held)).toBe(false);
    // reading and searching the whole vault without propose does not let it write
    f.ctx.trust.give(USER, { ...WHOLE_VAULT_FOR_AGENTS, actions: ['read', 'search'] });
    expect(f.ctx.trust.readsWholeVault(trusted)).toBe(true);
    expect(f.ctx.trust.writesVaultDirectly(held)).toBe(false);
  });
});

describe('which files are notes an agent may change', () => {
  it('notes only: no dot-folder or dot-file, no file that is not a note, no credential-like name', () => {
    for (const ok of ['Home.md', '03 - Projects/Project A.md', 'a/b/c.markdown', 'todo.txt', 'Credentials plan.md']) expect(directNote(ok), ok).toBe(true);
    for (const no of ['.obsidian/app.json', '.obsidian/notes.md', '.trash/old.md', '.git/HEAD', 'sub/.git/x.md', '.hidden.md', 'assets/diagram.png', 'data.json', 'keys/id_rsa notes.md', '', '../outside.md']) expect(directNote(no), no).toBe(false);
  });
});

describe('the shadow and the look after a turn', () => {
  it('lists what a turn changed, created and removed, each with the earlier content restorable, and nothing else', async () => {
    const f = fixture(); f.open();
    const s = session('grok', { approvals: 'trusted' }), turn = f.turnOf(s);
    expect(await f.dw.begin(turn)).toEqual({});
    expect(f.dw.open()).toEqual([turn.actionId]);
    // the runtime reports its own edits and its deletion of these notes (their changes are then its own)
    f.reports(turn, ['05 - Timeline/2026-11.md', '03 - Projects/New note.md']);
    f.reports(turn, ['00 - Start Here/Home.md'], 'delete');
    f.save('05 - Timeline/2026-11.md', '# November\n\n- 1st: started.\n- 10th: direct.\n');
    f.save('03 - Projects/New note.md', '# New\n');
    fs.rmSync(f.abs('00 - Start Here/Home.md'));
    // not notes, or excluded: never listed
    f.save('.obsidian/app.json', '{"theme":"light"}');
    f.save('assets/diagram.png', 'changed');
    f.save('.trash/old.md', 'gone');
    const out = await f.dw.end(turn.actionId);
    expect(out.map((c) => [c.path, c.change]).sort()).toEqual([['00 - Start Here/Home.md', 'removed'], ['03 - Projects/New note.md', 'created'], ['05 - Timeline/2026-11.md', 'changed']]);
    expect(f.dw.open()).toEqual([]);
    const listed = f.direct();
    expect(listed).toHaveLength(3);
    for (const p of listed) {
      expect(p).toMatchObject({ status: 'applied', appliedTo: 'canonical', appliedBy: 'direct', by: { kind: 'agent', id: s.id, runtime: 'grok', actionId: turn.actionId } });
      expect(p.reason).toMatch(/directly by .* · grok agent\./);
      expect(typeof p.versionId).toBe('string');
    }
    // the review shows the note as it was against the note as it is
    const changed = listed.find((p) => p.direct?.change === 'changed')!;
    expect(f.ctx.memory.preview(changed.id)).toMatchObject({ current: FILES['05 - Timeline/2026-11.md'], next: '# November\n\n- 1st: started.\n- 10th: direct.\n', stale: false });
    // undo each through the same undo the applied proposals use
    for (const p of listed) f.ctx.memory.undo(p.id);
    expect(f.read('05 - Timeline/2026-11.md')).toBe(FILES['05 - Timeline/2026-11.md']);
    expect(f.read('00 - Start Here/Home.md')).toBe(FILES['00 - Start Here/Home.md']);
    expect(fs.existsSync(f.abs('03 - Projects/New note.md'))).toBe(false);
    expect(f.ctx.memory.list().filter((p) => p.status === 'undone')).toHaveLength(3);
  });

  it('a note changed twice in a turn is one entry holding the note as it was before the turn; undo is refused once it changed since', async () => {
    const f = fixture(); f.open();
    const turn = f.turnOf(session('cursor', { approvals: 'trusted' }));
    await f.dw.begin(turn);
    f.save('03 - Projects/Project A.md', '# Project A\n\nFirst edit.\n');
    f.save('03 - Projects/Project A.md', '# Project A\n\nSecond edit.\n');
    expect(await f.dw.end(turn.actionId)).toHaveLength(1);
    const [p] = f.direct();
    expect(f.ctx.memory.preview(p!.id).current).toBe(FILES['03 - Projects/Project A.md']);
    // The owner edits it in Obsidian afterwards (no turn open): not listed, and the undo now refuses
    f.save('03 - Projects/Project A.md', '# Project A\n\nThe owner\'s edit.\n');
    expect(f.ctx.memory.preview(p!.id).stale).toBe(true);
    expect(() => f.ctx.memory.undo(p!.id)).toThrow(/changed since/);
    expect(f.read('03 - Projects/Project A.md')).toBe('# Project A\n\nThe owner\'s edit.\n');
    expect(f.direct()).toHaveLength(1);
  });

  it('is incremental while a turn is open: only a note whose size or modified time changed is read again', async () => {
    const f = fixture(); f.open();
    const s = session('grok', { approvals: 'trusted' });
    // the shadow is kept only while a turn needs it (review of 2026-11-10): the first turn copies every note
    const first = f.turnOf(s);
    await f.dw.begin(first);
    const spy = vi.spyOn(fs, 'readFileSync');
    const readsOfNotes = () => spy.mock.calls.map((c) => String(c[0])).filter((p) => p.startsWith(f.vault) && !p.includes('index.json'));
    const second = f.turnOf(s);
    await f.dw.begin(second);
    expect(readsOfNotes()).toEqual([]);
    f.save('05 - Timeline/2026-11.md', '# November\n\n- changed.\n');
    await f.dw.end(second.actionId);
    expect(readsOfNotes()).toEqual([f.abs('05 - Timeline/2026-11.md')]);
    await f.dw.end(first.actionId);
  });

  it('changes while no such turn runs are not listed: the next turn takes the notes as they are', async () => {
    const f = fixture(); f.open();
    const s = session('grok', { approvals: 'trusted' }), a = f.turnOf(s);
    await f.dw.begin(a); await f.dw.end(a.actionId);
    f.save('03 - Projects/Project A.md', '# Project A\n\nEdited in Obsidian.\n');
    fs.rmSync(f.abs('00 - Start Here/Home.md'));
    const b = f.turnOf(s);
    await f.dw.begin(b);
    expect(await f.dw.end(b.actionId)).toEqual([]);
    expect(f.direct()).toEqual([]);
  });

  it('two turns at once: a change is a turn\'s own when only it ran, and listed as changed during both, saying so, when both did', async () => {
    const f = fixture(); f.open();
    const sa = session('grok', { approvals: 'trusted' }), sb = session('grok', { approvals: 'trusted' });
    const a = f.turnOf(sa), b = f.turnOf(sb);
    await f.dw.begin(a);
    f.reports(a, ['00 - Start Here/Home.md']);
    f.save('00 - Start Here/Home.md', '# Home\n\nBy A alone.\n');
    await f.dw.begin(b);
    // both report an edit of this note: which one changed it cannot be told
    f.reports(a, ['03 - Projects/Project A.md']); f.reports(b, ['03 - Projects/Project A.md']);
    f.save('03 - Projects/Project A.md', '# Project A\n\nWhile both ran.\n');
    await f.dw.end(a.actionId);
    f.reports(b, ['05 - Timeline/2026-11.md']);
    f.save('05 - Timeline/2026-11.md', '# November\n\nBy B alone.\n');
    await f.dw.end(b.actionId);
    const by = (rel: string) => f.direct().find((p) => p.targetNotePath === rel)!;
    expect(by('00 - Start Here/Home.md').direct).toMatchObject({ during: [{ id: sa.id, actionId: a.actionId }] });
    expect(by('00 - Start Here/Home.md').direct?.together).toBeUndefined();
    expect(by('03 - Projects/Project A.md').direct).toMatchObject({ together: true, during: [{ id: sa.id }, { id: sb.id }] });
    expect(by('03 - Projects/Project A.md').reason).toMatch(/ran at once: which one changed it cannot be told/);
    expect(by('05 - Timeline/2026-11.md').direct).toMatchObject({ during: [{ id: sb.id, actionId: b.actionId }] });
    // each still undoes on its own
    f.ctx.memory.undo(by('03 - Projects/Project A.md').id);
    expect(f.read('03 - Projects/Project A.md')).toBe(FILES['03 - Projects/Project A.md']);
  });

  it('the app\'s own writes during a turn are not listed as the agent\'s; an agent\'s change just before one still is', async () => {
    const f = fixture(); f.open();
    const s = session('grok', { approvals: 'trusted' }), turn = f.turnOf(s);
    await f.dw.begin(turn);
    const home = f.ctx.vault.readNote(VAULT_WHO.ownerCli(), '00 - Start Here/Home.md');
    expect(f.ctx.vault.write(VAULT_WHO.ownerCli(), { path: '00 - Start Here/Home.md', content: '# Home\n\nThe owner saved this in the app.\n', baseHash: home.hash, why: 'editor' })).toMatchObject({ ok: true });
    // the agent changes a note, then the app writes over it (an applied proposal, say)
    f.save('03 - Projects/Project A.md', '# Project A\n\nThe agent\'s edit.\n');
    const a = f.ctx.vault.readNote(VAULT_WHO.ownerCli(), '03 - Projects/Project A.md');
    expect(f.ctx.vault.write(VAULT_WHO.ownerCli(), { path: '03 - Projects/Project A.md', content: '# Project A\n\nThe app\'s write.\n', baseHash: a.hash, why: 'proposal' })).toMatchObject({ ok: true });
    await f.dw.end(turn.actionId);
    const listed = f.direct();
    expect(listed.map((p) => p.targetNotePath)).toEqual(['03 - Projects/Project A.md']);
    expect(f.ctx.memory.preview(listed[0]!.id)).toMatchObject({ current: FILES['03 - Projects/Project A.md'], stale: true });
    expect(() => f.ctx.memory.undo(listed[0]!.id)).toThrow(/changed since/);
  });

  it('a turn the app never saw end (it stopped) ends at the next look, which lists what changed since it, claiming no author', async () => {
    const f = fixture(); f.open();
    const stale = f.turnOf(session('grok', { approvals: 'trusted' }));
    await f.dw.begin(stale);
    f.reports(stale, ['05 - Timeline/2026-11.md']);
    f.save('05 - Timeline/2026-11.md', '# November\n\n- written before the app stopped.\n');
    // the app starts again: a new instance over the same history store and shadow (its startup comparison is not run here)
    const again = new DirectVaultWrites({ vault: new VaultService(f.vault, { historyDir: path.dirname(f.ctx.vault.history!.dir) }), memory: f.ctx.memory, trust: f.ctx.trust, store: f.ctx.store });
    const next = f.turnOf(session('grok', { approvals: 'trusted' }));
    await again.begin(next);
    expect(again.open()).toEqual([next.actionId]);
    // what its runtime reported went with the run that stopped: no author is claimed
    expect(f.direct().map((p) => [p.targetNotePath, p.direct?.during[0]?.actionId, p.direct?.unfinished, p.by])).toEqual([['05 - Timeline/2026-11.md', stale.actionId, true, undefined]]);
    await again.end(next.actionId);
  });

  it('records each change in the trust model\'s record: action write, via the turn, the grant as its basis, paths and count, never text', async () => {
    const f = fixture(); const g = f.open();
    const s = session('grok', { approvals: 'trusted' }), turn = f.turnOf(s);
    await f.dw.begin(turn);
    f.reports(turn, ['05 - Timeline/2026-11.md', '03 - Projects/Second.md']);
    f.save('05 - Timeline/2026-11.md', '# November\n\nSECRET-LOOKING-TEXT-THAT-STAYS-IN-THE-NOTE\n');
    f.save('03 - Projects/Second.md', '# Second\n');
    // a third note changed by something else: listed, but no agent's write in the record
    f.save('00 - Start Here/Home.md', '# Home\n\nThe owner, meanwhile.\n');
    await f.dw.end(turn.actionId);
    expect(f.direct()).toHaveLength(3);
    const records = f.ctx.trust.audit.read({ limit: 50 }).records.filter((r) => r.action === 'write');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ action: 'write', via: { kind: 'turn', ref: turn.actionId }, scope: { basis: 'trusted' }, outcome: 'allowed', for: { kind: 'agent', id: s.id, runtime: 'grok' }, matched: { count: 2 } });
    expect(records[0]!.matched.paths.sort()).toEqual(['03 - Projects/Second.md', '05 - Timeline/2026-11.md']);
    const raw = fs.readdirSync(path.join(f.config.dataDir, 'trust', 'audit')).map((n) => fs.readFileSync(path.join(f.config.dataDir, 'trust', 'audit', n), 'utf8')).join('\n');
    expect(raw).not.toContain('SECRET-LOOKING-TEXT');
  });
});

describe('a vault larger than the history store\'s limit', () => {
  it('is said plainly, the turn runs, and a note without a copy is listed but cannot be undone', async () => {
    const f = fixture(); f.open();
    const historyDir = path.join(f.root, 'small-history');
    const vault = new VaultService(f.vault, { historyDir, history: { maxBytes: 1 } });
    const memory = new MemoryService(f.ctx.store, f.config, vault);
    const dw = new DirectVaultWrites({ vault, memory, trust: f.ctx.trust, store: f.ctx.store });
    // 1 MiB is the smallest limit: two notes of 700 kB do not both fit
    f.save('big/one.md', `# One\n${'a'.repeat(700 * 1024)}\n`);
    f.save('big/two.md', `# Two\n${'b'.repeat(700 * 1024)}\n`);
    const turn = f.turnOf(session('grok', { approvals: 'trusted' }));
    const { notice } = await dw.begin(turn);
    expect(notice).toMatch(/larger than the vault history's limit \(1\.0 MB\): 1 note has no copy/);
    expect(notice).toMatch(/The turn runs\.$/);
    f.save('big/one.md', '# One\n\nshort now\n');
    f.save('big/two.md', '# Two\n\nshort now\n');
    await dw.end(turn.actionId);
    const listed = memory.list().filter((p) => p.appliedBy === 'direct');
    expect(listed).toHaveLength(2);
    const withCopy = listed.filter((p) => typeof p.versionId === 'string'), without = listed.filter((p) => p.versionId === null);
    expect(withCopy).toHaveLength(1);
    expect(without).toHaveLength(1);
    expect(without[0]!.statusDetail).toMatch(/no copy of this note was kept: this change cannot be undone/);
    expect(() => memory.undo(without[0]!.id)).toThrow(/nothing to undo/);
  });
});
