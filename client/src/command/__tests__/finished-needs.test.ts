import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ method: string; url: string; body?: unknown; headers?: Record<string, string> }> = [];
let finished: Array<{ id: string; title: string; provider: string; updatedAt: string }> = [];
vi.mock('../../api', () => ({
  approvalToken: async () => 'tok',
  request: async (method: string, url: string, body?: unknown, headers?: Record<string, string>) => {
    calls.push({ method, url, body, headers });
    if (url.startsWith('/api/managed/finished?')) return { days: 7, sessions: finished };
    if (url === '/api/managed/finished/archive') return { archived: (body as { ids: string[] }).ids, skipped: [] };
    return { agents: [], sessions: [] };
  },
  // every other reading (the agent list's refresh) answers empty
  api: new Proxy({}, { get: () => async () => ({ agents: [], sessions: [] }) }),
}));

// the shared queries' timers run on window
vi.stubGlobal('window', globalThis);
const { archiveFinishedAgents, finishedNeedText } = await import('../../agents/archive');
const { useApp } = await import('../../store');
const { needMarkKey } = await import('../needsMarks');

describe('Needs you: N finished managed agents (wave 5, daily-use audit F6)', () => {
  beforeEach(() => {
    calls.length = 0;
    finished = Array.from({ length: 11 }, (_, i) => ({ id: `${i}`.padStart(32, 'a'), title: `Agent ${i}`, provider: 'codex', updatedAt: '2026-10-20T00:00:00Z' }));
  });

  it('words the row from the count, and shows none when nothing is finished', () => {
    expect(finishedNeedText(11)).toEqual({ text: '11 finished managed agents', meta: 'agents · unused for more than 7 days · archiving keeps every conversation' });
    expect(finishedNeedText(1)?.text).toBe('1 finished managed agent');
    expect(finishedNeedText(0)).toBeUndefined();
  });

  it('is marked Seen like any row, and comes back when the count changes', () => {
    expect(needMarkKey('finished-agents', '11 finished managed agents')).toBe(needMarkKey('finished-agents', '11 finished managed agents'));
    expect(needMarkKey('finished-agents', '12 finished managed agents')).not.toBe(needMarkKey('finished-agents', '11 finished managed agents'));
    const src = fs.readFileSync(path.resolve(__dirname, '../needs.tsx'), 'utf8');
    // a plain row: resolvable (not an agent's request), read from GET /api/managed/finished, Archive… runs the existing action
    expect(src).toContain("key: 'finished-agents'");
    expect(src).toContain('useShared(finishedQuery)');
    expect(src).toMatch(/label: 'Archive…'[^\n]*archiveFinishedAgents\(\)/);
    expect(src).toContain('!/^(net|orch|pair)-/.test(o.key)');
  });

  it('Archive… asks first and archives nothing when declined', async () => {
    const ask = vi.fn(async () => ({ ok: false }));
    useApp.setState({ ask, toast: vi.fn() } as never);
    expect(await archiveFinishedAgents()).toBe(0);
    expect(ask).toHaveBeenCalledOnce();
    expect((ask.mock.calls[0] as unknown as [{ title: string }])[0].title).toBe('Archive 11 finished agents?');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('Archive… confirmed archives exactly the listed agents with the approval token, and reads the lists again', async () => {
    const toast = vi.fn();
    useApp.setState({ ask: async () => ({ ok: true }), toast } as never);
    const got = await archiveFinishedAgents();
    expect(got).toBe(11);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post).toMatchObject({ url: '/api/managed/finished/archive', body: { days: 7, ids: finished.map((f) => f.id) }, headers: { 'x-agentic-os-approval': 'tok' } });
    expect(toast).toHaveBeenCalledWith('Archived 11 agents. Restore any from Archived agents.', 'ok');
    // refreshAgentLists reads the finished list again, so the row goes when it empties
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.filter((c) => c.method === 'GET' && c.url.startsWith('/api/managed/finished?')).length).toBeGreaterThanOrEqual(2);
  });
});
