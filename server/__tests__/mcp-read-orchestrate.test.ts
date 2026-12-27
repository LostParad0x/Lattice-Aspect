import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Backend, ORCHESTRATE } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import { startGateway } from '../mcp-gateway/server.js';
import { TOOL_NAMES, type ToolName } from '../mcp-gateway/contracts.js';
import { deliveryKey } from '../platform/mcp-inbox.js';
import { answeringGatewayProof, call, pageCookieOf, testApp, tmpDir } from './helpers.js';

/**
 * Reading every conversation and leading a team from outside (the owner, 2026-10-25). Gateway side with a stand-in backend;
 * the service's routes on a disposable app. No real team or agent is reached.
 */

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const TEAM = 'b'.repeat(32), ROOM = 'c'.repeat(32);
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });

async function gateway(scopes: ToolName[], answer: (url: string, init: RequestInit) => Response) {
  const root = tmpDir('aos-mcp-read-'), file = path.join(root, 'clients.json'), keyFile = path.join(root, 'delivery.key');
  const token = 'aos_mcp_' + randomBytes(32).toString('base64url');
  const r: Registry = { version: 1, clients: [{ id: 'aura', tokenHash: hashToken(token), scopes, expiresAt: new Date(Date.now() + 3600_000).toISOString() }] };
  fs.writeFileSync(file, JSON.stringify(r));
  fs.writeFileSync(keyFile, randomBytes(32).toString('base64url') + '\n');
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const backend = new Backend('http://127.0.0.1:4872', answeringGatewayProof(async (url, init) => { seen.push({ url: String(url), init: init! }); return answer(String(url), init!); }, keyFile), 4000, keyFile);
  const g = await startGateway({ port: 0, credentials: new Credentials(file), backend, audit: () => undefined });
  cleanup.push(g.close);
  const client = new Client({ name: 'read-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  cleanup.push(() => client.close());
  return { client, seen, keyFile };
}
const data = (r: unknown) => (r as { structuredContent: { data: Record<string, unknown> } }).structuredContent.data;

describe('reading conversations through the gateway', () => {
  it('lists conversations and reads whole messages, keeping links and line breaks but never credentials', async () => {
    const long = 'x'.repeat(9000);
    const g = await gateway([...TOOL_NAMES], (url) => url.includes('/messages')
      ? json({ conversation: { id: ROOM, title: 'Proof Team A', teamId: TEAM, teamName: 'Proof' }, messages: [
        { seq: 4, at: '2026-10-25T03:00:00.000Z', from: { kind: 'user', name: 'Robin' }, to: ['@kepler'], kind: 'message', text: 'See https://example.com/spec and C:\\Dev\\x.md\nthen reply.', truncated: false },
        { seq: 5, at: '2026-10-25T03:01:00.000Z', from: { kind: 'agent', name: '@kepler' }, to: [], kind: 'message', outcome: 'finished', text: `Done. token=abc123 aos_mcp_${'a'.repeat(43)}`, truncated: false },
        { seq: 6, at: '2026-10-25T03:02:00.000Z', from: { kind: 'agent', name: '@kepler' }, to: [], kind: 'message', text: long, truncated: false },
      ], hasEarlier: true, hasLater: false, lastSeq: 6 })
      : json({ conversations: [{ id: ROOM, title: 'Proof Team A', teamId: TEAM, teamName: 'Proof', participants: ['kepler'], messages: 6, lastSeq: 6, updatedAt: '2026-10-25T03:02:00.000Z', archived: false }], total: 1, offset: 0, limit: 20 }));
    const names = (await g.client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['list_conversations', 'read_messages']));
    expect(names).not.toContain('orchestrate');
    const list = await g.client.callTool({ name: 'list_conversations', arguments: {} });
    expect(data(list)).toMatchObject({ conversations: [{ id: ROOM, teamId: TEAM, lastSeq: 6 }], page: { total: 1, nextOffset: null } });
    expect(g.seen[0]!.url).toBe('http://127.0.0.1:4872/api/platform/mcp/conversations?offset=0&limit=20&archived=0');
    const read = await g.client.callTool({ name: 'read_messages', arguments: { conversation_id: ROOM, before_seq: 7, limit: 3 } });
    expect(read.isError).toBeFalsy();
    expect(g.seen[1]!.url).toBe(`http://127.0.0.1:4872/api/platform/mcp/conversations/${ROOM}/messages?limit=3&before=7`);
    const messages = data(read).messages as Array<{ text: string; truncated: boolean }>;
    expect(messages[0]!.text).toBe('See https://example.com/spec and C:\\Dev\\x.md\nthen reply.');
    expect(messages[1]!.text).not.toMatch(/abc123|aos_mcp_a/);
    expect(messages[2]).toMatchObject({ truncated: true });
    expect(messages[2]!.text).toHaveLength(8000);
  });

  it('refuses a malformed conversation id before reaching the service', async () => {
    const g = await gateway(['read_messages'], () => json({}));
    expect((await g.client.callTool({ name: 'read_messages', arguments: { conversation_id: '../teams' } })).isError).toBe(true);
    expect(g.seen).toEqual([]);
  });
});

describe('orchestrate through the gateway', () => {
  it('is offered only with its own scope, and acts in the authenticated principal’s name with the delivery key', async () => {
    const read = await gateway([...TOOL_NAMES], () => json({}));
    expect((await read.client.listTools()).tools.map((t) => t.name)).not.toContain('orchestrate');
    expect((await read.client.callTool({ name: 'orchestrate', arguments: { team_id: TEAM, action: 'team_status' } })).isError).toBe(true);
    expect(read.seen).toEqual([]);
    const g = await gateway(['orchestrate'], (_url, init) => { const b = JSON.parse(String(init.body)); return json({ teamId: b.teamId, action: b.action, refused: b.action !== 'team_status', result: b.action === 'team_status' ? 'Your subordinates:\n- @kepler' : 'Refused: not in your scope' }); });
    const ok = await g.client.callTool({ name: 'orchestrate', arguments: { team_id: TEAM, action: 'team_status', request_id: 'req-00000001' } });
    expect(data(ok)).toEqual({ teamId: TEAM, action: 'team_status', refused: false, result: 'Your subordinates:\n- @kepler' });
    expect(g.seen[0]!.url).toBe(`http://127.0.0.1:4872${ORCHESTRATE}`);
    expect(new Headers(g.seen[0]!.init.headers).get('x-agentic-os-mcp-delivery')).toBe(fs.readFileSync(g.keyFile, 'utf8').trim());
    expect(JSON.parse(String(g.seen[0]!.init.body))).toEqual({ from: 'aura', teamId: TEAM, action: 'team_status', args: {}, requestId: 'req-00000001' });
    const no = await g.client.callTool({ name: 'orchestrate', arguments: { team_id: TEAM, action: 'integrate_task', args: { task: 'T1' } } });
    expect(data(no)).toMatchObject({ refused: true, result: 'Refused: not in your scope' });
    expect((await g.client.callTool({ name: 'orchestrate', arguments: { team_id: TEAM, action: 'team_status', from: 'nova' } })).isError).toBe(true);
  });
});

describe('check_updates’ cursor through the gateway (Herdr H2, 2026-11-06)', () => {
  it('passes the service’s cursor on, and leaves it out when an older service sends none', async () => {
    const g = await gateway(['orchestrate'], (_url, init) => { const b = JSON.parse(String(init.body)); return json({ teamId: b.teamId, action: b.action, refused: false, result: 'Nothing new since your last check.\nCursor: 7.', ...(b.args.after !== undefined ? { cursor: 7 } : {}) }); });
    const now = await g.client.callTool({ name: 'orchestrate', arguments: { team_id: TEAM, action: 'check_updates', args: { after: 7 }, request_id: 'req-00000011' } });
    expect(data(now)).toEqual({ teamId: TEAM, action: 'check_updates', refused: false, result: 'Nothing new since your last check.\nCursor: 7.', cursor: 7 });
    expect(JSON.parse(String(g.seen[0]!.init.body)).args).toEqual({ after: 7 });
    const old = await g.client.callTool({ name: 'orchestrate', arguments: { team_id: TEAM, action: 'check_updates', request_id: 'req-00000012' } });
    expect(data(old)).not.toHaveProperty('cursor');
  });
});

describe('the service’s conversation and orchestration routes', () => {
  it('reads conversations, and answers orchestrate only for the gateway and only for a team that agent leads', async () => {
    const { app, config, ctx } = testApp();
    const key = deliveryKey(config.dataDir);
    // the gateway's reads carry its key; without it, or with the page key alone, they are refused (security review H2)
    expect((await call(app, 'GET', '/api/platform/mcp/conversations')).status).toBe(403);
    expect((await call(app, 'GET', '/api/platform/mcp/conversations', undefined, { cookie: pageCookieOf(ctx) })).status).toBe(404);
    const list = await call(app, 'GET', '/api/platform/mcp/conversations', undefined, { 'X-Agentic-OS-MCP-Delivery': key });
    expect(list.status).toBe(200);
    expect(list.json).toMatchObject({ conversations: [], total: 0 });
    expect((await call(app, 'GET', `/api/platform/mcp/conversations/${ROOM}/messages`, undefined, { 'X-Agentic-OS-MCP-Delivery': key })).status).toBe(404);
    const act = { from: 'aura', teamId: TEAM, action: 'team_status', requestId: 'req-00000001' };
    expect((await call(app, 'POST', '/api/platform/mcp/orchestrate', act)).status).toBe(404);
    expect((await call(app, 'POST', '/api/platform/mcp/orchestrate', act, { 'X-Agentic-OS-MCP-Delivery': key, Origin: 'http://127.0.0.1:4871' })).status).toBe(404);
    // with the key: a team that does not exist is a refusal that changes nothing
    const r = await call(app, 'POST', '/api/platform/mcp/orchestrate', act, { 'X-Agentic-OS-MCP-Delivery': key });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ refused: true, result: expect.stringMatching(/^Refused: /) });
    expect((await call(app, 'POST', '/api/platform/mcp/orchestrate', { ...act, extra: 1 }, { 'X-Agentic-OS-MCP-Delivery': key })).status).toBe(400);
  });
});

describe('create_team through the service (2026-10-25)', () => {
  it('creates a team of new, restricted agents in the caller’s name, sends nothing, and can make the caller its Orchestrator', async () => {
    const { app, config, ctx, root } = testApp();
    const key = deliveryKey(config.dataDir), headers = { 'X-Agentic-OS-MCP-Delivery': key };
    const cwd = path.join(root, 'work'); fs.mkdirSync(cwd);
    ctx.store.state.projects.push({ id: 'p-docs', name: 'Docs site', rootPath: cwd, archived: false } as never);
    const req = { from: 'aura', requestId: 'team-req-0001', name: 'Docs sprint', objective: 'Refresh the docs.', project: 'docs site', members: [{ provider: 'codex', title: 'Writer', handle: 'writer', role: 'edit', model: 'gpt-fixture' }, { provider: 'claude', title: 'Reviewer', handle: 'reviewer', role: 'review' }], lead: true };
    expect((await call(app, 'POST', '/api/platform/mcp/teams', req)).status).toBe(404); // the gateway only
    // a Claude member named without a model (2026-11-13): never a model named in the app; the owner's own Claude Code
    // default (the stand-in of his settings file, where the app reads it), and with none the refusal says why
    const none = await call(app, 'POST', '/api/platform/mcp/teams', { ...req, requestId: 'team-req-0000' }, headers);
    expect(none.json).toMatchObject({ created: false, team: null, reason: expect.stringMatching(/^Name a model for @reviewer: .*model list could not be read .* settings name no model\.$/) });
    const settings = path.join(config.dataDir, 'stand-in-tools', 'claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true }); fs.writeFileSync(settings, JSON.stringify({ model: 'claude-fixture-default', env: { NOT_READ: 'x' } }));
    const r = await call(app, 'POST', '/api/platform/mcp/teams', req, headers);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ created: true, team: { name: 'Docs sprint', project: 'Docs site', lead: true, members: [{ handle: 'writer', provider: 'codex', model: 'gpt-fixture', role: 'edit' }, { handle: 'reviewer', provider: 'claude', model: 'claude-fixture-default', role: 'review' }] } });
    const snap = ctx.rooms!.teams.snapshot(r.json.team.id);
    expect(snap.team.orchestrator).toMatchObject({ participantId: 'xaura', external: { id: 'aura' } });
    expect(snap.activity.some(a => a.text.startsWith('Aura (ChatGPT), through the MCP gateway, created the team with @writer'))).toBe(true);
    for (const p of snap.participants) expect(ctx.agents.managed!.get(p.sessionId).config).toMatchObject({ access: 'restricted', network: 'off' });
    expect(snap.busy).toBe(false);
    expect(ctx.rooms!.transcripts().find(t => t.room.id === r.json.team.conversationId)!.messages).toEqual([]);
    // a retry is the same team; a missing project is refused with the names to choose from
    expect((await call(app, 'POST', '/api/platform/mcp/teams', req, headers)).json.team.id).toBe(r.json.team.id);
    const bad = await call(app, 'POST', '/api/platform/mcp/teams', { ...req, requestId: 'team-req-0002', project: 'Nope' }, headers);
    expect(bad.json).toMatchObject({ created: false, team: null, reason: expect.stringContaining('Projects: Docs site') });
    expect((await call(app, 'POST', '/api/platform/mcp/teams', { ...req, requestId: 'team-req-0003', members: [req.members[0], req.members[0]] }, headers)).json).toMatchObject({ created: false, reason: 'Each member needs its own handle.' });
    // more agents: only for a team the caller created or leads, never a handle already taken
    const add = (from: string, members: unknown[], requestId = 'add-req-0001') => call(app, 'POST', `/api/platform/mcp/teams/${r.json.team.id}/members`, { from, requestId, members }, headers);
    const tester = { provider: 'codex', title: 'Tester', handle: 'tester', role: 'test', model: 'gpt-fixture' };
    expect((await add('nova', [tester])).json).toMatchObject({ created: false, reason: expect.stringContaining('only to a team you created or lead') });
    expect((await add('aura', [{ ...tester, handle: 'writer' }])).json).toMatchObject({ created: false, reason: '@writer is already in the team; choose another handle.' });
    const added = await add('aura', [tester]);
    expect(added.json).toMatchObject({ created: true, team: { lead: true, members: [{ handle: 'writer' }, { handle: 'reviewer' }, { handle: 'tester', role: 'edit' }] } });
    const after = ctx.rooms!.teams.snapshot(r.json.team.id);
    expect(after.activity.some(a => a.text.startsWith('Aura (ChatGPT), through the MCP gateway, added @tester'))).toBe(true);
    expect(after.participants.find(p => p.handle === 'tester')).toMatchObject({ reportsTo: 'xaura' });
    expect(ctx.agents.managed!.get(after.participants.find(p => p.handle === 'tester')!.sessionId).config).toMatchObject({ access: 'restricted', network: 'off' });
  });
});

describe('create_team through the gateway', () => {
  it('needs its own scope and creates in the authenticated principal’s name', async () => {
    const read = await gateway([...TOOL_NAMES], () => json({}));
    expect((await read.client.callTool({ name: 'create_team', arguments: { name: 'x', members: [{ provider: 'codex', title: 'Writer', handle: 'writer', role: 'edit' }] } })).isError).toBe(true);
    expect(read.seen).toEqual([]);
    const g = await gateway(['create_team'], (_url, init) => { const b = JSON.parse(String(init.body)); return json({ created: true, reason: null, team: { id: TEAM, name: b.name, project: null, conversationId: ROOM, members: [{ handle: 'writer', title: 'Writer', provider: 'codex', model: 'gpt-fixture', role: 'edit' }], lead: b.lead } }); });
    const r = await g.client.callTool({ name: 'create_team', arguments: { name: 'Docs sprint', members: [{ provider: 'codex', title: 'Writer', handle: 'writer', role: 'edit' }], lead: true, request_id: 'req-00000009' } });
    expect(data(r)).toMatchObject({ created: true, team: { id: TEAM, name: 'Docs sprint', lead: true } });
    expect(JSON.parse(String(g.seen[0]!.init.body))).toEqual({ from: 'aura', requestId: 'req-00000009', name: 'Docs sprint', objective: '', members: [{ provider: 'codex', title: 'Writer', handle: 'writer', role: 'edit' }], lead: true });
    expect(new Headers(g.seen[0]!.init.headers).get('x-agentic-os-mcp-delivery')).toBe(fs.readFileSync(g.keyFile, 'utf8').trim());
  });
});

describe('add_team_members through the gateway', () => {
  it('posts to that team’s members route only, in the authenticated principal’s name', async () => {
    const g = await gateway(['add_team_members'], () => json({ created: true, reason: null, team: { id: TEAM, name: 'Docs sprint', project: null, conversationId: ROOM, members: [{ handle: 'tester', title: 'Tester', provider: 'codex', model: 'gpt-fixture', role: 'edit' }], lead: false } }));
    const r = await g.client.callTool({ name: 'add_team_members', arguments: { team_id: TEAM, members: [{ provider: 'codex', title: 'Tester', handle: 'tester', role: 'test' }], request_id: 'req-00000010' } });
    expect(data(r)).toMatchObject({ created: true, team: { id: TEAM } });
    expect(g.seen[0]!.url).toBe(`http://127.0.0.1:4872/api/platform/mcp/teams/${TEAM}/members`);
    expect(JSON.parse(String(g.seen[0]!.init.body))).toEqual({ from: 'aura', requestId: 'req-00000010', members: [{ provider: 'codex', title: 'Tester', handle: 'tester', role: 'test' }] });
    expect((await g.client.callTool({ name: 'add_team_members', arguments: { team_id: '../x', members: [] } })).isError).toBe(true);
  });
});

describe('work locations for the New team form (2026-10-25)', () => {
  it('names the projects whose folder agents may not use, with why, and only those', async () => {
    const { app, config, ctx, root } = testApp();
    const ok = path.join(root, 'ok-project'); fs.mkdirSync(ok);
    config.appRoot = path.join(root, 'packaged-app'); fs.mkdirSync(config.appRoot);
    ctx.store.state.projects.push({ id: 'p-app', name: 'The app itself', rootPath: config.appRoot, archived: false } as never, { id: 'p-ok', name: 'Fine', rootPath: ok, archived: false } as never);
    const r = await call(app, 'GET', '/api/managed/work-locations');
    expect(r.status).toBe(200);
    expect(Object.keys(r.json.blocked)).toEqual(['p-app']);
    expect(r.json.blocked['p-app']).toMatch(/overlaps protected configuration, application code/);
  });
});

describe('a quiet message (2026-10-25, Aura and Nova talking)', () => {
  it('is posted with its sender for everyone to read and wakes no agent', async () => {
    const { app, config, ctx } = testApp();
    const headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(config.dataDir) };
    const made = await call(app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'team-req-0101', name: 'Aura and Nova', members: [{ provider: 'claude', title: 'Listener', handle: 'listener', role: 'review', model: 'claude-fixture' }] }, headers);
    const teamId = made.json.team.id, roomId = made.json.team.conversationId;
    const r = await call(app, 'POST', '/api/platform/mcp/messages', { from: 'nova', teamId, text: 'Hello Aura, this is Nova.', requestId: 'msg-req-0001', quiet: true }, headers);
    expect(r.json).toMatchObject({ messageSeq: 1, recipients: [] });
    const t = ctx.rooms!.transcripts().find(x => x.room.id === roomId)!;
    expect(t.messages[0]).toMatchObject({ sender: { id: 'nova', name: 'Nova' }, recipients: [] });
    expect(ctx.rooms!.teams.snapshot(teamId).busy).toBe(false);
  });

  it('is also what a message only for Aura or Nova becomes, however they are written', async () => {
    const { app, config, ctx } = testApp();
    const headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(config.dataDir) };
    const made = await call(app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'team-req-0102', name: 'Aura and Nova', members: [{ provider: 'claude', title: 'Listener', handle: 'listener', role: 'review', model: 'claude-fixture' }] }, headers);
    const teamId = made.json.team.id, roomId = made.json.team.conversationId;
    const send = (requestId: string, extra: object) => call(app, 'POST', '/api/platform/mcp/messages', { from: 'aura', teamId, requestId, ...extra }, headers);
    expect((await send('msg-req-0002', { text: 'Hi Nova.', to: ['@Nova'] })).json).toMatchObject({ messageSeq: 1, recipients: [] });
    expect((await send('msg-req-0003', { text: '@Nova, hello again.' })).json).toMatchObject({ messageSeq: 2, recipients: [] });
    const t = ctx.rooms!.transcripts().find(x => x.room.id === roomId)!;
    expect(t.messages.map(m => m.recipients)).toEqual([[], []]);
    expect(t.messages[1]!.text).toBe('[Aura (ChatGPT), via MCP] hello again.');
    expect(ctx.rooms!.teams.snapshot(teamId).busy).toBe(false);
  });
});
