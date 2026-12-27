import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { Backend } from '../mcp-gateway/backend.js';
import { readBackendState, watchBackend } from '../mcp-gateway/backend-state.js';
import { deliveryKeyFile } from '../platform/mcp-inbox.js';
import { readGatewayBackend, waitForGatewayReads } from '../../scripts/release-restart.mjs';
import { testApp } from './helpers.js';

// What the gateway says about its reads, for the install's check (review of claude/upgrade-sec-reads, finding 5,
// 2026-11-10): the real writer (server/mcp-gateway/backend-state.ts) against a real service, read the way the install reads
// it (scripts/release-restart.mjs). Free loopback ports and temporary files of the test's own; nothing reaches the real app.
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const until = async (check: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); return check(); };

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}
async function served() {
  const t = testApp(), port = await freePort();
  const server = serve({ fetch: createApp({ ...t.ctx, config: { ...t.config, port } }).fetch, hostname: '127.0.0.1', port }) as http.Server;
  if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  cleanup.push(close);
  return { port, keyFile: deliveryKeyFile(t.config.dataDir), close };
}
function watching(origin: string, keyFile: string | undefined, gatewayPort: number) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aos-gw-state-')), 'gateway-backend.json');
  const watch = watchBackend({ backend: new Backend(origin, undefined, 2000, keyFile), port: gatewayPort, file, fastMs: 50, slowMs: 50 });
  cleanup.push(() => watch.stop());
  return { file, watch };
}

describe('the gateway says whether it can read from the service with its key (backend-state.ts)', () => {
  it('writes "proven" for a service that proves it holds the delivery key, in the shape the install reads, and the install accepts it', async () => {
    const s = await served(), gatewayPort = await freePort(), since = Date.now() - 1000;
    const { file } = watching(`http://127.0.0.1:${s.port}`, s.keyFile, gatewayPort);
    expect(await until(() => readBackendState(file)?.state === 'proven')).toBe(true);
    const written = readBackendState(file)!;
    expect(written).toMatchObject({ version: 1, pid: process.pid, port: gatewayPort, backend: s.port, state: 'proven' });
    // the install's reader takes exactly this file, and nothing in it is a key
    expect(readGatewayBackend(file)).toEqual(written);
    expect(fs.readFileSync(file, 'utf8')).not.toContain(fs.readFileSync(s.keyFile, 'utf8').trim());
    expect(await waitForGatewayReads({ file, gatewayPort, servicePort: s.port, since, limitMs: 2000, everyMs: 50 })).toEqual({ ok: true });
    // another gateway port, or another service port, is not this gateway's word
    expect((await waitForGatewayReads({ file, gatewayPort: gatewayPort + 1, servicePort: s.port, since, limitMs: 100, everyMs: 50 })).ok).toBe(false);
    expect(await waitForGatewayReads({ file, gatewayPort, servicePort: s.port + 1, since, limitMs: 100, everyMs: 50 })).toEqual({ ok: false, kind: 'port', why: `it reads from port ${s.port}, not ${s.port + 1}` });
  });

  it('says "absent" once the service is gone, with the time it changed, and the install says so in plain words', async () => {
    const s = await served(), gatewayPort = await freePort();
    const { file } = watching(`http://127.0.0.1:${s.port}`, s.keyFile, gatewayPort);
    expect(await until(() => readBackendState(file)?.state === 'proven')).toBe(true);
    const provenSince = readBackendState(file)!.since;
    await s.close();
    expect(await until(() => readBackendState(file)?.state === 'absent')).toBe(true);
    expect(Date.parse(readBackendState(file)!.since)).toBeGreaterThanOrEqual(Date.parse(provenSince));
    expect(await waitForGatewayReads({ file, gatewayPort, servicePort: s.port, since: Date.now() - 1000, limitMs: 200, everyMs: 50 })).toEqual({ ok: false, kind: 'absent', why: 'it finds nothing listening on the service\'s port' });
  });

  it('says "older" for a build from before the proof (no proof route), which the install calls different versions, never an intruder (second review, item 2)', async () => {
    const s = await served(), carried: boolean[] = [];
    const older = http.createServer((req, res) => { carried.push(!!req.headers['x-agentic-os-mcp-delivery']); res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' })); });
    await new Promise<void>((resolve) => older.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => { older.close(() => resolve()); older.closeAllConnections(); }));
    const port = (older.address() as net.AddressInfo).port, gatewayPort = await freePort();
    const { file } = watching(`http://127.0.0.1:${port}`, s.keyFile, gatewayPort);
    expect(await until(() => readBackendState(file)?.state === 'older')).toBe(true);
    const said = await waitForGatewayReads({ file, gatewayPort, servicePort: port, since: Date.now() - 1000, limitMs: 200, everyMs: 50 });
    expect(said).toMatchObject({ ok: false, kind: 'older-build' });
    expect(said.why).toMatch(/is from before the gateway's key check \(2026-11-10\) and the gateway runs newer code: the two are different versions/);
    expect(said.why).not.toMatch(/without proving|something answers/);
    expect(carried.every((c) => !c)).toBe(true);
  });

  it('says "refused" for a listener that answers without the proof, and "unavailable" with no key to ask with; the key goes nowhere', async () => {
    const s = await served(), carried: boolean[] = [];
    const impostor = http.createServer((req, res) => { carried.push(!!req.headers['x-agentic-os-mcp-delivery']); res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ proof: 'x'.repeat(43) })); });
    await new Promise<void>((resolve) => impostor.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => { impostor.close(() => resolve()); impostor.closeAllConnections(); }));
    const refused = watching(`http://127.0.0.1:${(impostor.address() as net.AddressInfo).port}`, s.keyFile, await freePort());
    expect(await until(() => readBackendState(refused.file)?.state === 'refused')).toBe(true);
    expect(carried.length).toBeGreaterThan(0);
    expect(carried.every((c) => !c)).toBe(true);
    const keyless = watching(`http://127.0.0.1:${s.port}`, undefined, await freePort());
    expect(await until(() => readBackendState(keyless.file)?.state === 'unavailable')).toBe(true);
  });

  it('is not believed from a gateway that is gone, or from a file in another shape', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-gw-state-')), file = path.join(dir, 'gateway-backend.json'), at = new Date().toISOString();
    // a PID nothing runs as (the highest Windows hands out is far below this)
    fs.writeFileSync(file, JSON.stringify({ version: 1, pid: 2_000_000_000, port: 40875, backend: 40871, state: 'proven', checkedAt: at, since: at }));
    expect((await waitForGatewayReads({ file, gatewayPort: 40875, servicePort: 40871, since: 0, limitMs: 100, everyMs: 50 })).ok).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ version: 1, pid: process.pid, port: 40875, backend: 40871, state: 'proven', checkedAt: at, since: at, extra: true }));
    expect(readGatewayBackend(file)).toBeUndefined();
    expect(readBackendState(file)).toBeUndefined();
  });
});
