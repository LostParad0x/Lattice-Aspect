import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Backend, PROPOSALS } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import { startGateway } from '../mcp-gateway/server.js';
import { TOOL_NAMES, WRITE_TOOL_NAMES, type ToolName } from '../mcp-gateway/contracts.js';
import { deliveryKeyFile } from '../platform/mcp-inbox.js';
import { answeringGatewayProof, call, testApp, tmpDir } from './helpers.js';

/**
 * propose_workspace (Herdr H6; the owner approved building it on 2026-11-07, and no key holds its scope until he grants it).
 * The gateway against a disposable app: a proposal is checked at once, stored by the service and nothing more. No real
 * gateway, key, agent or session is reached.
 */

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const REVIEW = { name: 'Review Harbor Echo', reason: 'You asked for a review setup.', icon: 'telescope', layout: { row: [{ panel: 'changes' }, { column: [{ panel: 'diff-review', weight: 3 }, { panel: 'notes' }] }] } };

async function gateway(scopes: ToolName[]) {
  const t = testApp();
  const root = tmpDir('aos-mcp-propose-'), file = path.join(root, 'clients.json');
  const token = 'aos_mcp_' + randomBytes(32).toString('base64url');
  const r: Registry = { version: 1, clients: [{ id: 'aura', tokenHash: hashToken(token), scopes, expiresAt: new Date(Date.now() + 3600_000).toISOString() }] };
  fs.writeFileSync(file, JSON.stringify(r));
  const posts: Array<{ url: string; body: unknown }> = [];
  // the gateway's requests go to the disposable app, with the service's own delivery key as the real gateway's do
  const backend = new Backend('http://127.0.0.1:4872', answeringGatewayProof(async (url, init) => {
    posts.push({ url: String(url), body: JSON.parse(String(init!.body)) });
    const res = await t.app.request(String(url).replace('http://127.0.0.1:4872', 'http://127.0.0.1:4871'), { method: 'POST', headers: new Headers(init!.headers), body: String(init!.body) });
    return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json' } });
  }, deliveryKeyFile(t.config.dataDir)), 4000, deliveryKeyFile(t.config.dataDir));
  const g = await startGateway({ port: 0, credentials: new Credentials(file), backend, audit: () => undefined });
  cleanup.push(g.close);
  const client = new Client({ name: 'propose-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  cleanup.push(() => client.close());
  const m = t.ctx.agents.managed;
  const watched = [vi.spyOn(t.ctx.agents, 'send'), vi.spyOn(t.ctx.agents, 'startNew'), vi.spyOn(t.ctx.rooms, 'send'), vi.spyOn(t.ctx.terminals, 'create'), ...(m ? [vi.spyOn(m, 'send'), vi.spyOn(m, 'create'), vi.spyOn(m, 'grantNetwork')] : []), vi.spyOn(t.ctx.grants, 'grant')];
  return { ...t, client, posts, watched };
}
const data = (r: unknown) => (r as { structuredContent: { data: Record<string, unknown> } }).structuredContent.data;

describe('propose_workspace in the gateway', () => {
  it('is a write tool of its own: refused without its scope, and no other scope implies it', async () => {
    expect(WRITE_TOOL_NAMES).toContain('propose_workspace');
    const g = await gateway([...TOOL_NAMES, 'send_message', 'send_managed_message', 'create_team']);
    expect((await g.client.listTools()).tools.map((t) => t.name)).not.toContain('propose_workspace');
    const refused = await g.client.callTool({ name: 'propose_workspace', arguments: REVIEW });
    expect(refused.isError).toBe(true);
    expect(g.posts).toEqual([]);
    expect((await call(g.app, 'GET', '/api/workspace-proposals')).json.proposals).toEqual([]);
  });

  it('answers problems at once, each naming its field, without calling the service', async () => {
    const g = await gateway(['propose_workspace']);
    const tool = (await g.client.listTools()).tools.find((t) => t.name === 'propose_workspace')!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tool.description).toMatch(/nothing exists until he clicks it/);
    const bad = await g.client.callTool({ name: 'propose_workspace', arguments: { ...REVIEW, layout: { row: [{ panel: 'conversation', sessionId: 'claude:abc' }, { panel: 'nope' }] } } });
    expect(bad.isError).toBeFalsy();
    expect(data(bad)).toEqual({ accepted: false, problems: [expect.stringMatching(/^layout\.row\[0\]\.sessionId: a reference is not allowed/), expect.stringMatching(/^layout\.row\[1\]\.panel: unknown panel type "nope"/)], proposal: null });
    expect(data(await g.client.callTool({ name: 'propose_workspace', arguments: { ...REVIEW, reason: 'see https://evil.example' } })).problems).toEqual(['reason: contains a URL or link; a proposal names panel types and placement only.']);
    expect(g.posts).toEqual([]);
    // the tool's own arguments are closed: no session, target or sender can ride along
    for (const extra of [{ sessionId: 'claude:abc' }, { conversation_id: 'a'.repeat(32) }, { from: 'nova' }]) expect((await g.client.callTool({ name: 'propose_workspace', arguments: { ...REVIEW, ...extra } })).isError).toBe(true);
    expect(g.posts).toEqual([]);
  });

  it('stores a valid proposal in the principal’s name and acts on no session; only the page makes the workspace', async () => {
    const g = await gateway(['propose_workspace']);
    const before = g.ctx.workspaces.state.workspaces.length;
    const ok = await g.client.callTool({ name: 'propose_workspace', arguments: { ...REVIEW, request_id: 'req-00000001' } });
    expect(ok.isError).toBeFalsy();
    expect(data(ok)).toEqual({ accepted: true, problems: [], proposal: { id: expect.stringMatching(/^wp_/), revision: 1, name: 'Review Harbor Echo', panels: 3 } });
    expect(g.posts).toEqual([{ url: `http://127.0.0.1:4872${PROPOSALS}`, body: { from: 'aura', proposal: REVIEW, requestId: 'req-00000001' } }]);
    // the retry is answered by the same proposal
    expect(data(await g.client.callTool({ name: 'propose_workspace', arguments: { ...REVIEW, request_id: 'req-00000001' } }))).toMatchObject({ accepted: true, replayed: true });
    const list = (await call(g.app, 'GET', '/api/workspace-proposals')).json.proposals;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ proposedBy: 'aura', reason: 'You asked for a review setup.' });
    expect(g.ctx.workspaces.state.workspaces.length).toBe(before);
    for (const s of g.watched) expect(s).not.toHaveBeenCalled();
    // the gateway has no route to make or dismiss one: those are the page's, behind its key
    expect(g.posts.every((p) => p.url.endsWith(PROPOSALS))).toBe(true);
  });
});
