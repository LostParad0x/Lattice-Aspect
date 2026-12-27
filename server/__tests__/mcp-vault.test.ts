import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Backend } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import { startGateway } from '../mcp-gateway/server.js';
import { TOOL_NAMES, VAULT_TOOL_NAMES, WRITE_TOOL_NAMES, type ToolName } from '../mcp-gateway/contracts.js';
import { deliveryKey, deliveryKeyFile } from '../platform/mcp-inbox.js';
import type { VaultAccessRecord } from '../../shared/trust.js';
import { answeringGatewayProof, call, pageCookieOf, testApp, tmpDir } from './helpers.js';

/**
 * The vault tools at the MCP gateway (upgrade plan 2.3b): vault_search, vault_read and vault_list for an external
 * assistant, answered by the service's gateway-only routes (server/platform/mcp-vault.ts) with the trust model deciding
 * each call for `ctx.trust.external(from)`. A disposable app with a temporary vault, and a gateway on a free port whose
 * requests go to that app; no real vault, gateway, key or session is reached.
 */

const FILES: Record<string, string> = {
  '00 - Start Here/Home.md': '# Home\n\nStart here. needle-alpha in the shared essentials.\n',
  '01 - Personal/Working Style.md': '# Working Style\n\nDirect. needle-alpha in the personal essentials.\n',
  '03 - Projects/Project A.md': '# Project A\n\nA-FACT needle-alpha.\n',
  '05 - Timeline/2026-11.md': '# November\n\nTIMELINE-FACT needle-alpha.\n',
};
const USER = { kind: 'user' as const };
const ESSENTIALS = ['00 - Start Here/Home.md', '01 - Personal/Working Style.md'];

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function service() {
  const t = testApp({ vault: true, vaultFiles: FILES });
  const headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(t.config.dataDir) };
  const record = (): VaultAccessRecord[] => t.ctx.trust.audit.read({}).records;
  const grantAura = () => t.ctx.trust.give(USER, { subject: { level: 'agent', holder: { kind: 'external', id: 'aura' } }, scopes: [{ area: 'essentials' }], actions: ['read', 'search'], network: true });
  return { ...t, headers, record, grantAura };
}

/** A gateway with one client per id, each holding `scopes`, whose requests go to the disposable app with its delivery key. */
async function gateway(s: ReturnType<typeof service>, scopes: ToolName[], ids = ['aura', 'nova']) {
  const root = tmpDir('aos-mcp-vault-'), file = path.join(root, 'clients.json');
  const tokens = Object.fromEntries(ids.map((id) => [id, 'aos_mcp_' + randomBytes(32).toString('base64url')]));
  const r: Registry = { version: 1, clients: ids.map((id) => ({ id, tokenHash: hashToken(tokens[id]!), scopes, expiresAt: new Date(Date.now() + 3600_000).toISOString() })) };
  fs.writeFileSync(file, JSON.stringify(r));
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const backend = new Backend('http://127.0.0.1:4872', answeringGatewayProof(async (url, init) => {
    posts.push({ url: String(url), body: JSON.parse(String(init!.body)) as Record<string, unknown> });
    const res = await s.app.request(String(url).replace('http://127.0.0.1:4872', 'http://127.0.0.1:4871'), { method: 'POST', headers: new Headers(init!.headers), body: String(init!.body) });
    return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json' } });
  }, deliveryKeyFile(s.config.dataDir)), 4000, deliveryKeyFile(s.config.dataDir));
  const g = await startGateway({ port: 0, credentials: new Credentials(file), backend, audit: () => undefined });
  cleanup.push(g.close);
  const clients: Record<string, Client> = {};
  for (const id of ids) {
    const client = new Client({ name: `vault-test-${id}`, version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${tokens[id]}` } } }));
    cleanup.push(() => client.close());
    clients[id] = client;
  }
  return { clients, posts };
}
const data = (r: unknown) => (r as { structuredContent: { data: Record<string, any> } }).structuredContent.data;
const paths = (d: Record<string, any>) => ((d.results ?? d.notes ?? []) as Array<{ path: string }>).map((x) => x.path).sort();

describe('the service routes (gateway only)', () => {
  it('refuse a request without the gateway\'s key, and one that holds only the page key', async () => {
    const s = service();
    const ask = { from: 'aura', requestId: 'req-00000001', query: 'needle-alpha' };
    expect((await call(s.app, 'POST', '/api/platform/mcp/vault/search', ask)).status).toBe(404);
    expect((await call(s.app, 'POST', '/api/platform/mcp/vault/read', { from: 'aura', requestId: 'req-00000002', path: ESSENTIALS[0] }, { cookie: pageCookieOf(s.ctx) })).status).toBe(404);
    expect((await call(s.app, 'POST', '/api/platform/mcp/vault/list', { from: 'aura', requestId: 'req-00000003' }, { cookie: pageCookieOf(s.ctx), 'X-Agentic-OS-MCP-Delivery': 'x'.repeat(43) })).status).toBe(404);
    // the gateway's key from a page's origin is refused too
    expect((await call(s.app, 'POST', '/api/platform/mcp/vault/search', ask, { ...s.headers, Origin: 'http://127.0.0.1:4871' })).status).toBe(404);
    expect(s.record()).toEqual([]);
    // strict: an unknown field, or a caller that is not a client id, is a bad request
    expect((await call(s.app, 'POST', '/api/platform/mcp/vault/search', { ...ask, extra: 1 }, s.headers)).status).toBe(400);
    expect((await call(s.app, 'POST', '/api/platform/mcp/vault/search', { ...ask, from: 'Aura!' }, s.headers)).status).toBe(400);
  });

  it('with no grant an assistant finds nothing and reads nothing, and each call is in the record', async () => {
    const s = service();
    const found = await call(s.app, 'POST', '/api/platform/mcp/vault/search', { from: 'aura', requestId: 'req-search-1', query: 'needle-alpha' }, s.headers);
    expect(found).toMatchObject({ status: 200, json: { ok: true, refused: null, result: { format: 'agentic-vault/1', results: [] } } });
    const listed = await call(s.app, 'POST', '/api/platform/mcp/vault/list', { from: 'aura', requestId: 'req-list-1' }, s.headers);
    expect(listed.json).toMatchObject({ ok: true, result: { notes: [] } });
    const read = await call(s.app, 'POST', '/api/platform/mcp/vault/read', { from: 'aura', requestId: 'req-read-1', path: ESSENTIALS[0] }, s.headers);
    expect(read).toMatchObject({ status: 200, json: { ok: false, result: null, refused: expect.stringMatching(/no default scope.*grant from the owner/) } });
    const denied = s.record().find((r) => r.via.ref === 'req-read-1');
    expect(denied).toMatchObject({ asked: { kind: 'external', id: 'aura' }, action: 'read', via: { kind: 'gateway', tool: 'vault_read', ref: 'req-read-1' }, outcome: 'denied' });
    expect(s.record().find((r) => r.via.ref === 'req-search-1')).toMatchObject({ asked: { kind: 'external', id: 'aura' }, action: 'search', via: { kind: 'gateway', tool: 'vault_search' } });
  });

  it('after a grant aura finds and reads the essentials only, and nova still nothing', async () => {
    const s = service(), grant = s.grantAura();
    const found = await call(s.app, 'POST', '/api/platform/mcp/vault/search', { from: 'aura', requestId: 'req-search-2', query: 'needle-alpha' }, s.headers);
    expect(found.json.result.results.map((r: { path: string }) => r.path).sort()).toEqual(ESSENTIALS);
    const read = await call(s.app, 'POST', '/api/platform/mcp/vault/read', { from: 'aura', requestId: 'req-read-2', path: ESSENTIALS[0] }, s.headers);
    expect(read.json).toMatchObject({ ok: true, refused: null, result: { path: ESSENTIALS[0], content: expect.stringContaining('Start here') } });
    expect(s.record().find((r) => r.via.ref === 'req-read-2')).toMatchObject({ via: { kind: 'gateway' }, scope: { basis: 'grant', grantId: grant.id }, outcome: 'allowed' });
    expect((await call(s.app, 'POST', '/api/platform/mcp/vault/read', { from: 'aura', requestId: 'req-read-3', path: '03 - Projects/Project A.md' }, s.headers)).json.ok).toBe(false);
    const nova = await call(s.app, 'POST', '/api/platform/mcp/vault/search', { from: 'nova', requestId: 'req-search-3', query: 'needle-alpha' }, s.headers);
    expect(nova.json.result.results).toEqual([]);
    expect((await call(s.app, 'POST', '/api/platform/mcp/vault/read', { from: 'nova', requestId: 'req-read-4', path: ESSENTIALS[0] }, s.headers)).json.ok).toBe(false);
  });

  it('switched off, or with no vault, the answer says so and nothing is read', async () => {
    const s = service();
    s.grantAura();
    s.config.vault = { ...s.config.vault!, tools: false };
    const off = await call(s.app, 'POST', '/api/platform/mcp/vault/read', { from: 'aura', requestId: 'req-off-1', path: ESSENTIALS[0] }, s.headers);
    expect(off).toMatchObject({ status: 200, json: { ok: false, result: null, refused: expect.stringMatching(/switched the vault tools off/) } });
    expect(s.record()).toEqual([]);

    const none = testApp();
    const headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(none.config.dataDir) };
    const r = await call(none.app, 'POST', '/api/platform/mcp/vault/search', { from: 'aura', requestId: 'req-none-1', query: 'needle-alpha' }, headers);
    expect(r).toMatchObject({ status: 200, json: { ok: false, result: null, refused: expect.stringMatching(/no vault/) } });
  });
});

describe('the vault tools in the gateway', () => {
  it('are read tools that need their own scope', async () => {
    expect(TOOL_NAMES).toEqual(expect.arrayContaining([...VAULT_TOOL_NAMES]));
    for (const name of VAULT_TOOL_NAMES) expect(WRITE_TOOL_NAMES as readonly string[]).not.toContain(name);
    const s = service();
    s.grantAura();
    const g = await gateway(s, ['list_conversations', 'read_messages'], ['aura']);
    expect((await g.clients.aura!.listTools()).tools.map((t) => t.name)).not.toContain('vault_search');
    const refused = await g.clients.aura!.callTool({ name: 'vault_search', arguments: { query: 'needle-alpha' } });
    expect(refused.isError).toBe(true);
    expect(g.posts).toEqual([]);
  });

  it('answer as the trust model decides for each client: nothing without a grant, the essentials with one', async () => {
    const s = service();
    const g = await gateway(s, [...VAULT_TOOL_NAMES]);
    const aura = g.clients.aura!, nova = g.clients.nova!;
    const tools = (await aura.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual([...VAULT_TOOL_NAMES].sort());
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);

    // no grant: an empty search, an empty list and a refused read, all ordinary answers
    const empty = await aura.callTool({ name: 'vault_search', arguments: { query: 'needle-alpha' } });
    expect(empty.isError).toBeFalsy();
    expect(data(empty)).toMatchObject({ refused: null, results: [], truncated: false });
    expect(data(await aura.callTool({ name: 'vault_list', arguments: {} }))).toMatchObject({ refused: null, notes: [] });
    const denied = await aura.callTool({ name: 'vault_read', arguments: { path: ESSENTIALS[0] } });
    expect(denied.isError).toBeFalsy();
    expect(data(denied)).toMatchObject({ refused: expect.stringMatching(/no default scope/), note: null, path: ESSENTIALS[0] });
    expect((data(denied).refused as string).length).toBeLessThanOrEqual(600);
    // the caller the service is told is the authenticated client, never anything in the arguments
    expect(g.posts.map((p) => p.body.from)).toEqual(['aura', 'aura', 'aura']);
    const refusal = s.record().find((r) => r.action === 'read');
    expect(refusal).toMatchObject({ asked: { kind: 'external', id: 'aura' }, via: { kind: 'gateway', tool: 'vault_read' }, outcome: 'denied' });

    s.grantAura();
    expect(paths(data(await aura.callTool({ name: 'vault_search', arguments: { query: 'needle-alpha' } })))).toEqual(ESSENTIALS);
    expect(paths(data(await aura.callTool({ name: 'vault_list', arguments: {} })))).toEqual(ESSENTIALS);
    const read = data(await aura.callTool({ name: 'vault_read', arguments: { path: ESSENTIALS[1] } }));
    expect(read).toMatchObject({ refused: null, path: ESSENTIALS[1], note: { title: 'Working Style', from: 0, next: null, truncated: false, content: expect.stringContaining('Direct.') } });
    expect(data(await aura.callTool({ name: 'vault_read', arguments: { path: '05 - Timeline/2026-11.md' } }))).toMatchObject({ refused: expect.any(String), note: null });
    expect(data(await nova.callTool({ name: 'vault_search', arguments: { query: 'needle-alpha' } }))).toMatchObject({ results: [] });
    expect(data(await nova.callTool({ name: 'vault_read', arguments: { path: ESSENTIALS[0] } }))).toMatchObject({ refused: expect.any(String), note: null });
    expect(s.record().filter((r) => r.via.kind === 'gateway').length).toBe(s.record().length);
  });

  it('a bad argument is refused at the gateway before the service is asked', async () => {
    const s = service();
    const g = await gateway(s, [...VAULT_TOOL_NAMES], ['aura']);
    expect((await g.clients.aura!.callTool({ name: 'vault_search', arguments: { query: 'x' } })).isError).toBe(true);
    expect((await g.clients.aura!.callTool({ name: 'vault_read', arguments: { path: ESSENTIALS[0], from: 3 } })).isError).toBe(true);
    expect(g.posts).toEqual([]);
  });

  it('switched off, the answer says so', async () => {
    const s = service();
    s.config.vault = { ...s.config.vault!, tools: false };
    const g = await gateway(s, [...VAULT_TOOL_NAMES], ['aura']);
    const r = await g.clients.aura!.callTool({ name: 'vault_search', arguments: { query: 'needle-alpha' } });
    expect(r.isError).toBeFalsy();
    expect(data(r)).toMatchObject({ refused: expect.stringMatching(/switched the vault tools off/), results: [] });
  });
});
