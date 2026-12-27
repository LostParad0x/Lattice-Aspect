import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { createApp } from '../app.js';
import { Backend, DELIVERY } from '../mcp-gateway/backend.js';
import { DELIVERY_PROOF_ROUTE, deliveryNonce, deliveryProof } from '../lib/delivery-proof.js';
import { pageProof } from '../lib/page-key.js';
import { deliveryKey, deliveryKeyFile } from '../platform/mcp-inbox.js';
import { call, NO_PAGE_KEY, testApp } from './helpers.js';

// The service's proof to the MCP gateway (review of claude/upgrade-sec-reads, finding 2, 2026-11-10; lib/delivery-proof.ts):
// the gateway sends its delivery key only to a listener that proves it holds that key, asking before every request.
// Every listener here is on a free loopback port of its own, closed when its test ends; nothing reaches the real app.
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const HEADER = 'x-agentic-os-mcp-delivery';

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}
function closing(server: http.Server): () => Promise<void> {
  return () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
}
/** The app on a free loopback port, recording each request's path and whether it carried the delivery key. */
async function served() {
  const t = testApp(), port = await freePort(), seen: string[] = [];
  const app = createApp({ ...t.ctx, config: { ...t.config, port } });
  const server = serve({ fetch: (req: Request) => { seen.push(`${new URL(req.url).pathname}${req.headers.get(HEADER) ? ' +key' : ''}`); return app.fetch(req); }, hostname: '127.0.0.1', port }) as http.Server;
  if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
  cleanup.push(closing(server));
  return { ...t, port, seen, keyFile: deliveryKeyFile(t.config.dataDir) };
}
/** A plain listener on a free loopback port that answers every request with `answer`, recording what it was sent. */
async function listener(answer: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const got: Array<{ path: string; key: boolean }> = [];
  const server = http.createServer((req, res) => { got.push({ path: new URL(req.url ?? '/', 'http://x').pathname, key: !!req.headers[HEADER] }); answer(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(closing(server));
  return { port: (server.address() as net.AddressInfo).port, got };
}
const json = (res: http.ServerResponse, status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
const teams = z.object({ teams: z.array(z.unknown()) });
const codeOf = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code);

describe('the service\'s proof to the gateway: the route', () => {
  it('answers a fresh nonce with the HMAC under the delivery key, with its own label and port, needing no key', async () => {
    const t = testApp(), key = deliveryKey(t.config.dataDir), nonce = deliveryNonce();
    const r = await call(t.app, 'GET', `${DELIVERY_PROOF_ROUTE}?nonce=${nonce}`, undefined, NO_PAGE_KEY);
    expect(r.status).toBe(200);
    expect(Object.keys(r.json)).toEqual(['proof']);
    expect(r.json.proof).toBe(deliveryProof(key, t.config.port, nonce));
    expect(JSON.stringify(r.json)).not.toContain(key);
    // its own label: never the page's proof, whichever key, so neither can stand for the other
    expect(deliveryProof(key, t.config.port, nonce)).not.toBe(pageProof(key, t.config.port, nonce));
    expect(r.json.proof).not.toBe(pageProof(t.ctx.page.key, t.config.port, nonce));
    // another port or another nonce is another answer
    expect(deliveryProof(key, t.config.port + 1, nonce)).not.toBe(r.json.proof);
    expect(deliveryProof(key, t.config.port, deliveryNonce())).not.toBe(r.json.proof);
    for (const bad of ['', 'short', 'x'.repeat(44), `${'x'.repeat(42)}=`]) expect((await call(t.app, 'GET', `${DELIVERY_PROOF_ROUTE}?nonce=${bad}`, undefined, NO_PAGE_KEY)).status, bad).toBe(400);
  });
});

describe('the gateway sends its key only to a service that proves it holds it', () => {
  it('asks before every request that carries the key, with a fresh nonce each time, and reads and writes as before', async () => {
    const s = await served();
    const backend = new Backend(`http://127.0.0.1:${s.port}`, undefined, 4000, s.keyFile);
    expect((await backend.read('/api/teams', teams)).value.teams).toEqual([]);
    expect(await codeOf(backend.read('/api/teams', teams))).toBe('OK');
    const head = await backend.eventHead();
    // the event stream twice, as the event loop reconnects it: asked again before each connection
    for (let i = 0; i < 2; i++) await (async () => { for await (const item of backend.eventStream(head.epoch, head.head, AbortSignal.timeout(500))) void item; })().catch(() => undefined);
    // the write is refused by the service on its own merits (a team that does not exist), after the proof
    await backend.send(DELIVERY, { from: 'aura', teamId: 'a'.repeat(32), text: 'hello', requestId: 'req-00000001' }, z.unknown()).catch(() => undefined);
    const keyed = s.seen.filter((x) => x.endsWith('+key'));
    expect(keyed).toEqual(['/api/teams +key', '/api/teams +key', '/api/platform/mcp/events/head +key', '/api/platform/mcp/events/stream +key', '/api/platform/mcp/events/stream +key', '/api/platform/mcp/messages +key']);
    // each keyed request came right after a proof, and no proof carried the key
    for (const [i, x] of s.seen.entries()) if (x.endsWith('+key')) expect(s.seen[i - 1]).toBe(DELIVERY_PROOF_ROUTE);
    expect(s.seen.filter((x) => x.startsWith(DELIVERY_PROOF_ROUTE))).toEqual(Array(6).fill(DELIVERY_PROOF_ROUTE));
  });

  it('sends nothing to a listener that only answers as Lattice Aspect, to a service from before the proof, or to a relay on another port', async () => {
    const s = await served();
    const impostor = await listener((req, res) => json(res, 200, { proof: 'x'.repeat(43), teams: [], epoch: 'e', head: 0 }));
    const older = await listener((req, res) => json(res, req.url?.startsWith(DELIVERY_PROOF_ROUTE) ? 404 : 200, { teams: [] }));
    const relay = await listener((req, res) => {
      http.get({ host: '127.0.0.1', port: s.port, path: req.url, agent: false }, (up) => { res.writeHead(up.statusCode ?? 502, { 'content-type': String(up.headers['content-type'] ?? 'application/json') }); up.pipe(res); }).on('error', () => res.writeHead(502).end());
    });
    // told what each is, never "updating" for ever (second review, item 2): a service with no proof route is a build from
    // before the proof, so the gateway and the app are different versions; any other answer without the proof is not proven
    for (const [target, code] of [[impostor, 'NOT_PROVEN'], [older, 'VERSION_MISMATCH'], [relay, 'NOT_PROVEN']] as const) {
      const backend = new Backend(`http://127.0.0.1:${target.port}`, undefined, 4000, s.keyFile);
      expect(await codeOf(backend.read('/api/teams', teams))).toBe(code);
      expect(await codeOf(backend.send(DELIVERY, { from: 'aura' }, z.unknown()))).toBe(code);
      expect(await codeOf(backend.eventHead())).toBe(code);
      expect(await codeOf((async () => { for await (const item of backend.eventStream('00000000-0000-4000-8000-000000000000', 0, AbortSignal.timeout(2000))) return item; })())).toBe(code);
      expect(await backend.proofState()).toBe(code === 'VERSION_MISMATCH' ? 'older' : 'refused');
      expect(target.got.every((g) => g.path === DELIVERY_PROOF_ROUTE && !g.key), JSON.stringify(target.got)).toBe(true);
    }
    // the relay reached the real service only with the proof question, never with the key
    expect(s.seen.filter((x) => x.endsWith('+key'))).toEqual([]);
  });

  it('answers an empty port as before: UPDATING while the install says so, otherwise not running', async () => {
    const s = await served(), port = await freePort();
    let updating = true;
    const backend = new Backend(`http://127.0.0.1:${port}`, undefined, 4000, s.keyFile, () => updating);
    expect(await codeOf(backend.read('/api/teams', teams))).toBe('UPDATING');
    updating = false;
    expect(await codeOf(backend.send(DELIVERY, { from: 'aura' }, z.unknown()))).toBe('BACKEND_UNAVAILABLE');
    // without a key file nothing needs proving: the read goes without a key, and the service refuses it
    const keyless = new Backend(`http://127.0.0.1:${s.port}`, undefined, 4000);
    expect(await codeOf(keyless.read('/api/teams', teams))).toBe('BACKEND_UNAVAILABLE');
    expect(s.seen).toEqual(['/api/teams']);
  });

  it('a delivery key replaced while the service runs: the gateway sends nothing and says NOT_PROVEN until the service is restarted (second review, item 8)', async () => {
    const s = await served();
    const backend = new Backend(`http://127.0.0.1:${s.port}`, undefined, 4000, s.keyFile);
    expect(await codeOf(backend.read('/api/teams', teams))).toBe('OK');
    // the gateway reads the file for each request; the service read it once, at its start
    fs.writeFileSync(s.keyFile, `${deliveryNonce()}\n`);
    expect(await codeOf(backend.read('/api/teams', teams))).toBe('NOT_PROVEN');
    expect(s.seen.filter((x) => x.endsWith('+key'))).toEqual(['/api/teams +key']);
    // a start of the service on the same data folder reads the new key, and the gateway reads from it again
    const port = await freePort(), app = createApp({ ...s.ctx, config: { ...s.config, port } });
    const again = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }) as http.Server;
    if (!again.listening) await new Promise<void>((resolve) => again.once('listening', resolve));
    cleanup.push(closing(again));
    expect(await codeOf(new Backend(`http://127.0.0.1:${port}`, undefined, 4000, s.keyFile).read('/api/teams', teams))).toBe('OK');
  });

  it('cannot be replayed: an answer collected for one nonce, for the right key and port, fails the next ask', async () => {
    const s = await served(), key = fs.readFileSync(s.keyFile, 'utf8').trim();
    let port = 0;
    const nonces: string[] = [];
    const replay = await listener((req, res) => { nonces.push(new URL(req.url ?? '/', 'http://x').searchParams.get('nonce') ?? ''); json(res, 200, { proof: deliveryProof(key, port, 'n'.repeat(43)) }); });
    port = replay.port;
    const backend = new Backend(`http://127.0.0.1:${port}`, undefined, 4000, s.keyFile);
    expect(await codeOf(backend.read('/api/teams', teams))).toBe('NOT_PROVEN');
    expect(await codeOf(backend.read('/api/teams', teams))).toBe('NOT_PROVEN');
    expect(new Set(nonces).size).toBe(2);
    expect(replay.got.some((g) => g.key)).toBe(false);
    expect(path.isAbsolute(s.keyFile)).toBe(true);
  });
});
