import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { COLLAB_DOC_CODES } from '../../../../shared/collab/ipc.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot } from '../../projects/__tests__/standin.js';
import { DOC_DOOR_ALLOWED, DOC_REFUSAL } from '../routes.js';

/**
 * Shared documents' routes (package 4E) on disposable apps, the engine a stand-in through the supervisor's seam (package
 * 2E's; the document ops are answered by a wrapper on its child, below): the approval token and the app's Origin on every
 * change and the door rule for every route, read from the module's own route list (a new document route without them
 * fails here); the module switched off; the bounds; how engine refusals and the host's refusals are answered; and the
 * folder bridge's root, checked against the attached local project's folder before the engine is asked.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Shared documents are edited, and folders bridged, only in Lattice Aspect on the PC. Through the remote door you can read, comment and suggest.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;
const DOC = `doc_${'1'.repeat(32)}`;
const DRAFT = `draft_${'2'.repeat(32)}`;
const CF = `cf_${'3'.repeat(32)}`;
const BASE = '/collab/projects/:id/docs';

/** Every document route the module registers, with its ids made concrete (valid ones, so a request reaches its body). */
function docRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => r.path.startsWith(BASE))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP).replace(':doc', DOC).replace(':draft', DRAFT).replace(':cf', CF).replace(':thread', 'th_1').replace(':sug', 'sg_1')}` }));
}

/** Answers the document ops on the stand-in engine's child, recording each; everything else goes to 2E's stand-in. */
function answerDocOps(f: Awaited<ReturnType<typeof fixture>>, answer: (op: string, body: Record<string, unknown>) => unknown) {
  const child = f.world.current!;
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !m.op?.startsWith('doc.')) return send(message, callback);
    callback?.(null);
    asked.push({ op: m.op, body: JSON.parse(JSON.stringify(m.body ?? {})) });
    const result = answer(m.op, m.body ?? {});
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  return asked;
}

describe('shared documents\' routes: who may change anything', () => {
  it('every change needs the approval token and the app\'s Origin, checked before its body; reads need only the page key', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const routes = docRoutes(f.ctx);
    const changes = routes.filter((r) => r.method !== 'get'), reads = routes.filter((r) => r.method === 'get');
    expect(changes.map((r) => r.path.replace(BASE, '')).sort()).toEqual([
      '', '/:doc/checkpoint', '/:doc/comments', '/:doc/comments/:thread/resolve', '/:doc/delete', '/:doc/rename', '/:doc/restore', '/:doc/scope',
      '/:doc/suggestions', '/:doc/suggestions/:sug/decide', '/bridge/attach', '/bridge/detach', '/bridge/resolve', '/bridge/resume',
      '/conflicts/:cf/resolve', '/drafts/:draft/resolve',
    ]);
    expect(reads.map((r) => r.path.replace(BASE, '')).sort()).toEqual(['', '/:doc/comments', '/:doc/state', '/:doc/text', '/bridge', '/conflicts', '/conflicts/:cf', '/drafts', '/drafts/:draft/text']);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of changes) {
      const noOrigin = await call(f.app, 'POST', r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.code, noOrigin.json?.error]).toEqual([r.path, 403, 'FORBIDDEN', APPROVAL_TEXT]);
      const noToken = await call(f.app, 'POST', r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const wrongToken = await call(f.app, 'POST', r.url, {}, { origin, 'x-agentic-os-approval': 'not-the-token' });
      expect([r.path, wrongToken.status]).toEqual([r.path, 403]);
      // with both, the request goes on to its strict schema
      const owner = await f.act('POST', r.url, { unexpected: true });
      expect([r.path, owner.status, owner.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    for (const r of reads) {
      const got = await call(f.app, 'GET', r.url);
      // the engine is not running here: reads answer 503, never 403
      expect([r.path, got.status]).toEqual([r.path, 503]);
    }
  });

  it('with the module off, every document route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = docRoutes(ctx);
    expect(routes.length).toBe(25);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });

  it('reads nothing above 200 KiB, refuses ids that are not ids before asking the engine, and answers each engine refusal with its own status', { timeout: 30_000 }, async () => {
    const f = await fixture();
    let next: unknown = { ok: false, code: 'not-open', message: 'That shared project is not open in this engine.' };
    const asked = answerDocOps(f, () => next);
    const docs = `/api/collab/projects/${SP}/docs`;
    const big = await f.act('POST', docs, { path: 'a.md', text: 'x'.repeat(210 * 1024) });
    expect([big.status, big.json?.code]).toEqual([413, 'TOO_LARGE']);
    expect((await f.act('POST', docs, { path: '../escape.md' })).status).toBe(400);
    expect((await f.act('POST', docs, { path: 'C:/abs.md' })).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/docs/doc_nope/text`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/sp_bad/docs`)).status).toBe(400);
    expect((await f.act('POST', `${docs}/${DOC}/comments`, { from: 5, to: 2, body: 'Backwards.' })).status).toBe(400);
    expect((await f.act('POST', `${docs}/${DOC}/comments`, { from: 0, to: 2, body: 'bell\u0007' })).status).toBe(400);
    expect((await f.act('GET', `${docs}/conflicts/cf_short`)).status).toBe(400);
    expect(asked).toEqual([]);
    // every code the engine can answer has its own row; a few through the route
    for (const c of COLLAB_DOC_CODES) expect([c, DOC_REFUSAL[c]?.[0]]).toEqual([c, expect.any(String)]);
    const refused = await f.act('POST', docs, { path: 'notes/plan.md', text: 'Hello.', requestKey: 'create-key-0001' });
    expect([refused.status, refused.json?.code]).toEqual([409, 'NOT_OPEN']);
    expect(asked.at(-1)).toEqual({ op: 'doc.create', body: { projectId: SP, path: 'notes/plan.md', scopeId: 'project', text: 'Hello.', requestKey: 'create-key-0001' } });
    next = { ok: false, code: 'not-found', message: 'There is no such document you can see.' };
    expect((await f.act('GET', `${docs}/${DOC}/text`)).status).toBe(404);
    next = { ok: false, code: 'forbidden', message: 'No.' };
    expect((await f.act('POST', `${docs}/${DOC}/rename`, { path: 'b.md' })).json?.code).toBe('NOT_ALLOWED');
    // the host's refusal of a command, once known, is the route's answer
    next = { ok: true, commandKey: 'k', durability: 'rejected', code: 'not-allowed' };
    const hostNo = await f.act('POST', `${docs}/${DOC}/delete`, {});
    expect([hostNo.status, hostNo.json?.code]).toEqual([403, 'NOT_ALLOWED']);
    next = { ok: true, commandKey: 'k', durability: 'accepted', code: null };
    const ok = await f.act('POST', `${docs}/${DOC}/restore`, {});
    expect([ok.status, ok.json?.durability]).toEqual([200, 'accepted']);
    // a bridge that is not attached reads as not attached, not as a failure
    next = { ok: false, code: 'not-attached', message: 'No folder is bridged to this project.' };
    const bridge = await f.act('GET', `${docs}/bridge`);
    expect([bridge.status, bridge.json?.attached]).toEqual([200, false]);
  });
});

describe('the folder bridge\'s root', () => {
  it('is the attached local project\'s folder or one inside it, checked before the engine is asked', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const asked = answerDocOps(f, (op) => (op === 'doc.bridge.attach' ? { ok: true, status: 'running', reason: null } : { ok: true, detached: true }));
    const url = `/api/collab/projects/${SP}/docs/bridge/attach`;
    // not attached to a local project yet
    const none = await f.act('POST', url, {});
    expect([none.status, none.json?.code]).toEqual([409, 'NO_LOCAL_FOLDER']);
    const local = await f.local('Garden plans');
    const rootPath = f.ctx.store.state.projects.find((p) => p.id === local.id)!.rootPath!;
    f.service.table.put({ sharedProjectId: SP, localProjectId: local.id, role: 'host', memberRole: 'owner', name: 'Garden plans', hostDeviceId: null, requestKey: null });
    // a folder outside it, and a way out of it, are refused here; the engine is asked nothing
    const outside = await f.act('POST', url, { root: path.dirname(rootPath) });
    expect([outside.status, outside.json?.code]).toEqual([400, 'BAD_ROOT']);
    const climbing = await f.act('POST', url, { root: path.join(rootPath, '..', 'elsewhere') });
    expect([climbing.status, climbing.json?.code]).toEqual([400, 'BAD_ROOT']);
    expect(asked).toEqual([]);
    // without a root, the local project's own folder; with one inside it, that one
    const plain = await f.act('POST', url, {});
    expect([plain.status, plain.json?.status]).toEqual([200, 'running']);
    expect(asked.at(-1)?.body).toEqual({ projectId: SP, root: fs.realpathSync.native(rootPath) });
    fs.mkdirSync(path.join(rootPath, 'docs'));
    await f.act('POST', url, { root: path.join(rootPath, 'docs') });
    expect(asked.at(-1)?.body).toEqual({ projectId: SP, root: fs.realpathSync.native(path.join(rootPath, 'docs')) });
  });
});

describe('shared documents\' routes: the remote door', () => {
  it('a paired device reads everything, comments and suggests; editing, records, drafts, conflicts and the bridge are the PC\'s only', { timeout: 30_000 }, async () => {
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

    expect([...DOC_DOOR_ALLOWED].sort()).toEqual([`POST ${BASE}/:doc/comments`, `POST ${BASE}/:doc/comments/:thread/resolve`, `POST ${BASE}/:doc/suggestions`]);
    const unchanged = () => Object.fromEntries(Object.entries(snapshot(f.config.dataDir)).filter(([k]) => !k.startsWith('remote.json')));
    const before = unchanged();
    for (const r of docRoutes(f.ctx)) {
      if (r.method === 'get') {
        const got = await viaServe('GET', r.url, { cookie });
        expect([r.path, got.status === 403]).toEqual([r.path, false]);
        continue;
      }
      const got = await viaServe('POST', r.url, { cookie, body: { unexpected: true }, headers: token });
      if (DOC_DOOR_ALLOWED.has(`POST ${r.path}`)) expect([r.path, got.status, got.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
      else expect([r.path, got.status, got.json?.error]).toEqual([r.path, 403, DOOR_TEXT]);
      const noToken = await viaServe('POST', r.url, { cookie, body: { unexpected: true } });
      expect([r.path, noToken.status]).toEqual([r.path, 403]);
    }
    expect(unchanged()).toEqual(before);
  });
});
