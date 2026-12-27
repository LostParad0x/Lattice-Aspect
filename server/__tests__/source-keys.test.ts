import { describe, it, expect } from 'vitest';
import { SourceKeyIndex, sourceKey } from '../agents/managed/source-keys.js';
import type { ManagedEvent } from '../../shared/unified.js';

/**
 * The retained events' source keys (package G, item 7): flush() drops a report whose key a retained event already has.
 * The index must answer exactly what a set built from scratch over the same retained list answers (what flush() built
 * before), through appends at the end, trims at the start, and a list replaced by a reload or a restored copy.
 */
function random(seed: number) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; }
const fresh = (events: readonly ManagedEvent[]) => new Set(events.filter(e => e.sourceId).map(sourceKey));

describe('the retained events\' source keys', () => {
  it('answer exactly as a set built from scratch, through appends, trims, reloads and restored copies', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const r = random(seed), index = new SourceKeyIndex();
      let history: ManagedEvent[] = [], list: ManagedEvent[] = [], seq = 1;
      const event = (): ManagedEvent => {
        const s = seq++, source = r() < 0.7 ? `src-${Math.floor(r() * 40)}` : undefined;
        return { seq: s, id: `g:${s}`, sessionId: `s${Math.floor(r() * 3)}`, actionId: `a${Math.floor(r() * 4)}`, generation: 'g', kind: r() < 0.5 ? 'tool' : 'text', text: '', observedAt: '', ...(source ? { sourceId: source } : {}) } as ManagedEvent;
      };
      for (let step = 0; step < 400; step++) {
        const roll = r();
        if (roll < 0.55) { const added = Array.from({ length: 1 + Math.floor(r() * 16) }, event); history = [...history, ...added]; list = [...list, ...added]; }
        else if (roll < 0.8) list = list.slice(Math.floor(r() * Math.min(list.length, 30)));
        else if (roll < 0.88) list = list.map(e => ({ ...e })); // a reload: the same events, new objects and a new list
        else if (roll < 0.94) { const keep = Math.floor(r() * list.length); list = list.slice(0, keep); } // a restored copy, shorter
        else if (roll < 0.97) list = history.slice(Math.max(0, history.length - Math.floor(r() * 80))); // another window of it
        else list = [];
        // the journal never repeats a seq: a shorter copy is followed by new seqs, as the journal's own next number is kept
        index.sync(list);
        const expected = fresh(list);
        expect(new Set(index.keys())).toEqual(expected);
        for (let probe = 0; probe < 5; probe++) {
          const key = sourceKey({ sessionId: `s${Math.floor(r() * 3)}`, actionId: `a${Math.floor(r() * 4)}`, sourceId: `src-${Math.floor(r() * 40)}`, kind: r() < 0.5 ? 'tool' : 'text' });
          expect(index.has(key)).toBe(expected.has(key));
        }
      }
    }
  });

  it('keeps a key while any retained event has it, and lets it go when the last is trimmed', () => {
    const e = (seq: number, sourceId?: string): ManagedEvent => ({ seq, id: `g:${seq}`, sessionId: 's', actionId: 'a', generation: 'g', kind: 'tool', text: '', observedAt: '', ...(sourceId ? { sourceId } : {}) }) as ManagedEvent;
    const index = new SourceKeyIndex(), key = sourceKey({ sessionId: 's', actionId: 'a', sourceId: 'x', kind: 'tool' });
    // two retained events with one key (a journal from before the drop, or a legacy merge)
    let list = [e(1, 'x'), e(2), e(3, 'x')];
    expect(index.sync(list).has(key)).toBe(true);
    list = list.slice(1); expect(index.sync(list).has(key)).toBe(true);
    list = list.slice(2); expect(index.sync(list).has(key)).toBe(false);
    list = [...list, e(4, 'x')]; expect(index.sync(list).has(key)).toBe(true);
  });
});
