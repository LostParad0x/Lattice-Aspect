import { describe, expect, it } from 'vitest';
import { memoryStamp, notesFresh } from '../MemoryPanel.js';

// 2026-11-12, live: an agent wrote a note and the open Memory panel did not show it: the list of notes was loaded once,
// when the panel opened. It is loaded again when a change to a note is listed, and once a minute while the panel is open.
describe('the Memory panel\'s list of notes follows the vault', () => {
  it('is kept for a minute while no change to a note is listed', () => {
    const stamp = memoryStamp([{ id: 'a', status: 'applied' }]);
    expect(notesFresh({ at: 1_000, stamp }, stamp, 30_000)).toBe(true);
    expect(notesFresh({ at: 1_000, stamp }, stamp, 61_001)).toBe(false);
    expect(notesFresh(undefined, stamp, 1_000)).toBe(false);
  });
  it('is loaded again once a change is listed, applied or undone', () => {
    const before = memoryStamp([]), made = memoryStamp([{ id: 'a', status: 'applied' }]), undone = memoryStamp([{ id: 'a', status: 'undone' }]);
    expect(new Set([before, made, undone]).size).toBe(3);
    expect(notesFresh({ at: 1_000, stamp: before }, made, 2_000)).toBe(false);
    expect(notesFresh({ at: 1_000, stamp: made }, undone, 2_000)).toBe(false);
    expect(memoryStamp(undefined)).toBe(before);
  });
});
