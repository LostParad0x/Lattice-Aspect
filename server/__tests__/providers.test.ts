import { describe, it, expect } from 'vitest';
import { quoteForCmd } from '../providers/common.js';
import { testApp, call } from './helpers.js';

describe('provider adapters (disconnected)', () => {
  it('report unavailable without inventing live status or sessions', async () => {
    const { app } = testApp();
    const res = await call(app, 'GET', '/api/providers?force=1');
    expect(res.status).toBe(200);
    for (const p of res.json) {
      expect(p.available).toBe(false);
      expect(p.version).toBeUndefined();
      expect(p.liveSessions ?? []).toEqual([]);
      const caps = Object.fromEntries(p.capabilities.map((c: any) => [c.key, c.status]));
      expect(caps.availability).toBe('unavailable');
      expect(p.capabilities.find((c: { key: string }) => c.key === 'availability').detail).toContain('isn’t installed on this PC. Install it, then click Check again in Set up.');
      expect(caps['start-session']).toBe('unavailable');
      expect(caps['send-message']).toBe('unavailable');
      expect(Object.values(caps)).not.toContain('verified-live');
    }
  });

  it('refuses to pass shell metacharacters to .cmd shims', () => {
    expect(quoteForCmd('C:\\Dev\\Agentic-OS')).toBe('"C:\\Dev\\Agentic-OS"');
    expect(() => quoteForCmd('a" & calc')).toThrow(/metacharacters/);
    expect(() => quoteForCmd('%PATH%')).toThrow(/metacharacters/);
    expect(() => quoteForCmd('line\nbreak')).toThrow(/metacharacters/);
  });

  it('rejects malformed session ids when reading transcript excerpts', async () => {
    const { app } = testApp();
    const res = await call(app, 'GET', '/api/providers/claude/sessions/..%2F..%2Fsecret/excerpt');
    expect(res.status).toBe(404);
    const bad = await call(app, 'GET', '/api/providers/nope/sessions');
    expect(bad.status).toBe(404);
  });
});
