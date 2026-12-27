import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import { DOCS_CHECKED, EVIDENCE_FILES, GATEWAY_ENDPOINT, GATEWAY_TOOLS, NO_EVIDENCE, OWNER_STEPS, READINESS_DOC, defaultMcpDir, mcpReadiness as build, readMcpEvidence } from '../platform/mcp-readiness.js';

/** The static model: a gateway folder with neither remote.json nor a log. The real folder is never read by these tests. */
const mcpReadiness = (opts: Parameters<typeof build>[0] = {}) => build({ evidence: NO_EVIDENCE, ...opts });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = path.join(root, 'server', 'platform', 'mcp-readiness.ts');
const doc = path.join(root, ...READINESS_DOC.split('/'));
// The gateway is Odyssey's and may be absent from a checkout; the checks against it skip then.
const gateway = path.join(root, 'server', 'mcp-gateway');
const contracts = path.join(gateway, 'contracts.ts');

/** Every string in a value, keys included, so nothing a panel could show escapes the checks. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) { out.push(key); strings(item, out); }
  return out;
}

const requirements = () => mcpReadiness().agents.flatMap(a => a.requirements.map(r => ({ agent: a.callsign, ...r })));

const leaks: Array<[string, RegExp]> = [
  ['a tailnet name', /\.ts\.net\b|\btail[0-9a-f]{4,}\b/i],
  // Ends the name: an id such as aura.local-bounds is not a host.
  ['a private host name', /\b[a-z0-9-]+\.(?:local|lan|internal|home|corp)(?![\w-])/i],
  ['an address or login', /\S@\S/],
  ['a gateway token', /aos_mcp_[A-Za-z0-9_-]/],
  ['a bearer value', /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/],
  ['an API key', /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\b(?:ghp|gho|ghs|github_pat|xox[abprs])_[A-Za-z0-9_]{8,}/],
  ['a JWT', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['a drive path', /\b[A-Za-z]:[\\/]/],
  ['a UNC path', /\\\\[^\\\s]+\\/],
  ['a home path', /(?:^|[\s"'(])(?:~[\\/]|\/(?:Users|home|root)\/)/],
  ['a user-folder variable', /%(?:USERPROFILE|LOCALAPPDATA|APPDATA|HOMEPATH)%|\$env:/i],
];
// A long run with both digits and lower-case letters reads as a token or a hash, never as prose.
const opaque = /(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])[A-Za-z0-9_-]{24,}/;

/** What each done item's cited gateway files must still contain for the claim to stand. */
const proof: Record<string, Array<[file: string, marker: string]>> = {
  'read-only-tools': [['contracts.ts', 'export const TOOL_NAMES'], ['server.ts', 'readOnlyHint: true']],
  'scoped-credentials': [['security.ts', 'timingSafeEqual'], ['security.ts', 'revokedAt'], ['security.ts', 'scopes.includes(scope)'], ['clients.ts', 'hashToken(token)']],
  'fixed-backend': [['backend.ts', 'export const ENDPOINTS'], ['backend.ts', "redirect: 'error'"]],
  'untrusted-text': [['tools.ts', 'untrusted_backend_data'], ['tools.ts', 'redactSecrets']],
  'local-bounds': [['server.ts', 'MAX_BODY = 16 * 1024'], ['server.ts', '64 * 1024'], ['server.ts', '`client:${clientId}`, 60'], ['server.ts', '(activeClients.get(clientId) ?? 0) >= 2'], ['security.ts', 'export interface AuditRecord']],
  // remote mode (2026-10-25)
  'remote-profile': [['remote.ts', 'export async function startRemoteListeners'], ['server.ts', 'REMOTE_OFF']],
  'standin-tests': [['remote.ts', 'export function readRemote'], ['oauth.ts', 'notBefore']],
  'oauth-resource': [['oauth.ts', 'audiences.includes(config.resource)'], ['server.ts', 'METADATA_PATHS']],
  'listener-key': [['security.ts', 'client.listener !== this.listener'], ['clients.ts', 'listenerId.parse']],
};

describe('remote MCP readiness (disconnected)', () => {
  it('never claims connectivity without evidence', () => {
    const model = mcpReadiness();
    expect(model.gateway).toMatchObject({ kind: 'separate-process', state: 'not-probed', endpoint: GATEWAY_ENDPOINT, tools: [...GATEWAY_TOOLS] });
    expect(new URL(model.gateway.endpoint).hostname).toBe('127.0.0.1');
    expect(model.remote.enabled).toBe(false);
    expect(model.agents.map(a => [a.callsign, a.state])).toEqual([['aura', 'not-connected'], ['nova', 'not-connected']]);
    for (const text of strings(model)) expect(text).not.toMatch(/\b(?:is|are|now)\s+(?:connected|online|live|reachable|enabled)\b/i);
    // Done is only code in this checkout (remote mode included since 2026-10-25): no tunnel, ingress, plugin or connector exists.
    for (const r of requirements().filter(r => r.status === 'done')) expect(`${r.label} ${r.detail}`, r.id).not.toMatch(/tunnel|ingress|plugin|connector/i);
  });

  it('reaches no port or provider, and reads files only through readMcpEvidence', () => {
    const text = fs.readFileSync(source, 'utf8');
    const imports = [...text.matchAll(/^import\s+(type\s+)?[^;]*?from\s+'([^']+)';/gm)].map(m => [Boolean(m[1]), m[2]]);
    // shared/platform.ts is data only; since 2026-11-26 its CREW gives the assistants' names (the wording made generic)
    expect(imports).toEqual([[false, 'node:fs'], [false, 'node:os'], [false, 'node:path'], [false, '../../shared/platform.js']]);
    expect(text).not.toMatch(/\bimport\s*\(|\brequire\s*\(|\bfetch\s*\(|node:(?:net|http|https|child_process)/);
    const fetch = vi.spyOn(globalThis, 'fetch');
    try { mcpReadiness(); expect(fetch).not.toHaveBeenCalled(); } finally { fetch.mockRestore(); }
  });

  it('stamps the given time and hands out a fresh copy each call', () => {
    const first = mcpReadiness({ now: () => Date.parse('2026-10-24T12:00:00.000Z') });
    expect(first.checkedAt).toBe('2026-10-24T12:00:00.000Z');
    first.gateway.tools.pop(); first.agents[0]!.requirements.length = 0; first.notes.push('changed');
    const next = mcpReadiness();
    expect(next.gateway.tools).toEqual([...GATEWAY_TOOLS]);
    expect(next.agents[0]!.requirements.length).toBeGreaterThan(0);
    expect(next.notes).not.toContain('changed');
    expect(next.notes.some(n => n.includes(DOCS_CHECKED))).toBe(true);
  });

  it('gives every requirement a unique id that names its agent', () => {
    const all = requirements();
    expect(new Set(all.map(r => r.id)).size).toBe(all.length);
    for (const r of all) expect(r.id).toMatch(new RegExp(`^${r.agent}\\.[a-z][a-z0-9-]*$`));
    for (const agent of ['aura', 'nova']) for (const status of ['done', 'open', 'needs-owner-approval']) expect(all.some(r => r.agent === agent && r.status === status), `${agent} ${status}`).toBe(true);
  });

  it.skip('names Robin’s step on every approval item, uses every step, and matches the doc', () => {
    const steps = new Map<number, string>(OWNER_STEPS.map(s => [s.step, s.label]));
    const used = new Set<number>();
    for (const r of requirements()) {
      const step = /^Owner step (\d+): \S/.exec(r.detail);
      if (r.status !== 'needs-owner-approval') { expect(r.detail, r.id).not.toMatch(/Owner step/); continue; }
      expect(step, r.id).not.toBeNull();
      expect(steps.has(Number(step![1])), r.id).toBe(true);
      used.add(Number(step![1]));
    }
    expect([...used].sort((a, b) => a - b)).toEqual([...steps.keys()]);
    const text = fs.readFileSync(doc, 'utf8');
    for (const [n, label] of steps) expect(text, `section 8, step ${n}`).toContain(`Owner step ${n}. ${label}.`);
    expect(text).toContain(DOCS_CHECKED);
    expect(mcpReadiness().notes.some(n => n.includes(READINESS_DOC))).toBe(true);
  });

  it('keeps every exposure, client and credential change behind Robin', () => {
    const gate = (agent: string, pattern: RegExp) => requirements().some(r => r.agent === agent && r.status === 'needs-owner-approval' && pattern.test(`${r.label} ${r.detail}`));
    for (const pattern of [/rule 6/, /entitlement|allows a custom MCP server/i, /OAuth/, /tunnel/i, /principal/i, /plugin/i]) expect(gate('aura', pattern), `aura ${pattern}`).toBe(true);
    for (const pattern of [/rule 6/, /allows a custom MCP server/i, /ingress/i, /credential/i, /connector/i, /Route traffic through this computer/]) expect(gate('nova', pattern), `nova ${pattern}`).toBe(true);
  });

  it('holds no private host names, tokens or absolute user paths', () => {
    for (const text of strings(mcpReadiness())) {
      for (const [what, pattern] of leaks) expect(text, `${what} in: ${text}`).not.toMatch(pattern);
      expect(text, `an opaque value in: ${text}`).not.toMatch(opaque);
      for (const ip of text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) expect(ip, text).toBe('127.0.0.1');
      for (const url of text.match(/\bhttps?:\/\/[^\s'"),]+/g) ?? []) expect(new URL(url).hostname, text).toBe('127.0.0.1');
    }
    // The source's comments are not shown, but they are shared: they hold no private path, host or token either.
    const code = fs.readFileSync(source, 'utf8');
    for (const [what, pattern] of leaks) expect(code, what).not.toMatch(pattern);
  });

  it('names no crew member with its remote agents off, in the lists or the words around them', () => {
    const model = mcpReadiness({ agents: false });
    expect(model.agents).toEqual([]);
    expect(model.gateway).not.toHaveProperty('owner');
    for (const text of strings(model)) expect(text).not.toMatch(/\b(?:aura|orion|nova|polaris|kepler|odyssey)\b/i);
    expect(model.gateway.tools).toEqual([...GATEWAY_TOOLS]);
    expect(mcpReadiness().gateway.owner).toMatch(/Odyssey/);
  });

  it('keeps its strings short enough for a panel', () => {
    const model = mcpReadiness();
    for (const r of requirements()) { expect(r.label.length, r.id).toBeLessThanOrEqual(60); expect(r.detail.length, r.id).toBeLessThanOrEqual(180); }
    for (const text of [model.gateway.owner ?? '', model.gateway.detail, model.remote.detail, ...model.agents.map(a => a.transport), ...model.notes]) expect(text.length, text).toBeLessThanOrEqual(180);
  });

  it.skipIf(!fs.existsSync(contracts))('lists the same tools as the gateway’s contracts', () => {
    const list = /export const TOOL_NAMES = \[([^\]]*)\] as const;/.exec(fs.readFileSync(contracts, 'utf8'));
    expect(list, 'TOOL_NAMES in server/mcp-gateway/contracts.ts').not.toBeNull();
    expect([...list![1]!.matchAll(/'([a-z_]+)'/g)].map(m => m[1])).toEqual([...GATEWAY_TOOLS]);
  });

  it.skipIf(!fs.existsSync(gateway))('claims done only where the cited gateway source still shows it', () => {
    const done = requirements().filter(r => r.status === 'done');
    expect(done.length).toBeGreaterThan(0);
    for (const r of done) {
      const key = r.id.slice(r.id.indexOf('.') + 1);
      const files = /\(([a-z-]+\.ts(?:, [a-z-]+\.ts)*); tested\)\.?$/.exec(r.detail)?.[1]?.split(', ');
      expect(files, `${r.id} cites its files`).toBeDefined();
      expect(proof[key], `${r.id} has proof markers`).toBeDefined();
      for (const file of files!) expect(fs.existsSync(path.join(gateway, file)), `${r.id}: ${file}`).toBe(true);
      for (const [file, marker] of proof[key]!) {
        expect(files, `${r.id} cites ${file}`).toContain(file);
        expect(fs.readFileSync(path.join(gateway, file), 'utf8'), `${r.id}: ${marker}`).toContain(marker);
      }
    }
  });
});

/** A stand-in gateway folder: remote.json, a log, and the files that must never be opened (registry, tokens, keys). */
function gatewayFolder(o: { remote?: unknown; log?: string[]; previous?: string[] } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-mcp-ev-'));
  if (o.remote !== undefined) fs.writeFileSync(path.join(dir, 'remote.json'), typeof o.remote === 'string' ? o.remote : JSON.stringify(o.remote));
  if (o.log) fs.writeFileSync(path.join(dir, 'gateway.log'), o.log.join('\r\n') + '\r\n');
  if (o.previous) fs.writeFileSync(path.join(dir, 'gateway.previous.log'), o.previous.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'clients.json'), '{"clients":[{"id":"nova","hash":"stand-in"}]}');
  fs.writeFileSync(path.join(dir, 'nova.token'), 'stand-in-token');
  fs.writeFileSync(path.join(dir, 'aura-jwks.json'), '{"keys":[]}');
  return dir;
}

const BOTH = { version: 1, enabled: true, listeners: [
  { id: 'nova', port: 4878, hosts: ['nova-mcp.example.com'], auth: { kind: 'bearer' } },
  { id: 'aura', port: 4879, hosts: ['aura-mcp.example.com'], auth: { kind: 'oauth', issuer: 'https://issuer.example.com/', resource: 'https://aura-mcp.example.com/mcp', jwksFile: 'aura-jwks.json', algorithms: ['RS256'], principals: [] } },
] };
const audit = (at: string, clientId: string | null, listener: string | undefined, action: string, outcome: string) => JSON.stringify({ at, clientId, action, outcome, durationMs: 3, ...(listener ? { listener } : {}) });
const START = [
  'Agentic OS read-only MCP listening at http://127.0.0.1:4875/mcp',
  'Remote listener nova listening at http://127.0.0.1:4878/mcp',
  'Remote listener aura listening at http://127.0.0.1:4879/mcp',
];

describe('remote MCP readiness from the gateway’s files (2026-11-05)', () => {
  it('reads only remote.json and the gateway log, never the registry, a token or a key file', () => {
    const dir = gatewayFolder({ remote: BOTH, log: [...START, audit('2026-11-04T10:00:00.000Z', 'nova', 'nova', 'tools/list', 'OK')] });
    const opened: string[] = [];
    let ev;
    const read = vi.spyOn(fs, 'readFileSync'), open = vi.spyOn(fs, 'openSync'), stat = vi.spyOn(fs, 'statSync');
    try {
      ev = readMcpEvidence(dir);
      for (const call of [...read.mock.calls, ...open.mock.calls, ...stat.mock.calls]) opened.push(path.basename(String(call[0])));
    } finally { read.mockRestore(); open.mockRestore(); stat.mockRestore(); }
    expect(opened.length).toBeGreaterThan(0);
    for (const name of opened) expect(EVIDENCE_FILES as readonly string[], name).toContain(name);
    expect(ev!.remote?.listeners).toEqual([{ id: 'nova', port: 4878, auth: 'bearer' }, { id: 'aura', port: 4879, auth: 'oauth' }]);
  });

  it('says not connected with no remote.json, or with its listeners off', () => {
    const none = build({ evidence: readMcpEvidence(gatewayFolder()) });
    expect(none.agents.map((a) => a.state)).toEqual(['not-connected', 'not-connected']);
    expect(none.remote.enabled).toBe(false);
    const off = build({ evidence: readMcpEvidence(gatewayFolder({ remote: { ...BOTH, enabled: false }, log: [...START, audit('2026-11-04T10:00:00.000Z', 'nova', 'nova', 'tools/list', 'OK')] })) });
    expect(off.agents.map((a) => a.state)).toEqual(['not-connected', 'not-connected']);
    expect(off.remote).toMatchObject({ enabled: false, detail: expect.stringMatching(/off/) });
    // a file that does not parse is no evidence, never a guess
    expect(build({ evidence: readMcpEvidence(gatewayFolder({ remote: '{ not json' })) }).agents.every((a) => a.state === 'not-connected')).toBe(true);
  });

  it('says listener ready when the listener is on but the log holds no call of its own', () => {
    const ev = readMcpEvidence(gatewayFolder({ remote: BOTH, log: [...START, audit('2026-11-04T10:00:00.000Z', null, 'nova', 'initialize', 'UNAUTHORIZED')] }));
    const nova = build({ evidence: ev }).agents.find((a) => a.callsign === 'nova')!;
    expect(nova).toMatchObject({ state: 'listener-ready', listener: { port: 4878, auth: 'bearer', started: true } });
    expect(nova.lastCall).toBeUndefined();
    const req = Object.fromEntries(nova.requirements.map((r) => [r.id, r.status]));
    expect(req['nova.approval']).toBe('done');
    expect(req['nova.connector']).toBe('needs-owner-approval');
  });

  it('says called from the newest call of its own, across the previous and current logs, and marks the steps that call shows', () => {
    const dir = gatewayFolder({
      remote: BOTH,
      previous: [...START, audit('2026-10-25T03:41:19.254Z', 'nova', 'nova', 'send_message', 'OK'), audit('2026-10-25T04:00:00.000Z', 'aura', 'aura', 'tools/list', 'OK')],
      log: ['Agentic OS read-only MCP listening at http://127.0.0.1:4875/mcp', 'Remote listener nova listening at http://127.0.0.1:4878/mcp', 'Remote listener aura refused: check its keys, principals, credentials and port.', audit('2026-11-03T09:00:00.000Z', 'kepler', undefined, 'tools/list', 'OK'), audit('2026-11-04T08:00:00.000Z', 'nova', 'nova', 'tools/call', 'RATE_LIMITED')],
    });
    const model = build({ evidence: readMcpEvidence(dir) });
    const [aura, nova] = model.agents;
    expect(nova).toMatchObject({ state: 'called', listener: { started: true }, lastCall: { at: '2026-11-04T08:00:00.000Z', action: 'tools/call', outcome: 'RATE_LIMITED' } });
    expect(aura).toMatchObject({ state: 'called', listener: { port: 4879, auth: 'oauth', started: false }, lastCall: { at: '2026-10-25T04:00:00.000Z' } });
    const status = (a: typeof nova, key: string) => a!.requirements.find((r) => r.id === `${a!.callsign}.${key}`)!.status;
    for (const key of ['approval', 'entitlement', 'auth-mode', 'public-ingress', 'principal', 'connector']) expect(status(nova, key), key).toBe('done');
    for (const key of ['local-paths', 'live-acceptance']) expect(status(nova, key), key).toBe('needs-owner-approval');
    for (const key of ['ingress-trust', 'source-limit']) expect(status(nova, key), key).toBe('open');
    for (const key of ['approval', 'entitlement', 'authorization-server', 'platform-tunnel', 'principal', 'tunnel-client', 'plugin']) expect(status(aura, key), key).toBe('done');
    expect(status(aura, 'live-acceptance')).toBe('needs-owner-approval');
    expect(model.remote).toMatchObject({ enabled: true, detail: expect.stringContaining('turn 2 remote connections on') });
    // what the files gave stays free of host names, paths and tokens
    for (const text of strings(model)) {
      for (const [what, pattern] of leaks) expect(text, `${what} in: ${text}`).not.toMatch(pattern);
      expect(text).not.toMatch(/example\.com|stand-in-token/);
    }
  });

  it('names no crew member with its remote agents off, even with evidence', () => {
    const model = build({ agents: false, evidence: readMcpEvidence(gatewayFolder({ remote: BOTH, log: [...START, audit('2026-11-04T10:00:00.000Z', 'nova', 'nova', 'tools/list', 'OK')] })) });
    expect(model.agents).toEqual([]);
    for (const text of strings(model)) expect(text).not.toMatch(/\b(?:aura|orion|nova|polaris|kepler|odyssey)\b/i);
  });

  it('finds the gateway folder beside the files the service was told of, else under LocalAppData', () => {
    const named = path.join(os.tmpdir(), 'mcp-private', 'remote.json');
    expect(defaultMcpDir({ AOS_MCP_REMOTE_FILE: named })).toBe(path.dirname(named));
    expect(defaultMcpDir({ LOCALAPPDATA: path.join(os.tmpdir(), 'la') })).toBe(path.join(os.tmpdir(), 'la', 'Agentic OS MCP'));
  });
});
