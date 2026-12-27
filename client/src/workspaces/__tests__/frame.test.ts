import { describe, expect, it } from 'vitest';
import { FRAME_KEY, chooseFrame } from '../frame';

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
}

describe('the workspace frame (2026-10-30)', () => {
  it('is on unless ?frame=off, which is remembered until ?frame=on', () => {
    const store = memory();
    expect(chooseFrame('', store)).toBe(true);
    expect(chooseFrame('?frame=OFF', store)).toBe(false);
    expect(store.data.get(FRAME_KEY)).toBe('off');
    // the next page opens without it; an unknown value leaves the choice as it was
    expect(chooseFrame('?shell=spatial', store)).toBe(false);
    expect(chooseFrame('?frame=maybe', store)).toBe(false);
    expect(chooseFrame('?frame=on', store)).toBe(true);
    expect(store.data.has(FRAME_KEY)).toBe(false);
    expect(chooseFrame('', store)).toBe(true);
  });

  it('still applies the address when storage is unavailable', () => {
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } };
    expect(chooseFrame('?frame=off', broken)).toBe(false);
    expect(chooseFrame('', broken)).toBe(true);
    expect(chooseFrame('', null)).toBe(true);
  });
});
