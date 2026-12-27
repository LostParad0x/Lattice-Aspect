import { describe, it, expect, beforeAll, vi } from 'vitest';

// the shared queries poll with the page's timers and pause while it is hidden; a bare stand-in for both is enough here
beforeAll(() => {
  (globalThis as { window?: unknown }).window = globalThis;
  (globalThis as { document?: unknown }).document = { hidden: false };
});

describe('shared queries', () => {
  it('fetch once for the first reader, and not again when a reader comes back while the data is fresh', async () => {
    const { sharedQuery } = await import('../shared');
    vi.useFakeTimers();
    try {
      let calls = 0;
      const q = sharedQuery(async () => ++calls, () => 5000);
      const off = q.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      // a panel re-rendering (or moving) lets go and takes hold again: that alone must not fetch
      for (let i = 0; i < 50; i++) {
        off();
        q.subscribe(() => undefined)();
      }
      const again = q.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(10);
      expect(calls).toBe(1);
      // the poll still comes on time
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls).toBe(2);
      again();
      // with no reader it stops
      await vi.advanceTimersByTimeAsync(20000);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps the last data through a passing error, and drops it when the thing is gone', async () => {
    const { answeredGone, sharedQuery } = await import('../shared');
    vi.useFakeTimers();
    try {
      let fail: Error | undefined;
      const gone = (e: unknown) => (e as { status?: number }).status === 404;
      const q = sharedQuery(async () => { if (fail) throw fail; return 'team'; }, () => 1000, { gone });
      const off = q.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(q.get().data).toBe('team');
      fail = Object.assign(new Error('Service unavailable'), { status: 503 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(q.get()).toMatchObject({ data: 'team', error: 'Service unavailable' });
      expect(answeredGone(q.get())).toBe(false);
      fail = Object.assign(new Error('Team not found.'), { status: 404 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(q.get().data).toBeUndefined();
      expect(q.get().error).toBe('Team not found.');
      expect(answeredGone(q.get())).toBe(true);
      // a first read that only failed is not an answer: its reader still says what went wrong
      expect(answeredGone({ error: 'Service unavailable' })).toBe(false);
      // gone: checked once a minute, not at the normal pace
      let calls = 0;
      fail = Object.assign(new Error('Team not found.'), { status: 404 });
      const counting = sharedQuery(async () => { calls++; throw fail; }, () => 1000, { gone });
      const off2 = counting.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toBe(2);
      off2();
      off();
    } finally {
      vi.useRealTimers();
    }
  });
  it('a refresh asked for while a fetch is on its way fetches once more when that one lands', async () => {
    const { sharedQuery } = await import('../shared');
    vi.useFakeTimers();
    try {
      const landing: Array<(value: number) => void> = [];
      const q = sharedQuery(() => new Promise<number>((resolve) => { landing.push(resolve); }), () => 5000);
      const off = q.subscribe(() => undefined);
      expect(landing).toHaveLength(1);
      // the fetch on its way began before whatever these two callers changed
      q.refresh();
      q.refresh();
      expect(landing).toHaveLength(1);
      landing[0]!(1);
      await vi.advanceTimersByTimeAsync(0);
      // its answer is shown, and one more fetch follows it: one, not two
      expect(q.get().data).toBe(1);
      expect(landing).toHaveLength(2);
      landing[1]!(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(q.get().data).toBe(2);
      expect(landing).toHaveLength(2);
      // the poll then goes on at its own pace
      await vi.advanceTimersByTimeAsync(4999);
      expect(landing).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(landing).toHaveLength(3);
      // a refresh with nothing on its way still fetches at once
      landing[2]!(3);
      await vi.advanceTimersByTimeAsync(0);
      q.refresh();
      expect(landing).toHaveLength(4);
      landing[3]!(4);
      await vi.advanceTimersByTimeAsync(0);
      off();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the agents poll (upgrade plan 0.4b)', () => {
  it('asks for the short list, and for more only while a reader on screen needs it', async () => {
    const { agentsAsk, agentsComplete, agentsQuery, needAgents } = await import('../shared');
    const { KEEP_MAX } = await import('@shared/agents-list');
    vi.useFakeTimers();
    const urls: string[] = [];
    const row = (key: string, state: string) => ({ key, provider: 'claude', sessionId: key.slice(7), title: key, origin: 'claude-cli', state, stateSource: 'file-activity', send: [], canOpenTerminal: false });
    const every = [row('claude:idle', 'idle'), row('claude:old', 'ended'), row('claude:older', 'ended')];
    // the service's two answers: the short list (with what the asker names kept) and the full one
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      const q = new URL(url, 'http://127.0.0.1').searchParams;
      const short = q.get('ended') === 'recent', keep = (q.get('keep') ?? '').split(',');
      const agents = short ? every.filter((a) => a.state !== 'ended' || keep.includes(a.key)) : every;
      return new Response(JSON.stringify({ agents, checkedAt: new Date().toISOString(), claudeLive: { ok: true }, ...(short ? { endedOmitted: every.length - agents.length, endedSince: '2026-11-09T12:00:00.000Z' } : {}) }), { status: 200 });
    });
    const shown = () => agentsQuery.get().data!.agents.map((a) => a.key);
    try {
      const off = agentsQuery.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(urls).toEqual(['/api/agents?ended=recent']);
      expect(shown()).toEqual(['claude:idle']);
      expect(agentsQuery.get().data!.endedOmitted).toBe(2);
      expect(agentsComplete(agentsQuery.get().data)).toBe(false);

      // a conversation panel opens on an old session: fetched at once, however the key is cased
      const unpin = needAgents({ key: 'claude:OLD' });
      await vi.advanceTimersByTimeAsync(0);
      expect(urls.at(-1)).toBe('/api/agents?ended=recent&keep=claude%3Aold');
      expect(shown()).toEqual(['claude:idle', 'claude:old']);
      // a second panel on it, and a panel on a session the list already has, fetch nothing of their own
      const unpinTwice = needAgents({ key: 'claude:old' }), unpinIdle = needAgents({ key: 'claude:idle' });
      await vi.advanceTimersByTimeAsync(0);
      expect(urls).toHaveLength(2);
      // every poll keeps what is open
      await vi.advanceTimersByTimeAsync(7000);
      expect(urls.at(-1)).toBe('/api/agents?ended=recent&keep=claude%3Aidle%2Cclaude%3Aold');
      expect(urls).toHaveLength(3);
      // one of the two panels closes: the other still holds the row
      unpin();
      expect(agentsAsk()).toEqual({ ended: 'recent', keep: ['claude:idle', 'claude:old'] });

      // a place that lists finished sessions comes on screen: every session, at once, and on every poll while it is there
      const done = needAgents({ all: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(urls.at(-1)).toBe('/api/agents');
      expect(shown()).toEqual(['claude:idle', 'claude:old', 'claude:older']);
      expect(agentsComplete(agentsQuery.get().data)).toBe(true);
      // a second such place needs nothing fetched: the list on hand is whole
      const doneToo = needAgents({ all: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(urls).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(7000);
      expect(urls.at(-1)).toBe('/api/agents');
      done();
      expect(agentsAsk()).toBeUndefined();
      doneToo();

      // they are gone: the next poll is short again, with what is still open
      await vi.advanceTimersByTimeAsync(7000);
      expect(urls.at(-1)).toBe('/api/agents?ended=recent&keep=claude%3Aidle%2Cclaude%3Aold');
      expect(shown()).toEqual(['claude:idle', 'claude:old']);
      unpinTwice();
      unpinIdle();
      expect(agentsAsk()).toEqual({ ended: 'recent', keep: [] });

      // more open conversations than a request can name: every session is asked for instead
      const many = Array.from({ length: KEEP_MAX + 1 }, (_, i) => needAgents({ key: `claude:s${i}` }));
      expect(agentsAsk()).toBeUndefined();
      many.pop()!();
      expect(agentsAsk()!.keep).toHaveLength(KEEP_MAX);
      for (const release of many) release();
      expect(agentsAsk()).toEqual({ ended: 'recent', keep: [] });
      // a key the request cannot carry is never sent, so it cannot make the service refuse the poll
      const odd = [needAgents({ key: 'claude:has a space' }), needAgents({ key: 'no-provider' }), needAgents({ key: `claude:${'x'.repeat(65)}` }), needAgents({ key: 'claude:a,codex:b' })];
      expect(agentsAsk()).toEqual({ ended: 'recent', keep: [] });
      for (const release of odd) release();
      off();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('fetches every session at once for a place that lists finished ones, even with a short fetch on its way', async () => {
    const { agentsComplete, agentsQuery, needAgents } = await import('../shared');
    vi.useFakeTimers();
    const asked: Array<{ url: string; land: () => void }> = [];
    vi.stubGlobal('fetch', (url: string) => new Promise<Response>((resolve) => {
      const short = url.includes('ended=recent');
      asked.push({ url, land: () => resolve(new Response(JSON.stringify({ agents: [], checkedAt: new Date().toISOString(), claudeLive: { ok: true }, ...(short ? { endedOmitted: 3, endedSince: '2026-11-09T12:00:00.000Z' } : {}) }), { status: 200 })) });
    }));
    try {
      // the last test left a list on hand; a poll that is due starts a short fetch
      await vi.advanceTimersByTimeAsync(60_000);
      const off = agentsQuery.subscribe(() => undefined);
      expect(asked.map((a) => a.url)).toEqual(['/api/agents?ended=recent']);
      const done = needAgents({ all: true });
      // nothing more goes out while that one is on its way
      expect(asked).toHaveLength(1);
      asked[0]!.land();
      await vi.advanceTimersByTimeAsync(0);
      // it lands short, and the full one follows at once instead of at the next poll
      expect(agentsComplete(agentsQuery.get().data)).toBe(false);
      expect(asked.map((a) => a.url)).toEqual(['/api/agents?ended=recent', '/api/agents']);
      asked[1]!.land();
      await vi.advanceTimersByTimeAsync(0);
      expect(agentsComplete(agentsQuery.get().data)).toBe(true);
      done();
      off();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
