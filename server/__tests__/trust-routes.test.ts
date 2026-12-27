import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { call, NO_PAGE_KEY, pageCookieOf, testApp } from './helpers.js';
import { createRemoteApp, GATEWAY_ROUTES, READ_PAGE_ONLY } from '../app.js';
import { deliveryKey } from '../platform/mcp-inbox.js';
import { DEFAULT_VAULT_LAYOUT } from '../../shared/vault-areas.js';

// The trust model's routes (upgrade plan 1.0, docs/TRUST-MODEL.md): who may read the grants and the record, and that
// only the owner, at the PC or on a paired device, gives, narrows or withdraws a grant. Stand-ins only: a disposable
// app with a temporary vault, and the remote door as Tailscale Serve would forward to it (nothing reaches Tailscale).
const ORIGIN = 'http://127.0.0.1:4871', HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const B_NOTE = '03 - Projects/Project B/Plan.md', enc = encodeURIComponent;

function fixture() {
  const h = testApp({ vault: true, vaultFiles: { '01 - Personal/Working Style.md': 'PERSONAL-FACT', '03 - Projects/Project A.md': 'A-FACT', '03 - Projects/Project B.md': 'B-FACT', [B_NOTE]: 'B-PLAN-FACT', '05 - Timeline/2026-11.md': 'TIMELINE-FACT' } });
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  // these tests are about the routes and start from an empty record, so the agent is made without the context pack a
  // new agent is otherwise given (upgrade plan 2.2; the pack and what it records have their own tests, context-pack.test.ts)
  h.config.vault = { ...h.config.vault!, contextPack: false };
  const work = path.join(h.root, 'work'); fs.mkdirSync(work);
  h.ctx.store.state.projects.push({ id: 'proj_a', name: 'Project A', rootPath: work, vaultNotePath: '03 - Projects/Project A.md', archived: false } as never, { id: 'proj_b', name: 'Project B', vaultNotePath: '03 - Projects/Project B.md', archived: false } as never);
  const agent = h.ctx.agents.managed!.create({ provider: 'claude', projectId: 'proj_a', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const token = h.ctx.orchestration.approvalToken, cookie = pageCookieOf(h.ctx);
  /** What the app's own page sends with a change, and with a read that needs the page. */
  const page = { origin: ORIGIN, 'x-agentic-os-approval': token }, reader = { cookie };
  const forAgent = (over: object = {}) => ({ subject: { level: 'agent', holder: { kind: 'agent', id: agent.id } }, scopes: [{ area: 'project', key: 'Project B' }], actions: ['read'], ...over });
  const explain = async (note = B_NOTE, more = '') => (await call(h.app, 'GET', `/api/trust/explain?session=${agent.id}&path=${enc(note)}${more}`, undefined, reader)).json;
  const stored = () => { try { return fs.readFileSync(path.join(h.config.dataDir, 'trust', 'grants.json'), 'utf8'); } catch { return ''; } };
  return { ...h, agent, token, cookie, page, reader, forAgent, explain, stored };
}

/** The remote door in front of the same service, with requests as Tailscale Serve forwards them. */
function doorOf(f: ReturnType<typeof fixture>) {
  const client = path.join(f.root, 'client-build');
  fs.mkdirSync(client, { recursive: true });
  fs.writeFileSync(path.join(client, 'index.html'), '<!doctype html><title>Lattice Aspect (stand-in build)</title>');
  const door = createRemoteApp(f.ctx, { clientDir: client });
  const viaServe = async (method: string, url: string, o: { body?: unknown; cookie?: string; headers?: Record<string, string>; origin?: string | null } = {}) => {
    const headers: Record<string, string> = { host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN, ...(o.cookie ? { cookie: o.cookie } : {}), ...(o.origin === null || (method === 'GET' && o.origin === undefined) ? {} : { origin: o.origin ?? DOOR_ORIGIN }), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers };
    const res = await door.request(`https://${HOST}${url}`, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { status: res.status, json, headers: res.headers };
  };
  const paired = async (name = 'iPad') => {
    expect((await call(f.app, 'POST', '/api/remote/switch', { enabled: true }, f.page)).status).toBe(200);
    const p = (await viaServe('POST', '/api/remote/pair', { body: { name } })).json;
    expect((await call(f.app, 'POST', `/api/remote/pairings/${p.pairingId}/approve`, undefined, f.page)).status).toBe(200);
    const c = await viaServe('GET', `/api/remote/claim/${p.pairingId}`, { headers: { 'x-agentic-os-claim': p.claimSecret } });
    expect(c.json.state).toBe('approved');
    return { cookie: c.headers.get('set-cookie')!.split(';')[0]!, device: c.json.device as { id: string; name: string } };
  };
  return { viaServe, paired };
}

describe('reading the grants and the record', () => {
  it('lists the default scope, the layout and the grants to any reader, as the app\'s other reads', async () => {
    const f = fixture();
    const r = await call(f.app, 'GET', '/api/trust/grants');
    expect(r.status).toBe(200);
    // and (4b.5) the owner's connection choices: no assistant's level set and no MCP tool marked as reading
    expect(r.json).toEqual({ schemaVersion: 2, defaults: { actions: ['read', 'search'], areas: expect.stringMatching(/essentials .* own active project/) }, layout: DEFAULT_VAULT_LAYOUT, layoutProblems: [], grants: [], connections: { assistants: {}, reads: {} } });
    // listing made no file: nothing is stored until the owner gives a grant
    expect(fs.existsSync(path.join(f.config.dataDir, 'trust'))).toBe(false);
  });

  it('gives the record and an explanation only to a request that holds what the app\'s pages hold', async () => {
    const f = fixture();
    const claimed = { origin: ORIGIN, referer: `${ORIGIN}/`, 'sec-fetch-site': 'same-origin', 'x-agentic-os-approval': f.token };
    for (const url of ['/api/trust/audit', `/api/trust/explain?session=${f.agent.id}&path=${enc(B_NOTE)}`]) {
      // since 2026-11-10 every read without the key is refused by the guard before this route (security review H2)
      for (const headers of [NO_PAGE_KEY, { ...NO_PAGE_KEY, ...claimed }, { cookie: `aos-page-${f.config.port}=made-up` }, { cookie: `aos-page-${f.config.port + 1}=${f.ctx.page.key}` }, { ...NO_PAGE_KEY, 'x-agentic-os-mcp-delivery': deliveryKey(f.config.dataDir) }, { ...NO_PAGE_KEY, ...claimed, 'x-agentic-os-mcp-delivery': deliveryKey(f.config.dataDir) }]) expect(await call(f.app, 'GET', url, undefined, headers), `${url} ${JSON.stringify(Object.keys(headers))}`).toEqual({ status: 403, json: { error: READ_PAGE_ONLY, code: 'FORBIDDEN' } });
    }
    const audit = await call(f.app, 'GET', '/api/trust/audit', undefined, f.reader);
    expect(audit).toEqual({ status: 200, json: { records: [], more: false, kept: { files: 0, bytes: 0 }, limits: { excerptChars: 160, fileBytes: 2 * 1024 * 1024, files: 5, maxAgeDays: 180, activeDays: 30 } } });
    for (const bad of ['limit=0', 'limit=501', 'limit=ten', 'before=yesterday', 'for=root:x', 'for=agent', 'outcome=maybe', 'path=x']) expect((await call(f.app, 'GET', `/api/trust/audit?${bad}`, undefined, f.reader)).status, bad).toBe(400);
    // an explanation is a question about the model: it reads no note, records nothing, and says the same for a note that is not there
    const there = await f.explain(), absent = await f.explain('03 - Projects/Project B/No such note.md');
    expect(there).toMatchObject({ principal: { kind: 'agent', id: f.agent.id, runtime: 'claude', projectId: 'proj_a', projectKeys: ['project a'], network: false }, path: B_NOTE, area: { kind: 'project', key: 'project b' }, decision: { allow: false, code: 'outside-scope', grantable: true } });
    expect(absent.decision).toEqual(there.decision);
    expect((await f.explain('01 - Personal/Working Style.md')).decision).toMatchObject({ allow: true, basis: 'default' });
    expect((await f.explain('03 - Projects/Project A.md', '&action=search')).decision).toMatchObject({ allow: true, basis: 'default' });
    expect((await f.explain('03 - Projects/Project A.md', '&action=write')).decision).toMatchObject({ allow: false, code: 'never' });
    expect((await call(f.app, 'GET', `/api/trust/explain?external=aura&path=${enc('01 - Personal/Working Style.md')}`, undefined, f.reader)).json.decision).toMatchObject({ allow: false, code: 'outside-scope' });
    for (const bad of [`session=${f.agent.id}`, `path=${enc(B_NOTE)}`, `session=${f.agent.id}&external=aura&path=x`, `session=nope&path=x`, `session=${f.agent.id}&path=x&action=give`, `session=${f.agent.id}&path=${enc('../x.md')}`]) expect((await call(f.app, 'GET', `/api/trust/explain?${bad}`, undefined, f.reader)).status, bad).toBe(400);
    expect((await call(f.app, 'GET', `/api/trust/explain?session=${'0'.repeat(32)}&path=x`, undefined, f.reader)).status).toBe(404);
    expect((await call(f.app, 'GET', '/api/trust/audit', undefined, f.reader)).json.records).toEqual([]);
  });
});

describe('giving, narrowing and withdrawing a grant', () => {
  it('needs the page key, the app\'s own origin and this start\'s approval token: nothing else gives one', async () => {
    const f = fixture();
    const gateway = { 'x-agentic-os-mcp-delivery': deliveryKey(f.config.dataDir) };
    const attempts: Array<[string, Record<string, string>]> = [
      ['no page key', { ...f.page, ...NO_PAGE_KEY }],
      ['the page key alone', {}],
      ['the page key and the origin, no token', { origin: ORIGIN }],
      ['a token from an earlier start', { origin: ORIGIN, 'x-agentic-os-approval': 'from-an-earlier-start' }],
      ['another origin', { origin: 'http://evil.example', 'x-agentic-os-approval': f.token }],
      ['another port of this PC', { origin: 'http://127.0.0.1:9999', 'x-agentic-os-approval': f.token }],
      ['no origin', { 'x-agentic-os-approval': f.token }],
      ['the gateway\'s delivery key, no page key', { ...gateway, ...NO_PAGE_KEY }],
      ['the gateway\'s delivery key with everything a script can claim', { ...f.page, ...gateway, ...NO_PAGE_KEY }],
    ];
    for (const [name, headers] of attempts) {
      expect((await call(f.app, 'POST', '/api/trust/grants', f.forAgent(), headers)).status, name).toBe(403);
      expect((await call(f.app, 'POST', '/api/trust/grants', { subject: { level: 'agent', holder: { kind: 'external', id: 'aura' } }, scopes: [{ area: 'all' }], actions: ['read', 'search', 'propose'], network: true }, headers)).status, name).toBe(403);
    }
    expect(f.ctx.trust.grants.all()).toEqual([]);
    expect(f.stored()).toBe('');
    // the owner's page
    const given = await call(f.app, 'POST', '/api/trust/grants', f.forAgent({ note: 'for the migration' }), f.page);
    expect(given.status).toBe(200);
    expect(given.json).toMatchObject({ id: expect.stringMatching(/^tg_[a-f0-9]{16}$/), revision: 1, subject: { level: 'agent', holder: { kind: 'agent', id: f.agent.id } }, scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: false, note: 'for the migration', givenBy: { kind: 'user' } });
    // and the same for making it smaller or ending it
    for (const [name, headers] of attempts) {
      expect((await call(f.app, 'POST', `/api/trust/grants/${given.json.id}/narrow`, { scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: false, expiresAt: '2099-01-01T00:00:00.000Z' }, headers)).status, name).toBe(403);
      expect((await call(f.app, 'POST', `/api/trust/grants/${given.json.id}/withdraw`, undefined, headers)).status, name).toBe(403);
    }
    expect((await call(f.app, 'GET', '/api/trust/grants')).json.grants).toMatchObject([{ id: given.json.id, revision: 1, state: 'live' }]);
    // the gateway's own routes are elsewhere, and none of them is one of these
    const routes = f.app.routes.filter((r) => r.path.includes('/trust/')).map((r) => `${r.method} ${r.path}`).sort();
    // and the owner's standing choice for his agents' changes (2026-11-10), changed with the same proof (writeback.test.ts)
    // and (4b.5) an assistant's level and an MCP server's tools marked as reading, with the same proof (connection-access.test.ts)
    expect(routes).toEqual(['GET /api/trust/audit', 'GET /api/trust/explain', 'GET /api/trust/grants', 'GET /api/trust/writeback', 'POST /api/trust/connections/assistant', 'POST /api/trust/connections/mcp-reads', 'POST /api/trust/grants', 'POST /api/trust/grants/:id/narrow', 'POST /api/trust/grants/:id/withdraw', 'POST /api/trust/writeback']);
    expect(f.app.routes.some((r) => r.path.startsWith(GATEWAY_ROUTES) && /trust|grant/.test(r.path))).toBe(false);
    // the gateway's vault routes (2.3b) only read, each call decided by the trust model; none gives, writes or proposes
    expect(f.app.routes.filter((r) => r.path.startsWith(GATEWAY_ROUTES) && /vault/.test(r.path)).map((r) => `${r.method} ${r.path}`).sort()).toEqual(['POST /api/platform/mcp/vault/list', 'POST /api/platform/mcp/vault/read', 'POST /api/platform/mcp/vault/search']);
  });

  it('takes who gives from the listener, never from the request, and takes only what a grant is made of', async () => {
    const f = fixture();
    for (const extra of [{ givenBy: { kind: 'device', id: 'rd1' } }, { by: 'agent' }, { id: 'tg_0000000000000000' }, { revision: 9 }, { withdrawnAt: null }, { history: [] }, { selectedBy: { kind: 'user' } }]) expect((await call(f.app, 'POST', '/api/trust/grants', f.forAgent(extra), f.page)).status, JSON.stringify(extra)).toBe(400);
    const bad: Array<[object, number, RegExp?]> = [
      [f.forAgent({ actions: ['read', 'write'] }), 400, /No grant gives "write"/],
      [f.forAgent({ actions: [] }), 400],
      [f.forAgent({ scopes: [] }), 400],
      [f.forAgent({ scopes: [{ area: 'everything' }] }), 400],
      [f.forAgent({ scopes: [{ area: 'all', admin: true }] }), 400],
      [f.forAgent({ expiresAt: '2020-01-01T00:00:00.000Z' }), 400, /still ahead/],
      [f.forAgent({ subject: { level: 'agent', holder: { kind: 'user' } } }), 400],
      [f.forAgent({ subject: { level: 'agent', holder: { kind: 'agent', id: f.agent.id, name: 'owner' } } }), 400],
      [f.forAgent({ subject: { level: 'everyone' } }), 400],
      [f.forAgent({ subject: { level: 'agent', holder: { kind: 'external', id: 'aura' } } }), 400, /"network": true/],
      [f.forAgent({ subject: { level: 'agent', holder: { kind: 'agent', id: '0'.repeat(32) } } }), 404, /No agent Lattice Aspect runs has that id/],
      [f.forAgent({ subject: { level: 'project', projectId: 'proj_missing' } }), 404, /No project has that id/],
      [f.forAgent({ subject: { level: 'workspace', teamId: '0'.repeat(32) } }), 404, /No Team Workspace has that id/],
    ];
    for (const [input, status, words] of bad) {
      const r = await call(f.app, 'POST', '/api/trust/grants', input, f.page);
      expect(r.status, JSON.stringify(input)).toBe(status);
      if (words) expect(r.json.error).toMatch(words);
    }
    expect((await call(f.app, 'POST', '/api/trust/grants', 'not json' as never, f.page)).status).toBe(400);
    expect(f.ctx.trust.grants.all()).toEqual([]);
    for (const id of ['tg_0000000000000000', 'nope', 'tg_']) {
      expect((await call(f.app, 'POST', `/api/trust/grants/${id}/withdraw`, undefined, f.page)).status).toBe(404);
      expect((await call(f.app, 'POST', `/api/trust/grants/${id}/narrow`, { scopes: [{ area: 'other' }], actions: ['read'], network: false }, f.page)).status).toBe(404);
    }
  });

  it('holds from the very next decision: given, narrowed, withdrawn, each at once and each in the app\'s history', async () => {
    const f = fixture();
    expect((await f.explain()).decision.allow).toBe(false);
    const g = (await call(f.app, 'POST', '/api/trust/grants', f.forAgent({ scopes: [{ area: 'project', key: 'Project B' }, { area: 'other' }], actions: ['read', 'search'] }), f.page)).json;
    expect((await f.explain()).decision).toMatchObject({ allow: true, basis: 'grant', grantId: g.id, level: 'agent' });
    expect((await f.explain('05 - Timeline/2026-11.md', '&action=search')).decision.allow).toBe(true);
    // the same grant again is the grant that is there
    expect((await call(f.app, 'POST', '/api/trust/grants', f.forAgent({ scopes: [{ area: 'other' }, { area: 'project', key: 'project b' }], actions: ['search', 'read'] }), f.page)).json.id).toBe(g.id);
    const narrowed = await call(f.app, 'POST', `/api/trust/grants/${g.id}/narrow`, { scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: false }, f.page);
    expect(narrowed).toMatchObject({ status: 200, json: { id: g.id, revision: 2, scopes: [{ area: 'project', key: 'project b' }], actions: ['read'] } });
    expect((await f.explain()).decision.allow).toBe(true);
    expect((await f.explain('05 - Timeline/2026-11.md')).decision.allow).toBe(false);
    expect((await f.explain(B_NOTE, '&action=search')).decision.allow).toBe(false);
    // narrowing never adds
    const wider = await call(f.app, 'POST', `/api/trust/grants/${g.id}/narrow`, { scopes: [{ area: 'all' }], actions: ['read'], network: false }, f.page);
    expect(wider).toMatchObject({ status: 400, json: { error: expect.stringMatching(/Narrowing only takes away/) } });
    expect((await call(f.app, 'POST', `/api/trust/grants/${g.id}/narrow`, { scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: true }, f.page)).status).toBe(400);
    expect((await f.explain('05 - Timeline/2026-11.md')).decision.allow).toBe(false);
    const withdrawn = await call(f.app, 'POST', `/api/trust/grants/${g.id}/withdraw`, undefined, f.page);
    expect(withdrawn).toMatchObject({ status: 200, json: { id: g.id, revision: 3, withdrawnBy: { kind: 'user' } } });
    expect((await f.explain()).decision).toMatchObject({ allow: false, code: 'outside-scope' });
    expect((await call(f.app, 'POST', `/api/trust/grants/${g.id}/withdraw`, undefined, f.page)).json.revision).toBe(3);
    expect((await call(f.app, 'POST', `/api/trust/grants/${g.id}/narrow`, { scopes: [{ area: 'project', key: 'project b' }], actions: ['read'], network: false }, f.page)).status).toBe(409);
    expect((await call(f.app, 'GET', '/api/trust/grants')).json.grants).toMatchObject([{ id: g.id, state: 'withdrawn', history: [{ change: 'given' }, { change: 'narrowed' }, { change: 'withdrawn' }] }]);
    const events = f.ctx.store.readEvents({ entityType: 'preference' }).filter((e) => e.type.startsWith('trust.grant.'));
    expect(events.map((e) => [e.type, e.entityId, e.actor])).toEqual([['trust.grant.given', `trust:${g.id}`, { kind: 'user', name: 'You' }], ['trust.grant.narrowed', `trust:${g.id}`, { kind: 'user', name: 'You' }], ['trust.grant.withdrawn', `trust:${g.id}`, { kind: 'user', name: 'You' }]]);
    expect(events[0]!.summary).toMatch(/^Vault grant given: The agent [a-f0-9]{8} may read, search: notes outside the essentials and the projects, project "project b"'s notes, not with the network on\.$/);
    // it is the app's state: in its data folder, and nowhere in the vault
    expect(JSON.parse(f.stored())).toMatchObject({ schemaVersion: 1, grants: [{ id: g.id }] });
    expect(fs.readdirSync(f.config.vaultPath!).sort()).toEqual(['01 - Personal', '03 - Projects', '05 - Timeline']);
  });

  it('gives each level through the route, to a project\'s agents and to a team', async () => {
    const f = fixture();
    const team = f.ctx.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Feature team', objective: 'Ship it.', participants: [{ sessionId: f.agent.id }] }).team.id;
    expect((await f.explain()).principal).toMatchObject({ team: { id: team, role: 'teammate' } });
    for (const subject of [{ level: 'project', projectId: 'proj_a' }, { level: 'workspace', teamId: team }, { level: 'tool', holder: { kind: 'agent', id: f.agent.id }, tool: 'vault.read' }]) {
      const g = await call(f.app, 'POST', '/api/trust/grants', { subject, scopes: [{ area: 'project', key: 'project b' }], actions: ['read'] }, f.page);
      expect(g.status, subject.level).toBe(200);
      const through = subject.level === 'tool' ? '&tool=vault.read' : '';
      expect((await f.explain(B_NOTE, through)).decision, subject.level).toMatchObject({ allow: true, basis: 'grant', grantId: g.json.id, level: subject.level });
      if (subject.level === 'tool') expect((await f.explain(B_NOTE, '&tool=vault.search')).decision.allow).toBe(false);
      await call(f.app, 'POST', `/api/trust/grants/${g.json.id}/withdraw`, undefined, f.page);
      expect((await f.explain(B_NOTE, through)).decision.allow, subject.level).toBe(false);
    }
  });
});

describe('through the remote door', () => {
  it('a device that is not paired gets nothing; a paired device is the owner, and is recorded as that device', async () => {
    const f = fixture(), d = doorOf(f);
    expect((await call(f.app, 'POST', '/api/remote/switch', { enabled: true }, f.page)).status).toBe(200);
    for (const [method, url] of [['GET', '/api/trust/grants'], ['GET', '/api/trust/audit'], ['GET', `/api/trust/explain?session=${f.agent.id}&path=x`], ['POST', '/api/trust/grants']] as const) expect((await d.viaServe(method, url, method === 'POST' ? { body: f.forAgent(), headers: { 'x-agentic-os-approval': f.token } } : {})).status, url).toBe(401);
    const { cookie, device } = await d.paired();
    // the device's cookie is its proof; the token and its own origin are still needed for a change
    expect((await d.viaServe('POST', '/api/trust/grants', { body: f.forAgent(), cookie })).status).toBe(403);
    expect((await d.viaServe('POST', '/api/trust/grants', { body: f.forAgent(), cookie, headers: { 'x-agentic-os-approval': f.token }, origin: ORIGIN })).status).toBe(403);
    expect((await d.viaServe('POST', '/api/trust/grants', { body: f.forAgent(), cookie, headers: { 'x-agentic-os-approval': f.token }, origin: null })).status).toBe(403);
    // the PC's page key means nothing through the door
    expect((await d.viaServe('POST', '/api/trust/grants', { body: f.forAgent(), cookie: f.cookie, headers: { 'x-agentic-os-approval': f.token } })).status).toBe(401);
    expect(f.ctx.trust.grants.all()).toEqual([]);
    const given = await d.viaServe('POST', '/api/trust/grants', { body: f.forAgent(), cookie, headers: { 'x-agentic-os-approval': f.token } });
    expect(given).toMatchObject({ status: 200, json: { givenBy: { kind: 'device', id: device.id }, scopes: [{ area: 'project', key: 'project b' }] } });
    expect((await d.viaServe('GET', `/api/trust/explain?session=${f.agent.id}&path=${enc(B_NOTE)}`, { cookie })).json.decision).toMatchObject({ allow: true, basis: 'grant' });
    expect((await d.viaServe('GET', '/api/trust/audit', { cookie })).status).toBe(200);
    const gone = await d.viaServe('POST', `/api/trust/grants/${given.json.id}/withdraw`, { cookie, headers: { 'x-agentic-os-approval': f.token } });
    expect(gone).toMatchObject({ status: 200, json: { withdrawnBy: { kind: 'device', id: device.id } } });
    expect((await f.explain()).decision.allow).toBe(false);
    // both changes are in the history as the owner's, made from that device
    const events = f.ctx.store.readEvents({ entityType: 'preference' }).filter((e) => e.type.startsWith('trust.grant.'));
    expect(events.map((e) => [e.type, e.actor.name])).toEqual([['trust.grant.given', 'You via iPad'], ['trust.grant.withdrawn', 'You via iPad']]);
    const remote = f.ctx.store.readEvents({ entityType: 'remote' }).filter((e) => e.type === 'remote.action').map((e) => e.summary);
    expect(remote).toEqual(['POST /api/trust/grants (200)', `POST /api/trust/grants/${given.json.id}/withdraw (200)`]);
    // a device whose pairing is revoked is no one again
    expect((await call(f.app, 'POST', `/api/remote/devices/${device.id}/revoke`, undefined, f.page)).status).toBe(200);
    expect((await d.viaServe('POST', '/api/trust/grants', { body: f.forAgent(), cookie, headers: { 'x-agentic-os-approval': f.token } })).status).toBe(401);
    expect((await d.viaServe('GET', '/api/trust/audit', { cookie })).status).toBe(401);
  });

  it('a context selection is recorded as the page\'s on the PC and as the device\'s through the door', async () => {
    const f = fixture(), d = doorOf(f), url = `/api/managed/sessions/${f.agent.id}/context`;
    const body = (note: string) => ({ refs: [{ kind: 'file', root: 'vault', path: note, reason: 'picked' }], instructions: 'Check the facts.' });
    // without the page's proof nothing is selected and nothing is recorded
    for (const headers of [{ ...f.page, ...NO_PAGE_KEY }, {}, { origin: ORIGIN }]) expect((await call(f.app, 'POST', url, body(B_NOTE), headers)).status).toBe(403);
    expect((await call(f.app, 'GET', '/api/trust/audit', undefined, f.reader)).json.records).toEqual([]);
    // a reference that says who picked it is not a reference
    expect((await call(f.app, 'POST', url, { refs: [{ kind: 'file', root: 'vault', path: B_NOTE, reason: 'picked', selectedBy: { kind: 'user' } }], instructions: '' }, f.page)).status).toBe(400);
    const local = await call(f.app, 'POST', url, body(B_NOTE), f.page);
    expect(local.status).toBe(200);
    expect(JSON.parse(local.json.text).resources[0]).toMatchObject({ provenance: 'untrusted_resource', content: 'B-PLAN-FACT' });
    const { cookie, device } = await d.paired();
    const remote = await d.viaServe('POST', url, { body: body('05 - Timeline/2026-11.md'), cookie, headers: { 'x-agentic-os-approval': f.token } });
    expect(remote.status).toBe(200);
    const records = (await call(f.app, 'GET', '/api/trust/audit', undefined, f.reader)).json.records;
    expect(records).toMatchObject([
      { asked: { kind: 'device', id: device.id }, for: { kind: 'agent', id: f.agent.id }, via: { kind: 'context-packet', ref: remote.json.id }, scope: { basis: 'user-selection' }, matched: { area: 'other', paths: ['05 - Timeline/2026-11.md'] }, approval: 'user-selection', outcome: 'allowed' },
      { asked: { kind: 'user' }, for: { kind: 'agent', id: f.agent.id }, via: { kind: 'context-packet', ref: local.json.id }, scope: { basis: 'user-selection' }, matched: { area: 'project', project: 'project b', paths: [B_NOTE] }, approval: 'user-selection', outcome: 'allowed' },
    ]);
    expect(records).toHaveLength(2);
    expect((await call(f.app, 'GET', `/api/trust/audit?for=${enc(`agent:${f.agent.id}`)}&outcome=allowed&limit=1`, undefined, f.reader)).json).toMatchObject({ records: [{ asked: { kind: 'device' } }], more: true });
    expect(JSON.stringify(records)).not.toMatch(/B-PLAN-FACT|TIMELINE-FACT|Check the facts/);
  });
});

describe('the owner\'s standing choice: the whole vault for every agent the app runs',() => {
  const WHOLE = { subject: { level: 'agents' }, scopes: [{ area: 'all' }], actions: ['read', 'search', 'propose'], network: true };
  const TIMELINE = '05 - Timeline/2026-11.md';

  it('is given only by the owner\'s page, holds for every agent from the next decision, and is withdrawn the same way', async () => {
    const f = fixture();
    expect(await f.explain(TIMELINE)).toMatchObject({ decision: { allow: false, code: 'outside-scope', grantable: true } });
    // no page key, no approval token, another origin: refused, and nothing is stored
    for (const headers of [{}, { origin: ORIGIN }, { origin: 'http://evil.example', 'x-agentic-os-approval': f.token }, { ...f.page, ...NO_PAGE_KEY }]) expect((await call(f.app, 'POST', '/api/trust/grants', WHOLE, headers)).status).toBe(403);
    expect(f.stored()).toBe('');
    // a subject that carries anything more than its level is not this grant
    expect((await call(f.app, 'POST', '/api/trust/grants', { ...WHOLE, subject: { level: 'agents', holder: { kind: 'external', id: 'aura' } } }, f.page)).status).toBe(400);
    const given = await call(f.app, 'POST', '/api/trust/grants', WHOLE, f.page);
    expect(given.status).toBe(200);
    expect(given.json).toMatchObject({ subject: { level: 'agents' }, scopes: [{ area: 'all' }], actions: ['read', 'search', 'propose'], network: true, givenBy: { kind: 'user' } });
    expect(JSON.parse(f.stored())).toMatchObject({ schemaVersion: 2, grants: [{ id: given.json.id }] });
    expect((await call(f.app, 'GET', '/api/trust/grants')).json.grants).toMatchObject([{ id: given.json.id, state: 'live', summary: 'Every agent Lattice Aspect runs may read, search, propose: all your notes, also with the network on.' }]);
    // the agent that was there, and one made afterwards with the network on
    for (const action of ['read', 'search', 'propose']) expect(await f.explain(TIMELINE, `&action=${action}`)).toMatchObject({ decision: { allow: true, basis: 'grant', grantId: given.json.id, level: 'agents' } });
    expect(await f.explain(TIMELINE, '&action=write')).toMatchObject({ decision: { allow: false, code: 'never' } });
    const later = f.ctx.agents.managed!.create({ provider: 'claude', projectId: 'proj_a', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true, access: 'standard', network: 'on' } });
    expect((await call(f.app, 'GET', `/api/trust/explain?session=${later.id}&path=${enc(B_NOTE)}`, undefined, f.reader)).json).toMatchObject({ principal: { network: true }, decision: { allow: true, level: 'agents' } });
    // never an external assistant
    expect((await call(f.app, 'GET', `/api/trust/explain?external=aura&path=${enc(TIMELINE)}`, undefined, f.reader)).json).toMatchObject({ decision: { allow: false } });
    // giving it again is the same grant; withdrawing it holds at once and the file needs schema 2 no longer
    expect((await call(f.app, 'POST', '/api/trust/grants', WHOLE, f.page)).json.id).toBe(given.json.id);
    expect((await call(f.app, 'POST', `/api/trust/grants/${given.json.id}/withdraw`, undefined, { origin: ORIGIN })).status).toBe(403);
    expect((await call(f.app, 'POST', `/api/trust/grants/${given.json.id}/withdraw`, undefined, f.page)).json).toMatchObject({ withdrawnBy: { kind: 'user' } });
    expect(await f.explain(TIMELINE)).toMatchObject({ decision: { allow: false, code: 'outside-scope' } });
    expect(await f.explain('03 - Projects/Project A.md')).toMatchObject({ decision: { allow: true, basis: 'default' } });
  });
});
