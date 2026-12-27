import { describe, it, expect } from 'vitest';
import { fingerprint, needMarkKey, optimisticMark, splitNeeds, type Markable } from '../needsMarks';

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const at = '2026-10-13T11:00:00.000Z';
/** The server's key rule (`OrchestrationService.mark`). */
const SERVER_KEY = /^[\w:.@-]{1,300}$/;

describe('Needs you: Seen, Snooze and Resolve', () => {
  it('keys an item by its kind and words, within the server rule, and changes the key when the words change', () => {
    const k = needMarkKey('w-proj_a-0', 'Decide whether to ship the beta');
    expect(k).toMatch(SERVER_KEY);
    expect(k).toBe(needMarkKey('w-proj_a-0', 'Decide whether to ship the beta'));
    expect(k).not.toBe(needMarkKey('w-proj_a-0', 'Decide whether to ship the release'));
    expect(needMarkKey('g-graph/with spaces & slashes', 'x')).toMatch(SERVER_KEY);
    expect(needMarkKey('x'.repeat(500), 'y')).toMatch(SERVER_KEY);
    expect(fingerprint('')).toMatch(/^[0-9a-f]{8}$/);
  });

  it('moves Seen, snoozed and resolved items to Handled, and brings back an expired snooze', () => {
    const items: Markable[] = [
      { key: 'a', markKey: 'needs:a:1' },
      { key: 'b', markKey: 'needs:b:1' },
      { key: 'c', markKey: 'needs:c:1' },
      { key: 'd', markKey: 'needs:d:1' },
      { key: 'e', markKey: 'needs:e:1' },
    ];
    const { open, handled } = splitNeeds(
      items,
      {
        'needs:a:1': { state: 'acknowledged', at },
        'needs:b:1': { state: 'snoozed', at, until: '2026-10-13T15:00:00.000Z' },
        'needs:c:1': { state: 'resolved', at },
        'needs:d:1': { state: 'snoozed', at, until: '2026-10-13T11:30:00.000Z' },
      },
      NOW,
    );
    expect(open.map((i) => i.key)).toEqual(['d', 'e']);
    expect(handled.map((i) => [i.key, i.mark.state])).toEqual([['a', 'acknowledged'], ['b', 'snoozed'], ['c', 'resolved']]);
  });

  it("uses an attention item's own mark until the stored list is read, then the stored list", () => {
    const live: Markable = { key: 'live-q', markKey: 'question:claude:x:1:0', mark: { state: 'acknowledged', at } };
    expect(splitNeeds([live], undefined, NOW).handled).toHaveLength(1);
    // reopened elsewhere: the stored list no longer has it, so it is open again even before the report reloads
    expect(splitNeeds([live], {}, NOW).open).toHaveLength(1);
  });

  it('shows a mark at once in the shape the server stores', () => {
    expect(optimisticMark('open', NOW, 1000)).toBeUndefined();
    expect(optimisticMark('resolved', NOW, 1000)).toEqual({ state: 'resolved', at: '2026-10-13T12:00:00.000Z' });
    expect(optimisticMark('snoozed', NOW, 4 * 3600_000)).toEqual({ state: 'snoozed', at: '2026-10-13T12:00:00.000Z', until: '2026-10-13T16:00:00.000Z' });
  });
});
