import { describe, expect, it } from 'vitest';
import { parseCollected, showNow } from './notifications.js';

// What the service hands the desktop app (GET /api/notifications/pending), checked again before Windows or the page
// sees any of it (2026-10-27; docs/NOTIFICATIONS.md).
const notice = (extra: Record<string, unknown> = {}) => ({ id: 'ntc_0123456789abcdef', kind: 'needs', title: 'Codex · Builder is waiting for an approval', body: 'The owned runtime is waiting for your decision.', target: { kind: 'agent', key: 'codex:abc' }, at: '2026-10-27T12:00:00.000Z', ...extra });

describe('collected notifications', () => {
  it('keeps well-formed notifications and drops anything else', () => {
    const got = parseCollected({ items: [notice(), notice({ id: 'x' }), notice({ id: 'ntc_1111111111111111', kind: 'shell' }), notice({ id: 'ntc_2222222222222222', target: { kind: 'url', url: 'https://example.com' } }), notice({ id: 'ntc_3333333333333333', title: 'x'.repeat(500) }), 'junk'], whenFocused: true });
    expect(got).toEqual({ items: [notice()], whenFocused: true });
    expect(parseCollected({ items: 'nope' })).toBeUndefined();
    expect(parseCollected(null)).toBeUndefined();
    expect(parseCollected({ items: [] })).toEqual({ items: [], whenFocused: false });
  });

  it('never takes more than fifty at once', () => {
    const many = Array.from({ length: 80 }, (_, i) => notice({ id: `ntc_${i.toString(16).padStart(16, '0')}` }));
    expect(parseCollected({ items: many })!.items).toHaveLength(50);
  });
});

describe('when a notification shows', () => {
  it('shows reminders, health warnings and tests always, the rest only while Lattice Aspect is not in front unless chosen', () => {
    expect(showNow({ kind: 'needs' }, false, false)).toBe(true);
    expect(showNow({ kind: 'needs' }, true, false)).toBe(false);
    expect(showNow({ kind: 'reply' }, true, true)).toBe(true);
    expect(showNow({ kind: 'run' }, true, false)).toBe(false);
    expect(showNow({ kind: 'reminder' }, true, false)).toBe(true);
    expect(showNow({ kind: 'health' }, true, false)).toBe(true);
    expect(showNow({ kind: 'test' }, true, false)).toBe(true);
  });

  it('takes a health warning (upgrade plan 1.7), whose click opens the Health list', () => {
    const health = notice({ id: 'ntc_4444444444444444', kind: 'health', title: 'Gateway key “nova” lapses on 2026-11-26 (within a week)', body: 'Run “node scripts/rotate-nova-key.mjs” in the Lattice Aspect folder.', target: { kind: 'health' } });
    expect(parseCollected({ items: [health] })).toEqual({ items: [health], whenFocused: false });
    // its target carries nothing else to the page
    expect(parseCollected({ items: [{ ...health, target: { kind: 'health', url: 'https://example.com' } }] })!.items[0]!.target).toEqual({ kind: 'health' });
  });
});
