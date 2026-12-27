import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, pageCookieOf, testApp } from '../../../__tests__/helpers.js';
import type { SharedIssueView } from '../../../../shared/collab/issues.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot } from '../../projects/__tests__/standin.js';
import { WORK_DOOR_ALLOWED } from '../routes.js';

/**
 * The routes of artifacts, shared issues and evidence (package 3C) on disposable apps, the engine a stand-in through the
 * supervisor's seam (2E's, unchanged; the work ops answered by a wrapper on its child): the approval token on every change
 * and the door rule for every route, read from the module's own route list; the module switched off; the folder an
 * artifact is read from or installed into, always this PC's own attached project's, never the request's; how a stale
 * revision is answered; and the preview, served by the Media panel's rules from the project's own content store only.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Results, shared issues and their records change only in Lattice Aspect on the PC. Through remote access you can read them, comment and download files.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;
const DEVICE = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const RECORD = `${DEVICE}:c${'1'.repeat(32)}`;
const WORK = /^\/collab\/projects\/:id\/(artifacts|issues|evidence)/;

function workRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => WORK.test(r.path))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP).replace(/:(art|ver|iss|ev)/g, RECORD)}` }));
}

function answerWorkOps(f: Awaited<ReturnType<typeof fixture>>, answer: (op: string, body: Record<string, unknown>) => unknown) {
  const child = f.world.current!;
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !/^(artifact|issue|evidence)\./.test(m.op ?? '')) return send(message, callback);
    callback?.(null);
    asked.push({ op: m.op!, body: JSON.parse(JSON.stringify(m.body ?? {})) });
    const result = answer(m.op!, m.body ?? {});
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  return asked;
}

describe('the work routes: who may change anything', () => {
  it('every change needs the approval token and the app\'s Origin before its body; reads need only the page key', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const routes = workRoutes(f.ctx);
    const strip = (p: string) => p.replace('/collab/projects/:id', '');
    const changes = routes.filter((r) => r.method !== 'get'), reads = routes.filter((r) => r.method === 'get');
    expect(changes.map((r) => strip(r.path)).sort()).toEqual([
      '/artifacts', '/artifacts/:art/comments', '/artifacts/:art/release', '/artifacts/:art/reserve', '/artifacts/:art/versions', '/artifacts/:art/versions/:ver/accept',
      '/artifacts/:art/versions/:ver/cancel', '/artifacts/:art/versions/:ver/fetch', '/artifacts/:art/versions/:ver/install', '/evidence', '/issues', '/issues/:iss/attempts',
      '/issues/:iss/fix', '/issues/:iss/transition', '/issues/:iss/update', '/issues/:iss/verify', '/issues/share',
    ]);
    expect(reads.map((r) => strip(r.path)).sort()).toEqual([
      '/artifacts', '/artifacts/:art', '/artifacts/:art/comments', '/artifacts/:art/versions/:ver/preview', '/evidence', '/evidence/:ev', '/issues', '/issues/:iss',
    ]);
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
      expect([r.path, got.status === 403]).toEqual([r.path, false]);
    }
  });

  it('with the module off, every work route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = workRoutes(ctx);
    expect(routes.length).toBe(25);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });
});

describe('the work routes: folders, refusals and previews', () => {
  it('reads and installs only in this PC\'s attached folder, checked at the boundary; without one nothing is asked of the engine', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const plan = Buffer.from('the plan, version one');
    const hash = createHash('sha256').update(plan).digest('hex');
    const blobs = path.join(f.config.dataDir, 'collab', 'projects', SP, 'blobs', hash.slice(0, 2));
    fs.mkdirSync(blobs, { recursive: true });
    fs.writeFileSync(path.join(blobs, hash), plan);
    let storeAt = path.join(blobs, hash);
    const asked = answerWorkOps(f, (op) => (op === 'artifact.create'
      ? { ok: true, artifactId: RECORD, versionId: RECORD, commandKey: `${DEVICE}/c${'1'.repeat(32)}`, durability: 'accepted', code: null }
      : { ok: true, file: storeAt, name: 'plan.pdf', path: 'docs/plan.pdf', hash, length: plan.length, mediaType: 'application/pdf', known: [hash] }));
    const create = `/api/collab/projects/${SP}/artifacts`;
    const none = await f.act('POST', create, { scopeId: 'project', path: 'docs/plan.pdf', kind: 'file' });
    expect([none.status, none.json?.code]).toEqual([409, 'NO_LOCAL_FOLDER']);
    // a path that is not a project-relative path never reaches the engine; nor does a folder or file the request names
    for (const bad of ['../plan.pdf', 'C:/Users/x/plan.pdf', '/etc/passwd', 'docs\\plan.pdf', 'con', 'docs/.git/x']) {
      expect([bad, (await f.act('POST', create, { scopeId: 'project', path: bad, kind: 'file' })).status]).toEqual([bad, 400]);
    }
    expect((await f.act('POST', create, { scopeId: 'project', path: 'docs/plan.pdf', kind: 'file', file: 'C:/elsewhere/x' })).status).toBe(400);
    expect(asked).toEqual([]);
    const local = await f.local('Harbour models');
    f.service.table.put({ sharedProjectId: SP, localProjectId: local.id, role: 'host', memberRole: 'owner', name: 'Harbour models', hostDeviceId: null, requestKey: null });
    const folder = f.ctx.store.state.projects.find((p) => p.id === local.id)!.rootPath!;
    // the file must be there, inside the folder
    const missing = await f.act('POST', create, { scopeId: 'project', path: 'docs/plan.pdf', kind: 'file' });
    expect([missing.status, missing.json?.code]).toEqual([404, 'NOT_FOUND']);
    fs.mkdirSync(path.join(folder, 'docs'));
    fs.writeFileSync(path.join(folder, 'docs', 'plan.pdf'), plan);
    const made = await f.act('POST', create, { scopeId: 'project', path: 'docs/plan.pdf', kind: 'file', requestKey: 'create-key-0001' });
    expect([made.status, made.json?.artifactId]).toEqual([200, RECORD]);
    expect(asked.at(-1)).toEqual({ op: 'artifact.create', body: { projectId: SP, file: fs.realpathSync(path.join(folder, 'docs', 'plan.pdf')), scopeId: 'project', path: 'docs/plan.pdf', kind: 'file', note: '', requestKey: 'create-key-0001' } });
    // installing: the engine verifies (deep), the service copies the store's bytes into the attached folder
    fs.rmSync(path.join(folder, 'docs'), { recursive: true });
    const inst = await f.act('POST', `/api/collab/projects/${SP}/artifacts/${RECORD}/versions/${RECORD}/install`, {});
    expect([inst.status, inst.json]).toEqual([200, { path: 'docs/plan.pdf', hash, replaced: false }]);
    expect(asked.at(-1)).toEqual({ op: 'artifact.local', body: { projectId: SP, artifactId: RECORD, versionId: RECORD, deep: true } });
    expect(fs.readFileSync(path.join(folder, 'docs', 'plan.pdf'))).toEqual(plan);
    // local work is not replaced unasked; a store file the engine names outside this project's store is never copied
    fs.writeFileSync(path.join(folder, 'docs', 'plan.pdf'), 'my edits');
    const kept = await f.act('POST', `/api/collab/projects/${SP}/artifacts/${RECORD}/versions/${RECORD}/install`, {});
    expect([kept.status, kept.json?.code]).toEqual([409, 'LOCAL_CHANGES']);
    storeAt = path.join(f.root, 'stray.bin');
    fs.writeFileSync(storeAt, plan);
    const stray = await f.act('POST', `/api/collab/projects/${SP}/artifacts/${RECORD}/versions/${RECORD}/install`, { replace: true });
    expect([stray.status, stray.json?.code]).toEqual([409, 'NOT_HERE']);
    expect(fs.readFileSync(path.join(folder, 'docs', 'plan.pdf'), 'utf8')).toBe('my edits');
  });
  it('answers a stale revision 409 CONFLICT with the record as it is now, and maps the engine\'s refusals', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const current: SharedIssueView = {
      issueId: RECORD, scopeId: 'project', title: 'Theirs', description: '', type: 'bug', priority: 'medium', status: 'ready', resolution: null, duplicateOf: null, criteria: [], owners: [],
      dependsOn: [], links: [], policy: 'check', attempts: [], currentAttemptId: null, verifications: [], verification: { state: 'unverified', kind: null, label: 'Not verified' }, history: [],
      evidence: 0, createdBy: { personId: `pid1_${'A'.repeat(43)}`, deviceId: DEVICE, agent: null }, at: 1, revision: 3, local: null,
    };
    let next: unknown = { ok: true, commandKey: `${DEVICE}/c${'2'.repeat(32)}`, durability: 'rejected', code: 'revision-conflict', current };
    answerWorkOps(f, () => next);
    const stale = await f.act('POST', `/api/collab/projects/${SP}/issues/${RECORD}/update`, { expectedRevision: 2, set: { title: 'Mine' } });
    expect([stale.status, stale.json?.code, stale.json?.current]).toEqual([409, 'CONFLICT', current]);
    next = { ok: false, code: 'corrupt', message: 'This device\'s copy of that version is damaged; it is fetched again.' };
    const local = await f.local('Harbour models');
    f.service.table.put({ sharedProjectId: SP, localProjectId: local.id, role: 'host', memberRole: 'owner', name: 'Harbour models', hostDeviceId: null, requestKey: null });
    const inst = await f.act('POST', `/api/collab/projects/${SP}/artifacts/${RECORD}/versions/${RECORD}/install`, {});
    expect([inst.status, inst.json?.code]).toEqual([409, 'CORRUPT']);
    next = { ok: false, code: 'not-found', message: 'There is no such artifact on this device.' };
    expect((await f.act('GET', `/api/collab/projects/${SP}/artifacts/${RECORD}`)).status).toBe(404);
  });

  it('previews only the Media panel\'s kinds, within its limits, from the project\'s own content store', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const blobs = path.join(f.config.dataDir, 'collab', 'projects', SP, 'blobs', 'ab');
    fs.mkdirSync(blobs, { recursive: true });
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const inside = path.join(blobs, 'ab'.repeat(32));
    fs.writeFileSync(inside, png);
    const outside = path.join(f.root, 'stray.png');
    fs.writeFileSync(outside, png);
    let local = { ok: true, file: inside, name: 'photo.png', path: 'images/photo.png', hash: 'ab'.repeat(32), length: png.length, mediaType: 'image/png', known: ['ab'.repeat(32)] };
    answerWorkOps(f, () => local);
    const url = `/api/collab/projects/${SP}/artifacts/${RECORD}/versions/${RECORD}/preview`;
    const res = await f.app.request(`http://127.0.0.1:4871${url}`, { headers: { cookie: pageCookieOf(f.ctx) } });
    expect(res.status).toBe(200);
    expect([res.headers.get('content-type'), res.headers.get('x-content-type-options'), res.headers.get('content-security-policy')?.includes('sandbox')]).toEqual(['image/png', 'nosniff', true]);
    expect(Buffer.from(await res.arrayBuffer()).equals(png)).toBe(true);
    local = { ...local, file: outside };
    expect((await f.act('GET', url)).json?.code).toBe('NOT_HERE');
    local = { ...local, file: inside, name: 'tool.exe', path: 'bin/tool.exe' };
    expect((await f.act('GET', url)).status).toBe(415);
    local = { ...local, name: 'photo.png', length: 200 * 1024 * 1024 };
    expect((await f.act('GET', url)).status).toBe(413);
  });
});

describe('the work routes: the remote door', () => {
  it('a paired device reads everything, comments and fetches; every other change is the PC\'s only', { timeout: 30_000 }, async () => {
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
    const base = '/collab/projects/:id';
    expect([...WORK_DOOR_ALLOWED].sort()).toEqual([`POST ${base}/artifacts/:art/comments`, `POST ${base}/artifacts/:art/versions/:ver/cancel`, `POST ${base}/artifacts/:art/versions/:ver/fetch`]);
    const unchanged = () => Object.fromEntries(Object.entries(snapshot(f.config.dataDir)).filter(([k]) => !k.startsWith('remote.json')));
    const before = unchanged();
    for (const r of workRoutes(f.ctx)) {
      if (r.method === 'get') {
        const got = await viaServe('GET', r.url, { cookie });
        expect([r.path, got.status === 403]).toEqual([r.path, false]);
        continue;
      }
      const got = await viaServe('POST', r.url, { cookie, body: { unexpected: true }, headers: token });
      if (WORK_DOOR_ALLOWED.has(`POST ${r.path}`)) expect([r.path, got.status, got.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
      else expect([r.path, got.status, got.json?.error]).toEqual([r.path, 403, DOOR_TEXT]);
      const noToken = await viaServe('POST', r.url, { cookie, body: { unexpected: true } });
      expect([r.path, noToken.status]).toEqual([r.path, 403]);
    }
    expect(unchanged()).toEqual(before);
  });
});
