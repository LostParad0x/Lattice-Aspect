import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { newOpaqueId } from '../../core/envelope.js';
import { cryptoRandom } from '../../core/identity.js';
import { TEXT_NAME } from '../../docs/updates.js';
import type { PeerNode } from '../../net/index.js';
import { ProjectStore } from '../../store/project-store.js';
import { Kind, encodeFrame, readReply } from '../wire.js';
import { Caps, DocEngine, converge, memberSees, shared, stopAll, waitFor } from './harness.js';

/**
 * Access to documents follows the project's scopes on the wire (package 4C): A24 (a member outside a restricted scope
 * receives nothing of a document in it, also after a reconnect and catch-up) and A25 (access taken away while editing:
 * updates stop, the epoch rotates, later updates are refused, unsent work is kept as drafts).
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 5: the host, the member and the member again in the first
 * test, the host and the member in the second), no engine process, every engine stopped in afterEach even on failure,
 * each test limited by its timeout, only 127.0.0.1 listened on, nearby discovery a stand-in that sends nothing.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

/**
 * Every frame a host's node sends to one peer, on every channel: messages it sends and the answers to that peer's
 * requests. The host's node is reached for its request handlers (test only): what the multiplexer registered is wrapped.
 */
function captureTo(node: PeerNode, peer: () => string | null): Uint8Array[] {
  const out: Uint8Array[] = [];
  const n = node as unknown as { send: PeerNode['send']; requestHandlers: Map<string, (p: string, id: string, b: Uint8Array) => Promise<Uint8Array> | Uint8Array> };
  const send = n.send.bind(node);
  n.send = ((p: string, channel: never, body: Uint8Array, o?: never) => { if (p === peer()) out.push(body.slice()); return send(p, channel, body, o); }) as PeerNode['send'];
  for (const [channel, handler] of [...n.requestHandlers]) {
    n.requestHandlers.set(channel, async (p, id, body) => { const r = await handler(p, id, body); if (p === peer()) out.push(r.slice()); return r; });
  }
  return out;
}

const holds = (frames: Uint8Array[], needle: string): boolean => {
  const n = Buffer.from(needle, 'utf8');
  return frames.some((f) => Buffer.from(f).includes(n));
};

describe('documents follow the scopes on the wire', () => {
  it('a member outside a restricted scope receives no update, id, name or size of a document in it, before or after a reconnect and catch-up (A24)', { timeout: 120_000 }, async () => {
    const { host, member, projectId, guestDev, memberRoot } = await shared(caps);
    const pid = projectId as SharedProjectId;
    const hidden = newOpaqueId(cryptoRandom, 'scope');
    await host.ok('project.submit', { projectId: pid, type: 'scope.set', payload: { scopeId: hidden, label: 'Owners only', restricted: true, overrides: [] } });
    const memberPeer = guestDev.device.deviceId;
    const frames = captureTo(host.bindingInternals.node!, () => memberPeer);

    const open = await host.ok('doc.create', { projectId: pid, path: 'open.md', text: 'everyone reads this\n' });
    await memberSees(member, projectId, open.docId);
    // the member takes its own writer for the visible document (the host tells readers the new record); then a quiet spell
    await waitFor(() => host.hostDocs(projectId).record(open.docId as never)!.clients.some((c) => c.actor.deviceId === memberPeer), 10_000, 'the member\'s writer');
    await new Promise((r) => setTimeout(r, 400));
    const docsBefore = frames.length;
    const secret = await host.ok('doc.create', { projectId: pid, path: 'secret/acquisition-plan.md', scopeId: hidden, text: 'MARKER-ALPHA the plan\n' });
    // a burst of hidden activity: edits, a rename, a checkpoint; and some visible activity after it
    for (let i = 0; i < 15; i++) await host.ok('doc.edit', { projectId: pid, docId: secret.docId, edits: [{ from: 0, to: 0, insert: `MARKER-BETA-${i} ` }] });
    await host.ok('doc.rename', { projectId: pid, docId: secret.docId, path: 'secret/acquisition-plan-v2.md' });
    await host.ok('doc.checkpoint', { projectId: pid, docId: secret.docId });
    // wait through several of the member's list refreshes
    await new Promise((r) => setTimeout(r, 1500));
    // while only hidden things happened, the host sent the member nothing on the docs channel it did not ask for
    const pushedWhileHidden = frames.slice(docsBefore).filter((f) => f.byteLength > 19 && f[18] === 1 && [Kind.entry, Kind.record, Kind.changed, Kind.revoked, Kind.aware].includes(f[19] as never));
    expect(pushedWhileHidden).toHaveLength(0);
    await host.ok('doc.edit', { projectId: pid, docId: open.docId, edits: [{ from: 0, to: 0, insert: 'visible ' }] });
    await converge(host, member, projectId, open.docId, (t) => t.startsWith('visible '));

    // a guess at the hidden id is answered exactly as a document that does not exist
    const lane = (member.bindingInternals as unknown as { mux: { docsLane(id: string): { request(p: string, id: string, b: Uint8Array, t: number): Promise<Uint8Array> } } }).mux.docsLane(projectId);
    const hostPeer = member.replica(projectId).hostPeer;
    const askSync = async (docId: string) => Buffer.from(await lane.request(hostPeer, `g${docId.slice(-6)}`, encodeFrame(Kind.sync, { docId, epoch: 1, afterSeq: 0, full: true }, new Uint8Array([0])), 5_000)).toString('hex');
    const nothing = `doc_${'0'.repeat(32)}`;
    expect(await askSync(secret.docId)).toBe(await askSync(nothing));
    const askPush = async (docId: string) => readReply(await lane.request(hostPeer, `p${docId.slice(-6)}`, encodeFrame(Kind.push, { docId, epoch: 1 }, new Uint8Array([0, 0])), 5_000), Kind.push, 1 << 20)?.reply;
    expect(await askPush(secret.docId)).toEqual(await askPush(nothing));

    // the member restarts and catches up: still nothing of the hidden document, in anything sent to it
    await member.stop();
    await host.ok('doc.edit', { projectId: pid, docId: secret.docId, edits: [{ from: 0, to: 0, insert: 'MARKER-GAMMA ' }] });
    await host.ok('doc.edit', { projectId: pid, docId: open.docId, edits: [{ from: 0, to: 0, insert: 'again ' }] });
    const again = await DocEngine.start('member-again', memberRoot, caps);
    await again.ok('net.configure', { lan: { listen: ['/ip4/127.0.0.1/tcp/0'], allowWildcard: false }, relays: [], relayOnly: false, rendezvous: null, grant: null });
    await again.provide(guestDev);
    await waitFor(() => { try { return again.replica(projectId).state === 'connected'; } catch { return false; } }, 20_000, 'the member reconnected');
    await converge(host, again, projectId, open.docId, (t) => t.startsWith('again visible '));

    for (const needle of [secret.docId, secret.docId.slice(4), 'acquisition-plan', 'MARKER-ALPHA', 'MARKER-BETA', 'MARKER-GAMMA', hidden]) {
      expect([needle, holds(frames, needle)]).toEqual([needle, false]);
    }
    const listed = await again.ok('doc.list', { projectId: pid });
    expect(listed.docs.map((d) => d.docId)).toEqual([open.docId]);
    expect(await again.request('doc.text', { projectId: pid, docId: secret.docId })).toMatchObject({ ok: false, code: 'not-found' });
    // nor is anything of it kept on the member's disk
    expect(again.replicaDocs(projectId).record(secret.docId as never)).toBeNull();
    expect(frames.length).toBeGreaterThan(10);
  });

  it('access taken away while editing: updates stop, the epoch rotates, later updates are refused, unsent work is kept as drafts (A25)', { timeout: 120_000 }, async () => {
    const { host, member, projectId, guest, memberRoot } = await shared(caps);
    const pid = projectId as SharedProjectId;
    const scope = newOpaqueId(cryptoRandom, 'scope');
    await host.ok('project.submit', { projectId: pid, type: 'scope.set', payload: { scopeId: scope, label: 'Team', restricted: false, overrides: [] } });
    const doc = await host.ok('doc.create', { projectId: pid, path: 'team/notes.md', scopeId: scope, text: 'team notes\n' });
    const other = await host.ok('doc.create', { projectId: pid, path: 'other.md', text: 'other\n' });
    await memberSees(member, projectId, doc.docId);
    await memberSees(member, projectId, other.docId);
    await member.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 0, to: 0, insert: 'accepted ' }] });
    await converge(host, member, projectId, doc.docId, (t) => t.startsWith('accepted '));
    expect(host.hostDocs(projectId).record(doc.docId as never)!.clients.some((c) => c.actor.personId === guest.key.personId)).toBe(true);

    // the member keeps typing, but nothing it types leaves yet (its sending is held for the test)
    const docs = member.replicaDocs(projectId) as unknown as { pushNext: (id: string) => Promise<void> };
    docs.pushNext = async () => undefined;
    for (const w of ['one ', 'two ', 'three ']) await member.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 0, to: 0, insert: w }] });
    expect(await member.ok('doc.state', { projectId: pid, docId: doc.docId })).toMatchObject({ sync: 'pending-sync', pending: 3 });

    // The owner restricts the scope without the member
    const liveBefore = member.replicaDocs(projectId).counters.liveApplied;
    await host.ok('project.submit', { projectId: pid, type: 'scope.set', payload: { scopeId: scope, label: 'Team', restricted: true, overrides: [] } });
    // the epoch rotates: the new one holds no client id of the member's
    await waitFor(() => (host.hostDocs(projectId).record(doc.docId as never)?.epoch ?? 0) >= 2, 10_000, 'the epoch rotated');
    expect(host.hostDocs(projectId).record(doc.docId as never)!.clients.some((c) => c.actor.personId === guest.key.personId)).toBe(false);
    // the member is told, keeps its three unsent changes as drafts, and the document leaves its lists
    await waitFor(() => member.replicaDocs(projectId).record(doc.docId as never) === null, 10_000, 'the document left the member');
    const drafts = await member.ok('doc.drafts', { projectId: pid });
    const mine = drafts.drafts.filter((d) => d.docId === doc.docId);
    expect(mine).toHaveLength(3);
    expect(mine.every((d) => d.reason === 'forbidden' && d.hasUpdate)).toBe(true);
    expect((await member.ok('doc.list', { projectId: pid })).docs.map((d) => d.docId)).toEqual([other.docId]);

    // updates stop: the host keeps editing and the member receives nothing of it
    await host.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 0, to: 0, insert: 'after ' }] });
    await new Promise((r) => setTimeout(r, 500));
    expect(member.replicaDocs(projectId).counters.liveApplied).toBe(liveBefore);
    // and what the member sends later, under its old client id, enters neither epoch
    const lane = (member.bindingInternals as unknown as { mux: { docsLane(id: string): { request(p: string, id: string, b: Uint8Array, t: number): Promise<Uint8Array> } } }).mux.docsLane(projectId);
    const hostPeer = member.replica(projectId).hostPeer;
    const scratch = new Y.Doc();
    scratch.clientID = 77;
    scratch.getText(TEXT_NAME).insert(0, 'LATE ');
    const late = Y.encodeStateAsUpdate(scratch);
    for (const epoch of [1, 2]) {
      const r = readReply(await lane.request(hostPeer, `late${epoch}`, encodeFrame(Kind.push, { docId: doc.docId, epoch }, late), 5_000), Kind.push, 1 << 20);
      expect(r?.reply).toMatchObject({ ok: true, status: 'refused', code: 'unavailable' });
    }
    const hostText = await host.text(projectId, doc.docId);
    expect(hostText.startsWith('after accepted team notes')).toBe(true);
    expect(hostText).not.toContain('LATE');
    expect(hostText).not.toContain('one ');

    // the whole project's access taken away with unsent work in another document: kept as drafts in the member's store
    for (const w of ['x ', 'y ']) await member.ok('doc.edit', { projectId: pid, docId: other.docId, edits: [{ from: 0, to: 0, insert: w }] });
    await host.ok('project.submit', { projectId: pid, type: 'member.remove', payload: { personId: guest.key.personId } });
    await waitFor(() => !member.docsEngine.projects.has(projectId), 15_000, 'the member\'s project closed');
    await member.stop();
    const store = await ProjectStore.open(memberRoot, projectId);
    try {
      const kept = JSON.parse(store.keyValue.get('documents.drafts') ?? '[]') as Array<{ docId: string; reason: string }>;
      expect(kept.filter((d) => d.docId === other.docId && d.reason === 'forbidden')).toHaveLength(2);
    } finally { store.close(); }
    expect(await host.text(projectId, other.docId)).toBe('other\n');
  });
});
