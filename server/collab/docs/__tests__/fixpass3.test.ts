import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { DocActor, DocumentRecord } from '../../../../shared/collab/documents.js';
import { MemoryUpdateLog } from '../log.js';
import { deleteDocument, renameDocument, restoreDocument, setFormat } from '../record.js';
import { DocumentSession, type DocumentDraft, type ReceiveResult } from '../session.js';
import { TEXT_NAME } from '../updates.js';
import { DOC_ID, Network, actor, seededRandom } from './fixtures.js';
import { rawUpdate } from './model.js';

/**
 * The third review of package 4A: three defects that made the host and a replica disagree for good or a restart throw,
 * and four smaller ones. One block per item, in the review's order. Each test failed on the code before the third fix
 * pass (docs/collab/progress/4A.md, "Third fix pass", says how each was shown failing). The model check
 * (model.test.ts) tests the invariant they all serve.
 */

const A = actor('ana'), B = actor('ben'), D = actor('dan'), H = actor('hal');
const applied = (r: { status: string; update?: Uint8Array }): Uint8Array => { if (r.status !== 'applied' || !r.update) throw new Error(`not applied: ${JSON.stringify(r)}`); return r.update; };
const reopen = (net: Network, s: DocumentSession, log: MemoryUpdateLog, writer: string, sequence?: () => number) => DocumentSession.open({ record: s.record, log, access: net.access, writer, sequence });
const counter = (start = 1) => { let s = start; return () => ++s; };
const rejected = (r: ReceiveResult) => (r.status === 'rejected' ? r.reason : r.status);

/** The host deletes the document; the replica, not told, types; the host refuses it; the replica takes the refusal. */
function refusedDraft(text: string, edit: (t: Y.Text) => void) {
  const net = new Network(text, { writers: { ra: [A] }, hostActors: [H] });
  const ra = net.replica('ra').session, host = net.host.session;
  net.record = deleteDocument(net.record, H, net.nextSeq()); host.adopt(net.record);
  ra.edit(A, edit);
  const [res] = net.push('ra');
  expect(rejected(res!)).toBe('deleted');
  const draft = ra.refusedByHost(ra.outbox()[0]!.id, 'deleted', 'The document was deleted.')!;
  net.record = restoreDocument(net.record); net.adoptAll();
  return { net, ra, host, draft };
}

describe('1. a refused update never gives its writer\'s numbers back', () => {
  it('(a) the draft\'s bytes reaching the host again after the writer typed on: host and replica still agree, also after restarts', () => {
    const { net, ra, host, draft } = refusedDraft('base\n', (t) => t.insert(0, 'DRAFT '));
    ra.edit(A, (t) => t.insert(0, 'new '));
    // The earlier documented restore path: the host receives the draft's update bytes, then the writer's outbox.
    host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: draft.update });
    net.push('ra'); net.pull('ra');
    expect(ra.text()).toBe(host.text());
    expect(ra.outbox()).toEqual([]);
    expect(reopen(net, ra, net.replica('ra').log, 'ra').text()).toBe(host.text());
    expect(reopen(net, host, net.host.log, 'host', () => net.nextSeq()).text()).toBe(host.text());
  });

  it('(b) restoring a draft applies its text as a new edit: merged when the lines are apart, a conflict (nothing applied) when not; never spliced', () => {
    const one = refusedDraft('base\n', (t) => t.insert(0, 'Hello world '));
    one.ra.edit(A, (t) => t.insert(0, 'x'));
    const r = one.ra.restoreDraft(one.draft);
    expect(r.status).toBe('conflict');
    if (r.status === 'conflict') expect(r.proposal.proposed.text).toBe('Hello world base\n');
    one.net.sync('ra');
    expect(one.host.text()).toBe('xbase\n');
    expect(one.ra.text()).toBe('xbase\n');

    const two = refusedDraft('one\nmid\ntwo\n', (t) => t.insert(8, 'Hello '));
    two.ra.edit(A, (t) => t.insert(0, 'x'));
    const m = two.ra.restoreDraft(two.draft);
    expect(m.status).toBe('merged');
    two.net.sync('ra');
    expect(two.host.text()).toBe('xone\nmid\nHello two\n');
    expect(two.ra.text()).toBe(two.host.text());
  });

  it('(c) an edit refused after a format change to LF: the next edit stays on screen, is sent after the placeholder and arrives; resends are held once', () => {
    const net = new Network('a\r\nb\n', { writers: { ra: [A] } });
    expect(net.record.format!.newline).toBe('mixed');
    const ra = net.replica('ra').session, host = net.host.session;
    ra.edit(A, (t) => t.insert(0, 'x\r\n'));
    net.record = setFormat(net.record, { ...net.record.format!, newline: 'lf' }); host.adopt(net.record);
    ra.edit(A, (t) => t.insert(t.length, 'KEEP'));
    const [first, second] = net.push('ra');
    expect(rejected(first!)).toBe('unsupported-content');
    expect(second!.status).toBe('held');
    for (let i = 0; i < 5; i++) host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: ra.outbox()[1]!.update });
    expect(host.heldCount).toBe(1);
    expect(ra.refusedByHost(ra.outbox()[0]!.id, 'unsupported-content', 'A CR in an LF document.')!.text).toBe('x\r\na\r\nb\nKEEP');
    expect(ra.text()).toBe('a\r\nb\nKEEP');
    ra.edit(A, (t) => t.insert(0, '0123456789'));
    net.push('ra'); net.pull('ra');
    expect(host.text()).toBe('0123456789a\r\nb\nKEEP');
    expect(ra.text()).toBe(host.text());
    expect(ra.outbox()).toEqual([]);
    expect(host.heldCount).toBe(0);
  });
});

describe('2. the log keeps exactly what was applied, a copy of held text must repeat it exactly, and opening a log never throws', () => {
  function setup() {
    const net = new Network('a\u{1F600}b\n', { writers: { rb: [B] } });
    const host = net.host.session, bc = net.replica('rb').session.writerClient(B)!, g = net.record.genesis.clientId;
    const x = rawUpdate([{ client: bc, clock: 0, items: [{ text: 'x', origin: [g, 0], right: [g, 1] }] }]);
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: x }).status).toBe('applied');
    return { net, host, bc, g, x };
  }
  const copyThenY = (bc: number, g: number, origin: [number, number]) => rawUpdate([{ client: bc, clock: 0, items: [{ text: 'x', origin, right: [g, 1] }, { text: 'y', origin: [bc, 0], right: [g, 1] }] }]);

  for (const [name, origin] of [['her own later position', (bc: number) => [bc, 1]], ['the inside of the emoji', (_: number, g: number) => [g, 1]], ['an id nobody holds', (bc: number) => [bc + 1, 7]]] as const) {
    it(`a copy of held text whose origin is ${name} is refused, and the host reopens to what it showed`, () => {
      const { net, host, bc, g } = setup();
      const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: copyThenY(bc, g, origin(bc, g) as [number, number]) });
      expect(rejected(res)).toBe('malformed');
      expect(host.text()).toBe('ax\u{1F600}b\n');
      const again = reopen(net, host, net.host.log, 'host', () => net.nextSeq());
      expect(again.text()).toBe(host.text());
      expect(again.setAside()).toEqual([]);
    });
  }

  it('a log holding an entry that cannot be applied (as the unfixed code logged) opens, sets it aside with a code, and nothing throws', () => {
    const { net, bc, g, x } = setup();
    const log = new MemoryUpdateLog();
    log.saveSnapshot(net.host.log.snapshot(1)!);
    log.append({ docId: DOC_ID, epoch: 1, author: B, update: x, seq: 103 });
    log.append({ docId: DOC_ID, epoch: 1, author: B, update: copyThenY(bc, g, [bc, 1]), seq: 104 });
    log.setCursor(1, 104);
    let s!: DocumentSession;
    expect(() => { s = DocumentSession.open({ record: net.record, log, access: net.access, writer: 'replica' }); }).not.toThrow();
    expect(s.text()).toBe('ax\u{1F600}b\n');
    expect(s.setAside()).toMatchObject([{ seq: 104, code: 'conflicting-copy' }]);
    expect(s.syncRequest().full).toBe(true);
    expect(s.textAt(103)).toEqual({ ok: true, text: 'ax\u{1F600}b\n' });
    expect(s.textAt(104).ok).toBe(false);
    // The replica asks for the host's whole state, which replaces what it could not apply.
    const reply = net.host.session.missingFor({ personId: B.personId, deviceId: B.deviceId }, s.syncRequest());
    expect(() => s.applySync(reply)).not.toThrow();
    expect(s.text()).toBe(net.host.session.text());
    expect(s.setAside()).toEqual([]);
  });
});

describe('3. every new item must land in the same place on every replica', () => {
  function setup(text = 'abcdefgh\n') {
    const net = new Network(text, { writers: { ra: [A], rb: [B] } });
    return { net, host: net.host.session, bc: net.replica('rb').session.writerClient(B)!, g: net.record.genesis.clientId };
  }

  it('a right origin left of the origin is refused; the host compacts, restarts and a new device joins to the same text', () => {
    const { net, host, bc, g } = setup();
    const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate([{ client: bc, clock: 0, items: [{ text: 'X', origin: [g, 3], right: [g, 1] }] }]) });
    expect(rejected(res)).toBe('malformed');
    expect(rejected(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate([{ client: bc, clock: 0, items: [{ text: 'X', origin: [g, 3], right: [g, 3] }] }]) }))).toBe('malformed');
    host.compact();
    expect(reopen(net, host, net.host.log, 'host', () => net.nextSeq()).text()).toBe('abcdefgh\n');
  });

  it('text its writer had already seen between the origin and the right origin is refused (a host and a replica would disagree)', () => {
    // From the model check: an item typed after `t` with its right origin at a `k` far to the right, the start text
    // between them. A replica that integrated its own `k` first placed it elsewhere than the host for good.
    const { host, bc, g } = setup('start\n');
    const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate([{ client: bc, clock: 0, items: [{ text: 'Q', origin: [g, 1], right: [g, 4] }] }]) });
    expect(rejected(res)).toBe('malformed');
    // Concurrent work between the two is not known to the writer and is no reason to refuse.
    const { net: n2, host: h2, bc: b2, g: g2 } = setup('start\n');
    n2.replica('ra').session.edit(A, (t) => t.insert(2, 'P')); n2.push('ra');
    expect(h2.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate([{ client: b2, clock: 0, items: [{ text: 'Q', origin: [g2, 1], right: [g2, 2] }] }]) }).status).toBe('applied');
    n2.sync('ra', 'rb');
    expect(new Set(n2.texts()).size).toBe(1);
  });

  it('no reference or deletion may cut a character in two', () => {
    const { host, bc, g } = setup('a\u{1F600}b\n');
    const tries = [
      rawUpdate([{ client: bc, clock: 0, items: [{ text: 'q', origin: [g, 1], right: null }] }]),
      rawUpdate([{ client: bc, clock: 0, items: [{ text: 'q', origin: null, right: [g, 2] }] }]),
      rawUpdate([], [[g, 2, 1]]),
      rawUpdate([], [[g, 1, 1]]),
    ];
    for (const update of tries) expect(rejected(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update }))).toBe('malformed');
    expect(host.text()).toBe('a\u{1F600}b\n');
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate([], [[g, 1, 2]]) }).status).toBe('applied');
    expect(host.text()).toBe('ab\n');
  });

  it('a local change that would cut a character is refused before it is sent', () => {
    const { net } = setup('a\u{1F600}b\n');
    const ra = net.replica('ra').session;
    expect(ra.edit(A, (t) => t.insert(2, 'q'))).toMatchObject({ status: 'refused', code: 'unsupported-content' });
    expect(ra.edit(A, (t) => t.delete(2, 1))).toMatchObject({ status: 'refused', code: 'unsupported-content' });
    expect(ra.text()).toBe('a\u{1F600}b\n');
    expect(ra.outbox()).toEqual([]);
  });
});

describe('4. a resend of an update already held takes no further slot', () => {
  it('one stuck update sent 300 times is held once', () => {
    const net = new Network('x\n', { writers: { rb: [B] } });
    const host = net.host.session, bc = net.replica('rb').session.writerClient(B)!;
    const stuck = rawUpdate([{ client: bc, clock: 1_000_000, items: [{ text: 'h' }] }]);
    for (let i = 0; i < 300; i++) expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: stuck }).status).toBe('held');
    expect(host.heldCount).toBe(1);
  });
});

describe('5. no record can make later honest records unacceptable', () => {
  it('a revision far past what a record changes is refused; a jump within the bound is taken, and honest assignments still arrive', () => {
    const net = new Network('x\n', { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    expect(ra.adopt({ ...net.record, revision: Number.MAX_SAFE_INTEGER } as DocumentRecord)).toMatchObject({ status: 'refused', code: 'revision-jump' });
    net.record = renameDocument(net.record, 'src/renamed.ts');
    expect(ra.adopt(net.record).status).toBe('adopted');
    const ahead: DocumentRecord = { ...net.record, revision: net.record.revision + 60 };
    expect(ra.adopt(ahead).status).toBe('adopted');
    // An honest record below that revision still brings the client id it adds, so entries using it can apply.
    net.record = { ...net.record, clients: [...net.record.clients, { clientId: 4242, actorKey: `person:${D.personId}:${D.deviceId}`, actor: D, writer: 'rd' }], revision: net.record.revision + 1 };
    expect(ra.adopt(net.record).status).toBe('adopted');
    expect(ra.record.clients.some((c) => c.clientId === 4242)).toBe(true);
    expect(ra.record.path).toBe('src/renamed.ts');
  });
});

describe('6. the record of deletions is capped per author', () => {
  it('one member\'s flood of one-character deletions does not take another\'s undo away', () => {
    const net = new Network(`keep ${'z'.repeat(400)}\n`, { writers: { ra: [A], rb: [B] } });
    const raLog = new MemoryUpdateLog();
    const ra = DocumentSession.create({ record: net.record, log: raLog, access: net.access, writer: 'ra', text: `keep ${'z'.repeat(400)}\n`, seq: net.genesisSeq, claimsCap: 50 });
    net.replicas.set('ra', { name: 'ra', log: raLog, session: ra });
    ra.edit(A, (t) => t.delete(0, 5)); net.sync('ra');
    const rb = net.replica('rb').session;
    net.pull('rb');
    rb.edit(B, (t) => { for (let i = 0; i < 120; i++) t.delete(i, 1); }); net.sync('rb');
    net.pull('ra');
    expect(ra.historyStats().claims).toBeLessThanOrEqual(100);
    expect(ra.undo(A).status).toBe('applied');
    expect(ra.text().startsWith('keep ')).toBe(true);
  });
});

describe('7. strikes decay with time, not only with other people\'s changes', () => {
  it('in a quiet document a person refused for strikes is taken again once the time window has passed', () => {
    const net = new Network('hello\n', { writers: { rb: [B], h2: [A] } });
    let now = 1_000_000;
    const host = DocumentSession.create({ record: net.record, log: new MemoryUpdateLog(), access: net.access, writer: 'h2', text: 'hello\n', seq: 1, sequence: counter(), clock: () => now });
    const inner = host as unknown as { integrate(update: Uint8Array, origin: unknown): void };
    const real = inner.integrate.bind(host);
    let failNext = false;
    inner.integrate = (update, origin) => { real(update, origin); if (failNext) { failNext = false; throw new Error('forced'); } };
    const b1 = applied(net.replica('rb').session.edit(B, (t) => t.insert(0, 'B ')));
    for (let i = 0; i < 3; i++) { failNext = true; expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: b1 }).status).toBe('rejected'); }
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: b1 })).toMatchObject({ status: 'refused', code: 'rate-limited' });
    now += 11 * 60_000;
    expect(host.strikeCount(B.personId)).toBe(0);
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: b1 }).status).toBe('applied');
  });
});

describe('found by the model check in this pass', () => {
  it('a replica\'s compaction keeps exactly the accepted state at the snapshot\'s sequence, and its request names nothing above its cursor', () => {
    // The writer's update is refused (its placeholder waits), a later one of theirs is acknowledged at once, and the host
    // compacts before the replica catches up: the snapshot at that sequence must still be complete on its own.
    const { net, ra, host } = refusedDraft('start\n', (t) => t.insert(6, 'zzz'));
    ra.edit(A, (t) => t.insert(0, 'k'));
    const outbox = ra.outbox();
    const later = outbox[outbox.length - 1]!;
    const res = host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: later.update });
    expect(res.status).toBe('held');
    net.push('ra');
    host.compact();
    net.pull('ra');
    expect(ra.text()).toBe(host.text());
    expect(reopen(net, ra, net.replica('ra').log, 'ra').text()).toBe(host.text());
    const before = ra.syncRequest();
    expect(Y.decodeStateVector(before.stateVector).get(ra.writerClient(A)!) ?? 0).toBeLessThanOrEqual(Y.getState(ra.yDoc.store, ra.writerClient(A)!));
  });

  it('restoring a draft into a document whose text moved, from another device of the author, is that device\'s own new edit', () => {
    const { net, draft } = refusedDraft('one\n', (t) => t.insert(4, 'two\n'));
    net.assign(A, 'ra2');
    const ra2 = net.addReplica('ra2', 'one\n').session;
    net.pull('ra2');
    const r = ra2.restoreDraft(draft as DocumentDraft);
    expect(r.status).toBe('applied');
    net.sync('ra2', 'ra');
    expect(new Set(net.texts())).toEqual(new Set(['one\ntwo\n']));
    void seededRandom; void TEXT_NAME; void (null as unknown as DocActor);
  });
});
