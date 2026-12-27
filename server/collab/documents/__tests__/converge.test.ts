import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { newOpaqueId } from '../../core/envelope.js';
import { cryptoRandom } from '../../core/identity.js';
import { actorKey } from '../../docs/record.js';
import { TEXT_NAME } from '../../docs/updates.js';
import { Kind, encodeFrame, readReply } from '../wire.js';
import { Caps, converge, memberSees, shared, stopAll, waitFor } from './harness.js';

/**
 * Two engines share live documents (package 4C): the system shape of A11 and the host's refusals.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 4: two engines in each of two tests), no engine process,
 * every engine stopped in afterEach even on failure, each test limited by its timeout, only 127.0.0.1 listened on,
 * nearby discovery a stand-in that sends nothing.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

describe('two engines edit one shared document', () => {
  it('a host creates a document, both edit the same text at once, they converge, and every run of text is credited to its author on both sides (A11)', { timeout: 90_000 }, async () => {
    const { host, member, projectId, owner, guest, ownerDev, guestDev } = await shared(caps);
    const pid = projectId as SharedProjectId;
    const made = await host.ok('doc.create', { projectId: pid, path: 'notes/plan.md', text: 'line one\nline two\n' });
    expect(made.durability).toBe('accepted');
    await memberSees(member, projectId, made.docId);
    expect(await member.text(projectId, made.docId)).toBe('line one\nline two\n');

    // both type into the same text at the same time, many small changes each: two loops running together, each one
    // keystroke after another as an editor sends them
    // each edit names the text it was made against (its hash); one that raced a remote change is made again
    const typing = async (who: typeof host, mark: string, at: (t: string) => number) => {
      for (let i = 0; i < 20;) {
        const t = await who.ok('doc.text', { projectId: pid, docId: made.docId });
        const r = await who.request('doc.edit', { projectId: pid, docId: made.docId, edits: [{ from: at(t.text!), to: at(t.text!), insert: `${mark}${i % 10}` }], expectHash: t.hash });
        if (r.ok) i++;
        else expect(r.code).toBe('moved');
      }
    };
    await Promise.all([typing(host, 'H', () => 0), typing(member, 'M', (t) => t.indexOf('line two'))]);
    const final = await converge(host, member, projectId, made.docId, (t) => (t.match(/H\d/g) ?? []).length === 20 && (t.match(/M\d/g) ?? []).length === 20, 20_000);
    expect(final).toContain('line one');
    expect(final).toContain('line two');

    // attribution comes from the authenticated wrapper, the same on both replicas: each H from the owner's device, each M
    // from the guest's, the starting text from its creator
    const hostSession = host.hostDocs(projectId).session(made.docId as never)!;
    const memberSession = member.replicaDocs(projectId).session(made.docId as never)!;
    const runs = (s: typeof hostSession) => s.authorship().map((r) => ({ text: s.text().slice(r.from, r.to), who: r.actor ? actorKey(r.actor) : null }));
    expect(runs(memberSession)).toEqual(runs(hostSession));
    const ownerKey = actorKey({ personId: owner.key.personId, deviceId: ownerDev.device.deviceId });
    const guestKey = actorKey({ personId: guest.key.personId, deviceId: guestDev.device.deviceId });
    for (const r of runs(hostSession)) {
      if (/^(H\d)+$/.test(r.text)) expect(r.who).toBe(ownerKey);
      if (/^(M\d)+$/.test(r.text)) expect(r.who).toBe(guestKey);
    }
    expect(runs(hostSession).some((r) => r.who === guestKey)).toBe(true);
    expect(runs(hostSession).some((r) => r.who === ownerKey)).toBe(true);
    // the save and sync state: nothing pending on either side, accepted. The member says so a moment after its text is
    // whole: a live entry that reached it while one of its sync requests was out leaves it "behind" until its next request
    // has answered (replica-docs.ts, needSync), so its word is waited for, as offline.test.ts waits for it
    await waitFor(() => { const d = member.replicaDocs(projectId).list().find((x) => x.docId === made.docId); return d?.pending === 0 && d.sync === 'accepted'; }, 10_000, 'nothing pending');
    expect(await member.ok('doc.state', { projectId: pid, docId: made.docId })).toMatchObject({ sync: 'accepted', pending: 0 });
    // a reproducible checkpoint, recorded in the project log: the same id from both replicas' identical state
    const cp = await host.ok('doc.checkpoint', { projectId: pid, docId: made.docId });
    expect(cp.durability).toBe('accepted');
    expect(cp.checkpointId).toMatch(/^cp_[0-9a-f]{32}$/);
  });

  it('a member forging another author\'s client id, or writing a document outside its edit right, is refused at the host and nothing reaches anyone (A11)', { timeout: 90_000 }, async () => {
    const { host, member, projectId, owner } = await shared(caps);
    const pid = projectId as SharedProjectId;
    // a scope where the guest may read but not edit (an owner's override takes edit away)
    const scopeId = newOpaqueId(cryptoRandom, 'scope');
    const guestId = Object.values(host.hostSession(projectId).state.members).find((m) => m.personId !== owner.key.personId)!.personId;
    await host.ok('project.submit', { projectId: pid, type: 'scope.set', payload: { scopeId, label: 'Read only for guests', restricted: false, overrides: [{ personId: guestId, add: [], remove: ['edit'] }] } });
    const open = await host.ok('doc.create', { projectId: pid, path: 'open.md', text: 'shared text\n' });
    const ro = await host.ok('doc.create', { projectId: pid, path: 'readonly.md', scopeId, text: 'look, do not touch\n' });
    await memberSees(member, projectId, open.docId);
    await memberSees(member, projectId, ro.docId);
    // the member writes once, so it holds a client id of its own; the host's writer holds another
    await member.ok('doc.edit', { projectId: pid, docId: open.docId, edits: [{ from: 0, to: 0, insert: 'G ' }] });
    await converge(host, member, projectId, open.docId, (t) => t.startsWith('G '));
    const hostDocs = host.hostDocs(projectId);
    const rec = hostDocs.record(open.docId as never)!;
    const hostWriter = rec.clients.find((c) => c.actor.personId === owner.key.personId)!;
    expect(hostWriter).toBeDefined();

    // a raw update written under the owner's client id, sent by the member on the docs channel
    const lane = (member.bindingInternals as unknown as { mux: { docsLane(id: string): { request(p: string, id: string, b: Uint8Array, t: number): Promise<Uint8Array> } } }).mux.docsLane(projectId);
    const hostPeer = member.replica(projectId).hostPeer;
    const memberSession = member.replicaDocs(projectId).session(open.docId as never)!;
    const forged = new Y.Doc();
    Y.applyUpdate(forged, memberSession.encodeState());
    const before = Y.encodeStateVector(forged);
    forged.clientID = hostWriter.clientId;
    forged.getText(TEXT_NAME).insert(0, 'FORGED ');
    const forgedUpdate = Y.encodeStateAsUpdate(forged, before);
    const sentBefore = hostDocs.counters.sentEntries;
    const textBefore = await host.text(projectId, open.docId);
    const reply = readReply(await lane.request(hostPeer, 'forge-1', encodeFrame(Kind.push, { docId: open.docId, epoch: rec.epoch }, forgedUpdate), 5_000), Kind.push, 1 << 20);
    expect(reply?.reply).toMatchObject({ ok: true, status: 'rejected', reason: 'client-id' });
    // an update to the document the member may only read
    const roSession = member.replicaDocs(projectId);
    await member.ok('doc.text', { projectId: pid, docId: ro.docId });
    const roState = roSession.session(ro.docId as never)!.encodeState();
    const scratch = new Y.Doc();
    Y.applyUpdate(scratch, roState);
    const sv = Y.encodeStateVector(scratch);
    scratch.clientID = 4242;
    scratch.getText(TEXT_NAME).insert(0, 'TOUCHED ');
    const roReply = readReply(await lane.request(hostPeer, 'forge-2', encodeFrame(Kind.push, { docId: ro.docId, epoch: 1 }, Y.encodeStateAsUpdate(scratch, sv)), 5_000), Kind.push, 1 << 20);
    expect(roReply?.reply).toMatchObject({ ok: true, status: 'rejected', reason: 'forbidden' });
    // and through the member's own engine: refused before it is sent, as this device may not edit there
    expect(await member.request('doc.edit', { projectId: pid, docId: ro.docId, edits: [{ from: 0, to: 0, insert: 'x' }] })).toMatchObject({ ok: false, code: 'forbidden' });

    // nothing changed and nothing was sent on to anyone for either
    await new Promise((r) => setTimeout(r, 300));
    expect(await host.text(projectId, open.docId)).toBe(textBefore);
    expect(await host.text(projectId, ro.docId)).toBe('look, do not touch\n');
    expect(hostDocs.counters.sentEntries).toBe(sentBefore);
    expect(await member.text(projectId, open.docId)).toBe(textBefore);
    expect(hostDocs.counters.refused).toBeGreaterThanOrEqual(2);
    await waitFor(() => true, 10, 'settle');
  });
});
