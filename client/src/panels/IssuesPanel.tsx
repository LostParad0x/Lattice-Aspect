import { useEffect, useMemo, useState } from 'react';
import { Bug, FileInput, FilePlus2, LayoutList, ListPlus, PackageOpen, Search, SquareKanban, X } from 'lucide-react';
import { BUNDLE_LIMITS } from '@shared/issue-bundle';
import { OPEN_STATUSES, verifiedStrongly, type IssueListItem, type IssuePriority, type IssueQuery, type IssueStatus, type IssueType } from '@shared/issues';
import type { PanelProps } from './types';
import { useLiveProjects } from '../workspaces/hooks';
import { useApp } from '../store';
import { issuesApi } from '../issues/api';
import { conflictOf } from '../issues/edit';
import { useIssueList, useIssueProjects, useTeams, useVersions } from '../issues/data';
import { listDraftIds, newDraft, useDraft, type CaptureDraft } from '../issues/drafts';
import { IssueBundleExportDialog, IssueFileImportDialog, IssueResultsImportDialog } from '../issues/bundle';
import { onIssueDialog, takeIssueDialog } from '../issues/dialogs';
import { IssueDetailView } from '../issues/IssueDetailView';
import { QuickCapture, type CaptureProject } from '../issues/QuickCapture';
import { TransitionForm, type TransitionTarget } from '../issues/Transition';
import { Board, ListRows } from '../issues/Triage';
import { moveIsPlain, PRIORITIES, PRIORITY_LABEL, statusLabel, STATUSES, TYPE_LABEL, TYPES } from '../issues/view';
import { projectsWithOpen, projectTally, useIssueCounts } from '../issues/counts';
import { IssueCountCards, ProjectCountCards } from '../issues/CountCards';
import { dock } from '../workspaces/dock';
import { togglePatch, type CountKind } from '../issues/count-view';
import '../issues/issues.css';

/** The viewer's fold of the count cards (2026-11-20), kept on this PC only; a refused storage reads as unfolded. */
const FOLD_KEY = 'aos.issues.counts.folded';
export function readCountsFolded(): boolean {
  try { return globalThis.localStorage?.getItem(FOLD_KEY) === '1'; } catch { return false; }
}
export function writeCountsFolded(folded: boolean): void {
  try { if (folded) globalThis.localStorage?.setItem(FOLD_KEY, '1'); else globalThis.localStorage?.removeItem(FOLD_KEY); } catch { /* kept for this view only */ }
}
/**
 * When the cards give way to their one compact line (2026-11-20): folded by the viewer, an issue open beside the list,
 * the panel narrower than 640 px, or shorter than the cards and a usable list need (680 px with three across, 820 px when
 * the cards stand two and one below 1100 px). Unmeasured (0 × 0, as in a test) counts as roomy.
 */
export function countsCompact(o: { folded: boolean; detail: boolean; width: number; height: number }): { compact: boolean; forced: boolean } {
  const measured = o.width > 0 && o.height > 0;
  const forced = o.detail || (measured && (o.width < 640 || o.height < (o.width >= 1100 ? 680 : 820)));
  return { compact: o.folded || forced, forced };
}
/** The panel's own size, followed while it is shown (layout only). */
function useSize(el: HTMLElement | null): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => { const r = e!.contentRect; setSize((s) => (Math.abs(s.width - r.width) < 1 && Math.abs(s.height - r.height) < 1 ? s : { width: Math.round(r.width), height: Math.round(r.height) })); });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return size;
}

/**
 * Issues (2026-11-19, package B1; docs/issues/notes/B1.md): a project's issues as a searchable list or a board by status,
 * one issue's detail beside it (or alone when the panel is narrow), and quick capture. It follows the workspace's project
 * or is pinned to one, and offers every project at once with each row's project named. Its parameters are references
 * only (an issue's project and id, the view, the filters, a draft's id); opening, moving, pinning or restoring it reads
 * and changes nothing else. Filing, moving and editing an issue change the issue's own records and start nothing.
 */

export type IssuesParams = {
  issueId?: string; issueProject?: string; key?: string; view?: 'list' | 'board'; all?: boolean; q?: string;
  status?: string; type?: string; priority?: string; team?: string; version?: string; sort?: 'updated' | 'created' | 'priority' | 'number'; capture?: string;
};

/** Only a complete save replaces the draft reference. A partial filing still needs its retry state. */
export function filedIssueTarget(draft: CaptureDraft | undefined) {
  if (draft?.state !== 'saved' || !draft.created) return undefined;
  const { projectId, issueId, key } = draft.created;
  return { capture: undefined, issueProject: projectId, issueId, key };
}

/** The status filter a panel's `status` parameter names: open (the default), all, or a list of statuses. */
export function statusFilter(v: string | undefined, board: boolean): IssueStatus[] | undefined {
  if (v === 'all' || (board && !v)) return undefined;
  if (!v || v === 'open') return [...OPEN_STATUSES];
  const list = v.split(',').filter((s): s is IssueStatus => (STATUSES as readonly string[]).includes(s));
  return list.length ? list : [...OPEN_STATUSES];
}

/** The list query a panel's parameters and context make (one project, or every project). */
export function queryFor(params: IssuesParams, projectId: string | undefined): IssueQuery {
  const board = params.view === 'board';
  const status = statusFilter(params.status, board);
  return {
    ...(projectId ? { projectId } : {}),
    ...(status ? { status } : {}),
    ...(params.type ? { type: [params.type as IssueType] } : {}),
    ...(params.priority ? { priority: [params.priority as IssuePriority] } : {}),
    ...(params.version && projectId ? { targetVersionId: params.version } : {}),
    ...(params.team ? { teamId: params.team } : {}),
    ...(params.q ? { text: params.q } : {}),
    sort: params.sort ?? (board ? 'priority' : 'updated'),
  };
}

export default function IssuesPanel({ params, setParams, context, visible, setTitle, panelId }: PanelProps<IssuesParams>) {
  const toast = useApp((s) => s.toast);
  const live = useLiveProjects();
  const { projects, error: projectsError } = useIssueProjects(visible);
  const followed = context.projectId;
  const all = !!params.all || !followed;
  const scope = all ? undefined : followed;
  const board = params.view === 'board';
  const q = useMemo(() => queryFor(params, scope), [params, scope]);
  // Show the confirmation until this view closes. Restoring the panel opens the filed issue
  // because a successful save removes its draft from storage.
  const draft = useDraft(params.capture);
  const [receipt, setReceipt] = useState<CaptureDraft>();
  const capture = params.capture ?? (receipt?.created && receipt.created.issueId === params.issueId && receipt.created.projectId === params.issueProject ? receipt.id : undefined);
  useEffect(() => {
    const target = filedIssueTarget(draft);
    if (target) {
      setReceipt(draft);
      setParams(target);
    }
  }, [draft, setParams]);
  useEffect(() => { if (receipt && receipt.id !== capture) setReceipt(undefined); }, [receipt, capture]);
  const list = useIssueList(capture ? undefined : q, visible, all ? '*' : scope);
  const versions = useVersions(scope, visible);
  const teams = useTeams(visible);
  const [search, setSearch] = useState(params.q ?? '');
  const [move, setMove] = useState<TransitionTarget>();
  const [busyId, setBusyId] = useState<string>();
  const [boardConflict, setBoardConflict] = useState<string>();
  const [drafts, setDrafts] = useState<string[]>([]);
  // package F's dialogs (mounted by B2): export of the open issue or the current filter's issues, and result import; and
  // (2026-11-20) new issues from a file, which needs no project first: the file names it and the dialog can choose another
  const [dialog, setDialog] = useState<{ kind: 'export' | 'import'; projectId: string; issueIds: string[] } | { kind: 'import-issues' }>();
  const names = useMemo(() => new Map([...(projects ?? []).map((p) => [p.projectId, p.name] as const), ...live.map((p) => [p.id, p.name] as const)]), [projects, live]);
  const scopeName = scope ? names.get(scope) ?? scope : undefined;
  // the count cards (2026-11-20): one shared read of every project's counts, followed while the panel is shown
  const counts = useIssueCounts(visible && !capture);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const size = useSize(root);
  const [folded, setFolded] = useState(readCountsFolded);
  const [now, setNow] = useState(Date.now);
  useEffect(() => setNow(Date.now()), [counts.data]);

  useEffect(() => { if (!params.issueId && !capture) setTitle(scopeName ? `Issues · ${scopeName}` : 'Issues · all projects'); }, [scopeName, params.issueId, capture, setTitle]);
  // the search is kept with the panel, a moment after typing stops
  useEffect(() => { const t = setTimeout(() => { if ((params.q ?? '') !== search.trim()) setParams({ q: search.trim() || undefined }); }, 300); return () => clearTimeout(t); }, [search]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!visible || capture) return; let on = true; void listDraftIds().then((ids) => on && setDrafts(ids)); return () => { on = false; }; }, [visible, capture]);

  const captureProjects: CaptureProject[] = useMemo(() => {
    const seen = new Map<string, CaptureProject>();
    for (const p of projects ?? []) if (!p.archived) seen.set(p.projectId, { id: p.projectId, name: p.name, prefix: p.prefix });
    for (const p of live) if (!seen.has(p.id)) seen.set(p.id, { id: p.id, name: p.name });
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [projects, live]);

  /** The project an export or import works on: the open issue's, else the one shown (a bundle holds one project's issues). */
  const bundleProject = params.issueProject ?? scope;
  const openDialog = (kind: 'export' | 'import' | 'import-issues', projectId = bundleProject) => {
    if (kind === 'import-issues') { setDialog({ kind }); return; }
    if (!projectId) { toast('Choose one project first: a bundle holds one project’s issues.', 'info'); return; }
    const issueIds = kind === 'export' ? (params.issueId && params.issueProject === projectId ? [params.issueId] : (list.page?.items ?? []).filter((i) => i.projectId === projectId).map((i) => i.id).slice(0, BUNDLE_LIMITS.issues)) : [];
    setDialog({ kind, projectId, issueIds });
  };
  // the palette's "Export issues as a bundle…" and "Import results…" leave a request for this panel (issues/dialogs.ts)
  useEffect(() => {
    if (!visible) return;
    const take = () => { const r = takeIssueDialog(panelId); if (r) openDialog(r.kind, bundleProject ?? r.projectId); };
    take();
    return onIssueDialog(take);
  }, [visible, panelId, bundleProject, list.page]); // eslint-disable-line react-hooks/exhaustive-deps

  const openItem = (i: IssueListItem) => setParams({ issueId: i.id, issueProject: i.projectId, key: i.key, capture: undefined });
  const newIssue = () => { const d = newDraft({ ...(followed ? { projectId: followed } : {}) }); setParams({ capture: d.id }); };

  const moveCard = async (i: IssueListItem, to: IssueStatus) => {
    setBoardConflict(undefined);
    if (moveIsPlain(i.status, to)) {
      setBusyId(i.id);
      try { await issuesApi.transition(i.projectId, i.id, { expectedRevision: i.revision, to }); list.reload(); }
      catch (e) {
        const cur = conflictOf(e);
        if (cur) setBoardConflict(`${i.key} changed elsewhere since the board was read (it is ${statusLabel(cur.issue.status)} now). Nothing was moved; the board is read again.`);
        else toast((e as Error).message, 'warn');
        list.reload();
      } finally { setBusyId(undefined); }
      return;
    }
    // closing asks whether a verification already applies: one read of the issue
    let strong = false, revision = i.revision;
    if (to === 'closed') { try { const d = await issuesApi.get(i.projectId, i.id); strong = verifiedStrongly(d.verification); revision = d.issue.revision; } catch { /* the form asks for acceptance */ } }
    setMove({ projectId: i.projectId, issueId: i.id, key: i.key, from: i.status, to, revision, verifiedStrongly: strong });
  };

  if (capture) {
    return (
      <div className="sw-fill is-panel">
        <QuickCapture
          key={capture}
          draftId={capture}
          projects={captureProjects}
          {...(followed ? { defaultProject: followed } : {})}
          onBack={() => {
            setReceipt(undefined);
            setParams(receipt ? { capture: undefined, issueId: undefined, issueProject: undefined, key: undefined } : { capture: undefined });
          }}
          onAnother={newIssue}
          onOpen={(projectId, issueId, key) => {
            setReceipt(undefined);
            setParams({ capture: undefined, issueId, issueProject: projectId, key });
          }}
        />
      </div>
    );
  }

  const page = list.page;
  const total = page?.total ?? 0;
  const statusValue = params.status ?? (board ? 'all' : 'open');
  const filtered = !!(params.q || params.type || params.priority || params.team || params.version || (params.status && params.status !== (board ? 'all' : 'open')));
  const showDetail = !!(params.issueId && params.issueProject);
  // a row of the cards sets one filter on the list below, and a second click clears it: the view changes, nothing else
  const toggleCount = (kind: CountKind, value: string) => setParams(togglePatch(params, kind, value) as Partial<IssuesParams>);
  const fold = (v: boolean) => { setFolded(v); writeCountsFolded(v); };
  const { compact, forced } = countsCompact({ folded, detail: showDetail, width: size.width, height: size.height });
  const tally = projectTally(counts.data, scope);
  const withOpen = all ? projectsWithOpen(counts.data, 'name') : [];
  // All projects (mock C): a click on a project's card shows that project here; a layout action, nothing else changes
  const pickProject = (projectId: string) => {
    if (context.projectId !== projectId) dock.setContext(panelId, { mode: 'pinned', projectId });
    setParams({ all: undefined, status: undefined, type: undefined, priority: undefined });
  };
  return (
    <div ref={setRoot} className={`sw-fill is-panel${showDetail ? ' has-issue' : ''}${board ? ' is-boardview' : ''}`}>
      <div className={`is-wrap${showDetail ? (board ? ' detail-only' : ' split') : ''}`}>
        <section className="is-side" aria-label="Issues">
          {all && withOpen.length && !compact
            ? <ProjectCountCards projects={withOpen} onPick={pickProject} />
            : <IssueCountCards tally={tally} {...(counts.error ? { error: counts.error } : {})} filter={{ ...(params.status ? { status: params.status } : {}), ...(params.type ? { type: params.type } : {}), ...(params.priority ? { priority: params.priority } : {}) }} onToggle={toggleCount} compact={compact} now={now} />}
          <div className="is-tools">
            <div className="sw-search-field is-search">
              <Search size={13} aria-hidden />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={all ? 'Search every project’s issues' : `Search ${scopeName ?? 'this project'}’s issues`} aria-label="Search issues" onKeyDown={(e) => e.key === 'Escape' && setSearch('')} />
              {search ? <button onClick={() => setSearch('')} aria-label="Clear the search"><X size={12} /></button> : null}
            </div>
            <div className="is-viewtoggle" role="radiogroup" aria-label="View">
              <button role="radio" aria-checked={!board} className={`sw-icon-btn${!board ? ' on' : ''}`} onClick={() => setParams({ view: undefined })} title="List" aria-label="List"><LayoutList size={14} /></button>
              <button role="radio" aria-checked={board} className={`sw-icon-btn${board ? ' on' : ''}`} onClick={() => setParams({ view: 'board', issueId: undefined, issueProject: undefined, key: undefined })} title="Board by status" aria-label="Board by status"><SquareKanban size={14} /></button>
            </div>
            <button className="sw-icon-btn" onClick={() => openDialog('export')} disabled={!bundleProject} aria-label={showDetail ? 'Export this issue as a bundle…' : 'Export these issues as a bundle…'} title={bundleProject ? (showDetail ? 'Export this issue as a bundle for an agent. You choose what goes in.' : 'Export the issues this filter shows as a bundle. You choose what goes in.') : 'Choose one project first. A bundle holds one project’s issues.'}><PackageOpen size={14} /></button>
            <button className="sw-icon-btn" onClick={() => openDialog('import')} disabled={!bundleProject} aria-label="Import results…" title={bundleProject ? 'Import an agent’s results for a bundle. You see them first, and nothing changes until you choose.' : 'Choose one project first'}><FileInput size={14} /></button>
            <button className="sw-icon-btn" onClick={() => openDialog('import-issues')} aria-label="Import issues from a file…" title="Import new issues from an .aos-issues.json file. You see them first, and nothing is added until you choose."><ListPlus size={14} /></button>
            <button className={`btn sm${showDetail ? '' : ' primary'}`} onClick={newIssue} title="File an issue (title first)"><FilePlus2 size={12} /> New issue</button>
          </div>
          <div className="is-filters" aria-label="Filters">
            {followed ? (
              <div className="is-scope" role="radiogroup" aria-label="Which projects">
                <button role="radio" aria-checked={!all} className={!all ? 'on' : ''} onClick={() => setParams({ all: undefined })}>{names.get(followed) ?? 'This project'}</button>
                <button role="radio" aria-checked={all} className={all ? 'on' : ''} onClick={() => setParams({ all: true })}>All projects</button>
              </div>
            ) : <span className="is-scope-note faint">Every project{context.mode === 'follow' ? ' (the workspace follows none)' : ''}</span>}
            <label className="is-filter"><span className="sr-only">Status</span><select value={statusValue} onChange={(e) => setParams({ status: e.target.value === (board ? 'all' : 'open') ? undefined : e.target.value })} aria-label="Status filter"><option value="open">Open</option><option value="all">Every status</option>{STATUSES.map((s) => <option key={s} value={s}>{statusLabel(s)}</option>)}</select></label>
            <label className="is-filter"><span className="sr-only">Type</span><select value={params.type ?? ''} onChange={(e) => setParams({ type: e.target.value || undefined })} aria-label="Type filter"><option value="">Any type</option>{TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}</select></label>
            <label className="is-filter"><span className="sr-only">Priority</span><select value={params.priority ?? ''} onChange={(e) => setParams({ priority: e.target.value || undefined })} aria-label="Priority filter"><option value="">Any priority</option>{PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}</select></label>
            {scope && versions.length ? <label className="is-filter"><span className="sr-only">Target version</span><select value={params.version ?? ''} onChange={(e) => setParams({ version: e.target.value || undefined })} aria-label="Target version filter"><option value="">Any version</option>{versions.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}</select></label> : null}
            {teams.length ? <label className="is-filter"><span className="sr-only">Team</span><select value={params.team ?? ''} onChange={(e) => setParams({ team: e.target.value || undefined })} aria-label="Linked team filter"><option value="">Any team</option>{teams.filter((t) => !t.archivedAt && (all || !scope || t.projectId === scope)).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label> : null}
            <label className="is-filter"><span className="sr-only">Sort</span><select value={params.sort ?? (board ? 'priority' : 'updated')} onChange={(e) => setParams({ sort: e.target.value as IssuesParams['sort'] })} aria-label="Sort"><option value="updated">Recently updated</option><option value="created">Newest</option><option value="priority">Priority</option><option value="number">Number</option></select></label>
            {filtered ? <button className="btn sm ghost" onClick={() => { setSearch(''); setParams({ q: undefined, type: undefined, priority: undefined, team: undefined, version: undefined, status: undefined }); }}>Clear filters</button> : null}
          </div>
          <div className="is-count" role="status" aria-live="polite">
            {page ? <>{total} {statusValue === 'open' ? 'open ' : ''}issue{total === 1 ? '' : 's'}{filtered ? ' match' : ''}{all ? ` in ${Object.keys(page.counts.byProject).length || 0} project${Object.keys(page.counts.byProject).length === 1 ? '' : 's'}` : ''}{page.counts.byStatus.testing ? ` · ${page.counts.byStatus.testing} in Testing` : ''}{page.counts.byStatus.inbox ? ` · ${page.counts.byStatus.inbox} in the Inbox` : ''}</> : list.loading ? 'Reading issues…' : null}
            {drafts.length ? <button className="is-link" onClick={() => setParams({ capture: drafts[drafts.length - 1] })}>{drafts.length} unsaved draft{drafts.length === 1 ? '' : 's'}</button> : null}
            {tally && tally.total > 0 && !forced ? <button className="is-link is-fold" onClick={() => fold(!folded)} title={folded ? 'Show the count cards again' : 'Fold the count cards to one line, so the list keeps its room (remembered on this PC)'}>{folded ? 'Show the counts' : 'Fold the counts'}</button> : null}
          </div>
          {boardConflict ? <div className="sw-banner warn" role="alert"><span className="grow">{boardConflict}</span><button className="btn sm ghost" onClick={() => setBoardConflict(undefined)}>OK</button></div> : null}
          {move ? <TransitionForm target={move} onCancel={() => setMove(undefined)} onDone={() => { setMove(undefined); list.reload(); }} /> : null}
          <div className="is-scroll">
            {list.error && !page ? <div className="sw-panel-unavailable" role="alert"><p>The issues could not be read: {list.error}</p><button className="btn sm" onClick={list.reload}>Try again</button></div> : null}
            {projectsError && !projects ? <p className="is-warn-line">{projectsError}</p> : null}
            {!page && !list.error ? <div className="sw-panel-loading pulse" role="status">Reading issues…</div> : null}
            {page && !page.items.length && !board ? (
              <div className="is-empty">
                <Bug size={22} aria-hidden />
                {filtered ? <p>No issue matches these filters.</p> : <p>{all ? 'No open issues in any project.' : `No open issues in ${scopeName ?? 'this project'}.`} File one with its title; everything else can come later.</p>}
                {filtered ? <button className="btn sm" onClick={() => { setSearch(''); setParams({ q: undefined, type: undefined, priority: undefined, team: undefined, version: undefined, status: undefined }); }}>Clear filters</button> : <button className="btn sm" onClick={newIssue}><FilePlus2 size={12} /> File the first one</button>}
              </div>
            ) : null}
            {page && page.items.length && !board ? <ListRows items={page.items} selected={params.issueId} showProject={all} onOpen={openItem} /> : null}
            {page && board ? <Board page={page} showProject={all} selected={params.issueId} {...(busyId ? { busy: busyId } : {})} onOpen={openItem} onMove={(i, to) => void moveCard(i, to)} /> : null}
            {list.more ? <div className="is-more-row"><button className="btn sm" disabled={list.loading} onClick={list.loadMore}>{list.loading ? 'Reading…' : `Show more (${page!.items.length} of ${total})`}</button></div> : null}
          </div>
        </section>
        {showDetail ? (
          <section className="is-main" aria-label="Issue">
            <IssueDetailView key={`${params.issueProject}:${params.issueId}`} projectId={params.issueProject!} issueId={params.issueId!} visible={visible} panelId={panelId} setTitle={setTitle} narrowBack onBack={() => setParams({ issueId: undefined, issueProject: undefined, key: undefined })} />
          </section>
        ) : null}
      </div>
      {dialog?.kind === 'export' ? <IssueBundleExportDialog key={`x${dialog.projectId}`} projectId={dialog.projectId} issueIds={dialog.issueIds} onClose={() => setDialog(undefined)} /> : null}
      {dialog?.kind === 'import' ? <IssueResultsImportDialog key={`i${dialog.projectId}`} projectId={dialog.projectId} onClose={() => setDialog(undefined)} onApplied={() => list.reload()} /> : null}
      {dialog?.kind === 'import-issues' ? <IssueFileImportDialog onClose={() => setDialog(undefined)} onApplied={() => list.reload()} /> : null}
    </div>
  );
}
