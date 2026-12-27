import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Backend } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, TurnCap, turnCapFrom, DEFAULT_TURNS_PER_HOUR, type Registry } from '../mcp-gateway/security.js';
import { startGateway } from '../mcp-gateway/server.js';
import { answeringGatewayProof, tmpDir } from './helpers.js';

/**
 * The cap on turns Aura can start in one conversation (the cost loop in the PR #12 review): gateway side with a stand-in
 * backend. No real team or agent is reached.
 */

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const ROOM = 'a'.repeat(32), OTHER = 'c'.repeat(32), TEAM = 'b'.repeat(32);

async function gateway(id = 'aura', cap?: TurnCap, refuse?: () => number | undefined) {
  const root = tmpDir('aos-mcp-cap-'), file = path.join(root, 'clients.json'), keyFile = path.join(root, 'delivery.key');
  const token = 'aos_mcp_' + randomBytes(32).toString('base64url');
  const registry: Registry = { version: 1, clients: [{ id, tokenHash: hashToken(token), scopes: ['send_managed_message', 'send_message'], expiresAt: new Date(Date.now() + 3600_000).toISOString() }] };
  fs.writeFileSync(file, JSON.stringify(registry));
  fs.writeFileSync(keyFile, randomBytes(32).toString('base64url') + '\n');
  const posts: string[] = [];
  const backend = new Backend('http://127.0.0.1:4872', answeringGatewayProof(async (url, init) => {
    const status = refuse?.();
    if (status) return new Response('{}', { status, headers: { 'content-type': 'application/json' } });
    posts.push(String(url));
    const body = JSON.parse(String(init!.body)), managed = /managed\/([a-f0-9]{32})\/messages/.exec(String(url));
    const answer = managed ? { conversationId: managed[1], actionId: randomUUID(), delivery: 'pending' } : { teamId: body.teamId, roomId: ROOM, messageSeq: 7, recipients: ['kepler'] };
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  }, keyFile), 4000, keyFile);
  const g = await startGateway({ port: 0, credentials: new Credentials(file), backend, audit: () => undefined, ...(cap ? { turnCap: cap } : {}) });
  cleanup.push(g.close);
  const client = new Client({ name: 'cap-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  cleanup.push(() => client.close());
  const steer = (conversation_id: string, request_id?: string) => client.callTool({ name: 'send_managed_message', arguments: { conversation_id, text: 'Back to the stated task.', ...(request_id ? { request_id } : {}) } });
  const post = (args: Record<string, unknown> = {}) => client.callTool({ name: 'send_message', arguments: { team_id: TEAM, text: 'Hello team.', ...args } });
  return { posts, steer, post };
}
const failure = (result: Awaited<ReturnType<Client['callTool']>>) => result.isError ? JSON.parse((result.content as Array<{ text: string }>)[0]!.text).error : undefined;

describe('the cap on turns Aura starts in one conversation', () => {
  it('sends six in an hour, refuses the seventh without reaching the service, and leaves other conversations alone', async () => {
    // an explicit 6: the default (10) would meet the per-minute write limit first in a burst
    const g = await gateway('aura', new TurnCap(6));
    for (let i = 0; i < 6; i++) expect(failure(await g.steer(ROOM))).toBeUndefined();
    expect(g.posts).toHaveLength(6);
    expect(failure(await g.steer(ROOM))).toBe('TURN_CAP_REACHED');
    expect(g.posts).toHaveLength(6);
    expect(failure(await g.steer(OTHER))).toBeUndefined();
    expect(g.posts).toHaveLength(7);
  });
  it('counts a retry with the same request_id once, and still lets it through at the cap', async () => {
    const g = await gateway('aura', new TurnCap(6));
    expect(failure(await g.steer(ROOM, 'retry-1234'))).toBeUndefined();
    expect(failure(await g.steer(ROOM, 'retry-1234'))).toBeUndefined();
    for (let i = 0; i < 5; i++) expect(failure(await g.steer(ROOM))).toBeUndefined();
    expect(failure(await g.steer(ROOM))).toBe('TURN_CAP_REACHED');
    expect(failure(await g.steer(ROOM, 'retry-1234'))).toBeUndefined();
  });
  it('counts team messages that wake an agent, but a quiet post wakes none and still goes through at the cap', async () => {
    const g = await gateway('aura', new TurnCap(6));
    for (let i = 0; i < 6; i++) expect(failure(await g.post())).toBeUndefined();
    expect(failure(await g.post())).toBe('TURN_CAP_REACHED');
    expect(failure(await g.post({ to: ['kepler'] }))).toBe('TURN_CAP_REACHED');
    expect(failure(await g.post({ quiet: true }))).toBeUndefined();
    expect(failure(await g.post({ to: ['@nova', 'aura'] }))).toBeUndefined();
    expect(g.posts).toHaveLength(8);
  });
  it('does not apply to another principal', async () => {
    const g = await gateway('nova');
    for (let i = 0; i < 7; i++) expect(failure(await g.post())).toBeUndefined();
    expect(g.posts).toHaveLength(7);
  });
  it('does not spend the cap when the service definitely refused the message', async () => {
    let refuse = true;
    const g = await gateway('aura', undefined, () => refuse ? 404 : undefined);
    for (let i = 0; i < 7; i++) expect(failure(await g.steer(ROOM))).toBe('NOT_FOUND');
    refuse = false;
    expect(failure(await g.steer(ROOM))).toBeUndefined();
  });
  it('does spend it when the outcome is unknown, since a turn may have started', async () => {
    const g = await gateway('aura', new TurnCap(6), () => 500);
    for (let i = 0; i < 6; i++) expect(failure(await g.steer(ROOM))).toBe('BACKEND_UNAVAILABLE');
    expect(failure(await g.steer(ROOM))).toBe('TURN_CAP_REACHED');
  });
  it('opens again as each turn leaves the rolling hour', async () => {
    let now = 1_900_000_000_000;
    const g = await gateway('aura', new TurnCap(2, () => now));
    expect(failure(await g.steer(ROOM))).toBeUndefined();
    now += 1800_000;
    expect(failure(await g.steer(ROOM))).toBeUndefined();
    expect(failure(await g.steer(ROOM))).toBe('TURN_CAP_REACHED');
    now += 1800_000;
    expect(failure(await g.steer(ROOM))).toBeUndefined();
    expect(failure(await g.steer(ROOM))).toBe('TURN_CAP_REACHED');
  });
  it('reads its limit from the owner setting and keeps the default when that is unusable', () => {
    expect(DEFAULT_TURNS_PER_HOUR).toBe(10);
    expect(turnCapFrom(undefined).limit).toBe(10);
    expect(turnCapFrom('12').limit).toBe(12);
    for (const bad of ['', '0', '-1', '1.5', 'lots', '1001']) expect(turnCapFrom(bad).limit).toBe(10);
  });
  it('refuses rather than forgets when too many conversations are in the window', () => {
    const cap = new TurnCap(1, () => 1_900_000_000_000);
    for (let i = 0; i < 1024; i++) expect(cap.take(`c${i}`)).toBeDefined();
    expect(cap.take('one-more')).toBeUndefined();
    expect(cap.take('c0')).toBeUndefined();
  });
});
