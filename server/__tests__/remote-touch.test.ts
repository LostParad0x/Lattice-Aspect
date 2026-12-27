import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call } from './helpers.js';
import { issuesApp, key, PNG } from './issues-fixture.js';
import { createRemoteApp, serveClient } from '../app.js';
import { TOUCH_LOCAL_ONLY, isTouchPath } from '../remote/touch.js';
import type { ModuleId } from '../../shared/modules.js';

// The touch view through the remote door (Issues and Releases E, 2026-11-20; docs/issues/notes/E.md "Tests"): requests as
// Tailscale Serve forwards them (the headers measured on 2026-10-22, as remote-door.test.ts sends them). Nothing here
// reaches Tailscale, a real device or a listener: the door's app and the local app answer in process.
const HOST = 'pc.example.ts.net';
const LOGIN = 'owner@example.com';
const ORIGIN = `https://${HOST}`;
const TOUCH = '<!doctype html><title>Lattice Aspect · Issues (stand-in touch build)</title>';
const INDEX = '<!doctype html><title>Lattice Aspect (stand-in build)</title>';

type DoorOpts = { body?: unknown; raw?: Uint8Array; headers?: Record<string, string>; cookie?: string; origin?: string | null; approval?: boolean };

function fixture(modulesOff: ModuleId[] = []) {
  const { h, req } = issuesApp({ modulesOff });
  const client = path.join(h.root, 'client-build');
  fs.mkdirSync(client, { recursive: true });
  fs.writeFileSync(path.join(client, 'index.html'), INDEX);
  fs.writeFileSync(path.join(client, 'touch.html'), TOUCH);
  const token = h.ctx.orchestration.approvalToken;
  const door = h.ctx.remote ? createRemoteApp(h.ctx, { clientDir: client }) : undefined;
  const viaServe = async (method: string, url: string, o: DoorOpts = {}) => {
    const headers: Record<string, string> = {
      host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN,
      ...(o.cookie ? { cookie: o.cookie } : {}),
      ...(o.origin === null || (method === 'GET' && o.origin === undefined) ? {} : { origin: o.origin ?? ORIGIN }),
      ...(o.approval ? { 'x-agentic-os-approval': token } : {}),
      ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...o.headers,
    };
    const res = await door!.request(`https://${HOST}${url}`, { method, headers, body: o.raw ?? (o.body !== undefined ? JSON.stringify(o.body) : undefined) });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { status: res.status, json, text, headers: res.headers };
  };
  const local = (method: string, url: string, body?: unknown) => call(h.app, method, url, body, { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': token });
  const paired = async (name = 'Phone') => {
    if (!h.ctx.remote!.enabled) expect((await local('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const p = (await viaServe('POST', '/api/remote/pair', { body: { name } })).json;
    expect((await local('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const c = await viaServe('GET', `/api/remote/claim/${p.pairingId}`, { headers: { 'x-agentic-os-claim': p.claimSecret } });
    expect(c.json.state).toBe('approved');
    return { cookie: c.headers.get('set-cookie')!.split(';')[0]!, device: c.json.device as { id: string; name: string } };
  };
  return { h, req, client, door, token, viaServe, local, paired };
}

describe('the touch view is a page of the remote door only', () => {
  it('lets a paired browser browse only allowed folders on the PC', async () => {
    const f = fixture(), { cookie } = await f.paired();
    const root = path.join(f.h.root, 'picker-projects');
    fs.mkdirSync(path.join(root, 'Notes'), { recursive: true });
    f.h.config.roots = [root];
    const change = await f.viaServe('POST', '/api/setup/project-proposal-folder', { cookie, approval: true, body: {} });
    expect(change).toMatchObject({ status: 403, json: { error: 'Review this action on the PC.' } });
    const create = { parent: root, name: 'Owned' };
    expect((await f.viaServe('POST', '/api/setup/picker/folder', { cookie, body: create })).status).toBe(403);
    const url = '/api/setup/picker?kind=folder';
    expect((await f.viaServe('GET', url)).status).toBe(401);
    const top = await f.viaServe('GET', url, { cookie });
    expect(top.json.entries).toContainEqual({ name: root, path: root });
    const children = await f.viaServe('GET', url + '&path=' + encodeURIComponent(root), { cookie });
    expect(children.json.entries).toEqual([{ name: 'Notes', path: path.join(root, 'Notes') }]);
    expect((await f.viaServe('POST', '/api/setup/picker/folder', { cookie, approval: true, body: create })).json.path).toBe(path.join(root, 'Owned'));
    expect((await f.viaServe('GET', url + '&path=' + encodeURIComponent(f.h.config.dataDir), { cookie })).status).toBe(403);
  });

  it('answers a paired device at /touch, any path under it and its file name, with the page policy', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    for (const url of ['/touch', '/touch/', '/touch/issues', '/touch/issues/aos/iss_x', '/touch/releases/aos', '/touch.html']) {
      const r = await f.viaServe('GET', url, { cookie });
      expect(r.status, url).toBe(200);
      expect(r.text, url).toBe(TOUCH);
      expect(r.headers.get('content-security-policy'), url).toContain("script-src 'self'");
      expect(r.headers.get('cache-control'), url).toBe('no-store');
    }
    // the workspace is still the door's own page beside it, and a look-alike path is not the touch view
    expect((await f.viaServe('GET', '/', { cookie })).text).toBe(INDEX);
    expect((await f.viaServe('GET', '/touchy', { cookie })).text).toBe(INDEX);
    expect(['touch', 'touch/x', 'touch.html'].every(isTouchPath)).toBe(true);
    expect(['', 'touchy', 'touch.htm', 'assets/touch.js', 'x/touch'].some(isTouchPath)).toBe(false);
  });

  it('gives an unpaired device the pairing page for the touch view, and 401 for every issue read and change', async () => {
    const f = fixture();
    await f.paired();
    for (const cookie of [undefined, '__Host-aos-device=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', `aos-page-${f.h.config.port}=${f.h.ctx.page.key}`]) {
      for (const url of ['/touch', '/touch/issues', '/touch.html']) {
        const r = await f.viaServe('GET', url, cookie ? { cookie } : {});
        expect(r.status).toBe(200);
        expect(r.text).toContain('Pair this device');
        expect(r.text).not.toContain('stand-in touch build');
      }
    }
  });

  it('is never served by the local listener: the PC answers its paths with 404 and keeps its workspace', async () => {
    const f = fixture();
    expect(serveClient(f.h.app, f.client)).toBe(true);
    for (const url of ['/touch', '/touch/', '/touch/issues/aos/x', '/touch.html', '/touch%2Fissues']) {
      const res = await f.h.app.request(`http://127.0.0.1:4871${url}`);
      const text = await res.text();
      expect(res.status, url).toBe(404);
      expect(text, url).toBe(TOUCH_LOCAL_ONLY);
      expect(text).not.toContain('stand-in touch build');
    }
    const home = await f.h.app.request('http://127.0.0.1:4871/');
    expect(await home.text()).toBe(INDEX);
  });

  it('serves nothing while the door is switched off, and there is no door at all with the Remote door module off', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    expect((await f.local('POST', '/api/remote/switch', { enabled: false })).status).toBe(200);
    for (const url of ['/touch', '/touch.html', '/api/issues']) {
      const r = await f.viaServe('GET', url, { cookie });
      expect(r.status, url).toBe(503);
      expect(r.json.code).toBe('REMOTE_OFF');
    }
    const off = fixture(['remote']);
    expect(off.h.ctx.remote).toBeUndefined();
    expect(off.door).toBeUndefined();
    expect(() => createRemoteApp(off.h.ctx, { clientDir: off.client })).toThrow(/switched off/);
  });
});

describe('the touch view with the Issues and Releases module off', () => {
  it('still loads, but every issue route through the door says MODULE_OFF and health says the feature is off', async () => {
    const f = fixture(['issues']);
    const { cookie } = await f.paired();
    expect((await f.viaServe('GET', '/touch', { cookie })).text).toBe(TOUCH);
    const health = await f.viaServe('GET', '/api/health', { cookie });
    expect(health.status).toBe(200);
    expect(health.json.modules.find((m: { id: string }) => m.id === 'issues')).toMatchObject({ on: false });
    for (const [method, url, body] of [['GET', '/api/issues'], ['GET', '/api/issues/projects'], ['POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'From the phone' }], ['GET', '/api/issues/projects/aos/runtime'], ['GET', '/api/issues/aos/iss_x/evidence/ev_x/file']] as const) {
      const r = await f.viaServe(method, url, { cookie, approval: true, ...(body ? { body } : {}) });
      expect(r.status, `${method} ${url}`).toBe(404);
      expect(r.json, `${method} ${url}`).toMatchObject({ code: 'MODULE_OFF', module: 'issues' });
    }
    expect(fs.existsSync(path.join(f.h.config.dataDir, 'issues'))).toBe(false);
  });
});

describe('what the touch view files through the door', () => {
  it('is the owner via the paired device (device:<id>, via remote); a retried key makes one issue; evidence is the device\'s too', async () => {
    const f = fixture();
    const { cookie, device } = await f.paired('Pixel');
    const k = key('touch');
    const input = { idempotencyKey: k, projectId: 'aos', title: 'Crash on the phone', type: 'bug', description: 'Tapped Save.', affected: { buildLabel: 'B104' } };
    const made = await f.viaServe('POST', '/api/issues', { cookie, approval: true, body: input });
    expect(made.status).toBe(201);
    const issue = made.json.detail.issue;
    expect(issue.createdBy).toMatchObject({ kind: 'owner', id: `device:${device.id}`, via: 'remote' });
    expect(issue.createdBy.label).toContain('Pixel');
    expect(issue.source.channel).toBe('remote');
    // a timeout and a retry with the same key: the first result, one issue
    const again = await f.viaServe('POST', '/api/issues', { cookie, approval: true, body: input });
    expect(again.status).toBe(201);
    expect(again.json.replayed).toBe(true);
    expect(again.json.detail.issue.id).toBe(issue.id);
    expect((await f.viaServe('GET', '/api/issues?projectId=aos', { cookie })).json.total).toBe(1);
    // the same key with other fields is refused, never a second issue
    expect((await f.viaServe('POST', '/api/issues', { cookie, approval: true, body: { ...input, title: 'Something else' } })).status).toBe(409);

    const fileKey = key('file');
    const up = (raw: Uint8Array) => f.viaServe('POST', `/api/issues/aos/${issue.id}/evidence`, { cookie, approval: true, raw, headers: { 'content-type': 'application/octet-stream', 'x-evidence-name': 'screen.png', 'x-idempotency-key': fileKey } });
    const first = await up(PNG);
    expect(first.status).toBe(201);
    expect(first.json.evidence.addedBy).toMatchObject({ kind: 'owner', id: `device:${device.id}`, via: 'remote' });
    const retried = await up(PNG);
    expect(retried.json.replayed).toBe(true);
    expect(retried.json.evidence.id).toBe(first.json.evidence.id);
    const detail = (await f.viaServe('GET', `/api/issues/aos/${issue.id}`, { cookie })).json;
    expect(detail.issue.evidence).toHaveLength(1);
    const file = await f.viaServe('GET', `/api/issues/aos/${issue.id}/evidence/${first.json.evidence.id}/file`, { cookie });
    expect(file.status).toBe(200);
    expect(file.headers.get('content-security-policy')).toContain('sandbox');
    // each change is in the door's record as the owner's own, from that device
    const actions = f.h.ctx.store.readEvents({ entityType: 'remote', limit: 50 }).filter((e) => e.type === 'remote.action');
    expect(actions.some((e) => (e.payload as { path?: string } | undefined)?.path === '/api/issues' && e.actor.name.includes('Pixel'))).toBe(true);
  });

  it('refuses an unpaired, made-up or revoked device for reads, writes and downloads alike', async () => {
    const f = fixture();
    const { cookie } = await f.paired('Phone');
    const made = (await f.viaServe('POST', '/api/issues', { cookie, approval: true, body: { idempotencyKey: key(), projectId: 'aos', title: 'Has evidence' } })).json.detail.issue;
    const ev = (await f.viaServe('POST', `/api/issues/aos/${made.id}/evidence`, { cookie, approval: true, raw: PNG, headers: { 'content-type': 'application/octet-stream', 'x-evidence-name': 'a.png', 'x-idempotency-key': key('e') } })).json.evidence;
    const second = await f.paired('Tablet');
    expect((await f.local('POST', `/api/remote/devices/${second.device.id}/revoke`)).status).toBe(200);
    const requests: Array<[string, string, unknown?]> = [
      ['GET', '/api/issues'], ['GET', '/api/issues/projects'], ['GET', `/api/issues/aos/${made.id}`], ['GET', '/api/issues/projects/aos/builds'],
      ['GET', `/api/issues/aos/${made.id}/evidence/${ev.id}/file`], ['GET', `/api/issues/aos/${made.id}/evidence/${ev.id}/file?download=1`],
      ['POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'Should not exist' }], ['GET', '/api/page/approval'],
    ];
    for (const who of [undefined, '__Host-aos-device=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', second.cookie, `aos-page-${f.h.config.port}=${f.h.ctx.page.key}`]) {
      for (const [method, url, body] of requests) {
        const r = await f.viaServe(method, url, { ...(who ? { cookie: who } : {}), approval: true, ...(body ? { body } : {}) });
        expect(r.status, `${who ?? 'no cookie'} ${method} ${url}`).toBe(401);
        expect(r.json.code).toBe('REMOTE_UNPAIRED');
      }
    }
    expect((await f.viaServe('GET', '/api/issues', { cookie })).json.total).toBe(1);
  });

  it('refuses a paired device\'s change without the door\'s origin or this start\'s approval token', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    const body = { idempotencyKey: key(), projectId: 'aos', title: 'No token' };
    expect((await f.viaServe('POST', '/api/issues', { cookie, body })).status).toBe(403);
    expect((await f.viaServe('POST', '/api/issues', { cookie, approval: true, origin: null, body })).status).toBe(403);
    expect((await f.viaServe('POST', '/api/issues', { cookie, approval: true, origin: 'http://127.0.0.1:4871', body })).status).toBe(403);
    expect((await f.viaServe('GET', '/api/issues', { cookie })).json.total).toBe(0);
  });
});
