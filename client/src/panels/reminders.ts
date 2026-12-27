/**
 * Reminders on checklist items (2026-10-27; docs/NOTIFICATIONS.md): the quick choices offered in Tasks and how a
 * reminder's time reads. The service shows the Windows notification when the time comes, unless the item is done.
 */

export interface ReminderChoice {
  id: string;
  label: string;
  at: Date;
}

/** In an hour; this evening at 18:00 (until 17:00); tomorrow at 9:00; next Monday at 9:00. All in local time. */
export function reminderChoices(now: Date): ReminderChoice[] {
  const on = (days: number, hour: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(hour, 0, 0, 0);
    return d;
  };
  const out: ReminderChoice[] = [{ id: 'hour', label: 'In an hour', at: new Date(now.getTime() + 60 * 60 * 1000) }];
  if (now.getHours() < 17) out.push({ id: 'evening', label: 'This evening', at: on(0, 18) });
  out.push({ id: 'tomorrow', label: 'Tomorrow', at: on(1, 9) });
  out.push({ id: 'week', label: 'Next week', at: on((8 - now.getDay()) % 7 || 7, 9) });
  return out;
}

/** "Today 3:00 PM", "Tomorrow 9:00 AM", "Fri 9:00 AM" within a week, otherwise "Nov 3, 9:00 AM". */
export function reminderLabel(at: Date, now: Date): string {
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(at) - day(now)) / 86_400_000);
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Tomorrow ${time}`;
  if (days === -1) return `Yesterday ${time}`;
  if (days > 1 && days < 7) return `${at.toLocaleDateString([], { weekday: 'short' })} ${time}`;
  return `${at.toLocaleDateString([], { month: 'short', day: 'numeric', ...(at.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })}, ${time}`;
}

/** What a datetime-local input shows for a time: local, to the minute. */
export function localInputValue(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
