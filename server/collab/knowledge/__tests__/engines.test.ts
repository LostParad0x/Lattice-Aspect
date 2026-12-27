import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { newOpaqueId } from '../../core/envelope.js';
import { cryptoRandom } from '../../core/identity.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot } from '../../binding/__tests__/harness.js';
import { KnowledgeTestEngine, stopAll, until } from './harness.js';

/**
 * Shared knowledge on two real in-process engines over loopback (package 3D): an owner hosting and a contributor joined.
 * The contributor takes part of a live shared document (its text and hash read from its own engine) into the knowledge
 * set; the owner's device finds it by search with the citation naming the document and the revision it was taken at, and
 * the contributor as its author. A checkpoint of the same text leaves it current; an edit and a checkpoint make it stale
 * on both devices. Instructions set by the owner are versioned and named by who set them; the contributor's attempt is
 * refused by the host. A superseded decision keeps its history on the other device and marks what cited it. A restricted
 * scope's item and summary reach the contributor while they are listed in it and leave their search the moment they are
 * not; a page of the knowledge set and the drafts follow.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 2), no engine process, every engine stopped in afterEach even
 * on failure, the test limited by its timeout, 127.0.0.1 only, no multicast.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

describe('shared knowledge between two devices', () => {
  it('contributes, searches from the other device with citations, marks stale and superseded, versions instructions, and drops a lost scope', { timeout: 180_000 }, async () => {
    const owner = makePerson('Owner'), member = makePerson('Contributor');
    const [ownerDev, memberDev] = await Promise.all([makeDevice(owner), makeDevice(member)]);
    const a = await KnowledgeTestEngine.start('host', testRoot('3d-a'), caps);
    const m = await KnowledgeTestEngine.start('member', testRoot('3d-m'), caps);
    for (const e of [a, m]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await m.provide(memberDev);
    const { projectId } = await a.ok('project.create', { name: 'Ledger rewrite' });
    const pid = projectId as SharedProjectId;
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await m.ok('project.join', { text: inv.text });
    await until(async () => m.replicaState(projectId) === 'connected', 20_000, 'the member connected');

    // a live shared document on the host; the member reads it from its own engine
    const text = 'Cache policy.\n\nEntries expire after ten minutes and are refreshed on read.';
    const { docId } = await a.ok('doc.create', { projectId: pid, path: 'notes/cache.md', scopeId: 'project', text });
    let read: { text: string | null; hash: string } | null = null;
    await until(async () => { const r = await m.request('doc.text', { projectId: pid, docId }); if (r.ok && r.text === text) read = { text: r.text, hash: r.hash }; return read !== null; }, 20_000, 'the document on the member');
    const from = text.indexOf('Entries'), to = text.length;
    const added = await m.ok('knowledge.contribute', { projectId: pid, scopeId: 'project', title: 'Cache expiry', text: read!.text!.slice(from, to), source: { kind: 'document', docId, textHash: read!.hash, range: { from, to } }, tags: ['cache'], requestKey: 'contribute-cache-1' });
    // the same request key again is the same item, not a second one
    const again = await m.ok('knowledge.contribute', { projectId: pid, scopeId: 'project', title: 'Cache expiry', text: read!.text!.slice(from, to), source: { kind: 'document', docId, textHash: read!.hash, range: { from, to } }, tags: ['cache'], requestKey: 'contribute-cache-1' });
    expect(again.itemId).toBe(added.itemId);

    // found by search on the host, cited by document and revision, its contributor the member
    const findOn = async (e: KnowledgeTestEngine, q: string) => (await e.ok('knowledge.search', { projectId: pid, query: q })).results;
    await until(async () => (await findOn(a, 'expire refreshed')).some((r) => r.id === added.itemId), 20_000, 'the item in the host\'s search');
    const [hit] = await findOn(a, 'expire refreshed');
    expect(hit).toMatchObject({
      kind: 'item', itemKind: 'document', stale: null,
      citation: { label: `“notes/cache.md”, characters ${from} to ${to}`, sourceId: docId, sourceRevision: read!.hash },
      contributor: { personId: member.key.personId, deviceId: memberDev.device.deviceId, agent: null },
    });
    expect((await a.ok('knowledge.items', { projectId: pid })).items.map((i) => i.itemId)).toEqual([added.itemId]);

    // a checkpoint of unchanged text leaves it current; an edit and a checkpoint make it stale on both devices
    await a.ok('doc.checkpoint', { projectId: pid, docId });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect((await findOn(m, 'expire'))[0]!.stale).toBeNull();
    const t = await a.ok('doc.text', { projectId: pid, docId });
    await a.ok('doc.edit', { projectId: pid, docId, edits: [{ from: t.length, to: t.length, insert: '\n\nEntries now expire after five minutes.' }], expectHash: t.hash });
    await until(async () => { const r = await a.request('doc.checkpoint', { projectId: pid, docId }); return r.ok === true; }, 15_000, 'a checkpoint after the edit');
    for (const e of [a, m]) await until(async () => (await findOn(e, 'expire'))[0]?.stale === 'source-changed', 20_000, `the passage stale on ${e.name}`);

    // instructions: versioned, named by who set them; the contributor's attempt is refused by the host
    const set = await a.ok('knowledge.instructions.set', { projectId: pid, scopeId: 'project', text: 'Keep the ledger append-only.', note: 'first', expectedVersion: 0 });
    expect(set.current?.current).toMatchObject({ version: 1, setBy: { personId: owner.key.personId } });
    await until(async () => (await m.ok('knowledge.instructions', { projectId: pid })).scopes.some((s) => s.current?.version === 1), 15_000, 'the instructions on the member');
    const refused = await m.ok('knowledge.instructions.set', { projectId: pid, scopeId: 'project', text: 'Agents may rewrite history.', note: '', expectedVersion: 1 });
    expect([refused.durability, refused.code]).toEqual(['rejected', 'not-allowed']);
    const onMember = (await m.ok('knowledge.instructions', { projectId: pid })).scopes[0]!;
    expect(onMember.versions.map((v) => [v.version, v.text, v.setBy.personId])).toEqual([[1, 'Keep the ledger append-only.', owner.key.personId]]);
    const context = (await m.ok('knowledge.context', { projectId: pid, query: 'expire' })).context;
    expect(context.instructions.map((i) => i.text)).toEqual(['Keep the ledger append-only.']);
    expect(context.material.map((r) => r.id)).toEqual([added.itemId]);

    // a decision cited, then superseded: its history stays on the other device, and what cited it is marked
    const d1 = await a.ok('room.decision.propose', { projectId: pid, scopeId: 'project', statement: 'Rows are never updated in place.', links: [] });
    await a.ok('room.decision.accept', { projectId: pid, decisionId: d1.decisionId });
    await until(async () => (await m.request('decisions.get', { projectId: pid, decisionId: d1.decisionId })).ok === true, 15_000, 'the decision on the member');
    const cited = await m.ok('knowledge.contribute', { projectId: pid, scopeId: 'project', title: 'Why append-only', text: 'Rows are never updated in place, so history can be replayed.', source: { kind: 'decision', decisionId: d1.decisionId }, tags: [] });
    const linked = await m.ok('knowledge.decision.link', { projectId: pid, decisionId: d1.decisionId, refs: [{ type: 'conversation', id: 'main' }], on: true });
    expect(linked.durability).not.toBe('rejected');
    const d2 = await a.ok('room.decision.propose', { projectId: pid, scopeId: 'project', statement: 'Rows may be compacted after a year.', links: [] });
    await a.ok('room.decision.accept', { projectId: pid, decisionId: d2.decisionId });
    await a.ok('room.decision.supersede', { projectId: pid, decisionId: d1.decisionId, by: d2.decisionId });
    await until(async () => { const r = await m.request('decisions.get', { projectId: pid, decisionId: d1.decisionId }); return r.ok === true && r.decision.status === 'superseded'; }, 15_000, 'the supersede on the member');
    const old = (await m.ok('decisions.get', { projectId: pid, decisionId: d1.decisionId })).decision;
    expect(old).toMatchObject({ statement: 'Rows are never updated in place.', acceptedBy: owner.key.personId, supersededBy: d2.decisionId });
    expect(old.history.map((h) => h.change)).toEqual(['proposed', 'accepted', 'linked', 'superseded']);
    expect(old.citedBy.map((c) => c.id)).toEqual([cited.itemId]);
    expect((await findOn(m, 'replayed'))[0]).toMatchObject({ id: cited.itemId, superseded: d2.decisionId });
    expect((await a.ok('decisions.log', { projectId: pid, status: 'superseded' })).decisions.map((d) => d.decisionId)).toEqual([d1.decisionId]);

    // a restricted scope listing the member: its item and summary reach the member, and leave the moment the member is not listed
    const scopeId = newOpaqueId(cryptoRandom, 'scope');
    await a.ok('project.submit', { projectId: pid, type: 'scope.set', payload: { scopeId, label: 'Board', restricted: true, overrides: [{ personId: member.key.personId, add: [], remove: [] }] } });
    const secret = await a.ok('knowledge.contribute', { projectId: pid, scopeId, title: 'Merger terms', text: 'The merger closes in March at the agreed price.', source: { kind: 'note' }, tags: [] });
    const summary = await a.ok('knowledge.draft.create', { projectId: pid, scopeId, kind: 'summary', title: 'Board summary', text: 'The board agreed the merger timetable.', uncertainty: 'The closing date may move.', confidence: 'medium', actions: [], sources: [{ type: 'item', id: secret.itemId }] });
    await a.ok('knowledge.draft.accept', { projectId: pid, draftId: summary.draftId });
    const merger = async () => (await m.ok('knowledge.search', { projectId: pid, query: 'merger' })).results.map((r) => r.id).sort();
    await until(async () => (await merger()).length === 2, 20_000, 'the board\'s knowledge on the member');
    expect(await merger()).toEqual([secret.itemId, summary.draftId].sort());
    expect((await m.ok('knowledge.drafts', { projectId: pid })).drafts.map((d) => [d.draftId, d.status, d.uncertainty])).toEqual([[summary.draftId, 'accepted', 'The closing date may move.']]);
    await a.ok('project.submit', { projectId: pid, type: 'scope.set', payload: { scopeId, label: 'Board', restricted: true, overrides: [] } });
    await until(async () => (await merger()).length === 0, 20_000, 'the board\'s knowledge gone from the member');
    expect((await m.ok('knowledge.drafts', { projectId: pid })).drafts).toEqual([]);
    expect((await m.request('knowledge.item', { projectId: pid, itemId: secret.itemId })).ok).toBe(false);
    // the host, which holds every scope, still finds both
    expect((await a.ok('knowledge.search', { projectId: pid, query: 'merger' })).results.map((r) => r.id).sort()).toEqual([secret.itemId, summary.draftId].sort());
    expect(m.events.some((e) => e.event === 'knowledge-change')).toBe(true);
  });
});
