import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { cryptoRandom } from '../../core/identity.js';
import type { CopyItem, OutboxEntry, ReplicaMeta } from '../../session/index.js';
import { STORE_SCHEMA_VERSION } from '../../store/database.js';
import { projectPaths } from '../../store/paths.js';
import { ProjectStore } from '../../store/project-store.js';
import { EventQueue } from '../events.js';
import { ProjectMux } from '../mux.js';
import { CLOSE_REASON_MAX, FrameType, HEADER_BYTES, decodeProjectFrame, encodeClose, encodeProjectFrame } from '../frames.js';
import { ProjectRegistry, REGISTRY_FILE } from '../registry.js';
import { checkRendezvousUrl, deleteRecord, getRecord, isHandle, newHandle, openRecord, putRecord, sealRecord } from '../rendezvous.js';
import { SqliteHostMetaStore, SqliteReplicaStore, readProjectRecord, writeProjectRecord } from '../stores.js';
import { testRoot } from './harness.js';

/**
 * The engine binding's pure parts (package 2D): the project frame header, the stores on package 1C's database, the list
 * of projects to reopen, the sealed rendezvous record and the event queue. No network, no process; temporary folders.
 */

const PID = `sp_${'a'.repeat(32)}`;
const opened: ProjectStore[] = [];
afterEach(() => { for (const s of opened.splice(0)) s.close(); });
const store = async (root: string, id = PID) => { const s = await ProjectStore.open(root, id); opened.push(s); return s; };

describe('the project frame header', () => {
  it('round-trips each type, refuses anything not in its exact shape, and never throws', () => {
    const body = new TextEncoder().encode('{"t":"hello"}');
    const data = encodeProjectFrame(FrameType.data, PID, body);
    expect(data.byteLength).toBe(HEADER_BYTES + body.byteLength);
    expect(decodeProjectFrame(data)).toMatchObject({ ok: true, type: FrameType.data, projectId: PID });
    expect(new TextDecoder().decode((decodeProjectFrame(data) as { body: Uint8Array }).body)).toBe('{"t":"hello"}');
    expect(decodeProjectFrame(encodeProjectFrame(FrameType.open, PID))).toMatchObject({ ok: true, type: FrameType.open, projectId: PID });
    expect(decodeProjectFrame(encodeClose(PID, 'Not Open!'))).toMatchObject({ ok: true, type: FrameType.close, reason: 'not-open-' });
    expect(decodeProjectFrame(encodeClose(PID, 'x'.repeat(200)))).toMatchObject({ ok: true, reason: 'x'.repeat(CLOSE_REASON_MAX) });
    expect(() => encodeProjectFrame(FrameType.data, 'sp_short')).toThrow();
    expect(() => encodeProjectFrame(FrameType.open, PID, body)).toThrow();
    // hostile input: short, wrong version, unknown type, an open with a body, a close with a long or strange reason
    const bad = (mutate: (b: Uint8Array) => Uint8Array) => decodeProjectFrame(mutate(new Uint8Array(encodeClose(PID, 'closed'))));
    expect(decodeProjectFrame(new Uint8Array(5))).toMatchObject({ ok: false, reason: 'short' });
    expect(bad((b) => { b[0] = 2; return b; })).toMatchObject({ ok: false, reason: 'version' });
    expect(bad((b) => { b[1] = 9; return b; })).toMatchObject({ ok: false, reason: 'type' });
    expect(decodeProjectFrame(new Uint8Array([...encodeProjectFrame(FrameType.open, PID), 1]))).toMatchObject({ ok: false, reason: 'body' });
    expect(decodeProjectFrame(new Uint8Array([...encodeProjectFrame(FrameType.close, PID), ...new Array(49).fill(97)]))).toMatchObject({ ok: false, reason: 'reason' });
    expect(decodeProjectFrame(new Uint8Array([...encodeProjectFrame(FrameType.close, PID), 0xff, 0xfe]))).toMatchObject({ ok: false, reason: 'reason' });
    for (let i = 0; i < 500; i++) {
      const random = cryptoRandom(Math.floor(Math.random() * 40));
      expect(() => decodeProjectFrame(random)).not.toThrow();
    }
  });
});

const meta = (over: Partial<ReplicaMeta> = {}): ReplicaMeta => ({ projectId: PID as never, host: { peerId: '12D3KooWQ', addrs: [], rendezvous: null }, authority: null, basis: 0, cursor: null, joined: false, invitation: null, ended: null, ...over } as ReplicaMeta);
const item = (n: number): CopyItem => ({ k: 'withdrawn', pos: n, target: { type: 'resource', id: `r${n}` }, cursor: `s2.cursor${n}` } as CopyItem);
const entry = (n: number, durability: OutboxEntry['durability']): OutboxEntry => ({
  key: `12D3KooWdevice/c${n}`, hash: 'h', seq: n, commandId: `c${n}`, type: 'resource.declare', target: { type: 'resource', id: `r${n}` }, createdAt: n,
  command: 'Y29tbWFuZA', signature: 'c2ln', durability, attempts: 0, reason: null, revision: null, payload: { n }, retryAt: 0,
});

describe('the stores on package 1C\'s database', () => {
  it('a replica store keeps meta, copy, cursor and outbox across a reopen, each write whole, and forgets an attempt that never joined', async () => {
    const root = testRoot('stores');
    let s = await store(root);
    let r = new SqliteReplicaStore(s);
    expect(r.load()).toEqual({ meta: null, snapshot: null, items: [], carried: [], outbox: [] });
    r.saveMeta(meta());
    r.replaceCopy({ projectId: PID } as never, 's2.first', [item(0)]);
    r.appendItems([item(1), item(2)], 's2.after2');
    r.appendItems([item(3)], 's2.after3');
    r.putCommand(entry(2, 'local'));
    r.putCommand(entry(1, 'sent'));
    r.putCommand({ ...entry(1, 'accepted'), command: null, signature: null });
    r.putCommand(entry(3, 'queued'));
    r.putCommand(entry(4, 'reconcile'));
    r.deleteCommand(entry(3, 'queued').key);
    s.close();
    s = await store(root);
    r = new SqliteReplicaStore(s);
    const loaded = r.load();
    expect(loaded.meta?.cursor).toBe('s2.after3');
    expect(loaded.snapshot).toEqual({ projectId: PID });
    expect(loaded.items.map((i) => i.pos)).toEqual([1, 2, 3]);
    expect(loaded.carried.map((i) => i.pos)).toEqual([0]);
    expect(loaded.outbox.map((e) => [e.seq, e.durability])).toEqual([[1, 'accepted'], [2, 'local'], [4, 'reconcile']]);
    // 1C's own view of the same rows stays sensible: only the not-yet-answered command counts as pending
    expect(s.status().pendingOutbox).toBe(1);
    // a new snapshot clears the items after the old one, in the same write as the cursor
    r.replaceCopy({ projectId: PID, name: 'v2' } as never, 's2.second');
    expect(r.load().items).toEqual([]);
    expect(r.load().meta?.cursor).toBe('s2.second');
    // an attempt the host never accepted can be forgotten; an accepted one cannot
    expect(r.accepted('invitation')).toBe(false);
    expect(r.resetUnaccepted('invitation')).toBe(true);
    expect(r.load()).toEqual({ meta: null, snapshot: null, items: [], carried: [], outbox: [] });
    r.saveMeta(meta({ joined: true }));
    expect(r.accepted('invitation')).toBe(true);
    expect(r.resetUnaccepted('invitation')).toBe(false);
    expect(r.load().meta?.joined).toBe(true);
    // review item 5: another device of a member is marked joined by its session before any host answered; only a copy the
    // host sent counts as accepted, so the attempt can still give way to a corrected one
    expect(r.accepted('project')).toBe(false);
    expect(r.resetUnaccepted('project')).toBe(true);
    r.saveMeta(meta({ joined: true }));
    r.replaceCopy({ projectId: PID } as never, 's2.third');
    expect(r.accepted('project')).toBe(true);
    expect(r.resetUnaccepted('project')).toBe(false);
  });

  it('1C\'s replica rows and documents: each write one transaction, bounded, refused whole on a store a newer build wrote (misfit E)', async () => {
    const root = testRoot('replica-rows');
    const s = await store(root);
    const r = new SqliteReplicaStore(s);
    r.saveMeta(meta());
    r.putCommand(entry(1, 'local'));
    // bounded: a body past the row limit is refused and nothing of it is kept
    expect(() => r.putCommand({ ...entry(2, 'local'), payload: 'x'.repeat(1024 * 1024) })).toThrow(expect.objectContaining({ code: 'too-large' }));
    expect(r.load().outbox.map((e) => e.seq)).toEqual([1]);
    // documents beside the project: only names under a part's own prefix, never the replica's rows or the store's own
    s.keyValue.set('binding.note', 'kept');
    for (const name of ['replica.meta', 'dedupFloor', 'Binding.note', 'binding.', '../x']) expect(() => s.keyValue.set(name, 'x'), name).toThrow(expect.objectContaining({ code: 'bad-id' }));
    s.close();
    opened.splice(opened.indexOf(s), 1);
    const file = projectPaths(root, PID).db;
    const raw = new DatabaseSync(file);
    raw.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION + 5}`);
    raw.close();
    const before = fs.readFileSync(file);
    const ro = await store(root);
    expect(ro.readOnly).toBe(true);
    const rr = new SqliteReplicaStore(ro);
    expect(rr.load().outbox.map((e) => e.seq)).toEqual([1]);
    expect(ro.keyValue.get('binding.note')).toBe('kept');
    const refusedReadOnly = expect.objectContaining({ code: 'read-only' });
    expect(() => rr.saveMeta(meta({ joined: true }))).toThrow(refusedReadOnly);
    expect(() => rr.putCommand(entry(3, 'local'))).toThrow(refusedReadOnly);
    expect(() => rr.deleteCommand(entry(1, 'local').key)).toThrow(refusedReadOnly);
    expect(() => rr.appendItems([item(9)], 's2.x')).toThrow(refusedReadOnly);
    expect(() => rr.replaceCopy({ projectId: PID } as never, 's2.y')).toThrow(refusedReadOnly);
    expect(() => rr.resetUnaccepted('invitation')).toThrow(refusedReadOnly);
    expect(() => ro.keyValue.set('binding.note', 'changed')).toThrow(refusedReadOnly);
    ro.close();
    opened.splice(opened.indexOf(ro), 1);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it('a host\'s generation schedule and the binding record survive a reopen; a record for another project is not read', async () => {
    const root = testRoot('host-meta');
    let s = await store(root);
    new SqliteHostMetaStore(s).save({ lastAdvanceAt: 12345, publicSinceAdvance: true });
    writeProjectRecord(s, { v: 1, projectId: PID, role: 'host', deviceId: '12D3KooWdevice', label: 'Plan', addedAt: 1 });
    s.close();
    s = await store(root);
    expect(new SqliteHostMetaStore(s).load()).toEqual({ lastAdvanceAt: 12345, publicSinceAdvance: true });
    expect(readProjectRecord(s)).toMatchObject({ role: 'host', deviceId: '12D3KooWdevice', label: 'Plan' });
    s.database.db.prepare("UPDATE meta SET value = ? WHERE key = 'binding.project'").run(JSON.stringify({ v: 1, projectId: `sp_${'b'.repeat(32)}`, role: 'host', deviceId: 'x', label: null, addedAt: 1 }));
    expect(readProjectRecord(s)).toBeNull();
  });

  it('the list of projects to reopen is written whole, read back, and a damaged or foreign file is read as empty', () => {
    const root = testRoot('registry');
    const reg = new ProjectRegistry(root);
    expect(reg.list()).toEqual([]);
    reg.put({ projectId: PID, role: 'host', active: true });
    reg.put({ projectId: `sp_${'b'.repeat(32)}`, role: 'replica', active: true });
    reg.setActive(PID, false);
    const again = new ProjectRegistry(root);
    expect(again.list()).toEqual([{ projectId: `sp_${'b'.repeat(32)}`, role: 'replica', active: true, ended: null }, { projectId: PID, role: 'host', active: false, ended: null }]);
    // an ended replica is kept with its reason and never reopened; a creation in progress is never reopened either
    const C = `sp_${'c'.repeat(32)}`;
    again.setEnded(`sp_${'b'.repeat(32)}`, { state: 'invitation-used', code: 'invitation-used', at: 5 });
    again.put({ projectId: C, role: 'host', active: true, creating: true });
    expect(new ProjectRegistry(root).list()).toEqual([
      { projectId: PID, role: 'host', active: false, ended: null },
      { projectId: `sp_${'b'.repeat(32)}`, role: 'replica', active: false, ended: { state: 'invitation-used', code: 'invitation-used', at: 5 } },
      { projectId: C, role: 'host', active: false, ended: null, creating: true },
    ]);
    // second fix pass, item 7: an ended entry stays ended (the binding refuses to open it); a new join replaces it whole
    again.setActive(`sp_${'b'.repeat(32)}`, true);
    expect(new ProjectRegistry(root).get(`sp_${'b'.repeat(32)}`)).toMatchObject({ active: false, ended: { state: 'invitation-used' } });
    // item 3: an entry being forgotten is never made active, and reads back as such
    again.markForgetting(PID);
    again.setActive(PID, true);
    expect(new ProjectRegistry(root).get(PID)).toEqual({ projectId: PID, role: 'host', active: false, ended: null, forgetting: true });
    again.remove(C);
    expect(new ProjectRegistry(root).get(C)).toBeUndefined();
    expect(fs.readdirSync(path.dirname(path.join(root, REGISTRY_FILE))).filter((f) => f.includes('.tmp-'))).toEqual([]);
    fs.writeFileSync(path.join(root, REGISTRY_FILE), '{"version":1,"projects":[{"projectId":"../x","role":"host","active":true},{"projectId":"sp_c","role":"host"}]');
    expect(new ProjectRegistry(root).list()).toEqual([]);
    fs.writeFileSync(path.join(root, REGISTRY_FILE), JSON.stringify({ version: 1, projects: [{ projectId: '../../etc', role: 'host', active: true }, { projectId: PID, role: 'guest', active: true }] }));
    expect(new ProjectRegistry(root).list()).toEqual([]);
  });
});

describe('the rendezvous record and its service address', () => {
  it('seals with the invitation secret: opens only with it and only for its own project, invitation and handle', () => {
    const handle = newHandle(cryptoRandom);
    expect(isHandle(handle)).toBe(true);
    const secret = Buffer.from(cryptoRandom(32)).toString('base64url');
    const ids = { projectId: PID, invitationId: 'inv_1', handle };
    const record = { v: 1 as const, peerId: '12D3KooWJWoaqZhDaoEFshF7Rh1bpY9ohihFhzcW6d69Lr2NASuq', addrs: ['/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWJWoaqZhDaoEFshF7Rh1bpY9ohihFhzcW6d69Lr2NASuq'], at: 1 };
    const blob = sealRecord({ ...ids, secret, random: cryptoRandom }, record);
    expect(Buffer.from(blob, 'base64url').includes(Buffer.from('127.0.0.1'))).toBe(false);
    expect(openRecord({ ...ids, secret }, blob)).toEqual(record);
    expect(openRecord({ ...ids, secret: secret.slice(1) + 'A' }, blob)).toBeNull();
    expect(openRecord({ ...ids, invitationId: 'inv_2', secret }, blob)).toBeNull();
    expect(openRecord({ ...ids, handle: newHandle(cryptoRandom), secret }, blob)).toBeNull();
    expect(openRecord({ ...ids, projectId: `sp_${'b'.repeat(32)}`, secret }, blob)).toBeNull();
    const flipped = Buffer.from(blob, 'base64url');
    flipped[20] = flipped[20]! ^ 1;
    expect(openRecord({ ...ids, secret }, flipped.toString('base64url'))).toBeNull();
    expect(openRecord({ ...ids, secret }, 'garbage')).toBeNull();
    // two seals of the same record differ (fresh nonce)
    expect(sealRecord({ ...ids, secret, random: cryptoRandom }, record)).not.toBe(blob);
  });

  it('talks only https, or plain http to this machine, and refuses addresses carrying credentials or queries', () => {
    expect(checkRendezvousUrl('https://relay.sample-host.example/')).toMatchObject({ ok: true });
    expect(checkRendezvousUrl('http://127.0.0.1:8080')).toMatchObject({ ok: true });
    expect(checkRendezvousUrl('http://[::1]:8080')).toMatchObject({ ok: true });
    // review item 10: plain http only to the two loopback literals; a name is resolved elsewhere and may not be this machine
    for (const host of ['localhost', 'LOCALHOST', 'localhost.', '127.0.0.2', '0.0.0.0', '[::ffff:127.0.0.1]', 'relay.localhost']) expect(checkRendezvousUrl(`http://${host}:8080`), host).toMatchObject({ ok: false });
    expect(checkRendezvousUrl('http://relay.sample-host.example/')).toMatchObject({ ok: false });
    expect(checkRendezvousUrl('https://user:pw@relay.sample-host.example/')).toMatchObject({ ok: false });
    expect(checkRendezvousUrl('https://relay.sample-host.example/?grant=x')).toMatchObject({ ok: false });
    expect(checkRendezvousUrl('ftp://relay.sample-host.example/')).toMatchObject({ ok: false });
    expect(checkRendezvousUrl('not a url')).toMatchObject({ ok: false });
  });

  it('never follows a redirect: the service\'s own answer is the answer', async () => {
    let followed = 0;
    const servers: http.Server[] = [];
    const listen = (handler: http.RequestListener) => new Promise<number>((resolve) => {
      const server = http.createServer(handler);
      servers.push(server);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
    });
    try {
      const target = await listen((_q, res) => { followed++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"blob":"AAAA","expiresAt":"2030-01-01T00:00:00Z"}'); });
      const moved = await listen((q, res) => { res.writeHead(307, { location: `http://127.0.0.1:${target}${q.url}` }); res.end(); });
      const base = new URL(`http://127.0.0.1:${moved}/`), handle = newHandle(cryptoRandom);
      expect(await getRecord({ base }, handle)).toEqual({ ok: false, code: 'unreachable' });
      expect(await putRecord({ base, grant: 'test-grant' }, handle, 'AAAA', 60)).toEqual({ ok: false, code: 'unreachable' });
      expect(await deleteRecord({ base, grant: 'test-grant' }, handle)).toEqual({ ok: false, code: 'unreachable' });
      expect(followed).toBe(0);
    } finally {
      await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    }
  });
});

describe('the event queue', () => {
  it('coalesces by key (latest wins), sends urgent events at once, and drops the oldest past its bound', async () => {
    const out: Array<Record<string, unknown>> = [];
    const q = new EventQueue({ emit: (e) => out.push(e as never) }, 10, 3);
    for (let i = 0; i < 5; i++) q.push('cmd:x', { event: 'collab-error', code: `c${i}`, message: 'm', projectId: null });
    q.now({ event: 'collab-error', code: 'urgent', message: 'm', projectId: null });
    expect(out.map((e) => e.code)).toEqual(['urgent']);
    await new Promise((r) => setTimeout(r, 40));
    expect(out.map((e) => e.code)).toEqual(['urgent', 'c4']);
    for (let i = 0; i < 6; i++) q.push(`k${i}`, { event: 'collab-error', code: `k${i}`, message: 'm', projectId: null });
    q.flush();
    expect(out.slice(2).map((e) => e.code)).toEqual(['k3', 'k4', 'k5']);
    expect(q.dropped).toBe(3);
    q.close();
    q.push('late', { event: 'collab-error', code: 'late', message: 'm', projectId: null });
    q.flush();
    expect(out.some((e) => e.code === 'late')).toBe(false);
  });

  it('never drops a final state silently: steps go first, and a final one dropped is said with the count (review item 4)', () => {
    const out: Array<Record<string, unknown>> = [];
    const q = new EventQueue({ emit: (e) => out.push(e as never) }, 1000, 3);
    const ev = (code: string) => ({ event: 'collab-error' as const, code, message: 'm', projectId: null });
    // two final states, then steps: past the bound, the oldest step goes, never a final state while a step is there
    q.push('cmd:a', ev('a-accepted'), true);
    q.push('cmd:b', ev('b-accepted'), true);
    for (let i = 0; i < 4; i++) q.push(`peer:${i}`, ev(`step-${i}`));
    q.flush();
    expect(out.map((e) => e.code)).toEqual(['a-accepted', 'b-accepted', 'step-3']);
    expect([q.dropped, q.droppedFinal]).toEqual([3, 0]);
    // a newer state of the same command replaces its older one (coalescing per command), which is not a drop
    q.push('cmd:c', ev('c-sent'));
    q.push('cmd:c', ev('c-accepted'), true);
    q.flush();
    expect(out.slice(3).map((e) => e.code)).toEqual(['c-accepted']);
    // only final states waiting: one must go, and the next flush starts by saying so, so the page reads the states again
    out.length = 0;
    for (const k of ['d', 'e', 'f', 'g']) q.push(`cmd:${k}`, ev(`${k}-accepted`), true);
    q.flush();
    expect(out.map((e) => e.code)).toEqual(['events-dropped', 'e-accepted', 'f-accepted', 'g-accepted']);
    expect(out[0]!.message).toMatch(/^1 final state/);
    expect(q.droppedFinal).toBe(1);
    q.close();
  });
});

describe('a peer the node closed for misbehaving (the network layer\'s second fix pass)', () => {
  it('is refused at the gate and not dialled again for a while: 2A\'s terminal `misbehaving` is a peer gone', async () => {
    // a stand-in for the one node: only what the multiplexer subscribes to, so a state event can be sent by hand
    const listeners: Array<(e: unknown) => void> = [];
    const node = {
      peerId: '12D3KooWself', onMessage: () => () => undefined, onRequest: () => () => undefined,
      on: (event: string, fn: (e: unknown) => void) => { if (event === 'state') listeners.push(fn); return () => undefined; },
      peer: () => undefined, connect: async () => { throw new Error('dialled a peer that is refused'); },
    } as unknown as ConstructorParameters<typeof ProjectMux>[0]['node'];
    const mux = new ProjectMux({ node });
    const transport = mux.attach(`sp_${'a'.repeat(32)}`, { acceptsOpen: false, admits: () => true });
    const peer = '12D3KooWpeer';
    expect(mux.allow(peer)).toBe(true);
    for (const fn of listeners) fn({ peer, state: 'closed', previous: 'connected-direct', reason: 'misbehaving' });
    expect(mux.banned(peer)).toBe(true);
    expect(mux.allow(peer)).toBe(false);
    expect(mux.counters.bans).toBe(1);
    // the replica's next dial is refused here (`denied`), so it waits out its own growing backoff instead of redialling
    await expect(transport.connect!(peer as never, ['/ip4/127.0.0.1/tcp/9'])).rejects.toMatchObject({ code: 'denied' });
    // another reason (the connection lost) is not a ban
    for (const fn of listeners) fn({ peer: '12D3KooWother', state: 'closed', previous: 'connected-direct', reason: 'connection-lost' });
    expect(mux.banned('12D3KooWother')).toBe(false);
    mux.close();
  });
});
