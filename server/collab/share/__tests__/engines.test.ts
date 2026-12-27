import http from 'node:http';
import type net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { CollabEvent } from '../../../../shared/collab/ipc.js';
import { SHARE_LIMITS } from '../../../../shared/collab/share.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot, waitFor } from '../../binding/__tests__/harness.js';
import { encodeFrame, type FrameHeader } from '../wire.js';
import { ShareTestEngine, stopAll, until } from './harness.js';

/**
 * Offered terminals and previews on two real in-process engines over loopback (package 6B). The owner's engine hosts the
 * project and runs a terminal (fed through the share ops exactly as the service feeds them); the guest's engine watches
 * and types. Output reaches a viewer with the read grant and not one without, even when it asks frame by frame; input is
 * refused without the input grant and taken, attributed, with it; reclaim cuts input at once; revoking ends the stream; a
 * flood of output stays bounded and a command still gets through; stop and stop-sharing end the stream and the viewer
 * is told. Then a preview the guest's engine runs, viewed from the host's: only with the grant, only the registered
 * endpoint, and its streams close when sharing stops.
 *
 * Caps: at most 6 libp2p nodes in this file (makes 4), no engine process, every engine stopped in afterEach even on
 * failure, every test limited by its timeout, 127.0.0.1 only, no multicast (nearby is a stand-in that sends nothing).
 */

const caps = new Caps(6);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.allSettled(closers.splice(0).map((c) => c())); await stopAll(); }, 30_000);

const inputs = (e: ShareTestEngine) => e.events.filter((x): x is Extract<CollabEvent, { event: 'share-terminal-input' }> => x.event === 'share-terminal-input');

async function pair(name: string) {
  const owner = makePerson('Owner'), guest = makePerson('Guest');
  const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest);
  const a = await ShareTestEngine.start(`${name}-host`, testRoot(`${name}-a`), caps);
  const b = await ShareTestEngine.start(`${name}-guest`, testRoot(`${name}-b`), caps);
  for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
  await a.provide(ownerDev);
  await b.provide(guestDev);
  const { projectId } = await a.ok('project.create', { name: 'Harbour site' });
  const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
  await b.ok('project.join', { text: inv.text });
  await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'guest connected');
  return { a, b, projectId, owner, guest, ownerDev, guestDev };
}

describe('an offered terminal on two engines', () => {
  it('watching and typing need their own grants; reclaim, revoke, a flood, stop and stop-sharing', { timeout: 180_000 }, async () => {
    const { a, b, projectId, guest, guestDev } = await pair('term');
    const aPeer = a.internals.node!.peerId;
    // every frame the guest's engine receives on the tunnel lane, decoded enough to tell output from anything else
    const seenByGuest: string[] = [];
    b.internals.node!.onMessage('tunnel', (_peer, body) => { seenByGuest.push(Buffer.from(body).toString('utf8')); });

    const { terminalId } = await a.ok('share.terminal.offer', { projectId, label: 'Build shell', requestKey: 'offer-term-1' });
    // the same request key names the same share
    expect((await a.ok('share.terminal.offer', { projectId, label: 'Build shell', requestKey: 'offer-term-1' })).terminalId).toBe(terminalId);
    await a.ok('share.terminal.feed', { projectId, terminalId, kind: 'out', data: 'PS> secret-first-line\r\n' });

    // without a grant the guest does not see it, cannot watch it, and asking frame by frame gets nothing of its output
    expect((await b.ok('share.list', { projectId })).terminals).toEqual([]);
    expect(await b.code('share.terminal.watch', { projectId, terminalId, on: true })).toBe('not-found');
    await b.lane(projectId).send(aPeer as never, encodeFrame({ k: 't.watch', s: terminalId } as FrameHeader));
    await b.lane(projectId).send(aPeer as never, encodeFrame({ k: 't.repaint', s: terminalId } as FrameHeader));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(seenByGuest.join('\n')).not.toContain('secret-first-line');

    // The owner grants watching: the guest watches and the output reaches it, first as a paint then as it comes
    expect((await a.ok('share.terminal.grant', { projectId, terminalId, personId: guest.key.personId, access: 'read' })).durability).toBe('accepted');
    await until(async () => (await b.ok('share.list', { projectId })).terminals.length === 1, 10_000, 'the guest sees the terminal');
    const listed = (await b.ok('share.list', { projectId })).terminals[0]!;
    expect([listed.mine, listed.grants, listed.label, listed.deviceId]).toEqual(['read', [], 'Build shell', aPeer]);
    await b.ok('share.terminal.watch', { projectId, terminalId, on: true });
    await until(async () => (await b.ok('share.terminal.read', { projectId, terminalId })).watch?.status === 'live', 10_000, 'the watch live');
    await a.ok('share.terminal.feed', { projectId, terminalId, kind: 'out', data: 'second line\r\n' });
    await until(async () => (await b.ok('share.terminal.read', { projectId, terminalId })).data.includes('second line'), 10_000, 'output on the guest');
    const r1 = await b.ok('share.terminal.read', { projectId, terminalId });
    expect(r1.data).toBe('PS> secret-first-line\r\nsecond line\r\n');
    // reading after an offset gives only what came since
    await a.ok('share.terminal.feed', { projectId, terminalId, kind: 'out', data: 'third' });
    await until(async () => (await b.ok('share.terminal.read', { projectId, terminalId, after: r1.offset })).data === 'third', 10_000, 'only the new output');

    // input: refused without the input grant, by the op and by the engine that runs it when sent frame by frame
    expect(await b.code('share.terminal.input', { projectId, terminalId, data: 'whoami\r' })).toBe('not-allowed');
    await b.lane(projectId).send(aPeer as never, encodeFrame({ k: 't.input', s: terminalId, d: 'whoami\r' } as FrameHeader));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(inputs(a)).toEqual([]);
    // with the input grant it still needs input control; taken, the input is taken and attributed to its sender
    await a.ok('share.terminal.grant', { projectId, terminalId, personId: guest.key.personId, access: 'input' });
    await until(async () => (await b.ok('share.list', { projectId })).terminals[0]?.mine === 'input', 10_000, 'the input grant on the guest');
    expect(await b.code('share.terminal.input', { projectId, terminalId, data: 'whoami\r' })).toBe('not-allowed');
    expect((await b.ok('share.terminal.control', { projectId, terminalId, take: true })).durability).not.toBe('rejected');
    await until(async () => (await b.ok('share.list', { projectId })).terminals[0]?.holder === guest.key.personId, 10_000, 'input control on the guest');
    await b.ok('share.terminal.input', { projectId, terminalId, data: 'whoami\r' });
    await waitFor(() => inputs(a).length === 1, 10_000, 'the input on the owner');
    expect(inputs(a)[0]).toMatchObject({ projectId, terminalId, data: 'whoami\r', personId: guest.key.personId, deviceId: guestDev.device.deviceId });
    expect((await a.ok('share.terminal.attribution', { projectId, terminalId })).entries).toEqual([expect.objectContaining({ personId: guest.key.personId, deviceId: guestDev.device.deviceId, chars: 7 })]);

    // The owner reclaims: input stops at once, before anything else is heard from the guest
    expect((await a.ok('share.terminal.reclaim', { projectId, terminalId })).immediate).toBe(true);
    await b.lane(projectId).send(aPeer as never, encodeFrame({ k: 't.input', s: terminalId, d: 'rm -r *\r' } as FrameHeader));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(inputs(a).map((x) => x.data)).toEqual(['whoami\r']);
    await until(async () => (await b.ok('share.list', { projectId })).terminals[0]?.holder === null, 10_000, 'control back with the owner on the guest');
    expect(await b.code('share.terminal.input', { projectId, terminalId, data: 'again\r' })).toBe('not-allowed');

    // revoking ends the stream: the guest's watch says disconnected, revoked; nothing more reaches it
    await a.ok('share.terminal.grant', { projectId, terminalId, personId: guest.key.personId, access: 'none' });
    await until(async () => { const r = await b.request('share.terminal.read', { projectId, terminalId }); return r.ok === true && r.watch?.status === 'disconnected'; }, 10_000, 'the watch ended');
    expect((await b.ok('share.terminal.read', { projectId, terminalId })).watch).toEqual({ status: 'disconnected', reason: 'revoked' });
    seenByGuest.length = 0;
    await a.ok('share.terminal.feed', { projectId, terminalId, kind: 'out', data: 'after-revoke-marker' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(seenByGuest.join('\n')).not.toContain('after-revoke-marker');

    // a flood: watched again, megabytes of output; what waits for the guest stays bounded, a command still goes through
    await a.ok('share.terminal.grant', { projectId, terminalId, personId: guest.key.personId, access: 'input' });
    await until(async () => (await b.ok('share.list', { projectId })).terminals[0]?.mine === 'input', 10_000, 'granted again');
    await b.ok('share.terminal.watch', { projectId, terminalId, on: true });
    await until(async () => (await b.ok('share.terminal.read', { projectId, terminalId })).watch?.status === 'live', 10_000, 'watching again');
    const viewers = () => [...((a.share.engine as { holds: Map<string, { terminals: Map<string, { viewers: Map<string, { inflight: number }> }> }> }).holds.get(projectId)?.terminals.get(terminalId)?.viewers.values() ?? [])];
    const chunk = `${'x'.repeat(SHARE_LIMITS.feedChars - 2)}\r\n`;
    let flooding = true, maxInflight = 0, fed = 0;
    const flood = (async () => {
      while (flooding && fed < 6 * 1024 * 1024) { await a.ok('share.terminal.feed', { projectId, terminalId, kind: 'out', data: chunk }); fed += chunk.length; for (const v of viewers()) maxInflight = Math.max(maxInflight, v.inflight); }
    })();
    try {
      await until(() => fed >= 512 * 1024, 30_000, 'the flood under way');
      // the guest takes input control while the output keeps coming: its command reaches the host and is accepted
      const t0 = Date.now(), fedBefore = fed;
      expect((await b.ok('share.terminal.control', { projectId, terminalId, take: true })).durability).not.toBe('rejected');
      await until(async () => (await b.ok('share.list', { projectId })).terminals[0]?.holder === guest.key.personId, 10_000, 'the command accepted during the flood');
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(fed).toBeGreaterThan(fedBefore);
    } finally {
      flooding = false;
      await flood;
    }
    expect(maxInflight).toBeLessThanOrEqual(SHARE_LIMITS.inflightFrames);
    // the guest ends up with the newest output, its copy bounded
    await until(async () => (await b.ok('share.terminal.read', { projectId, terminalId })).offset >= fed + 'PS> secret-first-line\r\nsecond line\r\nthirdafter-revoke-marker'.length, 30_000, 'the guest caught up');
    const caught = await b.ok('share.terminal.read', { projectId, terminalId });
    expect(caught.data.length).toBeLessThanOrEqual(SHARE_LIMITS.readChars);

    // stop: the guest is told at once and the service is told to let go of its session
    expect((await a.ok('share.terminal.stop', { projectId, terminalId })).immediate).toBe(true);
    await until(async () => (await b.ok('share.terminal.read', { projectId, terminalId })).watch?.status === 'disconnected', 10_000, 'the watch stopped');
    expect((await b.ok('share.terminal.read', { projectId, terminalId })).watch).toEqual({ status: 'disconnected', reason: 'stopped' });
    expect(a.events.some((x) => x.event === 'share-terminal-ended' && x.terminalId === terminalId && x.reason === 'stopped')).toBe(true);
    expect((await a.ok('share.terminal.feed', { projectId, terminalId, kind: 'out', data: 'late' })).accepted).toBe(false);

    // stop-sharing: a second terminal watched, then the host closes the project; the guest's watch ends
    const second = (await a.ok('share.terminal.offer', { projectId, label: 'Second' })).terminalId;
    await a.ok('share.terminal.grant', { projectId, terminalId: second, personId: guest.key.personId, access: 'read' });
    await until(async () => (await b.ok('share.list', { projectId })).terminals.some((t) => t.terminalId === second && !t.stopped), 10_000, 'the second terminal on the guest');
    await b.ok('share.terminal.watch', { projectId, terminalId: second, on: true });
    await until(async () => (await b.ok('share.terminal.read', { projectId, terminalId: second })).watch?.status === 'live', 10_000, 'watching the second');
    await a.ok('project.close', { projectId });
    await waitFor(() => a.events.some((x) => x.event === 'share-terminal-ended' && x.terminalId === second), 10_000, 'the host let go of the second');
    await until(async () => (await b.ok('share.terminal.read', { projectId, terminalId: second })).watch?.status === 'disconnected', 15_000, 'the second watch ended');
    expect(['stopped-sharing', 'host-lost']).toContain((await b.ok('share.terminal.read', { projectId, terminalId: second })).watch?.reason);
  });
});

describe('an offered preview on two engines', () => {
  it('only with the grant, only the registered endpoint, and its streams close when sharing stops', { timeout: 120_000 }, async () => {
    const { a, b, projectId, owner } = await pair('prev');
    const hits: string[] = [], otherHits: string[] = [];
    const sockets = new Set<net.Socket>();
    const listen = async (handler: http.RequestListener) => {
      const server = http.createServer(handler);
      server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      closers.push(() => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }));
      return (server.address() as net.AddressInfo).port;
    };
    const otherPort = await listen((req, res) => { otherHits.push(req.url ?? ''); res.end('unrelated'); });
    const appPort: number = await listen((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/away') { res.writeHead(302, { location: `http://127.0.0.1:${otherPort}/` }); res.end(); return; }
      if (req.url === '/hang') { res.writeHead(200); res.write('started'); return; }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('the guest\'s app');
    });

    // the guest offers its app; its own reserved ports and nothing-listening ports are refused
    expect(await b.code('share.preview.offer', { projectId, label: 'Docs', port: appPort, reservedPorts: [appPort] })).toBe('not-allowed');
    const closed = await listen(() => undefined);
    await closers.pop()!();
    expect(await b.code('share.preview.offer', { projectId, label: 'Docs', port: closed, reservedPorts: [] })).toBe('not-found');
    const { previewId } = await b.ok('share.preview.offer', { projectId, label: 'Docs', port: appPort, reservedPorts: [] });

    // the host's person, the project's owner, has no grant: the role exposes nothing
    await until(async () => (await b.ok('share.list', { projectId })).previews.length === 1, 10_000, 'the offer on the guest');
    expect((await a.ok('share.list', { projectId })).previews).toEqual([]);
    expect(await a.code('share.preview.open', { projectId, previewId })).toBe('not-found');
    await b.ok('share.preview.grant', { projectId, previewId, personId: owner.key.personId, interact: true });
    await until(async () => (await a.ok('share.list', { projectId })).previews.length === 1, 10_000, 'the grant on the host');
    expect((await a.ok('share.list', { projectId })).previews[0]).toMatchObject({ port: null, mine: 'interact', label: 'Docs' });
    const { port, url } = await a.ok('share.preview.open', { projectId, previewId });
    expect(url).toBe(`http://127.0.0.1:${port}/`);

    const fetched = await fetch(`${url}page?q=1`, { signal: AbortSignal.timeout(10_000) });
    expect([fetched.status, await fetched.text()]).toEqual([200, 'the guest\'s app']);
    const away = await fetch(`${url}away`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    expect(away.status).toBe(502);
    expect(otherHits).toEqual([]);
    expect(hits).toEqual(['/page?q=1', '/away']);

    // revoking closes the tunnel on the viewer's side
    await b.ok('share.preview.grant', { projectId, previewId, personId: owner.key.personId, interact: false });
    await until(async () => (await a.ok('share.list', { projectId })).previews.length === 0, 10_000, 'the grant gone on the host');
    // refused by the device that runs it, or the listener already closed: either way nothing reaches the app
    const after = await fetch(url, { signal: AbortSignal.timeout(3_000) }).then((r) => r.status, () => 'closed');
    expect([502, 'closed']).toContain(after);
    expect(hits).toEqual(['/page?q=1', '/away']);
    await until(async () => { try { await fetch(url, { signal: AbortSignal.timeout(1_000) }); return false; } catch { return true; } }, 10_000, 'the loopback port closed');

    // granted again, a request held open, then the guest stops sharing: the stream ends and the tunnel says disconnected
    await b.ok('share.preview.grant', { projectId, previewId, personId: owner.key.personId, interact: true });
    await until(async () => (await a.ok('share.list', { projectId })).previews.length === 1, 10_000, 'granted again');
    const again = await a.ok('share.preview.open', { projectId, previewId });
    const reopened = await fetch(`${again.url}page`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.status, (e: Error) => e.message);
    expect(reopened).toBe(200);
    const hanging = await fetch(`${again.url}hang`, { signal: AbortSignal.timeout(20_000) });
    const body = hanging.text();
    await until(() => hits.includes('/hang'), 10_000, 'the held request at the app');
    await b.ok('project.leave', { projectId });
    await expect(body).rejects.toThrow();
    await until(async () => (await a.ok('share.list', { projectId })).previews.every((v) => v.tunnel?.status !== 'live'), 15_000, 'the tunnel disconnected');
  });
});
