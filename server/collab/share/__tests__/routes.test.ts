import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { TERMINAL_LIMITS, type TerminalServerMessage } from '../../../terminal/manager.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot } from '../../projects/__tests__/standin.js';
import { ShareFeed } from '../notify.js';
import { SHARE_DOOR_ALLOWED } from '../routes.js';

/**
 * Package 6B's routes on disposable apps, the engine a stand-in through the supervisor's seam (package 2E's, unchanged;
 * the share ops answered by a wrapper on its child, as the room's routes test does): the approval token on every change
 * and the door rule for every route, read from the module's own route list; the module switched off; what is checked
 * before the engine is asked (a Terminal session that is not running, the app's own ports); how the host's refusal is
 * answered. And the service's feed of a Terminal session: bounded, repainted after it is held back, let go when the
 * engine no longer runs it.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Sharing computers, and offering, granting, typing into and opening shared terminals and previews, happen only in Lattice Aspect on the PC.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`, TID = `st_${'1'.repeat(32)}`, VID = `sv_${'2'.repeat(32)}`;
const PERSON = `pid1_${'A'.repeat(43)}`;

function shareRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => r.path.startsWith('/collab/projects/:id/terminals') || r.path.startsWith('/collab/projects/:id/previews'))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP).replace(':tid', TID).replace(':pid', VID)}` }));
}

function answerShareOps(f: Awaited<ReturnType<typeof fixture>>, answer: (op: string, body: Record<string, unknown>) => unknown) {
  const child = f.world.current!;
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !m.op?.startsWith('share.')) return send(message, callback);
    callback?.(null);
    asked.push({ op: m.op, body: JSON.parse(JSON.stringify(m.body ?? {})) });
    const result = answer(m.op, m.body ?? {});
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  return asked;
}

describe('the share routes: who may change anything', () => {
  it('every change needs the approval token and the app\'s Origin, checked before its body; reads need only the page key', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const routes = shareRoutes(f.ctx);
    const changes = routes.filter((r) => r.method !== 'get'), reads = routes.filter((r) => r.method === 'get');
    expect(changes.map((r) => r.path.replace('/collab/projects/:id', '')).sort()).toEqual([
      '/previews', '/previews/:pid/close', '/previews/:pid/grants', '/previews/:pid/open', '/previews/:pid/stop',
      '/terminals', '/terminals/:tid/control', '/terminals/:tid/grants', '/terminals/:tid/input', '/terminals/:tid/reclaim', '/terminals/:tid/stop', '/terminals/:tid/watch',
    ]);
    expect(reads.map((r) => r.path.replace('/collab/projects/:id', '')).sort()).toEqual(['/previews', '/terminals', '/terminals/:tid/attribution', '/terminals/:tid/output']);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of changes) {
      const noOrigin = await call(f.app, 'POST', r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const noToken = await call(f.app, 'POST', r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const owner = await f.act('POST', r.url, { unexpected: true });
      expect([r.path, owner.status, owner.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    for (const r of reads) {
      const got = await call(f.app, 'GET', r.url);
      expect([r.path, got.status]).toEqual([r.path, 503]);
    }
  });

  it('with the module off, every share route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = shareRoutes(ctx);
    expect(routes.length).toBe(16);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });

  it('checks before asking the engine: a Terminal session that is not running, ids, bounds; passes the app\'s own ports; maps refusals', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const asked = answerShareOps(f, (op) => {
      if (op === 'share.preview.offer') return { ok: false, code: 'not-allowed', message: 'That port is Lattice Aspect\'s own; it is never offered.' };
      if (op === 'share.terminal.grant') return { ok: true, commandKey: 'k', durability: 'rejected', code: 'unknown-resource' };
      return { ok: false, code: 'not-open', message: 'That shared project is not open in this engine.' };
    });
    const base = `/api/collab/projects/${SP}`;
    // a Terminal session this PC does not run is never offered; the engine is not asked
    const offer = await f.act('POST', `${base}/terminals`, { terminalId: 'term_nope', label: 'Build shell' });
    expect([offer.status, offer.json?.code]).toEqual([404, 'NOT_FOUND']);
    expect((await f.act('POST', `${base}/terminals`, { terminalId: '../etc', label: 'x' })).status).toBe(400);
    expect((await f.act('POST', `${base}/terminals/st_bad/grants`, { personId: PERSON, access: 'read' })).status).toBe(400);
    expect((await f.act('POST', `${base}/terminals/${TID}/input`, { data: 'x'.repeat(4097) })).status).toBe(400);
    expect((await f.act('POST', `${base}/previews`, { port: 70_000, label: 'x' })).status).toBe(400);
    expect((await f.act('GET', `${base}/terminals/${TID}/output?after=-1`)).status).toBe(400);
    expect((await f.act('POST', `${base}/terminals/${TID}/input`, { data: 'y'.repeat(20 * 1024) })).status).toBe(413);
    expect(asked).toEqual([]);
    // a preview offer carries the app's own ports for the engine to refuse
    const prev = await f.act('POST', `${base}/previews`, { port: f.ctx.config.port, label: 'The app itself' });
    expect([prev.status, prev.json?.code]).toEqual([403, 'NOT_ALLOWED']);
    expect(asked[0]!.op).toBe('share.preview.offer');
    expect(asked[0]!.body.reservedPorts).toEqual(expect.arrayContaining([f.ctx.config.port, f.ctx.config.remotePort]));
    // the host's refusal of a change: a share this person cannot see answers as one that does not exist
    const grant = await f.act('POST', `${base}/terminals/${TID}/grants`, { personId: PERSON, access: 'read' });
    expect([grant.status, grant.json?.code]).toEqual([404, 'NOT_FOUND']);
    const read = await f.act('GET', `${base}/terminals/${TID}/output`);
    expect([read.status, read.json?.code]).toEqual([409, 'NOT_OPEN']);
  });
});

describe('the share routes: the remote door', () => {
  it('a paired device reads and watches; offering, granting, control, typing, stopping and opening a preview are the PC\'s only', { timeout: 30_000 }, async () => {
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
    const routes = shareRoutes(f.ctx);
    expect([...SHARE_DOOR_ALLOWED]).toEqual(['POST /collab/projects/:id/terminals/:tid/watch']);
    for (const r of routes) {
      if (r.method === 'get') {
        const got = await viaServe('GET', r.url, { cookie });
        expect([r.path, got.status === 403]).toEqual([r.path, false]);
        continue;
      }
      const got = await viaServe('POST', r.url, { cookie, body: { unexpected: true }, headers: token });
      if (SHARE_DOOR_ALLOWED.has(`POST ${r.path}`)) expect([r.path, got.status, got.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
      else expect([r.path, got.status, got.json?.error]).toEqual([r.path, 403, DOOR_TEXT]);
      expect([r.path, (await viaServe('POST', r.url, { cookie, body: { unexpected: true } })).status]).toEqual([r.path, 403]);
    }
  });
});

describe('the service\'s feed of a Terminal session', () => {
  it('paints, carries output one op at a time, is held back past its cap, and lets go when the engine no longer runs it', { timeout: 15_000 }, async () => {
    const pushed: Array<[string, number]> = [];
    let release: (() => void) | null = null, accept = true, gone = 0, held = false;
    const feed = new ShareFeed(`st_${'3'.repeat(32)}`, async (kind, data) => {
      pushed.push([kind, data.length]);
      // the first output op is slow to answer
      if (kind === 'out' && !held) { held = true; await new Promise<void>((resolve) => { release = resolve; }); }
      return accept;
    }, () => { gone += 1; });
    const msg = (m: TerminalServerMessage) => feed.send(m);
    msg({ t: 'init', record: {} as never, scrollback: 'S'.repeat(100 * 1024), controller: false });
    await new Promise((resolve) => setImmediate(resolve));
    // the paint is the scrollback's newest part
    expect(pushed[0]).toEqual(['paint', 64 * 1024]);
    msg({ t: 'out', d: 'x'.repeat(2000) });
    await new Promise((resolve) => setImmediate(resolve));
    // while one op waits, more output waits here, bounded: past the cap the manager's own rule holds this view back
    msg({ t: 'out', d: 'y'.repeat(300 * 1024) });
    expect(feed.buffered()).toBe(TERMINAL_LIMITS.backlogBytes);
    expect(pushed.length).toBe(2);
    release!();
    await until(() => pushed.length >= 4);
    expect(pushed.slice(2).every(([k, n]) => k === 'out' && n <= 64 * 1024)).toBe(true);
    // the engine answers that it no longer runs it: the session is let go, once
    accept = false;
    msg({ t: 'out', d: 'z' });
    await until(() => gone === 1);
    msg({ t: 'out', d: 'after' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gone).toBe(1);
  });
});

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((resolve) => setTimeout(resolve, 5)); }
}
