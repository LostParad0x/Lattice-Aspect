import { describe, expect, it } from 'vitest';
import type { ConflictOrigin } from '../../../../shared/collab/documents.js';
import { recoveryOf, resolveConflict } from '../conflicts.js';
import { reconcileExternalSave, type ExternalSaveInput } from '../reconcile.js';
import { DocumentSession } from '../session.js';
import { encodeText, textHash } from '../text.js';
import { DOC_ID, Network, actor } from './fixtures.js';

const A = actor('ana'), B = actor('ben'), AGENT = actor('ana', 'refactorer');
const IDE: ConflictOrigin = { kind: 'tool', actor: null, tool: 'code-editor' };
const lines = (...xs: string[]): string => xs.map((x) => `${x}\n`).join('');
const BASE = lines('one', 'two', 'three', 'four', 'five', 'six');
const utf8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'utf8'));
const lf = { encoding: 'utf-8', newline: 'lf', finalNewline: true, indentation: { kind: 'none', width: null } } as const;

function save(session: DocumentSession, baseline: string | null, external: string | Uint8Array): ReturnType<typeof reconcileExternalSave> {
  const input: ExternalSaveInput = {
    docId: DOC_ID, epoch: session.epoch,
    baseline: baseline === null ? null : { text: baseline, hash: textHash(baseline) },
    external: typeof external === 'string' ? utf8(external) : external,
    current: { text: session.text(), hash: session.hash() },
    format: lf, origin: IDE,
  };
  return reconcileExternalSave(input);
}

describe('external saves (A12)', () => {
  it('clean: the change becomes one attributed transaction of the smallest edits, and a repeat notification does nothing', () => {
    const net = new Network(BASE, { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    const ext = BASE.replace('three', 'THREE');
    const r = save(ra, BASE, ext);
    expect(r.status).toBe('applied');
    if (r.status !== 'applied') return;
    expect(r.edits).toEqual([{ from: 8, to: 13, insert: 'THREE' }]);
    const applied = ra.applyEdits(A, r.edits, r.expectHash);
    expect(applied.status).toBe('applied');
    expect(ra.outbox()).toHaveLength(1);
    expect(ra.text()).toBe(ext);
    // Save-by-rename notifies twice. Whether or not the bridge has advanced its baseline yet, the second is a no-op.
    expect(save(ra, ext, ext)).toEqual({ status: 'unchanged', why: 'matches-baseline' });
    expect(save(ra, BASE, ext)).toEqual({ status: 'unchanged', why: 'matches-current' });
    // Projecting the accepted text to disk and reading it back is not a new edit: no watcher loop.
    expect(save(ra, ext, encodeText(ra.text(), lf)).status).toBe('unchanged');
  });

  it('the document advanced: a save on other lines merges with what a peer typed', () => {
    const net = new Network(BASE, { writers: { ra: [A], rb: [B] } });
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    rb.edit(B, (t) => t.insert(0, '// typed by ben\n')); net.sync('rb', 'ra');
    const r = save(ra, BASE, BASE.replace('five', 'FIVE'));
    expect(r.status).toBe('merged');
    if (r.status !== 'merged') return;
    ra.applyEdits(A, r.edits, r.expectHash);
    expect(ra.text()).toBe(`// typed by ben\n${BASE.replace('five', 'FIVE')}`);
  });

  it('overlapping changes become a conflict proposal holding all three texts; nothing is applied', () => {
    const net = new Network(BASE, { writers: { rb: [B] } });
    const rb = net.replica('rb').session;
    rb.edit(B, (t) => { const i = t.toString().indexOf('three'); t.delete(i, 5); t.insert(i, 'tres'); });
    const before = rb.text(), ext = BASE.replace('three', 'drei');
    const r = save(rb, BASE, ext);
    expect(r.status).toBe('conflict');
    if (r.status !== 'conflict') return;
    expect(r.proposal).toMatchObject({ docId: DOC_ID, base: { text: BASE }, current: { text: before }, proposed: { text: ext }, origin: IDE, ranges: [{ base: [2, 3], current: [2, 3], proposed: [2, 3] }], status: 'open' });
    expect(rb.text()).toBe(before);
    const again = save(rb, BASE, ext);
    expect(again.status === 'conflict' && again.proposal.id).toBe(r.proposal.id);
  });

  it('missing baseline, hash mismatch and undecodable input are explicit, recoverable states', () => {
    const net = new Network(BASE, { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    const missing = save(ra, null, `${BASE}seven\n`);
    expect(missing).toMatchObject({ status: 'missing-baseline', external: `${BASE}seven\n`, current: BASE });
    if (missing.status === 'missing-baseline') expect(missing.proposal?.proposed.text).toBe(`${BASE}seven\n`);
    expect(save(ra, null, BASE)).toEqual({ status: 'unchanged', why: 'matches-current' });
    const bad = reconcileExternalSave({ docId: DOC_ID, epoch: 1, baseline: { text: BASE, hash: textHash('something else') }, external: utf8(BASE), current: { text: ra.text(), hash: ra.hash() }, format: lf, origin: IDE });
    expect(bad).toMatchObject({ status: 'baseline-mismatch', which: 'baseline' });
    expect(save(ra, BASE, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0]))).toMatchObject({ status: 'undecodable', reason: 'binary' });
    expect(save(ra, BASE, new Uint8Array([0x61, 0xc3]))).toMatchObject({ status: 'undecodable', reason: 'unknown-encoding' });
    expect(ra.text()).toBe(BASE);
  });

  it('a save that changed the newline style is reported with the new format', () => {
    const net = new Network(BASE, { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    const r = save(ra, BASE, BASE.replace(/\n/g, '\r\n'));
    expect(r.status).toBe('applied');
    if (r.status === 'applied') { expect(r.edits).toEqual([]); expect(r.format?.newline).toBe('crlf'); }
  });
});

describe('deliberate changes against a stated revision (A13, document half)', () => {
  it('an agent patch on the current revision is one transaction credited to the agent', () => {
    const net = new Network(BASE, { writers: { ra: [A, AGENT] } });
    const ra = net.replica('ra').session;
    const r = ra.proposeChange({ actor: AGENT, kind: 'agent-patch', base: { text: BASE, hash: textHash(BASE) }, proposed: BASE.replace('two', 'TWO').replace('six', 'SIX'), taskId: 'task-7' });
    expect(r.status).toBe('applied');
    if (r.status === 'applied') expect(r.result.entry.author).toEqual(AGENT);
    expect(ra.outbox()).toHaveLength(1);
    ra.undo(AGENT);
    expect(ra.text()).toBe(BASE);
  });

  it('a patch against a revision that moved underneath it in an overlapping way is a conflict, never a partial overwrite', () => {
    const net = new Network(BASE, { writers: { ra: [AGENT], rb: [B] } });
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    rb.edit(B, (t) => { const i = t.toString().indexOf('four'); t.delete(i, 4); t.insert(i, 'FOUR (ben)'); }); net.sync('rb', 'ra');
    const before = ra.text();
    const proposed = BASE.replace('one', 'ONE').replace('four', 'FOUR (agent)');
    const r = ra.proposeChange({ actor: AGENT, kind: 'agent-patch', base: { text: BASE, hash: textHash(BASE) }, proposed, taskId: 'task-7' });
    expect(r.status).toBe('conflict');
    if (r.status !== 'conflict') return;
    expect(r.proposal).toMatchObject({ origin: { kind: 'agent', actor: AGENT }, taskId: 'task-7', reason: 'revision-moved', proposed: { text: proposed }, current: { text: before } });
    expect(ra.text()).toBe(before);
    expect(ra.outbox()).toEqual([]);
    // The same patch on lines nobody else touched merges.
    const clean = ra.proposeChange({ actor: AGENT, kind: 'agent-patch', base: { text: BASE, hash: textHash(BASE) }, proposed: BASE.replace('one', 'ONE') });
    expect(clean.status).toBe('merged');
    expect(ra.text()).toBe(before.replace('one', 'ONE'));
  });

  it('a stated revision whose text does not match its hash is refused', () => {
    const net = new Network(BASE, { writers: { ra: [A] } });
    expect(net.replica('ra').session.proposeChange({ actor: A, kind: 'replace-all', base: { text: BASE, hash: textHash('x') }, proposed: 'y' })).toMatchObject({ status: 'refused', code: 'baseline-mismatch' });
  });
});

describe('format on save cannot ping-pong between devices', () => {
  const T2 = lines('f() {', '  a;', '}'), T4 = lines('f() {', '    a;', '}');

  it('two devices formatting the same text apply it once', () => {
    const raw = lines('f() {', 'a;', '}');
    const net = new Network(raw, { writers: { ra: [A], rb: [B] } });
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    const base = { text: raw, hash: textHash(raw) };
    expect(ra.proposeChange({ actor: A, kind: 'format', base, proposed: T2 }).status).toBe('applied');
    net.sync('ra', 'rb');
    // B formatted the same text at the same time; its result is already the text.
    expect(rb.proposeChange({ actor: B, kind: 'format', base, proposed: T2 }).status).toBe('unchanged');
    // Formatting the formatted text again changes nothing (an idempotent formatter).
    expect(rb.proposeChange({ actor: B, kind: 'format', base: { text: T2, hash: textHash(T2) }, proposed: T2 }).status).toBe('unchanged');
    expect(rb.outbox()).toEqual([]);
  });

  it('two formatters that undo each other are stopped after one round', () => {
    const net = new Network(T2, { writers: { ra: [A], rb: [B] }, hostActors: [A, B] });
    const host = net.host.session;
    expect(host.proposeChange({ actor: B, kind: 'format', base: { text: T2, hash: textHash(T2) }, proposed: T4 }).status).toBe('applied');
    const back = host.proposeChange({ actor: A, kind: 'format', base: { text: T4, hash: textHash(T4) }, proposed: T2 });
    expect(back).toMatchObject({ status: 'refused', code: 'format-cycle' });
    expect(host.text()).toBe(T4);
    // The guard's history can be kept and resumed after a restart.
    const reopened = DocumentSession.open({ record: net.record, log: net.host.log, access: net.access, writer: 'host', formatHistory: host.formatGuard.entries });
    expect(reopened.proposeChange({ actor: A, kind: 'format', base: { text: T4, hash: textHash(T4) }, proposed: T2 })).toMatchObject({ status: 'refused', code: 'format-cycle' });
    // A plain edit back is not a format and is allowed.
    expect(host.proposeChange({ actor: A, kind: 'edit', base: { text: T4, hash: textHash(T4) }, proposed: T2 }).status).toBe('applied');
  });
});

describe('conflict resolution', () => {
  function conflict() {
    const net = new Network(BASE, { writers: { ra: [A], rb: [B] } });
    const ra = net.replica('ra').session;
    ra.edit(A, (t) => { const i = t.toString().indexOf('three'); t.delete(i, 5); t.insert(i, 'tres'); });
    const r = save(ra, BASE, BASE.replace('three', 'drei'));
    if (r.status !== 'conflict') throw new Error('expected a conflict');
    return { net, ra, proposal: r.proposal };
  }

  it('take the proposed text: one change by the deciding person, recoverable', () => {
    const { ra, proposal } = conflict();
    const res = resolveConflict(proposal, 'take-proposed', A);
    expect(res.proposal.status).toBe('resolved');
    const applied = ra.applyResolution(res);
    expect(applied.status).toBe('applied');
    if (applied.status === 'applied') expect(applied.result.entry.author).toEqual(A);
    expect(ra.text()).toBe(proposal.proposed.text);
    const back = recoveryOf(res)!;
    expect(ra.proposeChange({ actor: A, kind: 'resolution', base: { text: back.base, hash: textHash(back.base) }, proposed: back.proposed }).status).toBe('applied');
    expect(ra.text()).toBe(proposal.current.text);
  });

  it('keep both marks both versions; save-draft and withdraw change nothing and keep the proposal', () => {
    const { ra, proposal } = conflict();
    const both = resolveConflict(proposal, 'keep-both', A);
    expect(both.resultText).toBe(lines('one', 'two', '<<<<<<< shared text', 'tres', '=======', 'drei', '>>>>>>> proposed by code-editor', 'four', 'five', 'six'));
    const draft = resolveConflict(proposal, 'save-draft', A);
    expect(draft).toMatchObject({ resultText: null, draftText: proposal.proposed.text, proposal: { status: 'drafted' } });
    const withdrawn = resolveConflict(proposal, 'withdraw', A);
    expect(withdrawn).toMatchObject({ resultText: null, proposal: { status: 'withdrawn' }, recovery: { base: BASE, proposed: proposal.proposed.text } });
    expect(ra.applyResolution(draft).status).toBe('unchanged');
    expect(ra.applyResolution(resolveConflict(proposal, 'take-current', A)).status).toBe('unchanged');
    expect(() => resolveConflict(withdrawn.proposal, 'take-proposed', A)).toThrow();
  });

  it('a resolution applied after the text moved on other lines merges with it', () => {
    const { ra, proposal } = conflict();
    ra.edit(A, (t) => t.insert(t.length, 'seven\n'));
    ra.applyResolution(resolveConflict(proposal, 'take-proposed', A));
    expect(ra.text()).toBe(`${proposal.proposed.text}seven\n`);
  });
});
