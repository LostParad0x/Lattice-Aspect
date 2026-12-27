import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { call, NO_PAGE_KEY, pageCookieOf, testApp } from './helpers.js';
import { GATEWAY_ROUTES } from '../app.js';
import { changeRow, VaultChanges } from '../vault/changes.js';
import { VaultApprovals, APPROVALS_SCHEMA_VERSION } from '../vault/approvals.js';
import { VAULT_WHO } from '../vault/types.js';
import { VAULT_CHANGES_LIMITS } from '../../shared/vault-changes.js';
import type { MemoryProposal } from '../../shared/types.js';
import { directChange, TURN_A, TURN_B } from './direct-change-fixture.js';

// Vault changes (owner, 2026-11-10): every change to a note the app knows of, from the memory queue, grouped by note like
// a commit, approved by the owner, discarded through the queue's own undo. A disposable app with a temporary vault; no
// runtime, no real vault, no git here (vault-changes-git.test.ts has the repository).
// no repository above the temp folder is ever seen, so nothing here can reach git (the vault is not a repository)
const ceilingBefore = process.env.GIT_CEILING_DIRECTORIES;
process.env.GIT_CEILING_DIRECTORIES = [os.tmpdir(), path.dirname(os.tmpdir()), os.homedir()].join(path.delimiter);
afterAll(() => { if (ceilingBefore === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = ceilingBefore; });
const ORIGIN = 'http://127.0.0.1:4871';
const A = '03 - Projects/Project A.md', T = '05 - Timeline/2026-11.md', N = '03 - Projects/New idea.md';
const FILES: Record<string, string> = {
  [A]: '---\ntype: project\n---\n# Project A\n\nIntro.\n\n## Status\n\nGreen.\n\n## Next\n\n- Ship it\n',
  [T]: '# November\n\n- 1st: started.\n',
};
const USER = { kind: 'user' as const };
const BY = { kind: 'agent' as const, id: 'ag_builder_0001', runtime: 'claude', title: 'Builder' };

function fixture() {
  const h = testApp({ vault: true, vaultFiles: FILES });
  const cookie = pageCookieOf(h.ctx);
  const page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  const abs = (rel: string) => path.join(h.config.vaultPath!, ...rel.split('/'));
  const note = (rel: string) => fs.readFileSync(abs(rel), 'utf8');
  const hashOf = (rel: string) => h.ctx.vault.readNote(VAULT_WHO.ownerCli(), rel).hash;
  /** An agent's change, applied at once by the owner's standing choice (as vault_propose does with it on). */
  const agent = (target: string, text: string, opts: { section?: string; create?: boolean; reason?: string; by?: typeof BY } = {}) => {
    const p = h.ctx.memory.create({ targetNotePath: target, section: opts.section ?? null, proposedText: text, reason: opts.reason ?? 'Keep the note current.', source: { origin: 'agent', name: 'builder' }, by: opts.by ?? BY, ...(opts.create ? { create: true } : {}), ...(opts.section ? { baseVersion: hashOf(target) } : {}) });
    const r = h.ctx.memory.applyAtOnce(p.id);
    if (!r.applied) throw new Error(r.reason);
    return r.proposal;
  };
  const waiting = (target: string, text: string) => h.ctx.memory.create({ targetNotePath: target, section: null, proposedText: text, reason: 'A thought for later.', source: { origin: 'agent', name: 'scout' }, by: { ...BY, id: 'ag_scout_00002', runtime: 'codex', title: 'Scout' } });
  const get = async (url: string) => call(h.app, 'GET', url, undefined, { cookie });
  const view = async (q = '') => (await get(`/api/vault/changes${q}`)).json;
  h.ctx.trust.setWriteback(USER, 'apply');
  return { ...h, cookie, page, abs, note, hashOf, agent, waiting, get, view };
}

describe('a queue record as a change', () => {
  const base = { id: 'mp_1', targetNotePath: 'a/B.md', baseHash: 'x', section: null, originalExcerpt: '', proposedText: 'p', reason: 'r', source: { origin: 'agent', name: 'n' }, createdAt: '2026-11-10T10:00:00.000Z', updatedAt: '2026-11-10T10:00:00.000Z' };
  it('reads each state the queue writes', () => {
    const state = (extra: object) => changeRow({ ...base, ...extra })!;
    expect(state({ status: 'proposed' })).toMatchObject({ state: 'waiting', written: false, kind: 'append', title: 'B', folder: 'a' });
    expect(state({ status: 'approved' })).toMatchObject({ state: 'waiting', written: false });
    expect(state({ status: 'stale' })).toMatchObject({ state: 'stale', written: false });
    expect(state({ status: 'rejected' })).toMatchObject({ state: 'rejected', written: false });
    expect(state({ status: 'applied', appliedTo: 'canonical', appliedBy: 'standing', versionId: 'v1', appliedAt: '2026-11-10T11:00:00.000Z' })).toMatchObject({ state: 'applied-at-once', written: true, approved: false, at: '2026-11-10T11:00:00.000Z' });
    expect(state({ status: 'applied', appliedTo: 'canonical', appliedBy: 'owner', versionId: 'v1' })).toMatchObject({ state: 'applied-by-you', written: true, approved: true });
    // before 2026-11-10 only the owner applied, and nothing said so
    expect(state({ status: 'applied', appliedTo: 'canonical' })).toMatchObject({ state: 'applied-by-you' });
    expect(state({ status: 'applied', appliedTo: 'scratch', appliedBy: 'owner' })).toMatchObject({ written: false });
    expect(state({ status: 'undone', undoneAt: '2026-11-10T12:00:00.000Z' })).toMatchObject({ state: 'undone' });
    expect(state({ status: 'applied', appliedTo: 'canonical', appliedBy: 'standing', versionId: 'v1' }).who).toEqual({ kind: 'other', name: 'n' });
    expect(state({ status: 'proposed', source: { origin: 'user', name: 'user' } }).who).toEqual({ kind: 'owner' });
    expect(state({ status: 'proposed', by: BY }).who).toEqual({ kind: 'agent', id: BY.id, runtime: 'claude', title: 'Builder' });
    expect(state({ status: 'proposed', section: 'Status' }).kind).toBe('section');
    expect(state({ status: 'proposed', create: true }).kind).toBe('new-note');
    expect(changeRow({ ...base, status: 'applied', appliedBy: 'owner', appliedTo: 'canonical' }, (id) => (id === 'mp_1' ? 'vca_1' : undefined))).toMatchObject({ approvalId: 'vca_1' });
  });

  it('shows a kind or state it does not know as changed, keeping what the record said; drops nothing silently', () => {
    // records a newer build might write: a kind, a status and an applier this build does not know
    expect(changeRow({ id: 'zz_1', targetNotePath: 'q\\R.md', kind: 'merge', status: 'mystery', versionId: 'v2' })).toMatchObject({ kind: 'changed', kindRaw: 'merge', state: 'changed', written: true, status: 'mystery', path: 'q/R.md' });
    expect(changeRow({ id: 'zz_2', targetNotePath: 'q/R.md', kind: 'delete', status: 'applied', appliedTo: 'canonical', appliedBy: 'future-mode' })).toMatchObject({ kind: 'removed', state: 'changed', written: true, who: { kind: 'other' } });
    expect(changeRow({ id: 'zz_3', targetNotePath: 'q/R.md' })).toMatchObject({ kind: 'changed', state: 'changed', written: false, who: { kind: 'other', name: 'Someone' } });
    expect(changeRow({ targetNotePath: 'q/R.md' })).toBeUndefined();
    expect(changeRow({ id: 'x' })).toBeUndefined();
    expect(changeRow(null)).toBeUndefined();
  });
});

describe('the view of every change', () => {
  it('lists each state newest first, with the filters, and counts what it cannot read', async () => {
    const f = fixture();
    const one = f.agent(T, '- 10th: landed.');
    const two = f.agent(A, '## Status\n\nAmber: the router needs work.\n', { section: 'Status', by: { ...BY, id: 'ag_other_00003', runtime: 'codex', title: 'Reviewer' } });
    const wait = f.waiting(A, '- Think about the API');
    const rejected = f.waiting(T, '- Not this');
    f.ctx.memory.review(rejected.id, 'rejected');
    // a record of a kind this build does not know, and one with no note
    const future = Date.now() + 60_000;
    f.ctx.store.mutate((s) => { s.memoryProposals.push({ id: 'de_future', targetNotePath: 'Inbox/Later.md', kind: 'rewrite', status: 'applied', appliedTo: 'canonical', appliedBy: 'future-mode', appliedAt: new Date(future).toISOString(), by: BY } as unknown as MemoryProposal); s.memoryProposals.push({ id: 'broken' } as unknown as MemoryProposal); });
    const v = await f.view();
    expect(v.unreadable).toBe(1);
    expect(v.rows.map((r: { id: string }) => r.id)).toEqual(expect.arrayContaining([one.id, two.id, wait.id, rejected.id, 'de_future']));
    expect(v.rows[0]).toMatchObject({ id: 'de_future', kind: 'changed', kindRaw: 'rewrite', state: 'changed' });
    expect(v.rows.find((r: { id: string }) => r.id === two.id)).toMatchObject({ kind: 'section', section: 'Status', state: 'applied-at-once', who: { kind: 'agent', runtime: 'codex', title: 'Reviewer' }, reason: 'Keep the note current.', approved: false });
    expect(v.proposed.map((r: { id: string }) => r.id)).toEqual([wait.id]);
    expect(v.counts).toMatchObject({ proposed: 1, approvals: 0 });
    // the filters
    expect((await f.view('?state=needs-you')).rows.map((r: { id: string }) => r.id)).toEqual([wait.id]);
    expect((await f.view('?state=rejected')).rows.map((r: { id: string }) => r.id)).toEqual([rejected.id]);
    expect((await f.view('?state=unreviewed')).rows.map((r: { id: string }) => r.id).sort()).toEqual([one.id, two.id, 'de_future'].sort());
    expect((await f.view('?agent=codex')).rows.map((r: { id: string }) => r.id).sort()).toEqual([two.id, wait.id, rejected.id].sort());
    expect((await f.view(`?agent=${BY.id}`)).rows.map((r: { id: string }) => r.id).sort()).toEqual([one.id, 'de_future'].sort());
    expect((await f.view('?note=timeline')).rows.map((r: { id: string }) => r.id).sort()).toEqual([one.id, rejected.id].sort());
    expect((await f.view(`?since=${encodeURIComponent(new Date(future - 1000).toISOString())}`)).rows.map((r: { id: string }) => r.id)).toEqual(['de_future']);
    const cut = await f.view('?limit=2');
    expect([cut.rows.length, cut.truncated]).toEqual([2, true]);
    for (const bad of ['state=maybe', 'limit=0', `limit=${VAULT_CHANGES_LIMITS.rows + 1}`, 'since=yesterday', 'agent=a b', 'other=1']) expect((await f.get(`/api/vault/changes?${bad}`)).status, bad).toBe(400);
  });

  it('groups the notes to approve: several changes to one note are one row from the version before the first to the note now', async () => {
    const f = fixture();
    const before = f.note(A);
    const one = f.agent(A, '## Status\n\nAmber.\n', { section: 'Status' });
    const two = f.agent(A, '- Second thought', { reason: 'Another line.' });
    const made = f.agent(N, '# New idea\n\nA fresh note.\n', { create: true });
    const v = await f.view();
    expect(v.counts).toMatchObject({ notes: 2, changes: 3 });
    const a = v.notes.find((g: { path: string }) => g.path === A), n = v.notes.find((g: { path: string }) => g.path === N);
    expect(a).toMatchObject({ mark: 'changed', title: 'Project A', folder: '03 - Projects', baseline: { existed: true, versionId: one.versionId }, current: { exists: true, hash: f.hashOf(A) } });
    expect(a.changes.map((c: { id: string }) => c.id)).toEqual([one.id, two.id]);
    expect(n).toMatchObject({ mark: 'new', baseline: { existed: false }, current: { exists: true } });
    expect(n.changes.map((c: { id: string }) => c.id)).toEqual([made.id]);
    const diff = (await f.get(`/api/vault/changes/note?path=${encodeURIComponent(A)}`)).json;
    expect(diff.before).toEqual({ text: before, exists: true, truncated: false });
    expect(diff.after.text).toBe(f.note(A));
    expect(diff.after.text).toContain('Amber.');
    expect(diff.after.text).toContain('- Second thought');
    expect(diff.discard).toEqual({ ok: true });
    const fresh = (await f.get(`/api/vault/changes/note?path=${encodeURIComponent(N)}`)).json;
    expect(fresh.before).toEqual({ text: '', exists: false, truncated: false });
    expect(fresh.after.text).toContain('A fresh note.');
    // one change on its own, before and after
    const single = (await f.get(`/api/vault/changes/${two.id}`)).json;
    expect(single.before.text).toContain('Amber.');
    expect(single.before.text).not.toContain('Second thought');
    expect(single.after.text).toContain('Second thought');
    expect((await f.get('/api/vault/changes/note?path=nowhere.md')).status).toBe(404);
    expect((await f.get('/api/vault/changes/nope_1')).status).toBe(404);
  });

  it('a note removed since is marked removed; one with no earlier version kept says so', async () => {
    const f = fixture();
    f.agent(T, '- 10th: landed.');
    fs.rmSync(f.abs(T));
    // a change made while a turn ran, of which no copy of the note as it was before was kept (the real recording function)
    fs.appendFileSync(f.abs(A), '- changed during a turn\n');
    f.ctx.memory.recordDirect({ path: A, change: 'changed', versionId: null, earlierHash: null, replacedBy: f.hashOf(A), during: [TURN_A], noCopy: 'No copy was kept.' });
    const v = await f.view();
    expect(v.notes.find((g: { path: string }) => g.path === T)).toMatchObject({ mark: 'removed', current: { exists: false, hash: null } });
    expect(v.notes.find((g: { path: string }) => g.path === A)).toMatchObject({ mark: 'changed', baseline: null });
    const removed = (await f.get(`/api/vault/changes/note?path=${encodeURIComponent(T)}`)).json;
    expect(removed.after).toEqual({ text: '', exists: false, truncated: false });
    expect(removed.before.text).toBe(FILES[T]);
    expect(removed.discard).toMatchObject({ ok: false, why: expect.stringContaining('was removed after') });
    const nobase = (await f.get(`/api/vault/changes/note?path=${encodeURIComponent(A)}`)).json;
    expect(nobase.before).toBeNull();
    expect(nobase.note).toMatch(/No earlier version of this note was kept/);
    expect(nobase.discard).toMatchObject({ ok: false, why: 'Changed during the turn of Claude · Builder (who changed it cannot be told), and no copy of the note as it was before was kept, so it cannot be put back. Open the note to change it yourself.' });
  });

  it('bounds each side of a diff and says it was cut', async () => {
    const f = fixture();
    const big = `# Big\n\n${'x'.repeat(VAULT_CHANGES_LIMITS.textChars + 500)}\n`;
    fs.writeFileSync(f.abs('Big.md'), big);
    f.agent('Big.md', '- more');
    const d = (await f.get(`/api/vault/changes/note?path=${encodeURIComponent('Big.md')}`)).json;
    expect(d.before.truncated).toBe(true);
    expect(d.before.text.length).toBe(VAULT_CHANGES_LIMITS.textChars);
    expect(d.after.truncated).toBe(true);
    expect(d.after.text.length).toBeLessThanOrEqual(VAULT_CHANGES_LIMITS.textChars);
  });

  it('answers only what the app\'s page holds', async () => {
    const f = fixture();
    for (const url of ['/api/vault/changes', `/api/vault/changes/note?path=${encodeURIComponent(A)}`, '/api/vault/changes/history', '/api/vault/changes/git', '/api/vault/changes/mp_x'])
      expect((await call(f.app, 'GET', url, undefined, NO_PAGE_KEY)).status, url).toBe(403);
    expect(f.app.routes.some((r) => r.path.startsWith(GATEWAY_ROUTES) && /vault\/changes|approve/.test(r.path))).toBe(false);
  });
});

describe('approving', () => {
  it('records the ticked notes together; they leave Changes and enter the History; nothing in the vault changes', async () => {
    const f = fixture();
    const one = f.agent(A, '## Status\n\nAmber.\n', { section: 'Status' });
    f.agent(T, '- 10th: landed.');
    const v = await f.view();
    const g = v.notes.find((x: { path: string }) => x.path === A);
    const vaultBefore = f.note(A);
    const r = await call(f.app, 'POST', '/api/vault/changes/approve', { notes: [{ path: A, hash: g.current.hash, changes: [one.id] }], summary: 'Update Project A', description: 'The status is amber now.' }, f.page);
    expect(r.status).toBe(200);
    expect(r.json.approval).toMatchObject({ summary: 'Update Project A', description: 'The status is amber now.', by: { kind: 'user' }, notes: [{ path: A, changes: [one.id], before: { versionId: one.versionId, existed: true }, after: { exists: true, hash: g.current.hash }, agents: ['Claude · Builder'] }] });
    // the vault is not a git repository here: the approval stays in the app, kept, with no commit
    expect(r.json.approval.commit).toMatchObject({ state: 'kept' });
    expect(f.note(A)).toBe(vaultBefore);
    const after = await f.view();
    expect(after.notes.map((x: { path: string }) => x.path)).toEqual([T]);
    expect(after.counts).toMatchObject({ notes: 1, approvals: 1 });
    expect(after.rows.find((x: { id: string }) => x.id === one.id)).toMatchObject({ approved: true, approvalId: r.json.approval.id });
    const history = (await f.get('/api/vault/changes/history')).json.entries;
    expect(history[0]).toMatchObject({ kind: 'approval', summary: 'Update Project A', notes: [{ path: A, mark: 'changed' }], agents: ['Claude · Builder'] });
    const asApproved = (await f.get(`/api/vault/changes/history/${r.json.approval.id}?path=${encodeURIComponent(A)}`)).json;
    expect(asApproved.before.text).toBe(FILES[A]);
    expect(asApproved.after.text).toBe(vaultBefore);
    // durable: a new start reads it
    expect(new VaultApprovals(f.config.dataDir).coveredBy(one.id)).toBe(r.json.approval.id);
    // once approved, the same note cannot be approved again; a note that changed since is refused
    expect((await call(f.app, 'POST', '/api/vault/changes/approve', { notes: [{ path: A, hash: g.current.hash }], summary: 'Again' }, f.page))).toMatchObject({ status: 409, json: { error: expect.stringMatching(/no changes waiting/) } });
    const t = after.notes[0];
    fs.appendFileSync(f.abs(T), '- an edit in Obsidian\n');
    expect((await call(f.app, 'POST', '/api/vault/changes/approve', { notes: [{ path: T, hash: t.current.hash }], summary: 'T' }, f.page))).toMatchObject({ status: 409, json: { error: `${T} changed since you looked at it. Look at it again; nothing was approved.` } });
    expect((await call(f.app, 'POST', '/api/vault/changes/approve', { notes: [{ path: T, hash: f.hashOf(T) }], summary: '  ' }, f.page)).status).toBe(400);
  });

  it('only with the owner\'s proof: the page key, the app\'s own origin and this start\'s approval token', async () => {
    const f = fixture();
    f.agent(T, '- 10th: landed.');
    const g = (await f.view()).notes[0];
    const input = { notes: [{ path: T, hash: g.current.hash }], summary: 'Update the timeline' };
    for (const [name, headers] of [['no page key', { ...f.page, ...NO_PAGE_KEY }], ['no token', { origin: ORIGIN }], ['an earlier start\'s token', { origin: ORIGIN, 'x-agentic-os-approval': 'old' }], ['another origin', { origin: 'http://evil.example', 'x-agentic-os-approval': f.ctx.orchestration.approvalToken }], ['no origin', { 'x-agentic-os-approval': f.ctx.orchestration.approvalToken }]] as Array<[string, Record<string, string>]>) {
      for (const [url, payload] of [['/api/vault/changes/approve', input], ['/api/vault/changes/discard', { path: T, hash: g.current.hash }], ['/api/vault/changes/push', {}], ['/api/vault/changes/approvals/vca_x/commit', {}], ['/api/vault/changes/history/vca_x/discard', { path: T }], ['/api/vault/changes/proposals/mp_x/reject', {}]] as Array<[string, object]>)
        expect((await call(f.app, 'POST', url, payload, headers)).status, `${name} ${url}`).toBe(403);
    }
    expect((await f.view()).counts.approvals).toBe(0);
    for (const bad of [{}, { ...input, by: 'agent' }, { ...input, notes: [] }, { ...input, notes: [{ path: T, hash: 'zz' }] }, { ...input, summary: 'x'.repeat(201) }]) expect((await call(f.app, 'POST', '/api/vault/changes/approve', bad, f.page)).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
    expect((await call(f.app, 'POST', '/api/vault/changes/approve', input, f.page)).status).toBe(200);
  });
});

describe('the approvals store', () => {
  const record = (id: string, change: string) => ({ id, at: '2026-11-10T10:00:00.000Z', by: { kind: 'user' as const }, summary: 'S', notes: [{ path: 'a.md', title: 'a', changes: [change], before: null, after: { hash: null, exists: true }, agents: [] }] });
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aos-approvals-'));

  it('only the owner adds to it, it survives a new start, and a save that fails approves nothing', () => {
    const d = dir();
    try {
      const s = new VaultApprovals(d);
      for (const by of [undefined, { kind: 'agent', id: 'x' }, { kind: 'external', id: 'aura' }, { kind: 'device' }] as never[]) expect(() => s.addApproval(by, record('vca_1', 'mp_1'))).toThrow(/Only the owner/);
      expect(fs.existsSync(s.file)).toBe(false);
      s.addApproval(USER, record('vca_1', 'mp_1'));
      expect(JSON.parse(fs.readFileSync(s.file, 'utf8'))).toMatchObject({ schemaVersion: APPROVALS_SCHEMA_VERSION, approvals: [{ id: 'vca_1' }], discards: [] });
      expect(new VaultApprovals(d).coveredBy('mp_1')).toBe('vca_1');
      expect(() => s.addApproval(USER, record('vca_2', 'mp_1'))).toThrow(/already approved/);
      const failing = new VaultApprovals(d, Date.now, () => { throw new Error('disk full'); });
      expect(() => failing.addApproval(USER, record('vca_3', 'mp_3'))).toThrow(/could not be saved \(disk full\), so nothing was approved/);
      expect(failing.coveredBy('mp_3')).toBeUndefined();
      expect(new VaultApprovals(d).coveredBy('mp_3')).toBeUndefined();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  it('a newer build\'s file is left untouched and nothing is approved over it; an unreadable one is set aside', () => {
    const d = dir();
    try {
      const file = path.join(d, 'vault-changes', 'approvals.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const newer = JSON.stringify({ schemaVersion: APPROVALS_SCHEMA_VERSION + 1, approvals: [record('vca_9', 'mp_9')], discards: [], more: 'from the future' });
      fs.writeFileSync(file, newer);
      const s = new VaultApprovals(d);
      expect(s.unavailable).toMatch(/newer Lattice Aspect \(schema 2\)/);
      expect(s.coveredBy('mp_9')).toBeUndefined();
      expect(() => s.addApproval(USER, record('vca_1', 'mp_1'))).toThrow(/newer Lattice Aspect/);
      expect(fs.readFileSync(file, 'utf8')).toBe(newer);
      fs.writeFileSync(file, '{not json');
      const t = new VaultApprovals(d);
      expect(t.recovery).toMatch(/could not be read .* set aside as approvals\.json\.unreadable-/);
      expect(fs.existsSync(file)).toBe(false);
      t.addApproval(USER, record('vca_1', 'mp_1'));
      expect(new VaultApprovals(d).coveredBy('mp_1')).toBe('vca_1');
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

describe('discarding', () => {
  it('puts a note back as it was before its unapproved changes, newest first through the queue\'s undo', async () => {
    const f = fixture();
    const one = f.agent(A, '## Status\n\nAmber.\n', { section: 'Status' });
    const two = f.agent(A, '- Second thought');
    const g = (await f.view()).notes[0];
    const r = await call(f.app, 'POST', '/api/vault/changes/discard', { path: A, hash: g.current.hash, changes: [one.id, two.id] }, f.page);
    expect(r).toMatchObject({ status: 200, json: { discard: { path: A, undone: [two.id, one.id], complete: true } } });
    expect(f.note(A)).toBe(FILES[A]);
    expect(f.ctx.memory.get(one.id).status).toBe('undone');
    const v = await f.view();
    expect(v.notes).toEqual([]);
    const history = (await f.get('/api/vault/changes/history')).json.entries;
    expect(history[0]).toMatchObject({ kind: 'discard', summary: 'Discarded the changes to Project A' });
    // the undos it made are not listed again as undone elsewhere
    expect(history.filter((e: { kind: string }) => e.kind === 'undone')).toEqual([]);
  });

  it('refuses, writing nothing, when the note changed after the changes', async () => {
    const f = fixture();
    f.agent(T, '- 10th: landed.');
    fs.appendFileSync(f.abs(T), '- typed in Obsidian\n');
    const g = (await f.view()).notes[0];
    const edited = f.note(T);
    const r = await call(f.app, 'POST', '/api/vault/changes/discard', { path: T, hash: g.current.hash }, f.page);
    expect(r).toMatchObject({ status: 409, json: { error: `${T} changed after the last of these changes, so putting it back would lose that. Nothing would be written.` } });
    expect(f.note(T)).toBe(edited);
  });

  it('discarding approved changes is a new change on top, listed under Changes again', async () => {
    const f = fixture();
    const one = f.agent(T, '- 10th: landed.');
    const approved = (await call(f.app, 'POST', '/api/vault/changes/approve', { notes: [{ path: T, hash: f.hashOf(T) }], summary: 'Timeline' }, f.page)).json.approval;
    const r = await call(f.app, 'POST', `/api/vault/changes/history/${approved.id}/discard`, { path: T }, f.page);
    expect(r).toMatchObject({ status: 200, json: { discard: { fromApproval: approved.id, undone: [one.id] } } });
    expect(f.note(T)).toBe(FILES[T]);
    const v = await f.view();
    expect(v.notes).toHaveLength(1);
    expect(v.notes[0]).toMatchObject({ path: T, mark: 'changed', changes: [{ kind: 'restored', state: 'put-back', who: { kind: 'owner' } }] });
    const diff = (await f.get(`/api/vault/changes/note?path=${encodeURIComponent(T)}`)).json;
    expect(diff.before.text).toContain('- 10th: landed.');
    expect(diff.after.text).toBe(FILES[T]);
    expect(diff.discard).toMatchObject({ ok: false, why: expect.stringContaining('You put this note back yourself') });
    expect((await call(f.app, 'POST', `/api/vault/changes/history/${approved.id}/discard`, { path: T }, f.page)).status).toBe(409);
    // approving the note put back covers it
    const again = await call(f.app, 'POST', '/api/vault/changes/approve', { notes: [{ path: T, hash: f.hashOf(T) }], summary: 'Back as it was' }, f.page);
    expect(again.status).toBe(200);
    expect((await f.view()).notes).toEqual([]);
  });
});

describe('proposals waiting for the owner', () => {
  it('apply (approving first), reject and re-base from the panel, with the queue\'s own refusals', async () => {
    const f = fixture();
    f.ctx.trust.setWriteback(USER, 'ask');
    const w = f.waiting(T, '- 11th: reviewed.');
    const diff = (await f.get(`/api/vault/changes/${w.id}`)).json;
    expect(diff.before.text).toBe(FILES[T]);
    expect(diff.after.text).toContain('- 11th: reviewed.');
    expect(diff.stale).toBe(false);
    // with the choice off and no folder made editable, the queue refuses with its own sentence and the proposal stays approved
    const refused = await call(f.app, 'POST', `/api/vault/changes/proposals/${w.id}/apply`, {}, f.page);
    expect(refused).toMatchObject({ status: 501, json: { error: expect.stringContaining('not in a notes folder you made editable') } });
    expect(f.ctx.memory.get(w.id).status).toBe('approved');
    f.ctx.files.setVaultWritable(['05 - Timeline']);
    const applied = await call(f.app, 'POST', `/api/vault/changes/proposals/${w.id}/apply`, {}, f.page);
    expect(applied.status).toBe(200);
    expect(f.note(T)).toContain('- 11th: reviewed.');
    // applied by the owner himself: seen already, so it is in the History, not in Changes
    expect((await f.view()).notes).toEqual([]);
    expect((await f.get('/api/vault/changes/history')).json.entries[0]).toMatchObject({ kind: 'applied', summary: 'Applied added at the end to 2026-11' });
    const r = f.waiting(A, '- No');
    expect((await call(f.app, 'POST', `/api/vault/changes/proposals/${r.id}/reject`, {}, f.page)).json).toMatchObject({ status: 'rejected' });
    expect((await call(f.app, 'POST', `/api/vault/changes/proposals/${r.id}/apply`, {}, f.page))).toMatchObject({ status: 409, json: { error: 'This proposal is rejected, so it cannot be applied.' } });
  });
});

describe('the class without routes', () => {
  it('refuses anyone but the owner even from code inside the service', async () => {
    const f = fixture();
    f.agent(T, '- 10th');
    const changes = new VaultChanges({ memory: f.ctx.memory, vault: f.ctx.vault, approvals: new VaultApprovals(f.config.dataDir) });
    const g = (await changes.view()).notes[0]!;
    for (const by of [undefined, { kind: 'agent', id: 'a' }, { kind: 'external', id: 'aura' }] as never[]) {
      expect(() => changes.approve(by, { notes: [{ path: T, hash: g.current.hash }], summary: 'S' })).toThrow(/Only the owner/);
      await expect(changes.discard(by, { path: T, hash: g.current.hash })).rejects.toThrow(/Only the owner/);
      await expect(changes.approveAndCommit(by, { notes: [{ path: T, hash: g.current.hash }], summary: 'S' })).rejects.toThrow(/Only the owner/);
    }
    expect(f.note(T)).toContain('- 10th');
  });
});

describe('without git: what else stays right', () => {
  it('an Undo in Memory review of a change he approved is a new change on top, put back by him', async () => {
    const f = fixture();
    const one = f.agent(T, '- 10th: landed.');
    const approved = (await call(f.app, 'POST', '/api/vault/changes/approve', { notes: [{ path: T, hash: f.hashOf(T) }], summary: 'Timeline' }, f.page)).json.approval;
    expect((await f.view()).notes).toEqual([]);
    f.ctx.memory.undo(one.id);
    expect(f.note(T)).toBe(FILES[T]);
    const v = await f.view();
    expect(v.notes).toHaveLength(1);
    expect(v.notes[0]).toMatchObject({ path: T, source: 'app', changes: [{ id: `undo:${one.id}`, kind: 'restored', state: 'put-back', who: { kind: 'owner' }, reason: expect.stringContaining('Memory review') }] });
    const diff = (await f.get(`/api/vault/changes/note?path=${encodeURIComponent(T)}`)).json;
    expect(diff.before.text).toContain('- 10th: landed.');
    expect(diff.after.text).toBe(FILES[T]);
    // approving it covers it; the approval it undid stays in the History
    expect((await call(f.app, 'POST', '/api/vault/changes/approve', { notes: [{ path: T, hash: f.hashOf(T) }], summary: 'Back as it was' }, f.page)).status).toBe(200);
    expect((await f.view()).notes).toEqual([]);
    expect((await f.get('/api/vault/changes/history')).json.entries.map((e: { id: string }) => e.id)).toContain(approved.id);
  });

  it('a note that cannot be read just now is not treated as removed, and cannot be approved', async () => {
    const f = fixture();
    f.agent(T, '- 10th: landed.');
    const flaky = Object.create(f.ctx.vault) as typeof f.ctx.vault;
    flaky.readNote = ((who, p, o) => { if (p === T) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); return f.ctx.vault.readNote(who, p, o); }) as typeof f.ctx.vault.readNote;
    const changes = new VaultChanges({ memory: f.ctx.memory, vault: flaky, approvals: new VaultApprovals(f.config.dataDir) });
    const g = (await changes.view()).notes[0]!;
    expect(g).toMatchObject({ path: T, mark: 'unreadable', current: { exists: false, hash: null, unreadable: true } });
    const d = await changes.noteDiff(T);
    expect(d.note).toMatch(/could not be read just now/);
    expect(d.after).toBeNull();
    expect(d.discard).toMatchObject({ ok: false });
    expect(() => changes.approve(USER, { notes: [{ path: T, hash: null }], summary: 'S' })).toThrow(/could not be read just now/);
    expect(f.note(T)).toContain('- 10th: landed.');
  });

  it('a path no rule passes is never looked up: a record naming a network, device or drive-relative path reads as unreadable', async () => {
    const f = fixture();
    const looked: string[] = [];
    const watching = Object.create(f.ctx.vault) as typeof f.ctx.vault;
    watching.readNote = ((who, p, o) => { looked.push(p); return f.ctx.vault.readNote(who, p, o); }) as typeof f.ctx.vault.readNote;
    watching.versions = ((who, p) => { looked.push(p); return f.ctx.vault.versions(who, p); }) as typeof f.ctx.vault.versions;
    for (const [id, p] of [['n1', '\\\\host\\share\\note.md'], ['n2', '//host/share/note.md'], ['n3', '\\\\?\\C:\\x\\note.md'], ['n4', 'C:note.md'], ['n5', '../outside.md'], ['n6', 'a/./b.md']])
      f.ctx.store.mutate((s) => { s.memoryProposals.push({ id, targetNotePath: p, status: 'applied', appliedTo: 'canonical', appliedBy: 'standing', appliedAt: new Date().toISOString(), versionId: 'v1', source: { origin: 'agent', name: 'x' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as unknown as MemoryProposal); });
    const changes = new VaultChanges({ memory: f.ctx.memory, vault: watching, approvals: new VaultApprovals(f.config.dataDir) });
    const v = await changes.view();
    // the two network spellings are one note; every note reads as unreadable and nothing was looked up, the diff included
    expect(v.notes.map((n) => n.mark)).toEqual(new Array(5).fill('unreadable'));
    expect((await changes.noteDiff('//host/share/note.md')).note).toMatch(/could not be read just now/);
    expect(looked).toEqual([]);
  });
});

describe('changes made directly while a Trusted agent\'s turn ran, without git', () => {
  it('say what the record says, in Memory review\'s words: an author only when its own calls named the note, every agent named, never a credit the record does not give', async () => {
    const f = fixture();
    for (const [rel, text] of [['Notes/Together.md', '# Together\n'], ['Notes/Gone.md', '# Gone\n']]) { fs.mkdirSync(path.dirname(f.abs(rel!)), { recursive: true }); fs.writeFileSync(f.abs(rel!), text!); }
    const byOne = directChange(f.ctx, f.config.vaultPath!, A, 'changed', `${FILES[A]}- by Claude\n`, { during: [TURN_A], by: [TURN_A] });
    const byBoth = directChange(f.ctx, f.config.vaultPath!, T, 'changed', `${FILES[T]}- both named it\n`, { during: [TURN_A, TURN_B], by: [TURN_A, TURN_B] });
    const created = directChange(f.ctx, f.config.vaultPath!, 'Notes/Created.md', 'created', '# Created\n', { during: [TURN_B] });
    const together = directChange(f.ctx, f.config.vaultPath!, 'Notes/Together.md', 'changed', '# Together\n\n- nobody named it\n', { during: [TURN_A, TURN_B] });
    const unfinished = directChange(f.ctx, f.config.vaultPath!, 'Notes/Gone.md', 'removed', null, { during: [TURN_A], unfinished: true });
    const v = await f.view();
    const row = (id: string) => v.rows.find((r: { id: string }) => r.id === id);
    expect(row(byOne.id)).toMatchObject({ kind: 'changed', state: 'edited-directly', who: { kind: 'agent', id: TURN_A.id, runtime: 'claude', title: 'Builder' }, direct: { change: 'changed', by: [{ id: TURN_A.id }] } });
    expect(row(byBoth.id)).toMatchObject({ state: 'edited-directly', who: { kind: 'other', name: 'Changed directly while Claude · Builder and Grok · Scout ran at once (which one cannot be told)' }, direct: { together: true } });
    expect(row(created.id)).toMatchObject({ kind: 'new-note', state: 'during-turn', who: { kind: 'other', name: 'Changed during the turn of Grok · Scout (who changed it cannot be told)' } });
    expect(row(together.id)).toMatchObject({ kind: 'changed', state: 'during-turn', who: { kind: 'other', name: 'Changed while Claude · Builder and Grok · Scout ran at once (who changed it cannot be told)' } });
    expect(row(unfinished.id)).toMatchObject({ kind: 'removed', state: 'during-turn', who: { kind: 'other', name: 'Changed since the turn of Claude · Builder that did not finish (who changed it cannot be told)' }, direct: { unfinished: true, by: [] } });
    // the notes: new, removed and changed, each from the version kept before the turn
    const group = (p: string) => v.notes.find((n: { path: string }) => n.path === p);
    expect(group('Notes/Created.md')).toMatchObject({ mark: 'new', source: 'app' });
    expect(group('Notes/Gone.md')).toMatchObject({ mark: 'removed', baseline: { existed: true } });
    expect((await f.get(`/api/vault/changes/note?path=${encodeURIComponent('Notes/Gone.md')}`)).json.before.text).toBe('# Gone\n');
    // every agent the record names, in the filter; an agent the record names nowhere is not matched
    const ids = async (q: string) => (await f.view(q)).rows.map((r: { id: string }) => r.id).sort();
    expect(await ids(`?agent=${TURN_B.id}`)).toEqual([byBoth.id, created.id, together.id].sort());
    expect(await ids(`?agent=${TURN_A.id}`)).toEqual([byOne.id, byBoth.id, together.id, unfinished.id].sort());
    // the approval's agents list names whom the record names, as the record names them
    const approved = (await call(f.app, 'POST', '/api/vault/changes/approve', { notes: [A, T].map((p) => ({ path: p, hash: f.hashOf(p) })), summary: 'Two notes' }, f.page)).json.approval;
    expect(approved.notes.find((n: { path: string }) => n.path === A).agents).toEqual(['Claude · Builder']);
    expect(approved.notes.find((n: { path: string }) => n.path === T).agents).toEqual(['Changed directly while Claude · Builder and Grok · Scout ran at once (which one cannot be told)']);
  });

  it('an Undo in Memory review and Discard here agree: the note is put back once, and one row tells it', async () => {
    const f = fixture();
    const one = directChange(f.ctx, f.config.vaultPath!, A, 'changed', `${FILES[A]}- by Claude\n`, { during: [TURN_A], by: [TURN_A] });
    const two = directChange(f.ctx, f.config.vaultPath!, T, 'changed', `${FILES[T]}- during a turn\n`, { during: [TURN_B] });
    const g = (await f.view()).notes.find((n: { path: string }) => n.path === A);
    expect((await call(f.app, 'POST', '/api/vault/changes/discard', { path: A, hash: g.current.hash, changes: [one.id] }, f.page)).json.discard).toMatchObject({ undone: [one.id], complete: true });
    expect(f.note(A)).toBe(FILES[A]);
    expect(f.ctx.memory.get(one.id).status).toBe('undone');
    f.ctx.memory.undo(two.id);
    expect(f.note(T)).toBe(FILES[T]);
    expect((await f.view()).notes).toEqual([]);
    const history = (await f.get('/api/vault/changes/history')).json.entries;
    expect(history.filter((e: { kind: string }) => e.kind === 'discard').map((e: { notes: Array<{ path: string }> }) => e.notes[0]!.path)).toEqual([A]);
    expect(history.filter((e: { kind: string }) => e.kind === 'undone')).toEqual([expect.objectContaining({ id: two.id, summary: 'Undid the change made to 2026-11 during a turn', agents: ['Changed during the turn of Grok · Scout (who changed it cannot be told)'] })]);
    // and the other way round: neither undoes again
    expect((await call(f.app, 'POST', '/api/vault/changes/discard', { path: T, hash: f.hashOf(T) }, f.page)).status).toBe(409);
    expect(() => f.ctx.memory.undo(one.id)).toThrow(/undone already/);
  });
});
