import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, pageCookieOf, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot } from '../../projects/__tests__/standin.js';
import { backupFile, lifecycleDir } from '../files.js';

/**
 * Package 7B's routes on disposable apps, the engine 2E's stand-in through the supervisor's seam (its lifecycle ops
 * answered by a wrapper on its child, as the room's test does): the approval token and Origin on every change, read from
 * the module's own route list; the remote door refusing every change and both downloads; the module switched off; the
 * bounds; uploads kept under an id the route makes and removed whatever the engine answers; a download read from the
 * package's own folder by a checked id; and how a refusal and a refused change are answered.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'A project\'s lifecycle, backups and exports change only in Lattice Aspect on the PC.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;
const BK = `bk_${'1'.repeat(32)}`, EX = `ex_${'2'.repeat(32)}`;
const BASE = '/collab/projects/:id/lifecycle';

function lifecycleRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => r.path.startsWith(BASE))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP).replace(':backup', BK).replace(':export', EX)}` }));
}

function answerLifecycleOps(f: Awaited<ReturnType<typeof fixture>>, answer: (op: string, body: Record<string, unknown>) => unknown) {
  const child = f.world.current!;
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !m.op?.startsWith('lifecycle.')) return send(message, callback);
    callback?.(null);
    asked.push({ op: m.op, body: JSON.parse(JSON.stringify(m.body ?? {})) });
    const result = answer(m.op, m.body ?? {});
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  return asked;
}

const upload = async (f: Awaited<ReturnType<typeof fixture>>, url: string, bytes: Uint8Array, headers: Record<string, string> = {}) => {
  const res = await f.app.request(`http://127.0.0.1:4871${url}`, { method: 'POST', headers: { ...ownerAct(f.ctx), 'content-type': 'application/octet-stream', cookie: pageCookieOf(f.ctx), ...headers }, body: bytes });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
};

describe('the lifecycle routes: who may change anything', () => {
  it('lists its routes; every change needs the approval token and the app\'s Origin before its body; reads need only the page key', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const routes = lifecycleRoutes(f.ctx);
    const changes = routes.filter((r) => r.method !== 'get'), reads = routes.filter((r) => r.method === 'get');
    expect(changes.map((r) => r.path.replace(BASE, '')).sort()).toEqual([
      '/archive', '/backups', '/delete', '/export', '/import', '/leave', '/leave-session', '/ownership/accept', '/ownership/cancel', '/ownership/offer',
      '/remove-copy', '/restore', '/restore-backup', '/resume-hosting', '/retention', '/retention/run', '/stop-hosting',
    ]);
    expect(reads.map((r) => r.path.replace(BASE, '')).sort()).toEqual(['/access', '/admin', '/audit', '/backups', '/backups/:backup', '/exports/:export', '/ownership', '/retention']);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of changes) {
      const noOrigin = await call(f.app, 'POST', r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const noToken = await call(f.app, 'POST', r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const wrong = await call(f.app, 'POST', r.url, {}, { origin, 'x-agentic-os-approval': 'not-the-token' });
      expect([r.path, wrong.status]).toEqual([r.path, 403]);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    for (const r of reads) {
      const got = await call(f.app, 'GET', r.url);
      expect([r.path, got.status === 403]).toEqual([r.path, false]);
    }
  });

  it('with the module off, every lifecycle route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = lifecycleRoutes(ctx);
    expect(routes.length).toBe(25);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });

  it('checks bodies and ids before asking the engine, and answers refusals and refused changes with their own status', { timeout: 30_000 }, async () => {
    const f = await fixture();
    let next: unknown = { ok: false, code: 'not-open', message: 'That shared project is not open on this device.' };
    const asked = answerLifecycleOps(f, () => next);
    const base = `/api/collab/projects/${SP}/lifecycle`;
    expect((await f.act('POST', `${base}/leave`, { keepDrafts: 'yes' })).status).toBe(400);
    expect((await f.act('POST', `${base}/delete`, { confirmName: 'x', retainDays: 99999, export: false })).status).toBe(400);
    expect((await f.act('POST', `${base}/backups`, { passphrase: 'short' })).status).toBe(400);
    expect((await f.act('POST', `${base}/ownership/offer`, { to: 'not-a-person' })).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/sp_bad/lifecycle/archive`, {})).status).toBe(400);
    expect((await f.act('GET', `${base}/access`)).status).toBe(400);
    expect((await f.act('GET', `${base}/access?scope=project&resource=r`)).status).toBe(400);
    expect((await f.act('GET', `${base}/audit?limit=999`)).status).toBe(400);
    expect((await f.act('POST', `${base}/archive`, { note: 'x'.repeat(20 * 1024) })).status).toBe(413);
    expect(asked).toEqual([]);
    const refused = await f.act('POST', `${base}/archive`, { note: 'Winter' });
    expect([refused.status, refused.json?.code]).toEqual([409, 'NOT_OPEN']);
    expect(asked).toEqual([{ op: 'lifecycle.archive', body: { projectId: SP, note: 'Winter' } }]);
    next = { ok: true, commandKey: 'k', durability: 'rejected', code: 'project-closed' };
    const closed = await f.act('POST', `${base}/archive`, {});
    expect([closed.status, closed.json?.code]).toEqual([409, 'PROJECT_CLOSED']);
    next = { ok: false, code: 'has-members', message: 'Others hold it.', otherMembers: 2 };
    const held = await f.act('POST', `${base}/remove-copy`, { projectId: SP, keepDrafts: true });
    expect([held.status, held.json?.code, held.json?.otherMembers]).toEqual([409, 'HAS_MEMBERS', 2]);
    expect(asked.at(-1)).toEqual({ op: 'lifecycle.copy.remove', body: { projectId: SP, confirm: SP, keepDrafts: true } });
  });

  it('keeps an uploaded file under an id it makes, hands only that id on, and removes the file whatever the engine answers', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const asked = answerLifecycleOps(f, () => ({ ok: false, code: 'wrong-passphrase', message: 'The passphrase is wrong, or the backup was changed.' }));
    const url = `/api/collab/projects/${SP}/lifecycle/restore-backup`;
    const noPass = await upload(f, url, new Uint8Array([1, 2, 3]));
    expect([noPass.status, noPass.json?.code]).toEqual([400, 'BAD_REQUEST']);
    const got = await upload(f, url, new Uint8Array([1, 2, 3]), { 'x-lattice-passphrase': 'a passphrase long enough' });
    expect([got.status, got.json?.code]).toEqual([400, 'WRONG_PASSPHRASE']);
    expect(asked.map((a) => a.op)).toEqual(['lifecycle.backup.restore']);
    expect(String(asked[0]!.body.incomingId)).toMatch(/^in_[0-9a-f]{32}$/);
    const incoming = path.join(lifecycleDir(path.join(f.config.dataDir, 'collab')), 'incoming');
    expect(fs.existsSync(incoming) ? fs.readdirSync(incoming) : []).toEqual([]);
  });

  it('serves a backup file from its own folder by a checked id, PC only', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const file = backupFile(path.join(f.config.dataDir, 'collab'), SP, BK);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from('LATTICE-PROJBACK-stand-in'));
    const res = await f.app.request(`http://127.0.0.1:4871/api/collab/projects/${SP}/lifecycle/backups/${BK}`, { headers: { cookie: pageCookieOf(f.ctx) } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/attachment; filename="lattice-aspect-project-/);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('LATTICE-PROJBACK-stand-in');
    expect((await call(f.app, 'GET', `/api/collab/projects/${SP}/lifecycle/backups/bk_nope`)).status).toBe(400);
    expect((await call(f.app, 'GET', `/api/collab/projects/${SP}/lifecycle/backups/bk_${'3'.repeat(32)}`)).status).toBe(404);
  });
});

describe('the lifecycle routes: the remote door', () => {
  it('a paired device reads the views; every change and both downloads are the PC\'s only', { timeout: 30_000 }, async () => {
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
    for (const r of lifecycleRoutes(f.ctx)) {
      if (r.method === 'get') {
        const got = await viaServe('GET', r.url, { cookie });
        const download = r.path.endsWith('/:backup') || r.path.endsWith('/:export');
        expect([r.path, got.status === 403, download ? got.json?.error : null]).toEqual([r.path, download, download ? DOOR_TEXT : null]);
        continue;
      }
      const got = await viaServe('POST', r.url, { cookie, body: {}, headers: token });
      expect([r.path, got.status, got.json?.error]).toEqual([r.path, 403, DOOR_TEXT]);
    }
    expect(unchanged()).toEqual(before);
  });
});
