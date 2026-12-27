import http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { COMPUTE_HEADER } from '../../../../shared/collab/share.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot, waitFor } from '../../binding/__tests__/harness.js';
import { encodeFrame, type FrameHeader } from '../wire.js';
import { ShareTestEngine, stopAll, until } from './harness.js';

/**
 * A shared computer between two members, through a third person's PC that hosts the project (docs/SHARED-COMPUTE.md): the
 * request reaches the owner's door only with the grant, with who asks written by the owner's own engine and never by the
 * sender; another program on the guest's PC can't use the port; taking the grant away ends what runs; a restart keeps the
 * share and takes the door again.
 *
 * Caps: at most 6 libp2p nodes in this file (makes 4), 127.0.0.1 only, every engine and door closed in afterEach.
 */

const caps = new Caps(6), doors: http.Server[] = [];
afterEach(async () => { await stopAll(); for (const d of doors.splice(0)) { d.closeAllConnections(); d.close(); } }, 30_000);

async function door() {
  const got: http.IncomingMessage[] = [], open = new Set<http.ServerResponse>(), key = randomBytes(32).toString('base64url');
  const server = http.createServer((req, res) => {
    got.push(req);
    if (req.url === '/v1/slow') { open.add(res); res.on('close', () => open.delete(res)); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: one\n\n'); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ path: req.url }));
  });
  doors.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { got, open, key, port: (server.address() as AddressInfo).port };
}
const ask = (to: { port: number; key?: string }, path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${to.port}${to.key ? `/${to.key}` : ''}${path}`, { headers, signal: AbortSignal.timeout(15_000) });

describe('a computer shared with one member', () => {
  it('takes that member’s jobs through the project, and nobody else’s', { timeout: 180_000 }, async () => {
    const host = makePerson('Host'), owner = makePerson('Owner'), guest = makePerson('Guest');
    const [hostDev, ownerDev, guestDev] = await Promise.all([makeDevice(host), makeDevice(owner), makeDevice(guest)]);
    const a = await ShareTestEngine.start('sc-host', testRoot('sc-a'), caps), ownerRoot = testRoot('sc-b');
    let b = await ShareTestEngine.start('sc-owner', ownerRoot, caps);
    const c = await ShareTestEngine.start('sc-guest', testRoot('sc-c'), caps);
    for (const e of [a, b, c]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(hostDev); await b.provide(ownerDev); await c.provide(guestDev);
    const { projectId } = await a.ok('project.create', { name: 'Field station' });
    for (const e of [b, c]) {
      const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
      await e.ok('project.join', { text: inv.text });
      await waitFor(() => e.replica(projectId).state === 'connected', 20_000, `${e.name} connected`);
    }
    const d = await door(), list = async (e: ShareTestEngine) => (await e.ok('share.list', { projectId })).computes;
    const { computeId } = await b.ok('share.compute.offer', { projectId, label: 'Workstation', port: d.port, key: d.key });
    await until(async () => (await list(b)).length === 1, 10_000, 'the share on its owner’s PC');
    // the door's address and key are the owner's own: no list names them
    expect(JSON.stringify(await list(b))).not.toContain(String(d.key));

    // not named: it does not exist for them, and a frame sent all the same is refused by the host
    expect(await c.code('share.compute.open', { projectId, computeId })).toBe('not-found');
    const atGuest: string[] = [];
    c.internals.node!.onMessage('tunnel', (_p, body) => { atGuest.push(Buffer.from(body).toString('utf8')); });
    await c.lane(projectId).send(a.internals.node!.peerId as never, encodeFrame({ k: 'p.open', s: computeId, id: 'a'.repeat(16), m: 'GET', p: '/v1/about', h: [], u: false, to: b.internals.node!.peerId } as unknown as FrameHeader));
    await until(() => atGuest.some((f) => f.includes('p.reset') && f.includes('not-allowed')), 10_000, 'the host refusing it');
    expect(d.got.length).toBe(0);

    await b.ok('share.compute.grant', { projectId, computeId, personId: guest.key.personId, jobs: ['text', 'picture'] });
    await until(async () => (await list(c))[0]?.jobs.join() === 'text,picture', 10_000, 'the grant on the guest’s PC');
    expect(await list(a)).toEqual([]);
    const way = await c.ok('share.compute.open', { projectId, computeId });
    expect(await c.ok('share.compute.open', { projectId, computeId })).toEqual(way);

    // the port on the guest's PC is their Lattice Aspect's alone
    expect((await ask({ port: way.port }, '/v1/about')).status).toBe(403);
    expect((await ask({ port: way.port, key: 'x'.repeat(43) }, '/v1/about')).status).toBe(403);
    expect(d.got.length).toBe(0);

    // who asks is what the project knows, whatever the sender writes
    const r = await ask(way, '/v1/about', { 'X-Lattice-Person': host.key.personId, 'x-lattice-jobs': 'text,picture,video,shell' });
    expect([r.status, await r.json()]).toEqual([200, { path: '/v1/about' }]);
    const h = d.got[0]!.headers;
    expect([h[COMPUTE_HEADER.key], h[COMPUTE_HEADER.share], h[COMPUTE_HEADER.person], h[COMPUTE_HEADER.device], h[COMPUTE_HEADER.jobs]])
      .toEqual([d.key, computeId, guest.key.personId, c.internals.node!.peerId, 'text,picture']);
    expect(JSON.stringify([d.got[0]!.url, d.got[0]!.rawHeaders])).not.toContain(way.key);

    // taking it away ends what runs, on both sides
    const slow = await ask(way, '/v1/slow');
    await until(() => d.open.size === 1, 5_000, 'the running request');
    await b.ok('share.compute.grant', { projectId, computeId, personId: guest.key.personId, jobs: [] });
    await until(() => d.open.size === 0, 10_000, 'the running request ended at the door');
    await expect(slow.text()).rejects.toThrow();
    await until(async () => (await c.code('share.compute.open', { projectId, computeId })) === 'not-found', 10_000, 'it is gone for the guest');

    // Lattice Aspect restarts on the owner's PC: still shared, and answering again once the door is given
    await b.ok('share.compute.grant', { projectId, computeId, personId: guest.key.personId, jobs: ['video'] });
    await until(async () => (await list(c))[0]?.jobs.join() === 'video', 10_000, 'the second grant');
    await b.stop();
    b = await ShareTestEngine.start('sc-owner-2', ownerRoot, caps, { share: { orphanGraceMs: 200 } });
    await b.ok('net.configure', LOOPBACK_LAN); await b.provide(ownerDev);
    await until(async () => (await b.request('share.list', { projectId }) as { ok: boolean; computes?: unknown[] }).computes?.length === 1, 30_000, 'the share after the restart');
    const again = await c.ok('share.compute.open', { projectId, computeId });
    const off = await ask(again, '/v1/about');
    expect([off.status, (await off.json() as { code: string }).code]).toEqual([502, 'stopped']);
    const d2 = await door();
    expect((await b.ok('share.compute.attach', { projectId, computeId, port: d2.port, key: d2.key })).attached).toBe(true);
    // only the computer that shared it can take its jobs
    expect(await c.code('share.compute.attach', { projectId, computeId, port: d2.port, key: d2.key })).toBe('not-found');
    expect((await ask(again, '/v1/about')).status).toBe(200);
    expect(d2.got[0]!.headers[COMPUTE_HEADER.jobs]).toBe('video');
    expect((await b.ok('share.compute.stop', { projectId, computeId })).immediate).toBe(true);
    await until(async () => (await list(c)).length === 0, 10_000, 'the share gone');
  });
});
