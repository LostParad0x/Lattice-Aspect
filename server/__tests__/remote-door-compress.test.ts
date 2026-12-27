import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { call, pageCookieOf, testApp } from './helpers.js';
import { createRemoteApp, serveClient, type Listener } from '../app.js';
import { DEVICE_COOKIE } from '../remote/devices.js';
import { DOOR_COMPRESSED_API, doorCompresses, doorCompression } from '../remote/compress.js';

// Compression through the remote door (upgrade plan 0.5; server/remote/compress.ts): requests as Tailscale Serve
// forwards them, as in remote-door.test.ts. Nothing here reaches Tailscale, a real device or a real listener.
const HOST = 'pc.example.ts.net';
const LOGIN = 'owner@example.com';
const ORIGIN = `https://${HOST}`;
const LOCAL = 'http://127.0.0.1:4871';
const GZIP = { 'accept-encoding': 'gzip' };
// what Safari sends, and what Tailscale Serve passes on as it came
const BROWSER = { 'accept-encoding': 'gzip, deflate, br' };

const SCRIPT = `// stand-in bundle\n${Array.from({ length: 4000 }, (_, i) => `export const value${i} = 'a line of the client build, number ${i}';`).join('\n')}\n`;
const STYLE = Array.from({ length: 800 }, (_, i) => `.panel-${i} { border-radius: 8px; background: rgba(10, 11, 13, 0.6); }`).join('\n');
const INDEX = `<!doctype html><title>Lattice Aspect (stand-in build)</title>${'<p>the workspace page</p>'.repeat(200)}`;
const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">${'<path d="M1 1h22v22H1z"/>'.repeat(120)}</svg>`;
// bytes that stand for formats which are compressed already
const FONT = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37) % 251));

type Opts = { headers?: Record<string, string>; cookie?: string; body?: unknown };

function fixture() {
  const t = testApp({ vault: true, vaultFiles: { '03 - Projects/Note.md': '# Note' } });
  const client = path.join(t.root, 'client-build');
  fs.mkdirSync(path.join(client, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(client, 'index.html'), INDEX);
  fs.writeFileSync(path.join(client, 'assets', 'index-abc123.js'), SCRIPT);
  fs.writeFileSync(path.join(client, 'assets', 'index-abc123.css'), STYLE);
  fs.writeFileSync(path.join(client, 'assets', 'mark.svg'), ICON);
  fs.writeFileSync(path.join(client, 'assets', 'inter.woff2'), FONT);
  fs.writeFileSync(path.join(client, 'icon-192.png'), FONT);
  // the build's own release notes, long enough to be worth compressing (read once useNotes() points the app at them)
  fs.writeFileSync(path.join(t.root, 'CHANGELOG.md'), `# What's new\n\n${Array.from({ length: 60 }, (_, v) => `## 0.${60 - v}.0 (2026-10-01)\n\n${Array.from({ length: 12 }, (_, i) => `- Release ${60 - v}, change ${i}: a plain sentence about what is new in the workspace.`).join('\n')}\n`).join('\n')}`);
  const door = createRemoteApp(t.ctx, { clientDir: client });
  const token = t.ctx.orchestration.approvalToken;
  /** A request through the door with its raw answer: the bytes as sent, before any decoding. */
  const viaServe = async (handler: Hono, method: string, url: string, o: Opts = {}) => {
    const headers: Record<string, string> = {
      host: HOST,
      'x-forwarded-host': HOST,
      'x-forwarded-for': '100.64.0.7',
      'x-forwarded-proto': 'https',
      'tailscale-user-login': LOGIN,
      ...(o.cookie ? { cookie: o.cookie } : {}),
      ...(method === 'GET' ? {} : { origin: ORIGIN }),
      ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...o.headers,
    };
    const res = await handler.request(`https://${HOST}${url}`, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
    return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
  };
  const get = (url: string, o: Opts = {}) => viaServe(door, 'GET', url, o);
  const local = (method: string, url: string, body?: unknown) => call(t.app, method, url, body, { origin: LOCAL, 'x-agentic-os-approval': token });
  const paired = async () => {
    expect((await local('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const p = JSON.parse((await viaServe(door, 'POST', '/api/remote/pair', { body: { name: 'iPad' } })).bytes.toString());
    expect((await local('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const c = await get(`/api/remote/claim/${p.pairingId}`, { headers: { 'x-agentic-os-claim': p.claimSecret } });
    expect(JSON.parse(c.bytes.toString()).state).toBe('approved');
    return c.headers.get('set-cookie')!.split(';')[0]!;
  };
  /** The app's folder is the repository in tests; this points it at the stand-in release notes above. Call it once paired: the pairing page is read from the app's folder too. */
  const useNotes = () => { t.config.appRoot = t.root; };
  return { ...t, client, door, token, viaServe, get, local, paired, useNotes };
}

/** The answer is gzip, says so, and unpacks to exactly what the same request gets without it. */
function expectGzipOf(packed: { headers: Headers; bytes: Buffer }, plain: { headers: Headers; bytes: Buffer }) {
  expect(packed.headers.get('content-encoding')).toBe('gzip');
  expect(packed.headers.get('vary')).toBe('Accept-Encoding');
  expect(packed.headers.get('content-length')).toBeNull();
  expect(packed.bytes.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
  expect(zlib.gunzipSync(packed.bytes).equals(plain.bytes)).toBe(true);
  expect(packed.bytes.length).toBeLessThan(plain.bytes.length / 2);
  // every header the app set is still there, unchanged
  for (const [name, value] of plain.headers) if (name !== 'content-length') expect(packed.headers.get(name), name).toBe(value);
}

function expectPlain(r: { headers: Headers }) {
  expect(r.headers.get('content-encoding')).toBeNull();
  expect(r.headers.get('vary')).toBeNull();
}

describe('remote door: compression (upgrade plan 0.5)', () => {
  it('gzips the client build and the changelog for a paired device, to the same bytes', async () => {
    const f = fixture();
    const cookie = await f.paired();
    const files: Array<[string, string, string]> = [
      ['/assets/index-abc123.js', SCRIPT, 'text/javascript; charset=utf-8'],
      ['/assets/index-abc123.css', STYLE, 'text/css; charset=utf-8'],
      ['/assets/mark.svg', ICON, 'image/svg+xml'],
    ];
    for (const [url, content, type] of files) {
      const plain = await f.get(url, { cookie });
      const packed = await f.get(url, { cookie, headers: GZIP });
      expect(plain.status).toBe(200);
      expect(packed.status).toBe(200);
      expect(plain.bytes.toString()).toBe(content);
      expectGzipOf(packed, plain);
      expect(packed.headers.get('content-type')).toBe(type);
      expect(packed.headers.get('x-content-type-options')).toBe('nosniff');
      expect(packed.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      // the header a browser really sends gets the same answer
      expectGzipOf(await f.get(url, { cookie, headers: BROWSER }), plain);
    }
    // the page itself, and any path that falls back to it: its policy and no-store are untouched
    for (const url of ['/', '/index.html', '/workspace/anything']) {
      const plain = await f.get(url, { cookie });
      const packed = await f.get(url, { cookie, headers: GZIP });
      expect(plain.bytes.toString()).toBe(INDEX);
      expectGzipOf(packed, plain);
      expect(packed.headers.get('content-security-policy')).toContain(`connect-src 'self' wss://${HOST}`);
      expect(packed.headers.get('content-security-policy')).toBe(plain.headers.get('content-security-policy'));
      expect(packed.headers.get('cache-control')).toBe('no-store');
      expect(packed.headers.get('x-content-type-options')).toBe('nosniff');
    }
    // a JSON route: the build's release notes
    f.useNotes();
    const plain = await f.get('/api/changelog', { cookie });
    const packed = await f.get('/api/changelog', { cookie, headers: GZIP });
    expect(plain.status).toBe(200);
    expect(plain.bytes.length).toBeGreaterThan(40_000);
    expect(JSON.parse(plain.bytes.toString()).entries).toHaveLength(60);
    expectGzipOf(packed, plain);
    expect(packed.headers.get('content-type')).toContain('application/json');
    expect(packed.headers.get('cache-control')).toBe('no-store');
    expect(packed.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('changes nothing for a request that names no encoding, or none it has', async () => {
    const f = fixture();
    const cookie = await f.paired();
    for (const [url, content] of [['/assets/index-abc123.js', SCRIPT], ['/', INDEX]] as const) {
      const r = await f.get(url, { cookie });
      expect(r.status).toBe(200);
      expectPlain(r);
      expect(r.bytes.toString()).toBe(content);
    }
    f.useNotes();
    expectPlain(await f.get('/api/changelog', { cookie }));
    // brotli only, or gzip refused: sent as it is (and said to vary, which is true)
    for (const accept of ['br', 'gzip;q=0, identity']) {
      const r = await f.get('/assets/index-abc123.js', { cookie, headers: { 'accept-encoding': accept } });
      expect(r.headers.get('content-encoding')).toBeNull();
      expect(r.bytes.toString()).toBe(SCRIPT);
    }
    // deflate is never used, even when it is all the client takes
    expect((await f.get('/assets/index-abc123.js', { cookie, headers: { 'accept-encoding': 'deflate' } })).headers.get('content-encoding')).toBeNull();
    // a HEAD and a POST are left alone
    expectPlain(await f.viaServe(f.door, 'HEAD', '/assets/index-abc123.js', { cookie, headers: GZIP }));
    expectPlain(await f.viaServe(f.door, 'POST', '/api/changelog', { cookie, headers: GZIP, body: {} }));
  });

  it('leaves formats that are compressed already as they are', async () => {
    const f = fixture();
    const cookie = await f.paired();
    for (const url of ['/assets/inter.woff2', '/icon-192.png']) {
      const r = await f.get(url, { cookie, headers: GZIP });
      expect(r.status).toBe(200);
      expectPlain(r);
      expect(r.bytes.equals(FONT)).toBe(true);
    }
  });

  it('never compresses on the local listener, whatever the request accepts', async () => {
    const f = fixture();
    // the local listener serves the same build and routes (server/start.ts)
    expect(serveClient(f.app, f.client)).toBe(true);
    const cookie = await f.paired();
    f.useNotes();
    for (const [url, content] of [['/assets/index-abc123.js', SCRIPT], ['/assets/index-abc123.css', STYLE], ['/', INDEX]] as const) {
      for (const headers of [GZIP, BROWSER, { 'accept-encoding': '*' }]) {
        const res = await f.app.request(`${LOCAL}${url}`, { headers });
        expect(res.status).toBe(200);
        expectPlain(res);
        expect(await res.text()).toBe(content);
      }
    }
    const viaDoor = await f.get('/api/changelog', { cookie });
    expect(viaDoor.bytes.length).toBeGreaterThan(40_000);
    for (const url of ['/api/changelog', '/api/agents', '/api/health']) {
      // with the page key, as the page reads them (security review H2)
      const res = await f.app.request(`${LOCAL}${url}`, { headers: { ...GZIP, cookie: pageCookieOf(f.ctx) } });
      expect(res.status).toBe(200);
      expectPlain(res);
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(() => JSON.parse(bytes.toString())).not.toThrow();
      if (url === '/api/changelog') expect(bytes.equals(viaDoor.bytes)).toBe(true);
    }
  });

  it('leaves out every route that carries a secret or conversation text', async () => {
    const f = fixture();
    await f.local('POST', '/api/remote/switch', { enabled: true });
    // pairing material: the code and the claim secret, then the claim that sets the device cookie
    const pair = await f.viaServe(f.door, 'POST', '/api/remote/pair', { body: { name: 'iPad' }, headers: GZIP });
    expect(pair.status).toBe(201);
    expectPlain(pair);
    const p = JSON.parse(pair.bytes.toString());
    expect(p.claimSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const pending = await f.get(`/api/remote/claim/${p.pairingId}`, { headers: { ...GZIP, 'x-agentic-os-claim': p.claimSecret } });
    expectPlain(pending);
    expect(JSON.parse(pending.bytes.toString()).state).toBe('pending');
    expect((await f.local('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const claim = await f.get(`/api/remote/claim/${p.pairingId}`, { headers: { ...GZIP, 'x-agentic-os-claim': p.claimSecret } });
    expectPlain(claim);
    expect(JSON.parse(claim.bytes.toString()).state).toBe('approved');
    const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
    expect(cookie.startsWith(`${DEVICE_COOKIE}=`)).toBe(true);
    // this start's approval token
    const approval = await f.get('/api/page/approval', { cookie, headers: GZIP });
    expect(approval.status).toBe(200);
    expectPlain(approval);
    expect(JSON.parse(approval.bytes.toString())).toEqual({ token: f.token });
    // the door's own status (devices and pairings), and the routes that return conversations, files and notes
    for (const url of ['/api/remote/status', '/api/agents', '/api/managed/status', '/api/workspace', '/api/events', '/api/files/roots', '/api/vault/notes', '/api/vault/note?path=03%20-%20Projects%2FNote.md', '/api/notes', '/api/rooms', '/api/teams', '/api/voice/status', '/api/health']) {
      const r = await f.get(url, { cookie, headers: GZIP });
      expect(r.status, url).toBeLessThan(500);
      expect(r.headers.get('content-encoding'), url).toBeNull();
      expect(r.headers.get('vary'), url).toBeNull();
      expect(() => JSON.parse(r.bytes.toString()), url).not.toThrow();
    }
    // what is compressed holds no secret of the app's: not the token, the cookie's value, the claim secret or the page key
    f.useNotes();
    for (const url of ['/', '/assets/index-abc123.js', '/api/changelog']) {
      const text = zlib.gunzipSync((await f.get(url, { cookie, headers: GZIP })).bytes).toString();
      for (const secret of [f.token, cookie.split('=')[1]!, p.claimSecret, f.ctx.page.key]) expect(text).not.toContain(secret);
    }
  });

  it('decides from the request alone: GET, and only the listed routes under /api/', () => {
    expect([...DOOR_COMPRESSED_API]).toEqual(['/api/changelog']);
    for (const p of ['/', '/index.html', '/assets/index-abc123.js', '/workspace/anything', '/manifest.webmanifest', '/api/changelog']) expect(doorCompresses('GET', p), p).toBe(true);
    const never = ['/api', '/api/', '/api/page/approval', '/api/page/enter', '/api/remote/status', '/api/remote/pair', '/api/remote/claim/rp0123456789abcdef', '/api/agents', '/api/agents/claude/abc/transcript', '/api/managed/status', '/api/managed/sessions/abc', '/api/rooms/abc', '/api/teams/abc', '/api/files/read', '/api/files/media', '/api/vault/note', '/api/terminals', '/api/voice/status', '/api/local/endpoints', '/api/platform/mcp/events/stream', '/api/platform/mcp/conversations', '/api/platform/agents/x/mcp-setup', '/api/changelog/', '/api/changelog/x', '/api/changelogs'];
    for (const p of never) expect(doorCompresses('GET', p), p).toBe(false);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) for (const p of ['/', '/assets/index-abc123.js', '/api/changelog']) expect(doorCompresses(method, p), `${method} ${p}`).toBe(false);
    expect(doorCompresses('get', '/')).toBe(true);
  });

  it('gives an unpaired device the pairing page as it was', async () => {
    const f = fixture();
    await f.local('POST', '/api/remote/switch', { enabled: true });
    for (const url of ['/', '/remote-pair.js', '/manifest.webmanifest']) {
      const r = await f.get(url, { headers: GZIP });
      expect(r.status).toBe(200);
      expectPlain(r);
    }
    const refused = await f.get('/api/changelog', { headers: GZIP });
    expect(refused.status).toBe(401);
    expectPlain(refused);
    // and a refusal at the door's checks is not compressed either
    const cookie = await f.paired();
    const wrong = await f.viaServe(f.door, 'GET', '/', { cookie, headers: { ...GZIP, 'tailscale-user-login': 'someone@github' } });
    expect(wrong.status).toBe(403);
    expectPlain(wrong);
  });

  it('still renews the device cookie on a compressed answer', async () => {
    const f = fixture();
    const cookie = await f.paired();
    expect((await f.get('/', { cookie, headers: GZIP })).headers.get('set-cookie')).toBeNull();
    const later = Date.now() + 2 * 24 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      const r = await f.get('/assets/index-abc123.js', { cookie, headers: GZIP });
      expect(r.status).toBe(200);
      expect(r.headers.get('content-encoding')).toBe('gzip');
      expect(zlib.gunzipSync(r.bytes).toString()).toBe(SCRIPT);
      const renewed = r.headers.get('set-cookie')!;
      expect(renewed.split(';')[0]).toBe(cookie);
      expect(renewed).toContain('HttpOnly');
      expect(renewed).toContain('SameSite=Strict');
    } finally {
      clock.mockRestore();
    }
  });
});

describe('remote door: compression on the wire', () => {
  it('a real loopback listener sends the gzip bytes, chunked, as the service serves the door (server/start.ts)', async () => {
    const f = fixture();
    const cookie = await f.paired();
    // an unused loopback port of the test's own, closed when the test ends: never the app's port or the real door
    const server = http.createServer(getRequestListener((request) => f.door.fetch(request)));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const ask = (url: string, accept?: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; bytes: Buffer }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: url, method: 'GET', agent: false, timeout: 10_000, headers: { host: HOST, 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN, cookie, ...(accept ? { 'accept-encoding': accept } : {}) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('the listener did not answer in time')));
      req.on('error', reject);
      req.end();
    });
    try {
      const plain = await ask('/assets/index-abc123.js');
      expect(plain.status).toBe(200);
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.headers.vary).toBeUndefined();
      expect(plain.bytes.toString()).toBe(SCRIPT);
      const packed = await ask('/assets/index-abc123.js', 'gzip, deflate, br');
      expect(packed.status).toBe(200);
      expect(packed.headers['content-encoding']).toBe('gzip');
      expect(packed.headers.vary).toBe('Accept-Encoding');
      // no length is promised for a body whose size is only known once it is compressed
      expect(packed.headers['content-length']).toBeUndefined();
      expect(packed.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(packed.headers['x-content-type-options']).toBe('nosniff');
      expect(packed.bytes.length).toBeLessThan(plain.bytes.length / 2);
      expect(zlib.gunzipSync(packed.bytes).equals(plain.bytes)).toBe(true);
      const page = await ask('/', 'gzip');
      expect(page.headers['content-encoding']).toBe('gzip');
      expect(page.headers['content-security-policy']).toContain(`connect-src 'self' wss://${HOST}`);
      expect(zlib.gunzipSync(page.bytes).toString()).toBe(INDEX);
      // an excluded route is sent as before on the wire too
      const approval = await ask('/api/page/approval', 'gzip');
      expect(approval.headers['content-encoding']).toBeUndefined();
      expect(JSON.parse(approval.bytes.toString())).toEqual({ token: f.token });
    } finally {
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    }
  });
});

describe('remote door: compression never touches a stream', () => {
  const encoder = new TextEncoder();
  /** A stream that sends one line and then stays open, as an event stream does. */
  const open = (line: string) => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; c.enqueue(encoder.encode(line)); } });
    return { stream, close: () => controller?.close() };
  };

  it('the gateway event stream does not answer through the door, compressed or not', async () => {
    const f = fixture();
    const cookie = await f.paired();
    const r = await f.get('/api/platform/mcp/events/stream?epoch=00000000-0000-4000-8000-000000000000&after=0', { cookie, headers: GZIP });
    expect(r.status).toBe(404);
    expectPlain(r);
  });

  it('an event stream on a page path goes out chunk by chunk, uncompressed, through the real door', async () => {
    const f = fixture();
    const cookie = await f.paired();
    // the door's app without a client build, so a route added here is reached after every check and middleware of the door
    const bare = createRemoteApp(f.ctx, { clientDir: path.join(f.root, 'no-build') });
    const opened: Array<() => void> = [];
    bare.get('/events', () => { const s = open('data: first\n\n'); opened.push(s.close); return new Response(s.stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } }); });
    bare.get('/lines', () => { const s = open('{"n":1}\n'); opened.push(s.close); return new Response(s.stream, { headers: { 'Content-Type': 'application/x-ndjson' } }); });
    bare.get('/page.html', (c) => c.html(INDEX));
    try {
      for (const [url, type, first] of [['/events', 'text/event-stream', 'data: first\n\n'], ['/lines', 'application/x-ndjson', '{"n":1}\n']] as const) {
        const res = await bare.request(`https://${HOST}${url}`, { headers: { host: HOST, 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN, cookie, ...BROWSER } });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe(type);
        expectPlain(res);
        // the first line arrives while the stream is still open: nothing held it back
        const reader = res.body!.getReader();
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        expect(Buffer.from(chunk.value!).toString()).toBe(first);
        await reader.cancel();
      }
      // the same app does compress a page, so the stream was left alone by its type and not by chance
      const page = await bare.request(`https://${HOST}/page.html`, { headers: { host: HOST, 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN, cookie, ...GZIP } });
      expect(page.headers.get('content-encoding')).toBe('gzip');
      expect(zlib.gunzipSync(Buffer.from(await page.arrayBuffer())).toString()).toBe(INDEX);
    } finally {
      for (const close of opened) try { close(); } catch { /* already closed */ }
    }
  });

  it('the middleware alone: only a door request, never a stream or an answer that already has an encoding', async () => {
    const make = (listener: Listener | undefined) => {
      const app = new Hono();
      app.use('*', async (c, next) => { if (listener) c.set('listener', listener); await next(); });
      app.use('*', doorCompression());
      app.get('/page', (c) => c.html(INDEX));
      app.get('/api/changelog', (c) => c.json({ text: INDEX }));
      app.get('/api/agents', (c) => c.json({ text: INDEX }));
      app.get('/events', () => new Response(encoder.encode('data: one\n\n'), { headers: { 'Content-Type': 'text/event-stream' } }));
      app.get('/events-charset', () => new Response(encoder.encode('data: one\n\n'), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }));
      app.get('/lines', () => new Response(encoder.encode('{"n":1}\n'), { headers: { 'Content-Type': 'application/x-ndjson' } }));
      app.get('/bytes', () => new Response(FONT, { headers: { 'Content-Type': 'application/octet-stream' } }));
      app.get('/encoded', () => new Response(zlib.brotliCompressSync(Buffer.from(INDEX)), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'br' } }));
      app.get('/no-transform', (c) => c.html(INDEX, 200, { 'Cache-Control': 'no-store, no-transform' }));
      app.get('/part', (c) => c.html(INDEX.slice(0, 2000), 206, { 'Content-Range': `bytes 0-1999/${INDEX.length}` }));
      return (url: string, headers: Record<string, string> = GZIP) => app.request(`https://${HOST}${url}`, { headers });
    };
    const door = make({ door: true, origins: [ORIGIN] });
    for (const url of ['/page', '/api/changelog']) {
      const res = await door(url);
      expect(res.headers.get('content-encoding'), url).toBe('gzip');
      expect(zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString()).toContain('the workspace page');
    }
    expectPlain(await door('/page', {}));
    for (const url of ['/api/agents', '/events', '/events-charset', '/lines', '/bytes', '/no-transform', '/part']) {
      const res = await door(url);
      expect(res.headers.get('content-encoding'), url).toBeNull();
    }
    const encoded = await door('/encoded');
    expect(encoded.headers.get('content-encoding')).toBe('br');
    expect(zlib.brotliDecompressSync(Buffer.from(await encoded.arrayBuffer())).toString()).toBe(INDEX);
    // the same app on the local listener, or one no listener marked: nothing is compressed
    for (const request of [make({ door: false, origins: [LOCAL] }), make(undefined)]) {
      for (const url of ['/page', '/api/changelog', '/events']) expectPlain(await request(url));
      expect(await (await request('/page')).text()).toBe(INDEX);
    }
  });
});
