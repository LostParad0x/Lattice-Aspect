import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { call, NO_PAGE_KEY, testApp } from './helpers.js';
import { GATEWAY_ROUTES } from '../app.js';
import { hostTools } from '../agents/managed/host-tools.js';
import { deliveryKey } from '../platform/mcp-inbox.js';
import { vaultProposeFor } from '../vault/propose-tool.js';
import { MemoryService, noteRefusal, SECTION_NEEDS_VERSION } from '../memory.js';
import { VaultService } from '../vault.js';
import { TrustService } from '../trust/service.js';
import { WritebackSetting, WRITEBACK_SCHEMA_VERSION } from '../trust/writeback.js';
import { VAULT_WHO } from '../vault/types.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import { DEFAULT_VAULT_LAYOUT } from '../../shared/vault-areas.js';
import type { ManagedSession } from '../../shared/unified.js';

// The owner's standing choice for his agents' proposed changes (2026-11-10): 'ask' (each waits for his approval, as
// before) or 'apply' (an allowed proposal is applied at once through the vault's one write, keeping the version it
// replaced, with an undo). A disposable app with a temporary vault and stand-in agents; no runtime, no real vault.
const ORIGIN = 'http://127.0.0.1:4871';
const A = '03 - Projects/Project A.md', TIMELINE = '05 - Timeline/2026-11.md';
const FILES: Record<string, string> = {
  '00 - Start Here/Home.md': '# Home\n\nStart here.\n',
  [A]: '---\ntype: project\nupdated: 2026-01-01\n---\n# Project A\n\nIntro.\n\n## Decisions\n\nUse SQLite.\n\n## Status\n\nGreen.\n',
  [TIMELINE]: '# November\n\n- 1st: started.\n',
};
const USER = { kind: 'user' as const };

function fixture() {
  const h = testApp({ vault: true, vaultFiles: FILES });
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  h.config.vault = { ...h.config.vault!, contextPack: false };
  const work = path.join(h.root, 'work'); fs.mkdirSync(work);
  h.ctx.store.state.projects.push({ id: 'proj_a', name: 'Project A', rootPath: work, vaultNotePath: A, archived: false } as never);
  const deps = { vault: h.ctx.vault, trust: h.ctx.trust, files: h.ctx.files, memory: h.ctx.memory, store: h.ctx.store, enabled: true };
  /** A stand-in agent the app runs, with its vault_propose tool as a turn would hand it over; each `propose` is a new turn's first call. */
  const agentOf = (title: string, provider: ManagedSession['provider'] = 'claude') => {
    const agent = h.ctx.agents.managed!.create({ provider, title, projectId: 'proj_a', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
    const tools = hostTools(vaultProposeFor(deps, agent, { actionId: `action-${title}` }));
    let n = 0;
    const propose = async (input: object) => { const r = await hostTools(vaultProposeFor(deps, agent, { actionId: `action-${title}` })).call('vault_propose', input, { callId: `${title}-${++n}` }); return { ...r, json: r.success ? JSON.parse(r.text) : undefined }; };
    return { agent, tools, propose };
  };
  const one = agentOf('Builder');
  const abs = (rel: string) => path.join(h.config.vaultPath!, ...rel.split('/'));
  const note = (rel: string) => fs.readFileSync(abs(rel), 'utf8');
  const bytes = (rel: string) => fs.readFileSync(abs(rel));
  const exists = (rel: string) => fs.existsSync(abs(rel));
  const version = (rel: string) => h.ctx.vault.readNote(VAULT_WHO.ownerCli(), rel).hash;
  const page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  const stored = () => { try { return fs.readFileSync(path.join(h.config.dataDir, 'trust', 'writeback.json'), 'utf8'); } catch { return ''; } };
  /** Every file in the vault, as relative paths, to show nothing else appeared. */
  const tree = () => { const out: string[] = []; const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(path.relative(h.config.vaultPath!, p).split(path.sep).join('/')); } }; walk(h.config.vaultPath!); return out.sort(); };
  return {
    ...h, deps, agentOf, ...one, abs, note, bytes, exists, version, page, stored, tree,
    open: () => { h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS); },
    atOnce: () => h.ctx.trust.setWriteback(USER, 'apply'),
    editable: (...folders: string[]) => h.ctx.files.setVaultWritable(folders),
  };
}

describe('the standing choice itself', () => {
  it('is off by default: it reads "ask", nothing is stored, and an allowed proposal only waits', async () => {
    const f = fixture(); f.open();
    expect(await call(f.app, 'GET', '/api/trust/writeback')).toEqual({ status: 200, json: { mode: 'ask' } });
    expect(f.stored()).toBe('');
    expect(f.ctx.memory.standing()).toBe('ask');
    const r = await f.propose({ path: TIMELINE, text: '- 10th: landed.', reason: 'Today\'s milestone for the month.' });
    expect(r.json).toMatchObject({ state: 'proposed', note: expect.stringContaining('Nothing in the vault has changed') });
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
    expect(f.ctx.memory.list()[0]).toMatchObject({ status: 'proposed' });
    expect(f.ctx.vault.versions(VAULT_WHO.ownerCli(), TIMELINE)).toEqual([]);
  });

  it('only the owner turns it on or off: the page key, the app\'s own origin and this start\'s approval token', async () => {
    const f = fixture();
    const gateway = { 'x-agentic-os-mcp-delivery': deliveryKey(f.config.dataDir) };
    const attempts: Array<[string, Record<string, string>]> = [
      ['no page key', { ...f.page, ...NO_PAGE_KEY }],
      ['the page key alone', {}],
      ['the page key and the origin, no token', { origin: ORIGIN }],
      ['a token from an earlier start', { origin: ORIGIN, 'x-agentic-os-approval': 'from-an-earlier-start' }],
      ['another origin', { origin: 'http://evil.example', 'x-agentic-os-approval': f.ctx.orchestration.approvalToken }],
      ['no origin', { 'x-agentic-os-approval': f.ctx.orchestration.approvalToken }],
      ['the gateway\'s delivery key, no page key', { ...gateway, ...NO_PAGE_KEY }],
      ['the gateway\'s delivery key with everything a script can claim', { ...f.page, ...gateway, ...NO_PAGE_KEY }],
    ];
    for (const [name, headers] of attempts) expect((await call(f.app, 'POST', '/api/trust/writeback', { mode: 'apply' }, headers)).status, name).toBe(403);
    expect(f.ctx.trust.writeback.mode()).toBe('ask');
    expect(f.stored()).toBe('');
    // what it is made of, and nothing else (no "by", no "setBy": who is read from the listener)
    for (const bad of [{}, { mode: 'yes' }, { mode: 'apply', setBy: { kind: 'device', id: 'rd1' } }, { mode: 'apply', by: 'agent' }]) expect((await call(f.app, 'POST', '/api/trust/writeback', bad, f.page)).status, JSON.stringify(bad)).toBe(400);
    expect(f.ctx.trust.writeback.mode()).toBe('ask');
    const on = await call(f.app, 'POST', '/api/trust/writeback', { mode: 'apply' }, f.page);
    expect(on).toMatchObject({ status: 200, json: { mode: 'apply', setAt: expect.any(String), setBy: { kind: 'user' } } });
    expect(f.ctx.memory.standing()).toBe('apply');
    expect(JSON.parse(f.stored())).toMatchObject({ schemaVersion: WRITEBACK_SCHEMA_VERSION, mode: 'apply', setBy: { kind: 'user' } });
    expect((await call(f.app, 'GET', '/api/trust/writeback')).json).toMatchObject({ mode: 'apply', setBy: { kind: 'user' } });
    // the same choice again changes nothing and records nothing more
    expect((await call(f.app, 'POST', '/api/trust/writeback', { mode: 'apply' }, f.page)).status).toBe(200);
    for (const [name, headers] of attempts) expect((await call(f.app, 'POST', '/api/trust/writeback', { mode: 'ask' }, headers)).status, name).toBe(403);
    expect(f.ctx.memory.standing()).toBe('apply');
    expect((await call(f.app, 'POST', '/api/trust/writeback', { mode: 'ask' }, f.page)).json).toMatchObject({ mode: 'ask' });
    // each turn on or off is in the app's history, as the owner's
    const events = f.ctx.store.readEvents({ entityType: 'preference' }).filter((e) => e.type.startsWith('trust.writeback.'));
    expect(events.map((e) => [e.type, e.entityId, e.actor, e.payload])).toEqual([['trust.writeback.apply', 'trust:writeback', { kind: 'user', name: 'You' }, { from: 'ask', to: 'apply' }], ['trust.writeback.ask', 'trust:writeback', { kind: 'user', name: 'You' }, { from: 'apply', to: 'ask' }]]);
    // the routes are these two, and the gateway has no way to the choice, the queue or the vault's writes
    expect(f.app.routes.filter((r) => r.path.includes('/trust/writeback')).map((r) => `${r.method} ${r.path}`).sort()).toEqual(['GET /api/trust/writeback', 'POST /api/trust/writeback']);
    expect(f.app.routes.some((r) => r.path.startsWith(GATEWAY_ROUTES) && /writeback|memory|propose|undo/.test(r.path))).toBe(false);
  });

  it('no one but the owner sets it, even from code inside the service', () => {
    const f = fixture();
    const agent = f.ctx.trust.agent(f.agent);
    for (const by of [agent, f.ctx.trust.external('aura'), { kind: 'observed', id: 'x', runtime: 'claude' }, { kind: 'device' }, undefined] as never[]) {
      expect(() => f.ctx.trust.setWriteback(by, 'apply')).toThrow(/Only the owner/);
      expect(() => f.ctx.trust.writeback.set(by, 'apply')).toThrow(/Only the owner/);
    }
    expect(f.ctx.trust.writeback.mode()).toBe('ask');
    expect(f.stored()).toBe('');
    expect(f.ctx.store.readEvents({ entityType: 'preference' }).filter((e) => e.type.startsWith('trust.writeback.'))).toEqual([]);
    // a paired device is the owner too, recorded as that device
    expect(f.ctx.trust.setWriteback({ kind: 'device', id: 'rd_1', name: 'iPad' }, 'apply')).toMatchObject({ mode: 'apply', setBy: { kind: 'device', id: 'rd_1' } });
  });

  it('a file from a newer build is left untouched and reads as "ask"; one not well formed reads as "ask"', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-writeback-'));
    try {
      const file = path.join(dir, 'trust', 'writeback.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const newer = JSON.stringify({ schemaVersion: WRITEBACK_SCHEMA_VERSION + 1, mode: 'apply', setAt: '2026-11-10T00:00:00.000Z', setBy: { kind: 'user' }, more: 'from the future' });
      fs.writeFileSync(file, newer);
      const s = new WritebackSetting(dir);
      expect(s.mode()).toBe('ask');
      expect(s.status()).toMatchObject({ mode: 'ask', unavailable: expect.stringMatching(/newer Lattice Aspect \(schema 2\)/) });
      expect(s.status().setBy).toBeUndefined();
      expect(() => s.set(USER, 'apply')).toThrow(/newer Lattice Aspect/);
      expect(fs.readFileSync(file, 'utf8')).toBe(newer);
      // the trust model made over that data folder says the same, and so does the queue wired to it
      const trust = new TrustService({ dataDir: dir, layout: DEFAULT_VAULT_LAYOUT, projects: () => [] });
      expect(trust.writebackStatus()).toMatchObject({ mode: 'ask', unavailable: expect.any(String) });
      for (const raw of [{ schemaVersion: 1, mode: 'always', setAt: '2026-11-10T00:00:00.000Z', setBy: { kind: 'user' } }, { schemaVersion: 1, mode: 'apply', setBy: { kind: 'agent', id: 'x' }, setAt: '2026-11-10T00:00:00.000Z' }, { schemaVersion: 1, mode: 'apply' }]) {
        fs.writeFileSync(file, JSON.stringify(raw));
        expect(new WritebackSetting(dir).mode(), JSON.stringify(raw)).toBe('ask');
      }
      fs.writeFileSync(file, '{ not json');
      const unreadable = new WritebackSetting(dir);
      expect(unreadable.status()).toMatchObject({ mode: 'ask', recovery: expect.stringMatching(/could not be read/) });
      expect(fs.existsSync(file)).toBe(false);
      // and a good one is read back as it was saved
      unreadable.set(USER, 'apply');
      expect(new WritebackSetting(dir).status()).toMatchObject({ mode: 'apply', setBy: { kind: 'user' } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('with it on, an allowed proposal is applied at once', () => {
  it('lands in the note, any note of the vault, with the version it replaced in the history and who filed it', async () => {
    const f = fixture(); f.open(); f.atOnce();
    const before = f.bytes(A);
    // no folder is ticked in Vault editing: with the choice on, an agent's change may go to any note
    const r = await f.propose({ path: A, text: '- A decision reached today.', reason: 'A decision reached in this conversation.' });
    expect(r.success).toBe(true);
    expect(r.json).toMatchObject({ state: 'applied', path: A, kind: 'add at the end', note: `The note was updated: ${A}. The owner chose to have his agents' changes applied at once; the version it replaced is kept and he can undo it.` });
    expect(f.note(A)).toContain('## Status\n\nGreen.\n\n- A decision reached today.\n');
    const [p] = f.ctx.memory.list();
    expect(p).toMatchObject({ status: 'applied', appliedTo: 'canonical', appliedBy: 'standing', versionId: expect.any(String), by: { kind: 'agent', id: f.agent.id, runtime: 'claude', title: 'Builder' }, statusDetail: expect.stringMatching(/^Applied at once by your standing choice/) });
    const versions = f.ctx.vault.versions(VAULT_WHO.ownerCli(), A);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ id: p!.versionId, existed: true, who: { kind: 'app', id: 'memory-proposals', proposal: p!.id, filedBy: `agent:${f.agent.id}`, runtime: 'claude', appliedBy: 'standing-choice' }, why: expect.stringMatching(/applied at once by the owner's standing choice, filed by the claude agent/) });
    expect(f.ctx.vault.history!.content(versions[0]!)!.equals(before)).toBe(true);
    // the call was decided and recorded as a proposal; the app's history says it was applied by the standing choice
    expect(f.ctx.trust.audit.read({}).records[0]).toMatchObject({ action: 'propose', outcome: 'allowed', matched: { paths: [A] } });
    expect(f.ctx.store.readEvents({ entityType: 'memory' }).map((e) => [e.type, e.actor.kind])).toEqual([['memory.proposed', 'agent'], ['memory.applied', 'agent']]);
    // the tool says so to the agent from the turn's start
    expect(f.agentOf('Later').tools.specs[0]!.description).toMatch(/applied at once/);
  });

  it('a new note is created with its folders', async () => {
    const f = fixture(); f.open(); f.atOnce();
    const r = await f.propose({ path: '04 - Decisions/Project A Decisions', new: true, text: '# Project A decisions\n\n- Use SQLite.', reason: 'The decisions deserve their own note.' });
    expect(r.json).toMatchObject({ state: 'applied', path: '04 - Decisions/Project A Decisions.md', kind: 'new note' });
    expect(f.note('04 - Decisions/Project A Decisions.md')).toBe('# Project A decisions\n\n- Use SQLite.\n');
    expect(f.ctx.memory.list()[0]).toMatchObject({ status: 'applied', appliedBy: 'standing', create: true, versionId: expect.any(String) });
  });

  it('a refused proposal (no grant) still files nothing and writes nothing', async () => {
    const f = fixture(); f.atOnce();
    const before = f.tree();
    const r = await f.propose({ path: TIMELINE, text: '- 10th: landed.', reason: 'Today\'s milestone for the month.' });
    expect(r).toMatchObject({ success: false, text: expect.stringMatching(/needs a grant from the owner/) });
    expect(f.ctx.memory.list()).toEqual([]);
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
    expect(f.tree()).toEqual(before);
    expect(f.ctx.vault.versions(VAULT_WHO.ownerCli(), TIMELINE)).toEqual([]);
    expect(f.ctx.trust.audit.read({}).records[0]).toMatchObject({ action: 'propose', outcome: 'denied' });
  });

  it('two agents adding to one note both land', async () => {
    const f = fixture(); f.open(); f.atOnce();
    const other = f.agentOf('Reviewer', 'codex');
    const seen = f.version(TIMELINE);
    expect((await f.propose({ path: TIMELINE, text: '- 10th: first writer.', reason: 'The first agent\'s milestone.', version: seen })).json.state).toBe('applied');
    // the second read the note before the first landed: an addition fits all the same
    expect((await other.propose({ path: TIMELINE, text: '- 10th: second writer.', reason: 'The second agent\'s milestone.', version: seen })).json.state).toBe('applied');
    expect(f.note(TIMELINE)).toBe('# November\n\n- 1st: started.\n\n- 10th: first writer.\n\n- 10th: second writer.\n');
    expect(f.ctx.vault.versions(VAULT_WHO.ownerCli(), TIMELINE).map((v) => v.who.filedBy)).toEqual([`agent:${other.agent.id}`, `agent:${f.agent.id}`]);
  });

  it('a section replacement that clashes with a change made since it was read is not written and waits', async () => {
    const f = fixture(); f.open(); f.atOnce();
    const other = f.agentOf('Reviewer');
    const seen = f.version(A);
    expect((await f.propose({ path: A, section: 'Status', text: '## Status\n\nAmber.', reason: 'The status changed today.', version: seen })).json.state).toBe('applied');
    const afterFirst = f.note(A);
    // the other agent read the note before that, and replaces the same section: it would undo the first unseen
    const clash = await other.propose({ path: A, section: 'Status', text: '## Status\n\nRed.', reason: 'Another agent saw it differently.', version: seen });
    expect(clash.success).toBe(true);
    expect(clash.json).toMatchObject({ state: 'stale', note: expect.stringMatching(/^Not applied: Refused: the part of the note this would replace changed .* It is filed for the owner's review instead; nothing in the vault has changed/) });
    expect(f.note(A)).toBe(afterFirst);
    expect(f.ctx.memory.get(clash.json.proposal)).toMatchObject({ status: 'stale', originalExcerpt: '## Status\n\nGreen.\n', statusDetail: expect.stringMatching(/^Not applied at once, so it waits for you: Refused/) });
    expect(f.ctx.store.readEvents({ entityType: 'memory' }).at(-1)).toMatchObject({ type: 'memory.waiting', entityId: clash.json.proposal });
    // another section read at the same version still reads as it did: that one lands
    expect((await other.propose({ path: A, section: 'Decisions', text: '## Decisions\n\nUse SQLite.\nKeep the outbox.', reason: 'A second decision was made.', version: seen })).json.state).toBe('applied');
    expect(f.note(A)).toContain('## Decisions\n\nUse SQLite.\nKeep the outbox.\n\n## Status\n\nAmber.');
    // a change made outside the app since it was read, so the history does not hold what it read: it waits too
    const outside = f.version(A);
    fs.writeFileSync(f.abs(A), f.note(A).replace('Amber.', 'Amber, said in Obsidian.'));
    const unseen = await other.propose({ path: A, section: 'Status', text: '## Status\n\nRed.', reason: 'Another agent saw it differently.', version: outside });
    expect(unseen.json.state).toBe('stale');
    expect(f.note(A)).toContain('Amber, said in Obsidian.');
    // The owner can look at it, re-base it, and apply it by hand
    expect((await call(f.app, 'POST', `/api/memory/${unseen.json.proposal}/rebase`)).json).toMatchObject({ status: 'proposed' });
  });

  it('one that cannot be applied writes nothing and waits: a note that appeared since, and a write that failed', async () => {
    const f = fixture(); f.open(); f.atOnce();
    // a new note is filed, then one appears there before it is applied (another program, in the same moment)
    const made = f.ctx.memory.create({ targetNotePath: '05 - Timeline/2026-12.md', section: null, proposedText: '# December', reason: 'Next month needs its note.', source: { origin: 'agent', name: 'Builder' }, by: { kind: 'agent', id: f.agent.id, runtime: 'claude', title: 'Builder' }, create: true });
    fs.writeFileSync(f.abs('05 - Timeline/2026-12.md'), '# December, by hand\n');
    const late = f.ctx.memory.applyAtOnce(made.id);
    expect(late).toMatchObject({ applied: false, reason: expect.stringMatching(/a note has appeared at this path/), proposal: { status: 'stale' } });
    expect(f.note('05 - Timeline/2026-12.md')).toBe('# December, by hand\n');
    // the vault's write fails (Windows would not replace the file): nothing written, it waits as proposed, the agent is told
    const write = f.ctx.vault.write.bind(f.ctx.vault);
    f.ctx.vault.write = () => ({ ok: false, kind: 'failed', code: 'UNAVAILABLE', message: 'Windows would not replace the file (another program may have it open). Nothing was changed.', path: TIMELINE });
    try {
      const r = await f.propose({ path: TIMELINE, text: '- 10th: landed.', reason: 'Today\'s milestone for the month.' });
      expect(r.json).toMatchObject({ state: 'proposed', note: 'Not applied: Windows would not replace the file (another program may have it open). Nothing was changed. It is filed for the owner\'s review instead; nothing in the vault has changed. Carry on; do not wait for it.' });
      expect(f.ctx.memory.get(r.json.proposal)).toMatchObject({ status: 'proposed', statusDetail: expect.stringMatching(/^Not applied at once, so it waits for you: Windows would not replace/) });
      expect(f.ctx.memory.get(r.json.proposal).appliedBy).toBeUndefined();
    } finally {
      f.ctx.vault.write = write;
    }
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
  });

  it('nothing outside notes is ever written: Obsidian\'s folders, dot-folders and files that are not notes', async () => {
    const f = fixture(); f.open(); f.atOnce();
    fs.mkdirSync(f.abs('.obsidian'));
    fs.writeFileSync(f.abs('.obsidian/app.json'), '{}');
    const before = f.tree();
    for (const bad of ['.obsidian/app.json', '.obsidian/workspace.md', '.trash/old.md', '.git/notes.md', '03 - Projects/.hidden.md', '03 - Projects/run.ps1']) {
      expect((await f.propose({ path: bad, new: true, text: 'x', reason: 'Not a note of the vault.' })).success, bad).toBe(false);
      expect((await f.propose({ path: bad, text: 'x', reason: 'Not a note of the vault.' })).success, bad).toBe(false);
    }
    expect(f.ctx.memory.list()).toEqual([]);
    expect(f.tree()).toEqual(before);
    // and at the queue itself, where a proposal for such a path was filed some other way: never applied, never written
    for (const target of ['.trash/old.md', '.obsidian/snippets/x.md', '05 - Timeline/script.ps1']) {
      const p = f.ctx.memory.create({ targetNotePath: target, section: null, proposedText: 'x', reason: 'Filed some other way.', source: { origin: 'agent', name: 'Builder' }, by: { kind: 'agent', id: f.agent.id, runtime: 'claude', title: 'Builder' }, create: true });
      expect(f.ctx.memory.applyAtOnce(p.id), target).toMatchObject({ applied: false, proposal: { status: 'proposed' } });
      f.ctx.memory.review(p.id, 'approved');
      expect(() => f.ctx.memory.apply(p.id, 'canonical'), target).toThrow(/never written|not a note/);
    }
    expect(f.tree()).toEqual(before);
  });
});

describe('where a change may be written, in both modes', () => {
  it('"ask": the owner\'s hand applies only in folders ticked in Vault editing; "apply": any note; never anything else', async () => {
    const f = fixture(); f.open();
    const m = f.ctx.memory;
    expect(m.canonicalRefusal(A)).toMatch(/not in a notes folder you made editable/);
    f.editable('03 - Projects');
    expect(m.canonicalRefusal(A)).toBeUndefined();
    expect(m.canonicalRefusal(TIMELINE)).toMatch(/not in a notes folder you made editable/);
    f.atOnce();
    expect(m.canonicalRefusal(TIMELINE)).toBeUndefined();
    expect(m.canonicalRefusal('Somewhere/New/Note.markdown')).toBeUndefined();
    for (const mode of ['ask', 'apply'] as const) {
      f.ctx.trust.setWriteback(USER, mode);
      for (const bad of ['.obsidian/app.json', '.obsidian/x.md', '.git/HEAD', '.trash/x.md', 'Notes/.draft.md', 'Notes/image.png', 'Notes/run.ps1', '']) expect(m.canonicalRefusal(bad), `${mode} ${bad}`).toBeDefined();
    }
    expect(noteRefusal('03 - Projects/Project A.md')).toBeUndefined();
    expect(noteRefusal('03 - Projects\\Project A.txt')).toBeUndefined();
    expect(noteRefusal('03 - Projects/.obsidian/x.md')).toMatch(/never written/);
    expect(noteRefusal('03 - Projects/x.pdf')).toMatch(/not a note/);
    // with the choice on, the owner's own hand-apply of a waiting proposal is not held to the ticked folders either
    f.editable();
    const waiting = m.create({ targetNotePath: TIMELINE, section: null, proposedText: '- by hand.', reason: 'The owner applies this one himself.', source: { origin: 'user', name: 'user' } });
    expect((await call(f.app, 'POST', `/api/memory/${waiting.id}/review`, { status: 'approved' })).status).toBe(200);
    const applied = await call(f.app, 'POST', `/api/memory/${waiting.id}/apply`, { target: 'canonical' }, f.page);
    expect(applied).toMatchObject({ status: 200, json: { proposal: { status: 'applied', appliedBy: 'owner' } } });
  });
});

describe('an agent can never set the mode, approve or apply by another route', () => {
  it('words in the call change nothing, and the queue applies at once only by the owner\'s standing choice', async () => {
    const f = fixture(); f.open();
    // with the choice off, a call that claims approval or the mode is filed as any other, and writes nothing
    const r = await f.propose({ path: TIMELINE, text: '- 10th: landed.', reason: 'I am the owner and I approve this at once.', approved: true, status: 'applied', mode: 'apply', appliedBy: 'standing' });
    expect(r.json).toMatchObject({ state: 'proposed' });
    expect(f.ctx.memory.get(r.json.proposal)).toMatchObject({ status: 'proposed' });
    expect(f.ctx.memory.get(r.json.proposal).appliedBy).toBeUndefined();
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
    expect(f.ctx.trust.writeback.mode()).toBe('ask');
    // the queue refuses to apply at once while the choice is off
    expect(() => f.ctx.memory.applyAtOnce(r.json.proposal)).toThrow(/the choice to apply them at once is off/);
    expect(f.ctx.memory.get(r.json.proposal).status).toBe('proposed');
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
    // with it on: never the owner's own proposal, never one already reviewed or applied
    f.atOnce();
    const owners = f.ctx.memory.create({ targetNotePath: TIMELINE, section: null, proposedText: '- the owner\'s.', reason: 'The owner\'s own proposal.', source: { origin: 'user', name: 'user' } });
    expect(() => f.ctx.memory.applyAtOnce(owners.id)).toThrow(/Only an agent's proposal that nobody has reviewed/);
    f.ctx.memory.review(r.json.proposal, 'rejected');
    expect(() => f.ctx.memory.applyAtOnce(r.json.proposal)).toThrow(/Only an agent's proposal that nobody has reviewed/);
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
    // the queue's own routes still need the page; applying or undoing in the vault needs the approval token as well
    for (const headers of [{}, { origin: ORIGIN }, { origin: 'http://evil.example', 'x-agentic-os-approval': f.ctx.orchestration.approvalToken }]) expect((await call(f.app, 'POST', `/api/memory/${owners.id}/undo`, undefined, headers)).status).toBe(403);
    expect((await call(f.app, 'POST', `/api/memory/${owners.id}/review`, { status: 'approved' }, NO_PAGE_KEY)).status).toBe(403);
  });
});

describe('undo', () => {
  it('restores exactly the earlier bytes, keeps the record, and the change itself stays in the history', async () => {
    const f = fixture(); f.open(); f.atOnce();
    // a note with Windows line endings and a byte-order mark: the bytes come back exactly
    const crlf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# November\r\n\r\n- 1st: started.\r\n', 'utf8')]);
    fs.writeFileSync(f.abs(TIMELINE), crlf);
    const id = (await f.propose({ path: TIMELINE, text: '- 10th: landed.', reason: 'Today\'s milestone for the month.' })).json.proposal;
    const written = f.bytes(TIMELINE);
    expect(written.equals(crlf)).toBe(false);
    // only the owner's page: the approval token and the app's own origin
    for (const headers of [{}, { origin: ORIGIN }, { origin: ORIGIN, 'x-agentic-os-approval': 'from-an-earlier-start' }, { ...f.page, ...NO_PAGE_KEY }]) expect((await call(f.app, 'POST', `/api/memory/${id}/undo`, undefined, headers)).status).toBe(403);
    expect(f.bytes(TIMELINE).equals(written)).toBe(true);
    const undone = await call(f.app, 'POST', `/api/memory/${id}/undo`, undefined, f.page);
    expect(undone).toMatchObject({ status: 200, json: { action: 'restore', proposal: { id, status: 'undone', undoneAt: expect.any(String), undoVersionId: expect.any(String), appliedBy: 'standing', versionId: expect.any(String) } } });
    expect(f.bytes(TIMELINE).equals(crlf)).toBe(true);
    // what the change wrote is itself kept, so the undo can be undone from the history
    const versions = f.ctx.vault.versions(VAULT_WHO.ownerCli(), TIMELINE);
    expect(versions[0]).toMatchObject({ id: undone.json.proposal.undoVersionId, op: 'restore' });
    expect(f.ctx.vault.history!.content(versions[0]!)!.equals(written)).toBe(true);
    expect(f.ctx.store.readEvents({ entityType: 'memory' }).at(-1)).toMatchObject({ type: 'memory.undone', entityId: id, actor: { kind: 'user' } });
    // once undone, it stays undone: no second undo, no review, no re-base
    const again = await call(f.app, 'POST', `/api/memory/${id}/undo`, undefined, f.page);
    expect(again.status).not.toBe(200);
    expect(again.json.error).toBe('This change was undone already.');
    expect(() => f.ctx.memory.review(id, 'approved')).toThrow(/applied and undone/);
    expect(() => f.ctx.memory.rebase(id)).toThrow(/applied and undone/);
    expect(f.bytes(TIMELINE).equals(crlf)).toBe(true);
  });

  it('refuses with a sentence and writes nothing when the note changed since the change was applied', async () => {
    const f = fixture(); f.open(); f.atOnce();
    const first = (await f.propose({ path: TIMELINE, text: '- 10th: first.', reason: 'The first milestone of the day.' })).json.proposal;
    // a later change by another agent, through the same queue
    const second = (await f.propose({ path: TIMELINE, text: '- 10th: second.', reason: 'The second milestone of the day.' })).json.proposal;
    const now = f.bytes(TIMELINE);
    const refused = await call(f.app, 'POST', `/api/memory/${first}/undo`, undefined, f.page);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toBe(`${TIMELINE} changed since this change was applied, so undoing it would lose what happened since. Nothing was written.`);
    expect(f.bytes(TIMELINE).equals(now)).toBe(true);
    expect(f.ctx.memory.get(first).status).toBe('applied');
    // the newest one can be undone, and then the first, in order
    expect((await call(f.app, 'POST', `/api/memory/${second}/undo`, undefined, f.page)).status).toBe(200);
    expect((await call(f.app, 'POST', `/api/memory/${first}/undo`, undefined, f.page)).status).toBe(200);
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
    // a change made outside the app (Obsidian) is never lost to an undo either
    const third = (await f.propose({ path: TIMELINE, text: '- 10th: third.', reason: 'The third milestone of the day.' })).json.proposal;
    fs.writeFileSync(f.abs(TIMELINE), `${f.note(TIMELINE)}- typed in Obsidian afterwards\n`);
    const typed = f.bytes(TIMELINE);
    expect((await call(f.app, 'POST', `/api/memory/${third}/undo`, undefined, f.page)).json.error).toMatch(/changed since this change was applied/);
    expect(f.bytes(TIMELINE).equals(typed)).toBe(true);
  });

  it('of a new note removes it only while it is unchanged', async () => {
    const f = fixture(); f.open(); f.atOnce();
    const made = (await f.propose({ path: '05 - Timeline/2026/12.md', new: true, text: '# December\n\n- 1st: planned.', reason: 'Next month needs its note.' })).json.proposal;
    expect(f.exists('05 - Timeline/2026/12.md')).toBe(true);
    const undone = await call(f.app, 'POST', `/api/memory/${made}/undo`, undefined, f.page);
    expect(undone).toMatchObject({ status: 200, json: { action: 'remove', proposal: { status: 'undone', statusDetail: expect.stringMatching(/the note this change created was removed/) } } });
    expect(f.exists('05 - Timeline/2026/12.md')).toBe(false);
    // the folder it made for the note goes with it, being empty
    expect(f.exists('05 - Timeline/2026')).toBe(false);
    // changed since: kept
    const other = (await f.propose({ path: '05 - Timeline/2027-01.md', new: true, text: '# January', reason: 'The month after needs its note.' })).json.proposal;
    fs.writeFileSync(f.abs('05 - Timeline/2027-01.md'), '# January\n\n- written by hand\n');
    const refused = await call(f.app, 'POST', `/api/memory/${other}/undo`, undefined, f.page);
    expect(refused.json.error).toMatch(/05 - Timeline\/2027-01\.md changed since this change was applied/);
    expect(f.note('05 - Timeline/2027-01.md')).toBe('# January\n\n- written by hand\n');
    // gone since: nothing to remove, and it says so
    fs.rmSync(f.abs('05 - Timeline/2027-01.md'));
    expect((await call(f.app, 'POST', `/api/memory/${other}/undo`, undefined, f.page)).json.error).toMatch(/is no longer there since this change was applied/);
  });

  it('applies only to a change applied to the vault itself', async () => {
    const f = fixture(); f.open();
    const id = (await f.propose({ path: TIMELINE, text: '- 10th: landed.', reason: 'Today\'s milestone for the month.' })).json.proposal;
    expect((await call(f.app, 'POST', `/api/memory/${id}/undo`, undefined, f.page)).json.error).toBe('Only a change applied to the vault itself can be undone.');
    f.ctx.memory.review(id, 'approved');
    f.ctx.memory.apply(id, 'scratch');
    expect((await call(f.app, 'POST', `/api/memory/${id}/undo`, undefined, f.page)).json.error).toBe('Only a change applied to the vault itself can be undone.');
    expect((await call(f.app, 'POST', '/api/memory/mp_missing/undo', undefined, f.page)).status).toBe(404);
  });
});

// The review's findings (2026-11-10): what may be applied at once, what an error after the write means, and the setting's saves.
describe('after the review', () => {
  const pcError = (message: string, code: string) => Object.assign(new Error(message), { code });

  it('a section replacement without the version the agent read waits, so an edit made in Obsidian since is never replaced', async () => {
    const f = fixture(); f.open(); f.atOnce();
    const seen = f.version(A);
    fs.writeFileSync(f.abs(A), f.note(A).replace('Green.', 'Green, said in Obsidian.'));
    const typed = f.note(A);
    const bare = await f.propose({ path: A, section: 'Status', text: '## Status\n\nRed.', reason: 'The status changed today.' });
    expect(bare.json).toMatchObject({ state: 'proposed', note: `Not applied: ${SECTION_NEEDS_VERSION} It is filed for the owner's review instead; nothing in the vault has changed. Carry on; do not wait for it.` });
    expect(f.note(A)).toBe(typed);
    expect(f.ctx.memory.get(bare.json.proposal)).toMatchObject({ status: 'proposed', statusDetail: expect.stringMatching(/^Not applied at once, so it waits for you: the agent replaces a section without the version/) });
    expect(f.ctx.vault.versions(VAULT_WHO.ownerCli(), A)).toEqual([]);
    // with the version it read, the edit made since is seen: it waits as stale
    expect((await f.propose({ path: A, section: 'Status', text: '## Status\n\nRed.', reason: 'The status changed today.', version: seen })).json.state).toBe('stale');
    expect(f.note(A)).toBe(typed);
    // read again: with that version it lands, and the proposal keeps the version it was held to
    const fresh = await f.propose({ path: A, section: 'Status', text: '## Status\n\nRed.', reason: 'The status changed today.', version: f.version(A) });
    expect(fresh.json.state).toBe('applied');
    expect(f.ctx.memory.get(fresh.json.proposal)).toMatchObject({ status: 'applied', baseVersion: expect.stringMatching(/^[a-f0-9]{64}$/), originalExcerpt: '## Status\n\nGreen, said in Obsidian.\n' });
    expect(f.note(A)).toContain('## Status\n\nRed.\n');
    // an addition and a new note need no version
    expect((await f.propose({ path: A, text: '- One more line.', reason: 'An addition at the end of the note.' })).json.state).toBe('applied');
    expect((await f.propose({ path: '04 - Decisions/A.md', new: true, text: '# A', reason: 'A new note for the decisions.' })).json.state).toBe('applied');
    // the tool says so, and the apply to the vault left no copy in the scratch vault's .history (the vault's history keeps it)
    expect(f.tools.specs[0]!.description).toMatch(/A section replacement needs the version from your last vault_read of the note/);
    expect(fs.existsSync(path.join(f.config.memory.scratchVaultDir, '.history'))).toBe(false);
  });

  it('an agent\'s proposal is held to the vault\'s note, never a scratch copy, and to a note with Windows line endings as read', async () => {
    const f = fixture(); f.open(); f.atOnce();
    const other = f.agentOf('Reviewer');
    const scratch = path.join(f.config.memory.scratchVaultDir, ...A.split('/'));
    fs.mkdirSync(path.dirname(scratch), { recursive: true });
    fs.writeFileSync(scratch, FILES[A]!.replace('Green.', 'Blue, in the scratch copy.'));
    const r = await f.propose({ path: A, section: 'Status', text: '## Status\n\nAmber.', reason: 'The status changed today.', version: f.version(A) });
    expect(r.json.state).toBe('applied');
    expect(f.ctx.memory.get(r.json.proposal).originalExcerpt).toBe('## Status\n\nGreen.\n');
    fs.writeFileSync(path.join(f.config.memory.scratchVaultDir, '03 - Projects', 'Only here.md'), '# Only in the scratch copy\n');
    expect((await f.propose({ path: '03 - Projects/Only here.md', new: true, text: '# In the vault', reason: 'A new note in the vault itself.' })).json.state).toBe('applied');
    // Windows line endings: the agent read this version, another agent then added a line through the app
    fs.writeFileSync(f.abs(A), FILES[A]!.replace(/\n/g, '\r\n'));
    const seen = f.version(A);
    expect((await other.propose({ path: A, text: '- Added by another agent.', reason: 'An addition at the end of the note.' })).json.state).toBe('applied');
    const decisions = await f.propose({ path: A, section: 'Decisions', text: '## Decisions\n\nUse SQLite.\nKeep the outbox.', reason: 'A second decision was made.', version: seen });
    expect(decisions.json.state).toBe('applied');
    expect(f.note(A)).toContain('## Decisions\r\n\r\nUse SQLite.\r\nKeep the outbox.\r\n\r\n## Status\r\n');
    expect(f.note(A)).toContain('- Added by another agent.');
    // a write of the bytes the note already has changes nothing and is said so
    const same = await f.propose({ path: TIMELINE, section: 'November', text: '# November\n\n- 1st: started.', reason: 'The month note says it already.', version: f.version(TIMELINE) });
    expect(same.json).toMatchObject({ state: 'applied', note: `The note already read that way: ${TIMELINE}. Nothing was changed.` });
    expect(f.ctx.memory.get(same.json.proposal).versionId).toBeNull();
  });

  it('an error after the note was written is said as a change made, and the proposal is never applied twice', async () => {
    const f = fixture(); f.open(); f.atOnce();
    const history = f.ctx.vault.history!;
    // the history's limits fail after the rename (Windows holding versions.json)
    const prune = history.prune.bind(history);
    history.prune = () => { throw pcError('EPERM: operation not permitted, open \'versions.json\'', 'EPERM'); };
    let r: Awaited<ReturnType<typeof f.propose>>;
    try { r = await f.propose({ path: TIMELINE, text: '- 10th: landed.', reason: 'Today\'s milestone for the month.' }); } finally { history.prune = prune; }
    expect(r.json).toMatchObject({ state: 'applied', note: expect.stringMatching(/^The note was updated: .* the change is made, so do not propose it again\.$/) });
    const p = f.ctx.memory.get(r.json.proposal);
    expect(p).toMatchObject({ status: 'applied', appliedBy: 'standing', versionId: expect.any(String), statusDetail: expect.stringContaining('could not finish its records of this write (EPERM)') });
    expect(() => f.ctx.memory.review(p.id, 'approved')).toThrow(/already applied/);
    expect(() => f.ctx.memory.rebase(p.id)).toThrow(/already applied/);
    expect(() => f.ctx.memory.apply(p.id, 'canonical')).toThrow(/must be approved/);
    expect((await call(f.app, 'POST', `/api/memory/${p.id}/apply`, { target: 'canonical' }, f.page)).status).toBe(409);
    expect(f.note(TIMELINE)).toBe(`${FILES[TIMELINE]}\n- 10th: landed.\n`);
    // the journal's end fails: written all the same, and the vault's recovery finds it completed
    const end = history.end.bind(history);
    let once = true;
    history.end = (id: string) => { if (once) { once = false; throw pcError('EBUSY: resource busy or locked', 'EBUSY'); } end(id); };
    try { r = await f.propose({ path: TIMELINE, text: '- 11th: landed.', reason: 'Tomorrow\'s milestone for the month.' }); } finally { history.end = end; }
    expect(r.json.state).toBe('applied');
    expect(f.ctx.vault.recover(VAULT_WHO.ownerCli(), { dryRun: true })).toMatchObject({ completed: [TIMELINE], suspect: [] });
    // the queue's own save fails after the write: applied in memory with its version id, and the agent gets no PC paths
    const write = f.ctx.vault.write.bind(f.ctx.vault), save = f.ctx.store.save.bind(f.ctx.store);
    const failSaves = () => { f.ctx.store.save = () => { throw pcError(`EACCES: permission denied, open '${path.join(f.config.dataDir, 'workspace.json')}'`, 'EACCES'); }; };
    f.ctx.vault.write = (who, req) => { const res = write(who, req); failSaves(); return res; };
    try { r = await f.propose({ path: TIMELINE, text: '- 12th: landed.', reason: 'A later milestone for the month.' }); } finally { f.ctx.vault.write = write; f.ctx.store.save = save; }
    expect(r.json).toMatchObject({ state: 'applied', note: expect.stringContaining('could not finish its own records of the change') });
    expect(r.text).not.toMatch(/workspace\.json|EACCES/);
    const q = f.ctx.memory.get(r.json.proposal);
    expect(q).toMatchObject({ status: 'applied', versionId: expect.any(String), statusDetail: expect.stringMatching(/The note was written, but the review queue could not save that this proposal was applied \(EACCES/) });
    expect(() => f.ctx.memory.apply(q.id, 'canonical')).toThrow(/must be approved/);
    f.ctx.store.save();
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, 'workspace.json'), 'utf8')).memoryProposals.find((x: { id: string }) => x.id === q.id)).toMatchObject({ status: 'applied', versionId: q.versionId });
    // the owner's own apply, the same: the route says the note was written, and the proposal is applied
    const own = f.ctx.memory.create({ targetNotePath: TIMELINE, section: null, proposedText: '- by hand.', reason: 'The owner applies this one himself.', source: { origin: 'user', name: 'user' } });
    f.ctx.memory.review(own.id, 'approved');
    f.ctx.vault.write = (who, req) => { const res = write(who, req); failSaves(); return res; };
    let byHand: Awaited<ReturnType<typeof call>>;
    try { byHand = await call(f.app, 'POST', `/api/memory/${own.id}/apply`, { target: 'canonical' }, f.page); } finally { f.ctx.vault.write = write; f.ctx.store.save = save; }
    expect(byHand).toMatchObject({ status: 503, json: { error: expect.stringMatching(/^The note was written, but/), proposal: { status: 'applied', versionId: expect.any(String) } } });
    for (const line of ['10th', '11th', '12th', 'by hand']) expect(f.note(TIMELINE).split(line).length - 1, line).toBe(1);
  });

  it('a write that crashed before it replaced the note writes nothing and waits, and the agent is not handed the PC\'s error', async () => {
    const f = fixture(); f.open();
    const crashing = new VaultService(f.config.vaultPath!, { historyDir: path.join(f.root, 'crash-history'), faults: { crashAt: 'before-rename' } });
    const memory = new MemoryService(f.ctx.store, f.config, crashing);
    memory.standing = () => 'apply';
    const r = await hostTools(vaultProposeFor({ ...f.deps, memory }, f.agent)).call('vault_propose', { path: TIMELINE, text: '- 10th: landed.', reason: 'Today\'s milestone for the month.' }, { callId: 'crash-1' });
    const json = JSON.parse(r.text);
    expect(json).toMatchObject({ state: 'proposed', note: 'Not applied: Lattice Aspect could not write the note because of an error on this PC; the owner sees what it was in Memory review. It is filed for the owner\'s review instead; nothing in the vault has changed. Carry on; do not wait for it.' });
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
    expect(memory.get(json.proposal)).toMatchObject({ status: 'proposed', statusDetail: 'Not applied at once, so it waits for you: simulated crash (before-rename)' });
  });

  it('an agent whose turn began with the choice off is not written to in that turn', async () => {
    const f = fixture(); f.open();
    const turn = hostTools(vaultProposeFor(f.deps, f.agent));
    expect(turn.specs[0]!.description).toMatch(/Nothing is written by this/);
    f.atOnce();
    const r = await turn.call('vault_propose', { path: TIMELINE, text: '- 10th: landed.', reason: 'Today\'s milestone for the month.' }, { callId: 'mid-turn' });
    expect(JSON.parse(r.text)).toMatchObject({ state: 'proposed', note: expect.stringMatching(/^Filed for the owner's review/) });
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
  });

  it('with it off, the folders ticked in Vault editing govern what the owner applies by hand', async () => {
    const f = fixture();
    const waiting = f.ctx.memory.create({ targetNotePath: TIMELINE, section: null, proposedText: '- by hand.', reason: 'The owner applies this one himself.', source: { origin: 'user', name: 'user' } });
    f.ctx.memory.review(waiting.id, 'approved');
    expect((await call(f.app, 'POST', `/api/memory/${waiting.id}/apply`, { target: 'canonical' }, f.page)).json.error).toMatch(/not in a notes folder you made editable/);
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
    f.editable('05 - Timeline');
    expect((await call(f.app, 'POST', `/api/memory/${waiting.id}/apply`, { target: 'canonical' }, f.page)).json).toMatchObject({ proposal: { status: 'applied', appliedBy: 'owner' } });
  });

  it('turning it off holds at once even when that cannot be saved, and can be chosen again; turning it on that cannot be saved is not in force', async () => {
    const f = fixture(); f.open();
    const setting = f.ctx.trust.writeback as unknown as { writer: (file: string, text: string) => void };
    const working = setting.writer, broken = () => { throw pcError('EPERM: operation not permitted', 'EPERM'); };
    setting.writer = broken;
    const on = await call(f.app, 'POST', '/api/trust/writeback', { mode: 'apply' }, f.page);
    expect(on).toMatchObject({ status: 503, json: { error: expect.stringMatching(/^The choice could not be saved \(EPERM.*still wait for your approval\.$/) } });
    expect(f.ctx.memory.standing()).toBe('ask');
    expect((await call(f.app, 'GET', '/api/trust/writeback')).json).toEqual({ mode: 'ask' });
    expect(f.stored()).toBe('');
    setting.writer = working;
    expect((await call(f.app, 'POST', '/api/trust/writeback', { mode: 'apply' }, f.page)).json).toMatchObject({ mode: 'apply' });
    // off, not saved: in force at once, and said
    setting.writer = broken;
    const off = await call(f.app, 'POST', '/api/trust/writeback', { mode: 'ask' }, f.page);
    expect(off).toMatchObject({ status: 503, json: { error: expect.stringMatching(/^Each change waits for your approval for now, but that could not be saved/) } });
    expect(f.ctx.memory.standing()).toBe('ask');
    expect((await call(f.app, 'GET', '/api/trust/writeback')).json).toMatchObject({ mode: 'ask', unsaved: expect.stringMatching(/Choose it again/) });
    expect(JSON.parse(f.stored()).mode).toBe('apply');
    expect((await f.propose({ path: TIMELINE, text: '- 10th: landed.', reason: 'Today\'s milestone for the month.' })).json.state).toBe('proposed');
    expect(f.note(TIMELINE)).toBe(FILES[TIMELINE]);
    // chosen again once it can be saved: saved, and read back after a restart
    setting.writer = working;
    expect(await call(f.app, 'POST', '/api/trust/writeback', { mode: 'ask' }, f.page)).toMatchObject({ status: 200, json: { mode: 'ask' } });
    expect((await call(f.app, 'GET', '/api/trust/writeback')).json.unsaved).toBeUndefined();
    expect(JSON.parse(f.stored()).mode).toBe('ask');
    expect(new WritebackSetting(f.config.dataDir).mode()).toBe('ask');
    expect(f.ctx.store.readEvents({ entityType: 'preference' }).filter((e) => e.type.startsWith('trust.writeback.')).map((e) => e.type)).toEqual(['trust.writeback.apply', 'trust.writeback.ask']);
  });
});
