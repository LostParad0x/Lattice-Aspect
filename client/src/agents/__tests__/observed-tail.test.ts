import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@shared/types';
import { appendTail, OBSERVED_CAP, pageAfterTrim, pollChain } from '../observed-tail';
import { CAP } from '../session-cache';

/**
 * An observed conversation's pollers and live tail (2026-11-20 cross-check, F4): asked only while shown, one ask at a time,
 * and the held records capped like a managed conversation's, with Load earlier bringing back what was trimmed.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
// an observed transcript's ids: the record's byte offset, then the block within it (server/agents/transcripts.ts)
const ev = (offset: number, block = 0): AgentEvent => ({ id: `${offset}:${block}`, role: 'assistant', kind: 'text', text: `at ${offset}` });
const run = (from: number, n: number) => Array.from({ length: n }, (_, i) => ev((from + i) * 100));

describe('the live tail', () => {
  it('keeps at most the managed conversations\' cap while the reader is at the end, the oldest going first', () => {
    expect(OBSERVED_CAP).toBe(CAP);
    const held = run(0, 1490);
    const next = appendTail(held, run(1490, 20), true);
    expect(next).toHaveLength(OBSERVED_CAP);
    expect(next[0]!.id).toBe(`${10 * 100}:0`);
    expect(next.at(-1)!.id).toBe(`${1509 * 100}:0`);
    // a record already held is not added twice, and nothing new changes nothing
    expect(appendTail(next, next.slice(-3), true)).toBe(next);
  });

  it('trims nothing while the reader has scrolled up (history loaded with Load earlier stays under them)', () => {
    const held = run(0, 1600);
    const next = appendTail(held, run(1600, 5), false);
    expect(next).toHaveLength(1605);
    expect(next[0]).toBe(held[0]);
    // back at the end: the next tick trims, even with nothing new
    expect(appendTail(next, [], true)).toHaveLength(OBSERVED_CAP);
  });

  it('after a trim, Load earlier asks before the first record still held, so what was trimmed comes back', () => {
    const page = { start: 0, end: 160_500, hasEarlier: false };
    const kept = appendTail(run(0, 1500), run(1500, 5), true);
    expect(pageAfterTrim(page, kept, true)).toEqual({ start: 500, end: 160_500, hasEarlier: true });
    // no trim: the page is as it was
    expect(pageAfterTrim(page, kept, false)).toBe(page);
    // a managed session's retained records (generation:seq) name no byte offset after the page's start: left as it was
    const managed = [{ ...ev(0), id: '1:2001' }];
    expect(pageAfterTrim({ start: 2001, end: 3600, hasEarlier: false }, managed, true)).toEqual({ start: 2001, end: 3600, hasEarlier: false });
  });
});

describe('one ask at a time', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('the next ask waits for a slow answer instead of stacking behind it, and stop ends it', async () => {
    let answer: (() => void) | undefined;
    const fn = vi.fn(() => new Promise<void>((r) => (answer = r)));
    const stop = pollChain(fn, () => 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fn).toHaveBeenCalledTimes(1);
    // the answer takes 10 s: setInterval would have asked ten more times meanwhile
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fn).toHaveBeenCalledTimes(1);
    answer!();
    await vi.advanceTimersByTimeAsync(999);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);
    stop();
    answer!();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('a failed ask is retried on the next turn; `first` sets the wait before the first ask (0: at once, on coming into view)', async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const stop = pollChain(fn, () => 5000, 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fn).toHaveBeenCalledTimes(2);
    stop();
  });

  it('Conversation runs every poller only while shown, through pollChain, and keeps working on a Canvas desk', () => {
    const src = readFileSync(path.join(here, '..', 'AgentsView.tsx'), 'utf8');
    // the Conversation function alone: up to the next top-level function
    const from = src.indexOf('export function Conversation(');
    const rest = src.slice(from + 1);
    const view = src.slice(from, from + 1 + rest.search(/\n(export )?function /));
    expect(view.length).toBeGreaterThan(5000);
    expect(view).not.toContain('setInterval');
    expect(view).toContain('const shown = useQueryVisibility(visible);');
    expect(view).toContain('if (pending || !hasPage || paused || !shown) return;');
    expect(view).toContain("if (!localTurn || localTurn.state !== 'running' || !shown) return;");
    expect(view).toContain('if (!pending || !agent.turn || !shown) return;');
    expect(view).toMatch(/useEffect\(\(\) => \{\s+if \(!shown\) return;\s+void loadDetail\(\);/);
    expect(view).toContain('const next = appendTail(prev, p.events, stick.current);');
    // visible defaults to shown, so the Canvas desk (no visible prop) follows its own panel's visibility from the context
    expect(view).toMatch(/visible = true \}: \{/);
    expect(readFileSync(path.join(here, '..', '..', 'canvas', 'CanvasView.tsx'), 'utf8')).toMatch(/<Conversation\b/);
  });
});
