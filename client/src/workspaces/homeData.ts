import type { TaskItem, TaskList } from './api';
import { DIGEST_ORDER, DIGEST_STATE_WORD, type Digest, type DigestEntry, type DigestState } from '@shared/digest';

/**
 * The Home screen's own readings (the owner, 2026-11-07), as plain
 * functions the component renders and the tests check: the clock, the 30-day rule the server applied (kept here too, so
 * a cached answer never shows a project that has since gone quiet), the news split into today and this week, and the
 * open to-do items across the app's checklists. Nothing here reads or changes anything.
 */

/** The owner’s rule: a project untouched for 30 days or more is off Home. The service applies it (server/home/service.ts); the page applies it again to what it holds. */
export const ACTIVE_DAYS = 30;
export const ACTIVE_WINDOW_MS = ACTIVE_DAYS * 86_400_000;

export interface HomeProject {
  id: string;
  name: string;
  kind: string;
  description: string;
  touchedAt: string;
  via: 'session' | 'commit' | 'note';
  working: number;
  idle: number;
  lastCommit?: { at: string; subject: string };
  evidence?: string;
}
export interface HomeProjects {
  checkedAt: string;
  days: number;
  projects: HomeProject[];
  quiet: number;
}

export interface NewsItem {
  id: string;
  title: string;
  link?: string;
  source: string;
  publishedAt: string;
}
export interface NewsStatus {
  enabled: boolean;
  refreshMinutes: number;
  refreshing: boolean;
  fetchedAt?: string;
  configChanged?: boolean;
  feeds: Array<{ name: string; url: string; kind?: 'feed' | 'page'; fetchedAt?: string; count: number; error?: string }>;
  items: NewsItem[];
}

/** A project is active when its last touch is inside the window; a touch exactly ACTIVE_DAYS ago is not. */
export function activeWithin(touchedAt: string, nowMs: number, days = ACTIVE_DAYS): boolean {
  const t = Date.parse(touchedAt);
  return !Number.isNaN(t) && nowMs - t < days * 86_400_000;
}

/** The server's list with the rule applied again at `nowMs` (its reading may be minutes old), newest touch first. */
export function activeProjects(list: readonly HomeProject[], nowMs: number): HomeProject[] {
  return list.filter((p) => activeWithin(p.touchedAt, nowMs)).sort((a, b) => b.touchedAt.localeCompare(a.touchedAt) || a.name.localeCompare(b.name));
}

/** "3 h ago", "just now": how long since, in a row ("now" alone would read "now ago"). */
export function agoWord(sinceWord: string): string {
  return sinceWord === 'now' ? 'just now' : sinceWord ? `${sinceWord} ago` : '';
}

/** "touched 3 h ago · a commit", the touch said in the project's row. */
export const VIA_WORD: Record<HomeProject['via'], string> = { session: 'an agent session', commit: 'a commit', note: 'its note' };

// ---------------------------------------------------------------- the clock

export interface ClockParts {
  /** "14:05" in a 24-hour locale, "2:05" in a 12-hour one (the period comes apart, so it can be set smaller). */
  time: string;
  /** "PM" in a 12-hour locale, "" in a 24-hour one. */
  period: string;
  /** The seconds alone, so they can be set smaller than the time. */
  seconds: string;
  /** "Saturday" */
  weekday: string;
  /** "7 November 2026" */
  date: string;
  /** Machine-readable, for <time dateTime>. */
  iso: string;
}

/** The clock's words for a moment, in the page's locale (the OS's: Windows' own settings decide 12 or 24 hours). */
export function clockParts(at: Date, locale?: string): ClockParts {
  const parts = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).formatToParts(at);
  const period = parts.find((p) => p.type === 'dayPeriod')?.value ?? '';
  const time = parts.filter((p) => p.type !== 'dayPeriod').map((p) => p.value).join('').trim();
  const seconds = String(at.getSeconds()).padStart(2, '0');
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(at);
  const date = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric' }).format(at);
  return { time, period, seconds, weekday, date, iso: at.toISOString() };
}

/** Milliseconds until the next whole second, so the clock ticks on the second rather than drifting. */
export function untilNextSecond(nowMs: number): number {
  return 1000 - (nowMs % 1000) || 1000;
}

// ---------------------------------------------------------------- the news

/** The local day an instant falls in, YYYY-MM-DD. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Today's items (the local calendar day), then the rest of the last seven days; each newest first, deduplicated by id. */
export function newsBuckets(items: readonly NewsItem[], nowMs: number): { today: NewsItem[]; week: NewsItem[] } {
  const todayKey = localDay(nowMs);
  const weekFrom = nowMs - 7 * 86_400_000;
  const seen = new Set<string>();
  const today: NewsItem[] = [], week: NewsItem[] = [];
  for (const it of [...items].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    const t = Date.parse(it.publishedAt);
    if (Number.isNaN(t) || t > nowMs + 3_600_000) continue;
    if (localDay(t) === todayKey) today.push(it);
    else if (t >= weekFrom) week.push(it);
  }
  return { today, week };
}

// ---------------------------------------------------------------- the to-do list

/** The checklist Home adds to: the one named "To-do" with no project, when there is one. */
export const HOME_LIST_TITLE = 'To-do';
export const isHomeList = (l: Pick<TaskList, 'title' | 'projectId'>) => l.title.trim().toLowerCase() === HOME_LIST_TITLE.toLowerCase() && !l.projectId;

export interface OpenTodo {
  list: TaskList;
  item: TaskItem;
}

/**
 * Every open item across the app's checklists: Home's own list first, then the others by their list's last change; inside
 * a list, a reminder due soonest first, then the order the owner gave them. Done items are left out.
 */
export function openTodos(lists: readonly TaskList[]): OpenTodo[] {
  const ordered = [...lists].sort((a, b) => Number(isHomeList(b)) - Number(isHomeList(a)) || b.updatedAt.localeCompare(a.updatedAt));
  const out: OpenTodo[] = [];
  for (const list of ordered) {
    const items = list.items.filter((i) => !i.done);
    const due = items.filter((i) => i.remindAt).sort((a, b) => a.remindAt!.localeCompare(b.remindAt!));
    for (const item of [...due, ...items.filter((i) => !i.remindAt)]) out.push({ list, item });
  }
  return out;
}

// ---------------------------------------------------------------- since you were last here (upgrade plan 2.5)

/**
 * The entries the region shows: those after "seen" was pressed at `clearedAt` (the next reading starts after it anyway),
 * and none at all when every one left is only still working, since the thread cards already say that. So "seen" clears
 * the region until something finishes, fails, stops, goes quiet or asks for the owner.
 */
export function digestToShow(d: Pick<Digest, 'entries'>, clearedAt?: string): DigestEntry[] {
  const left = clearedAt ? d.entries.filter((e) => e.at > clearedAt) : d.entries;
  return left.some((e) => e.state !== 'working') ? left : [];
}

/** "2 finished · 1 failed · 1 waiting on you", in the order Home lists them. */
export function digestCountWords(entries: readonly DigestEntry[]): string {
  const n = new Map<DigestState, number>();
  for (const e of entries) n.set(e.state, (n.get(e.state) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => DIGEST_ORDER[a[0]] - DIGEST_ORDER[b[0]]).map(([s, k]) => `${k} ${DIGEST_STATE_WORD[s]}`).join(' · ');
}

/** An entry's figures, each only when known: "3 turns", "4 files changed", "2 tests reported". */
export function digestFigures(e: DigestEntry): string[] {
  const out: string[] = [];
  if (e.turns !== undefined) out.push(`${e.turns} turn${e.turns === 1 ? '' : 's'}`);
  const files = e.team ? e.team.changes.length + e.team.moreChanges : 0, tests = e.team ? e.team.tests.length + e.team.moreTests : 0;
  if (files) out.push(`${files} file${files === 1 ? '' : 's'} changed`);
  if (tests) out.push(`${tests} test${tests === 1 ? '' : 's'} reported`);
  return out;
}

/** "since 23:14", or "since Mon 23:14" when that was another day. */
export function sinceWords(sinceIso: string, nowMs: number): string {
  const t = Date.parse(sinceIso);
  if (Number.isNaN(t)) return '';
  const time = new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return localDay(t) === localDay(nowMs) ? `since ${time}` : `since ${new Date(t).toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** "3 h ago", "just now" (the same words as the thread cards'). */
export function agoFrom(iso: string | undefined, nowMs: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return '';
  const m = Math.floor(Math.max(0, nowMs - t) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

/** "3 open · 1 due today", or "Nothing open". */
export function todoWords(todos: readonly OpenTodo[], nowMs: number): string {
  if (!todos.length) return 'Nothing open';
  const dueToday = todos.filter((t) => t.item.remindAt && localDay(Date.parse(t.item.remindAt)) === localDay(nowMs)).length;
  return `${todos.length} open${dueToday ? ` · ${dueToday} due today` : ''}`;
}
