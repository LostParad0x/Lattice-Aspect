import fs from 'node:fs';
import path from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyTally, type IssueCounts, type IssueProjectCounts, type IssueTally } from '@shared/issues';
import { moduleStates } from '@shared/modules';
import type { IssueChange } from '../../queries/live';

/**
 * The count cards, the navigation's Issues entry and Home's Open issues (2026-11-20; docs/ISSUES-RELEASES.md "The count
 * cards"), drawn from fixture counts with the mock's own numbers. Every request the page would make is recorded with its
 * method: drawing, a row's filter, the fold, a project card, the navigation entry and Home's clicks send no change.
 */

const h = vi.hoisted(() => ({
  opened: [] as Array<[string, Record<string, unknown>, Record<string, unknown> | undefined]>,
  params: [] as Array<[string, Record<string, unknown>]>, focused: [] as string[], shown: [] as Array<string | null>,
  ws: undefined as undefined | { id: string; projectId: string | null; teamId?: string; panels: Record<string, { id: string; type: string; params: Record<string, unknown>; context: { mode: string; projectId?: string | null } }> },
  live: [] as Array<(c: IssueChange) => void>,
}));
vi.mock('../../workspaces/dock', () => {
  const main = {
    ws: () => h.ws,
    open: (type: string, params: Record<string, unknown>, opts?: Record<string, unknown>) => { h.opened.push([type, params, opts]); return 'p_new'; },
    setParams: (id: string, patch: Record<string, unknown>) => { h.params.push([id, patch]); },
    focus: (id: string) => { h.focused.push(id); },
  };
  return {
    dock: { open: main.open, focus: main.focus, setContext: () => undefined, showForHome: async (projectId: string | null) => { h.shown.push(projectId); return !!h.ws; }, api: undefined },
    docks: { main },
  };
});
vi.mock('../../queries/live', () => ({ subscribeIssues: (_p: string, fn: (c: IssueChange) => void) => { h.live.push(fn); return () => { h.live = h.live.filter((f) => f !== fn); }; } }));

import { setModules, whereModuleOn } from '../../modules';
import { IssueCountCards, ProjectCountCards } from '../CountCards';
import { compactLine, priorityRows, statusCard, statusRows, togglePatch, typeCard, typeRows, priorityCard } from '../count-view';
import { followCounts, projectsWithOpen, resetIssueCounts } from '../counts';
import { HOME_PROJECTS_MAX, HomeIssues } from '../HomeIssues';
import { openIssuesBoardFromHome } from '../open';
import { countsCompact, readCountsFolded, writeCountsFolded } from '../../panels/IssuesPanel';
import { FRAME_PLACES, ISSUES_PLACE } from '../../workspaces/NavRail';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-20T20:00:00Z');
function tally(s: number[], t: number[], p: number[], facts: Partial<IssueTally['facts']> = {}): IssueTally {
  const x = emptyTally();
  (['inbox', 'backlog', 'ready', 'in-progress', 'blocked', 'testing', 'closed', 'cancelled'] as const).forEach((k, i) => { x.byStatus[k] = s[i] ?? 0; });
  (['bug', 'improvement', 'idea', 'general'] as const).forEach((k, i) => { x.byType[k] = t[i] ?? 0; });
  (['urgent', 'high', 'medium', 'low'] as const).forEach((k, i) => { x.byPriority[k] = p[i] ?? 0; });
  x.total = s.reduce((a, b) => a + b, 0);
  x.open = s.slice(0, 6).reduce((a, b) => a + b, 0);
  x.facts = { urgentBugs: 0, urgentInProgress: 0, highNotStarted: 0, ...facts };
  return x;
}
/** Mock B's sample: 17, 26, 12, 4, 2, 3 open, 9 closed, none cancelled; types 7/16/9/32; priorities 1/4/22/37. */
const B = tally([17, 26, 12, 4, 2, 3, 9, 0], [7, 16, 9, 32], [1, 4, 22, 37], { urgentBugs: 1, urgentInProgress: 1, highNotStarted: 2, oldestOpenBugAt: new Date(NOW - 9 * DAY - 3600_000).toISOString() });
const project = (projectId: string, name: string, prefix: string, t: IssueTally, archived = false): IssueProjectCounts => ({ projectId, name, prefix, archived, ...t });
/** Mock C and D: the owner's numbers that night. */
const AOS = project('aos', 'Lattice Aspect', 'AOS', tally([17, 26, 12, 0, 0, 0, 0, 0], [6, 13, 5, 31], [0, 3, 0, 0]));
const HE = project('he', 'Harbor Echo', 'HE', tally([52, 31, 2, 0, 0, 0, 0, 0], [4, 17, 7, 57], [0, 1, 0, 0]));
const counts = (projects: IssueProjectCounts[]): IssueCounts => ({ projects, totals: projects.reduce((t, p) => { t.open += p.open; t.total += p.total; for (const k of Object.keys(t.byStatus) as Array<keyof IssueTally['byStatus']>) t.byStatus[k] += p.byStatus[k]; return t; }, emptyTally()), at: new Date(NOW).toISOString() });

/** Expands a drawn tree's own function components (none here holds a hook) and lists its elements. */
function elements(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) { for (const n of node) elements(n, out); return out; }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.type === 'function') return elements((el.type as (p: unknown) => ReactNode)(el.props), out);
  out.push(el);
  elements(el.props.children as ReactNode, out);
  return out;
}
const cls = (el: ReactElement<Record<string, unknown>>) => String(el.props.className ?? '');

const requests: Array<{ method: string; url: string }> = [];
beforeEach(() => {
  requests.length = 0; h.opened.length = 0; h.params.length = 0; h.focused.length = 0; h.shown.length = 0; h.ws = undefined; h.live = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => { requests.push({ method: init?.method ?? 'GET', url: String(url) }); return new Response(JSON.stringify(counts([AOS, HE])), { status: 200, headers: { 'content-type': 'application/json' } }); });
  resetIssueCounts();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); setModules(undefined); resetIssueCounts(); });
const changes = () => requests.filter((r) => r.method !== 'GET');

describe('the three cards at the top of the Issues panel (mock B)', () => {
  it('say what the tally holds: the big figures, their units, the second lines and every row with its share, zeros dim', () => {
    expect(statusCard(B)).toEqual({ figure: 64, unit: 'open', aside: '73 in all', sub: '17 in the Inbox · 2 blocked · 3 in Testing' });
    expect(typeCard(B, NOW)).toEqual({ figure: 7, unit: 'bugs', aside: 'open issues', sub: '1 of them urgent · the oldest was filed 9 days ago' });
    expect(priorityCard(B)).toEqual({ figure: 5, unit: 'urgent or high', aside: 'open issues', sub: '1 urgent, in progress · 4 high, 2 not started' });
    // a status's share is of every issue; its bar is of the largest row (Backlog), as the Usage cards draw theirs
    expect(statusRows(B).map((r) => [r.label, r.count, r.share, r.bar])).toEqual([['Inbox', 17, 23, 65], ['Backlog', 26, 36, 100], ['Ready', 12, 16, 46], ['In progress', 4, 5, 15], ['Blocked', 2, 3, 8], ['Testing', 3, 4, 12], ['Closed', 9, 12, 35], ['Cancelled', 0, 0, 0]]);
    expect(typeRows(B).map((r) => [r.label, r.count, r.share])).toEqual([['Bug', 7, 11], ['Improvement', 16, 25], ['Idea', 9, 14], ['General', 32, 50]]);
    expect(priorityRows(B).map((r) => [r.label, r.count, r.share])).toEqual([['Urgent', 1, 2], ['High', 4, 6], ['Medium', 22, 34], ['Low', 37, 58]]);
    const html = renderToStaticMarkup(createElement(IssueCountCards, { tally: B, filter: {}, onToggle: () => undefined, compact: false, now: NOW }));
    for (const words of ['By status', '73 in all', '>64<', '>open<', 'By type', '>7<', '>bugs<', 'By priority', '>5<', 'urgent or high', 'Open means every status but Closed and Cancelled.']) expect(html).toContain(words);
    expect(html).toMatch(/class="ic-row ic-s-cancelled zero"/);
    expect(html).toMatch(/class="ic-row ic-s-blocked"/);
    // every status is written in words beside its colour
    for (const s of ['Inbox', 'Backlog', 'Ready', 'In progress', 'Blocked', 'Testing', 'Closed', 'Cancelled']) expect(html).toContain(`</i>${s}</span>`);
    expect(changes()).toEqual([]);
  });

  it('a row click sets that filter and shows it set; a second click clears it; nothing is sent', () => {
    const asked: Array<[string, string]> = [];
    const draw = (filter: Record<string, string>) => elements(IssueCountCards({ tally: B, filter, onToggle: (k, v) => asked.push([k, v]), compact: false, now: NOW })).filter((e) => cls(e).startsWith('ic-row '));
    const rows = draw({});
    expect(rows).toHaveLength(8 + 4 + 4);
    (rows.find((r) => cls(r).includes('ic-s-blocked'))!.props.onClick as () => void)();
    (rows.find((r) => cls(r).includes('ic-t-bug'))!.props.onClick as () => void)();
    (rows.find((r) => cls(r).includes('ic-p-high'))!.props.onClick as () => void)();
    expect(asked).toEqual([['status', 'blocked'], ['type', 'bug'], ['priority', 'high']]);
    expect(togglePatch({}, 'status', 'blocked')).toEqual({ status: 'blocked' });
    expect(togglePatch({ status: 'blocked' }, 'status', 'blocked')).toEqual({ status: undefined });
    expect(togglePatch({ status: 'blocked' }, 'type', 'bug')).toEqual({ type: 'bug' });
    expect(togglePatch({ priority: 'high' }, 'priority', 'high')).toEqual({ priority: undefined });
    const set = draw({ status: 'blocked' }).find((r) => cls(r).includes('ic-s-blocked'))!;
    expect([cls(set).includes(' on'), set.props['aria-pressed']]).toEqual([true, true]);
    expect(draw({ status: 'blocked' }).filter((r) => r.props['aria-pressed']).length).toBe(1);
    expect(changes()).toEqual([]);
  });

  it('a loading state, an honest empty state, and the one compact line', () => {
    expect(renderToStaticMarkup(createElement(IssueCountCards, { filter: {}, onToggle: () => undefined, compact: false, now: NOW }))).toContain('Reading the counts…');
    expect(renderToStaticMarkup(createElement(IssueCountCards, { tally: emptyTally(), filter: {}, onToggle: () => undefined, compact: false, now: NOW }))).toContain('No issues yet');
    expect(renderToStaticMarkup(createElement(IssueCountCards, { error: 'MODULE_OFF', filter: {}, onToggle: () => undefined, compact: false, now: NOW }))).toContain('The counts could not be read: MODULE_OFF');
    expect(compactLine(B).map((p) => p.text)).toEqual(['64 open', '17 Inbox', '2 Blocked', '3 Testing', '7 bugs', '5 urgent or high']);
    const html = renderToStaticMarkup(createElement(IssueCountCards, { tally: B, filter: { status: 'inbox' }, onToggle: () => undefined, compact: true, now: NOW }));
    expect(html).not.toContain('By status');
    expect(html).toMatch(/class="ic-s-inbox on" aria-pressed="true"/);
  });

  it('the fold is remembered for this viewer (a refused storage reads as unfolded), and narrow or short panels get the line', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
    expect(readCountsFolded()).toBe(false);
    writeCountsFolded(true);
    expect([readCountsFolded(), [...store.keys()]]).toEqual([true, ['aos.issues.counts.folded']]);
    writeCountsFolded(false);
    expect(readCountsFolded()).toBe(false);
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } });
    expect(readCountsFolded()).toBe(false);
    expect(() => writeCountsFolded(true)).not.toThrow();
    const c = (folded: boolean, detail: boolean, width: number, height: number) => countsCompact({ folded, detail, width, height });
    expect(c(false, false, 1640, 900)).toEqual({ compact: false, forced: false });
    expect(c(true, false, 1640, 900)).toEqual({ compact: true, forced: false });
    expect(c(false, false, 1640, 600)).toEqual({ compact: true, forced: true });
    expect(c(false, false, 900, 900)).toEqual({ compact: false, forced: false });
    expect(c(false, false, 900, 760)).toEqual({ compact: true, forced: true });
    expect(c(false, false, 520, 1200)).toEqual({ compact: true, forced: true });
    expect(c(false, true, 1640, 900)).toEqual({ compact: true, forced: true });
    expect(c(false, false, 0, 0)).toEqual({ compact: false, forced: false });
    expect(changes()).toEqual([]);
  });
});

describe('All projects: one card per project (mock C)', () => {
  it('each project with open issues: name, key, open count, the bar, the legend (zero statuses dim) and the chips; a click picks it', () => {
    const picked: string[] = [];
    const html = renderToStaticMarkup(createElement(ProjectCountCards, { projects: [AOS, HE], onPick: (id) => picked.push(id) }));
    for (const words of ['Lattice Aspect', '>AOS<', '>55<', 'Harbor Echo', '>HE<', '>85<', 'open issues', '<b>6</b>bugs', '<b>13</b>improvements', '<b>5</b>ideas', '<b>31</b>general', '<b>3</b>high priority']) expect(html).toContain(words);
    expect(html).toMatch(/class="ic-s-in-progress zero"><i class="ic-dot" aria-hidden="true"><\/i><b>0<\/b>In progress/);
    expect(html).toMatch(/style="flex:17"/);
    const cards = elements(ProjectCountCards({ projects: [AOS, HE], onPick: (id) => picked.push(id) })).filter((e) => cls(e).split(' ').includes('ic-proj'));
    (cards[1]!.props.onClick as () => void)();
    (cards[0]!.props.onKeyDown as (e: unknown) => void)({ key: 'Enter', preventDefault: () => undefined });
    expect(picked).toEqual(['he', 'aos']);
    // projects with no open issue, and archived ones, are not listed; the order is the Inbox, then open
    const quiet = project('lod', 'Lodestone', 'LOD', tally([0, 0, 0, 0, 0, 0, 3, 0], [], []));
    expect(projectsWithOpen(counts([AOS, quiet, HE, project('old', 'Old', 'OLD', tally([5], [], []), true)])).map((p) => p.projectId)).toEqual(['he', 'aos']);
    expect(changes()).toEqual([]);
  });
});

describe('Issues in the main navigation (mock D)', () => {
  it('after Conversations, before Voice; opens the Issues board as its neighbours open theirs; hidden with the module off; nothing sent', () => {
    expect(FRAME_PLACES.map((p) => p.id).slice(0, 5)).toEqual(['workspace', 'agents', 'conversations', 'issues', 'voice']);
    expect(ISSUES_PLACE).toMatchObject({ label: 'Issues', module: 'issues' });
    expect([ISSUES_PLACE.match('issues'), ISSUES_PLACE.match('releases')]).toEqual([true, false]);
    ISSUES_PLACE.open(undefined, false);
    ISSUES_PLACE.open(undefined, true);
    expect(h.opened).toEqual([['issues', { view: 'board' }, {}], ['issues', { view: 'board' }, { another: true }]]);
    expect(whereModuleOn(FRAME_PLACES).some((p) => p.id === 'issues')).toBe(true);
    setModules(moduleStates({ issues: false }));
    expect(whereModuleOn(FRAME_PLACES).map((p) => p.id)).not.toContain('issues');
    expect(changes()).toEqual([]);
  });
});

describe('Open issues on Home (mock D)', () => {
  it('drawn only with open issues: cards sorted by the Inbox then open, at most six then "and N more", and six status tiles', () => {
    expect(renderToStaticMarkup(createElement(HomeIssues))).toBe('');
    resetIssueCounts(counts([project('lod', 'Lodestone', 'LOD', tally([0, 0, 0, 0, 0, 0, 2, 0], [], []))]));
    expect(renderToStaticMarkup(createElement(HomeIssues))).toBe('');
    resetIssueCounts(counts([AOS, HE]));
    const html = renderToStaticMarkup(createElement(HomeIssues));
    expect(html).toContain('<h2>Open issues</h2>');
    expect(html).toContain('2 projects · 140 open · updated just now');
    expect(html.indexOf('Harbor Echo')).toBeLessThan(html.indexOf('Lattice Aspect'));
    expect(html).toContain('6 bugs · 3 high priority<em>Open the Issues board</em>');
    expect(html).toContain('Across your projects');
    expect(html.match(/class="ic-card ic-tile /g)).toHaveLength(6);
    expect(html).toMatch(/ic-tile ic-s-inbox".*?<b class="ic-fig">69<\/b>/);
    expect(html).toMatch(/ic-tile ic-s-blocked zero".*?<b class="ic-fig">0<\/b>.*?<small>none<\/small>/);
    const many = Array.from({ length: 8 }, (_, i) => project(`p${i}`, `Project ${i}`, `P${i}`, tally([i + 1, 1], [], [])));
    resetIssueCounts(counts(many));
    const capped = renderToStaticMarkup(createElement(HomeIssues));
    expect(capped.match(/class="ic-card ic-hproj"/g)).toHaveLength(HOME_PROJECTS_MAX);
    expect(capped).toContain('and 2 more');
    expect(capped.indexOf('Project 7')).toBeLessThan(capped.indexOf('Project 6'));
    setModules(moduleStates({ issues: false }));
    expect(renderToStaticMarkup(createElement(HomeIssues))).toBe('');
    expect(changes()).toEqual([]);
  });

  it('a project card opens a workspace for it with the Issues board in front, adding the panel when there is none; nothing sent', async () => {
    h.ws = { id: 'ws1', projectId: null, panels: { p_tasks: { id: 'p_tasks', type: 'tasks', params: {}, context: { mode: 'follow' } } } };
    expect(await openIssuesBoardFromHome({ projectId: 'he' })).toBe('p_new');
    expect(h.shown).toEqual(['he']);
    expect(h.opened).toEqual([['issues', { view: 'board' }, { another: true, context: { mode: 'pinned', projectId: 'he' } }]]);
    // a panel already showing that project comes forward on the board, filters cleared; one showing another project is left
    h.opened.length = 0;
    h.ws.panels.p_other = { id: 'p_other', type: 'issues', params: {}, context: { mode: 'pinned', projectId: 'aos' } };
    h.ws.panels.p_he = { id: 'p_he', type: 'issues', params: { type: 'bug' }, context: { mode: 'pinned', projectId: 'he' } };
    expect(await openIssuesBoardFromHome({ projectId: 'he' })).toBe('p_he');
    expect(h.params).toEqual([['p_he', { view: 'board', all: undefined, status: undefined, type: undefined, priority: undefined }]]);
    expect(h.focused).toEqual(['p_he']);
    expect(h.opened).toEqual([]);
    // a status tile: the board on every project, filtered to that status
    h.params.length = 0;
    expect(await openIssuesBoardFromHome({ status: 'blocked' })).toBe('p_other');
    expect(h.params).toEqual([['p_other', { view: 'board', all: true, status: 'blocked', type: undefined, priority: undefined }]]);
    // nowhere to land (no workspace could be shown), a bad id, the module off: nothing opens
    h.ws = undefined;
    expect(await openIssuesBoardFromHome({ projectId: 'he' })).toBeUndefined();
    expect(await openIssuesBoardFromHome({ projectId: '../x' })).toBeUndefined();
    setModules(moduleStates({ issues: false }));
    expect(await openIssuesBoardFromHome({ projectId: 'he' })).toBeUndefined();
    expect(changes()).toEqual([]);
  });

  it('waits for the module response before exposing counts to an early navigation reader', async () => {
    vi.resetModules();
    const modules = await import('../../modules');
    const reader = await import('../counts');
    reader.resetIssueCounts(counts([AOS]));
    const Probe = ({ visible }: { visible: boolean }) => createElement('i', null, reader.useIssueCounts(visible).data ? 'on' : 'off');
    const probe = (visible = true) => renderToStaticMarkup(createElement(Probe, { visible }));
    expect(probe()).toBe('<i>off</i>');
    modules.setModules(moduleStates({ issues: false }));
    expect(probe()).toBe('<i>off</i>');
    modules.setModules(moduleStates({ issues: true }));
    expect(probe(false)).toBe('<i>off</i>');
    expect(probe()).toBe('<i>on</i>');
    modules.setModules(undefined);
    expect(probe()).toBe('<i>on</i>');
    reader.resetIssueCounts();
  });

  it('the counts are read when a reader is shown, again (once) after a burst of issue changes, and not at all with none shown', async () => {
    vi.useFakeTimers();
    const stop = followCounts();
    await vi.runAllTimersAsync();
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(['GET /api/issues/counts']);
    for (let i = 0; i < 5; i++) h.live.forEach((fn) => fn({ projectId: 'aos', kind: 'issue', issueId: `i${i}` } as IssueChange));
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(2);
    // a build or release change is not a count's
    h.live.forEach((fn) => fn({ projectId: 'aos', kind: 'build' } as IssueChange));
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(2);
    stop();
    expect(h.live).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests).toHaveLength(2);
    expect(changes()).toEqual([]);
  });
});

describe('one colour per status, everywhere', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');
  it('each status, type and priority has one token, and the chips, column heads, cards and touch view all read it', () => {
    const colors = read('issues/issue-colors.css');
    const tokens = [...colors.matchAll(/--is-(st|ty|pr)-([a-z-]+):\s*([0-9 ]+);/g)].map((m) => [`${m[1]}-${m[2]}`, m[3]!.trim()]);
    expect(Object.fromEntries(tokens)).toMatchObject({
      'st-inbox': '169 112 255', 'st-backlog': '143 155 180', 'st-ready': '108 196 255', 'st-in-progress': '77 141 255',
      'st-blocked': '240 80 110', 'st-testing': '245 166 35', 'st-closed': '56 210 126', 'st-cancelled': '106 101 120',
      'ty-bug': '255 122 144', 'ty-improvement': '108 196 255', 'ty-idea': '169 112 255', 'ty-general': '143 155 180',
      'pr-urgent': '240 80 110', 'pr-high': '245 166 35', 'pr-medium': '108 196 255', 'pr-low': '143 155 180',
    });
    expect(new Set(tokens.map((t) => t[0])).size).toBe(tokens.length);
    for (const s of ['inbox', 'backlog', 'ready', 'in-progress', 'blocked', 'testing', 'closed', 'cancelled']) expect(colors).toContain(`.ic-s-${s} { --c: var(--is-st-${s}); }`);
    // the list's chip and the board's head take the status's colour from it, and keep no colour of their own per status
    const issues = read('issues/issues.css'), touch = read('touch/touch.css');
    expect(issues).toContain("@import './issue-colors.css';");
    expect(issues).not.toMatch(/\.is-status\.s-(blocked|testing|closed|ready|in-progress)\s*[,{][^}]*color/);
    expect(touch).toContain("@import '../issues/issue-colors.css';");
    expect(touch).not.toMatch(/\.tv-st-(blocked|testing|closed)\s*\{[^}]*color/);
    expect(read('issues/Triage.tsx')).toContain('is-status s-${status} ic-s-${status}');
    expect(read('issues/Triage.tsx')).toContain('is-col s-${col} ic-s-${col}');
    for (const f of ['touch/IssueList.tsx', 'touch/IssueView.tsx']) expect(read(f)).toContain('tv-st-${i.status} ic-s-${i.status}');
    expect(statusRows(B).map((r) => r.cls)).toEqual(['inbox', 'backlog', 'ready', 'in-progress', 'blocked', 'testing', 'closed', 'cancelled'].map((s) => `ic-s-${s}`));
  });
});
