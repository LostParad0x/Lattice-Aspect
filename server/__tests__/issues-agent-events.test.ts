import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Backend } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import { EventStore } from '../mcp-gateway/event-store.js';
import { EventService } from '../mcp-gateway/event-service.js';
import { IssueEvents } from '../mcp-gateway/issue-events.js';
import { startGateway } from '../mcp-gateway/server.js';
import type { ToolName } from '../mcp-gateway/contracts.js';
import { deliveryKey, deliveryKeyFile } from '../platform/mcp-inbox.js';
import type { CallbackDependencies } from '../mcp-gateway/event-webhook.js';
import type { ManagedAction, ManagedSession } from '../../shared/unified.js';
import type { AppContext } from '../app.js';
import { answerVolumeCheck, answeringGatewayProof, call, tmpDir } from './helpers.js';
import { issuesApp, key, owner, restartService } from './issues-fixture.js';

answerVolumeCheck();

/**
 * Package D (2026-11-19; docs/issues/notes/D.md): issue and release events, assignment section 12 "Event reconnect and
 * revocation". The service's feed routes (server/platform/mcp-issues.ts) of a disposable app, read by the gateway's issue
 * events (server/mcp-gateway/issue-events.ts) through the real Backend and the app's own routes, with a stand-in webhook
 * receiver (no network: its resolver and sender are the test's). Also the agents' `changes` action over the same feed.
 */

const secret = `whsec_${Buffer.alloc(32, 9).toString('base64')}`, url = 'https://callback.example/issues';
const USER = { kind: 'user' as const };
const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function waitFor(condition: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!condition()) { if (Date.now() > end) throw new Error('fixture timed out'); await new Promise((r) => setTimeout(r, 10)); }
}
const settle = () => new Promise((r) => setTimeout(r, 150));

async function setup(scopes: Record<string, ToolName[]> = { aura: ['issues_read', 'issues_write'], nova: ['issues_read'] }) {
  const f = issuesApp(), ctx = f.h.ctx, dataDir = f.h.config.dataDir, root = tmpDir('aos-issue-events-'), file = path.join(root, 'clients.json');
  deliveryKey(dataDir);
  const tokens = Object.fromEntries(Object.keys(scopes).map((id) => [id, `aos_mcp_${randomBytes(32).toString('base64url')}`]));
  const registry: Registry = { version: 1, clients: Object.entries(scopes).map(([id, s]) => ({ id, tokenHash: hashToken(tokens[id]!), scopes: s, expiresAt: new Date(Date.now() + 3600_000).toISOString() })) };
  const save = () => fs.writeFileSync(file, JSON.stringify(registry)); save();
  const backend = new Backend('http://127.0.0.1:4872', answeringGatewayProof(async (input, init) => {
    const res = await f.h.app.request(String(input).replace('http://127.0.0.1:4872', 'http://127.0.0.1:4871'), { method: init?.method ?? 'GET', headers: new Headers(init!.headers), ...(init?.body ? { body: String(init.body) } : {}) });
    return new Response(await res.text(), { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } });
  }, deliveryKeyFile(dataDir)), 4000, deliveryKeyFile(dataDir));
  const bodies: Array<{ id: string; body: Record<string, any> }> = [], verified: string[] = [];
  const webhook: CallbackDependencies = { resolve: async () => [{ address: '8.8.8.8', family: 4 }], send: async (_u, _a, headers, bytes) => {
    const body = JSON.parse(bytes.toString()) as Record<string, any>;
    if (body.type === 'verification') { verified.push(headers['webhook-id']!); return { status: 200, body: Buffer.from(JSON.stringify({ challenge: body.challenge })) }; }
    bodies.push({ id: headers['webhook-id']!, body }); return { status: 200, body: Buffer.alloc(0) };
  } };
  const store = await EventStore.open(path.join(root, 'events.sqlite'), Buffer.alloc(32, 7)), issueStore = store.issueStore();
  const events = new IssueEvents({ store: issueStore, backend, auth: new Credentials(file), listener: 'local', enabled: () => true, webhook, pollMs: 3_600_000 });
  // closed by the gateway when a test starts one with these events; closed here otherwise
  cleanup.push(() => { try { store.close(); } catch { /* already closed */ } }, () => events.close());
  const header = (id: string) => `Bearer ${tokens[id]}`;
  const subscribe = (id: string, args: Record<string, unknown>, name = 'issue.changed', cursor?: string) => events.subscribe(header(id), { name, arguments: args, delivery: { mode: 'webhook', url, secret }, ...(cursor ? { cursor } : {}) });
  const capture = (projectId = 'aos', title = 'A fix to watch') => ctx.issues!.create({ idempotencyKey: key(), projectId, title, description: 'Its words stay on the PC.', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner).issue;
  return { f, ctx, backend, events, issueStore, store, bodies, verified, registry, save, header, subscribe, capture, file, tokens };
}

describe('the service\'s issue event feed (gateway reads)', () => {
  it('ids and the kind of change only, numbered within this run; another run\'s cursor is a gap; access asked per assistant and project', async () => {
    const f = issuesApp(), ctx = f.h.ctx, headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(f.h.config.dataDir) };
    ctx.issues!.create({ idempotencyKey: key(), projectId: 'aos', title: 'TITLE-THAT-MUST-NOT-LEAVE', description: 'BODY-THAT-MUST-NOT-LEAVE', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner);
    const head = (await call(f.h.app, 'GET', '/api/platform/mcp/issues/events/head', undefined, headers)).json as { epoch: string; head: number; oldest: number };
    expect(head).toMatchObject({ epoch: ctx.issues!.changeEpoch, head: 1, oldest: 1, gap: false });
    const history = await call(f.h.app, 'GET', `/api/platform/mcp/issues/events/history?epoch=${head.epoch}&after=0`, undefined, headers);
    expect(history.json.events).toEqual([expect.objectContaining({ seq: 1, projectId: 'aos', kind: 'issue', op: 'create', actor: { kind: 'owner', id: 'owner' } })]);
    expect(JSON.stringify(history.json)).not.toMatch(/MUST-NOT-LEAVE/);
    expect((await call(f.h.app, 'GET', `/api/platform/mcp/issues/events/history?epoch=${randomUUID()}&after=0`, undefined, headers)).json).toMatchObject({ gap: true, events: [] });
    expect((await call(f.h.app, 'GET', `/api/platform/mcp/issues/events/history?epoch=${head.epoch}&after=99`, undefined, headers)).json).toMatchObject({ gap: true, events: [] });
    const meta = async (q: string) => (await call(f.h.app, 'GET', `/api/platform/mcp/issues/events/meta?${q}`, undefined, headers)).json.allowed;
    expect(await meta('from=aura&project_id=aos')).toBe(true);
    expect(await meta('from=aura&project_id=nope')).toBe(false);
    expect(await meta('from=aura&all_projects=1')).toBe(true);
    ctx.trust.setAssistantLevel(USER, 'aura', 'off');
    expect(await meta('from=aura&all_projects=1')).toBe(false);
    // the gateway's key only: a read without it, or with only the page's origin, is refused before routing
    expect((await call(f.h.app, 'GET', '/api/platform/mcp/issues/events/head')).status).toBe(403);
  }, 30_000);
});

describe('issue and release events at the gateway', () => {
  it('a callback holds ids and the kind of change, for the project subscribed, and never the subscriber\'s own change', async () => {
    const s = await setup();
    const sub = await s.subscribe('aura', { project_id: 'aos' });
    expect(s.verified).toHaveLength(1);
    const theirs = s.capture('aos', 'SECRET-TITLE-xyzzy'), other = s.capture('lod', 'Lodestone only');
    // aura's own change through its tool (the gateway's route, as the gateway calls it): never sent back to aura
    const own = await call(s.f.h.app, 'POST', '/api/platform/mcp/issues/write', { from: 'aura', requestId: 'req-own-0001', args: { action: 'create', request_id: 'req-own-0001', project: 'aos', title: 'Filed by aura' } }, { 'X-Agentic-OS-MCP-Delivery': deliveryKey(s.f.h.config.dataDir) });
    expect(own.json.result.refused).toBeNull();
    await s.events.readFeed();
    await waitFor(() => s.bodies.length >= 1); await settle();
    expect(s.bodies).toHaveLength(1);
    const b = s.bodies[0]!;
    expect(b.body).toMatchObject({ name: 'issue.changed', data: { project_id: 'aos', kind: 'issue', op: 'create', issue_id: theirs.id, build_id: null } });
    expect(Object.keys(b.body.data).sort()).toEqual(['build_id', 'instance_id', 'issue_id', 'kind', 'op', 'project_id', 'release_id', 'version_id']);
    expect(b.id).toBe(b.body.eventId);
    expect(JSON.stringify(s.bodies)).not.toMatch(/SECRET-TITLE|Lodestone only|Filed by aura|Its words/);
    expect(JSON.stringify(s.bodies)).not.toContain(other.id);
    expect(sub.truncated).toBe(false);
  }, 30_000);

  it('release.changed carries versions, builds and releases, and issue.changed none of them', async () => {
    const s = await setup();
    await s.subscribe('nova', { all_projects: true }, 'release.changed');
    s.capture('aos');
    s.ctx.issues!.createVersion('lod', { idempotencyKey: key(), label: '1.2', notesDraft: '', state: 'planning' }, owner);
    await s.events.readFeed();
    await waitFor(() => s.bodies.length >= 1); await settle();
    expect(s.bodies.map((b) => [b.body.name, b.body.data.project_id, b.body.data.kind, b.body.data.op])).toEqual([['release.changed', 'lod', 'version', 'create']]);
  }, 30_000);

  it('reconnects from a cursor with what was missed; another run\'s cursor is truncated; a restarted feed is said as a gap, once', async () => {
    const s = await setup();
    const first = await s.subscribe('aura', { project_id: 'aos' });
    s.events.unsubscribe(s.header('aura'), { name: 'issue.changed', arguments: { project_id: 'aos' }, delivery: { mode: 'webhook', url } });
    const a = s.capture(), b = s.capture();
    const again = await s.subscribe('aura', { project_id: 'aos' }, 'issue.changed', first.cursor);
    expect(again.truncated).toBe(false);
    await waitFor(() => s.bodies.length >= 2); await settle();
    expect(s.bodies.map((x) => x.body.data.issue_id)).toEqual([a.id, b.id]);
    // the same changes read again (a second read of the feed, a resume from the older cursor): never sent twice
    await s.events.readFeed();
    await s.subscribe('aura', { project_id: 'aos' }, 'issue.changed', first.cursor);
    await settle();
    expect(s.bodies).toHaveLength(2);
    expect((await s.subscribe('nova', { project_id: 'aos' }, 'issue.changed', `${randomUUID()}:3`)).truncated).toBe(true);
    // the service restarts: its feed is a new run, so what changed in between is unknown; each subscription is told once
    s.f.h.ctx.issues = restartService(s.f.h);
    const c = s.capture();
    await s.events.readFeed();
    await s.events.readFeed();
    await waitFor(() => s.bodies.filter((x) => x.body.data.issue_id === c.id).length >= 2); await settle();
    const aura = s.issueStore.deliveries(s.issueStore.all().find((x) => x.principal === 'aura')!.id).map((d) => d.body.data);
    expect(aura.filter((d) => d.kind === 'gap')).toEqual([{ project_id: 'aos', kind: 'gap', op: 'missed', issue_id: null, build_id: null, release_id: null, version_id: null, instance_id: null }]);
    expect(aura.at(-1)).toMatchObject({ kind: 'issue', issue_id: c.id });
  }, 30_000);

  it('the owner turning an assistant off stops its deliveries at once; a key that loses the scope ends its subscription', async () => {
    const s = await setup();
    await s.subscribe('aura', { project_id: 'aos' });
    s.ctx.trust.setAssistantLevel(USER, 'aura', 'off');
    s.capture();
    await s.events.readFeed(); await settle();
    expect(s.bodies).toHaveLength(0);
    const id = s.issueStore.all()[0]!.id;
    expect(s.issueStore.deliveries(id).map((d) => d.status)).toEqual(['denied']);
    s.ctx.trust.setAssistantLevel(USER, 'aura', 'act');
    s.capture();
    await s.events.readFeed();
    await waitFor(() => s.bodies.length === 1);
    s.registry.clients.find((c) => c.id === 'aura')!.scopes = ['issues_write']; s.save();
    s.capture();
    await s.events.readFeed(); await settle();
    expect(s.bodies).toHaveLength(1);
    expect(s.issueStore.subscription(id)).toBeUndefined();
  }, 30_000);

  it('through the gateway: issues_read alone lists the issue events and can subscribe; message events are as they were', async () => {
    const s = await setup({ aura: ['issues_read'], nova: ['read_messages'] });
    const events = new EventService({ store: s.store, backend: s.backend, auth: new Credentials(s.file), listener: 'local', enabled: () => true, issues: s.events, webhook: { resolve: async () => [{ address: '8.8.8.8', family: 4 }], send: async (_u, _a, _h, bytes) => { const body = JSON.parse(bytes.toString()) as Record<string, any>; return body.type === 'verification' ? { status: 200, body: Buffer.from(JSON.stringify({ challenge: body.challenge })) } : { status: 200, body: Buffer.alloc(0) }; } } });
    const gateway = await startGateway({ port: 0, credentials: new Credentials(s.file), backend: s.backend, events, audit: () => undefined });
    cleanup.push(gateway.close);
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
    const rpc = async (who: string, method: string, params: Record<string, unknown> = {}) => (await (await fetch(gateway.url, { method: 'POST', headers: { authorization: s.header(who), 'content-type': 'application/json', accept: 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }) })).json()) as Record<string, any>;
    expect((await rpc('aura', 'server/discover')).result.capabilities.events).toEqual({});
    expect((await rpc('aura', 'events/list')).result.events.map((e: { name: string }) => e.name)).toEqual(['issue.changed', 'release.changed']);
    expect((await rpc('nova', 'events/list')).result.events.map((e: { name: string }) => e.name)).toEqual(['message.created', 'conversation.attention']);
    const sub = await rpc('aura', 'events/subscribe', { name: 'issue.changed', arguments: { project_id: 'aos' }, delivery: { mode: 'webhook', url, secret } });
    expect(sub.result).toMatchObject({ id: expect.stringMatching(/^isub_/), truncated: false, cursor: expect.stringMatching(/^[a-f0-9-]{36}:\d+$/) });
    expect((await rpc('nova', 'events/subscribe', { name: 'issue.changed', arguments: { project_id: 'aos' }, delivery: { mode: 'webhook', url, secret } })).error.data.reason).toBe('not_authorized');
  }, 30_000);
});

describe('the agents\' changes action over the same feed', () => {
  it('a cursor, the changes since in the agent\'s projects (by_you on its own), and a gap when the cursor is another run\'s', async () => {
    const f = issuesApp(), ctx = f.h.ctx;
    const seed = ctx.issues!.create({ idempotencyKey: key(), projectId: 'aos', title: 'Seed', description: '', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner).issue;
    const s = ctx.agents.managed!.create({ provider: 'claude', projectId: 'aos', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
    const tools = (ctx.agents.managed as unknown as { deps: { hostTools: (s: ManagedSession, a: ManagedAction) => { call(n: string, i: unknown, c: { callId: string }): Promise<{ text: string; success: boolean }> } } }).deps.hostTools(s, { id: randomUUID() } as ManagedAction);
    const changes = async (args: Record<string, unknown>) => JSON.parse((await tools.call('issues_read', { action: 'changes', ...args }, { callId: randomUUID() })).text) as Record<string, any>;
    const start = await changes({});
    expect(start.changes.map((c: { issue_id: string }) => c.issue_id)).toEqual([seed.id]);
    ctx.issues!.create({ idempotencyKey: key(), projectId: 'lod', title: 'Not this agent\'s', description: '', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner);
    await tools.call('issues_write', { action: 'update', request_id: 'req-mine-0001', issue: seed.id, expected_revision: 1, priority: 'high' }, { callId: randomUUID() });
    const next = await changes({ cursor: start.cursor });
    expect(next.gap).toBe(false);
    expect(next.changes).toEqual([expect.objectContaining({ project_id: 'aos', kind: 'issue', op: 'issue.update', issue_id: seed.id, by_you: true })]);
    expect((await changes({ cursor: `${randomUUID()}:4` })).gap).toBe(true);
    expect((await tools.call('issues_read', { action: 'changes', cursor: 'nonsense' }, { callId: randomUUID() })).text).toMatch(/not a changes cursor/);
    void (ctx as AppContext);
  }, 30_000);
});
