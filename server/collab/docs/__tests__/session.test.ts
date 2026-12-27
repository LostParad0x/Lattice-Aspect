import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { DocActor } from '../../../../shared/collab/documents.js';
import { MemoryUpdateLog } from '../log.js';
import { actorKey, deleteDocument, nextEpochRecord, renameDocument, restoreDocument } from '../record.js';
import { DocumentSession, MAX_HELD, type ReceiveResult } from '../session.js';
import { TEXT_NAME } from '../updates.js';
import { DOC_ID, Network, actor, prng } from './fixtures.js';

const A = actor('ana'), B = actor('ben');

/** The update an attacker makes: a doc holding the replica's state, writing under whatever client id it likes. */
function forgedUpdate(base: DocumentSession, clientId: number, change: (doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, base.encodeState());
  const before = Y.encodeStateVector(doc);
  doc.clientID = clientId;
  change(doc);
  return Y.encodeStateAsUpdate(doc, before);
}

const insertAt = (pos: number, s: string) => (t: Y.Text): void => t.insert(pos, s);
const append = (s: string) => (t: Y.Text): void => t.insert(t.length, s);
const appliedUpdate = (r: ReturnType<DocumentSession['edit']>): Uint8Array => { if (r.status !== 'applied') throw new Error(`edit not applied: ${JSON.stringify(r)}`); return r.update; };

describe('convergence under interleaving, duplication and reordering (seeded property)', () => {
  for (const n of [2, 3]) {
    it(`${n} authors converge on every replica and the host`, () => {
      for (let seed = 1; seed <= 40; seed++) {
        const rnd = prng(seed * 7919 + n);
        const names = ['r0', 'r1', 'r2'].slice(0, n), actors = names.map((x) => actor(`${x}-${seed}`));
        const net = new Network('alpha\nbeta\ngamma\n', { seed: `p${seed}`, writers: Object.fromEntries(names.map((x, i) => [x, [actors[i]!]])) });
        const authored: Array<{ actor: DocActor; update: Uint8Array; seq: number }> = [];
        for (let step = 0; step < 60; step++) {
          if (authored.length && rnd.next() < 0.35) {
            // Deliver a random earlier update (perhaps again, perhaps before what it builds on) to a random replica.
            const u = rnd.pick(authored), target = net.replica(rnd.pick(names)).session;
            target.receive({ actor: u.actor, docId: DOC_ID, epoch: 1, update: u.update, seq: u.seq });
            continue;
          }
          const i = rnd.int(n), s = net.replica(names[i]!).session, len = s.text().length;
          const r = len && rnd.next() < 0.35
            ? s.edit(actors[i]!, (t) => { const at = rnd.int(len); t.delete(at, Math.min(1 + rnd.int(4), len - at)); })
            : s.edit(actors[i]!, insertAt(rnd.int(len + 1), `${names[i]}${step}${rnd.next() < 0.3 ? '\n' : ''}`));
          if (r.status === 'applied') authored.push({ actor: actors[i]!, update: r.update, seq: 1000 + authored.length });
        }
        // Everything to everyone, shuffled, with duplicates.
        for (const name of names) {
          const s = net.replica(name).session;
          for (const u of rnd.shuffle([...authored, ...authored.filter(() => rnd.next() < 0.3)])) s.receive({ actor: u.actor, docId: DOC_ID, epoch: 1, update: u.update, seq: u.seq });
          expect(s.heldCount).toBe(0);
        }
        for (const u of rnd.shuffle([...authored, ...authored.filter(() => rnd.next() < 0.3)])) net.host.session.receive({ actor: u.actor, docId: DOC_ID, epoch: 1, update: u.update });
        expect(net.host.session.heldCount).toBe(0);
        const texts = net.texts();
        expect(new Set(texts).size, `seed ${seed}`).toBe(1);
        const owners = (s: DocumentSession) => s.authorship().map((run) => `${run.from}-${run.to}:${run.actor ? actorKey(run.actor) : 'start'}`).join('|');
        const expected = owners(net.host.session);
        for (const name of names) expect(owners(net.replica(name).session)).toBe(expected);
      }
    });
  }
});

describe('per-author undo (A11)', () => {
  it('each author undoes only their own work, with edits interleaved across replicas', () => {
    const net = new Network('', { writers: { ra: [A], rb: [B] }, hostActors: [A, B] });
    const ra = net.replica('ra').session, rb = net.replica('rb').session;
    ra.edit(A, append('hello ')); net.sync('ra', 'rb');
    rb.edit(B, append('world')); net.sync('rb', 'ra');
    ra.edit(A, append('!!!')); net.sync('ra', 'rb');
    expect(net.texts()).toEqual(Array(3).fill('hello world!!!'));
    expect(ra.undo(A).status).toBe('applied');
    expect(ra.text()).toBe('hello world');
    expect(ra.undo(A).status).toBe('applied');
    expect(ra.text()).toBe('world');
    expect(ra.undo(A).status).toBe('refused');
    net.sync('ra', 'rb');
    expect(net.texts()).toEqual(Array(3).fill('world'));
    ra.redo(A); net.sync('ra', 'rb');
    expect(net.texts()).toEqual(Array(3).fill('hello world'));
    rb.undo(B); net.sync('rb', 'ra');
    expect(net.texts()).toEqual(Array(3).fill('hello '));
  });

  it('a replica undoes an author\'s edits it received from elsewhere, and only theirs', () => {
    const net = new Network('', { writers: { ra: [A], rb: [B] }, hostActors: [A, B] });
    const ra = net.replica('ra').session, rb = net.replica('rb').session, host = net.host.session;
    ra.edit(A, append('one ')); net.sync('ra', 'rb');
    rb.edit(B, append('two ')); net.sync('rb', 'ra');
    ra.edit(A, append('three')); net.sync('ra', 'rb');
    expect(host.undo(A).status).toBe('applied');
    expect(host.text()).toBe('one two ');
    net.pull('ra'); net.pull('rb');
    expect(net.texts()).toEqual(Array(3).fill('one two '));
    // Deleting someone else's text is an edit of one's own: undoing it brings the text back under the undoer's id.
    rb.edit(B, (t) => t.delete(0, 4)); net.sync('rb', 'ra');
    expect(ra.text()).toBe('two ');
    expect(host.undo(B).status).toBe('applied');
    net.pull('ra'); net.pull('rb');
    expect(net.texts()).toEqual(Array(3).fill('one two '));
  });

  it('an agent\'s undo history is its own, separate from its owner\'s', () => {
    const agent = actor('ana', 'helper');
    const net = new Network('', { writers: { ra: [A, agent] } });
    const ra = net.replica('ra').session;
    ra.edit(A, append('mine '));
    ra.edit(agent, append('agent'));
    ra.edit(A, append(' more'));
    ra.undo(agent);
    expect(ra.text()).toBe('mine  more');
    expect(ra.authorship().map((r) => r.actor && actorKey(r.actor))).toEqual([actorKey(A)]);
  });
});

describe('forged client ids and origins (A11)', () => {
  const setup = () => {
    const net = new Network('base\n', { writers: { ra: [A], rb: [B] }, hostActors: [A, B] });
    net.replica('ra').session.edit(A, append('ana wrote this\n'));
    net.sync('ra', 'rb');
    return net;
  };

  it('an update under another author\'s client id is refused and kept as the sender\'s draft', () => {
    const net = setup(), host = net.host.session;
    const before = host.text(), aClient = net.replica('ra').session.writerClient(A)!;
    const update = forgedUpdate(host, aClient, (d) => d.getText(TEXT_NAME).insert(0, 'evil '));
    const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update });
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.reason).toBe('client-id');
    expect(res.draft.author).toEqual(B);
    expect(res.draft.text).toBe(`evil ${before}`);
    expect(host.text()).toBe(before);
    expect(host.log.read(1, 0).every((e) => actorKey(e.author) !== actorKey(B))).toBe(true);
  });

  it('the genesis id and unassigned ids are refused too', () => {
    const net = setup(), host = net.host.session;
    for (const id of [net.record.genesis.clientId, 424242, 0]) {
      const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: forgedUpdate(host, id, (d) => d.getText(TEXT_NAME).insert(0, 'x')) });
      expect(res.status === 'rejected' && res.reason).toBe('client-id');
    }
  });

  it('a claimed origin is ignored: the update is the sender\'s, and the victim\'s undo cannot remove it', () => {
    const net = setup(), host = net.host.session, rb = net.replica('rb').session;
    const legit = appliedUpdate(rb.edit(B, insertAt(0, 'ben ')));
    // Transaction origins never reach the bytes: the same change made with someone else's origin label is the same update.
    const twin = new Y.Doc(); Y.applyUpdate(twin, net.replica('ra').session.encodeState());
    const sv = Y.encodeStateVector(twin); twin.clientID = rb.writerClient(B)!;
    twin.transact(() => twin.getText(TEXT_NAME).insert(0, 'ben '), { origin: actorKey(A), author: A });
    expect(Buffer.from(Y.encodeStateAsUpdate(twin, sv)).equals(Buffer.from(legit))).toBe(true);
    const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: legit, claimed: { origin: actorKey(A), author: A } });
    expect(res.status).toBe('applied');
    if (res.status === 'applied') expect(actorKey(res.entry!.author)).toBe(actorKey(B));
    expect(host.authorship()[0]!.actor).toEqual(B);
    host.undo(A);
    expect(host.text()).toBe('ben base\n');
    host.undo(B);
    expect(host.text()).toBe('base\n');
  });

  it('formatting, embeds and other types are refused: a document holds plain text only', () => {
    const net = setup(), host = net.host.session, bClient = net.replica('rb').session.writerClient(B)!;
    const changes: Array<(d: Y.Doc) => void> = [
      (d) => d.getText(TEXT_NAME).insert(0, 'x', { bold: true }),
      (d) => d.getText(TEXT_NAME).insertEmbed(0, { image: 'x' }),
      (d) => d.getMap('other').set('k', 1),
      (d) => d.getText('another').insert(0, 'x'),
    ];
    for (const change of changes) {
      const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: forgedUpdate(host, bClient, change) });
      expect(res.status === 'rejected' && res.reason).toBe('unsupported-content');
    }
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: new Uint8Array([1, 2, 3, 250]) }).status).toBe('rejected');
  });

  it('a rejected update is never merged later, and the access hook runs before anything is applied', () => {
    const net = setup(), host = net.host.session;
    const update = appliedUpdate(net.replica('rb').session.edit(B, append('late')));
    net.access.writers.delete(B.personId);
    const res = host.receive({ actor: B, docId: DOC_ID, epoch: 1, update });
    expect(res.status === 'rejected' && res.reason).toBe('forbidden');
    expect(host.text()).not.toContain('late');
    host.edit(A, append('more'));
    expect(host.text()).not.toContain('late');
  });
});

describe('reordered updates are held, then applied under their own author', () => {
  it('an update that builds on one not yet here waits for it, and keeps its author', () => {
    const net = new Network('', { writers: { ra: [A], rb: [B] }, hostActors: [A, B] });
    const ra = net.replica('ra').session, rb = net.replica('rb').session, host = net.host.session;
    const a1 = appliedUpdate(ra.edit(A, append('ana')));
    rb.receive({ actor: A, docId: DOC_ID, epoch: 1, update: a1, seq: 500 });
    const b1 = appliedUpdate(rb.edit(B, insertAt(1, 'BEN')));
    expect(host.receive({ actor: B, docId: DOC_ID, epoch: 1, update: b1 }).status).toBe('held');
    const res = host.receive({ actor: A, docId: DOC_ID, epoch: 1, update: a1 }) as Extract<ReceiveResult, { status: 'applied' }>;
    expect(res.status).toBe('applied');
    expect(res.released.map((r) => r.status)).toEqual(['applied']);
    expect(host.text()).toBe('aBENna');
    expect(host.log.read(1, 0).map((e) => actorKey(e.author))).toEqual([actorKey(A), actorKey(B)]);
    // Had Yjs integrated B's update inside A's transaction, A's undo would remove B's text too.
    host.undo(A);
    expect(host.text()).toBe('BEN');
  });

  it('holds at most MAX_HELD updates, refuses more to be sent again, and releases a long reversed chain', () => {
    const net = new Network('', { writers: { ra: [A] } });
    // The per-person budgets are lifted here so the document-wide count is what is reached.
    const host = DocumentSession.create({ record: net.record, log: new MemoryUpdateLog(), access: net.access, writer: 'h2', text: '', seq: 1, sequence: (() => { let s = 1; return () => ++s; })(), heldLimits: { perPersonCount: 1e6, perPersonCost: 1e12 } });
    const ra = net.replica('ra').session;
    const updates = Array.from({ length: MAX_HELD + 6 }, (_, i) => appliedUpdate(ra.edit(A, append(String(i % 10)))));
    const results = updates.slice(1).reverse().map((update) => host.receive({ actor: A, docId: DOC_ID, epoch: 1, update }).status);
    expect(results.filter((s) => s === 'held')).toHaveLength(MAX_HELD);
    expect(results.slice(MAX_HELD).every((s) => s === 'refused')).toBe(true);
    for (const update of updates.slice(0, 6)) host.receive({ actor: A, docId: DOC_ID, epoch: 1, update });
    expect(host.heldCount).toBe(0);
    expect(host.text()).toBe(ra.text());
    expect(host.log.read(1, 0)).toHaveLength(updates.length);
  });

  it('a duplicate is a no-op that reports the sequence it was accepted at', () => {
    const net = new Network('', { writers: { ra: [A] } });
    const u = appliedUpdate(net.replica('ra').session.edit(A, append('x')));
    const first = net.host.session.receive({ actor: A, docId: DOC_ID, epoch: 1, update: u });
    const again = net.host.session.receive({ actor: A, docId: DOC_ID, epoch: 1, update: u });
    expect(again.status).toBe('duplicate');
    if (first.status === 'applied' && again.status === 'duplicate') expect(again.acceptedSeq).toBe(first.entry!.seq);
  });
});

describe('offline work survives a restart (A14, document half)', () => {
  it('two authors edit offline, restart, reconnect and converge with nothing lost', () => {
    const net = new Network('one\ntwo\nthree\nfour\n', { writers: { ra: [A], rb: [B] } });
    net.replica('ra').session.edit(A, insertAt(0, 'A0 '));
    net.replica('ra').session.edit(A, (t) => t.insert(t.toString().indexOf('two') + 3, ' A1'));
    net.replica('rb').session.edit(B, (t) => t.insert(t.toString().indexOf('four') + 4, ' B0'));
    const before = { ra: net.replica('ra').session.text(), rb: net.replica('rb').session.text() };
    for (const name of ['ra', 'rb'] as const) {
      const old = net.replica(name);
      expect(old.session.syncState()).toBe('pending-sync');
      const reopened = DocumentSession.open({ record: net.record, log: old.log, access: net.access, writer: name });
      expect(reopened.text()).toBe(before[name]);
      expect(reopened.outbox().length).toBe(old.session.outbox().length);
      net.replicas.set(name, { ...old, session: reopened });
    }
    net.sync('ra', 'rb');
    net.pull('ra');
    expect(new Set(net.texts())).toEqual(new Set(['A0 one\ntwo A1\nthree\nfour B0\n']));
    for (const name of ['ra', 'rb']) {
      expect(net.replica(name).session.outbox()).toEqual([]);
      expect(net.replica(name).session.syncState()).toBe('accepted');
    }
    // The host restarts too, and rebuilds the same text from its log.
    expect(DocumentSession.open({ record: net.record, log: net.host.log, access: net.access, writer: 'host' }).text()).toBe(net.host.session.text());
  });

  it('a sync cursor never moves past an update still waiting, so a restart asks for it again', () => {
    const net = new Network('', { writers: { ra: [A], rb: [B] } });
    const ra = net.replica('ra').session;
    ra.edit(A, append('a')); ra.edit(A, append('b')); net.push('ra');
    const rb = net.replica('rb');
    const reply = net.host.session.missingFor({ personId: B.personId, deviceId: B.deviceId }, { epoch: 1, stateVector: rb.session.stateVector(), afterSeq: rb.session.cursor });
    if (reply.status !== 'ok') throw new Error('expected entries');
    rb.session.applySync({ ...reply, entries: [reply.entries[1]!], lastSeq: reply.lastSeq });
    expect(rb.session.heldCount).toBe(1);
    expect(rb.session.cursor).toBe(net.genesisSeq);
    const reopened = DocumentSession.open({ record: net.record, log: rb.log, access: net.access, writer: 'rb' });
    net.replicas.set('rb', { ...rb, session: reopened });
    net.pull('rb');
    expect(reopened.text()).toBe('ab');
  });

  it('a compacted host sends a snapshot to a replica behind it, which keeps it for its own restart', () => {
    const net = new Network('x\n', { writers: { ra: [A], rb: [B] } });
    net.replica('ra').session.edit(A, append('a\n')); net.push('ra');
    net.host.session.compact();
    net.replica('ra').session.edit(A, append('b\n')); net.push('ra');
    const rb = net.replica('rb');
    net.pull('rb');
    expect(rb.session.text()).toBe('x\na\nb\n');
    expect(DocumentSession.open({ record: net.record, log: rb.log, access: net.access, writer: 'rb' }).text()).toBe('x\na\nb\n');
    const fresh = new MemoryUpdateLog();
    const reply = net.host.session.missingFor({ personId: A.personId, deviceId: A.deviceId }, { epoch: 1, stateVector: Y.encodeStateVector(new Y.Doc()), afterSeq: 0 });
    if (reply.status !== 'ok' || !reply.snapshot) throw new Error('expected a snapshot');
    const joined = DocumentSession.join({ record: net.record, log: fresh, access: net.access, writer: 'rc', snapshot: { epoch: 1, seq: reply.snapshotSeq!, update: reply.snapshot } });
    joined.applySync({ ...reply, snapshot: null, snapshotSeq: null });
    expect(joined.text()).toBe('x\na\nb\n');
  });
});

describe('delete, rename and permission changes against offline edits (A15)', () => {
  it('an edit made offline against a deleted document is not applied: it is offered as restore or draft', () => {
    const net = new Network('keep me\n', { writers: { rb: [B] }, hostActors: [A] });
    net.replica('rb').session.edit(B, append('offline line\n'));
    net.record = deleteDocument(net.record, A, net.nextSeq()); net.adoptAll();
    const [res] = net.push('rb');
    expect(res!.status).toBe('rejected');
    if (res!.status !== 'rejected') return;
    expect(res!.reason).toBe('deleted');
    expect(res!.draft.choice).toBe('restore-or-keep-draft');
    expect(res!.draft.text).toBe('keep me\noffline line\n');
    expect(net.host.session.missingFor({ personId: B.personId, deviceId: B.deviceId }, { epoch: 1, stateVector: new Uint8Array([0]), afterSeq: 0 }).status).toBe('deleted');
    expect(net.host.session.edit(A, append('x')).status).toBe('refused');
    // The author chooses restore: the document comes back under its id, and the draft applies.
    net.record = restoreDocument(net.record); net.adoptAll();
    const again = net.host.session.receive({ actor: res!.draft.author, docId: res!.draft.docId, epoch: res!.draft.epoch, update: res!.draft.update });
    expect(again.status).toBe('applied');
    expect(net.host.session.text()).toBe('keep me\noffline line\n');
  });

  it('a rename keeps the id, so an offline edit still lands', () => {
    const net = new Network('a\n', { writers: { rb: [B] } });
    net.replica('rb').session.edit(B, append('b\n'));
    net.record = renameDocument(net.record, 'src\\renamed.ts'); net.adoptAll();
    expect(net.push('rb')[0]!.status).toBe('applied');
    expect(net.host.session.record.docId).toBe(DOC_ID);
    expect(net.host.session.record.path).toBe('src/renamed.ts');
    expect(net.host.session.record.formerPaths).toEqual(['src/main.ts']);
    expect(net.host.session.text()).toBe('a\nb\n');
  });

  it('losing write access while offline: the host refuses, the author keeps a draft, and their replica drops the edit', () => {
    const net = new Network('a\n', { writers: { ra: [A], rb: [B] } });
    const rb = net.replica('rb').session;
    rb.edit(B, append('not allowed\n'));
    net.access.writers.delete(B.personId);
    const [res] = net.push('rb');
    expect(res!.status === 'rejected' && res!.reason).toBe('forbidden');
    const draft = rb.refusedByHost(rb.outbox()[0]!.id, 'forbidden', 'Write access was removed.');
    expect(draft!.text).toBe('a\nnot allowed\n');
    expect(rb.text()).toBe('a\n');
    // Since the third fix pass the edit's numbers stay taken: its placeholder (no text) waits in the outbox instead.
    expect(rb.outbox()).toHaveLength(1);
    expect(Y.decodeUpdate(rb.outbox()[0]!.update).structs.every((s) => s instanceof Y.Item && s.content instanceof Y.ContentDeleted)).toBe(true);
    net.replica('ra').session.edit(A, append('fine\n')); net.sync('ra', 'rb');
    expect(new Set(net.texts())).toEqual(new Set(['a\nfine\n']));
  });
});

describe('epoch rotation on access revocation', () => {
  it('starts a fresh document from the checkpoint; old-epoch work becomes drafts; nothing of the revoked member enters', () => {
    const net = new Network('shared\n', { writers: { ra: [A], rb: [B] } });
    const ra = net.replica('ra'), rb = net.replica('rb');
    ra.session.edit(A, append('accepted\n')); net.sync('ra', 'rb');
    const oldBClient = rb.session.writerClient(B)!, oldAClient = ra.session.writerClient(A)!;
    rb.session.edit(B, append('unsent by ben\n'));
    // Ben's access is revoked: checkpoint the accepted text, rotate.
    net.access.writers.delete(B.personId); net.access.readers.delete(B.personId);
    const seq = net.nextSeq();
    const cp = net.host.session.checkpoint({ author: A, seq });
    const text = net.host.session.text();
    net.record = nextEpochRecord(net.record, cp.ref, text);
    expect(net.record.clients).toEqual([]);
    expect(net.host.session.rotate(net.record, text, seq)).toEqual([]);
    expect(ra.session.rotate(net.record, text, seq)).toEqual([]);
    const drafts = rb.session.rotate(net.record, text, seq);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.author).toEqual(B);
    expect(drafts[0]!.reason).toBe('stale-epoch');
    expect(drafts[0]!.text).toBe('shared\naccepted\nunsent by ben\n');
    expect(rb.session.text()).toBe('shared\naccepted\n');
    // Ben's later update for the old epoch is refused, his work kept as his draft.
    const late = net.host.session.receive({ actor: B, docId: DOC_ID, epoch: 1, update: forgedUpdate(net.host.session, oldBClient, (d) => d.getText(TEXT_NAME).insert(0, 'late ')) });
    expect(late.status === 'rejected' && late.reason).toBe('stale-epoch');
    // For the new epoch he has neither write access nor a client id; and he is sent nothing.
    const forged = net.host.session.receive({ actor: B, docId: DOC_ID, epoch: 2, update: forgedUpdate(net.host.session, oldBClient, (d) => d.getText(TEXT_NAME).insert(0, 'sneak ')) });
    expect(forged.status === 'rejected' && forged.reason).toBe('forbidden');
    net.access.writers.add(B.personId);
    const stillForged = net.host.session.receive({ actor: B, docId: DOC_ID, epoch: 2, update: forgedUpdate(net.host.session, oldBClient, (d) => d.getText(TEXT_NAME).insert(0, 'sneak ')) });
    expect(stillForged.status === 'rejected' && stillForged.reason).toBe('client-id');
    net.access.writers.delete(B.personId);
    expect(net.host.session.missingFor({ personId: B.personId, deviceId: B.deviceId }, { epoch: 2, stateVector: new Uint8Array([0]), afterSeq: 0 }).status).toBe('unavailable');
    expect(net.host.session.missingFor({ personId: A.personId, deviceId: A.deviceId }, { epoch: 1, stateVector: new Uint8Array([0]), afterSeq: 0 }).status).toBe('epoch-changed');
    // Ana's old client id is not valid in the new epoch either; she gets a new one and carries on.
    const aOld = net.host.session.receive({ actor: A, docId: DOC_ID, epoch: 2, update: forgedUpdate(net.host.session, oldAClient, (d) => d.getText(TEXT_NAME).insert(0, 'x')) });
    expect(aOld.status === 'rejected' && aOld.reason).toBe('client-id');
    net.assign(A, 'ra');
    ra.session.edit(A, append('epoch two\n')); net.sync('ra');
    expect(net.host.session.text()).toBe('shared\naccepted\nepoch two\n');
    expect(net.host.session.text()).not.toContain('ben');
  });
});

describe('versioned-only documents', () => {
  it('are never edited live', () => {
    const net = new Network('x\n', { writers: { ra: [A] } });
    net.record = { ...net.record, state: 'versioned-only', versionedOnly: { reason: 'binary', detail: 'x' }, revision: net.record.revision + 1 };
    net.adoptAll();
    expect(net.replica('ra').session.edit(A, append('y')).status).toBe('refused');
    expect(net.replica('ra').session.syncState()).toBe('versioned-only');
  });
});
