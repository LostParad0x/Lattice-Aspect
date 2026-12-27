import { expect, it } from 'vitest';
import { keepEqual } from './structural';

it('hands back the previous value itself when nothing changed', () => {
  const previous = { agents: [{ key: 'a', state: 'idle' }, { key: 'b', state: 'working' }], checkedAt: '10:00' };
  const next = JSON.parse(JSON.stringify(previous));
  expect(keepEqual(previous, next)).toBe(previous);
});

it('keeps every unchanged part and replaces only what changed', () => {
  const previous = { agents: [{ key: 'a', state: 'idle' }, { key: 'b', state: 'working' }], checkedAt: '10:00' };
  const next = { agents: [{ key: 'a', state: 'idle' }, { key: 'b', state: 'working' }], checkedAt: '10:01' };
  const kept = keepEqual(previous, next);
  expect(kept).not.toBe(previous);
  expect(kept).toEqual(next);
  // only the time moved: the list and every row in it are the objects the reader already holds
  expect(kept.agents).toBe(previous.agents);

  const changed = keepEqual(previous, { agents: [{ key: 'a', state: 'idle' }, { key: 'b', state: 'idle' }], checkedAt: '10:00' });
  expect(changed.agents).not.toBe(previous.agents);
  expect(changed.agents[0]).toBe(previous.agents[0]);
  expect(changed.agents[1]).not.toBe(previous.agents[1]);
  expect(changed.agents[1]).toEqual({ key: 'b', state: 'idle' });
});

it('follows the new shape when rows are added, removed or keys go', () => {
  const previous = { rows: [{ id: 1 }, { id: 2 }], gone: true as boolean | undefined };
  const longer = keepEqual(previous, { rows: [{ id: 1 }, { id: 2 }, { id: 3 }], gone: true });
  expect(longer.rows).toHaveLength(3);
  expect(longer.rows[0]).toBe(previous.rows[0]);
  const shorter = keepEqual(previous, { rows: [{ id: 1 }], gone: true });
  expect(shorter.rows).toEqual([{ id: 1 }]);
  expect(shorter.rows).not.toBe(previous.rows);
  const fewerKeys = keepEqual(previous as { rows: Array<{ id: number }>; gone?: boolean }, { rows: [{ id: 1 }, { id: 2 }] });
  expect('gone' in fewerKeys).toBe(false);
  expect(fewerKeys.rows).toBe(previous.rows);
});

it('takes the new value when there was none before, or when the kinds differ', () => {
  expect(keepEqual(undefined, { a: 1 })).toEqual({ a: 1 });
  expect(keepEqual({ a: [1] } as unknown, { a: { b: 1 } })).toEqual({ a: { b: 1 } });
  expect(keepEqual<unknown>([1, 2], null)).toBeNull();
});
