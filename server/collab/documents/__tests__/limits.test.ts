import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { TEXT_NAME } from '../../docs/updates.js';
import { Kind, encodeFrame, readReply } from '../wire.js';
import { Caps, DocEngine, LOOPBACK_LAN, converge, makeDevice, makePerson, memberSees, shared, stopAll, testRoot, waitFor } from './harness.js';

/**
 * The documents service's bounds (package 4C): a flood of updates from one member is rate-limited and the member is
 * disconnected from the project while another member's edits still flow; a document opened and closed many times leaves
 * nothing behind.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 5: three engines in the first test, two in the second), no
 * engine process, every engine stopped in afterEach even on failure, each test limited by its timeout, only 127.0.0.1
 * listened on, nearby discovery a stand-in that sends nothing. The flood is 120 requests, bounded.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

type Lane = { request(p: string, id: string, b: Uint8Array, t: number): Promise<Uint8Array> };
const laneOf = (e: DocEngine, projectId: string): Lane => (e.bindingInternals as unknown as { mux: { docsLane(id: string): Lane } }).mux.docsLane(projectId);

describe('the documents service\'s bounds', () => {
  it('a flood of updates from one member is rate-limited and cut off, and the other member\'s edits still flow', { timeout: 120_000 }, async () => {
    const hostLimits = { updatesPerWindow: 30, rateWindowMs: 3_000, refusalsToDisconnect: 20 };
    const { host, member: flooder, projectId } = await shared(caps, { hostDocs: { limits: hostLimits } });
    const pid = projectId as SharedProjectId;
    // a second member, who only types normally
    const other = await DocEngine.start('other', testRoot('other'), caps);
    await other.ok('net.configure', LOOPBACK_LAN);
    await other.provide(await makeDevice(makePerson('Other')));
    const inv = await host.ok('project.invite', { projectId: pid, role: 'contributor', internet: false });
    await other.ok('project.join', { text: inv.text });
    await waitFor(() => { try { return other.replica(projectId).state === 'connected'; } catch { return false; } }, 20_000, 'the other member connected');
    const doc = await host.ok('doc.create', { projectId: pid, path: 'busy.md', text: 'start\n' });
    await memberSees(flooder, projectId, doc.docId);
    await memberSees(other, projectId, doc.docId);
    await flooder.ok('doc.text', { projectId: pid, docId: doc.docId });

    // the flooder takes a writer of its own and sends 120 valid one-character updates as fast as it can
    const lane = laneOf(flooder, projectId), hostPeer = flooder.replica(projectId).hostPeer;
    const writer = `page:${flooder.bindingInternals.node!.peerId}`;
    const assigned = readReply(await lane.request(hostPeer, 'a1', encodeFrame(Kind.assign, { docId: doc.docId, epoch: 1, writer }), 5_000), Kind.assign, 1 << 20);
    expect(assigned?.reply.ok).toBe(true);
    const record = (assigned!.reply as { record: { clients: Array<{ clientId: number; writer: string }> } }).record;
    const myClient = record.clients.find((c) => c.writer.startsWith('page:'))!.clientId;
    const y = new Y.Doc();
    Y.applyUpdate(y, flooder.replicaDocs(projectId).session(doc.docId as never)!.encodeState());
    y.clientID = myClient;
    const updates: Uint8Array[] = [];
    for (let i = 0; i < 120; i++) { const sv = Y.encodeStateVector(y); y.getText(TEXT_NAME).insert(0, 'z'); updates.push(Y.encodeStateAsUpdate(y, sv)); }
    const errors: string[] = [];
    const flood = updates.map((u, i) => lane.request(hostPeer, `f${i}`, encodeFrame(Kind.push, { docId: doc.docId, epoch: 1 }, u), 5_000).then((b) => readReply(b, Kind.push, 1 << 20)?.reply, (e: { code?: string; message?: string }) => { errors.push(String(e?.code ?? e?.message)); return null; }));
    // while the flood runs, the other member types normally
    for (let i = 0; i < 5; i++) await other.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 'start'.length, to: 'start'.length, insert: ` o${i}` }] });
    const replies = await Promise.all(flood);
    const accepted = replies.filter((r) => r && r.ok && (r.status === 'applied' || r.status === 'held')).length;
    const hist: Record<string, number> = {};
    for (const r of replies) { const k = !r ? `none:${errors[0] ?? ''}` : !r.ok ? `refusal:${r.code}` : r.status === 'refused' ? `refused:${r.code}` : r.status === 'rejected' ? `rejected:${r.reason}` : r.status; hist[k] = (hist[k] ?? 0) + 1; }
    expect(accepted, JSON.stringify(hist)).toBeLessThanOrEqual(hostLimits.updatesPerWindow);
    // past the rate the host refused the flood and then let the flooder go from the project: the answers still waiting
    // for it were never delivered (its requests ran out of time), which is what being disconnected means
    expect(replies.filter((r) => r === null).length, JSON.stringify(hist)).toBeGreaterThan(0);
    const counters = host.hostDocs(projectId).counters;
    expect(counters.rateLimited).toBeGreaterThan(0);
    expect(counters.disconnected).toBeGreaterThanOrEqual(1);
    // the other member's edits reached the host and came back, whatever the flood did
    await converge(host, other, projectId, doc.docId, (t) => t.includes(' o4'), 20_000);
    const t = await host.text(projectId, doc.docId);
    expect((t.match(/z/g) ?? []).length).toBeLessThanOrEqual(hostLimits.updatesPerWindow);
  });

  it('a document opened and closed many times leaves no editor, pin, load or kept answer behind', { timeout: 120_000 }, async () => {
    const { host, member, projectId } = await shared(caps, { docs: { limits: { idleUnloadMs: 300 } } });
    const pid = projectId as SharedProjectId;
    const doc = await host.ok('doc.create', { projectId: pid, path: 'open-close.md', text: 'x'.repeat(50_000) });
    await memberSees(member, projectId, doc.docId);
    for (let i = 0; i < 150; i++) {
      const o = await member.ok('doc.open', { projectId: pid, docId: doc.docId });
      const part = await member.ok('doc.read', { projectId: pid, docId: doc.docId, editorId: o.editorId, part: 0 });
      expect(part.parts).toBeGreaterThanOrEqual(1);
      await member.ok('doc.pull', { projectId: pid, docId: doc.docId, editorId: o.editorId, stateVector: 'AA' });
      expect((await member.ok('doc.close', { projectId: pid, docId: doc.docId, editorId: o.editorId })).closed).toBe(true);
    }
    const engine = member.docsEngine;
    expect(engine.editors.size).toBe(0);
    const docs = member.replicaDocs(projectId) as unknown as { loaded: Map<string, { pins: number }> };
    expect(docs.loaded.get(doc.docId)?.pins ?? 0).toBe(0);
    // idle and unpinned, it is let go; the engine-wide count goes back with it
    await waitFor(() => member.replicaDocs(projectId).loadedCount() === 0, 5_000, 'the document unloaded');
    expect((engine as unknown as { budget: { count: number } }).budget.count).toBe(0);
    // the host keeps no answers in parts for the member
    expect((host.hostDocs(projectId) as unknown as { parts: { bytes: number } }).parts.bytes).toBe(0);
    // and an editor id that was closed answers nothing
    expect(await member.request('doc.read', { projectId: pid, docId: doc.docId, editorId: `ed_${'0'.repeat(32)}`, part: 0 })).toMatchObject({ ok: false, code: 'unknown-editor' });
  });
});
