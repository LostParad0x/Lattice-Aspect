import { createHash } from 'node:crypto';
import type { DocActor, DocumentRecord } from '../../../../shared/collab/documents.js';
import type { RandomSource } from '../../core/bytes.js';
import { MemoryUpdateLog } from '../log.js';
import { actorKey, assignClientId, createDocumentRecord } from '../record.js';
import { DocumentSession, type DocumentAccess, type ReceiveResult } from '../session.js';
import { decodeText } from '../text.js';

/**
 * Test fixtures for the document layer: deterministic random sources, actors with well-formed ids, and a small network
 * of replicas around one host. Updates move only when a test moves them, so every interleaving is chosen by the test.
 */

/** Deterministic bytes from a seed (SHA-256 in counter mode). */
export function seededRandom(seed: string): RandomSource {
  let counter = 0;
  return (n) => {
    const out = new Uint8Array(n);
    for (let at = 0; at < n; at += 32) {
      const block = createHash('sha256').update(`${seed}:${counter++}`).digest();
      out.set(block.subarray(0, Math.min(32, n - at)), at);
    }
    return out;
  };
}

/** A small seeded number generator for property tests (mulberry32). */
export function prng(seed: number): { next(): number; int(n: number): number; pick<T>(xs: readonly T[]): T; shuffle<T>(xs: T[]): T[] } {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number): number => Math.floor(next() * n);
  return {
    next, int,
    pick: (xs) => xs[int(xs.length)]!,
    shuffle: (xs) => { for (let i = xs.length - 1; i > 0; i--) { const j = int(i + 1); [xs[i], xs[j]] = [xs[j]!, xs[i]!]; } return xs; },
  };
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function fakeId(seed: string, alphabet: string, n: number): string {
  const h = createHash('sha256').update(seed).digest();
  let out = '';
  for (let i = 0; i < n; i++) out += alphabet[h[i % 32]! % alphabet.length];
  return out;
}

/** An actor with ids in the real formats (a person id and a libp2p-style device id), made from a name. */
export function actor(name: string, agent?: string): DocActor {
  const personId = `pid1_${fakeId(`p:${name}`, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-', 43)}`;
  const deviceId = `12D3KooW${fakeId(`d:${name}`, B58, 44)}`;
  return agent ? { personId, deviceId, agent: { personId, deviceId, localAgentId: agent } } : { personId, deviceId };
}

export const DOC_ID = 'doc_0123456789abcdef0123456789abcdef';

/** Access from two sets the test edits: who may write and who may read (by person). */
export class TestAccess implements DocumentAccess {
  writers = new Set<string>();
  readers = new Set<string>();
  canWrite(a: DocActor): boolean { return this.writers.has(a.personId); }
  canRead(r: { personId: string }): boolean { return this.readers.has(r.personId); }
  allow(...actors: DocActor[]): this { for (const a of actors) { this.writers.add(a.personId); this.readers.add(a.personId); } return this; }
}

export interface Replica {
  name: string;
  session: DocumentSession;
  log: MemoryUpdateLog;
}

/**
 * A host and replicas of one document. Each writer gets a client id for each actor it writes for, recorded in the one
 * record every replica adopts (as the project log would carry it).
 */
export class Network {
  record: DocumentRecord;
  readonly access = new TestAccess();
  readonly host: Replica;
  readonly replicas = new Map<string, Replica>();
  private seq = 100;
  readonly genesisSeq: number;
  private random: RandomSource;

  constructor(text: string, opts: { seed?: string; writers?: Record<string, DocActor[]>; hostActors?: DocActor[] } = {}) {
    this.random = seededRandom(opts.seed ?? 'network');
    const decoded = decodeText(new Uint8Array(Buffer.from(text, 'utf8')));
    if (decoded.kind !== 'text') throw new Error('fixture text must be live-editable');
    this.record = createDocumentRecord({ docId: DOC_ID, path: 'src/main.ts', scopeId: 'project', content: { text: decoded.text, format: decoded.format } });
    const writers = { host: opts.hostActors ?? [], ...(opts.writers ?? {}) };
    for (const [writer, actors] of Object.entries(writers)) for (const a of actors) { this.record = assignClientId(this.record, a, writer, this.random).record; this.access.allow(a); }
    const hostLog = new MemoryUpdateLog();
    this.genesisSeq = this.nextSeq();
    this.host = { name: 'host', log: hostLog, session: DocumentSession.create({ record: this.record, log: hostLog, access: this.access, writer: 'host', text: decoded.text, seq: this.genesisSeq, sequence: () => this.nextSeq() }) };
    for (const writer of Object.keys(opts.writers ?? {})) this.addReplica(writer, decoded.text);
  }

  nextSeq(): number { return ++this.seq; }

  addReplica(name: string, text: string): Replica {
    const log = new MemoryUpdateLog();
    // The starting snapshot is at the host's creation sequence; anything the host accepted since comes by sync.
    const r = { name, log, session: DocumentSession.create({ record: this.record, log, access: this.access, writer: name, text, seq: this.genesisSeq }) };
    this.replicas.set(name, r);
    return r;
  }

  replica(name: string): Replica { return this.replicas.get(name)!; }

  /** Gives an actor a client id on a writer and has every replica adopt the new record. */
  assign(a: DocActor, writer: string): void {
    this.record = assignClientId(this.record, a, writer, this.random).record;
    this.access.allow(a);
    this.adoptAll();
  }

  adoptAll(): void {
    this.host.session.adopt(this.record);
    for (const r of this.replicas.values()) r.session.adopt(this.record);
  }

  /** Sends a replica's unsent updates to the host and acknowledges what the host accepted. */
  push(name: string): ReceiveResult[] {
    const r = this.replica(name);
    const out: ReceiveResult[] = [];
    for (const e of r.session.outbox()) {
      const res = this.host.session.receive({ actor: e.author, docId: e.docId, epoch: e.epoch, update: e.update });
      out.push(res);
      const ack = settleOf(res);
      if (ack) r.session.acknowledge(e.id, ack.seq, ack.how);
    }
    return out;
  }

  /** Brings a replica up to date from the host, asking with what the replica has durably accepted. */
  pull(name: string): ReceiveResult[] {
    const s = this.replica(name).session;
    const [someone] = [...this.access.readers];
    const reply = this.host.session.missingFor({ personId: someone!, deviceId: 'x' }, s.syncRequest());
    return s.applySync(reply);
  }

  sync(...names: string[]): void {
    for (const n of names) this.push(n);
    for (const n of names) this.pull(n);
  }

  texts(): string[] {
    return [this.host.session.text(), ...[...this.replicas.values()].map((r) => r.session.text())];
  }
}

export const keyOf = actorKey;

/**
 * What a replica does with the host's answer to one of its unsent updates: `logged` when the host logged it at a
 * sequence, `contained` when the host's state already held its effect and nothing was logged for it.
 */
export function settleOf(res: ReceiveResult): { seq: number; how: 'logged' | 'contained' } | null {
  if (res.status === 'applied' && typeof res.entry?.seq === 'number') return { seq: res.entry.seq, how: 'logged' };
  if (res.status === 'duplicate') {
    if (res.acceptedSeq !== null) return { seq: res.acceptedSeq, how: 'logged' };
    if (typeof res.containedAt === 'number') return { seq: res.containedAt, how: 'contained' };
  }
  return null;
}
