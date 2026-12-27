import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { call, testApp, waitFor } from './helpers.js';
import { ENDED_RECENT_MS } from '../../shared/agents-list.js';
import type { AgentSummary } from '../../shared/types.js';
import type { ClaudeLiveSession } from '../agents/service.js';
import { Backend } from '../mcp-gateway/backend.js';
import { invoke } from '../mcp-gateway/tools.js';

/**
 * Ended sessions on demand (upgrade plan 0.4b). `GET /api/agents?ended=recent` is the page's own poll: it leaves out the
 * observed sessions that ended over a day ago. `GET /api/agents` alone answers in full, as before, for the programs that
 * read it from outside (the MCP gateway, the Agent Panel bridge), and every reader inside the service still reads the
 * whole list. The store here holds each kind: working and idle (by the live list), written to just now, ended three and
 * twenty-three hours ago, ended over a day ago in both stores, an agent the app runs that last changed a month ago, and
 * an old session the app once started.
 */
const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR;
const W1 = uuid(1), L1 = uuid(2), A1 = uuid(3), E1 = uuid(4), E2 = uuid(5), O1 = uuid(6), O2 = uuid(7), O3 = uuid(8), K1 = uuid(9);

type Listed = { agents: AgentSummary[]; checkedAt: string; claudeLive: { ok: boolean }; endedOmitted?: number; endedSince?: string };
let h: ReturnType<typeof testApp>;
let managedKey = '';

function claude(id: string, tag: string, ageMs: number): void {
  const dir = path.join(process.env.AGENTIC_OS_CLAUDE_PROJECTS!, 'C--work-demo');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`), at = new Date(Date.now() - ageMs);
  fs.writeFileSync(file, JSON.stringify({ type: 'user', cwd: 'C:\\work\\demo', entrypoint: 'cli', timestamp: at.toISOString(), message: { role: 'user', content: `Fixture ${tag}` } }) + '\n');
  if (ageMs) fs.utimesSync(file, at, at);
}

function codex(id: string, tag: string, ageMs: number): void {
  const dir = path.join(process.env.AGENTIC_OS_CODEX_SESSIONS!, '2026', '11', '05');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-11-05T01-00-00-${id}.jsonl`), at = new Date(Date.now() - ageMs);
  const recs = [
    { timestamp: at.toISOString(), type: 'session_meta', payload: { id, cwd: 'C:\\work\\demo', originator: 'codex_cli_rs', source: 'cli' } },
    { timestamp: at.toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Fixture ${tag}` }] } },
  ];
  fs.writeFileSync(file, recs.map((r) => JSON.stringify(r) + '\n').join(''));
  fs.utimesSync(file, at, at);
}

beforeAll(async () => {
  h = testApp();
  claude(W1, 'working', 3 * DAY);
  claude(L1, 'idle', 3 * DAY);
  claude(A1, 'written-now', 0);
  claude(E1, 'ended-3h', 3 * HOUR);
  claude(E2, 'ended-23h', 23 * HOUR);
  claude(O1, 'old-25h', 25 * HOUR);
  claude(O2, 'old-10d', 10 * DAY);
  codex(O3, 'old-codex-5d', 5 * DAY);
  claude(K1, 'old-started-here-20d', 20 * DAY);
  // which Claude sessions are open, as `claude agents` would say
  const live: ClaudeLiveSession[] = [{ sessionId: W1, status: 'busy' }, { sessionId: L1, status: 'idle' }];
  (h.ctx.agents as unknown as { claudeLiveFn: () => Promise<ClaudeLiveSession[]> }).claudeLiveFn = async () => live;
  // a session the app started, so it stays listed beyond two weeks
  h.ctx.store.mutate((s) => { s.sessions.push({ id: 'ses_fixture', provider: 'claude', providerSessionId: K1, source: 'managed', observation: { kind: 'recorded', observedAt: new Date().toISOString() }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }); });
  // an agent the app runs, untouched for a month
  const managed = h.ctx.agents.managed!.create({ provider: 'codex', title: 'Fixture managed-30d', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  h.ctx.orchestration.store.mutate(() => { managed.updatedAt = new Date(Date.now() - 30 * DAY).toISOString(); });
  managedKey = managed.key;
  // Both lists include the managed row's live send availability. Let its initial nonblocking
  // lookup finish before comparing the complete rows from two separate HTTP requests.
  await waitFor(() => h.ctx.agents.managed!.activationView('codex').setup !== 'checking' || undefined);
});

const get = async (url: string) => {
  const r = await call(h.app, 'GET', url);
  expect(r.status).toBe(200);
  return r.json as Listed;
};
const keysOf = (list: { agents: Array<{ key: string }> }) => list.agents.map((a) => a.key);
const k = (id: string) => `claude:${id}`;

describe('GET /api/agents, in full', () => {
  it('answers with every session and no new field, with or without ended=all', async () => {
    const full = await get('/api/agents');
    expect(keysOf(full).sort()).toEqual([k(W1), k(L1), k(A1), k(E1), k(E2), k(O1), k(O2), `codex:${O3}`, k(K1), managedKey].sort());
    expect(Object.keys(full)).toEqual(['agents', 'checkedAt', 'claudeLive']);
    const state = (key: string) => full.agents.find((a) => a.key === key)!.state;
    expect([state(k(W1)), state(k(L1)), state(k(A1)), state(k(E1)), state(k(O2)), state(`codex:${O3}`), state(managedKey)]).toEqual(['working', 'idle', 'active', 'ended', 'ended', 'ended', 'ended']);
    const all = await get('/api/agents?ended=all');
    expect(keysOf(all)).toEqual(keysOf(full));
    expect(Object.keys(all)).toEqual(['agents', 'checkedAt', 'claudeLive']);
    // exactly what the service's own readers get
    expect(keysOf(await h.ctx.agents.list())).toEqual(keysOf(full));
  });

  it('is what the MCP gateway lists and looks up, old finished sessions included', async () => {
    // with the service's delivery key, as the real gateway is set up (its reads carry it since security review H2)
    const backend = new Backend('http://127.0.0.1:4871', (async (url: RequestInfo | URL, init?: RequestInit) => h.app.request(String(url), { method: init?.method, headers: init?.headers })) as typeof fetch, 4000, path.join(h.config.dataDir, 'mcp', 'delivery.key'));
    const listed = (await invoke(backend, 'list_agents', { limit: 50 })) as { data: { agents: Array<{ key: string }>; page: { total: number } } };
    expect(listed.data.page.total).toBe(10);
    expect(listed.data.agents.map((a) => a.key)).toEqual(expect.arrayContaining([k(O1), k(O2), `codex:${O3}`, k(K1), managedKey]));
    const one = (await invoke(backend, 'get_agent_status', { key: k(O2) })) as { data: { agent: { key: string; state: string } | null } };
    expect(one.data.agent).toMatchObject({ key: k(O2), state: 'ended' });
  });
});

describe('GET /api/agents?ended=recent, the short list', () => {
  it('leaves out only the observed sessions that ended over a day ago, and says how many and since when', async () => {
    const full = await get('/api/agents');
    const short = await get('/api/agents?ended=recent');
    expect(keysOf(short).sort()).toEqual([k(W1), k(L1), k(A1), k(E1), k(E2), managedKey].sort());
    expect(short.endedOmitted).toBe(4);
    expect(short.endedSince).toBe(new Date(Date.parse(short.checkedAt) - ENDED_RECENT_MS).toISOString());
    expect(Object.keys(short)).toEqual(['agents', 'checkedAt', 'claudeLive', 'endedOmitted', 'endedSince']);
    expect(short.claudeLive).toEqual(full.claudeLive);
    // the rows it keeps are the full list's rows, in the full list's order
    expect(keysOf(short)).toEqual(keysOf(full).filter((key) => keysOf(short).includes(key)));
    for (const a of short.agents) expect(a).toEqual(full.agents.find((b) => b.key === a.key));
    // an agent the app runs stays, a month old or not: its conversation is found through this list
    expect(short.agents.find((a) => a.key === managedKey)).toMatchObject({ managedId: expect.any(String), state: 'ended' });
  });

  it('keeps the sessions the asker names: a conversation open in a panel', async () => {
    const full = await get('/api/agents');
    const short = await get(`/api/agents?${new URLSearchParams({ ended: 'recent', keep: [k(O2), `codex:${O3}`.toUpperCase().replace('CODEX', 'codex'), 'claude:not-a-session'].join(',') })}`);
    expect(keysOf(short).sort()).toEqual([k(W1), k(L1), k(A1), k(E1), k(E2), k(O2), `codex:${O3}`, managedKey].sort());
    expect(short.endedOmitted).toBe(2);
    expect(short.agents.find((a) => a.key === k(O2))).toEqual(full.agents.find((a) => a.key === k(O2)));
    expect(keysOf(short)).toEqual(keysOf(full).filter((key) => keysOf(short).includes(key)));
  });

  it('refuses a value it does not know and changes nothing for it', async () => {
    for (const url of ['/api/agents?ended=sometimes', '/api/agents?ended=', '/api/agents?ended=recent&keep=..%2F..%2Fsecrets', `/api/agents?ended=recent&keep=${Array.from({ length: 65 }, (_, i) => `claude:s${i}`).join(',')}`]) {
      expect((await call(h.app, 'GET', url)).status).toBe(400);
    }
    // keep alone means nothing: the full list
    expect(keysOf(await get(`/api/agents?keep=${k(O2)}`))).toHaveLength(10);
  });
});

describe('the readers inside the service still read every session', () => {
  it('search, the overview, the Canvas chooser and handoff targets find a session the short list leaves out', async () => {
    const found = await call(h.app, 'GET', '/api/search?q=old-10d');
    expect(found.json.agents.map((a: { key: string }) => a.key)).toEqual([k(O2)]);
    const overview = await call(h.app, 'GET', '/api/overview');
    expect(overview.json.unassigned.sessions).toBe(10);
    // the Canvas chooser only while the Canvas module is on (upgrade plan 5.2); the other readers are the core's
    if (h.ctx.modules.on('canvas')) {
      const candidates = await call(h.app, 'GET', '/api/canvas/candidates?q=old-codex-5d');
      expect(candidates.json.candidates.map((c: { key: string }) => c.key)).toEqual([`codex:${O3}`]);
    }
    const attention = await call(h.app, 'GET', '/api/orchestration/attention');
    expect(attention.status).toBe(200);
    const facts = await h.ctx.agents.attentionFacts();
    expect(facts.agents.map((a) => a.key)).toEqual(expect.arrayContaining([k(O1), k(O2), `codex:${O3}`, k(K1)]));
    expect([...facts.facts.keys()]).toEqual(expect.arrayContaining([k(O2), `codex:${O3}`]));
  });
});
