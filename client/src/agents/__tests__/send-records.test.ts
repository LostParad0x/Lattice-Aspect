import { describe, expect, it } from 'vitest';
import type { ManagedAction } from '@shared/unified';
import { latestTurn, sendRecords, sessionWarning } from '../send-records';

let n = 0;
const send = (delivery: ManagedAction['delivery'], extra: Partial<ManagedAction> = {}): ManagedAction => ({ id: `a${++n}`, key: `k${n}`, digest: 'd', sessionId: 's', kind: 'send', delivery, createdAt: '2026-10-30T12:00:00Z', updatedAt: '2026-10-30T12:00:00Z', text: `text ${n}`, ...extra });
const ran = (delivery: ManagedAction['delivery'] = 'acknowledged') => send(delivery, { generation: 'g' });
const ids = (list: ManagedAction[]) => list.map((a) => a.id);

describe('a managed conversation’s send records (2026-10-30)', () => {
  it('keeps a refused send current while it is the latest thing that happened', () => {
    const refused = send('failed', { error: 'Refused before any input' });
    expect(sendRecords([refused])).toEqual({ current: [refused], earlier: [] });
    const before = ran(), second = send('failed');
    expect(sendRecords([before, second])).toEqual({ current: [second], earlier: [] });
  });

  it('moves a refused send to earlier once a later turn has started, and keeps its text reachable', () => {
    const refused = send('failed', { error: 'Refused before any input' });
    for (const later of [ran('transmitting'), ran('acknowledged')]) {
      const { current, earlier } = sendRecords([refused, later]);
      expect(earlier).toEqual([refused]);
      expect(earlier[0]!.text).toBe(refused.text);
      expect(ids(current)).toEqual(later.delivery === 'transmitting' ? [later.id] : []);
    }
  });

  it('counts a turn that started and then failed: that failure is current and what came before it is earlier', () => {
    const first = send('failed'), second = ran('failed');
    expect(sendRecords([first, second])).toEqual({ current: [second], earlier: [first] });
  });

  it('keeps repeated attempts current when no turn started between or after them', () => {
    const one = send('failed'), two = send('held'), three = send('cancelled');
    expect(sendRecords([one, two, three])).toEqual({ current: [one, two, three], earlier: [] });
  });

  it('does not let a later refusal or a queued message hide what came before it', () => {
    const old = send('failed'), turn = ran(), refused = send('failed'), queued = send('pending');
    expect(sendRecords([old, turn, refused, queued])).toEqual({ current: [refused, queued], earlier: [old] });
  });

  it('treats every retained state alike, including a delivery left unknown after the user recorded a verdict', () => {
    const records = [send('cancelled'), send('held'), ran('unknown'), send('failed')], later = ran();
    expect(sendRecords([...records, later])).toEqual({ current: [], earlier: records });
  });

  it('never moves a message that is still queued or going out', () => {
    const queued = send('pending'), going = send('transmitting', { generation: 'old' }), later = ran();
    expect(sendRecords([queued, going, later])).toEqual({ current: [queued, going], earlier: [] });
  });

  it('ignores interrupts and answers: neither starts a turn, nor is either a send record', () => {
    const refused = send('failed');
    const interrupt = send('failed', { kind: 'interrupt', generation: 'g' }), answer = send('acknowledged', { kind: 'answer', generation: 'g' });
    expect(sendRecords([refused, interrupt, answer])).toEqual({ current: [refused], earlier: [] });
  });

  it('keeps the newest ten records across both groups', () => {
    const old = Array.from({ length: 12 }, () => send('failed'));
    const { current, earlier } = sendRecords([...old, ran()]);
    expect(current).toEqual([]);
    expect(earlier).toEqual(old.slice(-10));
  });

  it('shows the session’s error only while no turn is under way', () => {
    for (const execution of ['failed', 'unknown', 'interrupted', 'finished', 'idle'] as const) expect(sessionWarning({ execution, error: 'Refused' })).toBe('Refused');
    for (const execution of ['starting', 'running', 'awaiting-approval', 'awaiting-input', 'interrupt-requested'] as const) expect(sessionWarning({ execution, error: 'Refused' })).toBeUndefined();
    expect(sessionWarning({ execution: 'failed' })).toBeUndefined();
  });

  it('names the turn to watch only when the newest started send is going out or went through', () => {
    const refused = send('failed'), first = ran(), second = ran('transmitting');
    expect(latestTurn([refused])).toBeUndefined();
    expect(latestTurn([refused, first])).toBe(first.id);
    expect(latestTurn([refused, first, second])).toBe(second.id);
    expect(latestTurn([first, send('failed')])).toBe(first.id);
    expect(latestTurn([first, ran('failed')])).toBeUndefined();
    expect(latestTurn([first, send('acknowledged', { kind: 'answer', generation: 'g' })])).toBe(first.id);
  });
});
