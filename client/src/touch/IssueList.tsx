import { useCallback, useEffect, useRef, useState } from 'react';
import { ISSUE_STATUS_LABEL, ISSUE_TYPES, OPEN_STATUSES, type IssueListItem, type IssueListPage, type IssueProjectSummary, type IssueStatus, type IssueType } from '@shared/issues';
import { issuesApi } from '../issues/api';
import type { TouchSession } from './session';
import { Choice, PRIORITY_LABEL, SavedHere, TYPE_LABEL, day } from './ui';

/**
 * The issue list (docs/issues/notes/E.md "List"): search, a project, status and type filters, 25 at a time with "Load
 * more". The first page of each filter is kept on the device (cache.ts) so a phone that loses the PC still shows what it
 * last fetched, dated. Filters and what was loaded live for the page's life, so coming back from an issue keeps the place.
 */
export type StatusGroup = 'open' | 'testing' | 'closed' | 'all';
export interface ListFilters { projectId: string; status: StatusGroup; type: IssueType | 'all'; text: string }
const GROUP: Record<StatusGroup, readonly IssueStatus[] | undefined> = { open: OPEN_STATUSES, testing: ['testing'], closed: ['closed', 'cancelled'], all: undefined };
const PAGE = 25;

const memory: { filters: ListFilters; items: IssueListItem[]; total?: number; next?: string; at?: string; cachedAt?: string; key?: string } = { filters: { projectId: '', status: 'open', type: 'all', text: '' }, items: [] };
export const listKey = (f: ListFilters) => JSON.stringify([f.projectId, f.status, f.type, f.text.trim().toLowerCase()]);

export function IssueList({ session, projects, selected, refresh, onOpen }: { session: TouchSession; projects?: IssueProjectSummary[]; selected?: string; refresh: number; onOpen: (projectId: string, issueId: string) => void }) {
  const [filters, setFilters] = useState<ListFilters>(memory.filters);
  const [text, setText] = useState(memory.filters.text);
  const [state, setState] = useState(() => ({ items: memory.items, total: memory.total, next: memory.next, cachedAt: memory.cachedAt, loading: false, error: '' }));
  const seq = useRef(0);

  const load = useCallback(async (f: ListFilters, cursor?: string) => {
    const mine = ++seq.current;
    setState((s) => ({ ...s, loading: true, error: '' }));
    try {
      const page: IssueListPage = await issuesApi.list({ ...(f.projectId ? { projectId: f.projectId } : {}), ...(GROUP[f.status] ? { status: [...GROUP[f.status]!] } : {}), ...(f.type !== 'all' ? { type: [f.type] } : {}), ...(f.text.trim() ? { text: f.text.trim().slice(0, 200) } : {}), sort: 'updated', limit: PAGE, ...(cursor ? { cursor } : {}) });
      if (mine !== seq.current) return;
      session.ok();
      if (!cursor) session.cache.put('list', listKey(f), page);
      const items = cursor ? [...memory.items, ...page.items] : page.items;
      Object.assign(memory, { items, total: page.total, next: page.nextCursor, cachedAt: undefined, key: listKey(f) });
      setState({ items, total: page.total, next: page.nextCursor, cachedAt: undefined, loading: false, error: '' });
    } catch (error) {
      if (mine !== seq.current) return;
      session.note(error);
      const cached = !cursor ? session.cache.get<IssueListPage>('list', listKey(f)) : undefined;
      if (cached) {
        Object.assign(memory, { items: cached.value.items, total: cached.value.total, next: undefined, cachedAt: cached.at, key: listKey(f) });
        setState({ items: cached.value.items, total: cached.value.total, next: undefined, cachedAt: cached.at, loading: false, error: '' });
      } else setState((s) => ({ ...s, loading: false, error: (error as Error).message || 'The list could not be fetched.' }));
    }
  }, [session]);

  // a change of filter loads its first page (typing waits a moment); coming back with the same filter keeps what was loaded
  useEffect(() => {
    memory.filters = filters;
    if (memory.key === listKey(filters) && memory.items.length) return;
    const t = setTimeout(() => void load(filters), filters.text ? 300 : 0);
    return () => clearTimeout(t);
  }, [filters, load]);
  useEffect(() => { const t = setTimeout(() => setFilters((f) => (f.text === text ? f : { ...f, text })), 300); return () => clearTimeout(t); }, [text]);
  // the header's Refresh
  const first = useRef(refresh);
  useEffect(() => { if (refresh !== first.current) void load(memory.filters); }, [refresh, load]);

  const live = (projects ?? []).filter((p) => !p.archived);
  return (
    <div className="tv-list">
      <div className="tv-filters">
        <label className="tv-field tv-search">
          <span className="tv-sr">Search issues</span>
          <input type="search" value={text} placeholder="Search titles, keys, text" enterKeyHint="search" onChange={(e) => setText(e.target.value)} />
        </label>
        <label className="tv-field">
          <span className="tv-sr">Project</span>
          <select value={filters.projectId} onChange={(e) => setFilters({ ...filters, projectId: e.target.value })}>
            <option value="">All projects</option>
            {live.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
          </select>
        </label>
        <Choice label="Status" value={filters.status} options={[{ value: 'open', label: 'Open' }, { value: 'testing', label: 'Testing' }, { value: 'closed', label: 'Closed' }, { value: 'all', label: 'All' }]} onChange={(status) => setFilters({ ...filters, status })} />
        <Choice label="Type" value={filters.type} options={[{ value: 'all' as const, label: 'All types' }, ...ISSUE_TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] }))]} onChange={(type) => setFilters({ ...filters, type })} />
      </div>

      {state.cachedAt ? <SavedHere at={state.cachedAt} /> : null}
      {state.error ? <p className="tv-error" role="alert">{state.error} <button type="button" className="tv-btn" onClick={() => void load(filters)}>Try again</button></p> : null}
      <div className="tv-list-head" aria-live="polite">{state.loading && !state.items.length ? 'Loading…' : state.total !== undefined ? `${state.total} issue${state.total === 1 ? '' : 's'}` : ''}</div>

      <ul className="tv-rows" aria-label="Issues">
        {state.items.map((i) => (
          <li key={`${i.projectId}/${i.id}`}>
            <button type="button" className={`tv-row${selected === `${i.projectId}/${i.id}` ? ' on' : ''}`} aria-current={selected === `${i.projectId}/${i.id}` ? 'true' : undefined} onClick={() => onOpen(i.projectId, i.id)}>
              <span className="tv-row-top"><span className="tv-key">{i.key}</span><span className={`tv-status tv-st-${i.status} ic-s-${i.status}`}>{ISSUE_STATUS_LABEL[i.status]}</span></span>
              <span className="tv-row-title">{i.title}</span>
              <span className="tv-row-meta">{[TYPE_LABEL[i.type], i.priority !== 'none' ? PRIORITY_LABEL[i.priority] : '', filters.projectId ? '' : i.projectName, i.evidence ? `${i.evidence} file${i.evidence === 1 ? '' : 's'}` : '', `updated ${day(i.updatedAt)}`].filter(Boolean).join(' · ')}</span>
            </button>
          </li>
        ))}
      </ul>
      {!state.loading && !state.items.length && !state.error ? <p className="tv-empty">No issues match.</p> : null}
      {state.next ? <button type="button" className="tv-btn tv-wide" disabled={state.loading} onClick={() => void load(filters, state.next)}>{state.loading ? 'Loading…' : 'Load more'}</button> : null}
    </div>
  );
}

/** For the session: forget what the list holds in memory (revocation). */
export function forgetList(): void { Object.assign(memory, { items: [], total: undefined, next: undefined, cachedAt: undefined, key: undefined }); }
