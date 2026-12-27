import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call, createApp, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';
import { createContext, GATEWAY_ROUTES, OPEN_READS, PAGE_ONLY, READ_PAGE_ONLY, TURN_TOOL_ROUTES } from '../app.js';
import { holdsPageKey, pageSession } from '../lib/page-key.js';
import { deliveryKey, gatewayReadPath } from '../platform/mcp-inbox.js';
import { ENDPOINTS } from '../mcp-gateway/backend.js';
import type { ModuleId } from '../../shared/modules.js';

// What a page holds and what it gets for it (2026-11-01; docs/INTEGRATIONS.md, "The page key"). A program that only speaks
// HTTP to 127.0.0.1 must not get this start's approval token or change anything, whatever headers it claims. The remote
// door's side is in remote-door.test.ts and the terminal sockets' in spatial.test.ts.
const LOCAL = 'http://127.0.0.1:4871';
/** Everything a browser sends that a script can simply claim too. */
const CLAIMED = { ...NO_PAGE_KEY, origin: LOCAL, referer: `${LOCAL}/`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };

/** modulesOn: what a test of a module's own routes needs on, so this file also passes with AGENTIC_OS_MODULES_OFF=all (upgrade
 * plan 5.2); every other test walks whatever modules are on. */
function fixture(modulesOn?: ModuleId[]) {
  const t = testApp({ vault: true, vaultFiles: { '03 - Projects/Note.md': '# Note' }, ...(modulesOn ? { modulesOn } : {}) });
  const file = path.join(t.config.dataDir, 'page.key');
  const key = () => fs.readFileSync(file, 'utf8').trim();
  const cookie = () => `aos-page-${t.config.port}=${key()}`;
  return { ...t, token: t.ctx.orchestration.approvalToken, file, key, cookie };
}

function everyFile(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? everyFile(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

describe('page access: the approval token', () => {
  it('reaches no request that only claims to be the page', async () => {
    const f = fixture();
    for (const url of ['/api/managed/status', '/api/orchestration/status', '/api/health', '/api/workspace', '/api/remote/status', '/api/voice/status', '/api/page/approval']) {
      for (const headers of [NO_PAGE_KEY, CLAIMED]) {
        const r = await call(f.app, 'GET', url, undefined, headers);
        expect(JSON.stringify(r.json), `${url} ${JSON.stringify(headers)}`).not.toContain(f.token);
      }
    }
    for (const headers of [NO_PAGE_KEY, CLAIMED, { cookie: `aos-page-${f.config.port}=made-up` }, { cookie: `aos-page-4872=${f.key()}` }]) expect((await call(f.app, 'GET', '/api/page/approval', undefined, headers)).status).toBe(403);
  });

  it('keeps what the two status routes are for', async () => {
    const f = fixture();
    const managed = (await call(f.app, 'GET', '/api/managed/status')).json;
    expect(managed.sessions).toEqual([]);
    expect(managed).toHaveProperty('availability');
    expect(managed).not.toHaveProperty('token');
    const orch = (await call(f.app, 'GET', '/api/orchestration/status')).json;
    expect(orch).toMatchObject({ enabled: true });
    expect(orch).not.toHaveProperty('approvalToken');
  });

  it('stops the script of 2026-11-01: read the token, claim the Origin, change something', async () => {
    const f = fixture(['remote']);
    const managed = (await call(f.app, 'GET', '/api/managed/status', undefined, CLAIMED)).json;
    const orch = (await call(f.app, 'GET', '/api/orchestration/status', undefined, CLAIMED)).json;
    for (const token of [managed.token, orch.approvalToken]) {
      const headers = { ...CLAIMED, 'x-agentic-os-approval': String(token) };
      expect((await call(f.app, 'POST', '/api/remote/switch', { enabled: true }, headers)).status).toBe(403);
      expect((await call(f.app, 'PUT', '/api/files/vault-writable', { folders: ['03 - Projects'] }, headers)).status).toBe(403);
    }
    expect(f.ctx.remote.enabled).toBe(false);
    expect(f.ctx.files.vaultWritable()).toEqual([]);
  });

  it('goes to the page that holds the key, and a change still needs its exact origin', async () => {
    const f = fixture(['remote']);
    const got = await call(f.app, 'GET', '/api/page/approval', undefined, { cookie: f.cookie() });
    expect(got).toEqual({ status: 200, json: { token: f.token } });
    const page = { cookie: f.cookie(), 'x-agentic-os-approval': got.json.token };
    expect((await call(f.app, 'POST', '/api/remote/switch', { enabled: true }, { ...page, origin: 'http://evil.example' })).status).toBe(403);
    expect((await call(f.app, 'POST', '/api/remote/switch', { enabled: true }, page)).status).toBe(403);
    expect((await call(f.app, 'POST', '/api/remote/switch', { enabled: true }, { ...page, origin: LOCAL })).status).toBe(200);
    expect(f.ctx.remote.enabled).toBe(true);
  });
});

describe('page access: changing anything', () => {
  const ID = '0'.repeat(32);
  const watcherWebhook = '/api/watcher-webhook/:id';
  /** Every change the service offers, read from the app itself, so a route added later cannot be missed. */
  const changes = (f: ReturnType<typeof fixture>) => f.app.routes.filter((r) => !['GET', 'HEAD', 'OPTIONS', 'ALL'].includes(r.method)).map((r) => ({ method: r.method, path: r.path, url: r.path.replace(/:[^/]+/g, ID) }));
  /** The handlers behind the routes a local script could reach before, watched so a test can say none of them ran. */
  const watch = (f: ReturnType<typeof fixture>) => [vi.spyOn(f.ctx.agents, 'send'), vi.spyOn(f.ctx.agents, 'startNew'), vi.spyOn(f.ctx.agents, 'openTerminal'), vi.spyOn(f.ctx.terminals, 'create'), vi.spyOn(f.ctx.files, 'writeText'), vi.spyOn(f.ctx.projects, 'summarize'), vi.spyOn(f.ctx.memory, 'apply')];
  const claims = (f: ReturnType<typeof fixture>) => [NO_PAGE_KEY, CLAIMED, { ...CLAIMED, 'x-agentic-os-approval': f.token }, { ...CLAIMED, cookie: `aos-page-${f.config.port}=made-up` }, { ...CLAIMED, cookie: `aos-page-${f.config.port + 1}=${f.key()}` }, { ...CLAIMED, cookie: `aos-device=${f.key()}` }];

  it('refuses every route without the key, whatever else the request claims, before its handler runs', async () => {
    const f = fixture(), handlers = watch(f), state = JSON.stringify(f.ctx.store.state);
    const local = changes(f).filter((r) => !r.path.startsWith(GATEWAY_ROUTES) && !r.path.startsWith(`${TURN_TOOL_ROUTES}/`)
      && !(r.method === 'POST' && r.path === watcherWebhook));
    expect(local.length).toBeGreaterThan(140);
    for (const r of local) {
      for (const headers of claims(f)) expect(await call(f.app, r.method, r.url, {}, headers), `${r.method} ${r.path}`).toEqual({ status: 403, json: { error: PAGE_ONLY, code: 'FORBIDDEN' } });
    }
    for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
    expect(JSON.stringify(f.ctx.store.state)).toBe(state);
  });

  it('allows only the exact Watcher POST to use its own credential, and refuses page claims there', async () => {
    const f = fixture(), webhook = changes(f).filter(r => r.path.startsWith('/api/watcher-webhook/'));
    expect([...new Set(webhook.map(r => r.method + ' ' + r.path))]).toEqual(['POST ' + watcherWebhook]);
    const { url } = webhook[0]!;
    const event = { id: 'fixture', kind: 'ci', outcome: 'failed' };
    for (const headers of [...claims(f), { ...CLAIMED, cookie: f.cookie(), 'x-agentic-os-approval': f.token }]) {
      expect(await call(f.app, 'POST', url, event, headers)).toEqual({ status: 403, json: null });
    }
    expect(await call(f.app, 'PUT', url, event, NO_PAGE_KEY)).toEqual({ status: 403, json: { error: PAGE_ONLY, code: 'FORBIDDEN' } });
    expect(await call(f.app, 'GET', url, undefined, NO_PAGE_KEY)).toEqual({ status: 403, json: { error: READ_PAGE_ONLY, code: 'FORBIDDEN' } });
  });

  it('stops a local script on the routes that never asked for the token', async () => {
    const f = fixture(), handlers = watch(f);
    const project = (await call(f.app, 'POST', '/api/projects', { name: 'Scratch', rootPath: f.root }, { origin: LOCAL })).json;
    const root = `project:${project.id}`, target = path.join(f.root, 'written.txt');
    const write = { root, path: 'written.txt', text: 'from a script', encoding: 'utf-8', eol: 'lf', baseVersion: null };
    const attempts: [string, string, unknown][] = [
      ['POST', `/api/agents/claude/${ID}/messages`, { text: 'hello' }],
      ['POST', '/api/agents/new', { provider: 'claude', projectId: project.id, text: 'hello' }],
      ['POST', `/api/agents/claude/${ID}/terminal`, {}],
      ['POST', '/api/terminals', { root }],
      ['PUT', '/api/files/write', write],
      ['POST', `/api/projects/${project.id}/summary`, {}],
      ['POST', `/api/memory/${ID}/apply`, { target: 'scratch' }],
    ];
    for (const [method, url, body] of attempts) for (const headers of claims(f)) expect((await call(f.app, method, url, body, headers)).status, `${method} ${url}`).toBe(403);
    for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
    expect(fs.existsSync(target)).toBe(false);
    expect(f.ctx.terminals.list()).toEqual([]);
    // the same request from the page goes through
    expect((await call(f.app, 'PUT', '/api/files/write', write, { origin: LOCAL })).status).toBe(200);
    expect(fs.readFileSync(target, 'utf8')).toBe('from a script');
  });

  it('leaves the gateway its own key, which is the only thing its routes answer to', async () => {
    const f = fixture(['mcp-gateway']), gateway = changes(f).filter((r) => r.path.startsWith(GATEWAY_ROUTES));
    expect(gateway.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      // Issues and Releases' two tools at the gateway (package D, 2026-11-19; server/platform/mcp-issues.ts): gatewayOnly
      // runs before the body is read, so the loop below holds them to the delivery key like every other route here
      'POST /api/platform/mcp/issues/read',
      'POST /api/platform/mcp/issues/write',
      'POST /api/platform/mcp/managed/:id/messages',
      'POST /api/platform/mcp/messages',
      'POST /api/platform/mcp/orchestrate',
      'POST /api/platform/mcp/teams',
      'POST /api/platform/mcp/teams/:id/members',
      // the vault tools at the gateway (upgrade plan 2.3b): reads, decided by the trust model for the calling client
      'POST /api/platform/mcp/vault/list',
      'POST /api/platform/mcp/vault/read',
      'POST /api/platform/mcp/vault/search',
      // Hermes's voice profile, during a voice call's open job (2026-11-02)
      'POST /api/platform/mcp/voice/actions',
      'POST /api/platform/mcp/workspace-proposals',
    ]);
    const delivery = { 'x-agentic-os-mcp-delivery': deliveryKey(f.config.dataDir) };
    for (const r of gateway) {
      // what a page holds opens nothing here; call() sends the gateway's routes no key unless a test names one
      for (const headers of [{}, { cookie: f.cookie() }, { origin: LOCAL, cookie: f.cookie() }, { 'x-agentic-os-mcp-delivery': f.key() }, { ...delivery, origin: LOCAL }]) expect((await call(f.app, r.method, r.url, {}, headers)).status, `${r.path} ${Object.keys(headers)}`).toBe(404);
      const got = await call(f.app, r.method, r.url, {}, delivery);
      expect(got.status, r.path).not.toBe(404);
      expect(got.json?.error, r.path).not.toBe(PAGE_ONLY);
    }
  });

  it('leaves the tool bridge its sessions\' own secrets, which are the only thing its route answers to (turn-tools.ts)', async () => {
    const f = fixture(), bridge = changes(f).filter((r) => r.path.startsWith(`${TURN_TOOL_ROUTES}/`));
    expect(bridge.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/turn-tools/call']);
    const secret = { 'x-agentic-os-turn-tools': f.ctx.turnTools.open('0'.repeat(32)) };
    for (const headers of [{}, { cookie: f.cookie() }, { origin: LOCAL, cookie: f.cookie() }, { 'x-agentic-os-turn-tools': f.key() }, { ...secret, origin: LOCAL }]) expect((await call(f.app, 'POST', '/api/turn-tools/call', {}, headers)).status, Object.keys(headers).join()).toBe(404);
    const got = await call(f.app, 'POST', '/api/turn-tools/call', { name: 'vault_search', input: {}, callId: 'c1' }, { ...NO_PAGE_KEY, ...secret });
    expect(got).toEqual({ status: 200, json: { text: 'No turn of this conversation is running; the tool was not run.', success: false } });
  });

  it('gives no other route the gateway\'s exemption through its path', async () => {
    const f = fixture(), handlers = watch(f);
    const start = { provider: 'claude', projectId: 'p1', text: 'hello' };
    for (const url of ['/api/platform/mcp/../../agents/new', '/api/platform/mcp/%2e%2e/%2e%2e/agents/new', '/api/platform/mcp/..%2f..%2fagents/new', '/api/platform/mcp//../../agents/new', '/API/agents/new']) expect((await call(f.app, 'POST', url, start, NO_PAGE_KEY)).status, url).toBeGreaterThanOrEqual(400);
    for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
  });

  it('reads the key only from its own cookie', () => {
    const key = 'k'.repeat(43);
    expect(holdsPageKey(`aos-page-4871=${key}`, 4871, key)).toBe(true);
    expect(holdsPageKey(`theme=dark; aos-page-4871=${key}; other=1`, 4871, key)).toBe(true);
    for (const header of [undefined, '', 'aos-page-4871', 'aos-page-4871=', `aos-page-4872=${key}`, `xaos-page-4871=${key}`, `aos-page-4871=${key}x`, `aos-page-4871=${key.slice(1)}`, `other=aos-page-4871=${key}`, `aos-page-4871=wrong; aos-page-4871=${key}`]) expect(holdsPageKey(header, 4871, key), String(header)).toBe(false);
    // or this start's page credential, in the same cookie, and only this start's
    const session = pageSession(key, 's'.repeat(22)), earlier = pageSession(key, 'e'.repeat(22));
    expect(holdsPageKey(`aos-page-4871=${session}`, 4871, key, session)).toBe(true);
    expect(holdsPageKey(`aos-page-4871=${key}`, 4871, key, session)).toBe(true);
    for (const header of [`aos-page-4871=${earlier}`, `aos-page-4872=${session}`, `aos-page-4871=${session}x`]) expect(holdsPageKey(header, 4871, key, session), header).toBe(false);
    expect(holdsPageKey(`aos-page-4871=${session}`, 4871, key)).toBe(false);
  });
});

describe('page access: reading anything (security review 6.3, H2, 2026-11-10)', () => {
  // the session stores and Live Activity point at an empty folder, so a read that runs never reaches this PC's real ones
  beforeEach(() => {
    const empty = tmpDir('aos-reads-empty-');
    for (const name of ['AGENTIC_OS_CLAUDE_PROJECTS', 'AGENTIC_OS_CODEX_SESSIONS', 'AGENTIC_OS_CLAUDE_APP_SESSIONS', 'AGENTIC_OS_CLAUDE_SESSIONS']) vi.stubEnv(name, empty);
    vi.stubEnv('AGENTIC_OS_ACTIVITY', 'off');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  const ID = '0'.repeat(32);
  /** Every read the service offers, read from the app itself, so a route added later cannot be missed. */
  const reads = (f: ReturnType<typeof fixture>) => f.app.routes.filter((r) => r.method === 'GET' && r.path.startsWith('/api/')).map((r) => ({ path: r.path, url: r.path.replace(/:[^/]+/g, ID) }));
  /** What a read without the key is told, whatever it asked for. */
  const REFUSED = { status: 403, json: { error: READ_PAGE_ONLY, code: 'FORBIDDEN' } };
  const delivery = (f: ReturnType<typeof fixture>) => ({ 'x-agentic-os-mcp-delivery': deliveryKey(f.config.dataDir) });

  it('refuses every read without the key, the same way for every path, before its handler runs', async () => {
    const f = fixture();
    const handlers = [vi.spyOn(f.ctx.vault, 'readNote'), vi.spyOn(f.ctx.vault, 'listNotes'), vi.spyOn(f.ctx.vault, 'search'), vi.spyOn(f.ctx.agents, 'transcript'), vi.spyOn(f.ctx.agents, 'list'), vi.spyOn(f.ctx.files, 'readText'), vi.spyOn(f.ctx.files, 'list'), vi.spyOn(f.ctx.files, 'find'), vi.spyOn(f.ctx.store, 'exportBundle'), vi.spyOn(f.ctx.attachments, 'list'), ...(f.ctx.remote ? [vi.spyOn(f.ctx.remote, 'status')] : [])];
    const all = reads(f), guarded = all.filter((r) => !OPEN_READS.includes(r.path) && r.path !== TURN_TOOL_ROUTES);
    expect(guarded.length).toBeGreaterThan(120);
    // only these answer without the key, each with its own check: health's bare answer, the entry link, the two proofs, the tool bridge's secret
    expect(all.filter((r) => !guarded.includes(r)).map((r) => r.path).sort()).toEqual(['/api/health', '/api/page/enter', '/api/page/proof', '/api/platform/mcp/proof', '/api/turn-tools']);
    // nothing a script can claim stands in for the key: an Origin, a made-up key, another port's, a door device's cookie, the gateway's key
    const claims = [NO_PAGE_KEY, CLAIMED, { ...CLAIMED, cookie: `aos-page-${f.config.port}=made-up` }, { ...CLAIMED, cookie: `aos-page-${f.config.port + 1}=${f.key()}` }, { cookie: `aos-device=${f.key()}` }, { ...NO_PAGE_KEY, 'x-agentic-os-mcp-delivery': f.key() }, { ...NO_PAGE_KEY, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' }];
    for (const r of guarded) for (const headers of claims) expect(await call(f.app, 'GET', r.url, undefined, headers), `${r.path} ${JSON.stringify(headers)}`).toEqual(REFUSED);
    for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
  });

  it('answers a missing thing exactly as an existing one when the key is missing', async () => {
    const f = fixture();
    const pairs = [['/api/vault/note?path=03%20-%20Projects%2FNote.md', '/api/vault/note?path=nothing-here.md'], [`/api/agents/claude/${ID}/transcript`, '/api/agents/claude/not-a-session/transcript'], ['/api/files/read?root=vault&path=03%20-%20Projects%2FNote.md', '/api/files/read?root=vault&path=none.md'], ['/api/export', '/api/no-such-route']];
    for (const [there, missing] of pairs) {
      const a = await f.app.request(`${LOCAL}${there}`), b = await f.app.request(`${LOCAL}${missing}`);
      expect([a.status, await a.text()], there).toEqual([b.status, await b.text()]);
      expect(a.status).toBe(403);
    }
    // the same for HEAD and OPTIONS, which Hono answers from the same routes
    for (const method of ['HEAD', 'OPTIONS']) expect((await f.app.request(`${LOCAL}/api/vault/note?path=03%20-%20Projects%2FNote.md`, { method })).status, method).toBe(403);
  });

  it('reads with the key what the page reads: notes, files, the export, attachments, conversations, the remote status', async () => {
    const f = fixture();
    const note = await call(f.app, 'GET', '/api/vault/note?path=03%20-%20Projects%2FNote.md');
    expect(note.status).toBe(200);
    expect(JSON.stringify(note.json)).toContain('# Note');
    for (const url of ['/api/vault/notes', '/api/files/roots', '/api/export', '/api/workspace', '/api/events', '/api/memory', '/api/remote/status', '/api/managed/status', '/api/rooms', '/api/teams', `/api/attachments/managed/${ID}`, '/api/orchestration/status', '/api/canvas/export']) {
      const r = await call(f.app, 'GET', url);
      expect(r.json?.error, url).not.toBe(READ_PAGE_ONLY);
      expect(r.status, url).not.toBe(403);
    }
    // a read of something that is not there now says so, to the page
    expect((await call(f.app, 'GET', '/api/vault/note?path=nothing-here.md')).status).toBe(404);
  });

  it('tells a caller without the key only that the service is up and its build', async () => {
    const t = testApp({ vault: true, vaultFiles: { '03 - Projects/Note.md': '# Note' }, ownerName: 'Someone Particular', modulesOn: ['mcp-gateway'] });
    const bare = await call(t.app, 'GET', '/api/health', undefined, NO_PAGE_KEY);
    expect(bare.status).toBe(200);
    expect(Object.keys(bare.json).sort()).toEqual(['name', 'ok', 'version']);
    expect(bare.json).toMatchObject({ ok: true, name: 'agentic-os' });
    const text = JSON.stringify(bare.json);
    for (const secret of [t.config.dataDir, t.config.vaultPath!, t.root, 'Someone Particular', t.ctx.page.key, JSON.stringify(t.config.dataDir).slice(1, -1)]) expect(text).not.toContain(secret);
    // the page, and the gateway on its own read, get the whole answer as before; the gateway's key opens nothing else
    const page = await call(t.app, 'GET', '/api/health');
    expect(page.json).toMatchObject({ ok: true, dataDir: t.config.dataDir, owner: 'Someone Particular', vault: { available: true } });
    const gateway = await call(t.app, 'GET', '/api/health?checks=1', undefined, { ...NO_PAGE_KEY, 'x-agentic-os-mcp-delivery': deliveryKey(t.config.dataDir) });
    expect(gateway.json).toMatchObject({ ok: true, dataDir: t.config.dataDir, memory: expect.any(Object), platform: expect.any(String) });
    expect(gateway.json).toHaveProperty('health');
    // a forged Host gets nothing, key or not
    expect((await call(t.app, 'GET', '/api/health', undefined, { host: 'evil.example' })).status).toBe(403);
    expect((await call(t.app, 'GET', '/api/health', undefined, { host: 'agentic-os.evil.example:4871', ...NO_PAGE_KEY })).status).toBe(403);
  });

  it('opens to the gateway\'s delivery key exactly the reads the gateway makes, and nothing to the page key there', async () => {
    const f = fixture(['mcp-gateway']), key = delivery(f);
    const team = 'a'.repeat(32);
    const gatewayReads = ['/api/health', '/api/health?checks=1', '/api/agents', '/api/teams', `/api/teams/${team}`, '/api/orchestration/usage', '/api/activity/feed?window=60&limit=10', '/api/platform/mcp/conversations?offset=0&limit=20&archived=0', `/api/platform/mcp/conversations/${team}/messages?limit=3`, `/api/platform/mcp/conversations/${team}/messages/1?offset=0`, `/api/platform/mcp/managed/${team}/messages/1?offset=0`, '/api/platform/mcp/events/head?features=1'];
    // every read the gateway's allow-list permits is one the service opens to its key (server/mcp-gateway/backend.ts)
    for (const e of [...ENDPOINTS, ...gatewayReads]) expect(gatewayReadPath(new URL(e, LOCAL).pathname), e).toBe(true);
    for (const url of gatewayReads.filter((u) => !u.startsWith('/api/health'))) {
      expect(await call(f.app, 'GET', url, undefined, NO_PAGE_KEY), url).toEqual(REFUSED);
      expect(await call(f.app, 'GET', url, undefined, { ...key, origin: LOCAL, cookie: '' }), `${url} with an Origin`).toEqual(REFUSED);
      const got = await call(f.app, 'GET', url, undefined, key);
      expect(got.json?.error, url).not.toBe(READ_PAGE_ONLY);
    }
    // the key opens no other read
    for (const url of ['/api/vault/note?path=03%20-%20Projects%2FNote.md', '/api/export', '/api/files/roots', `/api/agents/claude/${ID}/transcript`, '/api/remote/status', '/api/workspace', '/api/page/approval', `/api/teams/${team}/delete-plan`, '/api/agents/options']) expect(await call(f.app, 'GET', url, undefined, { ...NO_PAGE_KEY, ...key }), url).toEqual(REFUSED);
    // the gateway's own conversation routes answer only its key; the page key gets what a stranger would there
    expect((await call(f.app, 'GET', '/api/platform/mcp/conversations?offset=0&limit=20&archived=0', undefined, { cookie: f.cookie() })).status).toBe(404);
    expect((await call(f.app, 'GET', '/api/platform/mcp/conversations?offset=0&limit=20&archived=0', undefined, key)).status).toBe(200);
  });

  it('leaves the tool bridge\'s read to its own secret', async () => {
    const f = fixture();
    for (const headers of [NO_PAGE_KEY, { cookie: f.cookie() }]) expect((await call(f.app, 'GET', TURN_TOOL_ROUTES, undefined, headers)).status).toBe(404);
    const secret = { 'x-agentic-os-turn-tools': f.ctx.turnTools.open(ID) };
    expect(await call(f.app, 'GET', TURN_TOOL_ROUTES, undefined, { ...NO_PAGE_KEY, ...secret })).toEqual({ status: 200, json: { tools: [] } });
  });
});

describe('page access: the page key', () => {
  it('stays across restarts while the approval token changes', () => {
    const f = fixture();
    const first = f.key();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const next = createContext(f.config, { seedReal: false, discoverVault: false, activityBackground: false });
    try {
      expect(f.key()).toBe(first);
      expect(next.orchestration.approvalToken).not.toBe(f.token);
    } finally {
      void next.orchestration.stop();
      void next.rooms?.stop();
    }
  });

  it('is in no other file of the data folder, and the file routes cannot open it', async () => {
    const f = fixture();
    await call(f.app, 'GET', '/api/page/approval', undefined, { cookie: f.cookie() });
    for (const other of everyFile(f.config.dataDir)) if (path.resolve(other) !== path.resolve(f.file)) expect(fs.readFileSync(other, 'latin1'), other).not.toContain(f.key());
    // a project whose folder holds the data folder, as the owner’s own Agentic OS project does
    const project = (await call(f.app, 'POST', '/api/projects', { name: 'Holds the data folder', rootPath: f.root }, { origin: LOCAL })).json;
    const root = encodeURIComponent(`project:${project.id}`), rel = encodeURIComponent(path.relative(f.root, f.file).replaceAll('\\', '/'));
    expect((await call(f.app, 'GET', '/api/files/roots')).json.roots.map((r: { id: string }) => r.id)).toContain(`project:${project.id}`);
    for (const route of ['read', 'media']) {
      const r = await call(f.app, 'GET', `/api/files/${route}?root=${root}&path=${rel}`);
      expect(r.status, route).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(r.json)).not.toContain(f.key());
    }
  });
});

describe('page access: the link a browser tab starts from', () => {
  const open = (f: ReturnType<typeof fixture>, code: string) => f.app.request(`${LOCAL}/api/page/enter?code=${encodeURIComponent(code)}`);

  it('sets this start\'s page credential as a cookie the page cannot read, never the key, then goes to the app', async () => {
    const f = fixture();
    const res = await open(f, f.ctx.page.entry);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    const session = `aos-page-${f.config.port}=${pageSession(f.key(), f.ctx.page.start)}`;
    expect(res.headers.get('set-cookie')).toBe(`${session}; Path=/; HttpOnly; SameSite=Strict`);
    expect(res.headers.get('set-cookie')).not.toContain(f.key());
    expect(await res.text()).not.toContain(f.key());
    // it opens what the key opens, for this start only (review of claude/upgrade-sec-reads, finding 3)
    expect((await call(f.app, 'GET', '/api/page/approval', undefined, { cookie: session })).json.token).toBe(f.token);
    expect((await call(f.app, 'GET', '/api/workspace', undefined, { cookie: session })).status).toBe(200);
    const next = createContext(f.config, { seedReal: false, discoverVault: false, activityBackground: false });
    try {
      const again = createApp(next);
      expect(next.page.start).not.toBe(f.ctx.page.start);
      expect((await call(again, 'GET', '/api/workspace', undefined, { cookie: session })).status).toBe(403);
      // the key itself still opens the next start, for the scripts that hold it
      expect((await call(again, 'GET', '/api/workspace', undefined, { cookie: f.cookie() })).status).toBe(200);
    } finally {
      void next.orchestration.stop();
      void next.rooms?.stop();
    }
  });

  it('is handed, as a path, only to a program that already holds the key (the share packet\'s setup)', async () => {
    const f = fixture();
    expect(await call(f.app, 'GET', '/api/page/entry', undefined, { cookie: f.cookie() })).toEqual({ status: 200, json: { path: `/api/page/enter?code=${f.ctx.page.entry}` } });
    for (const headers of [NO_PAGE_KEY, CLAIMED, { cookie: `aos-page-${f.config.port}=made-up` }]) {
      const r = await call(f.app, 'GET', '/api/page/entry', undefined, headers);
      expect(r.status).toBe(403);
      expect(JSON.stringify(r.json)).not.toContain(f.ctx.page.entry);
    }
  });

  it('refuses any other code, and the key itself, without setting anything', async () => {
    const f = fixture();
    for (const code of ['', 'made-up', f.key(), f.token]) {
      const res = await open(f, code);
      expect(res.status, code).toBe(403);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
  });

  it('has a new code on every start', () => {
    const f = fixture();
    const next = createContext(f.config, { seedReal: false, discoverVault: false, activityBackground: false });
    try {
      expect(next.page.entry).not.toBe(f.ctx.page.entry);
      expect(f.ctx.page.entry).toMatch(/^[A-Za-z0-9_-]{24}$/);
    } finally {
      void next.orchestration.stop();
      void next.rooms?.stop();
    }
  });
});
