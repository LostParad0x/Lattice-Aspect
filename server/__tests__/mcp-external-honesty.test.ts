import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, testApp, call, waitFor, tmpDir, submitLikeARuntime } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { Backend } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, TurnCap, type Registry } from '../mcp-gateway/security.js';
import { startGateway } from '../mcp-gateway/server.js';
import { descriptions, inputs, outputs } from '../mcp-gateway/contracts.js';
import { invoke } from '../mcp-gateway/tools.js';
import { deliveryKey } from '../platform/mcp-inbox.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { managedAttention, type AgentSummary } from '../../shared/types.js';

/**
 * Herdr H2 (2026-11-06): external coordination made honest for Aura and Nova. Retries that matched an earlier call say
 * so (replayed). Stand-ins only: a fixture runtime, disposable apps and a stand-in gateway backend. No real gateway
 * client, key or session is reached.
 */

/** A fixture runtime that records each turn and finishes only when the test says so. */
class Fixture implements RuntimeAdapter {
  id = 'h2-fixture';
  acknowledge = true;
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; finish: (result: Awaited<RuntimeHandle['done']>) => void }> = [];
  models = async () => [{ id: 'fixture-model', label: 'Fixture model', efforts: ['high'], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    this.calls.push({ spec, sink, finish });
    queueMicrotask(() => { sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'h2-test/1', runtime: {}, enforcement: ['fixture only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' }); if (this.acknowledge) void submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => sink.acknowledged(`work-${spec.actionId}`)); });
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'fixture interrupt receipt'; }, close: async () => { finish({ state: 'unknown' }); } };
  }
  approval(at = 0) {
    const c = this.calls[at]!;
    c.sink.request({ id: 'native-control', nativeTurnId: `work-${c.spec.actionId}`, itemId: 'tool', kind: 'approval', title: 'Write selected file?', scope: c.spec.cwd, args: { path: 'safe.txt' }, detail: 'safe.txt', questions: [], decisions: ['allow-once', 'deny', 'cancel'], respond: async () => 'sent' });
  }
}
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

function managedApp(adapter = new Fixture()) {
  const h = testApp();
  const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map((key) => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
  Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter } };
  const managed = new ManagedSessions(deps); h.ctx.agents.managed = managed;
  const app = createApp(h.ctx), gateway = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(h.config.dataDir) };
  const create = () => managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Steered agent', config: { model: 'fixture-model', policy: 'review', trustRuntime: true } });
  cleanups.push(() => managed.shutdown());
  return { ...h, app, managed, adapter, deps, gateway, create };
}

describe('H2 (b): a retry that matched an earlier call says replayed', () => {
  it('send_managed_message: the same request id is the same action, sent once, and the retry says replayed', async () => {
    const h = managedApp(), s = h.create(), url = `/api/platform/mcp/managed/${s.id}/messages`, request = { from: 'aura', requestId: 'replay-fixture-01', text: 'Back to the stated task.' };
    const first = await call(h.app, 'POST', url, request, h.gateway), retry = await call(h.app, 'POST', url, request, h.gateway);
    expect(first.status).toBe(200);
    expect(first.json).not.toHaveProperty('replayed');
    expect(retry.json).toEqual({ ...first.json, delivery: retry.json.delivery, replayed: true });
    expect(h.adapter.calls).toHaveLength(1);
    // a new request id is a new message, not a replay
    const other = await call(h.app, 'POST', url, { ...request, requestId: 'replay-fixture-02' }, h.gateway);
    expect(other.json).not.toHaveProperty('replayed');
    expect(other.json.actionId).not.toBe(first.json.actionId);
  });

  it('create_team, add_team_members and orchestrate: a retry is answered as a replay, and add_team_members is no longer refused as a clash', async () => {
    const { app, config } = testApp(), headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(config.dataDir) };
    const team = { from: 'aura', requestId: 'team-replay-0001', name: 'Replay team', members: [{ provider: 'claude', title: 'Listener', handle: 'listener', role: 'review', model: 'claude-fixture' }], lead: true };
    const made = await call(app, 'POST', '/api/platform/mcp/teams', team, headers), again = await call(app, 'POST', '/api/platform/mcp/teams', team, headers);
    expect(made.json).toMatchObject({ created: true });
    expect(made.json).not.toHaveProperty('replayed');
    expect(again.json).toEqual({ ...made.json, replayed: true });
    const teamId = made.json.team.id, add = (requestId: string, handle = 'tester') => call(app, 'POST', `/api/platform/mcp/teams/${teamId}/members`, { from: 'aura', requestId, members: [{ provider: 'claude', title: 'Tester', handle, role: 'review', model: 'claude-fixture' }] }, headers);
    const added = await add('members-replay-01');
    expect(added.json).toMatchObject({ created: true });
    expect(added.json).not.toHaveProperty('replayed');
    expect((await add('members-replay-01')).json).toEqual({ ...added.json, replayed: true });
    expect((await add('members-replay-01', 'other')).json).toMatchObject({ created: false, reason: expect.stringContaining('already added other agents') });
    expect((await add('members-replay-02')).json).toMatchObject({ created: false, reason: '@tester is already in the team; choose another handle.' });
    const act = (action: string, requestId: string, args: Record<string, unknown> = {}) => call(app, 'POST', '/api/platform/mcp/orchestrate', { from: 'aura', teamId, action, args, requestId }, headers);
    const status = await act('team_status', 'orch-replay-0001');
    expect(status.json).toMatchObject({ refused: false });
    expect(status.json).not.toHaveProperty('replayed');
    expect((await act('team_status', 'orch-replay-0001')).json).toEqual({ ...status.json, replayed: true });
    const refused = await act('start_task', 'orch-replay-0002', { task: 'T1' });
    expect(refused.json).toMatchObject({ refused: true });
    expect((await act('start_task', 'orch-replay-0002', { task: 'T1' })).json).toEqual({ ...refused.json, replayed: true });
    const check = await act('check_updates', 'orch-replay-0003');
    expect(check.json).toMatchObject({ refused: false, cursor: expect.any(Number) });
    expect((await act('check_updates', 'orch-replay-0003')).json).toEqual({ ...check.json, replayed: true });
  });

  it('the gateway passes replayed on for every write tool that has it, and leaves it out when the service sends none', async () => {
    const conversation = 'a'.repeat(32), team = 'b'.repeat(32), actionId = randomUUID();
    const reply: Record<string, unknown> = {};
    // as Backend.send does: the wire schema parses what the service sent (the managed one is strict)
    const send = vi.fn(async (endpoint: string, _payload: unknown, schema: { parse(v: unknown): unknown }) => ({ value: schema.parse({ ...(endpoint.includes('/managed/') ? { conversationId: conversation, actionId, delivery: 'pending' } : endpoint.endsWith('/orchestrate') ? { teamId: team, action: 'team_status', refused: false, result: 'ok' } : endpoint.endsWith('/messages') ? { teamId: team, roomId: 'c'.repeat(32), messageSeq: 3, recipients: [] } : { created: true, reason: null, team: { id: team, name: 'T', project: null, conversationId: null, members: [], lead: false } }), ...reply }), fetchedAt: new Date().toISOString() }));
    const backend = { send } as unknown as Backend;
    const calls: Array<[Parameters<typeof invoke>[1], Record<string, unknown>]> = [
      ['send_managed_message', { conversation_id: conversation, text: 'Steer.', request_id: 'gw-replay-0001' }],
      ['send_message', { team_id: team, text: 'Hello.', request_id: 'gw-replay-0002' }],
      ['orchestrate', { team_id: team, action: 'team_status', request_id: 'gw-replay-0003' }],
      ['create_team', { name: 'T', members: [{ provider: 'codex', title: 'Writer', handle: 'writer', role: 'edit' }], request_id: 'gw-replay-0004' }],
      ['add_team_members', { team_id: team, members: [{ provider: 'codex', title: 'Writer', handle: 'writer', role: 'edit' }], request_id: 'gw-replay-0005' }],
    ];
    for (const [name, args] of calls) expect((await invoke(backend, name, args, undefined, 'aura')).data).not.toHaveProperty('replayed');
    reply.replayed = true;
    for (const [name, args] of calls) expect((await invoke(backend, name, args, undefined, 'aura')).data).toMatchObject({ replayed: true });
  });

  it('request_id stays optional, and each write tool says what leaving it out costs', () => {
    for (const name of ['send_message', 'send_managed_message', 'create_team', 'add_team_members', 'orchestrate'] as const) {
      expect(inputs[name].shape.request_id.isOptional()).toBe(true);
      expect(descriptions[name]).toContain('leaving it out disables deduplication');
      expect(descriptions[name]).toContain('replayed: true');
    }
    expect(descriptions.send_managed_message).toContain('counted twice against that hourly cap');
    expect(descriptions.send_message).toContain('counted twice against that hourly cap');
    // the result field is optional: an older service's answer still validates
    expect(outputs.send_managed_message.shape.data.shape.replayed.isOptional()).toBe(true);
  });
});

describe('H2 (c): what external agents see of a managed session names a wait on the owner and an unknown outcome', () => {
  /** The gateway reading /api/agents from a stand-in backend that serves these summaries. */
  const through = async (summaries: Array<Partial<AgentSummary>>) => {
    // as Backend.read does: the wire schema parses (and strips) what the service sent
    const read = vi.fn(async (_endpoint: string, schema: { parse(v: unknown): unknown }) => ({ value: schema.parse(JSON.parse(JSON.stringify({ agents: summaries, checkedAt: new Date().toISOString(), claudeLive: { ok: true } }))), fetchedAt: new Date().toISOString() }));
    const backend = { read } as unknown as Backend;
    return (await invoke(backend, 'get_agent_status', { key: summaries[0]!.key })).data as { agent: Record<string, unknown> };
  };

  it('an approval wait shows needs: approval, and the existing state value is unchanged', async () => {
    const h = managedApp(), s = h.create();
    await h.managed.send(s.id, { idempotencyKey: 'h2-approval-send', text: 'Write the file.' });
    h.adapter.approval();
    await waitFor(() => h.managed.get(s.id).execution === 'awaiting-approval');
    expect(managedAttention(h.managed.get(s.id).execution)).toEqual({ needs: 'approval', outcome: null });
    const summary = { ...h.managed.summary(h.managed.get(s.id)), ...managedAttention(h.managed.get(s.id).execution) };
    const seen = await through([summary]);
    expect(seen.agent).toMatchObject({ key: s.key, state: 'working', needs: 'approval', outcome: null });
    expect(managedAttention('awaiting-input')).toEqual({ needs: 'input', outcome: null });
    expect(managedAttention('running')).toEqual({ needs: null, outcome: null });
  });

  it('a restart during a send shows outcome: unknown', async () => {
    const adapter = new Fixture(); adapter.acknowledge = false;
    const h = managedApp(adapter), s = h.create();
    await h.managed.send(s.id, { idempotencyKey: 'h2-unknown-send', text: 'one' });
    const restarted = new ManagedSessions({ ...h.deps, operations: new OrchestrationStore(h.config.dataDir) });
    const after = restarted.get(s.id);
    expect(after.execution).toBe('unknown');
    const seen = await through([{ ...restarted.summary(after), ...managedAttention(after.execution) }]);
    expect(seen.agent).toMatchObject({ key: s.key, needs: null, outcome: 'unknown' });
    expect(adapter.calls).toHaveLength(1); // nothing was resent
  });

  it('the gateway accepts a service that sends neither field, so service and gateway can be installed apart', async () => {
    const at = new Date().toISOString();
    const seen = await through([{ key: 'codex:older-service-1', provider: 'codex', title: 'Older service', state: 'working', stateSource: 'agentic-os', lastActivityAt: at }]);
    expect(seen.agent).toMatchObject({ key: 'codex:older-service-1', state: 'working' });
    expect(seen.agent).not.toHaveProperty('needs');
    expect(seen.agent).not.toHaveProperty('outcome');
  });
});

describe('H2 (d): only_if idle on send_managed_message', () => {
  /** The real gateway (its turn cap and refund) in front of the disposable service app, both on stand-ins. */
  async function linked(h: ReturnType<typeof managedApp>, cap: TurnCap) {
    const root = tmpDir('aos-h2-gw-'), file = path.join(root, 'clients.json'), keyFile = path.join(root, 'delivery.key');
    const token = 'aos_mcp_' + randomBytes(32).toString('base64url');
    const registry: Registry = { version: 1, clients: [{ id: 'aura', tokenHash: hashToken(token), scopes: ['send_managed_message'], expiresAt: new Date(Date.now() + 3600_000).toISOString() }] };
    fs.writeFileSync(file, JSON.stringify(registry)); fs.writeFileSync(keyFile, deliveryKey(h.config.dataDir) + '\n');
    const backend = new Backend('http://127.0.0.1:4871', (url, init) => Promise.resolve(h.app.request(String(url), init as RequestInit)), 4000, keyFile);
    const g = await startGateway({ port: 0, credentials: new Credentials(file), backend, audit: () => undefined, turnCap: cap });
    cleanups.push(g.close);
    const client = new Client({ name: 'h2-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    cleanups.push(() => client.close());
    return async (conversation_id: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name: 'send_managed_message', arguments: { conversation_id, text: 'Back to the stated task.', ...args } });
      return r.isError ? { error: JSON.parse((r.content as Array<{ text: string }>)[0]!.text).error as string } : { data: (r as { structuredContent: { data: Record<string, unknown> } }).structuredContent.data };
    };
  }
  const actions = (h: ReturnType<typeof managedApp>, id: string) => h.managed.snapshot(id).actions.length;

  it('a busy session refuses with no action and an unchanged cap; an idle one sends', async () => {
    const h = managedApp(), s = h.create(), steer = await linked(h, new TurnCap(1));
    await h.managed.send(s.id, { idempotencyKey: 'owner-turn', text: 'The owner\'s own turn.' });
    await waitFor(() => h.managed.get(s.id).execution === 'running');
    // in a turn: refused, nothing created, nothing sent, and the one turn of the cap is still there
    expect(await steer(s.id, { only_if: 'idle', request_id: 'idle-steer-0001' })).toEqual({ error: 'STATUS_MISMATCH' });
    expect(actions(h, s.id)).toBe(1);
    expect(h.adapter.calls).toHaveLength(1);
    // a message queued for the next turn also makes it not idle
    await h.managed.send(s.id, { idempotencyKey: 'owner-queued', text: 'Queued by the owner.' });
    expect(await steer(s.id, { only_if: 'idle', request_id: 'idle-steer-0002' })).toEqual({ error: 'STATUS_MISMATCH' });
    expect(actions(h, s.id)).toBe(2);
    // the service's own answer names the mismatch
    const raw = await call(h.app, 'POST', `/api/platform/mcp/managed/${s.id}/messages`, { from: 'aura', requestId: 'idle-steer-0003', text: 'Steer.', onlyIf: 'idle' }, h.gateway);
    expect(raw.json).toEqual({ conversationId: s.id, refused: 'STATUS_MISMATCH', reason: 'The agent is in a turn. Nothing was sent.' });
    // idle again: it sends, using the cap's one turn
    h.adapter.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => h.adapter.calls.length === 2);
    h.adapter.calls[1]!.finish({ state: 'finished' });
    await waitFor(() => h.managed.get(s.id).execution === 'finished' && !h.managed.hasPending(s.id));
    const sent = await steer(s.id, { only_if: 'idle', request_id: 'idle-steer-0004' });
    expect(sent.data).toMatchObject({ conversationId: s.id, delivery: expect.stringMatching(/^(transmitting|acknowledged)$/) });
    expect(h.adapter.calls).toHaveLength(3);
    expect(await steer(s.id, { request_id: 'idle-steer-0005' })).toEqual({ error: 'TURN_CAP_REACHED' });
  });

  it('a turn that starts while the send is being admitted makes it refuse, and nothing reaches the agent', async () => {
    // the send's admission is OrchestrationStore.admit since 2026-11-12 (send speed: optional maintenance beside the send)
    const h = managedApp(), s = h.create(), store = h.deps.operations, original = store.admit.bind(store);
    let fired = false;
    // the owner's message arrives during this send's admission and starts a turn first
    store.admit = async () => { if (!fired) { fired = true; await h.managed.send(s.id, { idempotencyKey: 'interloper', text: 'The owner, at the same moment.' }); } return original(); };
    const raw = await call(h.app, 'POST', `/api/platform/mcp/managed/${s.id}/messages`, { from: 'aura', requestId: 'race-steer-0001', text: 'Steer.', onlyIf: 'idle' }, h.gateway);
    expect(fired).toBe(true);
    expect(raw.json).toMatchObject({ conversationId: s.id, refused: 'STATUS_MISMATCH', reason: expect.stringMatching(/^The agent .*\. Nothing was sent\.$/) });
    expect(h.adapter.calls.map(c => c.spec.text)).toEqual([expect.stringContaining('The owner, at the same moment.')]);
    // the service's onlyIf hook (package H1) refuses inside admission: no action is ever created for this request id
    expect(h.managed.snapshot(s.id).actions.find(a => a.key === `mcp-aura:${s.id}:race-steer-0001`)).toBeUndefined();
    h.adapter.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => h.managed.get(s.id).execution === 'finished');
    expect(h.adapter.calls).toHaveLength(1);
  });

  it('a replayed request is answered as before, and without only_if a busy session still queues the send', async () => {
    const h = managedApp(), s = h.create(), url = `/api/platform/mcp/managed/${s.id}/messages`;
    const first = await call(h.app, 'POST', url, { from: 'aura', requestId: 'replay-idle-0001', text: 'Steer.', onlyIf: 'idle' }, h.gateway);
    expect(first.json).toMatchObject({ actionId: expect.any(String) });
    expect((await call(h.app, 'POST', url, { from: 'aura', requestId: 'replay-idle-0001', text: 'Steer.', onlyIf: 'idle' }, h.gateway)).json).toMatchObject({ actionId: first.json.actionId, replayed: true });
    const queued = await call(h.app, 'POST', url, { from: 'aura', requestId: 'plain-steer-0001', text: 'Later.' }, h.gateway);
    expect(queued.json).toMatchObject({ delivery: 'pending' });
  });
});

describe('H2 wiring: the service sends needs, outcome and send_message replayed (2026-11-06)', () => {
  it('/api/agents and the one-agent route show an approval wait as needs: approval, and a running turn as needs: null', async () => {
    const h = managedApp(), s = h.create(), [provider, sessionId] = s.key.split(':') as [string, string];
    const listed = async () => (await call(h.app, 'GET', '/api/agents')).json.agents.find((a: { key: string }) => a.key === s.key);
    await h.managed.send(s.id, { idempotencyKey: 'wired-approval-send', text: 'Write the file.' });
    await waitFor(() => h.managed.get(s.id).execution === 'running');
    expect(await listed()).toMatchObject({ state: 'working', needs: null, outcome: null });
    h.adapter.approval();
    await waitFor(() => h.managed.get(s.id).execution === 'awaiting-approval');
    expect(await listed()).toMatchObject({ key: s.key, state: 'working', needs: 'approval', outcome: null });
    expect((await call(h.app, 'GET', `/api/agents/${provider}/${sessionId}`)).json.agent).toMatchObject({ key: s.key, needs: 'approval', outcome: null });
  });

  it('send_message: the same request id is the same message, posted once, and the retry says replayed', async () => {
    const { app, config, ctx } = testApp(), headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(config.dataDir) };
    const made = await call(app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'team-replay-0101', name: 'Replay posts', members: [{ provider: 'claude', title: 'Listener', handle: 'listener', role: 'review', model: 'claude-fixture' }] }, headers);
    const post = (requestId: string) => call(app, 'POST', '/api/platform/mcp/messages', { from: 'aura', teamId: made.json.team.id, text: 'Posted once.', requestId, quiet: true }, headers);
    const first = await post('post-replay-0001'), retry = await post('post-replay-0001');
    expect(first.json).toMatchObject({ messageSeq: 1 });
    expect(first.json).not.toHaveProperty('replayed');
    expect(retry.json).toEqual({ ...first.json, replayed: true });
    expect((await post('post-replay-0002')).json).toMatchObject({ messageSeq: 2 });
    expect(ctx.rooms!.transcripts().find(t => t.room.id === made.json.team.conversationId)!.messages).toHaveLength(2);
  });
});
