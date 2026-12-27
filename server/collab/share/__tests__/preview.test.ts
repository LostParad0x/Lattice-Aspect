import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { SHARE_LIMITS } from '../../../../shared/collab/share.js';
import { createPreviewListener, sameEndpoint, startDownstream, startDownstreamUpgrade, startUpstream, type PreviewIn, type PreviewListener, type PreviewOut, type PreviewStream } from '../preview.js';
import { decodeFrame, encodeFrame, type FrameHeader } from '../wire.js';

/**
 * An offered preview's tunnel without the network (package 6B): the viewer's loopback listener and the side that runs the
 * preview, joined by a stand-in lane that encodes every frame with the real codec and decodes it with the real strict
 * schemas, as the engine does. It reaches only the registered endpoint: another port, another host, a redirect off the
 * endpoint, a frame naming a destination, a changed port and an unrelated local service are each refused, and the
 * unrelated service is never reached. HTTP and WebSocket both carry; each direction holds at most one window.
 *
 * Caps: loopback only, servers made here and closed in afterEach, every request with its own timeout.
 */

const S = `sv_${'a'.repeat(32)}`;
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.allSettled(closers.splice(0).map((c) => c())); });

async function serve(handler: http.RequestListener): Promise<{ port: number; server: http.Server; hits: string[] }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => { hits.push(`${req.method} ${req.url}`); handler(req, res); });
  const sockets = new Set<net.Socket>();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }));
  return { port: (server.address() as net.AddressInfo).port, server, hits };
}

/** The viewer's listener and the runner, joined frame by frame through the real codec. */
async function tunnel(registeredPort: number) {
  const streams = new Map<string, { down?: PreviewStream; up?: PreviewStream }>();
  const stats = { refused: 0, open: 0, maxDown: 0, maxUp: 0, frames: [] as FrameHeader[] };
  const flight = { down: 0, up: 0 };
  const hop = (id: string, out: PreviewOut, body: Uint8Array | undefined, toRunner: boolean) => {
    const f = decodeFrame(encodeFrame({ ...out, s: S, id } as FrameHeader, body));
    if (!f) { stats.refused += 1; return; }
    stats.frames.push(f.header);
    // bytes in flight each way: data adds, credit from the far side takes away
    if (f.header.k === 'p.data') { if (toRunner) stats.maxUp = Math.max(stats.maxUp, (flight.up += f.body.byteLength)); else stats.maxDown = Math.max(stats.maxDown, (flight.down += f.body.byteLength)); }
    if (f.header.k === 'p.credit') { if (toRunner) flight.down -= f.header.n; else flight.up -= f.header.n; }
    setImmediate(() => {
      const entry = streams.get(id);
      if (!entry) return;
      if (toRunner) {
        if (f.header.k === 'p.open') {
          stats.open += 1;
          entry.up = startUpstream({ port: registeredPort, open: { k: 'p.open', m: f.header.m, p: f.header.p, h: f.header.h, u: f.header.u }, send: (o, b) => hop(id, o, b, false), onClose: () => { stats.open -= 1; } });
        } else entry.up?.frame(f.header as PreviewIn, f.body);
      } else entry.down?.frame(f.header as PreviewIn, f.body);
    });
  };
  const listener: PreviewListener = await createPreviewListener({
    onRequest: (req, res) => { const id = randomBytes(8).toString('hex'); streams.set(id, {}); streams.get(id)!.down = startDownstream(req, res, { send: (o, b) => hop(id, o, b, true), onClose: () => undefined }); },
    onUpgrade: (req, socket, head) => { const id = randomBytes(8).toString('hex'); streams.set(id, {}); streams.get(id)!.down = startDownstreamUpgrade(req, socket, head, { send: (o, b) => hop(id, o, b, true), onClose: () => undefined }); },
  });
  closers.push(() => listener.close());
  return { listener, stats, url: (path: string) => `http://127.0.0.1:${listener.port}${path}` };
}

async function get(url: string, init: RequestInit = {}): Promise<{ status: number; text: string; headers: Headers }> {
  const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000), ...init });
  return { status: r.status, text: await r.text(), headers: r.headers };
}

/** One raw request on a socket, for what fetch will not send (another Host, an absolute target, CONNECT). */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => s.write(text));
    let got = '';
    s.on('data', (d) => { got += d.toString('latin1'); });
    s.on('end', () => resolve(got));
    s.on('close', () => resolve(got));
    s.on('error', reject);
    setTimeout(() => { s.destroy(); resolve(got); }, 5_000).unref();
  });
}

describe('a preview tunnel reaches only the registered endpoint', () => {
  it('carries HTTP both ways, keeps the app\'s own cookies, adds none, and sets Host to the endpoint', { timeout: 30_000 }, async () => {
    let seen: http.IncomingHttpHeaders = {};
    const app = await serve((req, res) => {
      seen = req.headers;
      if (req.url === '/echo') { const parts: Buffer[] = []; req.on('data', (d: Buffer) => parts.push(d)); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(Buffer.concat(parts)); }); return; }
      if (req.url === '/big') { res.writeHead(200); res.end(Buffer.alloc(5 * 1024 * 1024, 7)); return; }
      res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'session=upstream-own; HttpOnly' });
      res.end('hi from the app');
    });
    const t = await tunnel(app.port);
    const r = await get(t.url('/hello?x=1'), { headers: { cookie: 'session=upstream-own', 'x-forwarded-for': '10.0.0.9', forwarded: 'for=10.0.0.9' } });
    expect([r.status, r.text, r.headers.get('set-cookie')]).toEqual([200, 'hi from the app', 'session=upstream-own; HttpOnly']);
    expect(seen.host).toBe(`127.0.0.1:${app.port}`);
    expect(seen.cookie).toBe('session=upstream-own');
    expect([seen['x-forwarded-for'], seen.forwarded, seen.authorization]).toEqual([undefined, undefined, undefined]);
    // a body larger than several windows goes up and comes back exactly; each way never more than one window in flight
    const body = randomBytes(1024 * 1024 + 123);
    const echoed = await fetch(t.url('/echo'), { method: 'POST', body, signal: AbortSignal.timeout(15_000) });
    expect(Buffer.from(await echoed.arrayBuffer()).equals(body)).toBe(true);
    const big = await fetch(t.url('/big'), { signal: AbortSignal.timeout(15_000) });
    expect((await big.arrayBuffer()).byteLength).toBe(5 * 1024 * 1024);
    expect(t.stats.maxUp).toBeLessThanOrEqual(SHARE_LIMITS.windowBytes);
    expect(t.stats.maxDown).toBeLessThanOrEqual(SHARE_LIMITS.windowBytes);
    expect(t.stats.refused).toBe(0);
  });

  it('lets a request go once it is answered, so a page with many files is not refused part of them', { timeout: 30_000 }, async () => {
    const app = await serve((req, res) => { req.resume().on('end', () => res.end(req.url === '/big' ? Buffer.alloc(700_000, 7) : 'a module')); });
    const t = await tunnel(app.port);
    for (let i = 0; i < SHARE_LIMITS.streamsPerShare + 4; i += 1) expect((await get(t.url(`/m${i}.js`))).text).toBe('a module');
    expect((await get(t.url('/big'), { method: 'POST', body: 'x'.repeat(400_000) })).text).toHaveLength(700_000);
    expect(t.stats.open).toBe(0);
  });

  it('refuses redirects off the endpoint, keeps one on it as a path, and never reaches another service', { timeout: 30_000 }, async () => {
    const other = await serve((_req, res) => { res.end('unrelated internal service'); });
    const app = await serve((req, res) => {
      const to: Record<string, string> = {
        '/same': `http://127.0.0.1:${0}/hello`, '/relative': '/hello?again=1', '/other-port': `http://127.0.0.1:${other.port}/`,
        '/other-host': 'http://example.com/', '/other-scheme': `https://127.0.0.1:${0}/`, '/userinfo': `http://me:pw@127.0.0.1:${0}/`,
      };
      const location = (to[req.url ?? ''] ?? '/').replaceAll(':0/', `:${app.port}/`);
      res.writeHead(302, { location });
      res.end();
    });
    const t = await tunnel(app.port);
    expect([(await get(t.url('/same'))).status, (await get(t.url('/same'))).headers.get('location')]).toEqual([302, '/hello']);
    expect((await get(t.url('/relative'))).headers.get('location')).toBe('/hello?again=1');
    for (const path of ['/other-port', '/other-host', '/other-scheme', '/userinfo']) {
      const r = await get(t.url(path));
      expect([path, r.status, r.text]).toEqual([path, 502, expect.stringContaining('another address')]);
    }
    expect(other.hits).toEqual([]);
    expect(sameEndpoint(`http://localhost:${app.port}/a`, app.port)).toBe('/a');
    expect(sameEndpoint(`http://127.0.0.1:${app.port + 1}/a`, app.port)).toBeNull();
  });

  it('refuses a frame that names a destination, a path that is not origin-form, another Host, an absolute target and CONNECT', { timeout: 30_000 }, async () => {
    const other = await serve((_req, res) => { res.end('unrelated internal service'); });
    const app = await serve((_req, res) => { res.end('app'); });
    const t = await tunnel(app.port);
    const base = { k: 'p.open', s: S, id: '0123456789abcdef', m: 'GET', p: '/', h: [], u: false };
    const bytes = (h: Record<string, unknown>) => encodeFrame(h as FrameHeader);
    // the strict schema refuses any field a frame of its kind does not have: no frame can name where to connect
    expect(decodeFrame(bytes(base))).not.toBeNull();
    for (const extra of [{ port: other.port }, { host: '127.0.0.1' }, { url: `http://127.0.0.1:${other.port}/` }, { address: '10.0.0.1' }]) expect(decodeFrame(bytes({ ...base, ...extra }))).toBeNull();
    for (const p of [`http://127.0.0.1:${other.port}/`, '//evil.example/', 'relative', '/a b', '/\u0000']) expect(decodeFrame(bytes({ ...base, p }))).toBeNull();
    expect(decodeFrame(bytes({ ...base, m: 'CONNECT' }))).toBeNull();
    // the listener: another Host (a page rebound to 127.0.0.1), an absolute target, CONNECT; nothing is sent for any
    const before = t.stats.frames.length;
    expect(await raw(t.listener.port, `GET / HTTP/1.1\r\nHost: evil.example:${t.listener.port}\r\nConnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 421/);
    expect(await raw(t.listener.port, `GET http://127.0.0.1:${other.port}/ HTTP/1.1\r\nHost: 127.0.0.1:${t.listener.port}\r\nConnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 400/);
    expect(await raw(t.listener.port, `CONNECT 127.0.0.1:${other.port} HTTP/1.1\r\nHost: 127.0.0.1:${other.port}\r\n\r\n`)).toMatch(/^HTTP\/1\.1 405/);
    expect(t.stats.frames.length).toBe(before);
    expect(other.hits).toEqual([]);
    expect(app.hits).toEqual([]);
  });

  it('a changed port reaches nothing: the registered one is the only place it connects', { timeout: 30_000 }, async () => {
    // the app moved: its old port is closed, it now answers on another one, which the tunnel never tries
    const moved = await serve((_req, res) => { res.end('the app on its new port'); });
    const old = await serve((_req, res) => { res.end('old'); });
    const oldPort = old.port;
    await new Promise<void>((resolve) => old.server.close(() => resolve()));
    const t = await tunnel(oldPort);
    const r = await get(t.url('/'));
    expect([r.status, r.text]).toEqual([502, expect.stringContaining('not answering')]);
    expect(moved.hits).toEqual([]);
  });

  it('carries a WebSocket both ways', { timeout: 30_000 }, async () => {
    const app = await serve((_req, res) => { res.end('no'); });
    const wss = new WebSocketServer({ server: app.server });
    wss.on('connection', (ws) => ws.on('message', (m) => ws.send(`echo:${m.toString()}`)));
    closers.unshift(() => new Promise<void>((resolve) => { for (const c of wss.clients) c.terminate(); wss.close(() => resolve()); }));
    const t = await tunnel(app.port);
    const ws = new WebSocket(`ws://127.0.0.1:${t.listener.port}/socket`);
    const got = await new Promise<string>((resolve, reject) => {
      ws.on('open', () => ws.send('ping'));
      ws.on('message', (m) => resolve(m.toString()));
      ws.on('error', reject);
      setTimeout(() => reject(new Error('no echo')), 10_000).unref();
    });
    ws.close();
    expect(got).toBe('echo:ping');
  });

  it('resets a stream whose sender passes its window without credit', { timeout: 15_000 }, async () => {
    const app = await serve((req, res) => { req.on('data', () => undefined); req.on('end', () => res.end('ok')); });
    const sent: PreviewOut[] = [];
    let closed = false;
    // the app reads slowly enough that nothing is credited back before the window is passed
    const up = startUpstream({ port: app.port, open: { k: 'p.open', m: 'POST', p: '/', h: [], u: false }, send: (o) => sent.push(o), onClose: () => { closed = true; } });
    const chunk = new Uint8Array(SHARE_LIMITS.dataFrameBytes);
    for (let i = 0; i <= SHARE_LIMITS.windowBytes / SHARE_LIMITS.dataFrameBytes; i++) up.frame({ k: 'p.data' }, chunk);
    expect(sent.some((o) => o.k === 'p.reset' && o.r === 'window-exceeded')).toBe(true);
    expect(closed).toBe(true);
  });
});
