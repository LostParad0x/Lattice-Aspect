import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { cryptoRandom } from '../../core/identity.js';
import { draftInvitation } from '../../session/index.js';
import { STORE_SCHEMA_VERSION } from '../../store/database.js';
import { projectPaths } from '../../store/paths.js';
import { ProjectStore } from '../../store/project-store.js';
import { ProjectRegistry } from '../registry.js';
import { newHandle, type Fetch } from '../rendezvous.js';
import { markCreating, readProjectRecord } from '../stores.js';
import { Caps, LOOPBACK_LAN, TestEngine, declare, eventsPerCommand, freePort, makeDevice, makePerson, stopAll, testRoot, waitFor } from './harness.js';

/**
 * The engine binding's fix pass (package 2D, review items 1, 4, 5, 6, 7 and 8), each with a test that failed before it:
 * - an op answered DEADLINE while it waited behind another never runs later, and create, invite, join and submit take
 *   an idempotency key (item 1);
 * - an invitation being made and published is not raced by a close: the record it published is deleted (item 6);
 * - command states are read by project, a page at a time (item 4);
 * - forgetting a project's local copy needs the person's explicit choice and never takes a hosted project with members
 *   (item 5);
 * - a creation a crash interrupted is completed or undone at the next start (item 7);
 * - a join that fails closes what it opened, a read-only store included (item 8).
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 6: one in each of the first two tests, two in each of the
 * last two), no engine process, every engine stopped in afterEach even on failure, each test limited by its timeout,
 * only 127.0.0.1 listened on, nearby discovery a stand-in that sends nothing, and the relay service a stand-in `fetch`.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

const sleep = (ms: number, signal?: AbortSignal | null) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
});
const answer = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const codeOf = (p: Promise<unknown>) => p.then((r) => ((r as { ok?: boolean }).ok ? 'answered' : (r as { code: string }).code), (e: { code?: string }) => e.code ?? 'thrown');

describe('deadlines and idempotency keys (review items 1 and 11, and item 8)', () => {
  it('an op answered DEADLINE in the queue never runs; a key returns the first result; a failed join on a read-only store lets it go', { timeout: 60_000 }, async () => {
    let lookups = 0;
    // the relay service answers a record lookup only after 1.5 s, holding the join (and the queue behind it) that long
    const slowFetch: Fetch = async (_url, init) => { lookups++; await sleep(1500, init?.signal); return answer(404, { error: 'not-found' }); };
    const root = testRoot('deadline');
    const g = await TestEngine.start('engine', root, caps, { fetch: slowFetch });
    await g.ok('net.configure', { ...LOOPBACK_LAN, rendezvous: 'http://127.0.0.1:9/' });
    const person = makePerson('Tester'), other = makePerson('Elsewhere');
    await g.provide(await makeDevice(person));
    const otherDev = await makeDevice(other);
    const projectId = `sp_${Buffer.from(cryptoRandom(16)).toString('hex')}` as SharedProjectId;
    // an invitation to a host that is nowhere, with a rendezvous handle so the join asks the (slow) relay service first
    const forged = draftInvitation({
      random: cryptoRandom, projectId, inviter: { personId: other.key.personId, deviceId: otherDev.device.deviceId },
      host: { peerId: otherDev.device.deviceId, addrs: [`/ip4/127.0.0.1/tcp/${await freePort()}/p2p/${otherDev.device.deviceId}`], rendezvous: newHandle(cryptoRandom) }, role: 'viewer', now: Date.now(),
    });

    const joining = g.request('project.join', { text: forged.text, requestKey: 'join-key-0001' }, 25_000);
    await waitFor(() => lookups === 1, 10_000, 'the record lookup');
    // queued behind the join, with a deadline that passes while it waits: answered DEADLINE, and never run afterwards
    expect(await codeOf(g.request('project.create', { name: 'Too late', requestKey: 'create-key-late' }, 300))).toBe('DEADLINE');
    expect(await joining).toMatchObject({ ok: true, projectId });
    await sleep(500);
    expect((await g.ok('project.list', {})).projects.map((p) => p.projectId)).toEqual([projectId]);
    expect(fs.readdirSync(projectPaths(root, projectId).dir.replace(/[\\/][^\\/]+$/, ''))).toEqual([projectId]);
    expect(new ProjectRegistry(root).list().map((e) => e.projectId)).toEqual([projectId]);

    // the same key again: the first result, and nothing new (no second lookup, no second attempt)
    expect(await g.ok('project.join', { text: forged.text, requestKey: 'join-key-0001' })).toMatchObject({ projectId });
    expect(lookups).toBe(1);
    // a key whose first run was refused (the deadline) may be asked again, and then it is kept
    const made = await g.ok('project.create', { name: 'Kept once', requestKey: 'create-key-late' });
    const again = await Promise.all([g.ok('project.create', { name: 'Kept once', requestKey: 'create-key-late' }), g.ok('project.create', { name: 'Kept once', requestKey: 'create-key-late' })]);
    expect(again.map((r) => r.projectId)).toEqual([made.projectId, made.projectId]);
    expect((await g.ok('project.list', {})).projects).toHaveLength(2);
    // submit and invite by key: one command, one invitation
    const body = { ...declare(made.projectId, 'Once.md'), requestKey: 'submit-key-0001' };
    const first = await g.ok('project.submit', body);
    expect(await g.ok('project.submit', body)).toEqual(first);
    expect(eventsPerCommand(g.host_(made.projectId)).get(first.commandKey)).toBe(1);
    const invited = await g.ok('project.invite', { projectId: made.projectId, role: 'viewer', internet: false, requestKey: 'invite-key-001' });
    // the text is given out once (third fix pass, item 7): the repeat learns the id and that it was shown
    expect(await g.request('project.invite', { projectId: made.projectId, role: 'viewer', internet: false, requestKey: 'invite-key-001' })).toMatchObject({ ok: false, code: 'already-shown', invitationId: invited.invitationId });
    expect(Object.keys(g.host_(made.projectId).state.invitations)).toEqual([invited.invitationId]);

    // item 8: the attempt is left, then its store is found written by a newer build; joining again fails as read-only and
    // closes the store it opened (on Windows a file still open could not be removed)
    await g.ok('project.leave', { projectId });
    const db = new DatabaseSync(projectPaths(root, projectId).db);
    db.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION + 5}`);
    db.close();
    expect(await g.request('project.join', { text: forged.text, requestKey: 'join-key-0002' })).toMatchObject({ ok: false, code: 'read-only' });
    expect(g.internals.runtimes.has(projectId)).toBe(false);
    expect(() => fs.rmSync(projectPaths(root, projectId).dir, { recursive: true })).not.toThrow();
  });
});

describe('an invitation and a close at once (review item 6), and command states by page (item 4)', () => {
  it('a close waits for the invitation being published and deletes its record; a host\'s commands read a page at a time', { timeout: 60_000 }, async () => {
    // the relay service's stand-in: a record is stored when its PUT lands (after 800 ms), and gone when a DELETE lands
    const puts: string[] = [], deletes: string[] = [], stored = new Set<string>();
    const service: Fetch = async (url, init) => {
      const handle = String(url).split('/').pop()!;
      if (init?.method === 'PUT') { puts.push(handle); await sleep(800, init.signal); stored.add(handle); return answer(201, { expiresAt: new Date(Date.now() + 3_600_000).toISOString() }); }
      if (init?.method === 'DELETE') { deletes.push(handle); stored.delete(handle); return answer(204, null); }
      return answer(404, { error: 'not-found' });
    };
    const h = await TestEngine.start('host', testRoot('race'), caps, { fetch: service });
    await h.ok('net.configure', { ...LOOPBACK_LAN, rendezvous: 'http://127.0.0.1:9/', grant: 'stand-in-grant-0001' });
    await h.provide(await makeDevice(makePerson('Host')));
    // a second project keeps the node and the identity while the first is closed and opened again
    await h.ok('project.create', { name: 'Keeps the node' });
    const { projectId } = await h.ok('project.create', { name: 'Raced' });

    const inviting = h.request('project.invite', { projectId, role: 'viewer', internet: true });
    await waitFor(() => puts.length === 1, 5_000, 'the record being published');
    const closing = h.request('project.close', { projectId });
    const [invited, closed] = await Promise.all([inviting, closing]);
    expect(invited).toMatchObject({ ok: true, rendezvous: true });
    expect(closed).toMatchObject({ ok: true, closed: true });
    // the record published for the invitation was deleted by the close, after it landed: nothing is left at the service
    await sleep(1_000);
    expect(deletes).toEqual(puts);
    expect([...stored]).toEqual([]);

    // cancelling: total, the record deleted with it
    await h.ok('project.open', { projectId });
    const second = await h.ok('project.invite', { projectId, role: 'viewer', internet: true });
    expect(await h.ok('project.invite.cancel', { projectId, invitationId: second.invitationId })).toMatchObject({ cancelled: true });
    expect(deletes).toEqual(puts);
    expect(puts).toHaveLength(2);
    expect([...stored]).toEqual([]);

    // item 4: the host's own commands, oldest first, a page at a time, none lost and none twice
    const keys: string[] = [];
    for (let i = 0; i < 5; i++) keys.push((await h.ok('project.submit', declare(projectId, `n${i}.md`))).commandKey);
    const read: string[] = [];
    let after: number | undefined;
    for (let page = 0; page < 5; page++) {
      const got = await h.ok('project.commands', { projectId, limit: 2, ...(after !== undefined ? { after } : {}) });
      read.push(...got.commands.map((c) => c.commandKey));
      expect(got.commands.every((c) => c.durability === 'accepted')).toBe(true);
      if (got.next === null) break;
      after = got.next;
    }
    expect(read).toEqual(keys);
  });
});

describe('forgetting a project\'s local copy (review item 5), and a replica\'s commands by page (item 4)', () => {
  it('needs the id repeated, never takes a hosted project with members, and removes the copy and its record', { timeout: 90_000 }, async () => {
    const rootA = testRoot('forget-a'), rootB = testRoot('forget-b');
    const a = await TestEngine.start('host', rootA, caps), b = await TestEngine.start('guest', rootB, caps);
    for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(await makeDevice(makePerson('Owner')));
    await b.provide(await makeDevice(makePerson('Guest')));
    const { projectId } = await a.ok('project.create', { name: 'Shared' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: inv.text });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'the guest joined');
    const sent: string[] = [];
    for (let i = 0; i < 3; i++) sent.push((await b.ok('project.submit', declare(projectId, `g${i}.md`))).commandKey);
    await waitFor(() => sent.every((k) => b.replica(projectId).commands.find((x) => x.key === k)?.durability === 'accepted'), 15_000, 'the guest\'s commands accepted');
    const pages: string[][] = [];
    let after: number | undefined;
    for (let page = 0; page < 6; page++) {
      const got = await b.ok('project.commands', { projectId, limit: 2, ...(after !== undefined ? { after } : {}) });
      pages.push(got.commands.map((c) => c.commandKey));
      if (got.next === null) break;
      after = got.next;
    }
    const all = pages.flat();
    expect(new Set(all).size).toBe(all.length);
    expect(all.filter((k) => sent.includes(k))).toEqual(sent);

    // the person's explicit choice: the id repeated; anything else changes nothing
    expect(await a.request('project.forget', { projectId, confirm: `sp_${'0'.repeat(32)}` as SharedProjectId })).toMatchObject({ ok: false, code: 'confirm-required' });
    // a hosted project with another member is the record of the project for them all: never removed here
    expect(await a.request('project.forget', { projectId, confirm: projectId })).toMatchObject({ ok: false, code: 'has-members' });
    expect(fs.existsSync(projectPaths(rootA, projectId).dir)).toBe(true);
    // the guest removes its own copy: closed, its folder and its record gone, and nothing left listening for it
    expect(await b.ok('project.forget', { projectId, confirm: projectId })).toMatchObject({ forgotten: true });
    expect(fs.existsSync(projectPaths(rootB, projectId).dir)).toBe(false);
    expect((await b.ok('project.list', {})).projects).toEqual([]);
    expect(await b.ok('net.status', {})).toMatchObject({ mode: 'off', listen: [] });
    expect(await b.request('project.forget', { projectId, confirm: projectId })).toMatchObject({ ok: false, code: 'not-found' });
    // a hosted project no one else holds can be removed
    const alone = await a.ok('project.create', { name: 'Alone' });
    expect(await a.ok('project.forget', { projectId: alone.projectId, confirm: alone.projectId })).toMatchObject({ forgotten: true });
    expect(fs.existsSync(projectPaths(rootA, alone.projectId).dir)).toBe(false);
    expect((await a.ok('project.list', {})).projects.map((p) => p.projectId)).toEqual([projectId]);
  });
});

describe('a creation a crash interrupted (review item 7)', () => {
  it('is completed at the next start when its first command reached the log, and undone when it did not', { timeout: 60_000 }, async () => {
    const root = testRoot('creation');
    const device = await makeDevice(makePerson('Owner'));
    const e1 = await TestEngine.start('engine', root, caps);
    await e1.ok('net.configure', LOOPBACK_LAN);
    await e1.provide(device);
    const { projectId } = await e1.ok('project.create', { name: 'Half made' });
    await e1.stop();
    // what a crash after the first command but before the rest leaves: the intent, the mark, the log, no record
    let store = await ProjectStore.open(root, projectId);
    markCreating(store, Date.now());
    store.keyValue.delete('binding.project');
    store.close();
    const registry = new ProjectRegistry(root);
    registry.put({ projectId, role: 'host', active: false, creating: true });
    // and a crash before the first command: the intent and an empty store
    const empty = `sp_${Buffer.from(cryptoRandom(16)).toString('hex')}`;
    registry.put({ projectId: empty, role: 'host', active: false, creating: true });
    store = await ProjectStore.open(root, empty);
    store.close();

    const e2 = await TestEngine.start('engine again', root, caps);
    await waitFor(() => e2.events.some((e) => e.event === 'identity-needed' && e.projects === 1), 5_000, 'the completed project to reopen');
    expect(new ProjectRegistry(root).list()).toEqual([{ projectId, role: 'host', active: true, ended: null }]);
    expect(fs.existsSync(projectPaths(root, empty).dir)).toBe(false);
    store = await ProjectStore.open(root, projectId);
    expect(readProjectRecord(store)).toMatchObject({ role: 'host', deviceId: device.device.deviceId });
    expect(store.keyValue.get('binding.creating')).toBeNull();
    store.close();
    await e2.ok('net.configure', LOOPBACK_LAN);
    await e2.provide(device);
    expect((await e2.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId, open: true, state: 'hosting' })]);
    expect(e2.host_(projectId).state.name).toBe('Half made');
  });
});
