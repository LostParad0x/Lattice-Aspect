import { describe, expect, it } from 'vitest';
import { checkpointText, pinResult, resultDescribes } from '../checkpoint.js';
import { assignClientId, createDocumentRecord, deleteDocument, genesisClientId, normalisePath, renameDocument, restoreDocument } from '../record.js';
import { genesisUpdate } from '../session.js';
import { DOC_ID, Network, actor, prng, seededRandom } from './fixtures.js';

const A = actor('ana'), B = actor('ben');
const lf = { encoding: 'utf-8', newline: 'lf', finalNewline: true, indentation: { kind: 'none', width: null } } as const;

describe('checkpoints', () => {
  it('replicas holding the same updates, received in different orders, make the same checkpoint', () => {
    const net = new Network('start\n', { writers: { ra: [A], rb: [B] } });
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    const updates: Array<{ actor: typeof A; update: Uint8Array }> = [];
    for (let i = 0; i < 6; i++) {
      const [s, who] = i % 2 ? [rb, B] : [ra, A];
      const r = s.edit(who, (t) => { t.insert(t.length, `${i}\n`); if (i === 3) t.delete(0, 2); });
      if (r.status === 'applied') updates.push({ actor: who, update: r.update });
    }
    const rnd = prng(7);
    const order1 = rnd.shuffle([...updates]), order2 = [...updates].reverse();
    for (const u of order1) ra.receive({ actor: u.actor, docId: DOC_ID, epoch: 1, update: u.update, seq: 900 });
    for (const u of order2) rb.receive({ actor: u.actor, docId: DOC_ID, epoch: 1, update: u.update, seq: 900 });
    expect(ra.text()).toBe(rb.text());
    const c1 = ra.checkpoint({ author: A, seq: 500 }), c2 = rb.checkpoint({ author: A, seq: 500 });
    expect(c1.ref).toEqual(c2.ref);
    expect(checkpointText(c1)).toEqual({ ok: true, text: ra.text() });
    expect(checkpointText(c2)).toEqual({ ok: true, text: ra.text() });
    // Another author, sequence or branch is another checkpoint.
    expect(rb.checkpoint({ author: B, seq: 500 }).ref.id).not.toBe(c1.ref.id);
    expect(ra.checkpoint({ author: A, seq: 501 }).ref.id).not.toBe(c1.ref.id);
    expect(ra.checkpoint({ author: A, seq: 500, branch: { branch: 'feature', sessionId: null } }).ref.id).not.toBe(c1.ref.id);
  });

  it('refuses a checkpoint whose bytes do not reproduce what it claims', () => {
    const net = new Network('x\n', { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    const cp = ra.checkpoint({ author: A, seq: 1 });
    ra.edit(A, (t) => t.insert(0, 'later '));
    const later = ra.checkpoint({ author: A, seq: 2 });
    expect(checkpointText({ ref: cp.ref, state: later.state }).ok).toBe(false);
    expect(checkpointText({ ref: { ...cp.ref, seq: 9 }, state: cp.state }).ok).toBe(false);
    expect(checkpointText({ ref: cp.ref, state: new Uint8Array([9, 9, 9]) }).ok).toBe(false);
    expect(checkpointText(cp)).toEqual({ ok: true, text: 'x\n' });
  });

  it('a result stays attached to the checkpoint it ran against, not to newer text', () => {
    const net = new Network('x\n', { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    const cp = ra.checkpoint({ author: A, seq: 1 });
    ra.edit(A, (t) => t.insert(0, 'edited while the build ran '));
    const pinned = pinResult(cp.ref, { tests: 'passed' });
    expect(pinned.checkpointId).toBe(cp.ref.id);
    expect(resultDescribes(pinned, ra.hash())).toBe(false);
    expect(resultDescribes(pinned, cp.ref.textHash)).toBe(true);
  });
});

describe('document records', () => {
  const record = () => createDocumentRecord({ docId: DOC_ID, path: './src/a.ts', scopeId: 'project', content: { text: 'a\n', format: lf } });

  it('keep the id through rename, delete and restore, and raise the revision each time', () => {
    let r = record();
    expect(r.path).toBe('src/a.ts');
    r = renameDocument(r, 'lib/b.ts');
    r = deleteDocument(r, A, 10);
    expect(r).toMatchObject({ docId: DOC_ID, state: 'deleted', deleted: { by: A, seq: 10 }, formerPaths: ['src/a.ts'], revision: 3 });
    r = restoreDocument(r);
    expect(r).toMatchObject({ state: 'live', deleted: null, revision: 4 });
    expect(() => normalisePath('../outside')).toThrow();
    expect(() => normalisePath('')).toThrow();
  });

  it('give each writer its own client id, never the genesis or parked id, and the starting state is the same everywhere', () => {
    let r = record();
    const random = seededRandom('ids');
    const a1 = assignClientId(r, A, 'device-1', random); r = a1.record;
    const a2 = assignClientId(r, A, 'device-2', random); r = a2.record;
    expect(assignClientId(r, A, 'device-1', random).clientId).toBe(a1.clientId);
    expect(new Set([a1.clientId, a2.clientId, 0, r.genesis.clientId]).size).toBe(4);
    expect(r.genesis.clientId).toBe(genesisClientId(DOC_ID, 1));
    expect(Buffer.from(genesisUpdate(r, 'a\n')).equals(Buffer.from(genesisUpdate(record(), 'a\n')))).toBe(true);
    expect(() => genesisUpdate(r, 'b\n')).toThrow();
    expect(createDocumentRecord({ docId: DOC_ID, path: 'img.png', scopeId: 'project', content: { versionedOnly: 'binary', detail: 'NUL bytes' } })).toMatchObject({ state: 'versioned-only', versionedOnly: { reason: 'binary' } });
  });
});
