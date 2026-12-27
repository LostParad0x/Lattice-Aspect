import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileText, MessageSquarePlus, PanelRight, RefreshCw } from 'lucide-react';
import type { PanelProps } from './types';
import { wsApi, type FileRoot } from '../workspaces/api';
import { dock } from '../workspaces/dock';
import { useApp } from '../store';
import {
  AnnotationRail,
  DiffGutterTable,
  FileToIssueModal,
  OwnerWaiverModal,
  ProvenanceActivationModal,
  extractAnchorContent,
  formatLineRange,
  isSymbolicOrMissingRef,
  isUnwaivedBlocking,
  normalizeAnnotationPath,
  normalizeRepositoryKeyClient,
  parseUnifiedDiffFile,
  partitionAnnotationsForTarget,
  shortRef,
  useAnnotations,
  useContainerNarrow,
  type ComposerTarget,
  type CreateDiffAnnotationInput,
  type DiffAnnotationRecord,
  type DiffAnnotationSide,
  type LinkedFindingInfo,
} from './annotations';
import { gitStatusWords } from './git-status';
import './diff-review.css';
import './annotations/annotations.css';

/**
 * Diff review (2026-10-30, updated for Stage 5 Layout C hybrid diff annotations): a project's uncommitted changes,
 * read only. Git status and the working-tree or staged diff come from the same hardened host Git the agents' Git
 * tools use; opening, refreshing or switching files changes nothing. A file opens in the Editor beside it.
 */
type Diff = Awaited<ReturnType<typeof wsApi.diff>>;
interface FileDiffPart { file: string; lines: string[] }

/** Composite identity key binding a diff payload, error, or loading state to one exact (rootId, staged) pair. */
export function diffTargetKey(rootId: string | undefined, staged: boolean): string {
  return `${rootId ?? ''}\0${staged ? '1' : '0'}`;
}

/** Verifies a diff response matches the exact requested project root and staging mode. */
export function diffResponseMatchesTarget(
  res: Pick<Diff, 'root' | 'staged'> | undefined,
  rootId: string | undefined,
  staged: boolean,
): boolean {
  return Boolean(res && rootId && res.root === rootId && Boolean(res.staged) === staged);
}

export interface DiffRequestView {
  readonly activeKey: string;
  readonly rootId: string | undefined;
  readonly staged: boolean;
  readonly identityMatches: boolean;
  readonly data: Diff | undefined;
  readonly error: string;
  readonly busy: boolean;
  readonly loading: boolean;
  readonly actionsDisabled: boolean;
}

/**
 * Generation- and identity-bound request coordinator for DiffReviewPanel (LA-14).
 * Guarantees that superseded fetches (resolve, reject, or finally) can never overwrite newer
 * project/mode selections, clear an active load indicator, or unlock review actions on stale data.
 */
export class DiffRequestCoordinator {
  private loadGen = 0;
  private abortController: AbortController | null = null;
  private activeRootId: string | undefined;
  private activeStaged = false;
  private busy = false;
  private loaded: { readonly key: string; readonly diff: Diff } | undefined;
  private errorState: { readonly key: string; readonly message: string } | undefined;
  private readonly onChange: () => void;

  constructor(onChange: () => void = () => undefined) {
    this.onChange = onChange;
  }

  get activeKey(): string {
    return diffTargetKey(this.activeRootId, this.activeStaged);
  }

  get generation(): number {
    return this.loadGen;
  }

  setTarget(rootId: string | undefined, staged: boolean, opts?: { readonly silent?: boolean }): boolean {
    const nextKey = diffTargetKey(rootId, staged);
    if (nextKey === this.activeKey) return false;
    this.abortController?.abort();
    this.abortController = null;
    this.loadGen += 1;
    this.activeRootId = rootId;
    this.activeStaged = staged;
    this.busy = false;
    if (this.errorState && this.errorState.key !== nextKey) {
      this.errorState = undefined;
    }
    if (!opts?.silent) this.onChange();
    return true;
  }

  cancelInFlight(): void {
    this.abortController?.abort();
    this.abortController = null;
    this.loadGen += 1;
    if (this.busy) {
      this.busy = false;
      this.onChange();
    }
  }

  setRootError(message: string): void {
    this.errorState = { key: this.activeKey, message };
    this.onChange();
  }

  async load(fetcher: (root: string, staged: boolean, signal: AbortSignal) => Promise<Diff>): Promise<void> {
    const reqRoot = this.activeRootId;
    const reqStaged = this.activeStaged;
    const reqKey = diffTargetKey(reqRoot, reqStaged);
    this.abortController?.abort();
    this.abortController = null;
    const gen = ++this.loadGen;
    if (!reqRoot) {
      this.busy = false;
      this.onChange();
      return;
    }
    const ac = new AbortController();
    this.abortController = ac;
    this.busy = true;
    if (this.errorState?.key === reqKey) this.errorState = undefined;
    this.onChange();

    const isCurrent = () => !ac.signal.aborted && this.loadGen === gen && this.activeKey === reqKey;
    try {
      const res = await fetcher(reqRoot, reqStaged, ac.signal);
      if (!isCurrent()) return;
      if (!diffResponseMatchesTarget(res, reqRoot, reqStaged)) {
        this.errorState = { key: reqKey, message: 'Diff response did not match the selected project or comparison mode.' };
        this.loaded = undefined;
        this.onChange();
        return;
      }
      this.loaded = { key: reqKey, diff: res };
      this.errorState = undefined;
      this.onChange();
    } catch (err) {
      if (!isCurrent()) return;
      this.errorState = { key: reqKey, message: err instanceof Error ? err.message : String(err) };
      this.onChange();
    } finally {
      if (isCurrent()) {
        if (this.abortController === ac) this.abortController = null;
        this.busy = false;
        this.onChange();
      }
    }
  }

  view(): DiffRequestView {
    const activeKey = this.activeKey;
    const identityMatches = Boolean(
      this.activeRootId
      && this.loaded
      && this.loaded.key === activeKey
      && diffResponseMatchesTarget(this.loaded.diff, this.activeRootId, this.activeStaged),
    );
    const data = identityMatches ? this.loaded!.diff : undefined;
    const error = this.errorState?.key === activeKey ? this.errorState.message : '';
    const loading = Boolean(this.activeRootId && (this.busy || (!identityMatches && !error)));
    const actionsDisabled = !identityMatches || this.busy || !data?.statusOk;
    return {
      activeKey,
      rootId: this.activeRootId,
      staged: this.activeStaged,
      identityMatches,
      data,
      error,
      busy: this.busy,
      loading,
      actionsDisabled,
    };
  }
}

/** Split a unified diff into one part per file (by its "diff --git a/x b/y" header). */
export function splitDiff(text: string): FileDiffPart[] {
  const out: FileDiffPart[] = [];
  for (const line of text.split(/\r?\n/)) {
    // Git's own notices on stderr (line-ending conversion) are not part of any file's diff.
    if (/^warning: /.test(line)) continue;
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (head) { out.push({ file: head[2]!, lines: [line] }); continue; }
    if (out.length) out[out.length - 1]!.lines.push(line);
  }
  return out;
}

export default function DiffReviewPanel({ params, setParams, context, visible, panelId }: PanelProps) {
  const [roots, setRoots] = useState<FileRoot[]>();
  const [, setSyncVersion] = useState(0);
  const coordinatorRef = useRef<DiffRequestCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = new DiffRequestCoordinator(() => setSyncVersion((v) => v + 1));
  }
  const coordinator = coordinatorRef.current;
  const rootEl = useRef<HTMLDivElement>(null);
  const toast = useApp((st) => st.toast);
  const narrow = useContainerNarrow(rootEl, 880);
  const [railPref, setRailPref] = useState<'auto' | 'open' | 'closed'>('auto');
  const [selectedAnnId, setSelectedAnnId] = useState<string | null>(null);
  const [expandedInlineIds, setExpandedInlineIds] = useState<Set<string>>(() => new Set());
  const [composer, setComposer] = useState<ComposerTarget | null>(null);
  const [issueModalAnn, setIssueModalAnn] = useState<DiffAnnotationRecord | null>(null);
  const [waiverTarget, setWaiverTarget] = useState<{ annotation: DiffAnnotationRecord; finding: LinkedFindingInfo } | null>(null);

  const projects = useMemo(() => (roots ?? []).filter(r => r.kind === 'project'), [roots]);
  const followed = context.projectId ? `project:${context.projectId}` : undefined;
  const rootId = (typeof params.root === 'string' ? params.root : undefined) ?? (followed && projects.some(r => r.id === followed) ? followed : projects[0]?.id);
  const staged = params.staged === true;
  const activeKey = diffTargetKey(rootId, staged);

  // Synchronously reconcile target identity during render read-out so stale diffs are never exposed under a new selector.
  const prevKeyRef = useRef(activeKey);
  if (prevKeyRef.current !== activeKey) {
    prevKeyRef.current = activeKey;
    coordinator.setTarget(rootId, staged, { silent: true });
  }

  useEffect(() => {
    let alive = true;
    void wsApi.roots()
      .then((r) => { if (alive) setRoots(r.roots); })
      .catch((e) => { if (alive) coordinator.setRootError((e as Error).message); });
    return () => { alive = false; };
  }, [coordinator]);

  useEffect(() => {
    setComposer(null);
    setIssueModalAnn(null);
    setWaiverTarget(null);
    setSelectedAnnId(null);
    setExpandedInlineIds(new Set());
  }, [activeKey]);

  const load = useCallback(async () => {
    coordinator.setTarget(rootId, staged);
    await coordinator.load((reqRoot, reqStaged, signal) => wsApi.diff(reqRoot, reqStaged, signal));
  }, [coordinator, rootId, staged]);

  useEffect(() => {
    if (!visible) {
      coordinator.cancelInFlight();
      return;
    }
    void load();
    return () => { coordinator.cancelInFlight(); };
  }, [coordinator, load, visible]);

  const view = coordinator.view();
  const data = view.activeKey === activeKey ? view.data : undefined;
  const error = view.activeKey === activeKey ? view.error : '';
  const busy = view.activeKey === activeKey ? view.busy : false;
  const identityMatches = view.activeKey === activeKey && view.identityMatches;
  const loadingTarget = Boolean(rootId && (busy || (!identityMatches && !error)));
  const actionsDisabled = !identityMatches || busy || !data?.statusOk;

  const parts = useMemo(() => splitDiff(data?.diff ?? ''), [data]);
  const parsedParts = useMemo(
    () => parts.map((p) => ({ file: p.file, normFile: normalizeAnnotationPath(p.file), parsed: parseUnifiedDiffFile(p.lines) })),
    [parts],
  );
  const file = typeof params.file === 'string' ? params.file : undefined;
  const shown = file ? parsedParts.filter(p => p.file === file) : parsedParts;
  const root = projects.find(r => r.id === rootId);

  const projectId = root?.projectId;
  const exactRepoKey = data?.repositoryKey ? normalizeRepositoryKeyClient(data.repositoryKey) : '';
  const exactBaseRef = !isSymbolicOrMissingRef(data?.baseRef) ? data!.baseRef!.trim() : undefined;
  const exactWorktreeId =
    (typeof params.worktreeId === 'string' && params.worktreeId.trim() ? params.worktreeId.trim() : undefined)
    ?? ((data as { worktreeId?: string } | undefined)?.worktreeId?.trim() || undefined);
  const snapshotForFile = useCallback(
    (normPath: string | undefined): string | undefined => {
      if (!normPath) return data?.afterSnapshotSha;
      return data?.fileSnapshotShas?.[normPath] ?? (parsedParts.length === 1 ? data?.afterSnapshotSha : undefined);
    },
    [data?.fileSnapshotShas, data?.afterSnapshotSha, parsedParts.length],
  );

  const ann = useAnnotations({
    projectId,
    enabled: visible && Boolean(projectId && identityMatches),
  });

  const annsByFile = useMemo(() => {
    const map = new Map<string, DiffAnnotationRecord[]>();
    for (const item of ann.annotations) {
      const key = normalizeAnnotationPath(item.filePath);
      const bucket = map.get(key);
      if (bucket) bucket.push(item);
      else map.set(key, [item]);
    }
    return map;
  }, [ann.annotations]);

  const partitionedByFile = useMemo(() => {
    const map = new Map<string, { live: DiffAnnotationRecord[]; otherRevisions: DiffAnnotationRecord[] }>();
    for (const p of parsedParts) {
      const list = annsByFile.get(p.normFile) ?? [];
      map.set(
        p.normFile,
        partitionAnnotationsForTarget(list, {
          repositoryKey: exactRepoKey || undefined,
          filePath: p.normFile,
          baseRef: exactBaseRef,
          afterSnapshotSha: snapshotForFile(p.normFile),
          worktreeId: exactWorktreeId,
        }),
      );
    }
    return map;
  }, [parsedParts, annsByFile, exactRepoKey, exactBaseRef, exactWorktreeId, snapshotForFile]);

  const railPartition = useMemo(() => {
    if (file) {
      const norm = normalizeAnnotationPath(file);
      return partitionedByFile.get(norm) ?? partitionAnnotationsForTarget(annsByFile.get(norm) ?? [], {
        repositoryKey: exactRepoKey || undefined,
        filePath: norm,
        baseRef: exactBaseRef,
        afterSnapshotSha: snapshotForFile(norm),
        worktreeId: exactWorktreeId,
      });
    }
    const live: DiffAnnotationRecord[] = [];
    const otherRevisions: DiffAnnotationRecord[] = [];
    const seen = new Set<string>();
    for (const p of parsedParts) {
      const part = partitionedByFile.get(p.normFile);
      if (!part) continue;
      for (const a of part.live) { live.push(a); seen.add(a.id); }
      for (const a of part.otherRevisions) { otherRevisions.push(a); seen.add(a.id); }
    }
    for (const a of ann.annotations) {
      if (!seen.has(a.id)) otherRevisions.push(a);
    }
    return { live, otherRevisions };
  }, [file, partitionedByFile, annsByFile, parsedParts, ann.annotations, exactRepoKey, exactBaseRef, exactWorktreeId, snapshotForFile]);

  const railTotalCount = railPartition.live.length + railPartition.otherRevisions.length;
  const annotationsEnabled = Boolean(projectId && !ann.unavailableReason);
  const railOpen = railPref === 'open' || (railPref === 'auto' && !narrow);
  const showRightRail = Boolean(annotationsEnabled && railOpen);
  const inlineFallbackActive = !showRightRail;
  const identityUnavailableReason = !exactRepoKey || !exactBaseRef
    ? 'Exact git revision identity is unavailable for this folder; adding new annotations is disabled.'
    : null;

  const linesByFile = useMemo(() => {
    const map = new Map<string, ReturnType<typeof parseUnifiedDiffFile>['hunks'][number]['lines']>();
    for (const p of parsedParts) {
      map.set(p.normFile, p.parsed.hunks.flatMap((h) => h.lines));
    }
    return map;
  }, [parsedParts]);

  const handleFocusLine = useCallback((item: DiffAnnotationRecord) => {
    setSelectedAnnId(item.id);
    const norm = normalizeAnnotationPath(item.filePath);
    const article = rootEl.current?.querySelector(`[data-diff-file="${CSS.escape ? CSS.escape(norm) : norm}"]`);
    const row = (article ?? rootEl.current)?.querySelector(
      `[data-diff-line="${item.startLine}"][data-diff-side="${item.side}"]`,
    );
    if (row && typeof (row as HTMLElement).scrollIntoView === 'function') {
      (row as HTMLElement).scrollIntoView({ block: 'center' });
    }
  }, []);

  const handleClickBadge = useCallback(
    (list: readonly DiffAnnotationRecord[]) => {
      const first = list[0];
      if (!first) return;
      setSelectedAnnId(first.id);
      if (inlineFallbackActive) {
        setExpandedInlineIds((prev) => {
          const next = new Set(prev);
          const allExpanded = list.every((a) => next.has(a.id));
          for (const a of list) {
            if (allExpanded) next.delete(a.id);
            else next.add(a.id);
          }
          return next;
        });
      }
    },
    [inlineFallbackActive],
  );

  const handleCreateAnnotation = useCallback(
    async (input: CreateDiffAnnotationInput) => {
      const created = await ann.create(input);
      if (created) {
        setSelectedAnnId(created.id);
        setComposer(null);
        if (inlineFallbackActive) {
          setExpandedInlineIds((prev) => new Set(prev).add(created.id));
        }
        toast(`Added annotation at ${formatLineRange(created.startLine, created.endLine)}`, 'ok');
      }
    },
    [ann, inlineFallbackActive, toast],
  );

  const activeFileForNew = shown[0];
  const activeSnapshotSha = snapshotForFile(composer?.filePath ?? activeFileForNew?.normFile);
  const blockingCount = useMemo(
    () => railPartition.live.filter((a) => isUnwaivedBlocking(a, ann.findingsById, ann.waiversByFindingId)).length,
    [railPartition.live, ann.findingsById, ann.waiversByFindingId],
  );

  return <div className="diff-review" ref={rootEl}>
    <div className="diff-bar">
      <select value={rootId ?? ''} onChange={e => { setComposer(null); setParams({ root: e.target.value || undefined, file: undefined }); }} aria-label="Project">
        {projects.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
      </select>
      <div className="seg" role="radiogroup" aria-label="Which changes">
        <button type="button" role="radio" aria-checked={!staged} onClick={() => { setComposer(null); setParams({ staged: undefined, file: undefined }); }}>Working tree</button>
        <button type="button" role="radio" aria-checked={staged} onClick={() => { setComposer(null); setParams({ staged: true, file: undefined }); }}>Staged</button>
      </div>
      {data?.statusOk && exactBaseRef ? (
        <span className="ann-pill t-info" title={`Base commit ${exactBaseRef}`}>
          base {shortRef(exactBaseRef)}
        </span>
      ) : null}
      {blockingCount ? <span className="ann-pill t-danger">{blockingCount} blocking</span> : null}
      <span className="diff-bar-spacer" />
      {annotationsEnabled && activeFileForNew ? (
        <button
          type="button"
          className="btn ghost sm"
          disabled={actionsDisabled || ann.mutating || Boolean(identityUnavailableReason)}
          onClick={() => {
            if (actionsDisabled) return;
            const fileLines = linesByFile.get(activeFileForNew.normFile) ?? [];
            const firstLine = fileLines.find((l) => l.anchorLine !== null);
            const side: DiffAnnotationSide = firstLine?.side ?? 'after';
            const lineNum = firstLine?.anchorLine ?? 1;
            setComposer({
              filePath: activeFileForNew.normFile,
              side,
              startLine: lineNum,
              endLine: lineNum,
              source: showRightRail ? 'rail' : 'diff',
              lineAnchorContent: extractAnchorContent(fileLines, side, lineNum, lineNum),
            });
            if (!showRightRail && !narrow) setRailPref('open');
          }}
          title={actionsDisabled ? 'Waiting for the selected project diff to finish loading.' : identityUnavailableReason ?? 'Add an annotation to this version'}
        >
          <MessageSquarePlus size={12} aria-hidden /> Annotate
        </button>
      ) : null}
      {annotationsEnabled ? (
        <button
          type="button"
          className="btn ghost sm"
          aria-pressed={showRightRail}
          onClick={() => setRailPref(showRightRail ? 'closed' : 'open')}
          title={showRightRail ? 'Hide annotation rail' : 'Show annotation rail'}
        >
          <PanelRight size={12} aria-hidden /> Rail{railTotalCount ? ` (${railTotalCount})` : ''}
        </button>
      ) : null}
      <button type="button" className="sw-icon-btn" onClick={() => void load()} disabled={busy || !rootId} title="Refresh" aria-label="Refresh"><RefreshCw size={13} /></button>
    </div>
    {!projects.length && roots ? <p className="diff-note">No project folders yet. Add a project to review its changes.</p> : null}
    {loadingTarget ? <p className="diff-note" role="status">Loading {staged ? 'staged' : 'working tree'} diff{root ? ` for ${root.label}` : ''}…</p> : null}
    {error ? <p className="diff-note err" role="alert">{error}</p> : null}
    {ann.error && !issueModalAnn && !waiverTarget && !ann.pendingProvenanceReanchor ? (
      <div className="ann-error-banner" role="alert">
        <span>{ann.error}</span>
        <button type="button" className="btn ghost sm" onClick={ann.clearError}>Dismiss</button>
      </div>
    ) : null}
    {ann.provenanceHeldNotice && !showRightRail ? (
      <div className="ann-held-banner" role="status">
        <span>{ann.provenanceHeldNotice}</span>
        <button type="button" className="btn ghost sm" onClick={ann.clearProvenanceHeldNotice}>Dismiss</button>
      </div>
    ) : null}
    {data && !data.statusOk ? <p className="diff-note">{data.status}</p> : null}
    {data && data.statusOk ? <div className="diff-body">
      <aside className="diff-files" aria-label="Changed files">
        <button type="button" className={!file ? 'sel' : ''} onClick={() => setParams({ file: undefined })}>All files ({parts.length})</button>
        {parsedParts.map(p => {
          const count = annotationsEnabled ? (partitionedByFile.get(p.normFile)?.live.length ?? 0) : 0;
          return <button key={p.file} type="button" className={file === p.file ? 'sel' : ''} onClick={() => setParams({ file: p.file })} title={p.file}>
            <span className="diff-file-name">{p.file}</span>
            {count ? <span className="ann-pill t-accent">{count}</span> : null}
          </button>;
        })}
        <GitStatusList text={data.status} />
      </aside>
      <div className={`ann-split${showRightRail ? ' rail-visible' : ''}`}>
        <section className="diff-text ann-split-main" aria-label="Diff">
          {!shown.length ? <p className="diff-note">{staged ? 'Nothing staged.' : 'No unstaged changes to files in Git.'} New files that aren’t in Git yet are listed on the left.</p> : null}
          {shown.map(p => {
            const filePart = partitionedByFile.get(p.normFile);
            const liveFileAnns = filePart?.live ?? [];
            const fileSnapSha = snapshotForFile(p.normFile);
            const allFileLines = linesByFile.get(p.normFile) ?? [];
            return <article key={p.file} className="diff-file" data-diff-file={p.normFile}>
              <header>
                <div className="diff-file-head-left">
                  <code>{p.file}</code>
                  <span className="diff-counts">
                    <span className="diff-add">+{p.parsed.adds}</span>
                    <span className="diff-del">−{p.parsed.dels}</span>
                  </span>
                </div>
                {root ? (
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={actionsDisabled}
                    onClick={() => {
                      if (actionsDisabled) return;
                      dock.open(
                        'editor',
                        {
                          root: root.id,
                          path: p.file,
                          ...(exactBaseRef ? { revisionRef: exactBaseRef } : {}),
                          ...(exactRepoKey ? { repositoryKey: exactRepoKey } : {}),
                          ...(fileSnapSha ? { snapshotSha: fileSnapSha } : {}),
                          ...(exactWorktreeId ? { worktreeId: exactWorktreeId } : {}),
                        },
                        { from: panelId },
                      );
                    }}
                  >
                    <FileText size={11} aria-hidden /> Open
                  </button>
                ) : null}
              </header>
              {p.parsed.hunks.length ? (
                p.parsed.hunks.map((h) => (
                  <div key={h.id} className="diff-hunk">
                    <div className="diff-hunk-head"><code>{h.header}</code></div>
                    <DiffGutterTable
                      filePath={p.normFile}
                      lines={h.lines}
                      allFileLines={allFileLines}
                      annotations={liveFileAnns}
                      anchorTarget={{
                        repositoryKey: exactRepoKey || undefined,
                        filePath: p.normFile,
                        baseRef: exactBaseRef,
                        afterSnapshotSha: fileSnapSha,
                        worktreeId: exactWorktreeId,
                      }}
                      findingsById={ann.findingsById}
                      waiversByFindingId={ann.waiversByFindingId}
                      suggestedLinesById={ann.suggestedLinesById}
                      selectedId={selectedAnnId}
                      expandedInlineIds={expandedInlineIds}
                      inlineFallbackActive={inlineFallbackActive}
                      canAnnotate={Boolean(!actionsDisabled && annotationsEnabled && !identityUnavailableReason)}
                      projectId={projectId}
                      repositoryKey={exactRepoKey || undefined}
                      revisionRef={exactBaseRef}
                      snapshotSha={fileSnapSha}
                      worktreeId={exactWorktreeId}
                      staged={staged}
                      composerTarget={actionsDisabled ? null : composer}
                      busy={actionsDisabled || ann.mutating}
                      error={ann.error}
                      onAddLine={(side, lineNum, content) => {
                        if (actionsDisabled) return;
                        setComposer({
                          filePath: p.normFile,
                          side,
                          startLine: lineNum,
                          endLine: lineNum,
                          source: 'diff',
                          ...(content ? { lineAnchorContent: content } : {}),
                        });
                      }}
                      onClickBadge={handleClickBadge}
                      onCancelComposer={() => setComposer(null)}
                      onCreateAnnotation={handleCreateAnnotation}
                      onFocusLine={handleFocusLine}
                      onResolve={(a) => { if (!actionsDisabled) void ann.resolve(a.id); }}
                      onReopen={(a) => { if (!actionsDisabled) void ann.reopen(a.id); }}
                      onReanchor={async (a, input) => { if (!actionsDisabled) await ann.requestReanchor(a, input); }}
                      onOpenFileToIssue={(a) => { if (!actionsDisabled) { ann.clearError(); setIssueModalAnn(a); } }}
                      onOpenWaiver={(a, f) => { if (!actionsDisabled) { ann.clearError(); setWaiverTarget({ annotation: a, finding: f }); } }}
                      onRevokeWaiver={(w) => { if (!actionsDisabled) void ann.revokeWaiver(w.decisionId).then((ok) => { if (ok) toast('Revoked owner waiver', 'ok'); }); }}
                    />
                  </div>
                ))
              ) : (
                <pre>{p.parsed.meta.map((l, i) => <span key={i} className="meta">{l}{'\n'}</span>)}</pre>
              )}
            </article>;
          })}
        </section>
        {showRightRail && projectId ? (
          <AnnotationRail
            annotations={railPartition.live}
            otherAnnotations={railPartition.otherRevisions}
            findingsById={ann.findingsById}
            waiversByFindingId={ann.waiversByFindingId}
            suggestedLinesById={ann.suggestedLinesById}
            selectedId={selectedAnnId}
            busy={actionsDisabled || ann.mutating}
            loading={loadingTarget || ann.loading}
            identityUnavailableReason={actionsDisabled ? 'Waiting for the selected project diff to finish loading.' : identityUnavailableReason}
            provenanceHeldNotice={ann.provenanceHeldNotice}
            onDismissProvenanceHeld={ann.clearProvenanceHeldNotice}
            error={ann.error}
            projectId={projectId}
            repositoryKey={exactRepoKey || undefined}
            revisionRef={exactBaseRef}
            snapshotSha={activeSnapshotSha}
            worktreeId={exactWorktreeId}
            staged={staged}
            composerTarget={actionsDisabled ? null : composer}
            resolveAnchorContent={(s, st, en) => {
              const targetPath = composer?.filePath ?? activeFileForNew?.normFile;
              if (!targetPath) return undefined;
              return extractAnchorContent(linesByFile.get(targetPath) ?? [], s, st, en);
            }}
            onStartNew={
              !actionsDisabled && activeFileForNew
                ? () => {
                    const fileLines = linesByFile.get(activeFileForNew.normFile) ?? [];
                    const firstLine = fileLines.find((l) => l.anchorLine !== null);
                    const side: DiffAnnotationSide = firstLine?.side ?? 'after';
                    const lineNum = firstLine?.anchorLine ?? 1;
                    setComposer({
                      filePath: activeFileForNew.normFile,
                      side,
                      startLine: lineNum,
                      endLine: lineNum,
                      source: 'rail',
                      lineAnchorContent: extractAnchorContent(fileLines, side, lineNum, lineNum),
                    });
                  }
                : undefined
            }
            onCancelComposer={() => setComposer(null)}
            onCreateAnnotation={handleCreateAnnotation}
            onFocusLine={handleFocusLine}
            onResolve={(a) => { if (!actionsDisabled) void ann.resolve(a.id); }}
            onReopen={(a) => { if (!actionsDisabled) void ann.reopen(a.id); }}
            onReanchor={async (a, input) => { if (!actionsDisabled) await ann.requestReanchor(a, input); }}
            onOpenFileToIssue={(a) => { if (!actionsDisabled) { ann.clearError(); setIssueModalAnn(a); } }}
            onOpenWaiver={(a, f) => { if (!actionsDisabled) { ann.clearError(); setWaiverTarget({ annotation: a, finding: f }); } }}
            onRevokeWaiver={(w) => { if (!actionsDisabled) void ann.revokeWaiver(w.decisionId).then((ok) => { if (ok) toast('Revoked owner waiver', 'ok'); }); }}
            onCollapse={() => setRailPref('closed')}
          />
        ) : null}
      </div>
    </div> : null}
    {!actionsDisabled && issueModalAnn ? (
      <FileToIssueModal
        annotation={issueModalAnn}
        finding={issueModalAnn.findingId ? ann.findingsById.get(issueModalAnn.findingId) : undefined}
        busy={ann.mutating}
        error={ann.error}
        onConfirm={async (input) => {
          const routed = await ann.routeToIssue(issueModalAnn.id, input);
          if (routed) {
            setIssueModalAnn(null);
            toast(`Filed annotation to Issues${routed.routedTarget ? ` (${routed.routedTarget})` : ''}`, 'ok');
          }
        }}
        onClose={() => { ann.clearError(); setIssueModalAnn(null); }}
      />
    ) : null}
    {!actionsDisabled && waiverTarget ? (
      <OwnerWaiverModal
        annotation={waiverTarget.annotation}
        finding={waiverTarget.finding}
        busy={ann.mutating}
        error={ann.error}
        onConfirm={async (input) => {
          const ok = await ann.recordWaiver(input);
          if (ok) {
            setWaiverTarget(null);
            toast('Recorded owner waiver', 'ok');
          }
        }}
        onClose={() => { ann.clearError(); setWaiverTarget(null); }}
      />
    ) : null}
    {ann.pendingProvenanceReanchor ? (
      <ProvenanceActivationModal
        annotation={ann.pendingProvenanceReanchor.annotation}
        pendingInput={ann.pendingProvenanceReanchor.input}
        busy={ann.mutating}
        error={ann.provenanceError}
        onConfirm={async () => {
          const reanchored = await ann.confirmProvenanceActivation();
          if (reanchored) {
            toast(`Comment history is on, and the comment moved to ${formatLineRange(reanchored.startLine, reanchored.endLine)}`, 'ok');
          }
        }}
        onCancel={() => {
          ann.cancelProvenanceActivation();
        }}
      />
    ) : null}
  </div>;
}

/** What Git says about the folder, in words: the branch, then each file and what happened to it (git-status.ts). */
function GitStatusList({ text }: { text: string }) {
  const s = useMemo(() => gitStatusWords(text), [text]);
  return <div className="diff-status">
    {s.branch ? <p>On branch {s.branch}</p> : null}
    {s.rows.length ? <ul>{s.rows.map(r => <li key={r.path} title={r.path}><code>{r.path}</code><span>{r.words}</span></li>)}</ul> : s.other.length ? null : <p>No changes.</p>}
    {s.other.length ? <pre>{s.other.join('\n')}</pre> : null}
  </div>;
}
