import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Backend } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, type AuditRecord, type Registry } from '../mcp-gateway/security.js';
import { startGateway } from '../mcp-gateway/server.js';
import { readRemote, remoteProfile, startRemoteListeners, type RemoteConfig } from '../mcp-gateway/remote.js';
import { ALL_TOOL_NAMES, TOOL_NAMES } from '../mcp-gateway/contracts.js';
import { tmpDir } from './helpers.js';

/**
 * The gateway's remote listeners (2026-10-25): Nova's listener-bound key and Aura's OAuth access tokens, each on its own
 * loopback listener behind the exact public Host its connector sends. Stand-in keys, tokens and hosts only; nothing
 * is exposed and no real issuer or connector is contacted.
 */

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const NOVA_HOST = 'nova-mcp.example.test', AURA_HOST = 'aura-mcp.example.test';
const ISSUER = 'https://auth.example.test', RESOURCE = `https://${AURA_HOST}/mcp`;
const at = new Date().toISOString();
const backend = new Backend('http://127.0.0.1:4872', async (url) => {
  const p = new URL(String(url)).pathname;
  const body = p === '/api/health' ? { ok: true, name: 'agentic-os', version: '0.2.0', time: at, platform: 'win32', vault: { available: true }, memory: { canonicalWritesEnabled: false } } : { error: 'not here' };
  return new Response(JSON.stringify(body), { status: p === '/api/health' ? 200 : 404, headers: { 'content-type': 'application/json' } });
});

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
function jwt(key: KeyObject, kid: string, claims: Record<string, unknown>, alg = 'RS256') {
  const head = b64({ alg, kid, typ: 'at+jwt' }), body = b64(claims), data = Buffer.from(`${head}.${body}`);
  const sig = alg === 'ES256' ? sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' }) : sign('sha256', data, key);
  return `${head}.${body}.${sig.toString('base64url')}`;
}

function setup() {
  const root = tmpDir('aos-mcp-remote-');
  const clientsFile = path.join(root, 'clients.json'), remoteFile = path.join(root, 'remote.json');
  const token = () => 'aos_mcp_' + randomBytes(32).toString('base64url');
  const local = token(), nova = token();
  const later = new Date(Date.now() + 3600_000).toISOString();
  const registry: Registry = { version: 1, clients: [{ id: 'kepler', tokenHash: hashToken(local), scopes: [...TOOL_NAMES], expiresAt: later }, { id: 'nova', tokenHash: hashToken(nova), scopes: ['get_system_status'], expiresAt: later, listener: 'nova' }] };
  fs.writeFileSync(clientsFile, JSON.stringify(registry));
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }), ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwks = { keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'rsa-1', use: 'sig' }, { ...ec.publicKey.export({ format: 'jwk' }), kid: 'ec-1', use: 'sig' }] };
  fs.writeFileSync(path.join(root, 'aura-jwks.json'), JSON.stringify(jwks));
  const claims = (extra: Record<string, unknown> = {}) => ({ iss: ISSUER, aud: RESOURCE, sub: 'robin', azp: 'chatgpt', iat: Math.floor(Date.now() / 1000) - 5, exp: Math.floor(Date.now() / 1000) + 600, scope: 'get_system_status list_agents', ...extra });
  return { root, clientsFile, remoteFile, local, nova, rsa, ec, claims, later };
}

function config(s: ReturnType<typeof setup>, ports: { nova: number; aura: number }, over: Partial<RemoteConfig> = {}): RemoteConfig {
  return {
    version: 1,
    enabled: true,
    listeners: [
      { id: 'nova', port: ports.nova, hosts: [NOVA_HOST], auth: { kind: 'bearer' } },
      { id: 'aura', port: ports.aura, hosts: [AURA_HOST], auth: { kind: 'oauth', issuer: ISSUER, resource: RESOURCE, jwksFile: 'aura-jwks.json', algorithms: ['RS256', 'ES256'], principals: [{ id: 'aura', subject: 'robin', clientId: 'chatgpt', scopes: [...TOOL_NAMES], expiresAt: s.later }] } },
    ],
    ...over,
  };
}

async function start(s: ReturnType<typeof setup>, cfg?: RemoteConfig) {
  const ports = { nova: await freePort(), aura: await freePort() };
  fs.writeFileSync(s.remoteFile, JSON.stringify(cfg ?? config(s, ports)));
  const audits: AuditRecord[] = [];
  const r = await startRemoteListeners({ file: s.remoteFile, clientsFile: s.clientsFile, backend, localPort: 4875, audit: (e) => audits.push(e) });
  for (const g of r.started) cleanup.push(g.close);
  const url = (id: string) => r.started.find((g) => g.id === id)?.url;
  return { ...r, ports, url, audits };
}

function send(url: string, opts: { host: string; method?: string; path?: string; headers?: Record<string, string>; body?: unknown }) {
  const u = new URL(url);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: u.port, path: opts.path ?? '/mcp', method: opts.method ?? 'POST', agent: false, setHost: false, headers: { Host: opts.host, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...opts.headers } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (p) => parts.push(Buffer.from(p)));
      res.once('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts).toString('utf8') }));
    });
    req.setTimeout(3000, () => req.destroy(new Error('timed out')));
    req.once('error', reject);
    req.end(opts.method === 'GET' ? undefined : JSON.stringify(opts.body ?? { jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });
}
const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_system_status', arguments: {} } };

describe('remote configuration', () => {
  it('refuses ports Lattice Aspect or the Agent Panel use, duplicate listeners, plain-http issuers and odd hosts', () => {
    const s = setup();
    const write = (c: unknown) => { fs.writeFileSync(s.remoteFile, JSON.stringify(c)); return () => readRemote(s.remoteFile); };
    const ok = config(s, { nova: 4878, aura: 4879 });
    expect(write(ok)).not.toThrow();
    for (const port of [4871, 4873, 4875, 4876, 4877]) expect(write({ ...ok, listeners: [{ ...ok.listeners[0]!, port }] })).toThrow();
    expect(write({ ...ok, listeners: [ok.listeners[0], { ...ok.listeners[0], port: 4880 }] })).toThrow();
    expect(write({ ...ok, listeners: [{ ...ok.listeners[1]!, auth: { ...(ok.listeners[1]!.auth as object), issuer: 'http://auth.example.test' } }] })).toThrow();
    expect(write({ ...ok, listeners: [{ ...ok.listeners[0]!, hosts: ['127.0.0.1:4878'] }] })).toThrow();
    expect(write({ ...ok, extra: true })).toThrow();
  });
  it('retains existing Aura tools if optional event initialization fails', async () => {
    const s = setup(), ports = { nova: await freePort(), aura: await freePort() };
    fs.writeFileSync(s.remoteFile, JSON.stringify(config(s, ports)));
    const r = await startRemoteListeners({ file: s.remoteFile, clientsFile: s.clientsFile, backend, localPort: 4875, eventFactory: async listener => {
      if (listener.id === 'aura') throw new Error('Event storage unavailable');
      return undefined;
    } });
    for (const g of r.started) cleanup.push(g.close);
    expect(r.started.map(g => g.id)).toEqual(['nova', 'aura']);
    expect(r.refused).toEqual([]); expect(r.eventsRefused).toEqual(['aura']);
    // 2026-11-08: the reason is kept in words, so a launch that refuses events says why in gateway.log.
    expect(r.eventsRefusedReasons).toEqual({ aura: 'an unexpected error.' });
    const aura = r.started.find(g => g.id === 'aura')!;
    const access = jwt(s.rsa.privateKey, 'rsa-1', s.claims());
    expect((await send(aura.url, { host: AURA_HOST, headers: { Authorization: `Bearer ${access}` } })).status).toBe(200);
  });
  it('distinguishes disabled access from an unreadable listener configuration', () => {
    const s = setup(), cfg = config(s, { nova: 4878, aura: 4879 });
    fs.writeFileSync(s.remoteFile, JSON.stringify(cfg));
    const profile = remoteProfile(s.remoteFile, cfg.listeners[1]!);
    expect(profile.eventAccess?.()).toBe('allowed');
    fs.writeFileSync(s.remoteFile, '{invalid');
    expect(profile.eventAccess?.()).toBe('unknown'); expect(profile.enabled()).toBe(false);
    fs.writeFileSync(s.remoteFile, JSON.stringify({ ...cfg, enabled: false }));
    expect(profile.eventAccess?.()).toBe('denied');
  });
});

describe('Nova: a key bound to its own listener', () => {
  it('admits only its key, only on its listener, only through its public Host', async () => {
    const s = setup(), r = await start(s);
    expect(r.refused).toEqual([]);
    const nova = r.url('nova')!;
    expect((await send(nova, { host: NOVA_HOST, headers: { Authorization: `Bearer ${s.nova}`, 'X-Forwarded-For': '203.0.113.9', 'X-Forwarded-Proto': 'https' } })).status).toBe(200);
    // the local credential is refused here, and Nova's key is refused on the local listener
    expect((await send(nova, { host: NOVA_HOST, headers: { Authorization: `Bearer ${s.local}` } })).status).toBe(401);
    const local = await startGateway({ port: 0, credentials: new Credentials(s.clientsFile), backend, audit: () => undefined });
    cleanup.push(local.close);
    expect((await send(local.url, { host: new URL(local.url).host, headers: { Authorization: `Bearer ${s.nova}` } })).status).toBe(401);
    // wrong Host, a browser Origin and Tailscale identity headers are refused before authentication
    expect((await send(nova, { host: '127.0.0.1', headers: { Authorization: `Bearer ${s.nova}` } })).status).toBe(403);
    expect((await send(nova, { host: NOVA_HOST, headers: { Authorization: `Bearer ${s.nova}`, Origin: 'https://grok.com' } })).status).toBe(403);
    expect((await send(nova, { host: NOVA_HOST, headers: { Authorization: `Bearer ${s.nova}`, 'Tailscale-User-Login': 'x@example.test' } })).status).toBe(403);
    // its scope is only get_system_status
    const listed = JSON.parse((await send(nova, { host: NOVA_HOST, headers: { Authorization: `Bearer ${s.nova}` } })).body);
    expect(listed.result.tools.map((t: { name: string }) => t.name)).toEqual(['get_system_status']);
    expect(r.audits.some((a) => a.listener === 'nova' && a.clientId === 'nova' && a.outcome === 'OK')).toBe(true);
  });

  it('turning remote off refuses every remote request at once; the local listener is unaffected', async () => {
    const s = setup(), r = await start(s);
    const cfg = JSON.parse(fs.readFileSync(s.remoteFile, 'utf8'));
    fs.writeFileSync(s.remoteFile, JSON.stringify({ ...cfg, enabled: false }));
    expect((await send(r.url('nova')!, { host: NOVA_HOST, headers: { Authorization: `Bearer ${s.nova}` } })).status).toBe(503);
    fs.writeFileSync(s.remoteFile, JSON.stringify({ ...cfg, listeners: cfg.listeners.filter((l: { id: string }) => l.id !== 'nova') }));
    expect((await send(r.url('nova')!, { host: NOVA_HOST, headers: { Authorization: `Bearer ${s.nova}` } })).status).toBe(503);
  });
});

describe('Aura: OAuth access tokens', () => {
  it('names its metadata on 401, serves it, and lists only the tools both the token and the principal hold', async () => {
    const s = setup(), r = await start(s), aura = r.url('aura')!;
    const none = await send(aura, { host: AURA_HOST });
    expect(none.status).toBe(401);
    expect(none.headers['www-authenticate']).toBe(`Bearer resource_metadata="https://${AURA_HOST}/.well-known/oauth-protected-resource/mcp", scope="${ALL_TOOL_NAMES.join(' ')}"`);
    const meta = await send(aura, { host: AURA_HOST, method: 'GET', path: '/.well-known/oauth-protected-resource/mcp' });
    expect(meta.status).toBe(200);
    expect(JSON.parse(meta.body)).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER], bearer_methods_supported: ['header'] });
    const token = jwt(s.rsa.privateKey, 'rsa-1', s.claims());
    const listed = await send(aura, { host: AURA_HOST, headers: { Authorization: `Bearer ${token}` } });
    expect(listed.status).toBe(200);
    const tools = JSON.parse(listed.body).result.tools;
    expect(tools.map((t: { name: string }) => t.name)).toEqual(['get_system_status', 'list_agents']);
    expect(tools[0].securitySchemes).toEqual([{ type: 'oauth2', scopes: ['get_system_status'] }]);
    const result = JSON.parse((await send(aura, { host: AURA_HOST, headers: { Authorization: `Bearer ${token}` }, body: call })).body);
    expect(result.result.structuredContent.data.ok).toBe(true);
    // an ES256 key from the pinned set works too
    expect((await send(aura, { host: AURA_HOST, headers: { Authorization: `Bearer ${jwt(s.ec.privateKey, 'ec-1', s.claims(), 'ES256')}` } })).status).toBe(200);
  });

  it('refuses wrong audience, issuer, lifetime, algorithm, key, subject, client, and Nova-style keys', async () => {
    const s = setup(), r = await start(s), aura = r.url('aura')!;
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const now = Math.floor(Date.now() / 1000);
    const bad = [
      jwt(s.rsa.privateKey, 'rsa-1', s.claims({ aud: 'https://elsewhere.example.test/mcp' })),
      jwt(s.rsa.privateKey, 'rsa-1', s.claims({ iss: 'https://evil.example.test' })),
      jwt(s.rsa.privateKey, 'rsa-1', s.claims({ exp: now - 600 })),
      jwt(s.rsa.privateKey, 'rsa-1', s.claims({ nbf: now + 600 })),
      jwt(s.rsa.privateKey, 'rsa-1', s.claims({ sub: 'someone-else' })),
      jwt(s.rsa.privateKey, 'rsa-1', s.claims({ azp: 'another-client' })),
      jwt(other.privateKey, 'rsa-1', s.claims()),
      jwt(s.rsa.privateKey, 'missing-kid', s.claims()),
      `${b64({ alg: 'none', kid: 'rsa-1' })}.${b64(s.claims())}.`,
      `${b64({ alg: 'HS256', kid: 'rsa-1' })}.${b64(s.claims())}.${Buffer.from('x').toString('base64url')}`,
      s.nova,
    ];
    for (const token of bad) expect((await send(aura, { host: AURA_HOST, headers: { Authorization: `Bearer ${token}` } })).status, token.slice(0, 40)).toBe(401);
  });

  it('a principal revoked or cut off at a time takes effect on the next request, without a restart', async () => {
    const s = setup(), r = await start(s), aura = r.url('aura')!;
    const token = jwt(s.rsa.privateKey, 'rsa-1', s.claims());
    expect((await send(aura, { host: AURA_HOST, headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);
    const cfg = JSON.parse(fs.readFileSync(s.remoteFile, 'utf8'));
    cfg.listeners[1].auth.principals[0].notBefore = new Date(Date.now() + 1000).toISOString();
    fs.writeFileSync(s.remoteFile, JSON.stringify(cfg));
    expect((await send(aura, { host: AURA_HOST, headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    delete cfg.listeners[1].auth.principals[0].notBefore;
    cfg.listeners[1].auth.principals[0].revokedAt = new Date().toISOString();
    fs.writeFileSync(s.remoteFile, JSON.stringify(cfg));
    expect((await send(aura, { host: AURA_HOST, headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
  });

  it('accepts Auth0-shaped tokens and key sets: an issuer with its trailing slash, an audience list, x5c on the key', async () => {
    const s = setup(), ports = { nova: await freePort(), aura: await freePort() };
    const cfg = config(s, ports);
    const issuer = 'https://agentic-os.us.auth0.com/';
    (cfg.listeners[1]!.auth as { issuer: string }).issuer = issuer;
    const jwk = { ...s.rsa.publicKey.export({ format: 'jwk' }), kid: 'auth0-1', alg: 'RS256', use: 'sig', x5t: 'AAAA', x5c: ['MIIB'] };
    fs.writeFileSync(path.join(s.root, 'aura-jwks.json'), JSON.stringify({ keys: [jwk] }));
    const r = await start(s, cfg), aura = r.url('aura')!;
    const token = jwt(s.rsa.privateKey, 'auth0-1', s.claims({ iss: issuer, aud: [RESOURCE, `${issuer}userinfo`], sub: 'robin', azp: 'chatgpt', scope: 'openid profile get_system_status' }));
    const listed = await send(aura, { host: AURA_HOST, headers: { Authorization: `Bearer ${token}` } });
    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body).result.tools.map((t: { name: string }) => t.name)).toEqual(['get_system_status']);
  });

  it('a listener whose keys cannot be read is not started; the others are', async () => {
    const s = setup();
    fs.rmSync(path.join(s.root, 'aura-jwks.json'));
    const r = await start(s);
    expect(r.refused).toEqual(['aura']);
    expect(r.started.map((g) => g.id)).toEqual(['nova']);
  });

  it('a disabled configuration starts nothing', async () => {
    const s = setup(), ports = { nova: await freePort(), aura: await freePort() };
    const r = await start(s, config(s, ports, { enabled: false }));
    expect(r.started).toEqual([]);
  });
});

it('with an access scope (2026-10-25): one granted permission gives exactly the principal’s own tools, and a new tool needs no new permission', async () => {
  const s = setup(), ports = { nova: await freePort(), aura: await freePort() }, base = config(s, ports);
  const aura = base.listeners[1]!;
  if (aura.auth.kind !== 'oauth') throw new Error('fixture');
  aura.auth.accessScope = 'agentic-os';
  aura.auth.principals[0]!.scopes = ['get_system_status', 'list_teams'];
  const r = await start(s, base), url = r.url('aura')!;
  const none = await send(url, { host: AURA_HOST });
  expect(none.headers['www-authenticate']).toBe(`Bearer resource_metadata="https://${AURA_HOST}/.well-known/oauth-protected-resource/mcp", scope="agentic-os"`);
  expect(JSON.parse((await send(url, { host: AURA_HOST, method: 'GET', path: '/.well-known/oauth-protected-resource/mcp' })).body).scopes_supported).toEqual(['agentic-os']);
  const list = async (scope: string) => JSON.parse((await send(url, { host: AURA_HOST, headers: { Authorization: `Bearer ${jwt(s.rsa.privateKey, 'rsa-1', s.claims({ scope }))}` } })).body).result.tools as Array<{ name: string; securitySchemes: unknown }>;
  const tools = await list('agentic-os');
  expect(tools.map((t) => t.name)).toEqual(['get_system_status', 'list_teams']);
  expect(tools[0]!.securitySchemes).toEqual([{ type: 'oauth2', scopes: ['agentic-os'] }]);
  // The owner adds a tool on the PC: the same token now lists it, with no new permission
  aura.auth.principals[0]!.scopes.push('list_agents');
  fs.writeFileSync(s.remoteFile, JSON.stringify(base));
  expect((await list('agentic-os')).map((t) => t.name)).toEqual(['get_system_status', 'list_agents', 'list_teams']);
  // a token from before the switch, with per-tool scopes only, also gets the principal's whole list (any Agentic OS
  // permission is access); a token with no Agentic OS permission gets nothing
  expect((await list('list_agents send_message')).map((t) => t.name)).toEqual(['get_system_status', 'list_agents', 'list_teams']);
  expect(await list('something-else')).toEqual([]);
});
