import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { answeringGatewayProof, createApp, testApp, call, tmpDir, NO_PAGE_KEY, submitLikeARuntime } from './helpers.js';
import { createContext, PAGE_ONLY } from '../app.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { Backend, DELIVERY } from '../mcp-gateway/backend.js';
import { Credentials, GATEWAY_ERROR_TEXT, hashToken, TurnCap, type AuditRecord, type Registry } from '../mcp-gateway/security.js';
import { startGateway } from '../mcp-gateway/server.js';
import { descriptions, outputs } from '../mcp-gateway/contracts.js';
import { deliveryKey } from '../platform/mcp-inbox.js';

/**
 * Pause everything (upgrade plan 1.2, 2026-11-10): its routes, and what the MCP gateway answers Aura and Nova while a
 * pause holds. Stand-ins only: disposable apps, a fixture runtime, and the real gateway in front of an in-memory service
 * (no request leaves this process except to the gateway's own port, which the test picks at random).
 */
const ORIGIN = 'http://127.0.0.1:4871';
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

describe('the routes', () => {
  it('GET /api/pause is the one answer; changing the level needs the page key, the app\'s own origin and this start\'s approval token', async () => {
    const h = testApp({ ownerName: 'Robin' }), page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const read = await call(h.app, 'GET', '/api/pause');
    expect(read.status).toBe(200);
    expect(read.json).toMatchObject({ level: 'off', work: [], counts: { running: 0, held: 0, draining: 0, cancelling: 0, stopped: 0 }, observed: { sessions: [], more: 0 }, log: [] });
    expect(read.json).not.toHaveProperty('holding');

    // a program that holds no page key changes nothing, whatever else it claims
    const noKey = await call(h.app, 'POST', '/api/pause/level', { level: 'hold' }, { ...page, ...NO_PAGE_KEY });
    expect(noKey.status).toBe(403);
    expect(noKey.json.error).toBe(PAGE_ONLY);
    expect((await call(h.app, 'POST', '/api/pause/force', { confirm: ['managed:x'] }, { ...page, ...NO_PAGE_KEY })).status).toBe(403);
    // the page key alone is not enough: it is a real action, confirmed like every other
    expect((await call(h.app, 'POST', '/api/pause/level', { level: 'hold' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/pause/level', { level: 'hold' }, { origin: ORIGIN, 'x-agentic-os-approval': 'from-an-earlier-start' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/pause/level', { level: 'hold' }, { origin: 'http://evil.example', 'x-agentic-os-approval': page['x-agentic-os-approval'] })).status).toBe(403);
    expect(h.ctx.pause.current).toBe('off');

    const held = await call(h.app, 'POST', '/api/pause/level', { level: 'hold' }, page);
    expect(held.status).toBe(200);
    expect(held.json).toMatchObject({ level: 'hold', by: 'Robin (in Lattice Aspect on this PC)', holding: expect.stringMatching(/^Lattice Aspect is paused \(holding new work\) since .+, by Robin \(in Lattice Aspect on this PC\): nothing new starts until the pause is released\.$/) });
    const drained = await call(h.app, 'POST', '/api/pause/level', { level: 'drain', via: 'tray' }, page);
    expect(drained.json).toMatchObject({ level: 'drain', by: 'Robin (from the tray menu)', drained: { at: expect.any(String) } });

    // what a level request may not do
    expect((await call(h.app, 'POST', '/api/pause/level', { level: 'force' }, page)).status).toBe(400);
    expect((await call(h.app, 'POST', '/api/pause/level', { level: 'hold', by: 'someone else' }, page)).status).toBe(400);
    // a forced end needs the cancel level, and names
    expect((await call(h.app, 'POST', '/api/pause/force', { confirm: ['managed:x'] }, page)).status).toBe(409);
    expect((await call(h.app, 'POST', '/api/pause/force', { confirm: [] }, page)).status).toBe(400);
    await call(h.app, 'POST', '/api/pause/level', { level: 'cancel' }, page);
    const forced = await call(h.app, 'POST', '/api/pause/force', { confirm: ['managed:not-there', 'claude:11111111-1111-4111-8111-111111111111'] }, page);
    expect(forced.status).toBe(200);
    expect(forced.json).toMatchObject({ ended: [], refused: [{ id: 'managed:not-there', why: 'it is not running any more, or is not work Lattice Aspect runs' }, { id: 'claude:11111111-1111-4111-8111-111111111111', why: 'it is not running any more, or is not work Lattice Aspect runs' }], status: { level: 'cancel' } });

    const released = await call(h.app, 'POST', '/api/pause/level', { level: 'off' }, page);
    expect(released.json).toMatchObject({ level: 'off' });
    expect(released.json.log.map((c: { from: string; to: string; by: string }) => [c.from, c.to, c.by])).toEqual([
      ['off', 'hold', 'Robin (in Lattice Aspect on this PC)'], ['hold', 'drain', 'Robin (from the tray menu)'], ['drain', 'cancel', 'Robin (in Lattice Aspect on this PC)'], ['cancel', 'cancel', 'Robin (in Lattice Aspect on this PC)'], ['cancel', 'off', 'Robin (in Lattice Aspect on this PC)'],
    ]);
    // every change is also in the app's own history
    const events = h.ctx.store.readEvents({ entityType: 'preference' }).filter((e) => e.type === 'pause.level');
    expect(events).toHaveLength(5);
    expect(events[0]).toMatchObject({ entityId: 'pause', actor: { kind: 'user', name: 'Robin (in Lattice Aspect on this PC)' }, summary: expect.stringMatching(/^Pause everything: Running to Holding new work, by Robin \(in Lattice Aspect on this PC\)\. At that moment 0 in flight and 0 held\./) });
  });

  it('the level set through the routes is the one every dispatch point reads, and it survives a restart of the service', async () => {
    const h = testApp(), page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    await call(h.app, 'POST', '/api/pause/level', { level: 'hold' }, page);
    expect(() => h.ctx.providers.runner.start({ provider: 'claude', kind: 'continue', cwd: h.root, message: 'x', targetSessionId: '11111111-1111-4111-8111-111111111111', permission: 'read-only' } as never)).toThrowError(/Lattice Aspect is paused/);
    // a code map build is refused too, before anything starts
    const project = await call(h.app, 'POST', '/api/projects', { name: 'Held project' });
    const build = await call(h.app, 'POST', `/api/projects/${project.json.id}/graphify`, {});
    expect(build.status).toBe(409);
    expect(build.json).toMatchObject({ code: 'PAUSED', error: expect.stringMatching(/No code map was built\.$/) });
    // the same data folder, opened again as the service does at its next start: paused from its first line, and it says
    // it was paused when it closed
    const next = createContext(h.config, { seedReal: false, discoverVault: false, activityBackground: false });
    try {
      const read = await call(createApp(next), 'GET', '/api/pause');
      expect(read.json).toMatchObject({ level: 'hold', restored: true, by: expect.stringContaining('in Lattice Aspect on this PC') });
      expect(read.json.log.map((c: { to: string }) => c.to)).toEqual(['hold']);
      expect(() => next.providers.runner.start({ provider: 'claude', kind: 'continue', cwd: h.root, message: 'x', targetSessionId: '11111111-1111-4111-8111-111111111111', permission: 'read-only' } as never)).toThrowError(/Lattice Aspect is paused/);
    } finally {
      void next.orchestration.stop();
      void next.rooms?.stop();
    }
  });
});

/** A fixture runtime that acknowledges a turn and finishes it a moment later. */
class Quick implements RuntimeAdapter {
  id = 'pause-gateway-fixture';
  calls: RuntimeSpec[] = [];
  models = async () => [{ id: 'fixture-model', label: 'Fixture model', efforts: ['high'], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.calls.push(spec);
    let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    queueMicrotask(() => {
      sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'pause-test/1', runtime: {}, enforcement: ['fixture only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' });
      // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); it finishes
      // a moment after that submission
      void submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => sink.acknowledged(`work-${spec.actionId}`)).then((ok) => { if (ok) setTimeout(() => finish({ state: 'finished' }), 5); });
    });
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'fixture interrupt receipt'; }, close: async () => { finish({ state: 'unknown' }); } };
  }
}

function managedApp() {
  const h = testApp(), adapter = new Quick();
  const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map((key) => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
  Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter }, pause: h.ctx.pause });
  h.ctx.agents.managed = managed;
  const app = createApp(h.ctx), gateway = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(h.config.dataDir) };
  cleanups.push(() => managed.shutdown());
  const create = () => managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Steered agent', config: { model: 'fixture-model', policy: 'review', trustRuntime: true } });
  return { ...h, app, managed, adapter, gateway, create };
}
const ROBIN = 'Robin (a test)';

describe('what the service answers the gateway while a pause holds', () => {
  it('a message that would wake an agent is refused as PAUSED with nothing posted; a quiet post goes through; a replay is answered as before', async () => {
    const { app, config, ctx } = testApp(), headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(config.dataDir) };
    const made = await call(app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'pause-team-0001', name: 'Paused team', members: [{ provider: 'claude', title: 'Listener', handle: 'listener', role: 'review', model: 'claude-fixture' }], lead: true }, headers);
    const teamId = made.json.team.id as string, roomId = made.json.team.conversationId as string;
    const post = (requestId: string, extra: Record<string, unknown> = {}) => call(app, 'POST', '/api/platform/mcp/messages', { from: 'aura', teamId, text: 'Please look at this.', requestId, ...extra }, headers);
    const posted = () => ctx.rooms!.transcripts().find((t) => t.room.id === roomId)!.messages.length;
    expect((await post('pause-post-0001', { quiet: true })).json).toMatchObject({ messageSeq: 1 });
    await ctx.pause.setLevel('hold', ROBIN);

    const refused = await post('pause-post-0002');
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: 'PAUSED', error: expect.stringMatching(/^Lattice Aspect is paused \(holding new work\) since .+ Nothing was sent; send it again once the pause is released\.$/) });
    expect((await post('pause-post-0003', { to: ['listener'] })).json).toMatchObject({ code: 'PAUSED' });
    expect(posted()).toBe(1);
    // a quiet post wakes no agent, so it is only a note in the conversation
    expect((await post('pause-post-0004', { quiet: true })).json).toMatchObject({ messageSeq: 2 });
    // the retry of a request that already posted answers with that message, paused or not
    expect((await post('pause-post-0001', { quiet: true })).json).toMatchObject({ messageSeq: 1, replayed: true });
    expect(posted()).toBe(2);
  });

  it('an Orchestrator through the gateway may read, and is refused what starts work with paused: true and nothing recorded under the call', async () => {
    const { app, config, ctx } = testApp(), headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(config.dataDir) };
    const made = await call(app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'pause-team-0002', name: 'Led team', members: [{ provider: 'claude', title: 'Listener', handle: 'listener', role: 'review', model: 'claude-fixture' }], lead: true }, headers);
    const teamId = made.json.team.id as string;
    const act = (action: string, requestId: string, args: Record<string, unknown> = {}) => call(app, 'POST', '/api/platform/mcp/orchestrate', { from: 'aura', teamId, action, args, requestId }, headers);
    await ctx.pause.setLevel('hold', ROBIN);
    expect((await act('team_status', 'pause-orch-0001')).json).toMatchObject({ refused: false });
    expect((await act('check_updates', 'pause-orch-0002')).json).toMatchObject({ refused: false });
    const held = await act('message_agent', 'pause-orch-0003', { agent: 'listener', text: 'Start now.' });
    expect(held.status).toBe(200);
    expect(held.json).toMatchObject({ refused: true, paused: true, result: expect.stringMatching(/^Refused: Lattice Aspect is paused \(holding new work\) since .+ Nothing was started; do this again once the owner has released the pause\.$/) });
    expect(held.json).not.toHaveProperty('replayed');
    expect((await act('start_task', 'pause-orch-0004', { task: 'T1' })).json).toMatchObject({ refused: true, paused: true });
    // released: the same call is a new call, answered for what it is now, not a replay of the pause's refusal
    await ctx.pause.setLevel('off', ROBIN);
    const after = await act('message_agent', 'pause-orch-0003', { agent: 'listener', text: 'Start now.' });
    expect(after.json).toMatchObject({ refused: true, result: expect.stringMatching(/No orchestration run is open/) });
    expect(after.json).not.toHaveProperty('paused');
    expect(after.json).not.toHaveProperty('replayed');
  });

  it('Aura\'s message to one agent is refused as PAUSED before any action exists', async () => {
    const h = managedApp(), s = h.create(), url = `/api/platform/mcp/managed/${s.id}/messages`;
    await h.ctx.pause.setLevel('drain', ROBIN);
    const refused = await call(h.app, 'POST', url, { from: 'aura', requestId: 'pause-steer-0001', text: 'Back to the stated task.' }, h.gateway);
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: 'PAUSED', error: expect.stringMatching(/^Lattice Aspect is paused \(draining\) since .+ Nothing was sent; send it again once the pause is released\.$/) });
    expect(h.managed.snapshot(s.id).actions).toHaveLength(0);
    expect(h.adapter.calls).toHaveLength(0);
  });
});

describe('what the gateway\'s tools answer while a pause holds', () => {
  /** The real gateway (its turn cap and refund) in front of the disposable service app, both on stand-ins. */
  async function linked(h: ReturnType<typeof managedApp>, cap: TurnCap) {
    const root = tmpDir('aos-pause-gw-'), file = path.join(root, 'clients.json'), keyFile = path.join(root, 'delivery.key'), audits: AuditRecord[] = [];
    const token = 'aos_mcp_' + randomBytes(32).toString('base64url');
    const registry: Registry = { version: 1, clients: [{ id: 'aura', tokenHash: hashToken(token), scopes: ['send_managed_message', 'send_message', 'orchestrate'], expiresAt: new Date(Date.now() + 3600_000).toISOString() }] };
    fs.writeFileSync(file, JSON.stringify(registry)); fs.writeFileSync(keyFile, deliveryKey(h.config.dataDir) + '\n');
    const backend = new Backend('http://127.0.0.1:4871', (url, init) => Promise.resolve(h.app.request(String(url), init as RequestInit)), 4000, keyFile);
    const g = await startGateway({ port: 0, credentials: new Credentials(file), backend, audit: (record) => { audits.push(record); }, turnCap: cap });
    cleanups.push(g.close);
    const client = new Client({ name: 'pause-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    cleanups.push(() => client.close());
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      return r.isError ? { error: JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as { error: string; message?: string } } : { data: (r as { structuredContent: { data: Record<string, unknown> } }).structuredContent.data };
    };
    return { tool, audits };
  }

  it('send_message and send_managed_message answer PAUSED in plain words, orchestrate answers a refusal marked paused, and a refused send uses none of the hourly cap', async () => {
    const h = managedApp(), s = h.create(), { tool, audits } = await linked(h, new TurnCap(1));
    const made = await call(h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'pause-team-0003', name: 'Gateway team', members: [{ provider: 'claude', title: 'Listener', handle: 'listener', role: 'review', model: 'claude-fixture' }], lead: true }, h.gateway);
    const teamId = made.json.team.id as string;
    const before = h.adapter.calls.length;
    await h.ctx.pause.setLevel('hold', ROBIN);
    const paused = { error: { error: 'PAUSED', message: 'Lattice Aspect is paused by its owner, so nothing new starts. Nothing was sent or started and your access is not the problem; try again once the pause is released.' } };

    expect(await tool('send_managed_message', { conversation_id: s.id, text: 'Back to the stated task.', request_id: 'pause-gw-0001' })).toEqual(paused);
    expect(await tool('send_message', { team_id: teamId, text: 'Please look at this.', request_id: 'pause-gw-0002' })).toEqual(paused);
    // not an internal error, and not a fault of the caller's arguments: the audit names it
    expect(audits.filter((a) => a.action === 'send_managed_message' || a.action === 'send_message').map((a) => a.outcome)).toEqual(['PAUSED', 'PAUSED']);
    expect((await tool('send_message', { team_id: teamId, text: 'A note for the record.', quiet: true, request_id: 'pause-gw-0003' })).data).toMatchObject({ sent: true });
    expect((await tool('orchestrate', { team_id: teamId, action: 'team_status', request_id: 'pause-gw-0004' })).data).toMatchObject({ refused: false });
    const refused = (await tool('orchestrate', { team_id: teamId, action: 'message_agent', args: { agent: 'listener', text: 'Start now.' }, request_id: 'pause-gw-0005' })).data;
    expect(refused).toMatchObject({ refused: true, paused: true, result: expect.stringMatching(/^Refused: Lattice Aspect is paused \(holding new work\)/) });
    expect(h.managed.snapshot(s.id).actions).toHaveLength(0);
    expect(h.adapter.calls).toHaveLength(before);

    // released: the cap's one turn is still there for a new message, and is used by it
    await h.ctx.pause.setLevel('off', ROBIN);
    const sent = await tool('send_managed_message', { conversation_id: s.id, text: 'Back to the stated task.', request_id: 'pause-gw-0006' });
    expect(sent.data).toMatchObject({ conversationId: s.id });
    expect(await tool('send_managed_message', { conversation_id: s.id, text: 'Once more.', request_id: 'pause-gw-0007' })).toMatchObject({ error: { error: 'TURN_CAP_REACHED' } });
  }, 30000);

  it('the gateway reads PAUSED only from the service\'s own refusal of a write; any other 409 is a bad argument as before', async () => {
    const root = tmpDir('aos-pause-gw-'), keyFile = path.join(root, 'delivery.key');
    fs.writeFileSync(keyFile, `${randomBytes(32).toString('base64url')}\n`);
    let answer: { status: number; body: string; type?: string } = { status: 409, body: JSON.stringify({ error: 'Lattice Aspect is paused.', code: 'PAUSED' }) };
    const backend = new Backend('http://127.0.0.1:4872', answeringGatewayProof(() => Promise.resolve(new Response(answer.body, { status: answer.status, headers: { 'content-type': answer.type ?? 'application/json' } })), keyFile), 4000, keyFile);
    const wire = z.object({ ok: z.boolean() });
    const send = () => backend.send(DELIVERY, { from: 'aura' }, wire).then(() => 'OK', (e: { code?: string }) => e.code);
    expect(await send()).toBe('PAUSED');
    answer = { status: 409, body: JSON.stringify({ error: 'That team is archived.', code: 'CONFLICT' }) };
    expect(await send()).toBe('INVALID_ARGUMENT');
    answer = { status: 409, body: 'PAUSED', type: 'text/plain' };
    expect(await send()).toBe('INVALID_ARGUMENT');
    answer = { status: 409, body: `{"code":"PAUSED","pad":"${'x'.repeat(20_000)}"}` };
    expect(await send()).toBe('INVALID_ARGUMENT');
    answer = { status: 500, body: JSON.stringify({ code: 'PAUSED' }) };
    expect(await send()).toBe('BACKEND_UNAVAILABLE');
    // a read is never paused: the same body on a GET is what it always was
    answer = { status: 409, body: JSON.stringify({ code: 'PAUSED' }) };
    expect(await backend.read('/api/health', wire).then(() => 'OK', (e: { code?: string }) => e.code)).toBe('INVALID_ARGUMENT');
  });

  it('the tools say what a pause does where the client reads it, and the result field is optional for an older service', () => {
    for (const name of ['send_message', 'send_managed_message'] as const) expect(descriptions[name]).toContain('While the owner has paused Lattice Aspect the call returns PAUSED');
    expect(descriptions.send_message).toContain('A quiet post still goes through then too.');
    expect(descriptions.orchestrate).toContain('refused with paused: true');
    expect(outputs.orchestrate.shape.data.shape.paused.isOptional()).toBe(true);
    expect(GATEWAY_ERROR_TEXT.PAUSED).toMatch(/paused by its owner/);
  });
});
