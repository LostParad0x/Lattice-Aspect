import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, testApp } from './helpers.js';
import { Backend, ENDPOINTS, HEALTH_WITH_CHECKS } from '../mcp-gateway/backend.js';
import { HEALTH_ROWS_MAX, descriptions, outputs } from '../mcp-gateway/contracts.js';
import { invoke } from '../mcp-gateway/tools.js';
import type { HealthReport, HealthRow } from '../../shared/health.js';

/**
 * Health in one place (upgrade plan 1.7, 2026-11-10): the MCP gateway's read-only way to see the same list. It extends
 * get_system_status with one optional result field, health; the released contract stays valid (gateway-contracts.test.ts
 * guards it), the tool still makes exactly one read of the service, and a service from before the list leaves the
 * field absent. No request leaves this process.
 */
const at = new Date().toISOString();
const base = { ok: true, name: 'agentic-os', version: '0.2.0', time: at, platform: 'win32', dataDir: 'C:\\private', vault: { available: true, path: 'C:\\private' }, memory: { canonicalWritesEnabled: false } };
const row = (id: string, state: HealthRow['state'], sentence: string, fix?: string): HealthRow => ({ id, check: id.split(':')[0]!, title: `Title of ${id}`, state, sentence, ...(fix ? { fix } : {}), ranAt: at });
const list = (rows: HealthRow[]): Pick<HealthReport, 'state' | 'counts' | 'rows'> => {
  const counts = { ok: 0, warning: 0, failing: 0, unknown: 0 };
  for (const r of rows) counts[r.state]++;
  return { state: counts.failing ? 'failing' : counts.warning ? 'warning' : 'ok', counts, rows };
};
/** A stand-in service: what its health route answers, and every read the gateway made of it. */
function backendOver(health: unknown) {
  const reads: string[] = [];
  const backend = new Backend('http://127.0.0.1:4872', async (url) => {
    const u = new URL(String(url));
    reads.push(u.pathname + u.search);
    const found = u.pathname === '/api/health' ? health : undefined;
    return new Response(JSON.stringify(found ?? { error: 'Not found' }), { status: found ? 200 : 404, headers: { 'content-type': 'application/json' } });
  });
  return { backend, reads };
}

describe('get_system_status carries the Health list', () => {
  it('hands on every row as the service ordered it: state, one sentence and the fix, in labels, in the one read it always made', async () => {
    const secret = 'sk-proj-' + 'Q'.repeat(40);
    const { backend, reads } = backendOver({ ...base, health: list([
      row('gateway', 'failing', 'The MCP gateway does not answer on port 4875, so agents that reach Lattice Aspect through it are cut off.', 'Start the gateway the way it is started on this PC.'),
      row('gateway-keys:nova', 'warning', 'The key of “nova” lapses on 2026-11-26, in 6 days; after that the gateway refuses this client.', 'Run “node scripts/rotate-nova-key.mjs” in the Lattice Aspect folder.'),
      row('home-git', 'warning', 'A .git folder sits in your home folder (C:\\Users\\someone\\.git), so every folder under it reads as part of one.', `Rename it; token=${secret}`),
      row('vault', 'ok', 'The vault can be reached (V:\\Vault).'),
    ]) });
    const answer = await invoke(backend, 'get_system_status', {});
    expect(outputs.get_system_status.safeParse(answer).success).toBe(true);
    const data = (answer as { data: { ok: boolean; health: { state: string; counts: Record<string, number>; truncated: boolean; checks: Array<{ id: string; title: string; state: string; sentence: string; fix: string | null; ranAt: string }> } } }).data;
    expect(data.ok).toBe(true);
    expect(data.health).toMatchObject({ state: 'failing', counts: { failing: 1, warning: 2, ok: 1, unknown: 0 }, truncated: false });
    expect(data.health.checks.map((c) => [c.id, c.state])).toEqual([['gateway', 'failing'], ['gateway-keys:nova', 'warning'], ['home-git', 'warning'], ['vault', 'ok']]);
    expect(data.health.checks[1]).toEqual({ id: 'gateway-keys:nova', title: 'Title of gateway-keys:nova', state: 'warning', sentence: 'The key of “nova” lapses on 2026-11-26, in 6 days; after that the gateway refuses this client.', fix: 'Run “node scripts/rotate-nova-key.mjs” in the Lattice Aspect folder.', ranAt: at });
    // a row with nothing to do says so with null; paths and anything that looks like a credential are left out
    expect(data.health.checks[3]!.fix).toBeNull();
    const text = JSON.stringify(answer);
    for (const gone of [secret, 'C:\\\\Users', 'V:\\\\Vault', 'C:\\\\private']) expect(text).not.toContain(gone);
    expect(data.health.checks[2]!.sentence).toContain('[path omitted]');
    // only the fields named: nothing else of the service's answer rides along
    for (const c of data.health.checks) expect(Object.keys(c).sort()).toEqual(['fix', 'id', 'ranAt', 'sentence', 'state', 'title']);
    // one read, of the health route, asked to carry the list
    expect(reads).toEqual(['/api/health?checks=1']);
    expect(HEALTH_WITH_CHECKS).toBe('/api/health?checks=1');
  });

  it('leaves the field absent for a service from before the list, or one whose list this gateway cannot read, and the answer is the one it was', async () => {
    const old = await invoke(backendOver(base).backend, 'get_system_status', {});
    expect(outputs.get_system_status.safeParse(old).success).toBe(true);
    expect((old as { data: object }).data).toEqual({ ok: true, name: 'agentic-os', version: '0.2.0', platform: 'win32', vaultAvailable: true, canonicalWritesEnabled: false });
    for (const odd of [{ rows: 'not a list' }, 'a string', { state: 'on fire', counts: {}, rows: [] }, { state: 'ok', counts: { ok: 1, warning: 0, failing: 0, unknown: 0 }, rows: [{ id: 'x', state: 'ok' }] }]) {
      const answer = await invoke(backendOver({ ...base, health: odd }).backend, 'get_system_status', {});
      expect(outputs.get_system_status.safeParse(answer).success).toBe(true);
      expect((answer as { data: object }).data).not.toHaveProperty('health');
    }
    // the health route itself failing is still the tool's failure, as before
    await expect(invoke(backendOver(undefined).backend, 'get_system_status', {})).rejects.toThrow('NOT_FOUND');
  });

  it('gives at most the first rows of a long list, which are the ones that are wrong, and says it was cut', async () => {
    const rows = [row('a', 'failing', 'Down.'), ...Array.from({ length: 90 }, (_, i) => row(`news:source-${i}`, 'ok', `Source ${i} is fine. ${'x'.repeat(170)}`, 'f'.repeat(200)))];
    const answer = await invoke(backendOver({ ...base, health: list(rows) }).backend, 'get_system_status', {});
    expect(outputs.get_system_status.safeParse(answer).success).toBe(true);
    const health = (answer as { data: { health: { truncated: boolean; counts: { ok: number }; checks: Array<{ id: string }> } } }).data.health;
    expect(health.checks).toHaveLength(HEALTH_ROWS_MAX);
    expect(health.checks[0]!.id).toBe('a');
    expect(health).toMatchObject({ truncated: true, counts: { ok: 90 } });
    // the longest rows there can be still fit the gateway's 64 KiB result
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(64 * 1024);
  });

  it('reads the real service\'s list through the health route, running nothing; the page\'s own polls do not carry it', async () => {
    const t = testApp();
    await call(t.app, 'POST', '/api/system/health/run', { check: 'pause' });
    const started = t.ctx.health.started;
    // with the service's delivery key, as the real gateway is set up (its reads carry it since security review H2)
    const backend = new Backend('http://127.0.0.1:4871', (url, init) => Promise.resolve(t.app.request(String(url), init as RequestInit)), 4000, path.join(t.config.dataDir, 'mcp', 'delivery.key'));
    const answer = await invoke(backend, 'get_system_status', {});
    expect(outputs.get_system_status.safeParse(answer).success).toBe(true);
    expect((answer as { data: { health: { checks: unknown[] } } }).data.health.checks).toEqual([expect.objectContaining({ id: 'pause', state: 'ok', fix: null })]);
    // without the key the gateway gets only the service's bare answer, which is no status at all
    await expect(invoke(new Backend('http://127.0.0.1:4872', (url, init) => Promise.resolve(t.app.request(String(url).replace('127.0.0.1:4872', '127.0.0.1:4871'), init as RequestInit)), 4000), 'get_system_status', {})).rejects.toThrow('BACKEND_INVALID');
    expect(t.ctx.health.started).toBe(started);

    const plain = await call(t.app, 'GET', '/api/health');
    expect(plain.json).not.toHaveProperty('health');
    const asked = await call(t.app, 'GET', '/api/health?checks=1');
    expect(Object.keys(asked.json.health).sort()).toEqual(['counts', 'rows', 'state']);
    expect(asked.json.health.rows).toEqual([expect.objectContaining({ id: 'pause', check: 'pause', state: 'ok' })]);
    expect(t.ctx.health.started).toBe(started);

    // the gateway reads the list only there: the page's own route and "run again" are not among its reads
    expect(ENDPOINTS).toContain('/api/health?checks=1');
    await expect(backend.read('/api/system/health', outputs.get_system_status)).rejects.toThrow('FORBIDDEN');
    await expect(backend.read('/api/system/health/run', outputs.get_system_status)).rejects.toThrow('FORBIDDEN');
    await expect(backend.read('/api/health?checks=2', outputs.get_system_status)).rejects.toThrow('FORBIDDEN');
    expect(descriptions.get_system_status).toMatch(/Asking runs no check and changes nothing/);
  });
});
