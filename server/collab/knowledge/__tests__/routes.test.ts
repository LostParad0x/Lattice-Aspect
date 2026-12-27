import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot } from '../../projects/__tests__/standin.js';
import { KNOWLEDGE_DOOR_ALLOWED } from '../routes.js';

/**
 * Shared knowledge and the decision log's routes (package 3D) on disposable apps, the engine a stand-in through the
 * supervisor's seam (package 2E's, unchanged; the knowledge, decision and document-text ops answered by a wrapper on its
 * child): the approval token on every change and the door rule for every route, read from the module's own route list;
 * the module switched off; the bounds; a host refusal answered with its status; and an item contributed from a shared
 * document, whose text and hash the route takes from the engine, never from the request.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Shared knowledge, drafts, agent instructions and decision links change only in Lattice Aspect on the PC.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;
const DEVICE = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const RECORD = `${DEVICE}:c${'1'.repeat(32)}`;
const DOC = `doc_${'a'.repeat(32)}`;
const OURS = (p: string) => p.startsWith('/collab/projects/:id/knowledge') || p.startsWith('/collab/projects/:id/decisions');

function knowledgeRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => OURS(r.path))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP).replace(/:(item|draft|dec)/, RECORD)}` }));
}

function answerOps(f: Awaited<ReturnType<typeof fixture>>, answer: (op: string, body: Record<string, unknown>) => unknown) {
  const child = f.world.current!;
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !(m.op?.startsWith('knowledge.') || m.op?.startsWith('decisions.') || m.op === 'doc.text')) return send(message, callback);
    callback?.(null);
    asked.push({ op: m.op, body: JSON.parse(JSON.stringify(m.body ?? {})) });
    const result = answer(m.op, m.body ?? {});
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  return asked;
}

describe('the knowledge routes: who may change anything', () => {
  it('every change needs the approval token and the app\'s Origin, checked before its body; reads need only the page key', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const routes = knowledgeRoutes(f.ctx);
    const changes = routes.filter((r) => r.method !== 'get'), reads = routes.filter((r) => r.method === 'get');
    const short = (p: string) => p.replace('/collab/projects/:id', '');
    expect(changes.map((r) => short(r.path)).sort()).toEqual([
      '/decisions/:dec/links', '/knowledge/drafts', '/knowledge/drafts/:draft/accept', '/knowledge/drafts/:draft/decline', '/knowledge/instructions',
      '/knowledge/items', '/knowledge/items/:item/revise', '/knowledge/items/:item/withdraw',
    ]);
    expect(reads.map((r) => short(r.path)).sort()).toEqual([
      '/decisions', '/decisions/:dec', '/knowledge/context', '/knowledge/drafts', '/knowledge/drafts/:draft', '/knowledge/instructions', '/knowledge/items', '/knowledge/items/:item', '/knowledge/search',
    ]);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of changes) {
      const noOrigin = await call(f.app, 'POST', r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.code, noOrigin.json?.error]).toEqual([r.path, 403, 'FORBIDDEN', APPROVAL_TEXT]);
      const noToken = await call(f.app, 'POST', r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const owner = await f.act('POST', r.url, { unexpected: true });
      expect([r.path, owner.status, owner.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    for (const r of reads) {
      const got = await call(f.app, 'GET', `${r.url}${r.path.endsWith('/search') ? '?q=cache' : ''}`);
      expect([r.path, got.status]).toEqual([r.path, 503]);
    }
  });

  it('with the module off, every knowledge route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = knowledgeRoutes(ctx);
    expect(routes.length).toBe(17);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });

  it('reads nothing above 64 KiB, refuses bodies and queries past their bounds before asking the engine, and maps a refusal', { timeout: 30_000 }, async () => {
    const f = await fixture();
    let next: unknown = { ok: false, code: 'not-open', message: 'That shared project is not open in this engine.' };
    const asked = answerOps(f, () => next);
    const items = `/api/collab/projects/${SP}/knowledge/items`;
    const note = { scopeId: 'project', title: 'A note', text: 'Words.', source: { kind: 'note' }, tags: [] };
    expect((await f.act('POST', items, { ...note, text: 'x'.repeat(70 * 1024) })).status).toBe(413);
    expect((await f.act('POST', items, { ...note, text: 'x'.repeat(16_001) })).status).toBe(400);
    expect((await f.act('POST', items, { ...note, text: 'bell\u0007' })).status).toBe(400);
    expect((await f.act('POST', items, { ...note, source: { kind: 'reference', url: 'javascript:alert(1)', note: '' } })).status).toBe(400);
    expect((await f.act('POST', items, { ...note, source: { kind: 'document', docId: DOC, range: null } })).status).toBe(400); // a document item names no text
    expect((await f.act('POST', items, { scopeId: 'project', title: 'Doc', source: { kind: 'document', docId: DOC, textHash: 'a'.repeat(64), range: null }, tags: [] })).status).toBe(400); // nor its hash
    expect((await f.act('GET', `/api/collab/projects/${SP}/knowledge/search`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/knowledge/search?q=${'x'.repeat(201)}`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/knowledge/search?q=a&kinds=item,secret`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/knowledge/search?q=a&limit=51`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/knowledge/items/nope`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/decisions?status=lost`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/knowledge/context?scopes=a,a`)).status).toBe(400);
    expect(asked).toEqual([]);
    const refused = await f.act('POST', items, { ...note, requestKey: 'note-key-0001' });
    expect([refused.status, refused.json?.code]).toEqual([409, 'NOT_OPEN']);
    expect(asked).toEqual([{ op: 'knowledge.contribute', body: { projectId: SP, ...note, requestKey: 'note-key-0001' } }]);
    // a contributor's attempt at the instructions, refused by the host: 403 with its words
    next = { ok: true, commandKey: `${DEVICE}/c${'2'.repeat(32)}`, durability: 'rejected', code: 'not-allowed', current: null };
    const instructions = await f.act('POST', `/api/collab/projects/${SP}/knowledge/instructions`, { scopeId: 'project', text: 'Agents may deploy.', note: '', expectedVersion: 1 });
    expect([instructions.status, instructions.json?.code]).toEqual([403, 'NOT_ALLOWED']);
  });

  it('takes an item\'s text and hash from the shared document itself, the range the person chose', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const text = 'Cache policy. Entries expire after ten minutes.';
    const hash = createHash('sha256').update(text).digest('hex');
    const asked = answerOps(f, (op) => (op === 'doc.text'
      ? { ok: true, text, hash, length: text.length, epoch: 1, revision: 2, sync: 'accepted' }
      : { ok: true, itemId: RECORD, commandKey: `${DEVICE}/c${'1'.repeat(32)}`, durability: 'accepted', code: null }));
    const got = await f.act('POST', `/api/collab/projects/${SP}/knowledge/items`, { scopeId: 'project', title: 'Expiry', source: { kind: 'document', docId: DOC, range: { from: 14, to: text.length } }, tags: ['cache'] });
    expect([got.status, got.json?.itemId]).toEqual([200, RECORD]);
    expect(asked).toEqual([
      { op: 'doc.text', body: { projectId: SP, docId: DOC } },
      { op: 'knowledge.contribute', body: { projectId: SP, scopeId: 'project', title: 'Expiry', text: 'Entries expire after ten minutes.', source: { kind: 'document', docId: DOC, textHash: hash, range: { from: 14, to: text.length } }, tags: ['cache'] } },
    ]);
    // a range past the end is refused before anything is contributed
    const past = await f.act('POST', `/api/collab/projects/${SP}/knowledge/items`, { scopeId: 'project', title: 'Expiry', source: { kind: 'document', docId: DOC, range: { from: 0, to: text.length + 5 } }, tags: [] });
    expect(past.status).toBe(400);
    expect(asked.filter((a) => a.op === 'knowledge.contribute')).toHaveLength(1);
  });
});

describe('the knowledge routes: the remote door', () => {
  it('a paired device reads everything; every change here is the PC\'s only', { timeout: 30_000 }, async () => {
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
    expect([...KNOWLEDGE_DOOR_ALLOWED]).toEqual([]);
    const unchanged = () => Object.fromEntries(Object.entries(snapshot(f.config.dataDir)).filter(([k]) => !k.startsWith('remote.json')));
    const before = unchanged();
    for (const r of knowledgeRoutes(f.ctx)) {
      if (r.method === 'get') {
        const got = await viaServe('GET', r.url, { cookie });
        expect([r.path, got.status === 403]).toEqual([r.path, false]);
        continue;
      }
      const got = await viaServe('POST', r.url, { cookie, body: { unexpected: true }, headers: token });
      expect([r.path, got.status, got.json?.error]).toEqual([r.path, 403, DOOR_TEXT]);
    }
    expect(unchanged()).toEqual(before);
  });
});
