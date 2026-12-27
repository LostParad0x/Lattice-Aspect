import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot } from '../../projects/__tests__/standin.js';

/**
 * The hosting and recovery routes (package 7A) on disposable apps, the engine a stand-in through the supervisor's seam
 * (package 2E's, its ops answered by a wrapper on its child, as the agents' test does): the exact route list; the
 * approval token and Origin on every change, checked before its body; the module switched off; ids and bodies checked
 * before the engine is asked; a refusal answered with its own status; every change refused through the remote door.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Moving hosting and recovering a project happen only in Lattice Aspect on the PC.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;
const ITEM = `rc_${'1'.repeat(32)}`;
const DEVICE = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';

function hostingRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => r.path.startsWith('/collab/projects/:id/hosting') || r.path.startsWith('/collab/projects/:id/recovery'))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP).replace(':item', ITEM)}` }));
}

function answerOps(f: Awaited<ReturnType<typeof fixture>>, answer: (op: string, body: Record<string, unknown>) => unknown) {
  const child = f.world.current!;
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !(m.op?.startsWith('hosting.') || m.op?.startsWith('recovery.'))) return send(message, callback);
    callback?.(null);
    asked.push({ op: m.op, body: JSON.parse(JSON.stringify(m.body ?? {})) });
    const result = answer(m.op, m.body ?? {});
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  return asked;
}

describe('the hosting routes: who may change anything', () => {
  it('lists exactly its routes; every change needs the approval token and the app\'s Origin before its body; reads never 403', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const routes = hostingRoutes(f.ctx);
    expect(routes.map((r) => `${r.method.toUpperCase()} ${r.path.replace('/collab/projects/:id', '')}`).sort()).toEqual([
      'GET /hosting', 'GET /recovery', 'GET /recovery/reconcile',
      'POST /hosting/move', 'POST /hosting/move/cancel', 'POST /hosting/ready', 'POST /hosting/standby',
      'POST /recovery/join', 'POST /recovery/recognise', 'POST /recovery/reconcile/:item', 'POST /recovery/recover', 'POST /recovery/repoint',
    ]);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of routes.filter((x) => x.method !== 'get')) {
      const noOrigin = await call(f.app, 'POST', r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const noToken = await call(f.app, 'POST', r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const owner = await f.act('POST', r.url, { unexpected: true });
      expect([r.path, owner.status, owner.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    for (const r of routes.filter((x) => x.method === 'get')) {
      const got = await call(f.app, 'GET', r.url);
      expect([r.path, got.status === 503]).toEqual([r.path, true]);
    }
  });

  it('with the module off, every hosting route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = hostingRoutes(ctx);
    expect(routes.length).toBe(12);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });

  it('checks ids and bodies before asking the engine, passes the owner\'s ask through, and answers what was not done with its reason', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const asked = answerOps(f, (op) => {
      if (op === 'hosting.move') return { ok: true, done: false, code: 'not-ready', detail: 'That device is not connected to this project now.', moveId: null };
      if (op === 'hosting.standby') return { ok: true, done: true, code: null, detail: null };
      if (op === 'recovery.recover') return { ok: true, done: false, reasons: ['This device holds no copy of the project\'s history.'], incarnationId: null };
      return { ok: false, code: 'not-open', message: 'That shared project is not open in this engine.' };
    });
    expect((await f.act('POST', `/api/collab/projects/sp_nope/hosting/standby`, { deviceId: DEVICE })).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/${SP}/hosting/standby`, { deviceId: 'not-a-device' })).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/${SP}/recovery/recover`, { confirm: false })).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/${SP}/recovery/reconcile/rc_nope`, { accept: true })).status).toBe(400);
    const big = await f.act('POST', `/api/collab/projects/${SP}/recovery/repoint`, { peerId: DEVICE, addrs: ['x'.repeat(8000)] });
    expect([big.status, big.json?.code]).toEqual([413, 'TOO_LARGE']);
    expect(asked).toEqual([]);
    expect((await f.act('POST', `/api/collab/projects/${SP}/hosting/standby`, { deviceId: DEVICE })).status).toBe(200);
    const move = await f.act('POST', `/api/collab/projects/${SP}/hosting/move`, { to: DEVICE });
    expect([move.status, move.json?.code, move.json?.reason, move.json?.error]).toEqual([409, 'NOT_DONE', 'not-ready', 'That device is not connected to this project now.']);
    const recover = await f.act('POST', `/api/collab/projects/${SP}/recovery/recover`, { confirm: true });
    expect([recover.status, recover.json?.code]).toEqual([409, 'NOT_DONE']);
    expect(asked).toEqual([
      { op: 'hosting.standby', body: { projectId: SP, deviceId: DEVICE } },
      { op: 'hosting.move', body: { projectId: SP, to: DEVICE } },
      { op: 'recovery.recover', body: { projectId: SP, confirm: true } },
    ]);
    const closed = await f.act('GET', `/api/collab/projects/${SP}/hosting`);
    expect([closed.status, closed.json?.code]).toEqual([409, 'NOT_OPEN']);
  });
});

describe('the hosting routes: the remote door', () => {
  it('a paired device reads hosting and recovery; every change is the PC\'s only', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const client = path.join(f.root, 'client-build');
    fs.mkdirSync(client, { recursive: true });
    fs.writeFileSync(path.join(client, 'index.html'), '<!doctype html><title>Lattice Aspect (stand-in build)</title>');
    const door = createRemoteApp(f.ctx, { clientDir: client });
    const served = { host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN };
    const viaServe = async (method: string, url: string, o: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) => {
      const headers: Record<string, string> = { ...served, ...(o.cookie ? { cookie: o.cookie } : {}), ...(method === 'GET' ? {} : { origin: DOOR_ORIGIN }), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers };
      const res = await door.request(`https://${HOST}${url}`, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
      const text = await res.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
      return { status: res.status, json };
    };
    expect((await f.act('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const p = (await viaServe('POST', '/api/remote/pair', { body: { name: 'iPad' } })).json;
    expect((await f.act('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const claim = await door.request(`https://${HOST}/api/remote/claim/${p.pairingId}`, { headers: { ...served, 'x-agentic-os-claim': p.claimSecret } });
    const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
    const token = { 'x-agentic-os-approval': f.ctx.orchestration.approvalToken };
    const unchanged = () => Object.fromEntries(Object.entries(snapshot(f.config.dataDir)).filter(([k]) => !k.startsWith('remote.json')));
    const before = unchanged();
    for (const r of hostingRoutes(f.ctx)) {
      if (r.method === 'get') {
        const got = await viaServe('GET', r.url, { cookie });
        expect([r.path, got.status === 403]).toEqual([r.path, false]);
        continue;
      }
      const got = await viaServe('POST', r.url, { cookie, body: {}, headers: token });
      expect([r.path, got.status, got.json?.error]).toEqual([r.path, 403, DOOR_TEXT]);
    }
    expect(unchanged()).toEqual(before);
  });
});
