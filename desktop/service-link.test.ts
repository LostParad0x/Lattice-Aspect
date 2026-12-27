import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { describe, expect, it } from 'vitest';
import { ServiceLink, serviceCaller, type LinkDeps, type Request } from './service-link.js';
import { pageSession } from '../server/lib/page-key.js';
import { askService, type ProofAnswer } from '../server/lib/service-status.js';
import { createApp } from '../server/app.js';
import { testApp } from '../server/__tests__/helpers.js';

// The shell's link to its service (review of claude/upgrade-sec-reads, findings 3 and 4, 2026-11-10): the window holds this
// start's page credential, never the key; for an attached service nothing is sent without a proof just before, and the
// window's cookie goes on any other answer and comes back after the next proof.
const KEY = 'k'.repeat(43), A = 'a'.repeat(22), B = 'b'.repeat(22);
const here = path.dirname(fileURLToPath(import.meta.url));

/** A link whose answers the test sets one at a time, recording what it did to the window and the owner. */
function fake(owned = false) {
  const answers: Array<{ answer: ProofAnswer; start?: string }> = [];
  const did: string[] = [];
  const deps: LinkDeps = {
    ask: async () => answers.shift() ?? { answer: 'absent' },
    setCookies: async (value) => { did.push(`set ${value === KEY ? 'the key' : value === pageSession(KEY, A) ? 'start A' : value === pageSession(KEY, B) ? 'start B' : value}`); },
    dropCookies: async () => { did.push('drop'); },
    warn: (port) => { did.push(`warn ${port}`); },
  };
  return { link: new ServiceLink(4871, KEY, owned, deps), answers, did };
}

describe('the window\'s credential (ServiceLink)', () => {
  it('holds this start\'s page credential after the proof, never the key, and changes it when the service starts again', async () => {
    const f = fake();
    f.answers.push({ answer: 'proven', start: A });
    await f.link.open();
    f.answers.push({ answer: 'proven', start: A }, { answer: 'proven', start: B });
    expect(await f.link.credential()).toBe(pageSession(KEY, A));
    expect(await f.link.credential()).toBe(pageSession(KEY, B));
    expect(f.did).toEqual(['set start A', 'set start B']);
    expect(pageSession(KEY, A)).not.toBe(KEY);
  });

  it('drops the window\'s cookie on any answer but a proof, sends nothing, and sets it again after the next proof (withdrawKey)', async () => {
    const f = fake();
    f.answers.push({ answer: 'proven', start: A });
    await f.link.open();
    for (const answer of ['absent', 'silent', 'reset', 'wrong', 'wrong'] as const) {
      f.answers.push({ answer });
      expect(await f.link.credential(), answer).toBeUndefined();
    }
    f.answers.push({ answer: 'proven', start: A });
    expect(await f.link.credential()).toBe(pageSession(KEY, A));
    // dropped once (it was already gone after that), something else on the port said once, set again after the proof
    expect(f.did).toEqual(['set start A', 'drop', 'warn 4871', 'set start A']);
  });

  it('says nothing when the service only resets, stops answering or goes, as a service restarting does (second review, item 6)', async () => {
    const f = fake();
    f.answers.push({ answer: 'proven', start: A });
    await f.link.open();
    for (const answer of ['reset', 'silent', 'absent', 'reset'] as const) {
      f.answers.push({ answer });
      expect(await f.link.credential(), answer).toBeUndefined();
    }
    f.answers.push({ answer: 'proven', start: B });
    expect(await f.link.credential()).toBe(pageSession(KEY, B));
    expect(f.did).toEqual(['set start A', 'drop', 'set start B']);
  });

  it('lets a drop win over a proof that was asked before it, until a proof asked after it (second review, item 5)', async () => {
    const pending: Array<(a: { answer: ProofAnswer; start?: string }) => void> = [], did: string[] = [];
    const link = new ServiceLink(4871, KEY, false, {
      ask: () => new Promise((resolve) => pending.push(resolve)),
      setCookies: async (value) => { did.push(value === pageSession(KEY, A) ? 'set start A' : 'set'); },
      dropCookies: async () => { did.push('drop'); },
      warn: () => { did.push('warn'); },
    });
    const opening = link.open();
    pending.shift()!({ answer: 'proven', start: A });
    await opening;
    // two questions out at once (the 3-second look and one of the shell's own calls); the later one is answered first
    const early = link.credential(), late = link.credential();
    pending[1]!({ answer: 'wrong' });
    expect(await late).toBeUndefined();
    // the earlier one says "proven" after the drop: it was asked before it, so the cookie stays gone and nothing is sent
    pending[0]!({ answer: 'proven', start: A });
    expect(await early).toBeUndefined();
    expect(did).toEqual(['set start A', 'drop', 'warn']);
    // a proof asked after the drop sets it again
    const again = link.credential();
    pending[2]!({ answer: 'proven', start: A });
    expect(await again).toBe(pageSession(KEY, A));
    expect(did).toEqual(['set start A', 'drop', 'warn', 'set start A']);
  });

  it('asks an attached service before every call (keyMayGo), and a service this shell started only once', async () => {
    const attached = fake(), owned = fake(true);
    for (const f of [attached, owned]) f.answers.push({ answer: 'proven', start: A }, { answer: 'proven', start: A }, { answer: 'proven', start: A });
    for (const f of [attached, owned]) {
      await f.link.open();
      await f.link.credential();
      await f.link.credential();
    }
    expect(attached.answers).toEqual([]);
    expect(owned.answers).toHaveLength(2);
  });

  it('refuses to give an attached service that does not prove anything, and gives a service this shell started from an older build the key, as before', async () => {
    const attached = fake();
    attached.answers.push({ answer: 'wrong' });
    await expect(attached.link.open()).rejects.toThrow(/does not prove/);
    expect(attached.did).toEqual([]);
    const older = fake(true);
    older.answers.push({ answer: 'wrong' });
    await older.link.open();
    expect(await older.link.credential()).toBe(KEY);
    expect(older.did).toEqual(['set the key']);
  });

  it('holds nothing after close', async () => {
    const f = fake(true);
    f.answers.push({ answer: 'proven', start: A });
    await f.link.open();
    await f.link.close();
    await f.link.close();
    expect(await f.link.credential()).toBeUndefined();
    expect(f.did).toEqual(['set start A', 'drop']);
  });

  it('at Quit keeps this start\'s credential while the service has not stopped, so the recovery controls work, and drops it once it has (second review, item 1)', async () => {
    const f = fake(true);
    f.answers.push({ answer: 'proven', start: A });
    await f.link.open();
    // a managed runtime that does not exit: the stop fails, the window stays open for recovery, and its calls still carry
    // this start's credential
    await expect(f.link.release(async () => { throw new Error('A managed runtime did not exit.'); })).rejects.toThrow(/did not exit/);
    expect(await f.link.credential()).toBe(pageSession(KEY, A));
    expect(f.did).toEqual(['set start A']);
    // The owner tries again and the service stops: only then is the cookie dropped
    const order: string[] = [];
    await f.link.release(async () => { order.push(`stopped while ${f.did.includes('drop') ? 'dropped' : 'held'}`); });
    expect(order).toEqual(['stopped while held']);
    expect(await f.link.credential()).toBeUndefined();
    expect(f.did).toEqual(['set start A', 'drop']);
  });

  it('is what the shell\'s Quit does: the service stops before the window gives up its credential (desktop/main.ts)', () => {
    const main = fs.readFileSync(path.join(here, 'main.ts'), 'utf8');
    const quit = main.slice(main.indexOf("app.on('before-quit'"), main.indexOf('void app.whenReady().then(launch);'));
    expect(quit).toContain('await (link ? link.release(stop) : stop());');
    expect(quit).not.toMatch(/link\??\.close\(/);
    expect(quit.indexOf('link.release(stop)')).toBeLessThan(quit.indexOf("dialog.showMessageBox({ type: 'warning', message: 'Some programs haven’t stopped'"));
  });
});

describe('the shell\'s own calls (serviceCaller)', () => {
  it('sends nothing when the service did not prove itself just before, and carries this start\'s credential when it did', async () => {
    const f = fake(), sent: Request[] = [];
    const call = serviceCaller(f.link, async (r) => { sent.push(r); return { status: 200, text: '{"ok":true}' }; });
    f.answers.push({ answer: 'proven', start: A });
    await f.link.open();
    for (const answer of ['absent', 'silent', 'wrong'] as const) {
      f.answers.push({ answer });
      await expect(call('POST', '/api/desktop/target', { root: 'r', path: 'p' }), answer).rejects.toThrow(/Nothing was sent/);
    }
    expect(sent).toEqual([]);
    f.answers.push({ answer: 'proven', start: A });
    expect(await call('GET', '/api/pause')).toEqual({ ok: true });
    expect(sent).toEqual([{ method: 'GET', route: '/api/pause', cookie: `aos-page-4871=${pageSession(KEY, A)}`, headers: {} }]);
    expect(JSON.stringify(sent)).not.toContain(KEY);
  });

  it('says what the service answered on a refusal, and works through a real service with the page credential', async () => {
    const t = testApp(), port = await new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
    const app = createApp({ ...t.ctx, config: { ...t.config, port } });
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }) as http.Server;
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      let cookies = '';
      const link = new ServiceLink(port, t.ctx.page.key, false, { ask: (p, k) => askService(p, k), setCookies: async (v) => { cookies = v; }, dropCookies: async () => { cookies = ''; }, warn: () => undefined });
      await link.open();
      // the window holds this start's credential, which the service takes for the page's, and never the key
      expect(cookies).toBe(t.ctx.page.session);
      const transport = (r: Request) => new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: r.method, path: r.route, headers: { cookie: r.cookie, ...r.headers } }, (res) => { let text = ''; res.on('data', (d) => (text += d)); res.on('end', () => resolve({ status: res.statusCode ?? 0, text })); });
        req.on('error', reject);
        req.end(r.body);
      });
      const call = serviceCaller(link, transport);
      expect(await call<{ level: string }>('GET', '/api/pause')).toMatchObject({ level: 'off' });
      expect(await call<{ token: string }>('GET', '/api/page/approval')).toEqual({ token: t.ctx.orchestration.approvalToken });
      await expect(call('GET', '/api/agents/claude/not-a-session/transcript')).rejects.toThrow(/not found/i);
    } finally { await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); }
  });
});
