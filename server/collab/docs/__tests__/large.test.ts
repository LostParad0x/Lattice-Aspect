import { performance } from 'node:perf_hooks';
import * as encoding from 'lib0/encoding';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MemoryUpdateLog } from '../log.js';
import { reconcileExternalSave } from '../reconcile.js';
import { DocumentSession, HELD_LIMITS } from '../session.js';
import { textHash } from '../text.js';
import { TEXT_NAME } from '../updates.js';
import { DOC_ID, Network, actor } from './fixtures.js';

const A = actor('ana'), B = actor('ben');

/**
 * A 2 MiB document's update and sync stay within stated bounds on this machine. The bounds are several times the
 * measured figures (written in docs/collab/progress/4A.md) so a busy machine does not fail the test, while a change that
 * made any step an order of magnitude slower does. The figures are printed so a run can be compared with the record.
 */
const BOUNDS_MS = { create: 1000, join: 500, edits: 1500, catchUp: 1000, reconcile: 1500 };

describe('a 2 MiB document', () => {
  it('creates, joins, takes 300 synced keystrokes and reconciles an external save within the bounds', () => {
    const line = (i: number) => `    const value${i} = compute(${i}, "some text to fill the line");\n`;
    let text = '';
    for (let i = 0; text.length < 2 * 1024 * 1024; i++) text += line(i);
    const figures: Record<string, number> = {};

    let t = performance.now();
    const net = new Network(text, { writers: { ra: [A], rb: [B] } });
    figures.create = performance.now() - t; // the host and two replicas, each building the 2 MiB starting state

    t = performance.now();
    const reply = net.host.session.missingFor({ personId: A.personId, deviceId: A.deviceId }, { epoch: 1, stateVector: Y.encodeStateVector(new Y.Doc()), afterSeq: 0 });
    if (reply.status !== 'ok' || !reply.snapshot) throw new Error('expected a snapshot');
    const joined = DocumentSession.join({ record: net.record, log: new MemoryUpdateLog(), access: net.access, writer: 'rc', snapshot: { epoch: 1, seq: reply.snapshotSeq!, update: reply.snapshot } });
    figures.join = performance.now() - t;
    expect(joined.hash()).toBe(textHash(text));

    const ra = net.replica('ra').session;
    t = performance.now();
    for (let i = 0; i < 300; i++) {
      const at = (i * 7919) % ra.text().length;
      ra.edit(A, (y) => y.insert(at, 'x'));
      net.push('ra');
      net.pull('rb');
    }
    figures.edits = performance.now() - t;
    expect(net.replica('rb').session.hash()).toBe(ra.hash());
    expect(net.host.session.hash()).toBe(ra.hash());

    // A replica that was away for all 300 catches up from its cursor in one sync.
    const away = net.addReplica('away', text).session;
    t = performance.now();
    net.pull('away');
    figures.catchUp = performance.now() - t;
    expect(away.hash()).toBe(ra.hash());

    t = performance.now();
    const current = ra.text();
    let external = current;
    for (let k = 0; k < 20; k++) external = external.replace(`value${k * 1000} =`, `renamed${k * 1000} =`);
    const r = reconcileExternalSave({ docId: DOC_ID, epoch: 1, baseline: { text: current, hash: textHash(current) }, external: new Uint8Array(Buffer.from(external, 'utf8')), current: { text: current, hash: ra.hash() }, format: net.record.format, origin: { kind: 'tool', actor: null, tool: 'editor' } });
    if (r.status !== 'applied') throw new Error(`expected applied, got ${r.status}`);
    ra.applyEdits(A, r.edits, r.expectHash);
    figures.reconcile = performance.now() - t;
    expect(r.edits).toHaveLength(20);
    expect(ra.text()).toBe(external);

    console.log(`[4A] 2 MiB document (${text.length} characters): ${Object.entries(figures).map(([k, v]) => `${k} ${v.toFixed(0)} ms`).join(', ')}`);
    for (const [k, bound] of Object.entries(BOUNDS_MS)) expect(figures[k], `${k} took ${figures[k]!.toFixed(0)} ms`).toBeLessThan(bound);
  });

  it('takes a keystroke at about the same cost with the held budget full of deletion-heavy updates', () => {
    let text = '';
    for (let i = 0; text.length < 2 * 1024 * 1024; i++) text += `    const value${i} = compute(${i}, "some text to fill the line");\n`;
    const people = Array.from({ length: 5 }, (_, i) => actor(`holder-${i}`));
    const net = new Network(text, { writers: { ra: [A], ...Object.fromEntries(people.map((p, i) => [`h${i}`, [p]])) } });
    const host = net.host.session, ra = net.replica('ra').session, g = net.record.genesis.clientId;
    const keystrokes = (n: number): number => {
      const t = performance.now();
      for (let i = 0; i < n; i++) { ra.edit(A, (y) => y.insert((i * 7919) % 1000, 'x')); net.push('ra'); }
      return (performance.now() - t) / n;
    };
    const empty = keystrokes(300);
    // About 1 MB each: one item far past its writer's clock (so it waits forever) and 250,000 deleted ranges.
    const heavy = (client: number, i: number): Uint8Array => {
      const enc = new Y.UpdateEncoderV1();
      encoding.writeVarUint(enc.restEncoder, 1); encoding.writeVarUint(enc.restEncoder, 1);
      enc.writeClient(client); encoding.writeVarUint(enc.restEncoder, 1_000_000 + i * 100_000);
      enc.writeInfo(4); enc.writeParentInfo(true); enc.writeString(TEXT_NAME); enc.writeString('h');
      encoding.writeVarUint(enc.restEncoder, 1); encoding.writeVarUint(enc.restEncoder, g); encoding.writeVarUint(enc.restEncoder, 250_000);
      for (let k = 0; k < 250_000; k++) { enc.writeDsClock(k * 8 + (i % 4)); enc.writeDsLen(2); }
      return enc.toUint8Array();
    };
    for (const [n, p] of people.entries()) for (let i = 0; i < 8; i++) host.receive({ actor: p, docId: DOC_ID, epoch: 1, update: heavy(net.replica(`h${n}`).session.writerClient(p)!, i) });
    const stats = host.heldStats();
    expect(stats.cost).toBeGreaterThan(0.9 * HELD_LIMITS.cost);
    const full = keystrokes(300);
    console.log(`[4A] keystroke on the 2 MiB document: ${empty.toFixed(3)} ms with nothing held, ${full.toFixed(3)} ms with ${stats.count} updates holding ${(stats.cost / 1048576).toFixed(1)} MiB held`);
    expect(host.heldCount).toBe(stats.count);
    expect(full).toBeLessThan(Math.max(1, empty * 4));
  });
});
