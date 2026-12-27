import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentUpdate, AgentUpdateReport } from '@shared/agent-updates';
import { toTell } from '../updates';

/** Which programs the notices on Home and in the chats tell about (the owner, 2026-12-23). */
const p = (key: AgentUpdate['key'], more: Partial<AgentUpdate> = {}): AgentUpdate => ({ key, program: key, command: `${key} update`, installed: '1.0.0', latest: '1.1.0', available: true, ...more });
const report = (...programs: AgentUpdate[]): AgentUpdateReport => ({ checkedAt: '2026-12-23T00:00:00.000Z', programs });
const keys = (list: AgentUpdate[]) => list.map((x) => x.key);

describe('which updates are told about', () => {
  it('only a program with a newer version, and nothing before the first answer', () => {
    expect(toTell(undefined, { failed: {}, later: {} })).toEqual([]);
    expect(keys(toTell(report(p('claude'), p('codex', { available: false }), p('grok', { available: false, problem: 'x' })), { failed: {}, later: {} }))).toEqual(['claude']);
  });
  it('Later puts that version away, and a newer one is told about again', () => {
    expect(toTell(report(p('claude')), { failed: {}, later: { claude: '1.1.0' } })).toEqual([]);
    expect(keys(toTell(report(p('claude', { latest: '1.2.0' })), { failed: {}, later: { claude: '1.1.0' } }))).toEqual(['claude']);
  });
  it('one that is updating stays, and so does one that failed', () => {
    expect(keys(toTell(report(p('claude', { updating: true }), p('codex')), { failed: { codex: 'It said no.' }, later: { claude: '1.1.0', codex: '1.1.0' } }))).toEqual(['claude', 'codex']);
  });
});

describe('a press', () => {
  const store = new Map<string, string>();
  beforeEach(() => { store.clear(); vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } }); });
  afterEach(() => vi.unstubAllGlobals());
  it('Later is remembered for the next start', async () => {
    const { putOff } = await import('../updates');
    putOff([p('claude'), p('codex', { latest: '0.180.0' })]);
    expect(JSON.parse(store.get('aos.agent-updates.later')!)).toEqual({ claude: '1.1.0', codex: '0.180.0' });
  });
});
