import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACTIVE_DAYS, activeProjects, activeWithin, agoWord, clockParts, isHomeList, localDay, newsBuckets, openTodos, todoWords, untilNextSecond, type HomeProject } from '../homeData';
import type { TaskList } from '../api';

/**
 * Home (the owner, 2026-11-07): the clock, the 30-day rule on what the page holds, the news split into today and the week, and
 * the open to-do items. The shell shows Home in the dock's place when no workspace is open.
 */
const NOW = Date.parse('2026-11-07T15:04:09.250Z');
const daysAgo = (d: number, ms = 0) => new Date(NOW - d * 86_400_000 - ms).toISOString();
const project = (id: string, touchedAt: string, extra: Partial<HomeProject> = {}): HomeProject => ({ id, name: id, kind: 'software', description: '', touchedAt, via: 'session', working: 0, idle: 0, ...extra });

describe('the clock', () => {
  it('says the time, the seconds apart, the weekday and the date in the locale asked for', () => {
    const at = new Date(2026, 10, 7, 14, 5, 9);
    const en = clockParts(at, 'en-GB');
    expect(en).toEqual({ time: '14:05', period: '', seconds: '09', weekday: 'Saturday', date: '7 November 2026', iso: at.toISOString() });
    const us = clockParts(at, 'en-US');
    expect([us.time, us.period]).toEqual(['2:05', 'PM']);
    expect(us.date).toBe('November 7, 2026');
    expect([agoWord('now'), agoWord('3 min'), agoWord('')]).toEqual(['just now', '3 min ago', '']);
  });

  it('ticks on the second rather than drifting', () => {
    expect(untilNextSecond(NOW)).toBe(750);
    expect(untilNextSecond(Date.parse('2026-11-07T15:04:10.000Z'))).toBe(1000);
  });
});

describe('the 30-day rule, applied again on the page', () => {
  it('keeps a project touched inside the window and drops one touched 30 days ago or earlier', () => {
    expect(ACTIVE_DAYS).toBe(30);
    expect(activeWithin(daysAgo(29), NOW)).toBe(true);
    expect(activeWithin(daysAgo(30, -1000), NOW), 'a second inside').toBe(true);
    expect(activeWithin(daysAgo(30), NOW), 'exactly 30 days').toBe(false);
    expect(activeWithin(daysAgo(31), NOW)).toBe(false);
    expect(activeWithin('not a date', NOW)).toBe(false);
  });

  it('orders the newest touch first and drops what went quiet since the service answered', () => {
    const list = [project('b', daysAgo(10)), project('a', daysAgo(1)), project('old', daysAgo(45)), project('edge', daysAgo(30))];
    expect(activeProjects(list, NOW).map((p) => p.id)).toEqual(['a', 'b']);
    // the same answer, read 20 days later: "b" is 30 days old now and leaves without another reading
    expect(activeProjects(list, NOW + 20 * 86_400_000).map((p) => p.id)).toEqual(['a']);
  });
});

describe('the news, today and this week', () => {
  const item = (id: string, at: string, source = 'S') => ({ id, title: id, source, publishedAt: at, link: `https://x.test/${id}` });
  it('splits by the local calendar day, keeps seven days, newest first, each item once, nothing from the future', () => {
    const todayMs = new Date(2026, 10, 7, 9, 0, 0).getTime();
    const now = new Date(2026, 10, 7, 15, 0, 0).getTime();
    const items = [
      item('yesterday', new Date(2026, 10, 6, 23, 30).toISOString()),
      item('this-morning', new Date(todayMs).toISOString()),
      item('this-morning', new Date(todayMs).toISOString(), 'again'),
      item('noon', new Date(2026, 10, 7, 12, 0).toISOString()),
      item('six-days', new Date(2026, 10, 1, 16, 0).toISOString()),
      item('eight-days', new Date(2026, 9, 30, 12, 0).toISOString()),
      item('future', new Date(2026, 10, 9, 12, 0).toISOString()),
    ];
    const b = newsBuckets(items, now);
    expect(b.today.map((i) => i.id)).toEqual(['noon', 'this-morning']);
    expect(b.week.map((i) => i.id)).toEqual(['yesterday', 'six-days']);
    expect(localDay(now)).toBe('2026-11-07');
  });
});

describe('the to-do list over the app’s checklists', () => {
  const list = (id: string, title: string, items: Array<{ id: string; text: string; done?: boolean; remindAt?: string }>, extra: Partial<TaskList> = {}): TaskList => ({ id, title, projectId: null, workspaceId: null, items: items.map((i) => ({ done: false, createdAt: daysAgo(1), ...i })), createdAt: daysAgo(2), updatedAt: daysAgo(1), revision: 1, ...extra });
  it('lists open items only, Home’s own list first, reminders due soonest first, and counts what is due today', () => {
    const lists = [
      list('l1', 'Release', [{ id: 'r1', text: 'Tag it' }, { id: 'r2', text: 'Done one', done: true }], { updatedAt: daysAgo(0, 1000), projectId: 'p1' }),
      list('l2', 'To-do', [{ id: 't1', text: 'Later', remindAt: daysAgo(-3) }, { id: 't2', text: 'Plain' }, { id: 't3', text: 'Soon', remindAt: new Date(NOW + 3_600_000).toISOString() }]),
      list('l3', 'to-do', [{ id: 'x', text: 'Not Home: it has a project' }], { projectId: 'p1' }),
    ];
    const todos = openTodos(lists);
    expect(todos.map((t) => t.item.id)).toEqual(['t3', 't1', 't2', 'r1', 'x']);
    expect(isHomeList(lists[1]!)).toBe(true);
    expect(isHomeList(lists[2]!)).toBe(false);
    expect(todoWords(todos, NOW)).toBe('5 open · 1 due today');
    expect(todoWords([], NOW)).toBe('Nothing open');
  });
});

describe('the shell', () => {
  it('shows Home in the dock’s place when no workspace is open, with the starting points kept on it (rule 7)', () => {
    // the dock's place with no workspace open is HomeOrStart since upgrade plan 5.4: Home, or the beginner's first screen
    // while that view is on (rendered in workspaces/__tests__/beginner-path.test.ts)
    const shell = fs.readFileSync(path.resolve(__dirname, '../Shell.tsx'), 'utf8');
    expect(shell).toMatch(/<HomeOrStart first=\{count === 0\}/);
    expect(fs.readFileSync(path.resolve(__dirname, '../HomeOrStart.tsx'), 'utf8')).toMatch(/<Home first=\{first\} \/>/);
    expect(shell).not.toMatch(/Set up your first workspace|sw-onboard/);
    const home = fs.readFileSync(path.resolve(__dirname, '../Home.tsx'), 'utf8');
    expect(home).toMatch(/startingPoints\(/);
    expect(home).toMatch(/dock\.createFromTemplate\(t\.id\)/);
    // nothing on Home sends, starts, grants or retargets: the only writes are to checklists and the news cache
    expect(home).not.toMatch(/\/api\/(agents\/new|managed\/[a-z-]+\/send|rooms|orchestration|grants|remote)/);
    expect(home).not.toMatch(/managedApi\.(start|send|resume)|roomsApi|dispatch/);
  });
});
