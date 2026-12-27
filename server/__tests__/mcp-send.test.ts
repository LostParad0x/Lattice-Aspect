import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Backend, DELIVERY } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import { startGateway } from '../mcp-gateway/server.js';
import { TOOL_NAMES, type ToolName } from '../mcp-gateway/contracts.js';
import { deliveryKey, deliveryKeyFile } from '../platform/mcp-inbox.js';
import { answeringGatewayProof, call, testApp, tmpDir } from './helpers.js';

/**
 * send_message (the owner, 2026-10-25: Aura and Nova may send messages straight away). Gateway side with a stand-in backend;
 * the service's delivery route on a disposable app. No real team or agent is reached.
 */

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const TEAM = 'b'.repeat(32);

function registry(scopes: ToolName[]) {
  const root = tmpDir('aos-mcp-send-'), file = path.join(root, 'clients.json'), keyFile = path.join(root, 'delivery.key');
  const token = 'aos_mcp_' + randomBytes(32).toString('base64url');
  const r: Registry = { version: 1, clients: [{ id: 'nova', tokenHash: hashToken(token), scopes, expiresAt: new Date(Date.now() + 3600_000).toISOString() }] };
  fs.writeFileSync(file, JSON.stringify(r));
  fs.writeFileSync(keyFile, randomBytes(32).toString('base64url') + '\n');
  return { file, keyFile, token };
}

async function gateway(scopes: ToolName[]) {
  const r = registry(scopes);
  const posts: Array<{ url: string; init: RequestInit }> = [];
  const backend = new Backend('http://127.0.0.1:4872', answeringGatewayProof(async (url, init) => {
    posts.push({ url: String(url), init: init! });
    const body = JSON.parse(String(init!.body));
    return new Response(JSON.stringify({ teamId: body.teamId, roomId: 'c'.repeat(32), messageSeq: 7, recipients: ['kepler'] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }, r.keyFile), 4000, r.keyFile);
  const g = await startGateway({ port: 0, credentials: new Credentials(r.file), backend, audit: () => undefined });
  cleanup.push(g.close);
  const client = new Client({ name: 'send-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${r.token}` } } }));
  cleanup.push(() => client.close());
  return { ...r, client, posts };
}

describe('send_message in the gateway', () => {
  it('is offered only with its own scope, and a read credential cannot send', async () => {
    const read = await gateway([...TOOL_NAMES]);
    expect((await read.client.listTools()).tools.map((t) => t.name)).not.toContain('send_message');
    const refused = await read.client.callTool({ name: 'send_message', arguments: { team_id: TEAM, text: 'hello' } });
    expect(refused.isError).toBe(true);
    expect(read.posts).toEqual([]);
  });

  it('sends in the authenticated principal’s name with the delivery key, and says what it did', async () => {
    const g = await gateway(['list_teams', 'send_message']);
    const tool = (await g.client.listTools()).tools.find((t) => t.name === 'send_message')!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    const result = await g.client.callTool({ name: 'send_message', arguments: { team_id: TEAM, text: 'Please review T3.', to: ['@kepler'], request_id: 'req-00000001' } });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { data: unknown }).data).toEqual({ teamId: TEAM, sent: true, messageSeq: 7, recipients: ['kepler'] });
    expect(g.posts).toHaveLength(1);
    expect(g.posts[0]!.url).toBe(`http://127.0.0.1:4872${DELIVERY}`);
    expect(g.posts[0]!.init.method).toBe('POST');
    expect(new Headers(g.posts[0]!.init.headers).get('x-agentic-os-mcp-delivery')).toBe(fs.readFileSync(g.keyFile, 'utf8').trim());
    // the sender comes from the credential; a caller cannot name itself someone else
    expect(JSON.parse(String(g.posts[0]!.init.body))).toEqual({ from: 'nova', teamId: TEAM, text: 'Please review T3.', to: ['@kepler'], requestId: 'req-00000001' });
    const spoof = await g.client.callTool({ name: 'send_message', arguments: { team_id: TEAM, text: 'x', from: 'aura' } });
    expect(spoof.isError).toBe(true);
  });

  it('offers quiet and passes it on, and takes handles in any case', async () => {
    const g = await gateway(['send_message']);
    const tool = (await g.client.listTools()).tools.find((t) => t.name === 'send_message')!;
    expect(Object.keys(tool.inputSchema.properties ?? {})).toContain('quiet');
    const result = await g.client.callTool({ name: 'send_message', arguments: { team_id: TEAM, text: 'Hi Aura.', to: ['@Aura'], quiet: true, request_id: 'req-00000002' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(String(g.posts[0]!.init.body))).toEqual({ from: 'nova', teamId: TEAM, text: 'Hi Aura.', to: ['@Aura'], quiet: true, requestId: 'req-00000002' });
  });

  it('allows 10 messages a minute per principal', async () => {
    const g = await gateway(['send_message']);
    const results = [];
    for (let i = 0; i < 11; i++) results.push(await g.client.callTool({ name: 'send_message', arguments: { team_id: TEAM, text: `m${i}` } }));
    expect(results.slice(0, 10).every((r) => !r.isError)).toBe(true);
    expect(results[10]!.isError).toBe(true);
    expect(g.posts).toHaveLength(10);
  });

  it('sends nothing without the service’s delivery key', async () => {
    const r = registry(['send_message']);
    let called = false;
    const backend = new Backend('http://127.0.0.1:4872', async () => { called = true; return new Response('{}'); }, 4000);
    const g = await startGateway({ port: 0, credentials: new Credentials(r.file), backend, audit: () => undefined });
    cleanup.push(g.close);
    const client = new Client({ name: 'send-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${r.token}` } } }));
    cleanup.push(() => client.close());
    expect((await client.callTool({ name: 'send_message', arguments: { team_id: TEAM, text: 'x' } })).isError).toBe(true);
    expect(called).toBe(false);
  });
});

describe('the service’s delivery route', () => {
  it('answers only the gateway: a page origin or a missing or wrong key gets nothing', async () => {
    const { app, config } = testApp();
    const key = deliveryKey(config.dataDir);
    expect(fs.existsSync(deliveryKeyFile(config.dataDir))).toBe(true);
    const msg = { from: 'nova', teamId: TEAM, text: 'hello', requestId: 'req-00000001' };
    expect((await call(app, 'POST', '/api/platform/mcp/messages', msg)).status).toBe(404);
    expect((await call(app, 'POST', '/api/platform/mcp/messages', msg, { 'X-Agentic-OS-MCP-Delivery': 'x'.repeat(43) })).status).toBe(404);
    expect((await call(app, 'POST', '/api/platform/mcp/messages', msg, { 'X-Agentic-OS-MCP-Delivery': key, Origin: 'http://127.0.0.1:4871' })).status).toBe(404);
    // with the key: a team that does not exist is not found, and a malformed message is refused before anything
    expect((await call(app, 'POST', '/api/platform/mcp/messages', msg, { 'X-Agentic-OS-MCP-Delivery': key })).status).toBe(404);
    expect((await call(app, 'POST', '/api/platform/mcp/messages', { ...msg, text: '' }, { 'X-Agentic-OS-MCP-Delivery': key })).status).toBe(400);
    expect((await call(app, 'POST', '/api/platform/mcp/messages', { ...msg, extra: 1 }, { 'X-Agentic-OS-MCP-Delivery': key })).status).toBe(400);
  });
});
