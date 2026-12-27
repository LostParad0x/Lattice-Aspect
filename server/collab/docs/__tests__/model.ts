import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import type { DocActor, DocumentRecord } from '../../../../shared/collab/documents.js';
import { stateHashOf } from '../checkpoint.js';
import { MemoryUpdateLog, type LoggedUpdate } from '../log.js';
import { actorKey, assignClientId, createDocumentRecord, deleteDocument, nextEpochRecord, restoreDocument, setFormat } from '../record.js';
import { DocumentSession, genesisUpdate, type DocumentDraft, type ReceiveResult } from '../session.js';
import { bytesHash, decodeText } from '../text.js';
import { TEXT_NAME } from '../updates.js';
import { DOC_ID, TestAccess, actor, prng, seededRandom, settleOf } from './fixtures.js';

/**
 * A model check of the one invariant the document layer serves (docs/collab/progress/4A.md, "Third fix pass"): for every
 * document and epoch the host's log is the truth, and
 *
 *   (i)   what the host holds live equals what a fresh open of its log gives (text and logical state), after every step;
 *   (ii)  every replica that has caught up equals the host;
 *   (iii) both hold again after restarts, also when the log returns entries with equal sequences in any order;
 *   (iv)  no update the host accepted is lost or applied twice: the host's text is what all its logged entries give, and
 *         every honest edit's text is, at its ids, either what the host logged or kept in a draft for its author;
 *   (v)   an update the host refused never changes anyone's accepted text: none of its characters shows on the host.
 *
 * A session is a host and three replicas (one of them holds a person and that person's agent), driven by a list of
 * operations: edits, sends, deliveries (lost, duplicated, reordered), answers (lost, duplicated), syncs (full,
 * incremental, paged), compactions, restarts, epoch rotations, format changes, delete and restore, access changes, draft
 * restores, undo, and hostile updates from the third replica's person. Each operation is a kind and a few raw numbers
 * that are read against the current state when it runs, so a failing list can be shortened by deleting operations and it
 * still runs (`shrink`).
 */

export const FEATURES = ['refusals', 'restores', 'copies', 'refs', 'cuts', 'misc', 'compaction', 'restarts', 'rotations', 'formats', 'loss', 'undo'] as const;
export type Feature = (typeof FEATURES)[number];

const KINDS = ['edit', 'send', 'deliver', 'answer', 'pull', 'compact', 'join', 'restart', 'rotate', 'format', 'delete', 'undelete', 'adopt', 'forbid', 'allow', 'restore', 'hostile', 'evicted', 'tick', 'undo'] as const;
type Kind = (typeof KINDS)[number];
export interface Op { k: Kind; a: number[] }

const WEIGHTS: Record<Kind, [number, Feature | null]> = {
  edit: [24, null], send: [10, null], deliver: [14, null], answer: [10, null], pull: [9, null], compact: [3, 'compaction'], join: [2, 'compaction'],
  restart: [3, 'restarts'], rotate: [1, 'rotations'], format: [2, 'formats'], delete: [2, 'refusals'], undelete: [2, 'refusals'],
  adopt: [3, null], forbid: [1, 'refusals'], allow: [2, 'refusals'], restore: [4, 'restores'], hostile: [8, null], evicted: [1, null],
  tick: [1, null], undo: [2, 'undo'],
};
const HOSTILE: Feature[] = ['copies', 'refs', 'cuts', 'misc'];

/** The operations of one session, made from a seed: kinds weighted by the features asked for, each with raw numbers. */
export function generate(seed: number, steps: number, features: ReadonlySet<Feature>): Op[] {
  const rnd = prng(seed * 2_654_435_761);
  const kinds = KINDS.filter((k) => {
    const [, f] = WEIGHTS[k];
    if (k === 'hostile') return HOSTILE.some((h) => features.has(h));
    return f === null || features.has(f);
  });
  const total = kinds.reduce((n, k) => n + WEIGHTS[k][0], 0);
  const ops: Op[] = [];
  for (let i = 0; i < steps; i++) {
    let roll = rnd.int(total), k: Kind = kinds[0]!;
    for (const kind of kinds) { roll -= WEIGHTS[kind][0]; if (roll < 0) { k = kind; break; } }
    ops.push({ k, a: Array.from({ length: 8 }, () => rnd.int(2 ** 31)) });
  }
  return ops;
}

/** A log whose reads can return the entries of one sequence in another order, as a store with no tie-break may. */
class ModelLog extends MemoryUpdateLog {
  order: ((groups: LoggedUpdate[][]) => LoggedUpdate[][]) | null = null;
  onAppend: ((e: LoggedUpdate) => void) | null = null;
  override append(entry: Parameters<MemoryUpdateLog['append']>[0]): LoggedUpdate {
    const out = super.append(entry);
    this.onAppend?.(out);
    return out;
  }
  override read(epoch: number, afterSeq: number, limit?: number): LoggedUpdate[] {
    const list = super.read(epoch, afterSeq, limit);
    if (!this.order) return list;
    const groups: LoggedUpdate[][] = [];
    for (const e of list) { const last = groups[groups.length - 1]; if (last && last[0]!.seq === e.seq) last.push(e); else groups.push([e]); }
    return this.order(groups).flat();
  }
  /** The groups of entries that share a sequence, after a snapshot: what a reopen may read in any order. */
  ties(epoch: number): number[] {
    const snap = this.snapshot(epoch);
    const sizes: number[] = [];
    let prev: number | null = null, n = 0;
    for (const e of super.read(epoch, snap?.seq ?? 0)) { if (e.seq === prev) n++; else { if (n > 1) sizes.push(n); prev = e.seq; n = 1; } }
    if (n > 1) sizes.push(n);
    return sizes;
  }
}

/** The k-th permutation of n items (Lehmer code). */
function permutation(n: number, k: number): number[] {
  const items = Array.from({ length: n }, (_, i) => i), out: number[] = [];
  let f = 1;
  for (let i = 2; i < n; i++) f *= i;
  for (let i = n - 1; i >= 0; i--) {
    const at = Math.floor(k / f) % (i + 1);
    out.push(items.splice(at, 1)[0]!);
    k %= f;
    if (i > 0) f = Math.floor(f / Math.max(1, i));
  }
  return out;
}

/** Every way to order the tied groups (up to `cap`; past it, `cap` of them chosen from `seed`), as read orders. */
function readOrders(sizes: number[], cap: number, seed: number): Array<(groups: LoggedUpdate[][]) => LoggedUpdate[][]> {
  const fact = (n: number): number => (n <= 1 ? 1 : n * fact(n - 1));
  const total = sizes.reduce((p, s) => p * fact(s), 1);
  const picks: number[][] = [];
  if (total <= cap) {
    for (let idx = 0; idx < total; idx++) { let rest = idx; picks.push(sizes.map((s) => { const k = rest % fact(s); rest = Math.floor(rest / fact(s)); return k; })); }
  } else {
    const rnd = prng(seed);
    for (let i = 0; i < cap; i++) picks.push(sizes.map((s) => rnd.int(fact(s))));
  }
  return picks.map((ks) => (groups) => {
    let t = 0;
    return groups.map((g) => (g.length > 1 ? permutation(g.length, ks[t++] ?? 0).map((i) => g[i]!) : g));
  });
}

interface RawItem { text?: string; deleted?: number; gc?: number; origin?: [number, number] | null; right?: [number, number] | null }

/** Writes an update by hand, so a hostile update can carry exactly the origins, contents and deletions it wants. */
export function rawUpdate(clients: Array<{ client: number; clock: number; items: RawItem[] }>, ds: Array<[number, number, number]> = []): Uint8Array {
  const enc = new Y.UpdateEncoderV1();
  encoding.writeVarUint(enc.restEncoder, clients.length);
  for (const { client, clock, items } of clients) {
    encoding.writeVarUint(enc.restEncoder, items.length);
    enc.writeClient(client);
    encoding.writeVarUint(enc.restEncoder, clock);
    for (const item of items) {
      if (item.gc !== undefined) { enc.writeInfo(0); enc.writeLen(item.gc); continue; }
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
    items.sort((x, y) => x[0] - y[0]);
    encoding.writeVarUint(enc.restEncoder, client);
    encoding.writeVarUint(enc.restEncoder, items.length);
    for (const [clock, len] of items) { enc.writeDsClock(clock); enc.writeDsLen(len); }
  }
  return enc.toUint8Array();
}

const ALPHA = ['a', 'b', 'c', ' ', '\n', 'xy', '\u{1F600}', 'é', '\r\n', '\r', 'q\u{1D11E}', 'zz'];
const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
/** A position moved off the middle of a surrogate pair, as an editor's cursor never sits there. */
function snap(text: string, at: number): number {
  return at > 0 && at < text.length && isHigh(text.charCodeAt(at - 1)) && isLow(text.charCodeAt(at)) ? at - 1 : at;
}

interface Node { name: string; writer: string; log: ModelLog; session: DocumentSession }
interface Msg { from: number; author: DocActor; epoch: number; update: Uint8Array; id: string }
interface Answer { id: string; res: ReceiveResult }
interface Edit { epoch: number; key: string; client: number; clock: number; str: string; step: number }
type Restore = (s: DocumentSession, draft: DocumentDraft) => { status: string; result?: { update: Uint8Array } };

/** Fails the session with a message naming the step and the property. */
class Violation extends Error {}

/** What the sessions did, summed over a sweep: evidence that each path was exercised, printed with the result. */
export const stats: Record<string, number> = {};
const count = (what: string, n = 1): void => { stats[what] = (stats[what] ?? 0) + n; };

/** One session of the model: the world, the operations it runs, and the checks. */
export class World {
  record: DocumentRecord;
  readonly access = new TestAccess();
  readonly host: Node;
  readonly reps: Node[] = [];
  /** A device with no writers that joins from the host's snapshot (op `join`), replaced at each join. */
  private joiner: Node | null = null;
  readonly hostPerson = actor('model-host');
  readonly people = [actor('model-p0'), actor('model-p1'), actor('model-p2')];
  readonly agent = actor('model-p1', 'helper');
  /** Every actor that edits, and the node it edits on (-1: the host). */
  readonly actors: Array<{ actor: DocActor; node: number }>;
  private seq = 100;
  private clockMs = 1_000_000;
  private rotations = 0;
  private readonly random: (n: number) => Uint8Array;
  private hostInbox: Msg[] = [];
  private answers: Answer[][] = [[], [], []];
  readonly drafts: DocumentDraft[] = [];
  private ledger: Edit[] = [];
  /** Every entry the host ever logged, per epoch, in the order it logged them; and each epoch's starting state. */
  private oracle = new Map<number, { genesis: Uint8Array; entries: LoggedUpdate[] }>();
  /** Epoch starts, so a replica that is behind can rotate to each in turn. */
  private epochs = new Map<number, { record: DocumentRecord; text: string; seq: number }>();
  /** Updates the host refused as drafts, and those it accepted or held, by author and bytes. */
  private refused = new Map<string, { epoch: number; update: Uint8Array }>();
  private taken = new Set<string>();
  /** Every id an update the host accepted or held wrote, per epoch: a refused update's id there is someone else's text. */
  private takenIds = new Set<string>();
  step = -1;
  private hostChecked = '';

  constructor(seed: number, readonly features: ReadonlySet<Feature>, private readonly restore: Restore | null) {
    this.random = seededRandom(`model-${seed}`);
    const mixed = features.has('formats') && seed % 3 === 0;
    const text = mixed ? 'one\r\ntwo\n\u{1F600}x\n' : seed % 2 ? 'a\u{1F600}b\nline two\n' : 'start\n';
    const decoded = decodeText(new Uint8Array(Buffer.from(text, 'utf8')));
    if (decoded.kind !== 'text') throw new Error('model text must be live');
    this.record = createDocumentRecord({ docId: DOC_ID, path: 'notes.md', scopeId: 'project', content: { text: decoded.text, format: decoded.format } });
    this.actors = [{ actor: this.hostPerson, node: -1 }, { actor: this.people[0]!, node: 0 }, { actor: this.people[1]!, node: 1 }, { actor: this.agent, node: 1 }, { actor: this.people[2]!, node: 2 }];
    this.assignAll();
    for (const a of [this.hostPerson, ...this.people]) this.access.allow(a);
    const genesisSeq = this.nextSeq();
    const hostLog = new ModelLog();
    hostLog.onAppend = (e) => this.oracle.get(e.epoch)?.entries.push(e);
    this.oracle.set(this.record.epoch, { genesis: genesisUpdate(this.record, decoded.text), entries: [] });
    this.epochs.set(this.record.epoch, { record: this.record, text: decoded.text, seq: genesisSeq });
    this.host = { name: 'host', writer: 'host', log: hostLog, session: DocumentSession.create({ record: this.record, log: hostLog, access: this.access, writer: 'host', text: decoded.text, seq: genesisSeq, sequence: () => this.nextSeq(), clock: () => this.clockMs }) };
    for (let i = 0; i < 3; i++) {
      const log = new ModelLog();
      this.reps.push({ name: `r${i}`, writer: `r${i}`, log, session: DocumentSession.create({ record: this.record, log, access: this.access, writer: `r${i}`, text: decoded.text, seq: genesisSeq, clock: () => this.clockMs }) });
    }
  }

  private nextSeq(): number { return ++this.seq; }

  /** Client ids for every actor on its node, and one more for the hostile person's crafted updates. */
  private assignAll(): void {
    for (const { actor: a, node } of this.actors) this.record = assignClientId(this.record, a, node < 0 ? 'host' : `r${node}`, this.random, this.record.epoch > 1 ? this.seq : undefined).record;
    this.record = assignClientId(this.record, this.people[2]!, 'evil', this.random, this.record.epoch > 1 ? this.seq : undefined).record;
  }

  private evilClient(): number { return this.record.clients.find((c) => c.writer === 'evil')!.clientId; }
  private nodeOf(n: number): Node { return n < 0 ? this.host : this.reps[n]!; }
  private reader = (a: DocActor) => ({ personId: a.personId, deviceId: a.deviceId });

  private setRecord(next: DocumentRecord): void {
    this.record = next;
    const r = this.host.session.adopt(next);
    if (r.status === 'refused') throw new Violation(`the host refused its own record: ${r.detail}`);
  }

  // ------------------------------------------------------------------ operations

  run(op: Op): void {
    const a = op.a;
    switch (op.k) {
      case 'edit': return this.edit(a);
      case 'send': return this.send(a);
      case 'deliver': return this.deliver(a);
      case 'answer': return this.answer(a);
      case 'pull': return this.pull(a[0]! % 3, a[1]! % 7 === 0, a[2]! % 4 === 0 ? 1 + (a[3]! % 3) : undefined);
      case 'compact': this.host.session.compact(); count('compact'); return;
      case 'join': return this.join(a[0]! % 2 === 0);
      case 'restart': return this.restartNode(a[0]! % 4 === 3 ? -1 : a[0]! % 4, a[1]!);
      case 'rotate': return this.rotate();
      case 'format': {
        if (!this.record.format) return;
        this.setRecord(setFormat(this.record, { ...this.record.format, newline: this.record.format.newline === 'mixed' ? 'lf' : 'mixed' }));
        return;
      }
      case 'delete': if (this.record.state === 'live') this.setRecord(deleteDocument(this.record, this.hostPerson, this.seq)); return;
      case 'undelete': if (this.record.state === 'deleted') this.setRecord(restoreDocument(this.record)); return;
      case 'adopt': { const s = this.reps[a[0]! % 3]!.session; if (s.epoch === this.record.epoch) s.adopt(this.record); return; }
      case 'forbid': this.access.writers.delete(this.people[a[0]! % 3]!.personId); return;
      case 'allow': this.access.writers.add(this.people[a[0]! % 3]!.personId); return;
      case 'restore': return this.restoreDraft(a);
      case 'hostile': return this.hostile(a);
      case 'evicted': return this.evicted();
      case 'tick': this.clockMs += a[0]! % 900_000; return;
      case 'undo': {
        const { actor: who, node } = this.actors[a[0]! % this.actors.length]!;
        const s = this.nodeOf(node).session;
        this.record_(a[1]! % 3 === 0 ? s.redo(who) : s.undo(who), who, s);
        return;
      }
    }
  }

  /** Notes an honest local change's text by its ids, for the check that nothing an author wrote is lost or replaced. */
  private record_(res: { status: string; update?: Uint8Array }, who: DocActor, s: DocumentSession): void {
    if (res.status !== 'applied' || !res.update) { count(`local ${res.status}${(res as { code?: string }).code ? ` ${(res as { code?: string }).code}` : ''}`); return; }
    count('local applied');
    for (const st of Y.decodeUpdate(res.update).structs) {
      if (st instanceof Y.Item && st.content instanceof Y.ContentString) this.ledger.push({ epoch: s.epoch, key: actorKey(who), client: st.id.client, clock: st.id.clock, str: st.content.str, step: this.step });
    }
  }

  private edit(a: number[]): void {
    const { actor: who, node } = this.actors[a[0]! % this.actors.length]!;
    const s = this.nodeOf(node).session;
    const text = s.text();
    const at = snap(text, a[1]! % (text.length + 1));
    const to = a[2]! % 4 === 0 ? Math.max(at, snap(text, Math.min(text.length, at + 1 + (a[3]! % 4)))) : at;
    let insert = '';
    for (let i = 0, n = a[4]! % 3; i < n; i++) insert += ALPHA[(a[5]! >> (i * 4)) % ALPHA.length];
    if (!insert && to === at) insert = 'k';
    const res = a[6]! % 9 === 0
      ? s.edit(who, (t) => { if (to > at) t.delete(at, to - at); if (insert) t.insert(at, insert); })
      : s.applyEdits(who, [{ from: at, to, insert }]);
    this.record_(res as { status: string; update?: Uint8Array }, who, s);
  }

  private send(a: number[]): void {
    const r = a[0]! % 3, rnd = prng(a[1]!);
    for (const e of this.reps[r]!.session.outbox()) {
      const lossy = this.features.has('loss');
      if (lossy && rnd.next() < 0.2) continue;
      const msg: Msg = { from: r, author: e.author, epoch: e.epoch, update: e.update, id: e.id };
      this.hostInbox.push(msg);
      if (lossy && rnd.next() < 0.1) this.hostInbox.push(msg);
    }
  }

  private deliverOne(msg: Msg, loseAnswer: boolean): void {
    const res = this.host.session.receive({ actor: msg.author, docId: DOC_ID, epoch: msg.epoch, update: msg.update });
    const key = `${actorKey(msg.author)}\0${msg.id}`;
    const hostile = msg.from === 2 && !this.reps[2]!.session.outbox().some((e) => e.id === msg.id);
    count(`host ${hostile ? 'hostile ' : ''}${res.status}${res.status === 'rejected' ? ` ${res.reason}` : res.status === 'refused' ? ` ${res.code}` : ''}`);
    const structs = Y.decodeUpdate(msg.update).structs;
    if (structs.length && structs.every((st) => st instanceof Y.Item && st.content instanceof Y.ContentDeleted)) count(`host placeholder ${res.status}`);
    if (res.status === 'rejected') { if (!this.refused.has(key)) this.refused.set(key, { epoch: msg.epoch, update: msg.update }); }
    else if (res.status === 'applied' || res.status === 'duplicate' || res.status === 'held') {
      this.taken.add(key);
      for (const st of Y.decodeUpdate(msg.update).structs) for (let k = 0; k < st.length; k++) this.takenIds.add(`${msg.epoch}:${st.id.client}:${st.id.clock + k}`);
    }
    if (!loseAnswer) this.answers[msg.from]!.push({ id: msg.id, res });
  }

  private deliver(a: number[]): void {
    if (!this.hostInbox.length) return;
    const lossy = this.features.has('loss');
    const at = a[0]! % this.hostInbox.length;
    const msg = this.hostInbox[at]!;
    if (!(lossy && a[1]! % 8 === 0)) this.hostInbox.splice(at, 1);
    this.deliverOne(msg, lossy && a[2]! % 6 === 0);
  }

  private answerOne(r: number, ans: Answer): void {
    const s = this.reps[r]!.session;
    if (ans.res.status === 'rejected') {
      const d = s.refusedByHost(ans.id, ans.res.reason, ans.res.detail);
      count(d ? 'refusedByHost draft' : 'refusedByHost none');
      if (d) this.drafts.push(d);
      return;
    }
    const ack = settleOf(ans.res);
    if (ack) s.acknowledge(ans.id, ack.seq, ack.how);
  }

  private answer(a: number[]): void {
    const r = a[0]! % 3, list = this.answers[r]!;
    if (!list.length) return;
    const at = a[1]! % list.length, ans = list[at]!;
    if (!(this.features.has('loss') && a[2]! % 8 === 0)) list.splice(at, 1);
    this.answerOne(r, ans);
  }

  private pull(r: number, full: boolean, limit?: number): void {
    const node = this.reps[r]!;
    if (node.session.epoch < this.record.epoch) { this.catchUpEpoch(r); return; }
    const req = node.session.syncRequest();
    const reply = this.host.session.missingFor(this.reader(this.people[r]!), full ? { ...req, full: true } : req, limit);
    if (reply.status === 'ok') { count(reply.snapshot ? (full ? 'pull full snapshot' : 'pull snapshot') : 'pull'); node.session.applySync(reply); }
  }

  /** A new device joins from the host's snapshot (its compaction point, or with `full` its whole state), then syncs. */
  private join(full: boolean): void {
    if (this.record.state !== 'live') return;
    const host = this.host.session;
    const empty = Y.encodeStateVector(new Y.Doc());
    const reply = host.missingFor(this.reader(this.hostPerson), { epoch: host.epoch, stateVector: empty, afterSeq: 0, full });
    if (reply.status !== 'ok' || !reply.snapshot) return;
    const log = new ModelLog();
    const joined = DocumentSession.tryJoin({ record: this.record, log, access: this.access, writer: 'joiner', snapshot: { epoch: reply.epoch, seq: reply.snapshotSeq!, update: reply.snapshot }, clock: () => this.clockMs });
    if (!joined.ok) throw new Violation(`(ii) a new device could not join from the host's snapshot: ${joined.detail}`);
    this.joiner = { name: 'joiner', writer: 'joiner', log, session: joined.session };
    count(full ? 'join full' : 'join');
    joined.session.applySync({ ...reply, snapshot: null, snapshotSeq: null });
  }

  /** A replica learns of each epoch it missed and moves to it, keeping its unsent work of the old one as drafts. */
  private catchUpEpoch(r: number | Node): void {
    const node = typeof r === 'number' ? this.reps[r]! : r;
    while (node.session.epoch < this.record.epoch) {
      const next = this.epochs.get(node.session.epoch + 1)!;
      for (const d of node.session.rotate(next.record, next.text, next.seq)) this.drafts.push(d as DocumentDraft);
    }
  }

  private rotate(): void {
    if (this.rotations >= 2 || this.record.state !== 'live') return;
    this.rotations++;
    const text = this.host.session.text(), seq = this.nextSeq();
    const cp = this.host.session.checkpoint({ author: this.hostPerson, seq });
    this.record = nextEpochRecord(this.record, cp.ref, text);
    this.assignAll();
    this.oracle.set(this.record.epoch, { genesis: genesisUpdate(this.record, text), entries: [] });
    this.epochs.set(this.record.epoch, { record: this.record, text, seq });
    this.host.session.rotate(this.record, text, seq);
    count('rotate');
  }

  private restartNode(n: number, perm: number): void {
    const node = this.nodeOf(n);
    const record = n < 0 ? this.record : node.session.record;
    const sizes = node.log.ties(record.epoch);
    const [order] = readOrders(sizes, 1, perm);
    node.log.order = sizes.length ? order! : null;
    count(sizes.length ? 'restart with ties' : 'restart');
    try {
      node.session = this.open(node, record);
    } finally {
      node.log.order = null;
    }
  }

  private open(node: Node, record: DocumentRecord): DocumentSession {
    return DocumentSession.open({ record, log: node.log, access: this.access, writer: node.writer, sequence: node === this.host ? () => this.nextSeq() : undefined, clock: () => this.clockMs });
  }

  private restoreDraft(a: number[]): void {
    const r = a[0]! % 3;
    const mine = this.drafts.filter((d) => this.actors.some((x) => x.node === r && actorKey(x.actor) === actorKey(d.author)));
    if (!mine.length) return;
    const draft = mine[a[1]! % mine.length]!;
    const s = this.reps[r]!.session;
    if (this.restore) {
      const res = this.restore(s, draft);
      count(`restore ${res.status}`);
      if ((res.status === 'applied' || res.status === 'merged') && res.result) this.record_({ status: 'applied', update: res.result.update }, draft.author, s);
      return;
    }
    // The earlier documented path: the author's draft bytes go to the host again.
    this.hostInbox.push({ from: r, author: draft.author, epoch: draft.epoch, update: draft.update, id: bytesHash(draft.update) });
  }

  private evicted(): void {
    for (const d of this.host.session.takeEvicted()) {
      const r = this.actors.find((x) => actorKey(x.actor) === actorKey(d.author))?.node ?? -1;
      if (r >= 0) this.answers[r]!.push({ id: bytesHash(d.update), res: { status: 'rejected', reason: d.reason, detail: d.detail, draft: d } });
    }
  }

  // ------------------------------------------------------------------ hostile updates

  /** Every character the host holds, by id, with its char code (-1 where the content is gone). */
  private known(): Array<{ client: number; clock: number; code: number; order: number }> {
    const out: Array<{ client: number; clock: number; code: number; order: number }> = [];
    let order = 0;
    for (let item = this.host.session.yText._start; item; item = item.right) {
      const str = item.content instanceof Y.ContentString ? item.content.str : null;
      for (let k = 0; k < item.length; k++) out.push({ client: item.id.client, clock: item.id.clock + k, code: str ? str.charCodeAt(k) : -1, order: order++ });
    }
    return out;
  }

  private hostile(a: number[]): void {
    const evil = this.evilClient(), P2 = this.people[2]!;
    const store = this.host.session.yDoc.store;
    const state = (c: number): number => Y.getState(store, c);
    const known = this.known();
    if (!known.length) return;
    const pick = (n: number) => known[n % known.length]!;
    const id = (k: { client: number; clock: number }): [number, number] => [k.client, k.clock];
    const halves = (high: boolean) => known.filter((k) => k.code >= 0 && (high ? isHigh(k.code) : isLow(k.code)));
    const text = (n: number) => ALPHA[n % ALPHA.length]!;
    const enabled = HOSTILE.filter((f) => this.features.has(f));
    const family = enabled[a[0]! % enabled.length]!;
    const variant = a[1]! % 4;
    const at = state(evil);
    let update: Uint8Array;
    /** A valid insert after a known character: what gives the hostile client text of its own to copy. */
    const valid = (): Uint8Array => {
      const o = pick(a[2]!), r = known[o.order + 1];
      return rawUpdate([{ client: evil, clock: at, items: [{ text: text(a[3]!), origin: id(o), right: r ? id(r) : null }] }]);
    };
    switch (family) {
      case 'refs': {
        if (variant === 0) { update = valid(); break; }
        // A right origin at or left of the origin, or one far to the right.
        const x = pick(a[2]!), y = pick(a[3]!);
        const [o, r] = variant === 1 ? (x.order >= y.order ? [x, y] : [y, x]) : variant === 2 ? [x, x] : (x.order <= y.order ? [x, y] : [y, x]);
        update = rawUpdate([{ client: evil, clock: at, items: [{ text: text(a[4]!), origin: id(o), right: id(r) }] }]);
        break;
      }
      case 'copies': {
        // A copy of text the hostile client already holds on the host, with one field changed, then new text after it.
        const held = known.filter((k) => k.client === evil);
        if (!held.length) { update = valid(); break; }
        const first = held[a[2]! % held.length]!;
        const structs = store.clients.get(evil)!;
        const s = structs[Y.findIndexSS(structs, first.clock)] as Y.Item;
        const str = s.content instanceof Y.ContentString ? s.content.str : null;
        const later = held.filter((k) => k.clock > s.id.clock);
        const forgedOrigin: [number, number] | null = variant === 0 && later.length ? id(later[a[3]! % later.length]!)
          : variant === 1 && halves(true).length ? id(halves(true)[a[3]! % halves(true).length]!)
            : variant === 2 ? [evil + 1, 7] : id(pick(a[3]!));
        const copy: RawItem = { origin: forgedOrigin, right: s.rightOrigin ? [s.rightOrigin.client, s.rightOrigin.clock] : null, ...(str !== null ? { text: a[5]! % 3 === 0 ? `${str.slice(1)}!` : str } : { deleted: s.length }) };
        const next: RawItem = { text: text(a[4]!), origin: [evil, s.id.clock + s.length - 1], right: null };
        update = s.id.clock + s.length === at
          ? rawUpdate([{ client: evil, clock: s.id.clock, items: [copy, next] }])
          : rawUpdate([{ client: evil, clock: s.id.clock, items: [copy] }]);
        break;
      }
      case 'cuts': {
        const hi = halves(true), lo = halves(false);
        if (variant === 0 && hi.length) update = rawUpdate([{ client: evil, clock: at, items: [{ text: text(a[3]!), origin: id(hi[a[2]! % hi.length]!), right: null }] }]);
        else if (variant === 1 && lo.length) update = rawUpdate([{ client: evil, clock: at, items: [{ text: text(a[3]!), origin: null, right: id(lo[a[2]! % lo.length]!) }] }]);
        else if (variant === 2 && lo.length) { const k = lo[a[2]! % lo.length]!; update = rawUpdate([], [[k.client, k.clock, 1 + (a[3]! % 2)]]); }
        else { const k = pick(a[2]!); update = rawUpdate([], [[k.client, k.clock, 1 + (a[3]! % 3)]]); }
        break;
      }
      default: {
        // Forward references, references to text only inside the update, garbage-collected structs and gaps.
        const o = pick(a[2]!), r = known[o.order + 1];
        if (variant === 0) update = rawUpdate([{ client: evil, clock: at, items: [{ text: 'f', origin: [evil, at + 3], right: null }] }]);
        else if (variant === 1) update = rawUpdate([{ client: evil, clock: at, items: [{ text: 'm', origin: id(o), right: r ? id(r) : null }, { text: 'n', origin: [evil, at], right: id(pick(a[3]!)) }] }]);
        else if (variant === 2) update = rawUpdate([{ client: evil, clock: at, items: [{ gc: 2 }] }]);
        else update = rawUpdate([{ client: evil, clock: at + 1 + (a[3]! % 3), items: [{ text: 'g', origin: id(o), right: null }] }]);
      }
    }
    this.hostInbox.push({ from: 2, author: P2, epoch: this.host.session.epoch, update, id: bytesHash(update) });
  }

  // ------------------------------------------------------------------ checks

  /** (i): the host's live state is what a fresh open of its log gives. Run after every step. */
  checkHost(): void {
    const live = this.host.session;
    const now = `${this.host.log.size}:${live.epoch}:${this.host.log.snapshot(live.epoch)?.seq}:${live.hash()}`;
    if (now === this.hostChecked) return;
    const fresh = this.open(this.host, this.record);
    if (fresh.text() !== live.text()) throw new Violation(`(i) the host's live text ${JSON.stringify(live.text())} differs from a fresh open of its log ${JSON.stringify(fresh.text())}`);
    if (stateHashOf(fresh.yDoc) !== stateHashOf(live.yDoc)) throw new Violation('(i) the host\'s live state differs from a fresh open of its log (same text, other ids or deletions)');
    this.hostChecked = now;
  }

  /** Delivers everything, with nothing lost, until nothing moves: what quiescence means here. */
  settle(): void {
    if (this.record.state === 'deleted') this.setRecord(restoreDocument(this.record));
    for (const p of [this.hostPerson, ...this.people]) { this.access.writers.add(p.personId); this.host.session.forgiveStrikes(p.personId); }
    this.clockMs += 3_600_000;
    for (let round = 0; round < 10; round++) {
      for (let r = 0; r < 3; r++) { const s = this.reps[r]!.session; if (s.epoch < this.record.epoch) this.catchUpEpoch(r); this.reps[r]!.session.adopt(this.record); }
      for (let r = 0; r < 3; r++) for (const e of this.reps[r]!.session.outbox()) this.hostInbox.push({ from: r, author: e.author, epoch: e.epoch, update: e.update, id: e.id });
      while (this.hostInbox.length) this.deliverOne(this.hostInbox.shift()!, false);
      this.evicted();
      for (let r = 0; r < 3; r++) while (this.answers[r]!.length) this.answerOne(r, this.answers[r]!.shift()!);
      for (const n of this.joiner ? [...this.reps, this.joiner] : this.reps) {
        if (n.session.epoch < this.record.epoch) this.catchUpEpoch(n);
        for (let page = 0; page < 20; page++) {
          const s = n.session;
          const reply = this.host.session.missingFor(this.reader(this.hostPerson), s.syncRequest());
          if (reply.status !== 'ok') break;
          s.applySync(reply);
          if (!reply.more) break;
        }
      }
      if (this.reps.every((n) => !n.session.outbox().length) && !this.hostInbox.length && this.answers.every((l) => !l.length)) break;
    }
  }

  /** (ii) to (v), after `settle`. */
  checkQuiet(): void {
    const host = this.host.session, text = host.text(), state = stateHashOf(host.yDoc);
    const followers = this.joiner ? [...this.reps, this.joiner] : this.reps;
    for (const n of followers) {
      if (n.session.outbox().length) throw new Violation(`(ii) ${n.name} still has ${n.session.outbox().length} unsent updates after everything was delivered`);
      if (n.session.epoch !== host.epoch) throw new Violation(`(ii) ${n.name} is at epoch ${n.session.epoch}, the host at ${host.epoch}`);
      if (n.session.text() !== text) throw new Violation(`(ii) ${n.name} holds ${JSON.stringify(n.session.text())}, the host ${JSON.stringify(text)}`);
      if (stateHashOf(n.session.yDoc) !== state) throw new Violation(`(ii) ${n.name} holds the host's text with other ids or deletions`);
    }
    // (iii): every node reopened, in every order its log may return tied entries.
    for (const n of [this.host, ...followers]) {
      const record = n === this.host ? this.record : n.session.record;
      const sizes = n.log.ties(record.epoch);
      for (const order of sizes.length ? readOrders(sizes, 24, this.step) : [null]) {
        n.log.order = order;
        let again: DocumentSession;
        try { again = this.open(n, record); } finally { n.log.order = null; }
        if (order) count('quiet reopen reordered');
        if (again.text() !== text) throw new Violation(`(iii) ${n.name} reopened${sizes.length ? ` (tied entries reordered, groups ${sizes.join(',')})` : ''} holds ${JSON.stringify(again.text())}, not ${JSON.stringify(text)}`);
        if (stateHashOf(again.yDoc) !== state) throw new Violation(`(iii) ${n.name} reopened holds other ids or deletions`);
      }
    }
    // (iv): the host's text is what everything it ever logged gives; nothing an author wrote vanished or was replaced.
    const docs = new Map<number, Y.Doc>();
    for (const [epoch, { genesis, entries }] of this.oracle) {
      const doc = new Y.Doc({ gc: false });
      doc.clientID = 0;
      Y.applyUpdate(doc, genesis);
      for (const e of entries) Y.applyUpdate(doc, e.update);
      docs.set(epoch, doc);
    }
    if (docs.get(host.epoch)!.getText(TEXT_NAME).toString() !== text) throw new Violation(`(iv) the host's text ${JSON.stringify(text)} is not what all its logged entries give: ${JSON.stringify(docs.get(host.epoch)!.getText(TEXT_NAME).toString())}`);
    const inDraft = (e: Edit): boolean => this.drafts.some((d) => actorKey(d.author) === e.key && Y.decodeUpdate(d.update).structs.some((s) => s.id.client === e.client && s.id.clock <= e.clock && s.id.clock + s.length >= e.clock + e.str.length && s instanceof Y.Item && s.content instanceof Y.ContentString && s.content.str.slice(e.clock - s.id.clock, e.clock - s.id.clock + e.str.length) === e.str));
    // What the host first logged at each id: a character, or null for a placeholder (content deleted in the entry itself).
    // Reading the entries rather than a document keeps Yjs's own later splits of deleted text out of the comparison.
    const first = new Map<string, string | null>();
    for (const [epoch, { genesis, entries }] of this.oracle) {
      for (const u of [genesis, ...entries.map((e) => e.update)]) {
        for (const s of Y.decodeUpdate(u).structs) {
          if (!(s instanceof Y.Item)) continue;
          for (let k = 0; k < s.length; k++) {
            const at = `${epoch}:${s.id.client}:${s.id.clock + k}`;
            if (!first.has(at)) first.set(at, s.content instanceof Y.ContentString ? s.content.str[k]! : null);
          }
        }
      }
    }
    for (const e of this.ledger) {
      let held = '', placeholder = false;
      for (let k = 0; k < e.str.length; k++) {
        const c = first.get(`${e.epoch}:${e.client}:${e.clock + k}`);
        if (c === undefined) break;
        if (c === null) placeholder = true;
        held += c ?? '\0';
      }
      if (held.length === e.str.length && !placeholder) {
        if (held !== e.str) throw new Violation(`(iv) at the ids of ${JSON.stringify(e.str)} (written at step ${e.step}) the host logged ${JSON.stringify(held)}: a writer's numbers were used twice`);
        continue;
      }
      if (!inDraft(e)) throw new Violation(`(iv) ${JSON.stringify(e.str)} written at step ${e.step} is neither in the host's log nor in a draft for its author`);
    }
    // (v): no character of an update the host refused, and never accepted, shows on the host.
    const visible = new Set<string>();
    for (let item = host.yText._start; item; item = item.right) if (!item.deleted) for (let k = 0; k < item.length; k++) visible.add(`${item.id.client}:${item.id.clock + k}`);
    for (const [key, { epoch, update }] of this.refused) {
      if (this.taken.has(key) || epoch !== host.epoch) continue;
      for (const s of Y.decodeUpdate(update).structs) {
        if (!(s instanceof Y.Item) || !(s.content instanceof Y.ContentString)) continue;
        for (let k = 0; k < s.length; k++) {
          if (this.takenIds.has(`${epoch}:${s.id.client}:${s.id.clock + k}`)) continue;
          if (visible.has(`${s.id.client}:${s.id.clock + k}`)) throw new Violation(`(v) a character of an update the host refused shows on the host: ${JSON.stringify(s.content.str)}`);
        }
      }
    }
  }
}

export interface Outcome { failed: boolean; message: string; step: number }

/** Runs one list of operations; a throw from the layer counts as a failure, as a broken property does. */
export function runOps(seed: number, ops: Op[], features: ReadonlySet<Feature>, restore: Restore | null): Outcome {
  let world: World | null = null;
  try {
    world = new World(seed, features, restore);
    for (let i = 0; i < ops.length; i++) {
      world.step = i;
      world.run(ops[i]!);
      world.checkHost();
    }
    world.step = ops.length;
    world.settle();
    world.checkHost();
    world.checkQuiet();
    return { failed: false, message: '', step: -1 };
  } catch (err) {
    const step = world?.step ?? -1;
    const what = err instanceof Violation ? err.message : `threw: ${err instanceof Error ? err.message : String(err)}`;
    return { failed: true, message: `${step >= ops.length ? 'after quiescence' : `at step ${step} (${ops[step]?.k})`}: ${what}`, step };
  }
}

/**
 * Shortens a failing list: removes chunks while it still fails (any failure counts, so a list may end on another
 * symptom of the same defect). Bounded in runs.
 */
export function shrink(seed: number, ops: Op[], features: ReadonlySet<Feature>, restore: Restore | null, maxRuns = 600): { ops: Op[]; outcome: Outcome } {
  let best = ops, outcome = runOps(seed, ops, features, restore), runs = 1;
  if (!outcome.failed) return { ops, outcome };
  // Everything after the failing step is not needed.
  if (outcome.step >= 0 && outcome.step < best.length - 1) { const cut = best.slice(0, outcome.step + 1); const o = runOps(seed, cut, features, restore); runs++; if (o.failed) { best = cut; outcome = o; } }
  for (let size = Math.max(1, best.length >> 1); size >= 1 && runs < maxRuns; size = size >> 1) {
    for (let at = 0; at < best.length && runs < maxRuns;) {
      const cand = [...best.slice(0, at), ...best.slice(at + size)];
      const o = runOps(seed, cand, features, restore); runs++;
      if (o.failed) { best = cand; outcome = o; } else at += size;
    }
  }
  return { ops: best, outcome };
}

export function describeOps(ops: Op[]): string {
  return ops.map((op, i) => `${i}:${op.k}[${op.a.slice(0, 6).map((n) => n % 1000).join(',')}]`).join(' ');
}
