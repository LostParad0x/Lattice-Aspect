import { describe, expect, it } from 'vitest';
import { localInputValue, reminderChoices, reminderLabel } from '../reminders';

// Reminders on checklist items (2026-10-27): the quick choices and how a time reads, all in local time.
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
const time = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

describe('reminder choices', () => {
  it('offers an hour from now, this evening until five, tomorrow morning and next Monday', () => {
    const now = at(2026, 10, 27, 14, 20); // a Tuesday
    expect(reminderChoices(now).map((c) => [c.id, c.at.getTime()])).toEqual([
      ['hour', at(2026, 10, 27, 15, 20).getTime()],
      ['evening', at(2026, 10, 27, 18).getTime()],
      ['tomorrow', at(2026, 10, 28, 9).getTime()],
      ['week', at(2026, 11, 2, 9).getTime()],
    ]);
    expect(reminderChoices(at(2026, 10, 27, 17, 30)).map((c) => c.id), 'no "this evening" after five').toEqual(['hour', 'tomorrow', 'week']);
    expect(reminderChoices(at(2026, 11, 2, 8)).find((c) => c.id === 'week')!.at.getTime(), 'on a Monday, next week is the Monday after').toBe(at(2026, 11, 9, 9).getTime());
    expect(reminderChoices(at(2026, 11, 1, 10)).find((c) => c.id === 'week')!.at.getTime(), 'on a Sunday, the next day').toBe(at(2026, 11, 2, 9).getTime());
  });
});

describe('how a reminder reads', () => {
  const now = at(2026, 10, 27, 14, 20);
  it('says today, tomorrow and yesterday, the weekday within a week and the date beyond', () => {
    const today = at(2026, 10, 27, 18);
    expect(reminderLabel(today, now)).toBe(`Today ${time(today)}`);
    const tomorrow = at(2026, 10, 28, 9);
    expect(reminderLabel(tomorrow, now)).toBe(`Tomorrow ${time(tomorrow)}`);
    expect(reminderLabel(at(2026, 10, 26, 9), now)).toBe(`Yesterday ${time(at(2026, 10, 26, 9))}`);
    const friday = at(2026, 10, 30, 9);
    expect(reminderLabel(friday, now)).toBe(`${friday.toLocaleDateString([], { weekday: 'short' })} ${time(friday)}`);
    const later = at(2026, 11, 20, 9);
    expect(reminderLabel(later, now)).toBe(`${later.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time(later)}`);
    expect(reminderLabel(at(2027, 1, 5, 9), now)).toContain('2027');
  });

  it('fills a date and time field with the local time, to the minute', () => {
    expect(localInputValue(at(2026, 3, 4, 5, 6))).toBe('2026-03-04T05:06');
    expect(new Date(localInputValue(at(2026, 11, 2, 9, 30))).getTime()).toBe(at(2026, 11, 2, 9, 30).getTime());
  });
});
