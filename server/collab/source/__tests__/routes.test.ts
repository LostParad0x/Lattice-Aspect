import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot } from '../../projects/__tests__/standin.js';
import { SOURCE_DOOR_ALLOWED } from '../routes.js';

/**
 * Source proposals' routes (package 4D) on disposable apps, the engine 2E's stand-in through the supervisor's seam, its
 * `source.*` ops answered by a wrapper on its child: the exact route lists; the approval token and Origin on every change,
 * checked before the body; the remote door (reads and line comments only); the module switched off; bounds and ids
 * refused before the engine is asked; the folder named from the project the shared one is attached to, and refused when
 * there is none; the engine's refusals (with a conflict's kept versions) answered with their own status.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Proposals, reviews, integration and fetching into this PC\'s checkout are done in Lattice Aspect on the PC.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;
const DEVICE = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const PROPOSAL = `${DEVICE}:c${'1'.repeat(32)}`;
const THREAD = `th_${'2'.repeat(32)}`;
const BASE = '/collab/projects/:id/source';

function sourceRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => r.path.startsWith(BASE))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP).replace(':pid', PROPOSAL).replace(':thread', THREAD)}` }));
}

function answerSourceOps(f: Awaited<ReturnType<typeof fixture>>, answer: (op: string, body: Record<string, unknown>) => unknown) {
  const child = f.world.current!;
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !m.op?.startsWith('source.')) return send(message, callback);
    callback?.(null);
    asked.push({ op: m.op, body: JSON.parse(JSON.stringify(m.body ?? {})) });
    const result = answer(m.op, m.body ?? {});
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  return asked;
}

describe('source routes: who may change anything', () => {
  it('lists exactly its routes; every change needs the approval token and Origin before its body; reads never 403', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const routes = sourceRoutes(f.ctx);
    const changes = routes.filter((r) => r.method !== 'get'), reads = routes.filter((r) => r.method === 'get');
    expect(changes.map((r) => r.path.replace(BASE, '')).sort()).toEqual([
      '/accepted/fetch', '/init', '/proposals', '/proposals/:pid/comments', '/proposals/:pid/comments/:thread/resolve', '/proposals/:pid/fetch',
      '/proposals/:pid/integrate', '/proposals/:pid/rebase', '/proposals/:pid/reject', '/proposals/:pid/reviews', '/proposals/:pid/revise', '/proposals/:pid/withdraw',
      '/proposals/from-document', '/settings',
    ]);
    expect(reads.map((r) => r.path.replace(BASE, '')).sort()).toEqual(['', '/proposals', '/proposals/:pid', '/proposals/:pid/diff']);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of changes) {
      const noOrigin = await call(f.app, 'POST', r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const noToken = await call(f.app, 'POST', r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const owner = await f.act('POST', r.url, { unexpected: true });
      // with both, the request goes on: to its strict schema, or (a route that needs the folder) to the attachment check
      expect([r.path, [400, 409].includes(owner.status)]).toEqual([r.path, true]);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    for (const r of reads) expect([r.path, (await call(f.app, 'GET', r.url)).status === 403]).toEqual([r.path, false]);
  });

  it('with the module off, every source route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = sourceRoutes(ctx);
    expect(routes.length).toBe(18);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });
});

describe('source routes: the folder, the bounds and the engine\'s answers', () => {
  it('names the attached project\'s folder, refuses without one, refuses bad ids and bodies before asking, and maps refusals', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const asked = answerSourceOps(f, (op) => {
      if (op === 'source.status') return { ok: true, accepted: null, settings: { requiredApprovals: 1 }, checkout: null, journal: false };
      if (op === 'source.rebase') return { ok: false, code: 'conflict', message: '1 file conflicts with the accepted revision.', conflicts: [{ path: 'src/tides.txt', base: { blob: 'a'.repeat(40), kept: 'b'.repeat(64) }, current: { blob: 'c'.repeat(40), kept: 'd'.repeat(64) }, proposed: { blob: 'e'.repeat(40), kept: 'f'.repeat(64) } }] };
      if (op === 'source.integrate') return { ok: false, code: 'stale', message: 'The accepted revision moved.' };
      if (op === 'source.comment') return { ok: true, threadId: THREAD, commandKey: `${DEVICE}/c${'3'.repeat(32)}`, durability: 'accepted', code: null };
      return { ok: false, code: 'not-open', message: 'That shared project is not open in this engine.' };
    });
    // no local project attached: a read says so, a route that needs the folder answers 409 NOT_ATTACHED without asking
    expect((await f.act('GET', `/api/collab/projects/${SP}/source`)).json).toMatchObject({ attached: false, accepted: null });
    expect(asked.at(-1)).toEqual({ op: 'source.status', body: { projectId: SP } });
    const none = await f.act('POST', `/api/collab/projects/${SP}/source/proposals/${PROPOSAL}/integrate`, { rev: 1 });
    expect([none.status, none.json?.code]).toEqual([409, 'NOT_ATTACHED']);
    expect(asked.filter((a) => a.op === 'source.integrate')).toEqual([]);
    // bounds and ids, before the engine is asked
    const n = asked.length;
    expect((await f.act('POST', `/api/collab/projects/${SP}/source/proposals/${PROPOSAL}/comments`, { body: 'x'.repeat(70 * 1024), replyTo: THREAD })).status).toBe(413);
    expect((await f.act('POST', `/api/collab/projects/${SP}/source/proposals/${PROPOSAL}/comments`, { body: 'Both?', replyTo: THREAD, at: { rev: 1, anchor: { path: 'a.md', line: 1, side: 'new' } } })).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/${SP}/source/proposals/${PROPOSAL}/comments`, { body: 'Where?', at: { rev: 1, anchor: { path: '../outside', line: 1, side: 'new' } } })).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/${SP}/source/proposals/${PROPOSAL}/comments`, { body: 'Where?', at: { rev: 1, anchor: { path: 'src/CON', line: 1, side: 'new' } } })).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/source/proposals/not-a-proposal`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/source/proposals?status=lost`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/source/proposals/${PROPOSAL}/diff?offset=-1`)).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/${SP}/source/proposals/${PROPOSAL}/fetch`, { branch: '../main' })).status).toBe(400);
    expect(asked.length).toBe(n);
    // a comment through the engine: its answer comes back
    const commented = await f.act('POST', `/api/collab/projects/${SP}/source/proposals/${PROPOSAL}/comments`, { body: 'The 1931 one.', replyTo: THREAD });
    expect([commented.status, commented.json?.threadId]).toEqual([200, THREAD]);

    // attached to a local project: its folder is the root every Git route names
    const local = await f.local('Harbour');
    const folder = f.ctx.store.state.projects.find((p) => p.id === local.id)!.rootPath;
    f.service.table.put({ sharedProjectId: SP, localProjectId: local.id, role: 'replica', memberRole: 'contributor', name: 'Harbour', hostDeviceId: null, requestKey: null });
    const stale = await f.act('POST', `/api/collab/projects/${SP}/source/proposals/${PROPOSAL}/integrate`, { rev: 1 });
    expect([stale.status, stale.json?.code]).toEqual([409, 'STALE']);
    expect(asked.filter((a) => a.op === 'source.integrate')).toEqual([{ op: 'source.integrate', body: { projectId: SP, proposalId: PROPOSAL, root: folder, rev: 1 } }]);
    const clash = await f.act('POST', `/api/collab/projects/${SP}/source/proposals/${PROPOSAL}/rebase`, {});
    expect([clash.status, clash.json?.code, clash.json?.conflicts?.[0]?.path]).toEqual([409, 'CONFLICT', 'src/tides.txt']);
    expect((await f.act('GET', `/api/collab/projects/${SP}/source`)).json).toMatchObject({ attached: true });
    expect(asked.at(-1)).toEqual({ op: 'source.status', body: { projectId: SP, root: folder } });
  });
});

describe('source routes: the remote door', () => {
  it('a paired device reads everything and comments on lines; every other change is the PC\'s only', { timeout: 30_000 }, async () => {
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
    expect([...SOURCE_DOOR_ALLOWED]).toEqual([`POST ${BASE}/proposals/:pid/comments`]);
    const unchanged = () => Object.fromEntries(Object.entries(snapshot(f.config.dataDir)).filter(([k]) => !k.startsWith('remote.json')));
    const before = unchanged();
    for (const r of sourceRoutes(f.ctx)) {
      if (r.method === 'get') { expect([r.path, (await viaServe('GET', r.url, { cookie })).status === 403]).toEqual([r.path, false]); continue; }
      const got = await viaServe('POST', r.url, { cookie, body: { unexpected: true }, headers: token });
      if (SOURCE_DOOR_ALLOWED.has(`POST ${r.path}`)) expect([r.path, got.status, got.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
      else expect([r.path, got.status, got.json?.error]).toEqual([r.path, 403, DOOR_TEXT]);
      expect([r.path, (await viaServe('POST', r.url, { cookie, body: { unexpected: true } })).status]).toEqual([r.path, 403]);
    }
    expect(unchanged()).toEqual(before);
  });
});
