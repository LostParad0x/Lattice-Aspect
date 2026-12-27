import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASSISTANT_SCOPES, lapseWords, scopeListWords } from '../../shared/connections.js';
import { ALL_TOOL_NAMES } from '../mcp-gateway/contracts.js';
import { defaultPlaces } from '../platform/agent-detect.js';
import { LEVEL_NOTE, clientIdFor, type IssueFn } from '../connections/assistants.js';
import { call, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';

/**
 * Assistants in Connections (upgrade plan 4b.3, 2026-11-10), on stand-ins only: a stand-in gateway status file, a stand-in
 * credentials folder and a stand-in issue function. No real registry, key or gateway is touched.
 */
const ORIGIN = 'http://127.0.0.1:4871';
const HOUR = 3_600_000, DAY = 24 * HOUR;
/** Every token the stand-in issues starts with this, so a search for it finds any copy of any of them. */
const FIXTURE = 'aos_mcp_FIXTURExTOKENxFIXTURE';

function setup() {
  const machine = tmpDir('aos-assist-'), registryDir = path.join(machine, 'mcp'), statusFile = path.join(machine, 'gateway-status.json');
  fs.mkdirSync(registryDir, { recursive: true });
  const now = Date.now(), at = new Date(now).toISOString();
  fs.writeFileSync(statusFile, JSON.stringify({ version: 1, writtenAt: at, startedAt: at, pid: 1, port: 4875, contracts: 'a'.repeat(16), codeChanged: false, clients: [
    { id: 'nova', expiresAt: new Date(now + 3 * DAY).toISOString(), scopes: ['get_system_status', 'send_message'] },
    { id: 'orion', expiresAt: new Date(now + 20 * DAY).toISOString() },
  ] }));
  const registryFile = path.join(registryDir, 'clients.json');
  const h = testApp({ ownerName: 'Robin', health: { gatewayStatusFile: statusFile, places: () => ({ ...defaultPlaces({}), registryFile, gatewayPort: 4875 }) } });
  const calls: Array<Parameters<IssueFn>[1]> = [];
  let n = 0;
  h.ctx.assistants.issueFn = (file, input) => {
    expect(file).toBe(registryFile);
    calls.push(structuredClone(input));
    if (input.action !== 'revoke') fs.writeFileSync(input.tokenFile, `${FIXTURE}${++n}\n`, { flag: 'wx' });
  };
  const page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  return { ...h, machine, registryDir, statusFile, calls, page };
}

/** Every text file under a folder, for the search that a token appears nowhere. */
function texts(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...texts(p)); else if (e.isFile() && fs.statSync(p).size < 4 * 1024 * 1024) out.push(fs.readFileSync(p, 'utf8'));
  }
  return out;
}

afterEach(() => vi.restoreAllMocks());

describe('the scopes in plain words', () => {
  it('names every gateway tool once, and says a list of them by group', () => {
    expect(ASSISTANT_SCOPES.map((s) => s.scope).sort()).toEqual([...ALL_TOOL_NAMES].sort());
    expect(ASSISTANT_SCOPES.filter((s) => !s.risky).every((s) => s.group === 'Read the state')).toBe(true);
    expect(scopeListWords(['send_message', 'get_system_status', 'made_up'])).toEqual(['Read the state: whether Lattice Aspect is up, and its health list', expect.stringMatching(/^Send to team conversations: post into a team's conversation/), 'Other: made_up']);
    expect(clientIdFor('Kepler 2')).toBe('kepler-2');
    expect(clientIdFor('42')).toBe('a-42');
    expect(lapseWords(new Date(Date.now() + 3 * DAY).toISOString(), Date.now())).toMatchObject({ text: expect.stringMatching(/^Lapses on \d{4}-\d\d-\d\d, in 3 days\.$/), state: 'warning' });
    expect(lapseWords(new Date(Date.now() - 2 * HOUR).toISOString(), Date.now()).state).toBe('failing');
  });
});

describe('assistants in Connections', () => {
  it('lists every client the gateway publishes, with its scopes in words and its expiry, and no secret in the answer', async () => {
    const h = setup();
    const read = await call(h.app, 'GET', '/api/connections');
    expect(read.status).toBe(200);
    expect(read.json.assistants).toMatchObject({ status: 'fresh', canIssue: true, address: 'http://127.0.0.1:4875/mcp', header: 'Authorization: Bearer <token>', maxHours: 720 });
    const rows = read.json.rows.filter((r: { manifest: { kind: string } }) => r.manifest.kind === 'assistant');
    expect(rows.map((r: { id: string }) => r.id)).toEqual(['assistant:nova', 'assistant:orion']);
    // what it may do is its level (4b.5): none set, so as its key allows; its switch and scope of 4b.3 are not offered
    expect(rows[0]).toMatchObject({ recorded: false, on: true, assistant: { clientId: 'nova', scopes: ['get_system_status', 'send_message'], scopesFrom: 'gateway', listed: true, revoked: false, level: 'act', basis: 'key' }, manifest: { may: { reads: 'nothing', network: true, acts: ['send'] }, assumed: [] }, can: { toggle: false, scope: false, remove: false, level: true } });
    expect(rows[0].note).toContain(LEVEL_NOTE);
    // a client whose scopes the gateway did not publish is read the cautious way, and says so
    expect(rows[1]).toMatchObject({ assistant: { clientId: 'orion', scopesFrom: 'unknown' }, manifest: { assumed: ['reads', 'scripts', 'network', 'acts'] } });
    expect(JSON.stringify(read.json)).not.toMatch(/aos_mcp_|tokenHash|clients\.json/);
  });

  it('add, rotate and revoke need the page key, the app\'s own origin and this start\'s approval token', async () => {
    const h = setup();
    const asks: Array<[string, unknown]> = [['/api/connections/assistants/issue', { name: 'Kepler', scopes: ['list_teams'], hours: 24 }], ['/api/connections/assistants/rotate', { id: 'assistant:nova', hours: 24 }], ['/api/connections/assistants/revoke', { id: 'assistant:nova', confirm: 'nova' }]];
    for (const [url, body] of asks) {
      expect((await call(h.app, 'POST', url, body, { ...h.page, ...NO_PAGE_KEY })).status).toBe(403);
      expect((await call(h.app, 'POST', url, body)).status).toBe(403);
      expect((await call(h.app, 'POST', url, body, { origin: ORIGIN, 'x-agentic-os-approval': 'from-an-earlier-start' })).status).toBe(403);
      expect((await call(h.app, 'POST', url, body, { origin: 'http://evil.example', 'x-agentic-os-approval': h.page['x-agentic-os-approval'] })).status).toBe(403);
    }
    expect(h.calls).toEqual([]);
    expect(fs.readdirSync(h.registryDir)).toEqual([]);
  });

  it('adds an assistant with exactly the chosen scopes and duration, answers its token once, and never again', async () => {
    const h = setup();
    const logged: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });

    const issued = await call(h.app, 'POST', '/api/connections/assistants/issue', { name: 'Kepler', scopes: ['get_system_status', 'list_teams', 'read_messages'], hours: 48 }, h.page);
    expect(issued.status).toBe(200);
    expect(h.calls).toEqual([{ action: 'issue', id: 'kepler', scopes: ['get_system_status', 'list_teams', 'read_messages'], hours: 48, tokenFile: expect.stringMatching(/kepler\.[a-z0-9]+\.token$/) }]);
    expect(path.dirname((h.calls[0] as { tokenFile: string }).tokenFile)).toBe(h.registryDir);
    expect(issued.json).toMatchObject({ clientId: 'kepler', token: `${FIXTURE}1`, address: 'http://127.0.0.1:4875/mcp', header: `Authorization: Bearer ${FIXTURE}1`, tokenFile: { removed: true }, once: expect.stringContaining('will not show it again') });
    expect(JSON.parse(issued.json.config)).toEqual({ mcpServers: { 'agentic-os': { url: 'http://127.0.0.1:4875/mcp', headers: { Authorization: `Bearer ${FIXTURE}1` } } } });
    expect(Date.parse(issued.json.expiresAt) - Date.now()).toBeGreaterThan(47 * HOUR);
    // the gateway's token file is read once and removed: nothing of it stays beside the registry
    expect(fs.readdirSync(h.registryDir)).toEqual([]);

    const again = await call(h.app, 'GET', '/api/connections');
    const kepler = again.json.rows.find((r: { id: string }) => r.id === 'assistant:kepler');
    expect(kepler).toMatchObject({ recorded: true, on: true, manifest: { name: 'Kepler', may: { reads: 'anything' } }, assistant: { scopes: ['get_system_status', 'list_teams', 'read_messages'], scopesFrom: 'issued here', listed: false } });
    expect(again.json.changes[0]).toMatchObject({ id: 'assistant:kepler', change: 'added', summary: expect.stringContaining('get_system_status, list_teams, read_messages') });
    expect((await call(h.app, 'POST', '/api/connections/assistants/issue', { name: 'kepler', scopes: ['list_teams'], hours: 24 }, h.page)).status).toBe(409);
    expect((await call(h.app, 'POST', '/api/connections/assistants/issue', { name: 'Vega', scopes: ['drop_tables'], hours: 24 }, h.page)).status).toBe(400);
    expect((await call(h.app, 'POST', '/api/connections/assistants/issue', { name: 'Vega', scopes: ['list_teams'], hours: 721 }, h.page)).status).toBe(400);
    expect(h.calls).toHaveLength(1);

    // rotate: a new key for the same id, its scopes as published, the old one stopped by the gateway
    const rotated = await call(h.app, 'POST', '/api/connections/assistants/rotate', { id: 'assistant:nova', hours: 24 }, h.page);
    expect(rotated.status).toBe(200);
    expect(h.calls[1]).toEqual({ action: 'rotate', id: 'nova', hours: 24, tokenFile: expect.stringMatching(/nova\.[a-z0-9]+\.token$/) });
    expect(rotated.json).toMatchObject({ clientId: 'nova', token: `${FIXTURE}2`, scopes: ['get_system_status', 'send_message'] });
    expect(h.ctx.connections.changes()[0]).toMatchObject({ id: 'assistant:nova', change: 'rotated' });

    // the grep: no token in any later answer, any log line, any file of the app's data folder or beside the registry
    const answers = await Promise.all(['/api/connections', '/api/health', '/api/trust/grants'].map((u) => call(h.app, 'GET', u)));
    for (const a of answers) expect(JSON.stringify(a.json)).not.toContain(FIXTURE);
    for (const text of [...texts(h.config.dataDir), ...texts(h.machine)]) expect(text).not.toContain(FIXTURE);
    for (const line of logged) expect(line).not.toContain(FIXTURE);
  });

  it('an assistant\'s switch and scope give way to its level (4b.5); revoke asks for the client by name and the gateway refuses it after', async () => {
    const h = setup();
    // its switch and "who it is on for" (4b.3) decided nothing for an assistant; since 4b.5 both are refused and say where its
    // level is, and nothing is recorded or revoked
    const off = await call(h.app, 'POST', '/api/connections/on', { id: 'assistant:nova', on: false }, h.page);
    expect(off.status).toBe(501);
    expect(off.json.error).toMatch(/its level \(off, read, or read and act\)/);
    const scoped = await call(h.app, 'POST', '/api/connections/scope', { id: 'assistant:orion', scope: { everyone: false, projects: ['proj-1'] } }, h.page);
    expect(scoped.status).toBe(501);
    expect(h.ctx.connections.get('assistant:nova')).toBeUndefined();
    expect(h.calls).toEqual([]);

    expect((await call(h.app, 'POST', '/api/connections/assistants/revoke', { id: 'assistant:nova', confirm: 'orion' }, h.page)).status).toBe(400);
    expect((await call(h.app, 'POST', '/api/connections/assistants/revoke', { id: 'assistant:vega', confirm: 'vega' }, h.page)).status).toBe(404);
    expect(h.calls).toEqual([]);
    const revoked = await call(h.app, 'POST', '/api/connections/assistants/revoke', { id: 'assistant:nova', confirm: 'nova' }, h.page);
    expect(revoked.status).toBe(200);
    expect(h.calls).toEqual([{ action: 'revoke', id: 'nova' }]);
    expect(h.ctx.connections.get('assistant:nova')).toBeUndefined();
    expect(h.ctx.connections.changes()[0]).toMatchObject({ id: 'assistant:nova', change: 'revoked' });
    const row = (await call(h.app, 'GET', '/api/connections')).json.rows.find((r: { id: string }) => r.id === 'assistant:nova');
    expect(row).toMatchObject({ assistant: { revoked: true }, can: { toggle: false, scope: false } });
    expect((await call(h.app, 'POST', '/api/connections/assistants/rotate', { id: 'assistant:nova', hours: 24 }, h.page)).status).toBe(404);
  });

  it('says when the gateway has published nothing, and refuses to issue without its credentials folder', async () => {
    const h = setup();
    fs.rmSync(h.statusFile);
    fs.rmSync(h.registryDir, { recursive: true });
    const read = await call(h.app, 'GET', '/api/connections');
    expect(read.json.assistants).toMatchObject({ status: 'none', canIssue: false });
    expect(read.json.rows.filter((r: { manifest: { kind: string } }) => r.manifest.kind === 'assistant')).toEqual([]);
    const refused = await call(h.app, 'POST', '/api/connections/assistants/issue', { name: 'Kepler', scopes: ['list_teams'], hours: 24 }, h.page);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toMatch(/credentials folder/);
    expect(h.calls).toEqual([]);
  });
});
