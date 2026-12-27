import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { disposition } from '../attachments/routes.js';
import { createRemoteApp } from '../app.js';
import { call, NO_PAGE_KEY, pageCookieOf, testApp } from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const ORIGIN = 'http://127.0.0.1:4871';

function fixture() {
  const h = testApp();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'att-routes', name: 'Routes', rootPath: cwd, archived: false } as any);
  const s = h.ctx.agents.managed!.create({ provider: 'claude', projectId: 'att-routes', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const page = { cookie: pageCookieOf(h.ctx), origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  // every request holds the page key, as the page's own loads and downloads do (reads too since security review H2);
  // a test about having none says so in its headers
  const request = (method: string, url: string, init: { headers?: Record<string, string>; body?: BodyInit; duplex?: 'half' } = {}) => h.app.request(`${ORIGIN}${url}`, { method, ...init, headers: { cookie: pageCookieOf(h.ctx), ...init.headers } } as RequestInit);
  const upload = (name: string, body: BodyInit, headers: Record<string, string> = {}, id = s.id) => request('POST', `/api/attachments/managed/${id}`, { headers: { ...page, 'content-type': 'application/octet-stream', 'x-attachment-name': encodeURIComponent(name), ...headers }, body, ...(body instanceof ReadableStream ? { duplex: 'half' as const } : {}) });
  return { h, s, page, request, upload };
}

describe('attachments’ routes (2026-11-07)', () => {
  it('every change holds the page key and this start’s approval token from the app’s own origin', async () => {
    const f = fixture();
    const noKey = await f.upload('a.txt', 'a', NO_PAGE_KEY);
    expect(noKey.status).toBe(403);
    expect((await noKey.json()).error).toMatch(/This page cannot make changes/);
    expect((await f.upload('a.txt', 'a', { 'x-agentic-os-approval': 'stale' })).status).toBe(403);
    expect((await f.upload('a.txt', 'a', { origin: 'https://evil.example' })).status).toBe(403);
    const ok = await f.upload('notes one.txt', 'hello');
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body.attachment).toMatchObject({ name: 'notes one.txt', size: 5, type: 'text/plain' });
    expect(body.attachments).toHaveLength(1);
    const del = await f.request('DELETE', `/api/attachments/managed/${f.s.id}/${body.attachment.id}`, { headers: { cookie: f.page.cookie } });
    expect(del.status).toBe(403);
    // reads are the app's ordinary GETs, which need the page key too
    expect((await f.request('GET', `/api/attachments/managed/${f.s.id}`, { headers: NO_PAGE_KEY })).status).toBe(403);
    expect((await f.request('GET', `/api/attachments/managed/${f.s.id}/${body.attachment.id}`, { headers: NO_PAGE_KEY })).status).toBe(403);
    const list = await f.request('GET', `/api/attachments/managed/${f.s.id}`);
    expect(list.status).toBe(200);
    expect((await list.json()).attachments.map((a: { name: string }) => a.name)).toEqual(['notes one.txt']);
  });

  it('refuses a body that is not the raw file, a missing name and a secret-looking name, in the composer’s words', async () => {
    const f = fixture();
    expect((await f.upload('a.txt', 'a', { 'content-type': 'multipart/form-data; boundary=x' })).status).toBe(400);
    expect((await f.upload('', 'a')).status).toBe(400);
    const secret = await f.upload('.env', 'TOKEN=1');
    expect(secret.status).toBe(403);
    expect((await secret.json()).error).toMatch(/looks like a credentials file/);
    expect(f.h.ctx.attachments.list('managed', f.s.id)).toEqual([]);
  });

  it('stops reading an upload past 25 MB mid-stream and keeps nothing; a declared size past the cap is refused before reading', async () => {
    const f = fixture(), chunk = new Uint8Array(1024 * 1024).fill(9);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(c) { pulled++; if (pulled > 60) c.close(); else c.enqueue(chunk); } });
    const big = await f.upload('big.bin', stream);
    expect(big.status).toBe(413);
    expect((await big.json()).error).toMatch(/larger than 25 MB/);
    expect(pulled).toBeLessThan(40);
    expect(fs.readdirSync(f.h.ctx.attachments.folder('managed', f.s.id))).toEqual([]);
    let early = 0;
    const declared = new ReadableStream<Uint8Array>({ pull(c) { early++; c.enqueue(chunk); if (early > 3) c.close(); } });
    const refused = await f.upload('declared.bin', declared, { 'content-length': String(26 * 1024 * 1024) });
    expect(refused.status).toBe(413);
    expect(f.h.ctx.attachments.list('managed', f.s.id)).toEqual([]);
  });

  it('downloads with the safe name as an attachment; a sniffed image may be shown inline', async () => {
    const f = fixture();
    const text = (await (await f.upload('Résumé "draft".md', '# draft')).json()).attachment;
    const png = (await (await f.upload('shot.png', PNG)).json()).attachment;
    const t = await f.request('GET', `/api/attachments/managed/${f.s.id}/${text.id}`);
    expect(t.status).toBe(200);
    expect(t.headers.get('content-type')).toBe('application/octet-stream');
    // the saved name is already safe (the quotes became _); the header's ASCII fallback also drops what is not ASCII
    expect(text.name).toBe('Résumé _draft_.md');
    expect(t.headers.get('content-disposition')).toBe(`attachment; filename="R_sum_ _draft_.md"; filename*=UTF-8''R%C3%A9sum%C3%A9%20_draft_.md`);
    expect(t.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await t.text()).toBe('# draft');
    const p = await f.request('GET', `/api/attachments/managed/${f.s.id}/${png.id}`);
    expect(p.headers.get('content-type')).toBe('image/png');
    expect(p.headers.get('content-disposition')).toMatch(/^inline; filename="shot.png"/);
    expect(Buffer.from(await p.arrayBuffer())).toEqual(PNG);
    const forced = await f.request('GET', `/api/attachments/managed/${f.s.id}/${png.id}?download=1`);
    expect(forced.headers.get('content-disposition')).toMatch(/^attachment; filename="shot.png"/);
    expect((await f.request('GET', `/api/attachments/managed/${f.s.id}/a0123456789abcdef`)).status).toBe(404);
    expect(disposition('attachment', 'a\\b.txt')).toBe(`attachment; filename="a_b.txt"; filename*=UTF-8''a%5Cb.txt`);
  });

  it('deletes only an attachment that was not sent', async () => {
    const f = fixture();
    const a = (await (await f.upload('a.txt', 'a')).json()).attachment, b = (await (await f.upload('b.txt', 'b')).json()).attachment;
    f.h.ctx.attachments.claim('managed', f.s.id, [b.id], 'some-action');
    const sent = await f.request('DELETE', `/api/attachments/managed/${f.s.id}/${b.id}`, { headers: f.page });
    expect(sent.status).toBe(409);
    expect((await sent.json()).error).toMatch(/already sent/);
    const gone = await f.request('DELETE', `/api/attachments/managed/${f.s.id}/${a.id}`, { headers: f.page });
    expect(gone.status).toBe(200);
    expect((await gone.json()).attachments).toEqual([]);
    expect((await (await f.request('GET', `/api/attachments/managed/${f.s.id}`)).json()).attachments.map((x: { name: string; sent?: boolean }) => [x.name, !!x.sent])).toEqual([['b.txt', true]]);
  });

  it('work through the remote door as the other page-keyed routes do (a paired device, its origin, the token), with nothing of their own', async () => {
    const f = fixture(), HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR = `https://${HOST}`;
    const client = path.join(f.h.root, 'client-build'); fs.mkdirSync(client); fs.writeFileSync(path.join(client, 'index.html'), '<!doctype html><title>stand-in</title>');
    const door = createRemoteApp(f.h.ctx, { clientDir: client });
    const serve = (method: string, url: string, headers: Record<string, string> = {}, body?: BodyInit) => door.request(`${DOOR}${url}`, { method, headers: { host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN, ...headers }, body });
    const local = (method: string, url: string, body?: unknown) => call(f.h.app, method, url, body, { origin: ORIGIN, 'x-agentic-os-approval': f.h.ctx.orchestration.approvalToken });
    expect((await local('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const pairing = await (await serve('POST', '/api/remote/pair', { origin: DOOR, 'content-type': 'application/json' }, JSON.stringify({ name: 'iPad' }))).json();
    expect((await local('POST', `/api/remote/pairings/${pairing.pairingId}/approve`)).status).toBe(200);
    const claimed = await serve('GET', `/api/remote/claim/${pairing.pairingId}`, { 'x-agentic-os-claim': pairing.claimSecret });
    const cookie = claimed.headers.get('set-cookie')!.split(';')[0]!;
    // unpaired: refused before any route runs
    expect((await serve('POST', `/api/attachments/managed/${f.s.id}`, { origin: DOOR, 'content-type': 'application/octet-stream', 'x-attachment-name': 'photo.png' }, PNG)).status).toBe(401);
    const up = await serve('POST', `/api/attachments/managed/${f.s.id}`, { cookie, origin: DOOR, 'x-agentic-os-approval': f.h.ctx.orchestration.approvalToken, 'content-type': 'application/octet-stream', 'x-attachment-name': 'photo.png' }, PNG);
    expect(up.status).toBe(201);
    const a = (await up.json()).attachment;
    expect(a).toMatchObject({ name: 'photo.png', type: 'image/png', image: true });
    expect((await serve('POST', `/api/attachments/managed/${f.s.id}`, { cookie, origin: ORIGIN, 'x-agentic-os-approval': f.h.ctx.orchestration.approvalToken, 'content-type': 'application/octet-stream', 'x-attachment-name': 'b.png' }, PNG)).status).toBe(403);
    const got = await serve('GET', `/api/attachments/managed/${f.s.id}/${a.id}`, { cookie });
    expect(got.status).toBe(200);
    expect(Buffer.from(await got.arrayBuffer())).toEqual(PNG);
  });

  it('the conversation must exist, and a change needs it not archived; the draft lists what waits unsent', async () => {
    const f = fixture();
    expect((await f.upload('a.txt', 'a', {}, 'f'.repeat(32))).status).toBe(404);
    expect((await f.request('GET', `/api/attachments/room/${'f'.repeat(32)}`)).status).toBe(404);
    expect((await f.request('GET', `/api/attachments/team/${f.s.id}`)).status).toBe(404);
    const a = (await (await f.upload('a.txt', 'a')).json()).attachment;
    const draft = await (await f.request('GET', `/api/managed/sessions/${f.s.id}/draft`)).json();
    expect(draft.attachments).toEqual([{ id: a.id, name: 'a.txt', size: 1, type: 'text/plain' }]);
    f.h.ctx.agents.managed!.get(f.s.id).archivedAt = new Date().toISOString();
    expect((await f.upload('b.txt', 'b')).status).toBe(409);
    expect((await f.request('GET', `/api/attachments/managed/${f.s.id}/${a.id}`)).status).toBe(200);
  });
});
