// Caps (test/helpers.ts): one libp2p node (the service's relay), two HTTP servers at once (its API and its metrics),
// everything on 127.0.0.1, every test with its own time limit, everything stopped in afterEach.
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../src/log.js';
import { startService } from '../src/service.js';
import { call, cleanup, countNode, countServers, onCleanup, testConfig } from './helpers.js';

afterEach(cleanup, 15000);

describe('the whole service', () => {
  it('serves health, readiness and metrics (with no ids in them), and stops gracefully', { timeout: 20000 }, async () => {
    const config = testConfig({ RELAY_METRICS_PORT: '0' });
    countNode();
    const release = countServers(2);
    const lines: string[] = [];
    const service = await startService(config, { log: createLogger({ write: (l) => lines.push(l) }) });
    onCleanup(async () => { await service.stop(); release(); });

    const port = service.apiPort(), metricsPort = service.metricsPort()!;
    expect((await call(port, 'GET', '/healthz')).json).toEqual({ ok: true });
    expect((await call(port, 'GET', '/readyz')).json).toEqual({ ok: true, checks: { relay: true, state: true, grants: true } });
    const token = service.grants.issue({ ttlSeconds: 600 }).token;
    await call(port, 'PUT', '/v1/records/h7Kq2vXnR4tY8bW1zLm9pA3s', { token, body: { ttlSeconds: 60, blob: 'b3BhcXVl' } });

    const metrics = await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`, { signal: AbortSignal.timeout(5000) })).text();
    expect(metrics).toContain('# TYPE http_requests_total counter');
    expect(metrics).toMatch(/http_requests_total\{route="\/v1\/records\/:handle",status="201"\} 1/);
    expect(metrics).toMatch(/records_stored 1/);
    expect(metrics).toMatch(/relay_reservations_active 0/);
    expect(metrics).not.toContain(service.relay.peerId.toString());
    expect(metrics).not.toMatch(/g_[A-Za-z0-9_-]{16}/);
    expect(metrics).not.toContain('h7Kq2vXnR4tY8bW1zLm9pA3s');
    expect((await fetch(`http://127.0.0.1:${metricsPort}/other`, { signal: AbortSignal.timeout(5000) })).status).toBe(404);
    // the API port does not serve metrics, so the proxy in front of it cannot expose them
    expect((await call(port, 'GET', '/metrics')).status).toBe(404);

    await service.stop();
    release();
    expect(service.relay.listening()).toBe(false);
    await expect(fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3000) })).rejects.toThrow();
    expect(lines.some((l) => l.includes('"msg":"service stopped"'))).toBe(true);
    expect(lines.join('\n')).not.toContain(config.grantSecret);
  });
});
