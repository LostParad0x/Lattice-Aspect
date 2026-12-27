import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { call, testApp } from './helpers.js';
import { createRemoteApp } from '../app.js';
import { DEVICE_COOKIE, RemoteAccess } from '../remote/devices.js';
import { pageProof, readPageKey } from '../lib/page-key.js';
import { Store } from '../store.js';
import { findRepoRoot } from '../config.js';

// The remote door (docs/REMOTE-COMPANION.md): requests as Tailscale Serve forwards them, with the headers measured on
// 2026-10-22 (Host kept, X-Forwarded-*, Tailscale-User-Login). Nothing here reaches Tailscale or a real device.
const HOST = 'pc.example.ts.net';
const LOGIN = 'owner@example.com';
const ORIGIN = `https://${HOST}`;
const LOCAL = 'http://127.0.0.1:4871';

type DoorOpts = { body?: unknown; headers?: Record<string, string>; cookie?: string; login?: string | null; host?: string; origin?: string | null; proto?: string | null };

function fixture() {
  const t = testApp({ vault: true, vaultFiles: { '03 - Projects/Note.md': '# Note' } });
  const client = path.join(t.root, 'client-build');
  fs.mkdirSync(client, { recursive: true });
  fs.writeFileSync(path.join(client, 'index.html'), '<!doctype html><title>Lattice Aspect (stand-in build)</title>');
  const door = createRemoteApp(t.ctx, { clientDir: client });
  const token = t.ctx.orchestration.approvalToken;
  const viaServe = async (method: string, url: string, o: DoorOpts = {}) => {
    const host = o.host ?? HOST;
    const headers: Record<string, string> = {
      host,
      'x-forwarded-host': host,
      'x-forwarded-for': '100.64.0.7',
      ...(o.proto === null ? {} : { 'x-forwarded-proto': o.proto ?? 'https' }),
      ...(o.login === null ? {} : { 'tailscale-user-login': o.login ?? LOGIN, 'tailscale-user-name': 'Paradox' }),
      ...(o.cookie ? { cookie: o.cookie } : {}),
      ...(o.origin === null || (method === 'GET' && o.origin === undefined) ? {} : { origin: o.origin ?? ORIGIN }),
      ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...o.headers,
    };
    const res = await door.request(`https://${host}${url}`, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, text, headers: res.headers };
  };
  const local = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => call(t.app, method, url, body, { origin: LOCAL, 'x-agentic-os-approval': token, ...headers });
  const page = (cookie: string) => ({ cookie, headers: { 'x-agentic-os-approval': token } });
  const switchOn = async () => expect((await local('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
  const pair = (name = 'iPad', o: DoorOpts = {}) => viaServe('POST', '/api/remote/pair', { body: { name }, ...o });
  const claim = (id: string, secret: string, o: DoorOpts = {}) => viaServe('GET', `/api/remote/claim/${id}`, { ...o, headers: { 'x-agentic-os-claim': secret, ...o.headers } });
  const paired = async (name = 'iPad') => {
    if (!t.ctx.remote.enabled) await switchOn();
    const p = (await pair(name)).json;
    expect((await local('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const c = await claim(p.pairingId, p.claimSecret);
    expect(c.json.state).toBe('approved');
    return { cookie: c.headers.get('set-cookie')!.split(';')[0]!, device: c.json.device as { id: string; name: string }, pairing: p };
  };
  return { ...t, door, token, viaServe, local, page, switchOn, pair, claim, paired };
}

describe('remote door: the checks in order', () => {
  it('answers 503 while the switch is off, pages and API alike', async () => {
    const f = fixture();
    for (const url of ['/api/health', '/', '/remote-pair.js']) {
      const r = await f.viaServe('GET', url);
      expect(r.status).toBe(503);
      expect(r.json.code).toBe('REMOTE_OFF');
    }
    expect((await f.pair()).status).toBe(503);
  });

  it('refuses a wrong host: loopback, a foreign name, and after pinning any other ts.net name', async () => {
    const f = fixture();
    await f.switchOn();
    for (const host of ['evil.example', '127.0.0.1:4873', 'localhost:4873', '[::1]:4873', 'ts.net', 'pc.ts.net.evil.example']) expect((await f.viaServe('GET', '/api/health', { host })).status).toBe(403);
    // before the first pairing any machine.tailnet.ts.net name gets as far as the cookie check
    expect((await f.viaServe('GET', '/api/health', { host: 'other-pc.example.ts.net' })).status).toBe(401);
    expect((await f.viaServe('GET', '/api/health', { host: `${HOST}:443` })).status).toBe(401);
    const { cookie } = await f.paired();
    expect((await f.viaServe('GET', '/api/health', { cookie })).status).toBe(200);
    expect((await f.viaServe('GET', '/api/health', { cookie, host: 'other-pc.example.ts.net' })).status).toBe(403);
    expect(f.ctx.remote.status().pinned).toMatchObject({ host: HOST, login: LOGIN });
  });

  it('refuses a missing or wrong Tailscale login, and anything but HTTPS through Serve', async () => {
    const f = fixture();
    await f.switchOn();
    expect((await f.viaServe('GET', '/api/health', { login: null })).status).toBe(403);
    expect((await f.viaServe('GET', '/api/health', { proto: null })).status).toBe(403);
    expect((await f.viaServe('GET', '/api/health', { proto: 'http' })).status).toBe(403);
    const { cookie } = await f.paired();
    // once pinned, only that login, even with a valid device cookie
    expect((await f.viaServe('GET', '/api/health', { cookie, login: 'someone@github' })).status).toBe(403);
    expect((await f.viaServe('GET', '/api/health', { cookie, login: null })).status).toBe(403);
    expect((await f.pair('Laptop', { login: 'someone@github' })).status).toBe(403);
  });

  it('without a device cookie: API calls get 401, pages get the pairing page and its script', async () => {
    const f = fixture();
    await f.switchOn();
    const api = await f.viaServe('GET', '/api/health');
    expect(api.status).toBe(401);
    expect(api.json.code).toBe('REMOTE_UNPAIRED');
    expect((await f.viaServe('POST', '/api/projects', { body: { name: 'x' } })).status).toBe(401);
    expect((await f.viaServe('GET', '/api/remote/status')).status).toBe(401);
    // the reads the PC's page key guards (security review H2) are a paired device's alone through the door; the page key
    // means nothing here
    for (const url of ['/api/vault/note?path=03%20-%20Projects%2FNote.md', '/api/agents', '/api/export', '/api/files/roots', '/api/platform/mcp/conversations']) {
      for (const cookie of [undefined, `aos-page-${f.config.port}=${f.ctx.page.key}`]) expect((await f.viaServe('GET', url, cookie ? { cookie } : {})).status, url).toBe(401);
    }
    for (const url of ['/', '/index.html', '/workspace/anything']) {
      const r = await f.viaServe('GET', url);
      expect(r.status).toBe(200);
      expect(r.text).toContain('Pair this device');
      expect(r.text).not.toContain('stand-in build');
      expect(r.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(r.text).not.toMatch(/<script>[^<]/);
    }
    const js = await f.viaServe('GET', '/remote-pair.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('javascript');
    // an invalid or made-up cookie counts as none
    expect((await f.viaServe('GET', '/api/health', { cookie: `${DEVICE_COOKIE}=${'A'.repeat(43)}` })).status).toBe(401);
    expect((await f.viaServe('GET', '/api/health', { cookie: `${DEVICE_COOKIE}=nonsense` })).status).toBe(401);
  });
});

describe('remote door: the Home Screen app (2026-10-22)', () => {
  const files: Array<[string, string]> = [['/manifest.webmanifest', 'application/manifest+json'], ['/apple-touch-icon.png', 'image/png'], ['/icon-192.png', 'image/png'], ['/icon-512.png', 'image/png']];
  it('an unpaired device gets the manifest and icons, and still nothing else', async () => {
    const f = fixture();
    await f.switchOn();
    for (const [url, type] of files) {
      const r = await f.viaServe('GET', url);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain(type);
    }
    const manifest = (await f.viaServe('GET', '/manifest.webmanifest')).json;
    expect(manifest).toMatchObject({ id: '/', name: 'Lattice Aspect', short_name: 'Lattice Aspect', start_url: '/', scope: '/', display: 'standalone' });
    expect(manifest.icons.map((i: { sizes: string }) => i.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
    // everything else is unchanged: API 401, other pages the pairing page, and files beside them not served
    expect((await f.viaServe('GET', '/api/health')).status).toBe(401);
    for (const url of ['/index.html', '/icon-1024.png', '/manifest.webmanifest/x']) expect((await f.viaServe('GET', url)).text).toContain('Pair this device');
    expect((await f.viaServe('POST', '/manifest.webmanifest', { body: {} })).status).toBe(401);
  });

  it('the manifest is still refused with the switch off, another login or another host', async () => {
    const f = fixture();
    expect((await f.viaServe('GET', '/manifest.webmanifest')).status).toBe(503);
    await f.paired();
    expect((await f.viaServe('GET', '/manifest.webmanifest', { login: 'someone@github' })).status).toBe(403);
    expect((await f.viaServe('GET', '/manifest.webmanifest', { host: 'other-pc.example.ts.net' })).status).toBe(403);
    expect((await f.viaServe('GET', '/manifest.webmanifest', { login: null })).status).toBe(403);
  });

  it('the app page and the pairing page carry the Home Screen tags', () => {
    for (const file of ['client/index.html', 'client/public/remote-pair.html']) {
      const html = fs.readFileSync(path.join(findRepoRoot(), file), 'utf8');
      for (const tag of ['rel="manifest" href="/manifest.webmanifest"', 'rel="apple-touch-icon" href="/apple-touch-icon.png"', 'name="apple-mobile-web-app-title" content="Lattice Aspect"', 'name="apple-mobile-web-app-capable" content="yes"', 'name="mobile-web-app-capable" content="yes"', 'name="apple-mobile-web-app-status-bar-style" content="black"', 'name="theme-color"']) expect(html, `${file}: ${tag}`).toContain(tag);
    }
  });
});

describe('remote door: pairing', () => {
  it('pair returns a code and a claim secret; a claim before approval is pending and sets nothing', async () => {
    const f = fixture();
    await f.switchOn();
    const r = await f.pair();
    expect(r.status).toBe(201);
    expect(r.json.code).toMatch(/^[A-HJ-NP-Z2-9]{3}-[A-HJ-NP-Z2-9]{3}$/);
    expect(r.json.claimSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const c = await f.claim(r.json.pairingId, r.json.claimSecret);
    expect(c.status).toBe(200);
    expect(c.json.state).toBe('pending');
    expect(c.headers.get('set-cookie')).toBeNull();
    // the wrong secret, or another login, finds nothing
    expect((await f.claim(r.json.pairingId, 'B'.repeat(43))).status).toBe(404);
    expect((await f.claim(r.json.pairingId, r.json.claimSecret, { host: 'other-pc.example.ts.net' })).status).toBe(404);
    // the PC sees the request with its code, name and login, never its secret
    const st = (await f.local('GET', '/api/remote/status')).json;
    expect(st.pairings[0]).toMatchObject({ id: r.json.pairingId, code: r.json.code, name: 'iPad', login: LOGIN, host: HOST, state: 'pending', from: '100.64.0.7' });
    expect(JSON.stringify(st)).not.toContain(r.json.claimSecret);
    // a pairing request needs the page's own origin, and is not a route on the PC
    expect((await f.pair('iPad', { origin: 'https://evil.example' })).status).toBe(403);
    expect((await f.local('POST', '/api/remote/pair', { name: 'iPad' })).status).toBe(404);
  });

  it('approval and switching on through the door are refused, even for a paired device', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    const second = (await f.pair('iPhone')).json;
    expect((await f.viaServe('POST', `/api/remote/pairings/${second.pairingId}/approve`, { ...f.page(cookie), body: {} })).status).toBe(403);
    expect((await f.viaServe('POST', '/api/remote/reset', { ...f.page(cookie), body: {} })).status).toBe(403);
    expect((await f.viaServe('POST', `/api/remote/pairings/${second.pairingId}/approve`, { body: {} })).status).toBe(401);
    expect((await f.claim(second.pairingId, second.claimSecret)).json.state).toBe('pending');
    // turning it off from the door is allowed, turning it on is not
    const off = await f.viaServe('POST', '/api/remote/switch', { ...f.page(cookie), body: { enabled: true } });
    expect(off.status).toBe(403);
    expect((await f.local('POST', `/api/remote/pairings/${second.pairingId}/deny`)).status).toBe(200);
    expect((await f.claim(second.pairingId, second.claimSecret)).json.state).toBe('denied');
  });

  it('a local approval lets the claim set the cookie once; a second claim gets nothing', async () => {
    const f = fixture();
    await f.switchOn();
    const p = (await f.pair()).json;
    // approving needs the PC page's origin and this start's approval token
    expect((await f.local('POST', `/api/remote/pairings/${p.pairingId}/approve`, undefined, { 'x-agentic-os-approval': 'stale' })).status).toBe(403);
    expect((await call(f.app, 'POST', `/api/remote/pairings/${p.pairingId}/approve`, undefined, { 'x-agentic-os-approval': f.token })).status).toBe(403);
    expect((await f.local('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const first = await f.claim(p.pairingId, p.claimSecret);
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ state: 'approved', device: { name: 'iPad' } });
    const set = first.headers.get('set-cookie')!;
    expect(set).toMatch(new RegExp(`^${DEVICE_COOKIE}=[A-Za-z0-9_-]{43}; Max-Age=7776000; Path=/; Secure; HttpOnly; SameSite=Strict$`));
    const again = await f.claim(p.pairingId, p.claimSecret);
    expect(again.status).toBe(410);
    expect(again.headers.get('set-cookie')).toBeNull();
    const cookie = set.split(';')[0]!;
    const health = await f.viaServe('GET', '/api/health', { cookie });
    expect(health.status).toBe(200);
    expect(health.json.ok).toBe(true);
    const st = (await f.viaServe('GET', '/api/remote/status', { cookie })).json;
    expect(st).toMatchObject({ viaDoor: true, pinned: { host: HOST, login: LOGIN } });
    expect(st.devices).toEqual([expect.objectContaining({ name: 'iPad', login: LOGIN, current: true })]);
    expect(st.pairings[0].state).toBe('claimed');
  });

  it('an expired pairing cannot be approved or claimed', async () => {
    const f = fixture();
    await f.switchOn();
    const p = (await f.pair()).json;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      expect((await f.claim(p.pairingId, p.claimSecret)).json.state).toBe('expired');
      expect((await f.local('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(409);
      expect((await f.local('GET', '/api/remote/status')).json.pairings[0].state).toBe('expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('limits pairing requests: three waiting at once, five in ten minutes', async () => {
    const f = fixture();
    await f.switchOn();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await f.pair(`Device ${i}`);
      expect(r.status).toBe(201);
      ids.push(r.json.pairingId);
    }
    const busy = await f.pair('Device 3');
    expect(busy.status).toBe(429);
    expect(busy.json.error).toMatch(/already waiting/);
    expect((await f.local('POST', `/api/remote/pairings/${ids[0]}/deny`)).status).toBe(200);
    expect((await f.local('POST', `/api/remote/pairings/${ids[1]}/deny`)).status).toBe(200);
    expect((await f.pair('Device 4')).status).toBe(201);
    const many = await f.pair('Device 5');
    expect(many.status).toBe(429);
    expect(many.json.error).toMatch(/Too many/);
  });
});

describe('remote door: a paired device', () => {
  it('gives the approval token only to a paired device: the PC page key and the tab link mean nothing here', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    const pageKey = `aos-page-${f.config.port}=${f.ctx.page.key}`;
    for (const o of [{}, { cookie: pageKey }, { cookie: 'made-up=1' }]) {
      const r = await f.viaServe('GET', '/api/page/approval', o);
      expect(r.status).toBe(401);
      expect(r.text).not.toContain(f.token);
    }
    // the tab link is refused through the door even with the right code and a paired device, and sets nothing
    const entered = await f.viaServe('GET', `/api/page/enter?code=${f.ctx.page.entry}`, { cookie });
    expect(entered.status).toBe(403);
    expect(entered.headers.get('set-cookie')).toBeNull();
    // a page key does not stand in for a device on the door's loopback address, and a device cookie does not count on the PC
    expect((await call(f.app, 'GET', '/api/page/approval', undefined, { cookie })).status).toBe(403);
  });

  it('answers the service proof only on the PC: through the door, unpaired or paired, nothing (security review H1)', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    const nonce = 'n'.repeat(43), proof = pageProof(f.ctx.page.key, f.config.port, nonce);
    const unpaired = await f.viaServe('GET', `/api/page/proof?nonce=${nonce}`);
    const paired = await f.viaServe('GET', `/api/page/proof?nonce=${nonce}`, { cookie });
    expect([unpaired.status, paired.status]).toEqual([401, 404]);
    for (const r of [unpaired, paired]) expect(r.text).not.toContain(proof);
    expect((await call(f.app, 'GET', `/api/page/proof?nonce=${nonce}`, undefined, { cookie: '' })).json).toEqual({ proof, start: f.ctx.page.start });
  });

  it('Settings › Modules through the door: the report says so, and the door and the gateway are turned on only on the PC (upgrade plan 5.2)', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    const read = await f.viaServe('GET', '/api/modules', { cookie });
    expect([read.status, read.json.viaDoor]).toEqual([200, true]);
    expect((await f.local('GET', '/api/modules')).json.viaDoor).toBe(false);
    for (const [id, label] of [['remote', 'Remote door'], ['mcp-gateway', 'MCP gateway']]) {
      const r = await f.viaServe('POST', `/api/modules/${id}`, { body: { on: true }, ...f.page(cookie) });
      expect([id, r.status, r.json.error]).toEqual([id, 403, `${label} is turned on only in Lattice Aspect on the PC.`]);
    }
    // any other module, and turning one off, works from here as on the PC
    const voice = await f.viaServe('POST', '/api/modules/voice', { body: { on: false }, ...f.page(cookie) });
    expect([voice.status, voice.json.viaDoor, voice.json.changed]).toEqual([200, true, 'voice']);
  });

  it('reads and changes through the door with its origin and the approval token, and each change is recorded', async () => {
    const f = fixture();
    const { cookie, device } = await f.paired();
    // the app's pages, with the door's own wss:// host in the page policy
    const index = await f.viaServe('GET', '/', { cookie });
    expect(index.text).toContain('stand-in build');
    expect(index.headers.get('content-security-policy')).toContain(`connect-src 'self' wss://${HOST}`);
    // a paired device reads this start's token as the PC's page does: its cookie is the proof, and the status routes hold none
    expect((await f.viaServe('GET', '/api/page/approval', { cookie })).json.token).toBe(f.token);
    for (const url of ['/api/orchestration/status', '/api/managed/status']) expect((await f.viaServe('GET', url, { cookie })).text).not.toContain(f.token);
    // a plain change, and one that needs the approval token (the vault editing setting)
    const project = await f.viaServe('POST', '/api/projects', { cookie, body: { name: 'Made from the iPad' } });
    expect(project.status).toBe(201);
    const vault = await f.viaServe('PUT', '/api/files/vault-writable', { ...f.page(cookie), body: { folders: ['03 - Projects'] } });
    expect(vault.status).toBe(200);
    expect(vault.json.folders).toEqual(['03 - Projects']);
    // without the token, or without an Origin, nothing changes and nothing is recorded as done
    expect((await f.viaServe('PUT', '/api/files/vault-writable', { cookie, body: { folders: [] } })).status).toBe(403);
    expect((await f.viaServe('POST', '/api/projects', { cookie, origin: null, body: { name: 'no origin' } })).status).toBe(403);
    const actions = f.ctx.store.readEvents({ entityType: 'remote' }).filter((e) => e.type === 'remote.action');
    expect(actions.map((e) => [e.payload?.method, e.payload?.path, e.payload?.status])).toEqual([['POST', '/api/projects', 201], ['PUT', '/api/files/vault-writable', 200]]);
    for (const e of actions) expect(e).toMatchObject({ entityType: 'remote', entityId: device.id, actor: { kind: 'user', name: 'You via iPad' }, payload: { deviceId: device.id } });
    // the status names it among the recent remote actions
    expect((await f.local('GET', '/api/remote/status')).json.events.some((e: any) => e.type === 'remote.action' && e.actor === 'You via iPad')).toBe(true);
  });

  it('creates a managed agent through the door exactly as on the PC (the approval-token route, records only)', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    const work = path.join(f.root, 'work');
    fs.mkdirSync(work);
    const project = (await f.local('POST', '/api/projects', { name: 'Scratch', rootPath: work })).json;
    const create = (key: string) => ({ idempotencyKey: key, provider: 'claude', title: 'From the iPad', projectId: project.id, config: { model: 'claude-sonnet-5-5', policy: 'review', trustRuntime: true } });
    const pc = await f.local('POST', '/api/managed/sessions', create('pc-create-0001'));
    const door = await f.viaServe('POST', '/api/managed/sessions', { ...f.page(cookie), body: create('door-create-0001') });
    expect(door.status).toBe(pc.status);
    expect(door.json.error).toBe(pc.json.error);
    if (pc.status === 200) expect(door.json).toMatchObject({ provider: 'claude', title: 'From the iPad' });
    // the same availability reaches both pages
    expect((await f.viaServe('GET', '/api/managed/status', { cookie })).json.availability).toEqual((await f.local('GET', '/api/managed/status')).json.availability);
  });

  it('refuses a loopback origin on the door and the remote origin on the local listener', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    expect((await f.viaServe('POST', '/api/projects', { cookie, origin: LOCAL, body: { name: 'x' } })).status).toBe(403);
    expect((await f.viaServe('PUT', '/api/files/vault-writable', { ...f.page(cookie), origin: LOCAL, body: { folders: ['03 - Projects'] } })).status).toBe(403);
    expect((await f.viaServe('POST', '/api/projects', { cookie, origin: 'https://other-pc.example.ts.net', body: { name: 'x' } })).status).toBe(403);
    expect((await call(f.app, 'POST', '/api/projects', { name: 'x' }, { origin: ORIGIN })).status).toBe(403);
    expect((await call(f.app, 'PUT', '/api/files/vault-writable', { folders: ['03 - Projects'] }, { origin: ORIGIN, 'x-agentic-os-approval': f.token })).status).toBe(403);
    expect((await call(f.app, 'GET', '/api/health', undefined, { host: HOST })).status).toBe(403);
    expect(f.ctx.store.state.projects.some((p) => p.name === 'x')).toBe(false);
  });

  it('a revoked device gets 401 and the pairing page; a paired device may revoke others and turn the door off', async () => {
    const f = fixture();
    const ipad = await f.paired('iPad');
    const phone = await f.paired('iPhone');
    expect((await f.viaServe('POST', `/api/remote/devices/${phone.device.id}/revoke`, { ...f.page(ipad.cookie), body: {} })).status).toBe(200);
    expect((await f.viaServe('GET', '/api/health', { cookie: phone.cookie })).status).toBe(401);
    expect((await f.viaServe('GET', '/', { cookie: phone.cookie })).text).toContain('Pair this device');
    const renamed = await f.viaServe('PATCH', `/api/remote/devices/${ipad.device.id}`, { ...f.page(ipad.cookie), body: { name: 'iPad Pro' } });
    expect(renamed.json.devices.find((d: any) => d.id === ipad.device.id)).toMatchObject({ name: 'iPad Pro', current: true });
    expect((await f.local('POST', `/api/remote/devices/${ipad.device.id}/revoke`)).status).toBe(200);
    expect((await f.viaServe('GET', '/api/health', { cookie: ipad.cookie })).status).toBe(401);
    const third = await f.paired('Laptop');
    const off = await f.viaServe('POST', '/api/remote/switch', { ...f.page(third.cookie), body: { enabled: false } });
    expect(off.status).toBe(200);
    expect(off.json.enabled).toBe(false);
    expect((await f.viaServe('GET', '/api/health', { cookie: third.cookie })).status).toBe(503);
    const kinds = f.ctx.store.readEvents({ entityType: 'remote' }).map((e) => `${e.type} ${e.actor.name}`);
    expect(kinds).toContain('remote.device.revoked You via iPad');
    expect(kinds).toContain('remote.switched You via Laptop');
  });

  it('remote.json keeps hashes only: no device token or claim secret on disk', async () => {
    const f = fixture();
    await f.switchOn();
    const p = (await f.pair()).json;
    await f.local('POST', `/api/remote/pairings/${p.pairingId}/approve`);
    const c = await f.claim(p.pairingId, p.claimSecret);
    const token = c.headers.get('set-cookie')!.split(';')[0]!.split('=')[1]!;
    const files = [f.ctx.remote.file, `${f.ctx.remote.file}.bak`].filter((x) => fs.existsSync(x)).map((x) => fs.readFileSync(x, 'utf8'));
    expect(files.length).toBeGreaterThan(0);
    for (const text of files) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(p.claimSecret);
    }
    expect(JSON.parse(files[0]!).devices[0].tokenHash).toMatch(/^[a-f0-9]{64}$/);
    const events = fs.readFileSync(path.join(f.config.dataDir, 'events.jsonl'), 'utf8');
    expect(events).not.toContain(token);
    expect(events).not.toContain(p.claimSecret);
  });
});

describe('remote door: its state across restarts', () => {
  it('keeps the switch and the paired devices; an unreadable file is set aside with the door off, a newer one left alone', () => {
    const f = testApp();
    const dir = f.config.dataDir;
    f.ctx.remote.setEnabled(true, { kind: 'user', name: 'user' });
    const again = new RemoteAccess({ dataDir: dir, store: new Store(dir), port: 4873 });
    expect(again.enabled).toBe(true);
    fs.writeFileSync(again.file, '{ not json');
    const broken = new RemoteAccess({ dataDir: dir, store: new Store(dir), port: 4873 });
    expect(broken.enabled).toBe(false);
    expect(fs.readdirSync(dir).some((n) => n.startsWith('remote.json.unreadable-'))).toBe(true);
    fs.writeFileSync(again.file, JSON.stringify({ version: 2, enabled: true, devices: [], pairings: [] }));
    const newer = new RemoteAccess({ dataDir: dir, store: new Store(dir), port: 4873 });
    expect(newer.enabled).toBe(false);
    expect(newer.status().unavailable).toMatch(/newer/);
    expect(() => newer.setEnabled(false, { kind: 'user', name: 'user' })).toThrow(/newer/);
    expect(JSON.parse(fs.readFileSync(again.file, 'utf8')).version).toBe(2);
  });
});

describe('remote door: the listener', () => {
  const free = async () => {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    return port;
  };
  const send = (port: number, method: string, url: string, headers: Record<string, string>, body?: unknown) =>
    new Promise<{ status: number; json: any; cookie?: string }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) } : {}) } }, (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null, cookie: res.headers['set-cookie']?.[0]?.split(';')[0] }));
      });
      req.on('error', reject);
      req.end(data);
    });
  const upgrade = (port: number, headers: Record<string, string>) =>
    new Promise<number>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/terminals/term_x/socket', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
      req.on('response', (res) => resolve(res.statusCode ?? 0));
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode ?? 101);
      });
      req.on('error', () => resolve(-1));
      req.end();
    });

  it('listens only while on, admits terminal sockets with a device cookie, survives a restart and reports a taken port', async () => {
    const { startServer } = await import('../start.js');
    const t = testApp();
    const config = { ...t.config, port: await free(), remotePort: await free() };
    const opts = { config, seedReal: false, discoverVault: false, activityBackground: false } as Parameters<typeof startServer>[0];
    let service = await startServer(opts);
    const localHeaders = { host: `127.0.0.1:${config.port}`, origin: `http://127.0.0.1:${config.port}` };
    // as the PC's page asks and changes things, over a real socket: with the page key's cookie, which survives the restart below
    const pageHeaders = { ...localHeaders, cookie: `aos-page-${config.port}=${readPageKey(config.dataDir)}` };
    const approvalToken = async () => (await send(config.port, 'GET', '/api/page/approval', pageHeaders)).json.token;
    const serve = (cookie?: string) => ({ host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-proto': 'https', 'x-forwarded-for': '100.64.0.7', 'tailscale-user-login': LOGIN, origin: ORIGIN, ...(cookie ? { cookie } : {}) });
    try {
      // off: nothing listens on the door's port
      expect(await upgrade(config.remotePort, serve())).toBe(-1);
      const token = await approvalToken();
      expect((await send(config.port, 'GET', '/api/page/approval', localHeaders)).status).toBe(403);
      // over a real socket too, a read without the page key gets nothing (security review H2), and the bare health only its build
      expect((await send(config.port, 'GET', '/api/remote/status', localHeaders)).status).toBe(403);
      expect(Object.keys((await send(config.port, 'GET', '/api/health', localHeaders)).json).sort()).toEqual(['name', 'ok', 'version']);
      const on = await send(config.port, 'POST', '/api/remote/switch', { ...pageHeaders, 'x-agentic-os-approval': token }, { enabled: true });
      expect(on.json.door).toMatchObject({ port: config.remotePort });
      await vi.waitFor(async () => expect((await send(config.port, 'GET', '/api/remote/status', pageHeaders)).json.door.listening).toBe(true));
      const p = (await send(config.remotePort, 'POST', '/api/remote/pair', serve(), { name: 'iPad' })).json;
      await send(config.port, 'POST', `/api/remote/pairings/${p.pairingId}/approve`, { ...pageHeaders, 'x-agentic-os-approval': token });
      const cookie = (await send(config.remotePort, 'GET', `/api/remote/claim/${p.pairingId}`, { ...serve(), 'x-agentic-os-claim': p.claimSecret })).cookie!;
      expect(cookie).toMatch(new RegExp(`^${DEVICE_COOKIE}=`));
      // terminal sockets: no cookie, a loopback origin, another login: refused; a paired device: admitted as usual
      expect(await upgrade(config.remotePort, serve())).toBe(401);
      expect(await upgrade(config.remotePort, { ...serve(cookie), origin: `http://127.0.0.1:${config.port}` })).toBe(403);
      expect(await upgrade(config.remotePort, { ...serve(cookie), 'tailscale-user-login': 'someone@github' })).toBe(403);
      expect(await upgrade(config.remotePort, { ...serve(cookie), host: `127.0.0.1:${config.remotePort}` })).toBe(403);
      const ws = new WebSocket(`ws://127.0.0.1:${config.remotePort}/api/terminals/term_x/socket`, { origin: ORIGIN, headers: serve(cookie) });
      const first = await new Promise<string>((resolve, reject) => {
        ws.once('message', (d) => resolve(String(d)));
        ws.once('error', reject);
      });
      expect(JSON.parse(first)).toMatchObject({ t: 'error' });
      ws.close();
      // the local listener still refuses the door's origin for its sockets, and a device cookie is no page key there
      expect(await upgrade(config.port, { ...pageHeaders, origin: ORIGIN })).toBe(403);
      expect(await upgrade(config.port, { ...localHeaders, cookie })).toBe(403);
      // the switch and the device survive a restart: the door listens from the start
      await service.stop();
      service = await startServer(opts);
      expect((await send(config.port, 'GET', '/api/remote/status', pageHeaders)).json.door.listening).toBe(true);
      expect((await send(config.remotePort, 'GET', '/api/health', serve(cookie))).status).toBe(200);
      // off from the PC: the door stops listening
      const token2 = await approvalToken();
      expect(token2).not.toBe(token);
      await send(config.port, 'POST', '/api/remote/switch', { ...pageHeaders, 'x-agentic-os-approval': token2 }, { enabled: false });
      await vi.waitFor(async () => expect(await upgrade(config.remotePort, serve(cookie))).toBe(-1), { timeout: 5000 });
      // a port another program holds: on, but not listening, and said so; the service carries on
      const squatter = net.createServer();
      await new Promise<void>((r) => squatter.listen(config.remotePort, '127.0.0.1', r));
      try {
        await send(config.port, 'POST', '/api/remote/switch', { ...pageHeaders, 'x-agentic-os-approval': token2 }, { enabled: true });
        await vi.waitFor(async () => expect((await send(config.port, 'GET', '/api/remote/status', pageHeaders)).json.door).toMatchObject({ listening: false, error: expect.stringMatching(/in use/) }));
        expect((await send(config.port, 'GET', '/api/health', localHeaders)).status).toBe(200);
      } finally {
        await new Promise<void>((r) => squatter.close(() => r()));
      }
    } finally {
      await service.stop();
    }
  }, 60_000);

  it('a revoked device\'s live stream ends at once, and the PC\'s own stream stays open (S4, 2026-11-20)', async () => {
    const { startServer } = await import('../start.js');
    const t = testApp();
    const config = { ...t.config, port: await free(), remotePort: await free() };
    const service = await startServer({ config, seedReal: false, discoverVault: false, activityBackground: false } as Parameters<typeof startServer>[0]);
    const localHeaders = { host: `127.0.0.1:${config.port}`, origin: `http://127.0.0.1:${config.port}` };
    const pageHeaders = { ...localHeaders, cookie: `aos-page-${config.port}=${readPageKey(config.dataDir)}` };
    const serve = (cookie?: string) => ({ host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-proto': 'https', 'x-forwarded-for': '100.64.0.7', 'tailscale-user-login': LOGIN, origin: ORIGIN, ...(cookie ? { cookie } : {}) });
    const opened: http.ClientRequest[] = [];
    /** GET /api/live over a real socket: its status, what it sent so far, and whether the service ended it. */
    const live = (port: number, headers: Record<string, string>) => new Promise<{ status: number; text: () => string; ended: () => boolean }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/api/live', headers }, (res) => {
        let text = '', ended = false;
        res.on('data', (d) => (text += d));
        res.on('end', () => (ended = true));
        res.on('close', () => (ended = true));
        resolve({ status: res.statusCode ?? 0, text: () => text, ended: () => ended });
      });
      req.on('error', reject);
      req.end();
      opened.push(req);
    });
    try {
      const token = (await send(config.port, 'GET', '/api/page/approval', pageHeaders)).json.token;
      await send(config.port, 'POST', '/api/remote/switch', { ...pageHeaders, 'x-agentic-os-approval': token }, { enabled: true });
      await vi.waitFor(async () => expect((await send(config.port, 'GET', '/api/remote/status', pageHeaders)).json.door.listening).toBe(true));
      const p = (await send(config.remotePort, 'POST', '/api/remote/pair', serve(), { name: 'iPad' })).json;
      await send(config.port, 'POST', `/api/remote/pairings/${p.pairingId}/approve`, { ...pageHeaders, 'x-agentic-os-approval': token });
      const claim = await send(config.remotePort, 'GET', `/api/remote/claim/${p.pairingId}`, { ...serve(), 'x-agentic-os-claim': p.claimSecret });
      const device = claim.json.device as { id: string };
      const door = await live(config.remotePort, serve(claim.cookie!)), local = await live(config.port, pageHeaders);
      expect([door.status, local.status]).toEqual([200, 200]);
      await vi.waitFor(() => expect([door.text(), local.text()].every((s) => s.includes('event: hello'))).toBe(true));
      // revoked on the PC: the device's stream is ended by the service, the PC's own page keeps its stream
      expect((await send(config.port, 'POST', `/api/remote/devices/${device.id}/revoke`, { ...pageHeaders, 'x-agentic-os-approval': token })).status).toBe(200);
      await vi.waitFor(() => expect(door.ended()).toBe(true), { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 300));
      expect(local.ended()).toBe(false);
      // and the device gets no new one
      expect((await send(config.remotePort, 'GET', '/api/health', serve(claim.cookie!))).status).toBe(401);
    } finally {
      for (const req of opened) req.destroy();
      await service.stop();
    }
  }, 60_000);
});

describe('remote door: opening outside Lattice Aspect (2026-10-22)', () => {
  it('a paired device cannot open a terminal window on the PC for a session; the PC\'s own page still can (S13, 2026-11-20)', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    // a stand-in for the window it would open: nothing is started either way
    const opens = vi.spyOn(f.ctx.agents, 'openTerminal').mockResolvedValue({ command: 'stand-in' });
    const session = 'aaaaaaaa-0000-4000-8000-000000000000';
    const r = await f.viaServe('POST', `/api/agents/claude/${session}/terminal`, f.page(cookie));
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ code: 'FORBIDDEN', error: 'Opening a terminal window happens only on the PC.' });
    expect(opens).not.toHaveBeenCalled();
    expect((await f.local('POST', `/api/agents/claude/${session}/terminal`)).status).toBe(200);
    expect(opens).toHaveBeenCalledTimes(1);
  });

  it('a paired device cannot ask the PC to open, show or launch anything, even with the page token', async () => {
    const f = fixture();
    const { cookie } = await f.paired();
    for (const purpose of ['reveal', 'open', 'launch']) {
      const r = await f.viaServe('POST', '/api/desktop/target', { ...f.page(cookie), body: { root: 'vault', path: '03 - Projects/Note.md', purpose } });
      expect(r.status, purpose).toBe(403);
      expect(r.json.error).toMatch(/only in the desktop window/);
    }
    const rec = await f.viaServe('POST', '/api/desktop/record', { ...f.page(cookie), body: { purpose: 'open', root: 'vault', path: '03 - Projects/Note.md', outcome: 'done' } });
    expect(rec.status).toBe(403);
    expect(f.ctx.store.readEvents({ entityType: 'desktop' })).toEqual([]);
  });
});
