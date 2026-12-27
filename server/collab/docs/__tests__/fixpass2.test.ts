import { performance } from 'node:perf_hooks';
import * as encoding from 'lib0/encoding';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { DocActor, DocumentRecord, RelativePositionJson, TextAnchor } from '../../../../shared/collab/documents.js';
import { createAnchor, resolveAnchor } from '../comments.js';
import { MemoryUpdateLog } from '../log.js';
import { actorKey, assignClientId, setFormat } from '../record.js';
import { DocumentSession, type DocumentStrike, type SyncReply } from '../session.js';
import { isWellFormed } from '../text.js';
import { TEXT_NAME } from '../updates.js';
import { DOC_ID, Network, actor, prng, seededRandom, settleOf } from './fixtures.js';

/**
 * The second review of package 4A: two defects that lose or diverge text, and five earlier fixes that were broken or
 * weak. One block per item, in the review's order. Each test failed before its fix (docs/collab/progress/4A.md, "Fix
 * pass", says how each was shown failing).
 */

const A = actor('ana'), B = actor('ben'), D = actor('dan');
const applied = (r: ReturnType<DocumentSession['edit']>): Uint8Array => { if (r.status !== 'applied') throw new Error(`not applied: ${JSON.stringify(r)}`); return r.update; };
const reopen = (net: Network, log: MemoryUpdateLog, writer: string, sequence?: () => number) => DocumentSession.open({ record: net.record, log, access: net.access, writer, sequence });
const counter = (start = 1) => { let s = start; return () => ++s; };
const reader = (a: DocActor) => ({ personId: a.personId, deviceId: a.deviceId });

interface RawItem { text?: string; deleted?: number; origin?: [number, number]; right?: [number, number] }

/** Writes an update by hand, so a test can say exactly which origins and deletions it carries. */
function rawUpdate(clients: Array<{ client: number; clock: number; items: RawItem[] }>, ds: Array<[number, number, number]> = []): Uint8Array {
  const enc = new Y.UpdateEncoderV1();
  encoding.writeVarUint(enc.restEncoder, clients.length);
  for (const { client, clock, items } of clients) {
    encoding.writeVarUint(enc.restEncoder, items.length);
    enc.writeClient(client);
    encoding.writeVarUint(enc.restEncoder, clock);
    for (const item of items) {
      enc.writeInfo((item.text !== undefined ? 4 : 1) | (item.origin ? 0x80 : 0) | (item.right ? 0x40 : 0));
      if (item.origin) enc.writeLeftID(Y.createID(item.origin[0], item.origin[1]));
      if (item.right) enc.writeRightID(Y.createID(item.right[0], item.right[1]));
      if (!item.origin && !item.right) { enc.writeParentInfo(true); enc.writeString(TEXT_NAME); }
      if (item.text !== undefined) enc.writeString(item.text); else enc.writeLen(item.deleted!);
    }
  }
  const byClient = new Map<number, Array<[number, number]>>();
  for (const [client, clock, len] of ds) { const list = byClient.get(client) ?? []; list.push([clock, len]); byClient.set(client, list); }
  encoding.writeVarUint(enc.restEncoder, byClient.size);
  for (const [client, items] of byClient) {
    encoding.writeVarUint(enc.restEncoder, client);
    encoding.writeVarUint(enc.restEncoder, items.length);
    for (const [clock, len] of items) { enc.writeDsClock(clock); enc.writeDsLen(len); }
  }
  return enc.toUint8Array();
}

/** An update that waits forever: text far past the writer's clock. */
const gapped = (client: number, i: number, size = 10) => rawUpdate([{ client, clock: 1_000_000 + i * 100_000, items: [{ text: 'h'.repeat(size) }] }]);

/** The update an attacker makes: a document holding a session's state, writing under whatever client id it likes. */
function forgedUpdate(base: DocumentSession, clientId: number, change: (doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, base.encodeState());
  const before = Y.encodeStateVector(doc);
  doc.clientID = clientId;
  change(doc);
  return Y.encodeStateAsUpdate(doc, before);
}

describe('A. a replica never loses text it wrote, whatever happens to acknowledgements, compaction and restarts', () => {
  it('the exact sequence: acknowledgement lost, host compacts, replica pulls the snapshot, the late acknowledgement, a restart', () => {
    const net = new Network('base\n', { writers: { ra: [A] } });
    const ra = net.replica('ra');
    ra.session.edit(A, (t) => t.insert(0, 'MINE '));
    const [mine] = ra.session.outbox();
    const res = net.host.session.receive({ actor: A, docId: DOC_ID, epoch: 1, update: mine!.update });
    if (res.status !== 'applied') throw new Error('expected the host to accept');
    // The acknowledgement is lost. The host compacts, and the replica pulls the snapshot.
    net.host.session.compact();
    net.pull('ra');
    ra.session.acknowledge(mine!.id, res.entry!.seq!);
    const reopened = reopen(net, ra.log, 'ra');
    expect(reopened.text()).toBe('MINE base\n');
    expect(net.host.session.text()).toBe('MINE base\n');
    expect(reopened.outbox()).toEqual([]);
  });

  it('even a request that names the live state (an older peer) loses nothing: unconfirmed work stays pending and a late acknowledgement is folded in', () => {
    const net = new Network('base\n', { writers: { ra: [A] } });
    const ra = net.replica('ra');
    ra.session.edit(A, (t) => t.insert(0, 'MINE '));
    const [mine] = ra.session.outbox();
    const res = net.host.session.receive({ actor: A, docId: DOC_ID, epoch: 1, update: mine!.update });
    if (res.status !== 'applied') throw new Error('expected the host to accept');
    net.host.session.compact();
    ra.session.applySync(net.host.session.missingFor(reader(A), { epoch: 1, stateVector: ra.session.stateVector(), afterSeq: ra.session.cursor }));
    expect(ra.session.outbox()).toHaveLength(1);
    ra.session.acknowledge(mine!.id, res.entry!.seq!);
    expect(reopen(net, ra.log, 'ra').text()).toBe('MINE base\n');
  });

  it('seeded property: edits, lost and late acknowledgements, compactions, snapshots and restarts end equal with nothing accepted lost', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const rnd = prng(seed * 104_729);
      const names = ['r0', 'r1'], actors = names.map((n) => actor(`${n}-${seed}`));
      const net = new Network('one\ntwo\n', { seed: `a${seed}`, writers: { r0: [actors[0]!], r1: [actors[1]!] } });
      // Every update the host ever logs, applied to a document of its own: what the host must still hold at the end.
      const oracle = new Y.Doc(); oracle.clientID = 7;
      Y.applyUpdate(oracle, net.host.session.encodeState());
      const append = net.host.log.append.bind(net.host.log);
      net.host.log.append = (e) => { const out = append(e); Y.applyUpdate(oracle, e.update); return out; };
      const lost: Array<{ name: string; id: string; seq: number; how: 'logged' | 'contained' }> = [];
      const restartHost = () => { net.host.session = reopen(net, net.host.log, 'host', () => net.nextSeq()); };
      const restart = (name: string) => { const r = net.replica(name); net.replicas.set(name, { ...r, session: reopen(net, r.log, name) }); };
      const pushLossy = (name: string, lossy: boolean) => {
        const r = net.replica(name);
        for (const e of r.session.outbox()) {
          const ack = settleOf(net.host.session.receive({ actor: e.author, docId: e.docId, epoch: e.epoch, update: e.update }));
          if (!ack) continue;
          if (lossy && rnd.next() < 0.35) lost.push({ name, id: e.id, ...ack }); else r.session.acknowledge(e.id, ack.seq, ack.how);
        }
      };
      for (let step = 0; step < 90; step++) {
        const roll = rnd.next(), name = rnd.pick(names), i = names.indexOf(name), s = net.replica(name).session;
        if (roll < 0.34) {
          const len = s.text().length;
          if (len > 4 && rnd.next() < 0.25) { const at = rnd.int(len - 2); s.edit(actors[i]!, (t) => t.delete(at, 1 + rnd.int(2))); }
          else s.edit(actors[i]!, (t) => t.insert(rnd.int(len + 1), `<${name}.${step}>`));
        } else if (roll < 0.52) pushLossy(name, true);
        else if (roll < 0.68) net.pull(name);
        else if (roll < 0.76 && lost.length) { const [late] = lost.splice(rnd.int(lost.length), 1); net.replica(late!.name).session.acknowledge(late!.id, late!.seq, late!.how); }
        else if (roll < 0.83) net.host.session.compact();
        else if (roll < 0.92) restart(name);
        else if (roll < 0.96) restartHost();
        else if (lost.length) lost.splice(rnd.int(lost.length), 1);
      }
      for (const late of rnd.shuffle(lost.splice(0))) if (rnd.next() < 0.5) net.replica(late.name).session.acknowledge(late.id, late.seq, late.how);
      for (let round = 0; round < 3; round++) { for (const n of names) pushLossy(n, false); for (const n of names) net.pull(n); }
      const texts = net.texts();
      expect(new Set(texts).size, `seed ${seed}: ${JSON.stringify(texts)}`).toBe(1);
      expect(oracle.getText(TEXT_NAME).toString(), `seed ${seed}`).toBe(net.host.session.text());
      for (const n of names) {
        expect(net.replica(n).session.outbox(), `seed ${seed} ${n}`).toEqual([]);
        restart(n);
        expect(net.replica(n).session.text(), `seed ${seed} ${n} after a restart`).toBe(texts[0]);
      }
      restartHost();
      expect(net.host.session.text(), `seed ${seed} host after a restart`).toBe(texts[0]);
    }
  });
});

describe('B. a replica applies the host\'s accepted entries as the host applied them, and always makes progress', () => {
  it('a format change from mixed to LF does not stall a catching-up replica on the old CR entries', () => {
    const net = new Network('a\r\nb\n', { writers: { ra: [A], rb: [B] } });
    expect(net.record.format!.newline).toBe('mixed');
    const host = net.host.session, rb = net.replica('rb').session;
    net.replica('ra').session.edit(A, (t) => t.insert(0, 'x\r\ny\n'));
    net.push('ra');
    net.record = setFormat(net.record, { ...net.record.format!, newline: 'lf' });
    host.adopt(net.record);
    for (let i = 0; i < 3; i++) net.pull('rb');
    expect(rb.text()).toBe(host.text());
    expect(rb.cursor).toBe(host.lastSeq);
  });

  it('an accepted entry that truly cannot be applied makes the replica ask for a fresh snapshot, once, and recover', () => {
    const net = new Network('x\n', { writers: { ra: [A], rb: [B] } });
    const host = net.host.session, rb = net.replica('rb').session, ra = net.replica('ra').session;
    ra.edit(A, (t) => t.insert(0, 'a')); ra.edit(A, (t) => t.insert(0, 'b')); net.push('ra');
    const reply = host.missingFor(reader(B), rb.syncRequest());
    if (reply.status !== 'ok') throw new Error('expected entries');
    const broken: SyncReply = { ...reply, entries: [{ ...reply.entries[0]!, update: new Uint8Array([0, 1, 2, 250]) }, ...reply.entries.slice(1)] };
    rb.applySync(broken);
    expect(rb.syncHealth().state).toBe('catching-up');
    expect(rb.syncRequest().full).toBe(true);
    net.pull('rb');
    expect(rb.text()).toBe(host.text());
    expect(rb.cursor).toBe(host.lastSeq);
    expect(rb.syncHealth().state).toBe('ok');
    expect(rb.syncRequest().full).toBeFalsy();
  });

  it('a host whose snapshots can never be applied leaves the replica stalled, visibly, after a bounded number of requests', () => {
    const net = new Network('x\n', { writers: { ra: [A], rb: [B] } });
    const rb = net.replica('rb').session;
    const evil = forgedUpdate(rb, 999_999, (d) => d.getText(TEXT_NAME).insert(0, 'unassigned '));
    let fullRequests = 0;
    for (let i = 0; i < 8; i++) {
      const req = rb.syncRequest();
      if (req.full) fullRequests++;
      const reply: SyncReply = req.full
        ? { status: 'ok', epoch: 1, snapshot: Y.mergeUpdates([rb.encodeState(), evil]), snapshotSeq: 300, entries: [], lastSeq: 300, more: false }
        : { status: 'ok', epoch: 1, snapshot: null, snapshotSeq: null, entries: [{ seq: 200, author: B, update: evil, id: 'x' }], lastSeq: 200, more: false };
      expect(() => rb.applySync(reply)).not.toThrow();
    }
    expect(rb.syncHealth().state).toBe('stalled');
    expect(fullRequests).toBeGreaterThan(0);
    expect(fullRequests).toBeLessThanOrEqual(3);
    expect(rb.syncRequest().full).toBeFalsy();
    expect(rb.text()).toBe('x\n');
  });
});

describe('C. a record from the host is adopted only if it keeps every client assignment of the epoch', () => {
  function setup() {
    const net = new Network('base\n', { writers: { ra: [A], rb: [B] } });
    net.replica('rb').session.edit(B, (t) => t.insert(0, 'ben ')); net.push('rb');
    return net;
  }

  it('a forged reassignment of client ids is refused, so the text stays credited to its author and sync carries on', () => {
    const net = setup(), ra = net.replica('ra').session;
    const forged: DocumentRecord = { ...net.record, revision: net.record.revision + 1, clients: net.record.clients.map((c) => c.actorKey === actorKey(B) ? { ...c, actorKey: actorKey(A), actor: A } : c) };
    const reply = net.host.session.missingFor(reader(A), { epoch: 1, stateVector: ra.stateVector(), afterSeq: ra.cursor });
    if (reply.status !== 'ok') throw new Error('expected entries');
    ra.applySync({ ...reply, record: forged });
    expect(ra.record.clients).toEqual(net.record.clients);
    expect(ra.text()).toBe('ben base\n');
    expect(ra.authorship()[0]!.actor).toEqual(B);
    net.replica('rb').session.edit(B, (t) => t.insert(0, 'more ')); net.push('rb'); net.pull('ra');
    expect(ra.text()).toBe(net.host.session.text());
  });

  it('a record that drops an assignment, or goes backwards, is refused', () => {
    const net = setup(), ra = net.replica('ra').session;
    const dropped = { ...net.record, revision: net.record.revision + 1, clients: net.record.clients.filter((c) => c.actorKey !== actorKey(B)) };
    expect(ra.adopt(dropped)).toMatchObject({ status: 'refused' });
    expect(ra.record.clients).toHaveLength(2);
    const older = { ...net.record, revision: net.record.revision - 1, path: 'src/older.ts' };
    expect(ra.adopt(older)).toMatchObject({ status: 'refused' });
    expect(ra.record.path).toBe('src/main.ts');
  });

  it('an accepted entry is checked against the assignment in force at its own sequence', () => {
    const net = new Network('x\n', { writers: { ra: [A] } });
    net.record = assignClientId(net.record, D, 'rd', seededRandom('dan'), 500).record;
    net.access.allow(D); net.adoptAll();
    const assignment = net.record.clients.find((c) => c.actorKey === actorKey(D))!;
    expect(assignment.seq).toBe(500);
    const ra = net.replica('ra').session;
    const update = forgedUpdate(ra, assignment.clientId, (d) => d.getText(TEXT_NAME).insert(0, 'dan '));
    const early = ra.receive({ actor: D, docId: DOC_ID, epoch: 1, update, seq: 400 });
    expect(early.status === 'rejected' && early.reason).toBe('client-id');
    expect(ra.receive({ actor: D, docId: DOC_ID, epoch: 1, update, seq: 600 }).status).toBe('applied');
  });
});

describe('1. references an update cannot satisfy are refused before anything is applied, and a rebuild is the last resort', () => {
  function setup() {
    // A has a client id on the host too, so the host can run A's undo.
    const net = new Network('hello\n', { writers: { ra: [A], rb: [B] }, hostActors: [A] });
    net.replica('ra').session.edit(A, (t) => t.insert(0, 'A ')); net.push('ra');
    return { net, host: net.host.session, bc: net.replica('rb').session.writerClient(B)!, g: net.record.genesis.clientId };
  }

  it('an item whose origin is a later clock of its own writer is refused, and nobody\'s undo history is lost', () => {
    const { host, bc, g } = setup();
    const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate([{ client: bc, clock: 0, items: [{ text: 'x', origin: [bc, 1] }, { text: 'y', origin: [g, 0] }] }]) });
    expect(res.status === 'rejected' && res.reason).toBe('malformed');
    expect(host.undo(A).status).toBe('applied');
    expect(host.text()).toBe('hello\n');
  });

  it('so is one whose right origin is a later clock of its own writer', () => {
    const { host, bc, g } = setup();
    const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate([{ client: bc, clock: 0, items: [{ text: 'x', right: [bc, 1] }, { text: 'y', origin: [g, 0] }] }]) });
    expect(res.status === 'rejected' && res.reason).toBe('malformed');
    expect(host.undo(A).status).toBe('applied');
  });

  it('so are two writers\' items that refer to each other in a cycle inside one update', () => {
    const { net, host } = setup();
    net.assign(B, 'rb2');
    const [c1, c2] = net.record.clients.filter((c) => c.actorKey === actorKey(B)).map((c) => c.clientId);
    const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate([{ client: c1!, clock: 0, items: [{ text: 'p', origin: [c2!, 0] }] }, { client: c2!, clock: 0, items: [{ text: 'q', origin: [c1!, 0] }] }]) });
    expect(res.status === 'rejected' && res.reason).toBe('malformed');
    expect(host.undo(A).status).toBe('applied');
  });

  it('when Yjs fails anyway, the rebuild keeps the others\' undo histories, strikes the sender, and rate-limits them', () => {
    const net = new Network('hello\n', { writers: { ra: [A], rb: [B], h2: [A] } });
    const strikes: DocumentStrike[] = [];
    const host = DocumentSession.create({ record: net.record, log: new MemoryUpdateLog(), access: net.access, writer: 'h2', text: 'hello\n', seq: 1, sequence: counter(), onStrike: (s) => strikes.push(s) });
    // Stand in for a Yjs failure nobody has found yet: the next apply integrates the update and then throws.
    const inner = host as unknown as { integrate(update: Uint8Array, origin: unknown): void };
    const real = inner.integrate.bind(host);
    let failNext = false;
    inner.integrate = (update, origin) => { real(update, origin); if (failNext) { failNext = false; throw new Error('forced'); } };
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    expect(host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: applied(ra.edit(A, (t) => t.insert(0, 'A '))) }).status).toBe('applied');
    const b1 = applied(rb.edit(B, (t) => t.insert(0, 'B ')));
    for (let i = 1; i <= 3; i++) {
      failNext = true;
      expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: b1 }).status).toBe('rejected');
      expect(strikes).toHaveLength(i);
      expect(host.text()).toBe('A hello\n');
    }
    expect(strikes[0]).toMatchObject({ personId: B.personId, count: 1 });
    expect(host.strikeCount(B.personId)).toBe(3);
    const limited = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: b1 });
    expect(limited.status === 'refused' && limited.code).toBe('rate-limited');
    expect(host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: applied(ra.edit(A, (t) => t.insert(0, 'a '))) }).status).toBe('applied');
    expect(host.undo(A).status).toBe('applied');
    expect(host.undo(A).status).toBe('applied');
    expect(host.text()).toBe('hello\n');
  });

  it('a refused local change keeps every other actor\'s undo history on the replica', () => {
    const agent = actor('ana', 'helper');
    const net = new Network('x\n', { writers: { ra: [A, agent] } });
    const ra = net.replica('ra').session;
    ra.edit(agent, (t) => t.insert(t.length, 'agent '));
    ra.edit(A, (t) => t.insert(0, 'mine '));
    expect(ra.edit(A, (t) => t.insert(0, 'bad\uD800')).status).toBe('refused');
    expect(ra.undo(agent).status).toBe('applied');
    expect(ra.text()).toBe('mine x\n');
    expect(ra.undo(A).status).toBe('applied');
    expect(ra.text()).toBe('x\n');
  });
});

describe('5. held updates are budgeted per person in what they keep, indexed, and aged only by their holder', () => {
  it('one person\'s devices share one budget', () => {
    const ana2: DocActor = { personId: A.personId, deviceId: actor('ana-second-device').deviceId };
    const net = new Network('x\n', { writers: { ra: [A], ra2: [ana2], rb: [B] } });
    const host = DocumentSession.create({ record: net.record, log: new MemoryUpdateLog(), access: net.access, writer: 'h2', text: 'x\n', seq: 1, heldLimits: { perPersonCount: 10 } });
    const ac = net.replica('ra').session.writerClient(A)!, a2c = net.replica('ra2').session.writerClient(ana2)!, bc = net.replica('rb').session.writerClient(B)!;
    const statuses = [
      ...Array.from({ length: 8 }, (_, i) => host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: gapped(ac, i) }).status),
      ...Array.from({ length: 8 }, (_, i) => host.receive({ actor: ana2, docId: DOC_ID, epoch: 1, update: gapped(a2c, i) }).status),
    ];
    expect(statuses.filter((s) => s === 'held')).toHaveLength(10);
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: gapped(bc, 0) }).status).toBe('held');
  });

  it('a held update costs what is kept of it: its bytes and a small summary, never its decoded form', () => {
    const net = new Network('x\n', { writers: { rb: [B] } });
    const host = net.host.session, bc = net.replica('rb').session.writerClient(B)!;
    const big = gapped(bc, 0, 3 * 1024 * 1024);
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: big }).status).toBe('held');
    const stats = host.heldStats();
    expect(stats.count).toBe(1);
    expect(stats.cost).toBeGreaterThanOrEqual(big.byteLength);
    expect(stats.cost).toBeLessThan(big.byteLength + 4096);
  });

  it('an honest keystroke does not look at held updates waiting on something else', () => {
    const net = new Network(`${'line of text\n'.repeat(400)}`, { writers: { ra: [A], rb: [B] } });
    const host = net.host.session, bc = net.replica('rb').session.writerClient(B)!, g = net.record.genesis.clientId, ra = net.replica('ra').session;
    const ds: Array<[number, number, number]> = Array.from({ length: 300 }, (_, k) => [g, k * 10, 2]);
    for (let i = 0; i < 200; i++) expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: rawUpdate([{ client: bc, clock: 1_000_000 + i * 1000, items: [{ text: 'h' }] }], ds) }).status).toBe('held');
    const before = host.heldStats().checks;
    for (let i = 0; i < 50; i++) expect(host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: applied(ra.edit(A, (t) => t.insert(0, 'k'))) }).status).toBe('applied');
    expect(host.heldStats().checks - before).toBe(0);
    expect(host.heldCount).toBe(200);
  });

  it('another author\'s activity never evicts a held update; its holder\'s own later changes do', () => {
    const net = new Network('x\n', { writers: { ra: [A], rb: [B] } });
    const host = DocumentSession.create({ record: net.record, log: new MemoryUpdateLog(), access: net.access, writer: 'h2', text: 'x\n', seq: 1, sequence: counter(), heldLimits: { maxOwnChanges: 20 } });
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: gapped(rb.writerClient(B)!, 0) }).status).toBe('held');
    for (let i = 0; i < 10_000; i++) host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: applied(ra.edit(A, (t) => t.insert(0, 'a'))) });
    expect(host.heldCount).toBe(1);
    expect(host.takeEvicted()).toEqual([]);
    for (let i = 0; i < 20; i++) host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: applied(rb.edit(B, (t) => t.insert(0, 'b'))) });
    expect(host.heldCount).toBe(0);
    expect(host.takeEvicted()).toMatchObject([{ author: B, reason: 'evicted' }]);
  });
});

describe('8 and 9. anchors never split a surrogate pair, and a peer-supplied anchor never makes anything throw', () => {
  const astral = 'a\u{1F600}b\u{1F600}c\n';

  it('a range starting or ending inside a pair is snapped outward', () => {
    const net = new Network(astral, { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    expect(() => createAnchor(ra, 2, 5)).not.toThrow();
    const anchor = createAnchor(ra, 2, 5);
    expect(anchor.quote).toBe('\u{1F600}b\u{1F600}');
    expect(resolveAnchor(ra, anchor)).toMatchObject({ status: 'anchored', from: 1, to: 6, quoteChanged: false });
  });

  it('a forged start in the middle of a pair, and malformed positions, come back as coded results', () => {
    const net = new Network(astral, { writers: { ra: [A] } });
    const ra = net.replica('ra').session;
    const anchor = createAnchor(ra, 1, 3);
    const item = anchor.start.item!;
    const forged: TextAnchor = { ...anchor, start: { ...anchor.start, item: { client: item.client, clock: item.clock + 1 } } };
    expect(() => resolveAnchor(ra, forged)).not.toThrow();
    expect(resolveAnchor(ra, forged)).toMatchObject({ status: 'invalid', code: 'inside-surrogate-pair' });
    const junk: unknown[] = [null, {}, { item: { client: item.client, clock: -1 } }, { item: { client: item.client, clock: Number.NaN } }, { tname: 'other' }, { type: null, tname: null, item: null }, { item: { client: 'x', clock: 1 } }];
    for (const start of junk) {
      const bad = { ...anchor, start } as unknown as TextAnchor;
      expect(() => resolveAnchor(ra, bad)).not.toThrow();
      expect(resolveAnchor(ra, bad).status).toBe('invalid');
    }
    expect(() => resolveAnchor(ra, null as unknown as TextAnchor)).not.toThrow();
  });

  it('fuzz: random ranges and random positions over text full of astral characters never throw', () => {
    const rnd = prng(8_009);
    const alphabet = ['a', 'b', '\n', '\u{1F600}', '\u{1D11E}', 'é', ' '];
    let text = '';
    for (let i = 0; i < 300; i++) text += rnd.pick(alphabet);
    const net = new Network(text, { writers: { ra: [A] } });
    const ra = net.replica('ra').session, g = net.record.genesis.clientId, ac = ra.writerClient(A)!;
    // Split the starting text into several items, some between the halves of a pair.
    for (let i = 0; i < 20; i++) ra.edit(A, (t) => t.insert(rnd.int(t.length + 1), rnd.pick(alphabet)));
    const len = ra.text().length;
    for (let i = 0; i < 500; i++) {
      const from = rnd.int(len), to = from + 1 + rnd.int(len - from);
      const anchor = createAnchor(ra, from, to);
      expect(isWellFormed(anchor.quote)).toBe(true);
      const at = resolveAnchor(ra, anchor);
      expect(at.status).toBe('anchored');
      if (at.status === 'anchored') { expect(at.from).toBeLessThanOrEqual(from); expect(at.to).toBeGreaterThanOrEqual(to); }
    }
    const base = createAnchor(ra, 0, 1);
    const pos = (): RelativePositionJson => ({
      type: rnd.next() < 0.2 ? { client: rnd.pick([g, ac, 5]), clock: rnd.int(len + 4) - 2 } : null,
      tname: rnd.pick([null, TEXT_NAME, 'other', undefined]),
      item: rnd.next() < 0.8 ? { client: rnd.pick([g, ac, 77]), clock: rnd.int(len + 6) - 3 } : null,
      assoc: rnd.pick([-1, 0, 1, 0.5, Number.NaN]),
    });
    for (let i = 0; i < 3000; i++) {
      const anchor = { ...base, start: pos(), end: pos(), quoteLength: rnd.int(10) } as TextAnchor;
      let r: ReturnType<typeof resolveAnchor> | undefined;
      expect(() => { r = resolveAnchor(ra, anchor); }).not.toThrow();
      expect(['anchored', 'orphaned', 'invalid']).toContain(r!.status);
      if (r!.status === 'anchored') expect(isWellFormed(r!.text)).toBe(true);
    }
  });
});

describe('10. undo: a deletion of nothing new is nobody\'s, and a blocked undo refuses rather than falling through', () => {
  it('the reviewer\'s sequence: B replays A\'s deletion, and A\'s undo still restores it without touching A\'s earlier change', () => {
    const net = new Network('hello world\n', { writers: { ra: [A], rb: [B] } });
    const ra = net.replica('ra').session, host = net.host.session;
    ra.edit(A, (t) => t.insert(6, 'X')); net.sync('ra', 'rb');
    const deletion = applied(ra.edit(A, (t) => t.delete(0, 6))); net.sync('ra', 'rb');
    expect(ra.text()).toBe('Xworld\n');
    const replay = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: deletion });
    expect(replay.status).toBe('duplicate');
    net.pull('ra');
    expect(ra.undo(A).status).toBe('applied');
    expect(ra.text()).toBe('hello Xworld\n');
  });

  it('when another author\'s deletion reached the host first, A\'s undo of the same deletion refuses, and nothing older is undone', () => {
    const net = new Network('hello world\n', { writers: { ra: [A], rb: [B] } });
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    ra.edit(A, (t) => t.insert(6, 'X')); net.sync('ra', 'rb');
    rb.edit(B, (t) => t.delete(0, 6));
    ra.edit(A, (t) => t.delete(0, 6));
    net.push('rb'); net.push('ra'); net.pull('ra'); net.pull('rb');
    expect(new Set(net.texts())).toEqual(new Set(['Xworld\n']));
    expect(ra.undo(A)).toMatchObject({ status: 'refused', code: 'undo-blocked' });
    expect(ra.text()).toBe('Xworld\n');
    expect(rb.undo(B).status).toBe('applied');
    expect(rb.text()).toBe('hello Xworld\n');
    // Asked again, A's undo takes back the change before: A asked twice.
    expect(ra.undo(A).status).toBe('applied');
    expect(ra.text()).toBe('world\n');
  });

  it('resending one large deletion eleven times records it once, and the record of deletions is capped', () => {
    const text = `${'word '.repeat(20_000)}\n`;
    const net = new Network(text, { writers: { rb: [B] } });
    const host = net.host.session, rb = net.replica('rb').session;
    const big = applied(rb.edit(B, (t) => { for (let i = 0; i < 2000; i++) t.delete(i * 4, 2); }));
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: big }).status).toBe('applied');
    const once = host.historyStats().claims;
    for (let i = 0; i < 10; i++) host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: big });
    expect(host.historyStats().claims).toBe(once);
    const capped = DocumentSession.create({ record: net.record, log: new MemoryUpdateLog(), access: net.access, writer: 'h2', text, seq: 1, sequence: counter(), claimsCap: 500 });
    capped.receive({ actor: B, docId: DOC_ID, epoch: 1, update: big });
    expect(capped.historyStats().claims).toBeLessThanOrEqual(500);
  });
});

describe('7. the log finds pending entries by index', () => {
  it('pending() does not scan accepted entries', () => {
    const log = new MemoryUpdateLog();
    for (let i = 1; i <= 50_000; i++) log.append({ docId: DOC_ID, epoch: 1, author: A, update: new Uint8Array([i & 255, i >> 8]), seq: i });
    log.append({ docId: DOC_ID, epoch: 1, author: A, update: new Uint8Array([9]), seq: null });
    const t = performance.now();
    for (let i = 0; i < 2000; i++) expect(log.pending(1)).toHaveLength(1);
    expect(performance.now() - t).toBeLessThan(300);
  });
});
