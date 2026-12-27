import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Ban, Check, CircleCheck, CircleDashed, CircleHelp, CircleX, FileText, GitBranch, GitCompareArrows, GitMerge, History, Lock, MessageSquarePlus, MessageSquareText, PanelRight, RefreshCw, TriangleAlert } from 'lucide-react';
import { type ChangeAssociation, type ChangeDecision, type IntegrationFileDiff, type ManifestEntry, type TeamSnapshot, type TeamTask } from '@shared/teams';
import { adopt, teamsApi, useTeam, type IntegrateInput } from '../teams/teams-api';
import { MissingTeam } from '../teams/TeamManager';
import { AgentLabel, AgentMark, identStyle } from '../teams/identity';
import { tailPath } from '../teams/paths';
import { dock } from '../workspaces/dock';
import { composeInto } from '../workspaces/compose';
import { verdictOf } from '../teams/test-verdict';
import { useApp } from '../store';
import { useEditorStatus } from '../workspaces/editorStatus';
import { useWorkspaces } from '../workspaces/store';
import { useHostWorkspace } from '../workspaces/host';
import type { PanelProps } from './types';
import { IssueChips } from '../issues/IssueChip';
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
  parseIntegrationHunk,
  partitionAnnotationsForTarget,
  shortRef,
  useAnnotations,
  useContainerNarrow,
  type ComposerTarget,
  type CreateDiffAnnotationInput,
  type DiffAnnotationRecord,
  type DiffAnnotationSide,
  type DiffRevisionMetadata,
  type DualDiffLine,
  type LinkedFindingInfo,
  type LinkedWaiverInfo,
  type LiveAnchorTarget,
  type ReanchorDiffAnnotationInput,
} from './annotations';
import './integration.css';
import './annotations/annotations.css';

/**
 * The Changes / Integration inspector (2026-10-10, selective integration). For one task it shows what its owner's
 * worktree holds: every change, why it is there (made in the task's own turns, only reported, another task's, or
 * unexpected), its diff, the tests and review behind it, and exactly what will go into the project. Each change is
 * Include, Exclude or Review (hunks where they can be chosen reliably). Nothing is integrated until you approve it,
 * or a running Team Run whose scope integrates takes the task's own changes; unexpected changes always wait for you.
 */
type Params = { teamId?: string; taskId?: string; path?: string };
const T = (t: Pick<TeamTask, 'number'>) => `T${t.number}`;
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const GROUPS: Array<{ id: ChangeAssociation | 'never'; label: string; hint: string }> = [
  { id: 'task', label: 'Made for this task', hint: 'Changed in the task\'s own turns (repository evidence before and after each turn).' },
  { id: 'reported', label: 'Reported only', hint: 'Listed in the teammate\'s report but not seen changing in its turns for this task. A report is not proof.' },
  { id: 'other-task', label: 'Another task', hint: 'Changed for another task of the same teammate; it goes in with that task.' },
  { id: 'unexpected', label: 'Unexpected', hint: 'No turn for this task changed it: a leftover, a probe or a change made outside a task.' },
  { id: 'never', label: 'Never integrated', hint: 'Links, nested repositories, protected or credentials-like paths and unsafe destinations stay in the worktree.' },
];
const STATUS: Record<ManifestEntry['status'], string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' };
const STATE_TEXT: Record<string, string> = {
  pending: 'Preparing the manifest from the worktree…', review: 'Ready for your review', running: 'Integrating into the project now', integrated: 'Integrated',
  partial: 'The task\'s changes are in the project; other changes wait for your decision', conflict: 'Conflicts with the project: nothing was written',
  nothing: 'Nothing to integrate', failed: 'Integration failed', skipped: 'Left in the worktree',
};

function useAct() {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const act = async (work: () => Promise<TeamSnapshot | undefined>) => {
    setBusy(true); setError('');
    try { const snap = await work(); if (snap) adopt(snap); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return { busy, error, act };
}

function DecisionControl({ entry, busy, onChange }: { entry: ManifestEntry; busy: boolean; onChange: (d: ChangeDecision) => void }) {
  if (entry.unsafe) return <span className="ig-locked" title={entry.unsafe}><Lock size={11} aria-hidden /> Stays in worktree</span>;
  const opt = (d: ChangeDecision, icon: React.ReactNode, label: string, title: string) => <button type="button" role="radio" aria-checked={entry.decision === d} className={`ig-opt d-${d}${entry.decision === d ? ' on' : ''}`} disabled={busy} title={title} onClick={(e) => { e.stopPropagation(); if (entry.decision !== d) onChange(d); }}>{icon}<span>{label}</span></button>;
  return <span className="ig-decide" role="radiogroup" aria-label={`Decision for ${entry.path}`} onClick={(e) => e.stopPropagation()}>
    {opt('include', <Check size={11} aria-hidden />, 'Include', 'Integrate this change into the project')}
    {opt('exclude', <Ban size={11} aria-hidden />, 'Exclude', 'Leave it in the teammate\'s worktree')}
    {opt('review', <CircleHelp size={11} aria-hidden />, 'Review', 'Undecided: it is not integrated until you include it')}
  </span>;
}

const EXT_LABEL: Record<string, string> = { ts: 'TS', tsx: 'TSX', js: 'JS', mjs: 'JS', json: '{ }', md: 'MD', css: 'CSS', py: 'PY' };

function FileRow({ entry, selected, busy, annCount, hasBlocking, onSelect, onDecide }: { entry: ManifestEntry; selected: boolean; busy: boolean; annCount: number; hasBlocking: boolean; onSelect: () => void; onDecide: (d: ChangeDecision) => void }) {
  const name = entry.path.split('/').pop() ?? entry.path, dir = entry.path.slice(0, Math.max(0, entry.path.length - name.length));
  const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? '').toLowerCase();
  return <div className={`ig-file d-${entry.unsafe ? 'never' : entry.decision}${selected ? ' sel' : ''}`} role="row" aria-selected={selected} onClick={onSelect}>
    <span className={`ide-ftype f-${/\.(test|spec)\./i.test(name) ? 'test' : ext || 'other'}`} aria-hidden>{EXT_LABEL[ext] ?? (ext.slice(0, 3).toUpperCase() || '·')}</span>
    <span className="ig-path" title={entry.from ? `${entry.from} → ${entry.path}` : entry.path}>{dir ? <span className="ig-dir">{dir}</span> : null}<span className="ig-name">{name}</span>{entry.from ? <span className="ig-from"> ← {entry.from}</span> : null}</span>
    {entry.projectChanged && !entry.unsafe ? <span className="ig-merge" title="The project changed this file since the worktree started: it is merged three ways, and same-line edits conflict instead of overwriting."><TriangleAlert size={10} aria-hidden /> project changed</span> : null}
    <span className="ig-counts">{entry.kind === 'binary' ? 'binary' : entry.kind !== 'text' ? entry.kind : <><span className="ig-add">+{entry.adds ?? 0}</span><span className="ig-del">−{entry.dels ?? 0}</span></>}{annCount ? <span className={`ann-pill ${hasBlocking ? 't-danger' : 't-accent'}`} title={`${annCount} annotation${annCount === 1 ? '' : 's'}`}>{annCount}</span> : null}</span>
    <span className={`ig-status s-${entry.status}`} title={entry.status}>{STATUS[entry.status]}</span>
    <DecisionControl entry={entry} busy={busy} onChange={onDecide} />
  </div>;
}

interface DiffViewProps {
  teamId: string;
  task: TeamTask;
  entry: ManifestEntry;
  busy: boolean;
  decide: (path: string, d: ChangeDecision, hunks?: string[] | null) => void;
  projectId?: string;
  exactRepoKey?: string;
  exactBaseRef?: string;
  annotations: readonly DiffAnnotationRecord[];
  anchorTarget?: LiveAnchorTarget;
  findingsById: ReadonlyMap<string, LinkedFindingInfo>;
  waiversByFindingId: ReadonlyMap<string, LinkedWaiverInfo>;
  suggestedLinesById: ReadonlyMap<string, { startLine: number; endLine: number }>;
  selectedAnnId: string | null;
  expandedInlineIds: ReadonlySet<string>;
  inlineFallbackActive: boolean;
  composer: ComposerTarget | null;
  annBusy: boolean;
  annError: string | null;
  canAnnotate: boolean;
  onMeta?: (meta: DiffRevisionMetadata, allLines: readonly DualDiffLine[]) => void;
  onAddLine: (side: DiffAnnotationSide, lineNum: number, content?: string) => void;
  onClickBadge: (list: readonly DiffAnnotationRecord[]) => void;
  onCancelComposer: () => void;
  onCreateAnnotation: (input: CreateDiffAnnotationInput) => Promise<void>;
  onFocusLine: (ann: DiffAnnotationRecord) => void;
  onResolve: (ann: DiffAnnotationRecord) => void;
  onReopen: (ann: DiffAnnotationRecord) => void;
  onReanchor: (ann: DiffAnnotationRecord, input: ReanchorDiffAnnotationInput) => Promise<void>;
  onOpenFileToIssue: (ann: DiffAnnotationRecord) => void;
  onOpenWaiver: (ann: DiffAnnotationRecord, finding: LinkedFindingInfo) => void;
  onRevokeWaiver: (waiver: LinkedWaiverInfo) => void;
}

function DiffView({
  teamId,
  task,
  entry,
  busy,
  decide,
  projectId,
  exactRepoKey,
  exactBaseRef,
  annotations,
  anchorTarget,
  findingsById,
  waiversByFindingId,
  suggestedLinesById,
  selectedAnnId,
  expandedInlineIds,
  inlineFallbackActive,
  composer,
  annBusy,
  annError,
  canAnnotate,
  onMeta,
  onAddLine,
  onClickBadge,
  onCancelComposer,
  onCreateAnnotation,
  onFocusLine,
  onResolve,
  onReopen,
  onReanchor,
  onOpenFileToIssue,
  onOpenWaiver,
  onRevokeWaiver,
}: DiffViewProps) {
  const [diff, setDiff] = useState<IntegrationFileDiff | undefined>(), [error, setError] = useState('');
  useEffect(() => {
    let live = true; setDiff(undefined); setError('');
    teamsApi.integrationDiff(teamId, task.id, entry.path).then(r => { if (live) setDiff(r.diff); }).catch(e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [teamId, task.id, entry.path, entry.after]);

  const parsedHunks = useMemo(
    () => (diff?.hunks ?? []).map((h) => ({ hunk: h, lines: parseIntegrationHunk(h) })),
    [diff],
  );
  const allFileLines = useMemo(() => parsedHunks.flatMap((p) => p.lines), [parsedHunks]);

  useEffect(() => {
    if (!diff || !onMeta) return;
    onMeta(
      {
        baseRef: diff.baseRef,
        repositoryKey: diff.repositoryKey,
        afterBlobSha: diff.afterBlobSha ?? diff.after,
        afterSnapshotSha: diff.afterSnapshotSha,
        worktreeId: diff.worktreeId,
      },
      allFileLines,
    );
  }, [diff, allFileLines, onMeta]);

  const chosen = new Set(entry.hunks ?? diff?.hunks.map(h => h.id) ?? []);
  const toggle = (id: string) => {
    if (!diff) return;
    const next = new Set(chosen); if (next.has(id)) next.delete(id); else next.add(id);
    if (!next.size) decide(entry.path, 'exclude', null);
    else decide(entry.path, 'include', next.size === diff.hunks.length ? null : diff.hunks.filter(h => next.has(h.id)).map(h => h.id));
  };
  const selectable = !!diff?.selectable && !entry.unsafe && entry.decision === 'include';
  const effectiveRepoKey = diff?.repositoryKey ?? exactRepoKey;
  const effectiveBaseRef = !isSymbolicOrMissingRef(diff?.baseRef) ? diff?.baseRef : exactBaseRef;
  const effectiveSnapshotSha = diff?.afterSnapshotSha;
  const normPath = normalizeAnnotationPath(entry.path);

  return <section className="ig-diff" aria-label={`Changes in ${entry.path}`}>
    <header className="ig-diff-head">
      <FileText size={12} aria-hidden /><code title={entry.path}>{entry.path}</code>
      <span className="faint">{entry.status}{entry.from ? ` from ${entry.from}` : ''}{diff?.sizes ? ` · ${[diff.sizes.base, diff.sizes.after].filter(x => x !== undefined).map(x => `${x!.toLocaleString()} B`).join(' → ')}` : ''}</span>
      {effectiveBaseRef ? (
        <span className="ann-pill t-info" title={`Base commit ${effectiveBaseRef}${effectiveSnapshotSha ? ` · snapshot ${effectiveSnapshotSha}` : ''}`}>
          base {shortRef(effectiveBaseRef)}{effectiveSnapshotSha ? ` · snap ${effectiveSnapshotSha.slice(0, 7)}` : ''}
        </span>
      ) : null}
    </header>
    <ul className="ig-evidence">{entry.evidence.map((e, i) => <li key={i}>{e}</li>)}{entry.projectChanged ? <li>the project changed this file since the worktree started: integration merges three ways</li> : null}{entry.unsafe ? <li className="ig-unsafe"><Lock size={10} aria-hidden /> {entry.unsafe}</li> : null}</ul>
    {error ? <div className="err" role="alert">{error}</div> : null}
    {!diff && !error ? <div className="sw-quiet" role="status">Reading the change from the worktree…</div> : null}
    {diff?.note ? <p className="faint ig-note">{diff.note}</p> : null}
    {selectable ? <p className="faint ig-note ig-hunk-note">Choose hunks: only the checked ones go into the project; the rest stays in the worktree.</p> : null}
    {parsedHunks.map(({ hunk: h, lines }) => <div key={h.id} className={`ig-hunk${selectable && !chosen.has(h.id) ? ' off' : ''}`}>
      <div className="ig-hunk-head">{selectable ? <label className="ig-hunk-pick" title="Only the checked hunks go into the project; the rest stays in the worktree"><input type="checkbox" checked={chosen.has(h.id)} disabled={busy} onChange={() => toggle(h.id)} /> {chosen.has(h.id) ? 'Included' : 'Left in worktree'}</label> : null}<code>{h.header}</code></div>
      <DiffGutterTable
        filePath={normPath}
        lines={lines}
        allFileLines={allFileLines}
        annotations={annotations}
        anchorTarget={anchorTarget}
        findingsById={findingsById}
        waiversByFindingId={waiversByFindingId}
        suggestedLinesById={suggestedLinesById}
        selectedId={selectedAnnId}
        expandedInlineIds={expandedInlineIds}
        inlineFallbackActive={inlineFallbackActive}
        canAnnotate={canAnnotate}
        projectId={projectId}
        repositoryKey={effectiveRepoKey}
        revisionRef={effectiveBaseRef}
        snapshotSha={effectiveSnapshotSha}
        worktreeId={diff?.worktreeId}
        composerTarget={composer}
        busy={annBusy}
        error={annError}
        onAddLine={onAddLine}
        onClickBadge={onClickBadge}
        onCancelComposer={onCancelComposer}
        onCreateAnnotation={onCreateAnnotation}
        onFocusLine={onFocusLine}
        onResolve={onResolve}
        onReopen={onReopen}
        onReanchor={onReanchor}
        onOpenFileToIssue={onOpenFileToIssue}
        onOpenWaiver={onOpenWaiver}
        onRevokeWaiver={onRevokeWaiver}
      />
    </div>)}
    {diff?.truncated ? <p className="faint ig-note">The rest of this file's changes are not shown.</p> : null}
  </section>;
}

export default function IntegrationPanel({ params, setParams, context, visible, setTitle }: PanelProps<Params>) {
  const follow = context.mode === 'follow';
  const wsTeam = useHostWorkspace((w) => w?.teamId);
  const teamId = follow ? wsTeam ?? params.teamId : params.teamId;
  const focusTask = useWorkspaces((s) => (teamId ? s.teamFocus[teamId]?.taskId : undefined));
  const { data, error: teamError } = useTeam(teamId, visible);
  const candidates = useMemo(() => (data?.tasks ?? []).filter(t => t.integration || t.integrationHistory?.length).sort((a, b) => b.number - a.number), [data]);
  // Follow: the task selected in the team, else one that needs you, else the latest one with changes.
  const needs = candidates.find(t => ['review', 'partial', 'conflict', 'failed'].includes(t.integration?.state ?? ''));
  const taskId = follow ? (data?.tasks.some(t => t.id === focusTask && (t.integration || t.integrationHistory?.length)) ? focusTask : params.taskId && candidates.some(t => t.id === params.taskId) ? params.taskId : needs?.id ?? candidates[0]?.id) : params.taskId;
  const task = data?.tasks.find(t => t.id === taskId);
  useEffect(() => { if (taskId && (taskId !== params.taskId || teamId !== params.teamId)) setParams({ teamId, taskId }); }, [taskId, teamId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setTitle(task ? `Changes · ${T(task)}` : 'Changes'); }, [task?.number, setTitle]); // eslint-disable-line react-hooks/exhaustive-deps
  const { busy, error, act } = useAct();
  const [selected, setSelected] = useState<string | undefined>(params.path);
  const ig = task?.integration, manifest = ig?.manifest, entries = manifest?.entries ?? [];
  useEffect(() => { if (entries.length && (!selected || !entries.some(e => e.path === selected))) setSelected(entries.find(e => !e.unsafe && e.decision === 'review')?.path ?? entries[0]!.path); }, [manifest?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // Following, the inspector shows the diff of the file opened in the editor when this task changed it (2026-10-11).
  const editing = useEditorStatus((st) => st.status?.path);
  useEffect(() => { if (follow && editing && editing !== selected && entries.some(e => e.path === editing)) setSelected(editing); }, [editing, manifest?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Stage 5 Approved Layout C: hybrid gutter badges + collapsible right rail + responsive inline fallback.
  const rootEl = useRef<HTMLDivElement>(null);
  const toast = useApp((st) => st.toast);
  const narrow = useContainerNarrow(rootEl, 1080);
  const [railPref, setRailPref] = useState<'auto' | 'open' | 'closed'>('auto');
  const [selectedAnnId, setSelectedAnnId] = useState<string | null>(null);
  const [expandedInlineIds, setExpandedInlineIds] = useState<Set<string>>(() => new Set());
  const [composer, setComposer] = useState<ComposerTarget | null>(null);
  const [issueModalAnn, setIssueModalAnn] = useState<DiffAnnotationRecord | null>(null);
  const [waiverTarget, setWaiverTarget] = useState<{ annotation: DiffAnnotationRecord; finding: LinkedFindingInfo } | null>(null);
  const [diffMeta, setDiffMeta] = useState<DiffRevisionMetadata>({});
  const [activeFileLines, setActiveFileLines] = useState<readonly DualDiffLine[]>([]);

  const projectId = data?.team.projectId;
  const fallbackRepoKey = manifest?.destination ? normalizeRepositoryKeyClient(manifest.destination) : data?.team.cwd ? normalizeRepositoryKeyClient(data.team.cwd) : '';
  const exactRepoKey = diffMeta.repositoryKey ? normalizeRepositoryKeyClient(diffMeta.repositoryKey) : fallbackRepoKey;
  const exactBaseRef = !isSymbolicOrMissingRef(diffMeta.baseRef)
    ? diffMeta.baseRef!.trim()
    : !isSymbolicOrMissingRef(manifest?.base)
      ? manifest!.base.trim()
      : undefined;
  const afterSnapshotSha = diffMeta.afterSnapshotSha;
  const ann = useAnnotations({
    projectId,
    enabled: visible && !!projectId,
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

  const selPathNorm = selected ? normalizeAnnotationPath(selected) : '';
  const activeFileAnns = useMemo(() => (selPathNorm ? annsByFile.get(selPathNorm) ?? [] : []), [annsByFile, selPathNorm]);
  const activeAnchorTarget = useMemo<LiveAnchorTarget>(
    () => ({
      repositoryKey: exactRepoKey || undefined,
      filePath: selPathNorm || undefined,
      baseRef: exactBaseRef,
      afterSnapshotSha,
      worktreeId: diffMeta.worktreeId,
    }),
    [exactRepoKey, selPathNorm, exactBaseRef, afterSnapshotSha, diffMeta.worktreeId],
  );
  const activePartition = useMemo(
    () => partitionAnnotationsForTarget(activeFileAnns, activeAnchorTarget),
    [activeFileAnns, activeAnchorTarget],
  );
  const identityUnavailableReason = !exactRepoKey || !exactBaseRef
    ? 'Exact revision identity is unavailable for this worktree diff; adding new annotations is disabled.'
    : null;

  // v1 quietness: when annotations are disabled on this service, keep Changes clean and quiet (no rail!).
  const annotationsEnabled = Boolean(projectId && !ann.unavailableReason);
  const railOpen = railPref === 'open' || (railPref === 'auto' && !narrow);
  const showRightRail = Boolean(annotationsEnabled && railOpen);
  const inlineFallbackActive = !showRightRail;

  const handleDiffMeta = useCallback((meta: DiffRevisionMetadata, lines: readonly DualDiffLine[]) => {
    setDiffMeta(meta);
    setActiveFileLines(lines);
  }, []);

  const handleFocusLine = useCallback((item: DiffAnnotationRecord) => {
    setSelectedAnnId(item.id);
    const el = rootEl.current?.querySelector(
      `[data-diff-line="${item.startLine}"][data-diff-side="${item.side}"]`,
    );
    if (el && typeof (el as HTMLElement).scrollIntoView === 'function') {
      (el as HTMLElement).scrollIntoView({ block: 'center' });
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

  const blockingCount = useMemo(
    () => ann.annotations.filter((a) => isUnwaivedBlocking(a, ann.findingsById, ann.waiversByFindingId)).length,
    [ann.annotations, ann.findingsById, ann.waiversByFindingId],
  );
  const outdatedCount = useMemo(
    () => ann.annotations.filter((a) => a.status === 'outdated_moved').length,
    [ann.annotations],
  );

  if (!teamId) return <div className="sw-panel-unavailable" role="note"><GitCompareArrows size={20} aria-hidden /><p>{follow ? 'This panel follows the team this workspace is linked to. Open a team\'s layout from the Team panel (Open team layout).' : 'Open it from a task in the Team panel (Inspect changes).'}</p></div>;
  // a deleted team: say so rather than keep showing its last loaded changes (2026-10-11)
  if (teamError && /not found/i.test(teamError)) return <MissingTeam error={teamError} />;
  if (!data) return <div className="sw-quiet" role="status">{teamError ? `This team is not available: ${teamError}` : 'Loading the team…'}</div>;
  if (!task) return <div className="sw-panel-unavailable" role="note"><GitCompareArrows size={20} aria-hidden /><p>No task has changes to integrate yet. When a teammate working in its own worktree finishes a task, its changes appear here before anything goes into the project.</p></div>;

  const owner = data.participants.find(p => p.id === (ig?.participantId ?? task.ownerId));
  const send = (input: IntegrateInput) => act(() => teamsApi.integrate(data.team.id, task.id, input));
  const decide = (path: string, decision: ChangeDecision, hunks?: string[] | null) => void send({ decide: { [path]: { decision, ...(hunks !== undefined ? { hunks } : {}) } }, ...(manifest ? { expect: manifest.id } : {}) });
  const group = (e: ManifestEntry): ChangeAssociation | 'never' => (e.unsafe ? 'never' : e.association);
  const count = (d: ChangeDecision) => entries.filter(e => !e.unsafe && e.decision === d).length;
  const include = count('include'), exclude = count('exclude'), review = count('review'), never = entries.filter(e => e.unsafe).length;
  const conflicts = ig?.state === 'conflict' ? (ig.files ?? []).filter(f => f.outcome === 'conflict') : [];
  const canIntegrate = !!manifest && ['review', 'partial', 'integrated', 'failed'].includes(ig?.state ?? '') && include > 0;
  const tests = task.links.filter(l => l.kind === 'test'), findings = task.links.filter(l => l.kind === 'finding');
  const sel = entries.find(e => e.path === selected);
  const history = [...(task.integrationHistory ?? [])].reverse();

  const adds = entries.reduce((n, e) => n + (e.adds ?? 0), 0), dels = entries.reduce((n, e) => n + (e.dels ?? 0), 0);
  const PILLS: Record<string, { tone: string; text: string }> = { review: { tone: 'ok', text: 'Ready for review' }, partial: { tone: 'gold', text: 'Partly integrated' }, conflict: { tone: 'bad', text: 'Conflicts' }, integrated: { tone: 'done', text: 'Integrated' }, pending: { tone: 'busy', text: 'Preparing' }, running: { tone: 'busy', text: 'Integrating' }, failed: { tone: 'bad', text: 'Failed' }, skipped: { tone: 'quiet', text: 'Left in worktree' }, nothing: { tone: 'quiet', text: 'Nothing to integrate' } };
  const pill = !ig ? { tone: 'done', text: 'Integrated earlier' } : PILLS[ig.state] ?? { tone: 'quiet', text: ig.state };
  const passes = tests.filter(l => verdictOf(l.detail) === 'pass').length, fails = tests.filter(l => verdictOf(l.detail) === 'fail').length;
  const groupsShown = GROUPS.filter(x => entries.some(e => group(e) === x.id));
  // what happens next, in one line (the inspector's fourth question)
  const who = owner ? `@${owner.handle}` : 'the teammate', plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const next = !ig ? '' : ({
    review: review ? `Next: decide ${plural(review, 'change')}, then integrate or request changes.` : include ? `Next: integrate ${plural(include, 'change')}, or request changes from ${who}.` : `Next: nothing is included; leave it in ${who}'s worktree, or include a change to integrate it.`,
    partial: `Next: decide the ${plural(review, 'remaining change')}; until then they stay in ${who}'s worktree.`,
    conflict: `Next: keep the project's version, take ${who}'s, or send ${T(task)} back to rework.`,
    pending: 'Next: Lattice Aspect is reading the worktree; the changes appear here.',
    running: 'Next: the included changes are being written into the project.',
    integrated: `Done: in the project since ${time(ig.at)}${ig.by === 'team-run' ? ', integrated by the Team Run' : ''}.`,
    failed: 'Next: read why above, then integrate again or leave the changes in the worktree.',
    skipped: `Left in ${who}'s worktree: nothing went into the project.`,
    nothing: 'Nothing to integrate for this task.',
  } as Record<string, string>)[ig.state] ?? '';
  // Request changes writes a note to the owner into the team conversation's message box; nothing is sent from here. The
  // conversation ticks the owner alone (2026-11-13: tick boxes in place of a leading @handle).
  const requestChanges = () => {
    if (!owner) return;
    const text = `Changes requested on ${T(task)} (${task.title}): `;
    if (composeInto({ text, to: owner.handle })) return;
    dock.open('shared-conversation', { roomId: task.roomId });
    window.setTimeout(() => { if (!composeInto({ text, to: owner.handle })) useApp.getState().toast('Open the team conversation to write your request.', 'warn'); }, 400);
  };

  return <div className="ig sw-fill" ref={rootEl} style={owner ? identStyle(owner.color) : undefined}>
    <section className="ig-hero" aria-label={`${T(task)} review`}>
      <div className="ig-hero-main">
        <div className="ig-hero-title"><h3 title={task.title}>{task.title}</h3><span className={`ig-pill t-${pill.tone}`} role="status">{pill.text}</span></div>
        {task.result?.summary || task.detail ? <p className="ig-hero-desc">{(task.result?.summary || task.detail).slice(0, 360)}</p> : null}
        <div className="ig-hero-meta">
          <span className="ig-tid">{T(task)}</span>
          <IssueChips refs={task.issues} compact />
          {owner ? <AgentLabel handle={owner.handle} slot={owner.color} role={owner.role} provider={owner.provider} compact /> : <span className="faint">a former teammate</span>}
          {manifest ? <span className="ig-route" title={`${manifest.worktree.path} → ${manifest.destination}`}><GitBranch size={11} aria-hidden /><span className="ig-route-text">{manifest.worktree.branch.split('/').pop()} → {tailPath(manifest.destination, 1)}</span></span> : null}
          {ig?.at ? <span className="faint">{time(ig.at)}{ig.by && ['integrated', 'partial', 'conflict', 'failed', 'running'].includes(ig.state) ? ` · ${ig.by === 'user' ? 'by you' : 'by the Team Run'}` : ''}</span> : null}
        </div>
        {next ? <p className={`ig-next st-${ig?.state}`}><ArrowRight size={13} aria-hidden />{next}</p> : null}
      </div>
      <div className="ig-hero-actions">
        {manifest ? <button className="btn primary ig-approve" disabled={busy || !canIntegrate} title={canIntegrate ? `Approve and integrate the ${include} included change${include === 1 ? '' : 's'}: each is checked against the content you see here, merged three ways with the project, and nothing else is touched` : 'Include at least one change first'} onClick={() => void send({ integrate: true, expect: manifest.id })}><GitMerge size={14} /> Integrate {include} change{include === 1 ? '' : 's'}</button> : null}
        {owner ? <button className="btn ig-request" disabled={busy} title={`Write @${owner.handle} what to change: the team conversation's message box gets a note to them about ${T(task)}; you send it`} onClick={requestChanges}><MessageSquareText size={14} /> Request changes</button> : null}
      </div>
    </section>

    {['pending', 'running', 'conflict', 'failed'].includes(ig?.state ?? '') ? <div className={`ig-state st-${ig?.state ?? 'none'}`} role="status">
      <span className="ig-state-glyph" aria-hidden>{ig?.state === 'conflict' ? <TriangleAlert size={12} /> : ig?.state === 'integrated' ? <Check size={12} /> : ig?.state === 'review' || ig?.state === 'partial' ? <CircleHelp size={12} /> : <GitMerge size={12} />}</span>
      <strong>{ig ? STATE_TEXT[ig.state] ?? ig.state : 'Integrated earlier'}</strong>
      {ig?.detail ? <span className="ig-state-detail">{ig.detail}</span> : null}
    </div> : null}

    <div className="ig-filesum">
      <strong>{entries.length} file{entries.length === 1 ? '' : 's'} changed</strong>
      {entries.length ? <><span className="ig-add">+{adds}</span><span className="ig-del">−{dels}</span></> : null}
      {blockingCount ? <span className="ann-pill t-danger">{blockingCount} blocking</span> : null}
      {outdatedCount ? <span className="ann-pill t-warn">{outdatedCount} outdated</span> : null}
      <span className="grow" />
      {annotationsEnabled && sel ? (
        <>
          <button
            type="button"
            className="btn ghost sm"
            disabled={ann.mutating || Boolean(identityUnavailableReason) || Boolean(sel.unsafe)}
            onClick={() => {
              const firstLine = activeFileLines.find((l) => l.anchorLine !== null);
              const targetSide: DiffAnnotationSide = firstLine?.side ?? 'after';
              const targetLine = firstLine?.anchorLine ?? 1;
              setComposer({
                filePath: normalizeAnnotationPath(sel.path),
                side: targetSide,
                startLine: targetLine,
                endLine: targetLine,
                source: showRightRail ? 'rail' : 'diff',
                lineAnchorContent: extractAnchorContent(activeFileLines, targetSide, targetLine, targetLine),
              });
              if (!showRightRail && !narrow) setRailPref('open');
            }}
            title={identityUnavailableReason ?? 'Add an annotation to the selected file'}
          >
            <MessageSquarePlus size={12} aria-hidden /> Annotate
          </button>
          <button
            type="button"
            className="btn ghost sm"
            aria-pressed={showRightRail}
            onClick={() => setRailPref(showRightRail ? 'closed' : 'open')}
            title={showRightRail ? 'Hide annotation rail' : 'Show annotation rail'}
          >
            <PanelRight size={12} aria-hidden /> Rail{activeFileAnns.length ? ` (${activeFileAnns.length})` : ''}
          </button>
        </>
      ) : null}
      {manifest ? <span className="ig-summary" aria-label="Decisions">
        <span className="ig-chip d-include" title="Included: goes into the project when you integrate"><Check size={11} aria-hidden />{include}</span>
        <span className="ig-chip d-exclude" title="Excluded: stays in the teammate's worktree"><Ban size={11} aria-hidden />{exclude}</span>
        <span className={`ig-chip d-review${review ? ' attn' : ''}`} title="Undecided: not integrated until you include it"><CircleHelp size={11} aria-hidden />{review} to decide</span>
        {never ? <span className="ig-chip d-never" title="Never integrated (links, protected or credentials-like paths)"><Lock size={11} aria-hidden />{never}</span> : null}
        {conflicts.length ? <span className="ig-chip d-conflict attn"><TriangleAlert size={11} aria-hidden />{conflicts.length}</span> : null}
      </span> : null}
      {candidates.length > 1 ? <select className="ig-task" aria-label="Task" value={task.id} onChange={(e) => { const t = data.tasks.find(x => x.id === e.target.value); setParams({ teamId, taskId: e.target.value }); if (follow && t) useWorkspaces.getState().setTeamTask(data.team.id, t.id, t.ownerId); }}>
        {candidates.map(t => <option key={t.id} value={t.id}>{T(t)} · {t.title.slice(0, 60)}{t.integration ? ` · ${t.integration.state}` : ''}</option>)}
      </select> : null}
      <button className="sw-icon-btn" disabled={busy || ig?.state === 'running' || ig?.state === 'pending'} title="Rescan: read the worktree again and rebuild this list (your decisions stay with unchanged content)" aria-label="Rescan the worktree" onClick={() => void send({ rescan: true })}><RefreshCw size={13} /></button>
    </div>

    {conflicts.length ? <div className="ig-conflicts" role="group" aria-label="Conflicts">
      {conflicts.map(f => <div key={f.path} className="ig-conflict"><TriangleAlert size={11} aria-hidden /><code>{f.path}</code><span className="faint">{f.detail}</span></div>)}
      <div className="managed-actions">
        <button className="btn sm" disabled={busy} title="Integrate the rest; keep the project's version of each conflicting file" onClick={() => void send({ decision: 'project' })}>Keep project version</button>
        <button className="btn sm" disabled={busy} title="Replace each conflicting file with the teammate's version (recorded as your decision)" onClick={() => void send({ decision: 'agent' })}>Take @{owner?.handle}'s version</button>
        <button className="btn sm" disabled={busy} title="Reopen the task: the project's current state is merged into the worktree with conflict markers to resolve" onClick={() => void send({ sendBack: true })}>Send back to @{owner?.handle}</button>
      </div>
    </div> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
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

    {entries.length ? <div className="ig-body">
      <nav className="ig-files" role="grid" aria-label="Changed files">
        {GROUPS.map(g => { const list = entries.filter(e => group(e) === g.id); if (!list.length) return null; return <div key={g.id} className={`ig-group g-${g.id}`}>
          {groupsShown.length > 1 || g.id !== 'task' ? <div className="ig-group-head" title={g.hint}>{g.label} <span className="faint">{list.length}</span></div> : null}
          {list.map(e => {
            const fileAnns = annsByFile.get(normalizeAnnotationPath(e.path)) ?? [];
            const fileBlocking = fileAnns.some((a) => isUnwaivedBlocking(a, ann.findingsById, ann.waiversByFindingId));
            return <FileRow key={e.path} entry={e} selected={e.path === selected} busy={busy} annCount={fileAnns.length} hasBlocking={fileBlocking} onSelect={() => { setSelected(e.path); setComposer(null); setParams({ path: e.path }); }} onDecide={(d) => decide(e.path, d, d === 'include' ? undefined : null)} />;
          })}
        </div>; })}
        {manifest?.truncated ? <p className="faint ig-note">Only the first 500 changes are listed.</p> : null}
      </nav>
      {sel ? <div className={`ann-split${showRightRail ? ' rail-visible' : ''}`}>
        <div className="ann-split-main">
          <DiffView
            key={`${manifest!.id}:${sel.path}`}
            teamId={data.team.id}
            task={task}
            entry={sel}
            busy={busy}
            decide={decide}
            projectId={projectId}
            exactRepoKey={exactRepoKey || undefined}
            exactBaseRef={exactBaseRef}
            annotations={activePartition.live}
            anchorTarget={activeAnchorTarget}
            findingsById={ann.findingsById}
            waiversByFindingId={ann.waiversByFindingId}
            suggestedLinesById={ann.suggestedLinesById}
            selectedAnnId={selectedAnnId}
            expandedInlineIds={expandedInlineIds}
            inlineFallbackActive={inlineFallbackActive}
            composer={composer}
            annBusy={ann.mutating}
            annError={ann.error}
            canAnnotate={Boolean(annotationsEnabled && !identityUnavailableReason && !sel.unsafe)}
            onMeta={handleDiffMeta}
            onAddLine={(side, lineNum, content) =>
              setComposer({
                filePath: normalizeAnnotationPath(sel.path),
                side,
                startLine: lineNum,
                endLine: lineNum,
                source: 'diff',
                ...(content ? { lineAnchorContent: content } : {}),
              })
            }
            onClickBadge={handleClickBadge}
            onCancelComposer={() => setComposer(null)}
            onCreateAnnotation={handleCreateAnnotation}
            onFocusLine={handleFocusLine}
            onResolve={(a) => void ann.resolve(a.id)}
            onReopen={(a) => void ann.reopen(a.id)}
            onReanchor={async (a, input) => { await ann.requestReanchor(a, input); }}
            onOpenFileToIssue={(a) => { ann.clearError(); setIssueModalAnn(a); }}
            onOpenWaiver={(a, f) => { ann.clearError(); setWaiverTarget({ annotation: a, finding: f }); }}
            onRevokeWaiver={(w) => { void ann.revokeWaiver(w.decisionId).then((ok) => { if (ok) toast('Revoked owner waiver', 'ok'); }); }}
          />
        </div>
        {showRightRail && projectId ? (
          <AnnotationRail
            annotations={activePartition.live}
            otherAnnotations={activePartition.otherRevisions}
            findingsById={ann.findingsById}
            waiversByFindingId={ann.waiversByFindingId}
            suggestedLinesById={ann.suggestedLinesById}
            selectedId={selectedAnnId}
            busy={ann.mutating}
            loading={ann.loading}
            identityUnavailableReason={identityUnavailableReason}
            provenanceHeldNotice={ann.provenanceHeldNotice}
            onDismissProvenanceHeld={ann.clearProvenanceHeldNotice}
            error={ann.error}
            projectId={projectId}
            repositoryKey={exactRepoKey || undefined}
            revisionRef={exactBaseRef}
            snapshotSha={afterSnapshotSha}
            worktreeId={diffMeta.worktreeId}
            composerTarget={composer}
            resolveAnchorContent={(s, st, en) => extractAnchorContent(activeFileLines, s, st, en)}
            onStartNew={() => {
              const firstLine = activeFileLines.find((l) => l.anchorLine !== null);
              const side: DiffAnnotationSide = firstLine?.side ?? 'after';
              const lineNum = firstLine?.anchorLine ?? 1;
              setComposer({
                filePath: normalizeAnnotationPath(sel.path),
                side,
                startLine: lineNum,
                endLine: lineNum,
                source: 'rail',
                lineAnchorContent: extractAnchorContent(activeFileLines, side, lineNum, lineNum),
              });
            }}
            onCancelComposer={() => setComposer(null)}
            onCreateAnnotation={handleCreateAnnotation}
            onFocusLine={handleFocusLine}
            onResolve={(a) => void ann.resolve(a.id)}
            onReopen={(a) => void ann.reopen(a.id)}
            onReanchor={async (a, input) => { await ann.requestReanchor(a, input); }}
            onOpenFileToIssue={(a) => { ann.clearError(); setIssueModalAnn(a); }}
            onOpenWaiver={(a, f) => { ann.clearError(); setWaiverTarget({ annotation: a, finding: f }); }}
            onRevokeWaiver={(w) => { void ann.revokeWaiver(w.decisionId).then((ok) => { if (ok) toast('Revoked owner waiver', 'ok'); }); }}
            onCollapse={() => setRailPref('closed')}
          />
        ) : null}
      </div> : null}
    </div> : ig && ['pending', 'running'].includes(ig.state) ? <div className="sw-quiet" role="status">{STATE_TEXT[ig.state]}</div> : <p className="faint ig-note">{ig?.state === 'nothing' ? 'The worktree had no changes for this task.' : 'Nothing is waiting in the worktree for this task.'}</p>}

    <section className={`ig-tests v-${fails ? 'fail' : tests.length ? 'pass' : 'none'}`} aria-label="Test results">
      <header className="ig-tests-head">
        <span className="ig-tests-icon" aria-hidden>{fails ? <CircleX size={17} /> : tests.length ? <CircleCheck size={17} /> : <CircleDashed size={17} />}</span>
        <h4>Test results</h4>
        <span className="grow" />
        <span className="ig-tests-sum">{tests.length ? `${passes} of ${tests.length} reported run${tests.length === 1 ? '' : 's'} passing${fails ? ` · ${fails} failing` : ''}` : `No test runs reported for ${T(task)}`}</span>
      </header>
      {tests.slice(-6).map((l, i) => { const v = verdictOf(l.detail), by = data.participants.find(p => p.id === l.by); return <div key={i} className={`ig-test v-${v}`}>
        <span className="ig-test-icon" aria-label={v === 'pass' ? 'passed' : v === 'fail' ? 'failed' : 'result unclear'}>{v === 'pass' ? <CircleCheck size={14} /> : v === 'fail' ? <CircleX size={14} /> : <CircleDashed size={14} />}</span>
        <code title={l.label}>{l.label}</code><span className="ig-test-result" title={l.detail}>{l.detail}</span>{by ? <span className="ig-test-by"><AgentMark slot={by.color} />@{by.handle}</span> : null}
      </div>; })}
      {tests.length ? <p className="ig-tests-note">Reported by the teammate in its completion report; Lattice Aspect did not run these.</p> : null}
    </section>

    <details className="ig-more">
      <summary>Acceptance, findings and integration history</summary>
      <div className="ig-evidence-row">
        <section className="ig-panel-sec"><h5>Acceptance criteria</h5>
          {task.acceptance.length ? <ul className="ig-criteria">{task.acceptance.map((c, i) => <li key={i}>{c}</li>)}</ul> : <p className="faint">{T(task)} has no acceptance criteria.</p>}
          {findings.length ? findings.slice(-6).map((l, i) => <div key={i} className={`ig-finding sev-${l.severity ?? 'info'}`}>{l.path ? <code>{l.path}</code> : null} {l.detail ?? l.label}</div>) : null}
          {owner ? <button className="btn ghost sm" onClick={() => { useWorkspaces.getState().setTeamFocus(data.team.id, owner.id); dock.open('managed-activity', { sessionId: owner.sessionId }); }}><AgentMark slot={owner.color} /> @{owner.handle}'s runtime records</button> : null}
        </section>
        <section className="ig-panel-sec"><h5><History size={11} aria-hidden /> Integration history</h5>
          {history.length ? history.map(r => <div key={r.id} className="ig-record">
            <div className="faint">{time(r.at)} · {r.by === 'user' ? 'you' : 'Team Run'}</div>
            {r.integrated.map(f => <div key={f.path} className={`ig-rec-file o-${f.outcome}`}><Check size={10} aria-hidden /><code>{f.path}</code><span className="faint">{f.outcome.replace('-', ' ')}{f.hunks ? ` · ${f.hunks}` : ''}</span></div>)}
            {r.left.map(f => <div key={f.path} className="ig-rec-file left"><Ban size={10} aria-hidden /><code>{f.path}</code><span className="faint">{f.reason}</span></div>)}
          </div>) : <p className="faint">Nothing from {T(task)} has gone into the project yet.</p>}
        </section>
      </div>
    </details>

    {ig && ['review', 'partial', 'conflict', 'failed', 'pending'].includes(ig.state) ? <div className="ig-foot">
      {ig.state === 'partial' ? <button className="btn ghost sm" disabled={busy || !review} title="Exclude every change still waiting for a decision: they stay in the teammate's worktree" onClick={() => void send({ decide: Object.fromEntries(entries.filter(e => !e.unsafe && e.decision === 'review').map(e => [e.path, { decision: 'exclude' as const, hunks: null }])), ...(manifest ? { expect: manifest.id } : {}) })}>Exclude the remaining changes</button> : <button className="btn ghost sm" disabled={busy} title="Leave every remaining change in the teammate's worktree; nothing is written to the project" onClick={() => void send({ skip: true })}>Leave all in worktree</button>}
      <span className="faint">Integration never stages, commits or pushes. Excluded changes stay in @{owner?.handle ?? 'the teammate'}'s worktree.</span>
    </div> : null}
    {issueModalAnn ? (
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
    {waiverTarget ? (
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
