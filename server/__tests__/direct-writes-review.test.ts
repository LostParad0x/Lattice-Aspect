import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { DirectVaultWrites, reportedChange, type ReportedEvent } from '../vault/direct-writes.js';
import { VaultService } from '../vault.js';
import { AcpUpdates } from '../agents/managed/acp-turn.js';
import { canonicalClaudeInput, claudeToolAllowed, GREP_SECRET_EXCLUDES, vaultNoteFilter } from '../agents/managed/claude.js';
import type { RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import { describeAccess } from '../../shared/access.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';
import { testApp, tmpDir } from './helpers.js';
import { endStages, makeStage, runRelease, snapshots } from './release-standin.js';

// The review of the direct vault writes (2026-11-10), finding by finding: who a change is said to be by (1), a turn left
// open by a stopped app (2) or in memory (3), a Review agent set to Trusted (4), Claude's notes-only filter (5), and the
// shadow's place on disk (out of snapshots, gone when no turn needs it, no fsync per note). Temporary vaults, data folders
// and stand-ins only: nothing here reads or writes the owner's vault, his data folder or his backups, and no git command
// runs outside a repository the test made itself.
const USER = { kind: 'user' as const };
const FILES: Record<string, string> = {
  '00 - Start Here/Home.md': '# Home\n\nStart here.\n',
  '03 - Projects/Project A.md': '# Project A\n\nIntro.\n',
  '05 - Timeline/2026-11.md': '# November\n\n- 1st: started.\n',
  '.obsidian/app.json': '{"theme":"dark"}',
};
const A = '05 - Timeline/2026-11.md', B = '03 - Projects/Project A.md', C = '00 - Start Here/Home.md';
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await endStages(); });

const session = (provider: ManagedSession['provider'], config: Partial<ManagedConfig> = {}): Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'> & { title: string } => ({ id: randomUUID().replace(/-/g, ''), provider, projectId: 'proj_a', title: `${provider} agent`, config: { model: 'm', policy: 'workspace', access: 'standard', network: 'on', trustRuntime: true, approvals: 'trusted', ...config } as ManagedConfig });

function fixture() {
  const h = testApp({ vault: true, vaultFiles: FILES });
  h.ctx.store.state.projects.push({ id: 'proj_a', name: 'Project A', vaultNotePath: B, archived: false } as never);
  const vault = h.config.vaultPath!, dw = h.ctx.directWrites;
  const abs = (rel: string) => path.join(vault, ...rel.split('/'));
  const read = (rel: string) => fs.readFileSync(abs(rel), 'utf8');
  let tick = Date.now() / 1000 + 10;
  // a save a moment later than the last, as a real one would be
  const save = (rel: string, text: string) => { fs.mkdirSync(path.dirname(abs(rel)), { recursive: true }); fs.writeFileSync(abs(rel), text); tick += 5; fs.utimesSync(abs(rel), tick, tick); };
  // the turn of an agent whose approvals are Trusted (its principal is marked so here, whatever the stored agent says)
  const turnOf = (s: ReturnType<typeof session>, actionId = randomUUID()) => ({ sessionId: s.id, actionId, runtime: s.provider, title: s.title, projectId: 'proj_a', principal: { ...h.ctx.trust.agent(s), trusted: true } });
  const listed = () => h.ctx.memory.list().filter((p) => p.appliedBy === 'direct');
  const entry = (rel: string) => listed().find((p) => p.targetNotePath === rel);
  const writes = () => h.ctx.trust.audit.read({ limit: 100 }).records.filter((r) => r.action === 'write');
  const shadow = () => path.join(h.ctx.vault.history!.dir, 'shadow');
  return { ...h, vault, dw, abs, read, save, turnOf, listed, entry, writes, shadow, open: () => h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS) };
}

// What each adapter sends for a tool call that changes a file, in its own shape (claude.ts, codex.ts, acp-turn.ts,
// cursor.ts, antigravity.ts). ACP goes through the adapter's own mapping (AcpUpdates).
const claudeWrite = (file: string, item = 'toolu_1', error = false): ReportedEvent[] => [
  { kind: 'change', itemId: item, sourceId: `m1:${item}`, detail: { phase: 'proposed', name: 'Write', arguments: { file_path: file, content: 'x' } } },
  { kind: 'change', itemId: item, sourceId: `m2:${item}`, detail: { phase: 'completed', name: 'Write', arguments: { file_path: file, content: 'x' }, error } },
];
const codexChange = (file: string, item = 'item-1', status = 'completed'): ReportedEvent[] => [
  { kind: 'change', itemId: item, sourceId: `${item}:item/started`, detail: { type: 'fileChange', id: item, changes: [{ path: file, kind: { type: 'update' } }], status: 'inProgress', phase: 'started', error: false } },
  { kind: 'change', itemId: item, sourceId: `${item}:item/completed`, detail: { type: 'fileChange', id: item, changes: [{ path: file, kind: { type: 'update' } }], status, phase: 'completed', error: status === 'failed' || status === 'declined' } },
];
const acpEdit = (file: string, status = 'completed'): ReportedEvent[] => {
  const out: ReportedEvent[] = [];
  const updates = new AcpUpdates({ event: (e: ReportedEvent) => out.push(e) } as unknown as RuntimeSink, () => 'turn-1', 'Grok');
  updates.update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Edit the note', kind: 'edit', status: 'pending', locations: [{ path: file }], rawInput: { path: file, old_string: 'a', new_string: 'b' } });
  updates.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status });
  return out;
};
const geminiWrite = (): ReportedEvent[] => [{ kind: 'change', itemId: 'step-3', sourceId: 'step-3:completed', detail: { phase: 'completed', tool: 'write_to_file', stepType: 'TOOL' } }];

describe('finding 1: a change is said to be an agent\'s only when its own reported tool calls named the note', () => {
  it('a change nothing the runtime reported named is listed, with its before, after and Undo, as changed during the turn: no author, no write record', async () => {
    const f = fixture(); f.open();
    const turn = f.turnOf(session('grok'));
    await f.dw.begin(turn);
    // The owner edits a note in Obsidian while the turn runs
    f.save(A, '# November\n\n- 1st: started.\n- the owner, in Obsidian.\n');
    await f.dw.end(turn.actionId);
    const p = f.entry(A)!;
    expect(p.reason).toBe('Changed while Grok · grok agent ran: Lattice Aspect cannot tell who changed it.');
    expect(p.by).toBeUndefined();
    expect(p.direct).toMatchObject({ change: 'changed', during: [{ actionId: turn.actionId }], by: [] });
    expect(p.statusDetail).toMatch(/Nothing the runtime reported in that turn named this note, so the agent may have changed it with a command, or you or another program may have/);
    expect(f.ctx.memory.preview(p.id)).toMatchObject({ current: FILES[A], next: '# November\n\n- 1st: started.\n- the owner, in Obsidian.\n', stale: false });
    expect(f.writes()).toEqual([]);
    f.ctx.memory.undo(p.id);
    expect(f.read(A)).toBe(FILES[A]);
    // the history's own record of the version claims no agent either
    const kept = f.ctx.vault.history!.versions(A).find((v) => v.id === p.versionId)!;
    expect(kept).toMatchObject({ who: { kind: 'unknown', via: 'direct-write' } });
  });

  const runtimes: Array<{ name: string; provider: ManagedSession['provider']; config?: Partial<ManagedConfig>; label: string; named: (file: string) => ReportedEvent[]; claims: boolean }> = [
    { name: 'Claude (Write)', provider: 'claude', label: 'Claude', named: (file) => claudeWrite(file), claims: true },
    { name: 'Codex (file change)', provider: 'codex', label: 'Codex', named: (file) => codexChange(file), claims: true },
    { name: 'Grok (ACP edit)', provider: 'grok', label: 'Grok', named: (file) => acpEdit(file), claims: true },
    { name: 'Local · Hermes (ACP edit)', provider: 'local', config: { localRuntime: 'hermes' }, label: 'Local', named: (file) => acpEdit(file), claims: true },
    { name: 'Gemini (no path in its tool events)', provider: 'antigravity', label: 'Gemini', named: () => geminiWrite(), claims: false },
  ];
  for (const r of runtimes) {
    it(`${r.name}: the note its call named is its own change (and its write record); a note changed by something else is not`, async () => {
      const f = fixture(); f.open();
      const s = session(r.provider, r.config ?? {}), turn = f.turnOf(s), work = tmpDir('aos-dw-work-');
      await f.dw.begin(turn);
      for (const e of r.named(f.abs(A))) f.dw.observe(turn.actionId, r.provider, work, e);
      f.save(A, '# November\n\n- written by the runtime\'s own tool.\n');
      f.save(B, '# Project A\n\nChanged by something else meanwhile.\n');
      const out = await f.dw.end(turn.actionId);
      const name = f.entry(A)!.source.name.replace(/^during /, '');
      expect(name).toMatch(new RegExp(`^${r.label}`));
      if (r.claims) {
        expect(f.entry(A)!.reason).toBe(`Changed directly by ${name}.`);
        expect(f.entry(A)!.by).toMatchObject({ id: s.id, actionId: turn.actionId });
        expect(out.find((c) => c.path === A)!.by).toEqual([turn.actionId]);
        expect(f.writes().map((w) => [w.matched.paths, w.matched.count, w.via])).toEqual([[[A], 1, { kind: 'turn', ref: turn.actionId }]]);
      } else {
        expect(f.entry(A)!.reason).toBe(`Changed while ${name} ran: Lattice Aspect cannot tell who changed it.`);
        expect(f.entry(A)!.by).toBeUndefined();
        expect(f.writes()).toEqual([]);
      }
      expect(f.entry(B)!.reason).toBe(`Changed while ${name} ran: Lattice Aspect cannot tell who changed it.`);
      expect(f.entry(B)!.by).toBeUndefined();
      expect(out.find((c) => c.path === B)!.by).toEqual([]);
      // every change keeps its Undo
      for (const rel of [A, B]) f.ctx.memory.undo(f.entry(rel)!.id);
      expect([f.read(A), f.read(B)]).toEqual([FILES[A], FILES[B]]);
    });
  }

  it('a call its runtime reported as failed names nothing (Claude, Codex, ACP); a path relative to the runtime\'s folder is resolved', async () => {
    const f = fixture(); f.open();
    const failing: Array<[ManagedSession['provider'], ReportedEvent[]]> = [['claude', claudeWrite(f.abs(A), 'toolu_9', true)], ['codex', codexChange(f.abs(A), 'item-9', 'failed')], ['grok', acpEdit(f.abs(A), 'failed')]];
    for (const [provider, events] of failing) {
      const turn = f.turnOf(session(provider));
      await f.dw.begin(turn);
      for (const e of events) f.dw.observe(turn.actionId, provider, f.vault, e);
      f.save(A, `# November\n\n- ${provider}: its call failed, the owner saved this.\n`);
      await f.dw.end(turn.actionId);
      expect(f.listed().filter((p) => p.direct!.during[0]!.actionId === turn.actionId).map((p) => [p.targetNotePath, p.by])).toEqual([[A, undefined]]);
    }
    // ACP names it relative to the runtime's folder (here the vault itself)
    const turn = f.turnOf(session('grok'));
    await f.dw.begin(turn);
    for (const e of acpEdit(A)) f.dw.observe(turn.actionId, 'grok', f.vault, e);
    f.save(A, '# November\n\n- named relatively.\n');
    await f.dw.end(turn.actionId);
    expect(f.listed().find((p) => p.direct!.during[0]!.actionId === turn.actionId)!.by).toMatchObject({ actionId: turn.actionId });
    // a shell command names no file as changed, whatever its text holds
    expect(reportedChange('claude', { kind: 'tool', itemId: 'x', detail: { name: 'Bash', arguments: { command: `echo > "${f.abs(A)}"` } } })).toBeUndefined();
  });

  it('a Codex subagent\'s completed file change (codex.ts records it in Runtime activity) makes the note its turn\'s, said through a subagent (second review of the Trusted work, 2026-11-11)', async () => {
    const f = fixture(); f.open();
    const turn = f.turnOf(session('codex'));
    await f.dw.begin(turn);
    f.dw.observe(turn.actionId, 'codex', f.vault, { kind: 'diagnostic', itemId: 'subagent:sub-1:fc-1', sourceId: 'subagent:sub-1:fc-1', detail: { subagent: { thread: 'sub-1', name: 'Ada (explorer)' }, phase: 'completed', type: 'fileChange', changes: [{ path: f.abs(A) }] } });
    f.save(A, '# November\n\n- by a subagent.\n');
    await f.dw.end(turn.actionId);
    expect(f.entry(A)!.reason).toBe('Changed directly by Codex · codex agent through a subagent.');
    expect(f.entry(A)!.direct!.by).toEqual([expect.objectContaining({ actionId: turn.actionId, through: 'subagent' })]);
    // a diagnostic that names no subagent is no evidence; another runtime's diagnostic neither
    expect(reportedChange('codex', { kind: 'diagnostic', itemId: 'x', detail: { phase: 'completed', type: 'fileChange', changes: [{ path: f.abs(A) }] } })).toBeUndefined();
    expect(reportedChange('grok', { kind: 'diagnostic', itemId: 'x', detail: { subagent: { thread: 's' }, phase: 'completed', toolKind: 'edit', paths: [f.abs(A)] } })).toBeUndefined();
  });

  it('two turns at once: named by one, it is that one\'s; named by both, which one cannot be told; named by neither, no author; and the second end lists nothing again', async () => {
    const f = fixture(); f.open();
    const sa = session('claude'), sb = session('grok');
    const a = f.turnOf(sa), b = f.turnOf(sb);
    await f.dw.begin(a); await f.dw.begin(b);
    for (const e of claudeWrite(f.abs(A), 'toolu_a')) f.dw.observe(a.actionId, 'claude', f.vault, e);
    for (const e of claudeWrite(f.abs(B), 'toolu_b')) f.dw.observe(a.actionId, 'claude', f.vault, e);
    for (const e of acpEdit(f.abs(B))) f.dw.observe(b.actionId, 'grok', f.vault, e);
    f.save(A, '# November\n\n- by Claude.\n');
    f.save(B, '# Project A\n\nBy both, it seems.\n');
    f.save(C, '# Home\n\nBy nobody that said so.\n');
    expect(await f.dw.end(a.actionId)).toHaveLength(3);
    expect(f.entry(A)!.reason).toBe('Changed directly by Claude · claude agent, while Grok · grok agent also ran.');
    expect(f.entry(A)!.by).toMatchObject({ id: sa.id });
    expect(f.entry(B)!.reason).toBe('Changed directly while Claude · claude agent and Grok · grok agent ran at once: which one changed it cannot be told.');
    expect(f.entry(B)!.by).toBeUndefined();
    expect(f.entry(C)!.reason).toBe('Changed while Claude · claude agent and Grok · grok agent ran at once: Lattice Aspect cannot tell who changed it.');
    // the record: each turn for the notes its own calls named
    expect(f.writes().map((w) => [w.via.ref, [...w.matched.paths].sort()]).sort()).toEqual([[a.actionId, [B, A].sort()], [b.actionId, [B]]].sort());
    // the other turn's end does not list what was already listed (another covered turn's own recorded change)
    expect(await f.dw.end(b.actionId)).toEqual([]);
    expect(f.listed()).toHaveLength(3);
  });

  it('the app\'s own changes during a turn are not listed again: a proposal applied at once, an undo, Strata\'s write', async () => {
    const f = fixture(); f.open();
    f.ctx.trust.setWriteback(USER, 'apply');
    // a change listed earlier, to undo during the next turn
    const first = f.turnOf(session('grok'));
    await f.dw.begin(first); f.save(C, '# Home\n\nEarlier turn.\n'); await f.dw.end(first.actionId);
    const earlier = f.entry(C)!;
    const turn = f.turnOf(session('grok'));
    await f.dw.begin(turn);
    const filed = f.ctx.memory.create({ targetNotePath: A, section: null, proposedText: '- 10th: applied at once.', reason: 'Milestone.', source: { origin: 'agent', name: 'Grok · other' }, by: { kind: 'agent', id: 'c'.repeat(32), runtime: 'grok', title: 'other', actionId: randomUUID() } });
    expect(f.ctx.memory.applyAtOnce(filed.id)).toMatchObject({ applied: true });
    f.ctx.memory.undo(earlier.id);
    const strata = f.ctx.directWrites.noteWriter({ sessionId: 'b'.repeat(32), actionId: randomUUID(), runtime: 'local', title: 'Strata builder', principal: { ...f.ctx.trust.agent({ id: 'b'.repeat(32), provider: 'local', projectId: undefined, config: { model: 'local:m', policy: 'workspace', trustRuntime: true } as ManagedConfig }), trusted: true } })!;
    const b = strata.read(B)!;
    expect(strata.write(B, '# Project A\n\nStrata wrote this.\n', b.hash)).toMatchObject({ ok: true });
    expect(await f.dw.end(turn.actionId)).toEqual([]);
    // only what was there before: the earlier turn's entry (now undone) and Strata's own write, listed as its own at once
    expect(f.listed().map((p) => [p.targetNotePath, p.status, p.by?.runtime]).sort()).toEqual([[B, 'applied', 'local'], [C, 'undone', undefined]].sort());
  });
});

describe('finding 2: a turn an earlier run left open is settled at startup, claiming no author', () => {
  const restart = (f: ReturnType<typeof fixture>, now?: () => number) => new DirectVaultWrites({ vault: new VaultService(f.vault, { historyDir: path.dirname(f.ctx.vault.history!.dir) }), memory: f.ctx.memory, trust: f.ctx.trust, store: f.ctx.store, ...(now ? { now } : {}) });

  it('what changed before the start is listed as changed since a turn that did not finish, the turn is closed, and later changes are not taken for it', async () => {
    const f = fixture(); f.open();
    const stale = f.turnOf(session('grok'));
    await f.dw.begin(stale);
    for (const e of acpEdit(f.abs(A))) f.dw.observe(stale.actionId, 'grok', f.vault, e);
    f.save(A, '# November\n\n- written before the app stopped.\n');
    // the app starts again over the same history store and shadow
    const again = restart(f);
    await again.settleUnfinished?.();
    expect(again.open()).toEqual([]);
    // days later, someone edits another note; then a covered turn begins and ends
    f.save(B, '# Project A\n\nEdited days later in Obsidian.\n');
    const next = f.turnOf(session('grok'));
    await again.begin(next); await again.end(next.actionId);
    expect(f.listed().map((p) => p.targetNotePath)).toEqual([A]);
    const p = f.entry(A)!;
    expect(p.reason).toBe('Changed since the turn of Grok · grok agent that did not finish (Lattice Aspect stopped before it ended): who changed it cannot be told.');
    expect(p.by).toBeUndefined();
    expect(p.direct).toMatchObject({ unfinished: true, during: [{ actionId: stale.actionId }] });
    expect(f.writes()).toEqual([]);
    f.ctx.memory.undo(p.id);
    expect(f.read(A)).toBe(FILES[A]);
    // its own limit (2026-11-11): alone this is about 200 ms, 15 fsyncs among some 200 file operations and no process, timer
    // or Git; once its 20 s ran out and was reported at 36 s, so the worker's event loop itself was held for that long. Nothing
    // in it waits on time, and a hang still fails at the longer limit.
  }, 60_000);

  it('gives the event loop back while it compares a large vault', async () => {
    const f = fixture(); f.open();
    for (let i = 0; i < 500; i++) fs.writeFileSync(f.abs(`03 - Projects/n${String(i).padStart(4, '0')}.md`), `# Note ${i}\n${'text '.repeat(40)}\n`);
    const stale = f.turnOf(session('grok'));
    await f.dw.begin(stale);
    f.save(A, '# November\n\n- changed.\n');
    const again = restart(f);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    try { await again.settleUnfinished(); } finally { clearInterval(timer); }
    expect(ticks).toBeGreaterThan(0);
    expect(f.listed().map((p) => p.targetNotePath)).toEqual([A]);
  });

  it('is bounded: past its time limit it closes the turn unlisted and says so', async () => {
    const f = fixture(); f.open();
    const stale = f.turnOf(session('grok'));
    await f.dw.begin(stale);
    f.save(A, '# November\n\n- changed.\n');
    let t = Date.now();
    const again = restart(f, () => (t += 60_000));
    expect(await again.settleUnfinished({ limitMs: 120_000 })).toEqual([]);
    expect(again.open()).toEqual([]);
    expect(f.listed()).toEqual([]);
    expect(f.ctx.store.readEvents({ entityType: 'memory' }).some((e) => e.type === 'vault.direct' && /could not compare your notes within 120 s of starting/.test(e.summary))).toBe(true);
  });

  it('a covered turn that starts while it runs settles the stale turn itself, once', async () => {
    const f = fixture(); f.open();
    const stale = f.turnOf(session('grok'));
    await f.dw.begin(stale);
    f.save(A, '# November\n\n- changed.\n');
    const again = restart(f);
    const settling = again.settleUnfinished();
    const next = f.turnOf(session('grok'));
    await again.begin(next);
    expect(await settling).toEqual([]);
    await again.end(next.actionId);
    expect(f.listed().map((p) => [p.targetNotePath, p.direct?.unfinished])).toEqual([[A, true]]);
  });

  it('with no turn left open, a shadow an earlier run left behind is deleted', async () => {
    const f = fixture(); f.open();
    fs.mkdirSync(path.join(f.shadow(), 'blobs'), { recursive: true });
    fs.writeFileSync(path.join(f.shadow(), 'index.json'), JSON.stringify({ v: 1, notes: { 'a.md': { path: 'a.md', size: 1, mtimeMs: 1, hash: 'x', kept: true } }, open: [] }));
    fs.writeFileSync(path.join(f.shadow(), 'blobs', 'x.bin'), 'a copy of a note');
    await restart(f).settleUnfinished();
    expect(fs.existsSync(f.shadow())).toBe(false);
  });
});

describe('finding 3: no turn stays open after it ended', () => {
  it('a turn whose record cannot be saved is never opened, so it takes no later change', async () => {
    const f = fixture(); f.open();
    // the index cannot be replaced: a folder stands where it goes
    fs.mkdirSync(path.join(f.shadow(), 'index.json'), { recursive: true });
    const phantom = f.turnOf(session('grok'));
    await expect(f.dw.begin(phantom)).rejects.toThrow();
    expect(f.dw.open()).toEqual([]);
    fs.rmSync(path.join(f.shadow(), 'index.json'), { recursive: true, force: true });
    const next = f.turnOf(session('grok'));
    await f.dw.begin(next);
    f.save(A, '# November\n\n- changed.\n');
    await f.dw.end(next.actionId);
    expect(f.entry(A)!.direct!.during.map((t) => t.actionId)).toEqual([next.actionId]);
  });

  it('a turn that ends while the vault cannot be read is closed all the same, and the log says it could not compare', async () => {
    const f = fixture(); f.open();
    const turn = f.turnOf(session('grok'));
    await f.dw.begin(turn);
    const away = vi.spyOn(f.ctx.vault, 'available', 'get').mockReturnValue(false);
    expect(await f.dw.end(turn.actionId)).toEqual([]);
    away.mockRestore();
    expect(f.dw.open()).toEqual([]);
    expect(f.ctx.store.readEvents({ entityType: 'memory' }).some((e) => e.type === 'vault.direct' && /could not be compared after Grok · grok agent's turn/.test(e.summary))).toBe(true);
    const next = f.turnOf(session('grok'));
    await f.dw.begin(next);
    f.save(A, '# November\n\n- changed.\n');
    await f.dw.end(next.actionId);
    expect(f.entry(A)!.direct!.during.map((t) => t.actionId)).toEqual([next.actionId]);
  });
});

describe('finding 4: Trusted counts for direct writes only with its editing role\'s tools', () => {
  it('a Review agent set to Trusted in Standard Local has Write and Edit since 2026-11-12, so it is covered as its Edit role; below Trusted a reviewer proposes, and its card says so', () => {
    const f = fixture(); f.open();
    const review = session('claude', { policy: 'review' }), edit = session('claude'), below = session('claude', { policy: 'review', approvals: 'scoped' });
    // every tool in every role (the owner, 2026-11-12): the Trusted reviewer writes notes as the Trusted editor does
    expect(f.ctx.trust.agent(review).trusted).toBe(true);
    expect(f.ctx.trust.writesVaultDirectly(review)).toBe(true);
    expect(f.ctx.trust.writesVaultDirectly(edit)).toBe(true);
    expect(f.ctx.trust.agent(below).trusted).toBeUndefined();
    expect(f.ctx.trust.readsWholeVault(below)).toBe(true);
    expect(f.ctx.trust.writesVaultDirectly(below)).toBe(false);
    const card = (config: Partial<ManagedConfig>) => describeAccess({ provider: 'claude', config: { access: 'standard', policy: 'workspace', approvals: 'trusted', network: 'on', ...config } as ManagedConfig, cwd: f.root }).limits.join(' ');
    expect(card({ policy: 'review', approvals: 'scoped' })).toMatch(/Its role doesn't write and it isn't Trusted, so it never writes there\. It suggests changes to a note instead\./);
    expect(card({ policy: 'review', approvals: 'scoped' })).not.toMatch(/its Write and Edit change notes there too/);
    expect(card({ policy: 'review' })).toMatch(/its Write and Edit change notes there too/);
    expect(card({})).toMatch(/its Write and Edit change notes there too/);
  });
});

describe('finding 5: Claude\'s notes-only filter for the vault is an allow-list', () => {
  it('accepts folders, ** and a note\'s extension (any case), with ? for a space', () => {
    for (const ok of ['**/*.md', '*.markdown', '*.txt', 'notes/**/*.{md,txt}', '*.MD', '*.{MD,Txt}', '03?-?Projects/*.md', '03*/**/2026-11.md', 'a(1)/b-c_d/*.txt', 'Ünïcode/*.md', 'v1.2/*.md'])
      expect(vaultNoteFilter(ok), ok).toBe(true);
  });
  it('refuses negation, several patterns, character classes, other braces, backslashes, dot-folders and odd shapes', () => {
    const refused: Record<string, string[]> = {
      negation: ['!*.md', '!**/*.md', '**/!*.md', '!notes/*.md'],
      'several patterns (Claude Code splits on whitespace and commas)': ['* *.md', '*,*.md', '*.md *', '*.md,*', '*\t*.md', 'a b/*.md'],
      'character classes': ['[.]obsidian/*.md', '*.[mM][dD]', '[!.]*.md', '*[!/]*.md'],
      braces: ['*.{md,json}', '*.{md,}', '{a,.obsidian}/*.md', '*.{md,{txt}}', '{*,*.md}', '{**,x}/*.md', '*.md{}'],
      backslashes: ['.obsidian\\*.md', 'notes\\*.md', '\\!*.md', '*.md\\'],
      'dot-folders and dot-files, any case': ['.obsidian/*.md', '**/.trash/*.md', '.OBSIDIAN/*.md', 'a/../b.md', '../*.md', '.hidden.md'],
      'not a note': ['**/*', '*', '*.json', '*.md.json', '*.Md.bak', ''],
      shapes: ['/x.md', 'x//y.md', 'x/', '**.md', 'a**/*.md', `${'a/'.repeat(16)}x.md`, `${'a'.repeat(300)}.md`],
    };
    for (const [kind, patterns] of Object.entries(refused)) for (const p of patterns) expect(vaultNoteFilter(p), `${kind}: ${p}`).toBe(false);
    for (const p of [undefined, null, 3, ['*.md']]) expect(vaultNoteFilter(p)).toBe(false);
  });

  it('a Grep of a vault folder is refused with "!*.md", and an allowed one leaves out every dot-folder and dot-file', () => {
    const root = fs.realpathSync.native(tmpDir('aos-dw-filter-')), work = path.join(root, 'work'), vault = path.join(root, 'vault'), data = path.join(root, 'data');
    for (const d of [work, path.join(vault, '03'), path.join(vault, '.obsidian'), data]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(vault, '03', 'a.md'), '# a');
    fs.writeFileSync(path.join(vault, 'token.json'), '{}');
    const spec: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'x', config: { model: 'm', policy: 'workspace', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true }, protectedRoots: [data, vault], vaultRead: { path: vault }, vaultWrite: { path: vault } };
    expect(claudeToolAllowed(spec, 'Grep', { pattern: 'key', path: vault, glob: '!*.md' })).toMatch(/names notes only/);
    expect(claudeToolAllowed(spec, 'Grep', { pattern: 'key', path: vault, glob: '* *.md' })).toMatch(/names notes only/);
    expect(claudeToolAllowed(spec, 'Glob', { pattern: '!*.md', path: vault })).toBeDefined();
    // every Grep of a folder also leaves out, last, the names Read refuses (third review of 2026-11-10): for this Trusted agent
    // in a role that writes, which runs open (2026-11-11), the credential-like names (in the vault "!.*" keeps every dot-folder out)
    const names = GREP_SECRET_EXCLUDES.join(' ');
    const once = canonicalClaudeInput(spec, 'Grep', { pattern: 'key', path: vault, glob: '**/*.md' });
    expect(once).toMatchObject({ glob: `**/*.md !.* ${names}` });
    // the same input again (as the permission prompt would see it after the hook) gives the same answer, not a second exclusion
    expect(canonicalClaudeInput(spec, 'Grep', once)).toMatchObject({ glob: `**/*.md !.* ${names}` });
    expect(canonicalClaudeInput(spec, 'Grep', { pattern: 'key', path: vault, glob: '**/*.md !.*' })).toMatchObject({ glob: `**/*.md !.* ${names}` });
    // a single note needs no filter and gets none; a folder outside the vault keeps its own, with the same names left out
    expect(canonicalClaudeInput(spec, 'Grep', { pattern: 'key', path: path.join(vault, '03', 'a.md') }).glob).toBeUndefined();
    expect(canonicalClaudeInput(spec, 'Grep', { pattern: 'key', path: work, glob: '*.ts' })).toMatchObject({ glob: `*.ts ${names}` });
  });
});

describe('the shadow: deleted when no turn needs it, out of snapshots, no fsync per note', () => {
  it('stays while a turn is open and is deleted when the last one ends', async () => {
    const f = fixture(); f.open();
    const a = f.turnOf(session('grok')), b = f.turnOf(session('claude'));
    await f.dw.begin(a); await f.dw.begin(b);
    expect(fs.readdirSync(path.join(f.shadow(), 'blobs')).length).toBeGreaterThan(0);
    await f.dw.end(a.actionId);
    expect(fs.existsSync(path.join(f.shadow(), 'blobs'))).toBe(true);
    f.save(A, '# November\n\n- during b.\n');
    await f.dw.end(b.actionId);
    expect(fs.existsSync(f.shadow())).toBe(false);
    // what was changed is listed and undone from the history's own copy
    f.ctx.memory.undo(f.entry(A)!.id);
    expect(f.read(A)).toBe(FILES[A]);
  });

  it('takes the copies without an fsync per note', async () => {
    const f = fixture(); f.open();
    for (let i = 0; i < 30; i++) fs.writeFileSync(f.abs(`03 - Projects/n${i}.md`), `# Note ${i}\n`);
    const fsync = vi.spyOn(fs, 'fsyncSync');
    const turn = f.turnOf(session('grok'));
    await f.dw.begin(turn);
    expect(fs.readdirSync(path.join(f.shadow(), 'blobs')).length).toBeGreaterThanOrEqual(30);
    expect(fsync.mock.calls.length).toBeLessThanOrEqual(2);
    await f.dw.end(turn.actionId);
  });

  it('an install snapshot leaves the shadow out and keeps the rest of the data', async () => {
    const stage = await makeStage();
    const history = path.join(stage.data, 'vault-history', 'abcdef0123456789');
    for (const d of [path.join(history, 'shadow', 'blobs'), path.join(history, 'versions')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(history, 'shadow', 'index.json'), '{}');
    fs.writeFileSync(path.join(history, 'shadow', 'blobs', 'aa.bin'), 'a plaintext copy of a note');
    fs.writeFileSync(path.join(history, 'versions', 'v1.json'), '{}');
    fs.writeFileSync(path.join(stage.data, 'workspace.json'), '{}');
    const run = runRelease(stage, ['snapshot', '--label', 'shadow-test']);
    expect(await run.done, run.out()).toBe(0);
    const [snap] = snapshots(stage, 'shadow-test');
    const copied = path.join(snap!, 'data', 'vault-history', 'abcdef0123456789');
    expect(fs.existsSync(path.join(copied, 'versions', 'v1.json'))).toBe(true);
    expect(fs.existsSync(path.join(copied, 'shadow'))).toBe(false);
    expect(fs.existsSync(path.join(snap!, 'data', 'workspace.json'))).toBe(true);
  }, 120_000);
});
