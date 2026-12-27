import * as encoding from 'lib0/encoding';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { DocActor } from '../../../../shared/collab/documents.js';
import { checkpointText } from '../checkpoint.js';
import { createAnchor, resolveAnchor } from '../comments.js';
import { MemoryUpdateLog, type LoggedUpdate } from '../log.js';
import { assignClientId, deleteDocument } from '../record.js';
import { DocumentSession } from '../session.js';
import { bytesHash, decodeText, encodeText, textHash } from '../text.js';
import { TEXT_NAME, inspectCount } from '../updates.js';
import { DOC_ID, Network, actor, seededRandom } from './fixtures.js';

/**
 * The review's findings on package 4A, one block per item. Each test failed before its fix (the fix pass in
 * docs/collab/progress/4A.md says how each was shown failing).
 */

const A = actor('ana'), B = actor('ben'), D = actor('dan');
const applied = (r: ReturnType<DocumentSession['edit']>): Uint8Array => { if (r.status !== 'applied') throw new Error(`not applied: ${JSON.stringify(r)}`); return r.update; };
const reopen = (net: Network, s: DocumentSession, log: MemoryUpdateLog, writer: string) => DocumentSession.open({ record: s.record, log, access: net.access, writer });

/** Writes an update by hand: one client's items (plain text or deleted runs) at a clock, under the root text. */
function rawUpdate(client: number, clock: number, items: Array<{ text?: string; deleted?: number }>): Uint8Array {
  const enc = new Y.UpdateEncoderV1();
  encoding.writeVarUint(enc.restEncoder, 1);
  encoding.writeVarUint(enc.restEncoder, items.length);
  enc.writeClient(client);
  encoding.writeVarUint(enc.restEncoder, clock);
  for (const item of items) {
    enc.writeInfo(item.text !== undefined ? 4 : 1);
    enc.writeParentInfo(true);
    enc.writeString(TEXT_NAME);
    if (item.text !== undefined) enc.writeString(item.text); else enc.writeLen(item.deleted!);
  }
  encoding.writeVarUint(enc.restEncoder, 0);
  return enc.toUint8Array();
}

describe('1. an update with a gap inside it (a Skip struct) is refused, and nothing is ever parked', () => {
  it('a forged gap cannot plant text that appears on the host alone', () => {
    const net = new Network('hello\n', { writers: { ra: [A], rb: [B] } });
    const rb = net.replica('rb').session, host = net.host.session;
    net.replica('ra').session.edit(A, (t) => t.insert(0, 'a')); net.sync('ra', 'rb');
    const first = applied(rb.edit(B, (t) => t.insert(1, 'b'))); net.sync('rb');
    // The attacker copies B's state, writes Z then EVIL, and sends B's first update merged with EVIL alone: a gap at Z.
    const evil = new Y.Doc(); Y.applyUpdate(evil, rb.encodeState()); evil.clientID = rb.writerClient(B)!;
    evil.getText(TEXT_NAME).insert(2, 'Z');
    const afterZ = Y.encodeStateVector(evil);
    evil.getText(TEXT_NAME).insert(3, 'EVIL');
    const forged = Y.mergeUpdates([first, Y.encodeStateAsUpdate(evil, afterZ)]);
    expect(Y.decodeUpdate(forged).structs.some((s) => s instanceof Y.Skip)).toBe(true);
    const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: forged });
    expect(res.status).toBe('rejected');
    expect(host.yDoc.store.pendingStructs).toBeNull();
    rb.edit(B, (t) => t.insert(2, 'c')); net.sync('rb');
    expect(host.text()).toBe(rb.text());
    expect(reopen(net, host, net.host.log, 'host').text()).toBe(host.text());
  });

  it('forty gapped updates leave nothing behind in Yjs\'s own pending store', () => {
    const net = new Network('x\n', { writers: { rb: [B] } });
    const host = net.host.session, client = net.replica('rb').session.writerClient(B)!;
    const known = applied(net.replica('rb').session.edit(B, (t) => t.insert(0, 'k')));
    for (let i = 0; i < 40; i++) host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: Y.mergeUpdates([known, rawUpdate(client, 10 + i * 1000, [{ text: 'y'.repeat(500) }])]) });
    expect(host.yDoc.store.pendingStructs).toBeNull();
    expect(host.yDoc.store.pendingDs).toBeNull();
  });
});

describe('2. clocks past 2^32 are refused, and an exception never leaves the document different from the log', () => {
  it('two huge deleted runs are refused; the next genuine edit is applied and logged', () => {
    const net = new Network('hello\n', { writers: { ra: [A], rb: [B] } });
    const host = net.host.session, client = net.replica('rb').session.writerClient(B)!;
    const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate(client, 0, [{ deleted: 2 ** 53 - 5 }, { deleted: 100 }]) });
    expect(res.status).toBe('rejected');
    const jump = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate(client, 2 ** 40, [{ text: 'far' }]) });
    expect(jump.status).toBe('rejected');
    net.replica('ra').session.edit(A, (t) => t.insert(0, 'A '));
    const [pushed] = net.push('ra');
    expect(pushed!.status).toBe('applied');
    expect(host.text()).toBe('A hello\n');
    expect(reopen(net, host, net.host.log, 'host').text()).toBe('A hello\n');
  });

  it('a change callback that throws halfway leaves the document as the log has it', () => {
    const net = new Network('hello\n', { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    expect(() => ra.edit(A, (t) => { t.insert(0, 'half '); throw new Error('boom'); })).toThrow('boom');
    expect(ra.text()).toBe('hello\n');
    expect(ra.outbox()).toEqual([]);
  });
});

describe('3. a replica whose record is older than the host\'s never skips an accepted update', () => {
  function setup() {
    const net = new Network('hello\n', { writers: { ra: [A], rb: [B] } });
    // Dan gets a client id the host knows and rb does not yet.
    net.record = assignClientId(net.record, D, 'rd', seededRandom('dan')).record;
    net.access.allow(D);
    net.host.session.adopt(net.record);
    const rd = net.addReplica('rd', 'hello\n').session;
    rd.edit(D, (t) => t.insert(0, 'DAN ')); net.push('rd');
    return net;
  }

  it('the host\'s reply carries its record, and the replica adopts it before applying', () => {
    const net = setup();
    net.pull('rb');
    expect(net.replica('rb').session.text()).toBe('DAN hello\n');
  });

  it('without the record the cursor stops before the update, which applies once the record is adopted', () => {
    const net = setup(), rb = net.replica('rb').session;
    const reply = net.host.session.missingFor({ personId: B.personId, deviceId: B.deviceId }, { epoch: 1, stateVector: rb.stateVector(), afterSeq: rb.cursor });
    if (reply.status !== 'ok') throw new Error('expected entries');
    const before = rb.cursor;
    rb.applySync({ ...reply, record: undefined });
    expect(rb.cursor).toBe(before);
    rb.adopt(net.record);
    net.pull('rb');
    expect(rb.text()).toBe('DAN hello\n');
  });
});

describe('4. a document held as LF text never holds a CR, and a CRLF file is written uniformly', () => {
  const crlf = new Uint8Array(Buffer.from('one\r\ntwo\r\n', 'utf8'));

  it('writes every line end as CRLF, whatever the text held', () => {
    expect(Buffer.from(encodeText('a\r\nb\rc\n', { encoding: 'utf-8', newline: 'crlf' })).toString('latin1')).toBe('a\r\nb\r\nc\r\n');
  });

  it('local changes are normalised to LF, and a peer\'s update with a CR is refused as its draft', () => {
    const net = new Network('one\ntwo\n', { writers: { ra: [A], rb: [B] } });
    const decoded = decodeText(crlf);
    if (decoded.kind !== 'text') throw new Error('expected text');
    net.record = { ...net.record, format: decoded.format, revision: net.record.revision + 1 }; net.adoptAll();
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    ra.applyEdits(A, [{ from: 0, to: 0, insert: 'p\r\nq\rr\n' }]);
    expect(ra.text()).toBe('p\nq\nr\none\ntwo\n');
    ra.edit(A, (t) => t.insert(t.length, 'x\r\ny\r'));
    expect(ra.text()).toBe('p\nq\nr\none\ntwo\nx\ny\n');
    net.sync('ra', 'rb');
    expect(rb.text()).toBe(ra.text());
    const raw = new Y.Doc(); Y.applyUpdate(raw, rb.encodeState()); const sv = Y.encodeStateVector(raw);
    raw.clientID = rb.writerClient(B)!; raw.getText(TEXT_NAME).insert(0, 'bad\r\n');
    const res = net.host.session.receive({ actor: B, docId: DOC_ID, epoch: 1, update: Y.encodeStateAsUpdate(raw, sv) });
    expect(res.status === 'rejected' && res.reason).toBe('unsupported-content');
    expect(Buffer.from(encodeText(net.host.session.text(), decoded.format)).toString('latin1')).not.toMatch(/\r\r|\r(?!\n)/);
  });
});

describe('5. the held queue has budgets per person and per document, evicts by age and decodes each update once', () => {
  const gapped = (client: number, i: number, size = 10) => rawUpdate(client, 1_000_000 + i * 100_000, [{ text: 'h'.repeat(size) }]);

  it('one person cannot fill the queue for everyone', () => {
    const net = new Network('x\n', { writers: { ra: [A], rb: [B] } });
    const host = net.host.session, bc = net.replica('rb').session.writerClient(B)!, ac = net.replica('ra').session.writerClient(A)!;
    const results = Array.from({ length: 300 }, (_, i) => host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: gapped(bc, i) }).status);
    expect(results.filter((s) => s === 'held')).toHaveLength(256);
    expect(results.filter((s) => s === 'refused')).toHaveLength(44);
    expect(host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: gapped(ac, 0) }).status).toBe('held');
  });

  it('bytes are budgeted per person', () => {
    const net = new Network('x\n', { writers: { rb: [B] } });
    const host = net.host.session, bc = net.replica('rb').session.writerClient(B)!;
    const big = (i: number) => host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: gapped(bc, i, 3 * 1024 * 1024) }).status;
    expect([big(0), big(1), big(2)]).toEqual(['held', 'held', 'refused']);
  });

  it('bytes are budgeted per document too', () => {
    const net = new Network('x\n', { writers: { ra: [A], rb: [B] } });
    const host = DocumentSession.create({ record: net.record, log: new MemoryUpdateLog(), access: net.access, writer: 'h2', text: 'x\n', seq: 1, heldLimits: { cost: 64 * 1024 } });
    const bc = net.replica('rb').session.writerClient(B)!, ac = net.replica('ra').session.writerClient(A)!;
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: gapped(bc, 0, 40 * 1024) }).status).toBe('held');
    expect(host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: gapped(ac, 0, 40 * 1024) }).status).toBe('refused');
    expect(host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: gapped(ac, 0, 10 * 1024) }).status).toBe('held');
  });

  it('an update that can never apply is evicted by its holder\'s own later changes and returned to its author as a draft', () => {
    const net = new Network('x\n', { writers: { ra: [A], rb: [B] } });
    const hostLog = new MemoryUpdateLog();
    const host = DocumentSession.create({ record: net.record, log: hostLog, access: net.access, writer: 'h2', text: 'x\n', seq: 1, sequence: (() => { let s = 1; return () => ++s; })(), heldLimits: { maxOwnChanges: 5 } });
    const bc = net.replica('rb').session.writerClient(B)!;
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: gapped(bc, 0) }).status).toBe('held');
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    // Since the second fix pass, another author's changes never age it: only its holder's own do.
    for (let i = 0; i < 6; i++) host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: applied(ra.edit(A, (t) => t.insert(0, String(i)))) });
    expect(host.heldCount).toBe(1);
    for (let i = 0; i < 5; i++) host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: applied(rb.edit(B, (t) => t.insert(0, String(i)))) });
    expect(host.heldCount).toBe(0);
    const evicted = host.takeEvicted();
    expect(evicted).toHaveLength(1);
    expect(evicted[0]).toMatchObject({ author: B, reason: 'evicted' });
    expect(host.takeEvicted()).toEqual([]);
  });

  it('a held update is decoded once, not again on every accepted keystroke', () => {
    const net = new Network('x\n', { writers: { ra: [A], rb: [B] } });
    const host = net.host.session, bc = net.replica('rb').session.writerClient(B)!, ra = net.replica('ra').session;
    for (let i = 0; i < 100; i++) host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: gapped(bc, i) });
    const updates = Array.from({ length: 50 }, (_, i) => applied(ra.edit(A, (t) => t.insert(0, String(i % 10)))));
    const before = inspectCount();
    for (const update of updates) host.receive({ actor: A, docId: DOC_ID, epoch: 1, update });
    expect(inspectCount() - before).toBeLessThanOrEqual(updates.length * 2);
  });
});

describe('6. on the host, a sequence a peer supplies is not taken as acceptance', () => {
  it('a peer cannot skip the write check or the tombstone by claiming a sequence', () => {
    const net = new Network('x\n', { writers: { rb: [B] }, hostActors: [A] });
    const update = applied(net.replica('rb').session.edit(B, (t) => t.insert(0, 'b')));
    net.access.writers.delete(B.personId);
    const forbidden = net.host.session.receive({ actor: B, docId: DOC_ID, epoch: 1, update, seq: 5 });
    expect(forbidden.status === 'rejected' && forbidden.reason).toBe('forbidden');
    net.access.writers.add(B.personId);
    net.record = deleteDocument(net.record, A, 1000); net.adoptAll();
    const tomb = net.host.session.receive({ actor: B, docId: DOC_ID, epoch: 1, update, seq: 5 });
    expect(tomb.status === 'rejected' && tomb.reason).toBe('deleted');
  });
});

describe('7. duplicate lookups and sync read only what they need from the log', () => {
  class CountingLog extends MemoryUpdateLog {
    returned = 0;
    override read(epoch: number, afterSeq: number, limit?: number): LoggedUpdate[] { const r = super.read(epoch, afterSeq, limit); this.returned += r.length; return r; }
  }

  it('a duplicate is found by id, and a sync with a limit reads one page', () => {
    const net = new Network('x\n', { writers: { ra: [A] } });
    const log = new CountingLog();
    const host = DocumentSession.create({ record: net.record, log, access: net.access, writer: 'h2', text: 'x\n', seq: 1, sequence: (() => { let s = 1; return () => ++s; })() });
    const ra = net.replica('ra').session;
    const updates = Array.from({ length: 200 }, (_, i) => applied(ra.edit(A, (t) => t.insert(0, String(i % 10)))));
    for (const update of updates) host.receive({ actor: A, docId: DOC_ID, epoch: 1, update });
    log.returned = 0;
    const dup = host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: updates[0]! });
    expect(dup.status === 'duplicate' && dup.acceptedSeq).toBe(2);
    expect(log.returned).toBe(0);
    const reply = host.missingFor({ personId: A.personId, deviceId: A.deviceId }, { epoch: 1, stateVector: Y.encodeStateVector(new Y.Doc()), afterSeq: 1 }, 10);
    expect(reply.status === 'ok' && reply.entries.length).toBe(10);
    expect(reply.status === 'ok' && reply.more).toBe(true);
    expect(log.returned).toBeLessThanOrEqual(11);
  });
});

describe('8. a comment\'s quote is bounded', () => {
  it('keeps a bounded quote, the full length and a hash, and still notices a change past the quote', () => {
    const net = new Network(`${'word '.repeat(2000)}\n`, { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    const anchor = createAnchor(ra, 0, 9000);
    expect(anchor.quote.length).toBeLessThanOrEqual(1000);
    expect(anchor.quoteLength).toBe(9000);
    expect(resolveAnchor(ra, anchor)).toMatchObject({ status: 'anchored', quoteChanged: false });
    ra.edit(A, (t) => { t.delete(5000, 1); t.insert(5000, 'W'); });
    expect(resolveAnchor(ra, anchor)).toMatchObject({ status: 'anchored', quoteChanged: true });
  });
});

describe('9. lone surrogates are refused, and a checkpoint records both its text hash and its file hash', () => {
  it('two different texts never share a hash: a lone surrogate has none', () => {
    expect(() => textHash('\uD800')).toThrow();
    expect(textHash('�')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a local change that would hold a lone surrogate is refused and the text stays', () => {
    const net = new Network('x\n', { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    expect(ra.edit(A, (t) => t.insert(0, 'a\uD800b')).status).toBe('refused');
    expect(ra.text()).toBe('x\n');
    expect(ra.outbox()).toEqual([]);
    expect(ra.proposeChange({ actor: A, kind: 'agent-patch', base: { text: 'x\n', hash: textHash('x\n') }, proposed: 'x\uDC00\n' }).status).toBe('refused');
  });

  it('a checkpoint of a CRLF document records the hash of the exact CRLF bytes as well as the held text', () => {
    const bytes = new Uint8Array(Buffer.from('﻿one\r\ntwo\r\n', 'utf8'));
    const decoded = decodeText(bytes);
    if (decoded.kind !== 'text') throw new Error('expected text');
    const net = new Network('one\ntwo\n', { writers: { ra: [A] } });
    net.record = { ...net.record, format: decoded.format, revision: net.record.revision + 1 }; net.adoptAll();
    const cp = net.replica('ra').session.checkpoint({ author: A, seq: 3 });
    expect(cp.ref.textHash).toBe(textHash('one\ntwo\n'));
    expect(cp.ref.fileHash).toBe(bytesHash(bytes));
    expect(cp.ref.fileFormat).toEqual({ encoding: 'utf-8-bom', newline: 'crlf' });
    expect(checkpointText(cp)).toEqual({ ok: true, text: 'one\ntwo\n' });
    expect(checkpointText({ ...cp, ref: { ...cp.ref, fileHash: bytesHash(new Uint8Array([1])) } }).ok).toBe(false);
  });
});

describe('10. one author\'s undo never restores text another author also deleted', () => {
  function bothDelete(alsoB: boolean, bFirst = false) {
    const net = new Network('keep shared keep\n', { writers: { ra: [A], rb: [B] } });
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    ra.edit(A, (t) => t.delete(5, 7));
    if (alsoB) rb.edit(B, (t) => t.delete(5, 7));
    if (bFirst) net.sync('rb', 'ra'); else net.sync('ra', 'rb');
    net.pull('ra'); net.pull('rb');
    expect(ra.text()).toBe('keep keep\n');
    const undone = ra.undo(A);
    net.sync('ra', 'rb');
    return { net, undone };
  }

  // Since the second fix pass the host logs a deletion only if it deletes something new: of two concurrent deletions of
  // the same text, the one the host accepted first is the deletion, and the other is nobody's.
  it('both deleted it concurrently and B\'s reached the host first: A\'s undo is refused and it stays deleted everywhere', () => {
    const { net, undone } = bothDelete(true, true);
    expect(undone).toMatchObject({ status: 'refused', code: 'undo-blocked' });
    expect(new Set(net.texts())).toEqual(new Set(['keep keep\n']));
  });

  it('both deleted it concurrently and A\'s reached the host first: A\'s deletion is the one that counts, and A\'s undo restores it', () => {
    const { net, undone } = bothDelete(true);
    expect(undone.status).toBe('applied');
    expect(new Set(net.texts())).toEqual(new Set(['keep shared keep\n']));
  });

  it('A alone deleted it: A\'s undo restores it', () => {
    expect(new Set(bothDelete(false).net.texts())).toEqual(new Set(['keep shared keep\n']));
  });
});

describe('11. deleting others\' text is an edit right; every deletion is attributed and recoverable from history', () => {
  it('A restores, from the log\'s history, text B deleted', () => {
    const net = new Network('a paragraph by ana\n', { writers: { ra: [A], rb: [B] } });
    const ra = net.replica('ra').session, rb = net.replica('rb').session, host = net.host.session;
    const seqBefore = host.lastSeq;
    rb.edit(B, (t) => t.delete(0, t.length)); net.sync('rb', 'ra');
    expect(ra.text()).toBe('');
    const deletion = host.log.read(1, seqBefore).at(-1)!;
    expect(deletion.author as DocActor).toEqual(B);
    expect(Y.decodeUpdate(deletion.update).ds.clients.size).toBeGreaterThan(0);
    const past = host.textAt(seqBefore);
    expect(past).toEqual({ ok: true, text: 'a paragraph by ana\n' });
    if (!past.ok) return;
    const r = ra.proposeChange({ actor: A, kind: 'edit', base: { text: ra.text(), hash: ra.hash() }, proposed: past.text });
    expect(r.status).toBe('applied');
    net.sync('ra', 'rb');
    expect(new Set(net.texts())).toEqual(new Set(['a paragraph by ana\n']));
  });
});
