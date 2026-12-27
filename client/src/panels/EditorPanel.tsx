import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { EditorState, Transaction, type Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AlertTriangle, ChevronRight, Columns2, Copy, Eye, FilePlus2, FileText, FolderOpen, GitCompare, History, Image as ImageIcon, ListPlus, Lock, MessageSquarePlus, MessageSquareText, MoreHorizontal, PanelRight, PencilLine, RotateCcw, Save, ScanSearch, X } from 'lucide-react';
import type { PanelProps } from './types';
import { DocModel, editorFileStatus, type DocState } from './editor/docModel';
import { baseExtensions, editorTheme, isMarkdown, remote, themeCompartment } from './editor/cm';
import { scrollToAnnotationLine, setEditorAnnotations, type EditorAnnotationState } from './editor/annotations';
import {
  AnnotationCard,
  AnnotationComposer,
  AnnotationRail,
  FileToIssueModal,
  OwnerWaiverModal,
  ProvenanceActivationModal,
  extractDocumentLineContent,
  formatLineRange,
  isSymbolicOrMissingRef,
  normalizeAnnotationPath,
  normalizeRepositoryKeyClient,
  partitionAnnotationsForTarget,
  useAnnotations,
  useContainerNarrow,
  type ComposerTarget,
  type DiffAnnotationRecord,
  type LinkedFindingInfo,
  type LiveAnchorTarget,
} from './annotations';
import './annotations/annotations.css';
import { themeHosts, type ThemeView } from '../themes/runtime';
import { onThemeFor } from '../themes/useTheme';
import { dock } from '../workspaces/dock';
import { setUnsaved } from '../workspaces/unsaved';
import { openMenuAt, type MenuEntry } from '../workspaces/Menu';
import { outsideEntries, useLauncherApps } from '../workspaces/openOutside';
import { wsApi, type FileRoot } from '../workspaces/api';
import { useApp } from '../store';
import { useWorkspaces } from '../workspaces/store';
import { useHostWorkspace } from '../workspaces/host';
import { composeInto, useComposers } from '../workspaces/compose';
import { useEditorStatus } from '../workspaces/editorStatus';
import { adopt, teamsApi } from '../teams/teams-api';
import { LineDiff, relTime } from '../components/ui';
import { IMAGE_RE, MEDIA_RE, parentOf } from './fileKinds';
import { copyText, fmtBytes } from './util';

/**
 * The Editor: text and Markdown in the folders the service permits (the vault is read-only). Two views of one file
 * share one document. Changes are kept as a recoverable draft until saved; saving is explicit (Ctrl+S) and checked
 * against the version on disk, so an agent's or another program's change is never overwritten without a choice.
 */

type View = 'edit' | 'preview' | 'split';
const PREVIEW_MAX = 400_000;

export default function EditorPanel({ panelId, params, setParams, setTitle, visible, active, popout, context }: PanelProps) {
  const root = typeof params.root === 'string' ? params.root : undefined;
  const path = typeof params.path === 'string' ? params.path : undefined;
  const revisionRef = typeof params.revisionRef === 'string' ? params.revisionRef : undefined;
  const repositoryKey = typeof params.repositoryKey === 'string' ? params.repositoryKey : undefined;
  const snapshotSha = typeof params.snapshotSha === 'string' ? params.snapshotSha : undefined;
  const worktreeId = typeof params.worktreeId === 'string' && params.worktreeId.trim() ? params.worktreeId.trim() : undefined;
  if (!root || !path) return <NoFile panelId={panelId} projectId={context.projectId ?? context.workspaceProjectId} onOpen={(r, p) => setParams({ root: r, path: p })} />;
  return <FileEditor key={`${root}:${path}`} panelId={panelId} root={root} path={path} revisionRef={revisionRef} repositoryKey={repositoryKey} snapshotSha={snapshotSha} worktreeId={worktreeId} view={params.view as View | undefined} setView={(v) => setParams({ view: v })} setTitle={setTitle} visible={visible} active={active} popout={popout} />;
}

/** The shared document for a file, held while this view is mounted (opened in an effect, so it is released exactly once). */
function useDoc(root: string, path: string): DocModel | undefined {
  const [doc, setDoc] = useState<DocModel>();
  useEffect(() => {
    const d = DocModel.open(root, path);
    setDoc(d);
    return () => d.release();
  }, [root, path]);
  return doc;
}

function FileEditor(props: { panelId: string; root: string; path: string; revisionRef?: string; repositoryKey?: string; snapshotSha?: string; worktreeId?: string; view?: View; setView: (v: View) => void; setTitle: (t: string) => void; visible: boolean; active: boolean; popout: boolean }) {
  const doc = useDoc(props.root, props.path);
  if (!doc) return <div className="sw-panel-loading pulse">Opening {props.path.split('/').pop()}…</div>;
  return <DocEditor doc={doc} {...props} />;
}

function DocEditor({ doc, panelId, root, path, revisionRef: revParam, repositoryKey: repoKeyParam, snapshotSha: snapParam, worktreeId: worktreeIdParam, view: viewParam, setView, setTitle, visible, active, popout }: { doc: DocModel; panelId: string; root: string; path: string; revisionRef?: string; repositoryKey?: string; snapshotSha?: string; worktreeId?: string; view?: View; setView: (v: View) => void; setTitle: (t: string) => void; visible: boolean; active: boolean; popout: boolean }) {
  const s = useSyncExternalStore(
    useCallback((l: () => void) => doc.subscribe(l), [doc]),
    () => doc.state,
  );
  const ask = useApp((st) => st.ask);
  const toast = useApp((st) => st.toast);
  const apps = useLauncherApps();
  const rootEl = useRef<HTMLDivElement>(null);
  const cmViewRef = useRef<EditorView | undefined>(undefined);
  const [compare, setCompare] = useState(false);
  const [cursor, setCursor] = useState<{ line: number; col: number; sel: number }>({ line: 1, col: 1, sel: 0 });
  const [rootInfo, setRootInfo] = useState<FileRoot>();
  const [gitIdentity, setGitIdentity] = useState<{ repositoryKey?: string; baseRef?: string; afterSnapshotSha?: string; worktreeId?: string }>({});
  const [railPref, setRailPref] = useState<'auto' | 'open' | 'closed'>('auto');
  const [inlineOpen, setInlineOpen] = useState(false);
  const [selectedAnnId, setSelectedAnnId] = useState<string | null>(null);
  const [composer, setComposer] = useState<ComposerTarget | null>(null);
  const [issueModalAnn, setIssueModalAnn] = useState<DiffAnnotationRecord | null>(null);
  const [waiverTarget, setWaiverTarget] = useState<{ annotation: DiffAnnotationRecord; finding: LinkedFindingInfo } | null>(null);
  const narrow = useContainerNarrow(rootEl, 760);
  const name = path.split('/').pop() ?? path;
  const md = isMarkdown(path);
  const view: View = md ? (viewParam ?? 'edit') : 'edit';
  const readOnly = !!s.base?.readOnly;

  const projectId = rootInfo?.projectId;
  const normFilePath = useMemo(() => normalizeAnnotationPath(path), [path]);

  // Read-only git revision/snapshot identity lookup for project files (never falls back to symbolic HEAD).
  useEffect(() => {
    if (!visible || !projectId || rootInfo?.kind !== 'project') return;
    let live = true;
    void wsApi
      .diff(root, false, normFilePath)
      .then((res) => {
        if (!live) return;
        setGitIdentity({
          repositoryKey: res.repositoryKey ? normalizeRepositoryKeyClient(res.repositoryKey) : undefined,
          baseRef: !isSymbolicOrMissingRef(res.baseRef) ? res.baseRef!.trim() : undefined,
          afterSnapshotSha: res.afterSnapshotSha ?? res.fileSnapshotShas?.[normFilePath],
          worktreeId: (res as { worktreeId?: string }).worktreeId?.trim() || undefined,
        });
      })
      .catch(() => {
        if (live) setGitIdentity({});
      });
    return () => { live = false; };
  }, [visible, projectId, rootInfo?.kind, root, normFilePath, s.base?.version]);

  const exactRepoKey = gitIdentity.repositoryKey
    ?? (repoKeyParam ? normalizeRepositoryKeyClient(repoKeyParam) : undefined);
  const exactBaseRef = gitIdentity.baseRef
    ?? (!isSymbolicOrMissingRef(revParam) ? revParam!.trim() : undefined);
  const currentSnapshotSha = !s.dirty
    ? (gitIdentity.afterSnapshotSha ?? (s.base?.version && /^[0-9a-f]{64}$/i.test(s.base.version) ? s.base.version.toLowerCase() : undefined) ?? snapParam)
    : undefined;
  const exactWorktreeId = gitIdentity.worktreeId ?? worktreeIdParam;

  const ann = useAnnotations({
    projectId,
    filePath: normFilePath,
    side: 'after',
    enabled: visible && !!projectId,
  });

  const editorAnchorTarget = useMemo<LiveAnchorTarget>(
    () => ({
      repositoryKey: exactRepoKey,
      filePath: normFilePath,
      side: 'after',
      baseRef: exactBaseRef,
      afterSnapshotSha: currentSnapshotSha,
      worktreeId: exactWorktreeId,
    }),
    [exactRepoKey, normFilePath, exactBaseRef, currentSnapshotSha, exactWorktreeId],
  );
  const editorPartition = useMemo(
    () => partitionAnnotationsForTarget(ann.annotations, editorAnchorTarget),
    [ann.annotations, editorAnchorTarget],
  );
  const identityUnavailableReason = s.dirty
    ? 'Save your edits before adding an annotation.'
    : !exactRepoKey || !exactBaseRef
      ? 'Exact git revision identity is unavailable for this file; adding new annotations is disabled.'
      : null;

  const annotationsEnabled = Boolean(projectId && !ann.unavailableReason);
  const railOpen = railPref === 'open' || (railPref === 'auto' && !narrow && ann.annotations.length > 0);
  const showRightRail = Boolean(annotationsEnabled && railOpen);
  const showInlineDrawer = Boolean(annotationsEnabled && !showRightRail && (inlineOpen || composer?.source === 'editor'));

  const editorAnnState = useMemo<EditorAnnotationState>(
    () => ({
      annotations: editorPartition.live,
      selectedId: selectedAnnId,
      findingsById: ann.findingsById,
      waiversByFindingId: ann.waiversByFindingId,
      anchorTarget: editorAnchorTarget,
    }),
    [editorPartition.live, selectedAnnId, ann.findingsById, ann.waiversByFindingId, editorAnchorTarget],
  );

  const handleMarkerClick = useCallback(
    (annotationIds: readonly string[]) => {
      const targetId = annotationIds[0] ?? null;
      setSelectedAnnId(targetId);
      if (narrow || !railOpen) {
        setInlineOpen(true);
      }
    },
    [narrow, railOpen],
  );

  const handleFocusAnnotationLine = useCallback((annotation: DiffAnnotationRecord) => {
    setSelectedAnnId(annotation.id);
    scrollToAnnotationLine(cmViewRef.current, annotation.startLine);
  }, []);

  const openEditorComposer = useCallback(
    (lineNum: number, source: 'rail' | 'editor') => {
      const content = extractDocumentLineContent(doc.state.doc.toString(), lineNum, lineNum);
      setComposer({
        filePath: normFilePath,
        side: 'after',
        startLine: lineNum,
        endLine: lineNum,
        source,
        ...(content ? { lineAnchorContent: content } : {}),
      });
      if (source === 'rail' && !narrow) setRailPref('open');
      else setInlineOpen(true);
    },
    [doc, normFilePath, narrow],
  );

  useEffect(() => setTitle(name), [name, setTitle]);
  // the status bar shows the active editor's cursor, language, encoding and line endings (editorStatus.ts)
  const publish = useEditorStatus((st) => st.publish), clearStatus = useEditorStatus((st) => st.clear);
  useEffect(() => {
    if (active || (visible && !useEditorStatus.getState().status)) publish({ panelId, root, path, line: cursor.line, col: cursor.col, sel: cursor.sel, language: langLabel(path), encoding: s.base ? encodingLabel(s.base.encoding) : undefined, eol: s.base?.eol.toUpperCase(), mixedEol: s.base?.mixedEol, dirty: s.dirty });
  }, [active, visible, cursor, s.base, s.dirty, panelId, root, path, publish]);
  useEffect(() => () => clearStatus(panelId), [panelId, clearStatus]);
  const composers = useComposers((st) => st.count);
  const teamId = useHostWorkspace((w) => w?.teamId);
  useEffect(() => setUnsaved(panelId, s.dirty), [panelId, s.dirty]);
  useEffect(() => () => setUnsaved(panelId, false), [panelId]);
  useEffect(() => {
    void wsApi
      .roots()
      .then((r) => setRootInfo(r.roots.find((x) => x.id === root)))
      .catch(() => undefined);
  }, [root]);

  // the file is checked while the panel is shown, and at once when it is shown again
  useEffect(() => {
    if (!visible) return;
    void doc.check();
    doc.watch(true);
    return () => doc.watch(false);
  }, [doc, visible]);

  const save = useCallback(async () => {
    const st = doc.state;
    if (st.base?.readOnly) return toast(`This file is read-only here${st.base.readOnlyReason ? `: ${st.base.readOnlyReason}` : ''}.`, 'warn');
    if (st.conflict) return toast('The file on disk changed. Choose what to do in the bar above the text first.', 'warn');
    if (!st.dirty && st.base?.version) return;
    const ok = await doc.save();
    if (ok) toast(`Saved ${name}`, 'ok');
  }, [doc, name, toast]);

  // closing the last view of a changed file asks first; the text is never lost silently
  useEffect(
    () =>
      dock.registerGuard(panelId, async () => {
        const st = doc.state;
        if (!st.dirty || doc.views() > 1) return true;
        const r = await ask({
          title: `Save changes to ${name}?`,
          message: st.conflict ? 'The file changed on disk since you opened it, so saving is held until you choose in the editor. You can keep your text as a recoverable draft, or discard it.' : 'Your changes are not in the file yet. Keep them as a draft to finish later, or discard them.',
          choices: [...(st.conflict || st.base?.readOnly ? [] : [{ id: 'save', label: 'Save', primary: true }]), { id: 'keep', label: 'Keep as draft', primary: !!st.conflict }, { id: 'discard', label: 'Discard changes', danger: true }],
          doc: rootEl.current?.ownerDocument,
        });
        if (!r.ok) return false;
        if (r.choice === 'save') return doc.save();
        if (r.choice === 'keep') {
          await doc.keepDraft();
          return true;
        }
        if (r.choice === 'discard') {
          await doc.discard();
          return true;
        }
        return false;
      }),
    [panelId, doc, ask, name],
  );

  const saveCopy = async () => {
    const dot = name.lastIndexOf('.');
    const suggestion = dot > 0 ? `${name.slice(0, dot)} copy${name.slice(dot)}` : `${name} copy`;
    const r = await ask({ title: 'Save a copy', message: 'Writes your text to a new file in the same folder. This file stays as it is.', input: { label: 'New file name', initial: suggestion, required: true }, confirmLabel: 'Save copy', doc: rootEl.current?.ownerDocument });
    if (!r.ok || !r.value) return;
    try {
      const p = await doc.saveCopy(r.value.trim());
      toast(`Saved a copy as ${p.split('/').pop()}`, 'ok');
      dock.open('editor', { root, path: p }, { from: panelId });
    } catch (err) {
      toast((err as Error).message, 'danger');
    }
  };

  const reloadTheirs = async () => {
    if (doc.state.dirty) {
      const r = await ask({ title: 'Load the file from disk?', message: 'Your unsaved changes in this editor are discarded.', confirmLabel: 'Discard mine and load', danger: true, doc: rootEl.current?.ownerDocument });
      if (!r.ok) return;
    }
    setCompare(false);
    await doc.reload();
  };

  const overwrite = async () => {
    const r = await ask({ title: s.conflict?.kind === 'deleted' ? 'Save the file again?' : 'Overwrite the file on disk?', message: s.conflict?.kind === 'deleted' ? 'The file is created again with your text.' : 'The version on disk is replaced by your text. Compare first if you are not sure what changed.', confirmLabel: s.conflict?.kind === 'deleted' ? 'Save' : 'Overwrite', danger: s.conflict?.kind !== 'deleted', doc: rootEl.current?.ownerDocument });
    if (!r.ok) return;
    setCompare(false);
    if (await doc.overwrite()) toast(`Saved ${name}`, 'ok');
  };

  const moreMenu = (el: HTMLElement) => {
    const entries: MenuEntry[] = [
      { id: 'reload', label: 'Reload from disk', icon: <RotateCcw size={13} />, onSelect: () => void reloadTheirs() },
      ...(readOnly ? [] : [{ id: 'copy', label: 'Save a copy…', icon: <FilePlus2 size={13} />, onSelect: () => void saveCopy() }]),
      { id: 'compare', label: 'Compare with the file on disk', icon: <GitCompare size={13} />, disabled: !s.dirty && !s.conflict, onSelect: () => setCompare(true) },
      'separator',
      { id: 'path', label: 'Copy path', icon: <Copy size={13} />, onSelect: () => void copyText(rootInfo ? `${rootInfo.path}\\${path.replace(/\//g, '\\')}` : path, toast) },
      { id: 'reveal', label: 'Show in the Explorer panel', icon: <FolderOpen size={13} />, onSelect: () => dock.open('explorer', { root, path: parentOf(path) }, { from: panelId }) },
      ...(MEDIA_RE.test(path) ? [{ id: 'media', label: 'Open in Media', icon: <ImageIcon size={13} />, onSelect: () => dock.open('media', { root, path }, { from: panelId }) }] : []),
      // outside Agentic OS (2026-10-22, the desktop app only; a new file that was never saved has nothing to open yet)
      ...(s.base?.version ? outsideEntries(root, path, 'file', apps, toast) : []),
    ];
    openMenuAt(el, entries, 'Editor actions');
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // inside the text, CodeMirror's own Ctrl+S has saved already
    if (e.defaultPrevented) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      e.stopPropagation();
      void save();
    }
  };

  const status = editorFileStatus(s);
  // Contextual actions (2026-10-11): Explain and Review write a request about this file into the open conversation's
  // message box for you to send; New task adds a to-do task to the team's board (starting it stays your choice there).
  const askAgent = (verb: 'explain' | 'review') => {
    const where = cursor.sel ? ` (the selected lines around ${cursor.line})` : '';
    const text = verb === 'explain' ? `Explain \`${path}\`${where}: what it does and how it fits the project.` : `Review \`${path}\`${where}: correctness, edge cases and anything that should change before it ships.`;
    if (!composeInto({ text })) toast('Open a conversation to ask an agent about this file.', 'warn');
  };
  const newTask = async (el: HTMLElement) => {
    if (!teamId) return;
    const r = await useApp.getState().ask({ title: 'New team task', message: `A to-do task on the team's board about ${path}. Nothing starts until you start it (or a running Team Run picks it up).`, input: { label: 'Title', initial: `Work on ${name}`, required: true }, confirmLabel: 'Add to the board', doc: el.ownerDocument });
    if (!r.ok || !r.value?.trim()) return;
    try {
      const out = await teamsApi.createTask(teamId, { key: crypto.randomUUID(), title: r.value.trim().slice(0, 200), detail: `File: ${path}`, kind: 'implement' });
      adopt(out.team);
      toast(`T${out.task.number} added to the board`, 'ok');
    } catch (e) {
      toast(`The task could not be added: ${(e as Error).message}`, 'danger');
    }
  };

  let body: React.ReactNode;
  if (s.status === 'loading') body = <div className="sw-panel-loading pulse">Opening {name}…</div>;
  else if (s.status === 'error')
    body = (
      <div className="sw-panel-unavailable" role="alert">
        <AlertTriangle size={20} aria-hidden />
        <p>{s.error ?? 'The file could not be opened.'}</p>
        <button className="btn sm" onClick={() => void doc.reload()}>
          <RotateCcw size={12} /> Try again
        </button>
      </div>
    );
  else if (s.status === 'missing')
    body = (
      <div className="sw-panel-unavailable" role="note">
        <FileText size={20} aria-hidden />
        <p>
          <b>{name}</b> is not in its folder any more. It may have been moved, renamed or deleted.
        </p>
        <div className="ed-row">
          <button className="btn sm" onClick={() => dock.open('explorer', { root, path: parentOf(path) }, { from: panelId })}>
            <FolderOpen size={12} /> Show the folder
          </button>
          <button className="btn sm ghost" onClick={() => void doc.reload()}>
            <RotateCcw size={12} /> Look again
          </button>
        </div>
      </div>
    );
  else if (s.status === 'too-large' || s.status === 'binary')
    body = (
      <div className="sw-panel-unavailable" role="note">
        <FileText size={20} aria-hidden />
        <p>{s.status === 'too-large' ? `${name} is ${fmtBytes(s.size ?? 0)}: larger than the editor opens (4 MB).` : `${name} is not a text file, so the editor does not show it.`}</p>
        {s.media || MEDIA_RE.test(path) ? (
          <button className="btn sm" onClick={() => dock.open('media', { root, path }, { from: panelId })}>
            <ImageIcon size={12} /> Open in Media
          </button>
        ) : null}
      </div>
    );
  else
    body = (
      <>
        <Banners s={s} name={name} onCompare={() => setCompare((c) => !c)} comparing={compare} onReload={() => void reloadTheirs()} onOverwrite={() => void overwrite()} onCopy={() => void saveCopy()} onDiscardRecovered={() => void reloadTheirs()} onDismissRecovered={() => doc.acknowledgeRecovery()} />
        {compare ? (
          <div className="ed-compare">
            <div className="ed-compare-head">
              <span>
                <b>On disk</b> (−) against <b>your text</b> (+)
              </span>
              <button className="sw-icon-btn" onClick={() => setCompare(false)} aria-label="Close the comparison">
                <X size={13} />
              </button>
            </div>
            <div className="ed-compare-body">{s.conflict?.disk?.text !== undefined || !s.conflict ? <LineDiff a={s.conflict?.disk?.text ?? s.saved.toString()} b={s.doc.toString()} /> : <p className="sw-quiet">The version on disk could not be read to compare.</p>}</div>
          </div>
        ) : null}
        <div className={`ann-split${showRightRail ? ' rail-visible' : ''}`}>
          <div className="ann-split-main">
            <div className={`ed-main v-${view}`}>
              {view !== 'preview' ? (
                <Surface
                  doc={doc}
                  viewId={panelId}
                  path={path}
                  readOnly={readOnly}
                  onSave={save}
                  onCursor={setCursor}
                  visible={visible}
                  autoFocus={active}
                  popout={popout}
                  annotationsState={editorAnnState}
                  onMarkerClick={handleMarkerClick}
                  onViewReady={(v) => {
                    cmViewRef.current = v;
                  }}
                />
              ) : null}
              {md && view !== 'edit' ? <Preview text={s.doc} root={root} path={path} from={panelId} /> : null}
            </div>
            {showInlineDrawer && projectId ? (
              <section className="ed-ann-inline-drawer" aria-label="Editor inline annotations">
                <div className="ed-ann-inline-head">
                  <span>
                    Notes on <code>{name}</code> ({ann.annotations.length})
                  </span>
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => {
                      setInlineOpen(false);
                      setComposer(null);
                    }}
                    aria-label="Close inline annotations"
                  >
                    <X size={12} aria-hidden />
                  </button>
                </div>
                {composer && composer.source === 'editor' && exactRepoKey && exactBaseRef ? (
                  <AnnotationComposer
                    projectId={projectId}
                    repositoryKey={exactRepoKey}
                    revisionRef={exactBaseRef}
                    snapshotSha={currentSnapshotSha}
                    worktreeId={exactWorktreeId}
                    target={composer}
                    busy={ann.mutating}
                    error={ann.error}
                    resolveAnchorContent={(_side, st, en) => extractDocumentLineContent(doc.state.doc.toString(), st, en)}
                    onSubmit={async (input) => {
                      const created = await ann.create(input);
                      if (created) {
                        setSelectedAnnId(created.id);
                        setComposer(null);
                        toast(`Added annotation at ${formatLineRange(created.startLine, created.endLine)}`, 'ok');
                      }
                    }}
                    onCancel={() => setComposer(null)}
                  />
                ) : null}
                {(selectedAnnId ? editorPartition.live.filter((a) => a.id === selectedAnnId) : editorPartition.live).map((item) => (
                  <AnnotationCard
                    key={item.id}
                    annotation={item}
                    finding={item.findingId ? ann.findingsById.get(item.findingId) : undefined}
                    waiver={item.findingId ? ann.waiversByFindingId.get(item.findingId) : undefined}
                    selected={item.id === selectedAnnId}
                    busy={ann.mutating}
                    suggestedRange={ann.suggestedLinesById.get(item.id)}
                    currentRevisionRef={exactBaseRef}
                    currentSnapshotSha={currentSnapshotSha}
                    currentWorktreeId={exactWorktreeId}
                    resolveReanchorContent={(st, en) => extractDocumentLineContent(doc.state.doc.toString(), st, en)}
                    onFocusLine={handleFocusAnnotationLine}
                    onResolve={(a) => void ann.resolve(a.id)}
                    onReopen={(a) => void ann.reopen(a.id)}
                    onReanchor={async (a, input) => {
                      await ann.requestReanchor(a, input);
                    }}
                    onOpenFileToIssue={(a) => { ann.clearError(); setIssueModalAnn(a); }}
                    onOpenWaiver={(a, f) => { ann.clearError(); setWaiverTarget({ annotation: a, finding: f }); }}
                    onRevokeWaiver={(w) => { void ann.revokeWaiver(w.decisionId).then((ok) => { if (ok) toast('Revoked owner waiver', 'ok'); }); }}
                  />
                ))}
                {editorPartition.otherRevisions.length > 0 ? (
                  <div className="ann-other-section">
                    <div className="ann-other-head">
                      <span>Other revisions / Outdated</span>
                      <span className="ann-pill t-warn">{editorPartition.otherRevisions.length}</span>
                    </div>
                    {editorPartition.otherRevisions.map((item) => (
                      <AnnotationCard
                        key={item.id}
                        annotation={item}
                        finding={item.findingId ? ann.findingsById.get(item.findingId) : undefined}
                        waiver={item.findingId ? ann.waiversByFindingId.get(item.findingId) : undefined}
                        selected={item.id === selectedAnnId}
                        busy={ann.mutating}
                        isOtherRevision
                        suggestedRange={ann.suggestedLinesById.get(item.id)}
                        currentRevisionRef={exactBaseRef}
                        currentSnapshotSha={currentSnapshotSha}
                        currentWorktreeId={exactWorktreeId}
                        resolveReanchorContent={(st, en) => extractDocumentLineContent(doc.state.doc.toString(), st, en)}
                        onFocusLine={handleFocusAnnotationLine}
                        onResolve={(a) => void ann.resolve(a.id)}
                        onReopen={(a) => void ann.reopen(a.id)}
                        onReanchor={async (a, input) => {
                          await ann.requestReanchor(a, input);
                        }}
                        onOpenFileToIssue={(a) => { ann.clearError(); setIssueModalAnn(a); }}
                        onOpenWaiver={(a, f) => { ann.clearError(); setWaiverTarget({ annotation: a, finding: f }); }}
                        onRevokeWaiver={(w) => { void ann.revokeWaiver(w.decisionId).then((ok) => { if (ok) toast('Revoked owner waiver', 'ok'); }); }}
                      />
                    ))}
                  </div>
                ) : null}
              </section>
            ) : null}
          </div>
          {showRightRail && projectId ? (
            <AnnotationRail
              title="File notes"
              annotations={editorPartition.live}
              otherAnnotations={editorPartition.otherRevisions}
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
              repositoryKey={exactRepoKey}
              revisionRef={exactBaseRef}
              snapshotSha={currentSnapshotSha}
              worktreeId={exactWorktreeId}
              composerTarget={composer}
              resolveAnchorContent={(_side, st, en) => extractDocumentLineContent(doc.state.doc.toString(), st, en)}
              onStartNew={() => openEditorComposer(cursor.line, 'rail')}
              onCancelComposer={() => setComposer(null)}
              onCreateAnnotation={async (input) => {
                const created = await ann.create(input);
                if (created) {
                  setSelectedAnnId(created.id);
                  setComposer(null);
                  toast(`Added annotation at ${formatLineRange(created.startLine, created.endLine)}`, 'ok');
                }
              }}
              onFocusLine={handleFocusAnnotationLine}
              onResolve={(a) => void ann.resolve(a.id)}
              onReopen={(a) => void ann.reopen(a.id)}
              onReanchor={async (a, input) => {
                await ann.requestReanchor(a, input);
              }}
              onOpenFileToIssue={(a) => { ann.clearError(); setIssueModalAnn(a); }}
              onOpenWaiver={(a, f) => { ann.clearError(); setWaiverTarget({ annotation: a, finding: f }); }}
              onRevokeWaiver={(w) => { void ann.revokeWaiver(w.decisionId).then((ok) => { if (ok) toast('Revoked owner waiver', 'ok'); }); }}
              onCollapse={() => setRailPref('closed')}
            />
          ) : null}
        </div>
        <div className="ed-status" aria-label="Editor status">
          <span>
            Ln {cursor.line}, Col {cursor.col}
            {cursor.sel ? ` (${cursor.sel} selected)` : ''}
          </span>
          {s.base ? <span>{encodingLabel(s.base.encoding)}</span> : null}
          {s.base ? <span title={s.base.mixedEol ? 'This file mixes line endings; saving uses the most common one.' : undefined}>{s.base.mixedEol ? `Mixed → ${s.base.eol.toUpperCase()}` : s.base.eol.toUpperCase()}</span> : null}
          <span className="grow" />
          {s.reloadedAt && Date.now() - s.reloadedAt < 15_000 ? <span className="ed-reloaded">Reloaded: changed on disk {relTime(new Date(s.reloadedAt).toISOString())}</span> : null}
          <span>{langLabel(path)}</span>
        </div>
      </>
    );

  return (
    <div className="sw-fill sw-editor" ref={rootEl} onKeyDown={onKeyDown}>
      <div className="sw-ph ed-head">
        <nav className="ed-crumbs" aria-label="File path" title={rootInfo ? `${rootInfo.label} · ${path}` : path}>
          {rootInfo ? <span className="ed-crumb root">{rootInfo.label}</span> : null}
          {parentOf(path).split('/').filter(Boolean).map((seg, i) => (
            <span key={i} className="ed-crumb">
              <ChevronRight size={12} aria-hidden />
              {seg}
            </span>
          ))}
          <span className="ed-crumb file sw-ph-title ed-name">
            {rootInfo || parentOf(path) ? <ChevronRight size={12} aria-hidden /> : null}
            {name}
          </span>
        </nav>
        <span className={`sw-badge ed-state s-${status.toLowerCase().replace(/[^a-z]/g, '')}`} role="status">
          {readOnly ? <Lock size={10} aria-hidden /> : null}
          {status}
        </span>
        <span className="grow" />
        {md ? (
          <div className="ed-views" role="radiogroup" aria-label="Markdown view">
            {(
              [
                ['edit', PencilLine, 'Edit'],
                ['split', Columns2, 'Edit and preview'],
                ['preview', Eye, 'Preview'],
              ] as const
            ).map(([v, I, label]) => (
              <button key={v} role="radio" aria-checked={view === v} className={`sw-icon-btn${view === v ? ' on' : ''}`} onClick={() => setView(v)} title={label} aria-label={label}>
                <I size={13} />
              </button>
            ))}
          </div>
        ) : null}
        {composers ? (
          <>
            <button className="btn sm ed-act" onClick={() => askAgent('explain')} title="Write a request to explain this file into the conversation's message box (you send it)">
              <MessageSquareText size={13} /> Explain
            </button>
            <button className="btn sm ed-act" onClick={() => askAgent('review')} title="Write a review request for this file into the conversation's message box (you send it)">
              <ScanSearch size={13} /> Review
            </button>
          </>
        ) : null}
        {annotationsEnabled ? (
          <>
            <button
              type="button"
              className="btn sm ed-act"
              disabled={ann.mutating || Boolean(identityUnavailableReason)}
              onClick={() => openEditorComposer(cursor.line, showRightRail ? 'rail' : 'editor')}
              title={identityUnavailableReason ?? `Add an annotation at line ${cursor.line}`}
            >
              <MessageSquarePlus size={13} aria-hidden /> Annotate L{cursor.line}
            </button>
            <button
              type="button"
              className="btn sm ghost"
              aria-pressed={showRightRail}
              onClick={() => setRailPref(showRightRail ? 'closed' : 'open')}
              title={showRightRail ? 'Hide annotation rail' : 'Show annotation rail'}
            >
              <PanelRight size={13} aria-hidden /> Notes{ann.annotations.length ? ` (${ann.annotations.length})` : ''}
            </button>
          </>
        ) : null}
        {teamId ? (
          <button className="btn sm ed-act ed-task" onClick={(e) => void newTask(e.currentTarget)} title="Add a to-do task about this file to the team's board">
            <ListPlus size={13} /> New task…
          </button>
        ) : null}
        {!readOnly && s.status === 'ready' && (s.dirty || s.base?.version === null || s.saving) ? (
          <button className="btn sm ed-save" onClick={() => void save()} disabled={s.saving || (!s.dirty && s.base?.version !== null) || !!s.conflict} title="Save (Ctrl+S)">
            <Save size={12} /> Save
          </button>
        ) : null}
        <button className="sw-icon-btn" onClick={(e) => moreMenu(e.currentTarget)} aria-label="More editor actions" title="More">
          <MoreHorizontal size={14} />
        </button>
      </div>
      {s.actionError ? (
        <div className="sw-banner warn" role="alert">
          <AlertTriangle size={13} aria-hidden /> {s.actionError}
        </div>
      ) : null}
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
      {s.base?.readOnly ? (
        <div className="sw-banner ed-ro" role="note">
          <Lock size={12} aria-hidden /> {s.base.readOnlyReason ?? 'This file is read-only here.'}
        </div>
      ) : null}
      {body}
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
    </div>
  );
}

/** What happened to the buffer or the file, and the choices (nothing is decided for the user). */
function Banners(props: { s: DocState; name: string; comparing: boolean; onCompare: () => void; onReload: () => void; onOverwrite: () => void; onCopy: () => void; onDiscardRecovered: () => void; onDismissRecovered: () => void }) {
  const { s } = props;
  if (s.conflict?.kind === 'deleted')
    return (
      <div className="sw-banner warn ed-banner" role="alert">
        <AlertTriangle size={13} aria-hidden />
        <span className="grow">
          {s.recovered ? `Unsaved text from ${relTime(s.recovered.at)} was recovered, but ${props.name} is no longer on disk.` : `${props.name} was deleted or moved on disk. Your text is still here.`}
        </span>
        <button className="btn sm" onClick={props.onOverwrite}>
          Save to recreate it
        </button>
        <button className="btn sm ghost" onClick={props.onCopy}>
          Save as a copy
        </button>
      </div>
    );
  if (s.conflict?.kind === 'changed')
    return (
      <div className="sw-banner warn ed-banner" role="alert">
        <AlertTriangle size={13} aria-hidden />
        <span className="grow">{s.recovered ? `Unsaved text from ${relTime(s.recovered.at)} was recovered, but the file changed on disk since.` : 'The file changed on disk since you opened it. Your text is kept here and as a draft.'}</span>
        <button className="btn sm ghost" onClick={props.onCompare} aria-pressed={props.comparing}>
          <GitCompare size={12} /> Compare
        </button>
        <button className="btn sm ghost" onClick={props.onReload}>
          Load theirs
        </button>
        <button className="btn sm ghost" onClick={props.onCopy}>
          Save mine as a copy
        </button>
        <button className="btn sm" onClick={props.onOverwrite}>
          Overwrite with mine
        </button>
      </div>
    );
  if (s.recovered)
    return (
      <div className="sw-banner ed-banner" role="status">
        <History size={13} aria-hidden />
        <span className="grow">Recovered unsaved changes from {relTime(s.recovered.at)}. They are not in the file until you save.</span>
        <button className="btn sm ghost" onClick={props.onDiscardRecovered}>
          Discard them
        </button>
        <button className="btn sm ghost" onClick={props.onDismissRecovered}>
          Keep
        </button>
      </div>
    );
  return null;
}

/** One CodeMirror view of the shared document. Its own changes go to the others; theirs arrive as remote changes. */
function Surface({
  doc,
  viewId,
  path,
  readOnly,
  onSave,
  onCursor,
  visible,
  autoFocus,
  popout,
  annotationsState,
  onMarkerClick,
  onViewReady,
}: {
  doc: DocModel;
  viewId: string;
  path: string;
  readOnly: boolean;
  onSave: () => void;
  onCursor: (c: { line: number; col: number; sel: number }) => void;
  visible: boolean;
  autoFocus: boolean;
  popout: boolean;
  annotationsState?: EditorAnnotationState;
  onMarkerClick?: (annotationIds: readonly string[], lineNumber: number) => void;
  onViewReady?: (view: EditorView | undefined) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | undefined>(undefined);
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const cursorRef = useRef(onCursor);
  cursorRef.current = onCursor;
  const markerClickRef = useRef(onMarkerClick);
  markerClickRef.current = onMarkerClick;
  const viewReadyRef = useRef(onViewReady);
  viewReadyRef.current = onViewReady;
  const annStateRef = useRef(annotationsState);
  annStateRef.current = annotationsState;
  const rethemeRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    let frame = 0;
    // the theme of the window it is drawn in; a later change is a reconfiguration of the theme's compartment (below)
    let colors = themeHosts.viewFor(host.current!.ownerDocument)?.compiled.editor;
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: doc.state.doc,
        extensions: [
          baseExtensions({
            path,
            readOnly,
            onSave: () => saveRef.current(),
            colors,
            annotations: {
              onMarkerClick: (ids, lineNumber) => markerClickRef.current?.(ids, lineNumber),
            },
          }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged && !u.transactions.some((tr) => tr.annotation(remote))) doc.change(viewId, u.changes, u.state.doc);
            if (u.docChanged || u.selectionSet) {
              cancelAnimationFrame(frame);
              frame = requestAnimationFrame(() => {
                const sel = u.state.selection.main;
                const line = u.state.doc.lineAt(sel.head);
                cursorRef.current({ line: line.number, col: sel.head - line.from + 1, sel: Math.abs(sel.to - sel.from) });
              });
            }
          }),
          EditorView.contentAttributes.of({ 'aria-label': `Text of ${path.split('/').pop()}` }),
        ],
      }),
    });
    viewRef.current = view;
    viewReadyRef.current?.(view);
    if (annStateRef.current) {
      view.dispatch({ effects: setEditorAnnotations.of(annStateRef.current) });
    }
    const detach = doc.attachView(viewId, (changes, next) => {
      if (changes === 'reset') replaceWith(view, next);
      else view.dispatch({ changes, annotations: [remote.of(true), Transaction.addToHistory.of(false)] });
    });
    // the view may have been created after another view's change; it starts from the document as it is now
    if (!view.state.doc.eq(doc.state.doc)) replaceWith(view, doc.state.doc);
    // its window's theme changed (or it moved to a window with another): the colours only, in place; the text, the undo
    // history, the selection, the scroll and the unsaved state are the view's own and are not touched
    const retheme = (v: ThemeView) => {
      if (v.compiled.editor === colors) return;
      colors = v.compiled.editor;
      view.dispatch({ effects: themeCompartment.reconfigure(editorTheme(colors)) });
    };
    const offTheme = onThemeFor(() => host.current, retheme);
    rethemeRef.current = () => {
      const v = themeHosts.viewFor(host.current?.ownerDocument);
      if (v) retheme(v);
    };
    return () => {
      offTheme();
      rethemeRef.current = undefined;
      cancelAnimationFrame(frame);
      detach();
      viewReadyRef.current?.(undefined);
      view.destroy();
      viewRef.current = undefined;
    };
  }, [doc, viewId, path, readOnly]);

  useEffect(() => {
    if (viewRef.current && annotationsState) {
      viewRef.current.dispatch({ effects: setEditorAnnotations.of(annotationsState) });
    }
  }, [annotationsState]);

  // a new reading text size changes the line height: measure again
  const textScale = useWorkspaces((st) => st.prefs.textScale);
  useEffect(() => {
    if (visible) viewRef.current?.requestMeasure();
  }, [visible, textScale]);
  // moved into another window: CodeMirror listens to that window's document from now on (its undo history stays)
  useEffect(() => {
    const view = viewRef.current;
    const el = host.current;
    if (!view || !el) return;
    view.setRoot(el.ownerDocument);
    view.requestMeasure();
    // and takes that window's theme (a panel window can show another theme than the window it came from)
    rethemeRef.current?.();
  }, [popout]);
  useEffect(() => {
    if (autoFocus && visible) viewRef.current?.focus();
    // only when the panel becomes the focused one
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus]);

  return <div className="ed-surface" ref={host} />;
}

/** Replaces a view's text with as small a change as possible, so the cursor and scroll stay near where they were. */
function replaceWith(view: EditorView, next: Text): void {
  const a = view.state.doc.toString();
  const b = next.toString();
  if (a === b) return;
  let start = 0;
  const min = Math.min(a.length, b.length);
  while (start < min && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA--;
    endB--;
  }
  view.dispatch({ changes: { from: start, to: endA, insert: b.slice(start, endB) }, annotations: [remote.of(true), Transaction.addToHistory.of(false)] });
}

/** The Markdown preview: no raw HTML, links to other files open them here, web links open an isolated Browser panel. */
function Preview({ text, root, path, from }: { text: Text; root: string; path: string; from: string }) {
  const deferred = useDeferredValue(text);
  const src = useMemo(() => (deferred.length > PREVIEW_MAX ? undefined : deferred.toString()), [deferred]);
  if (src === undefined) return <div className="ed-preview sw-quiet">The preview is off for files over {Math.round(PREVIEW_MAX / 1000)} KB.</div>;
  return (
    <div className="ed-preview md" aria-label="Markdown preview" tabIndex={0}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => {
            const h = href ?? '';
            if (/^https?:\/\//i.test(h))
              return (
                <a href={h} onClick={(e) => (e.preventDefault(), dock.open('browser', { url: h, trusted: true }, { another: true, from }))} title={`${h}\nOpens in an isolated Browser panel`}>
                  {children}
                </a>
              );
            if (h.startsWith('#')) return <span className="md-link-inert">{children}</span>;
            const target = resolveRel(path, h);
            if (!target) return <span className="md-link-inert">{children}</span>;
            return (
              <a href={h} onClick={(e) => (e.preventDefault(), dock.open(MEDIA_RE.test(target) ? 'media' : 'editor', { root, path: target }, { from }))} title={`${target}\nOpens in ${MEDIA_RE.test(target) ? 'Media' : 'the Editor'}`}>
                {children}
              </a>
            );
          },
          img: ({ src: s, alt }) => {
            const target = typeof s === 'string' && !/^[a-z][a-z0-9+.-]*:/i.test(s) ? resolveRel(path, s) : undefined;
            // images beside the file are shown; remote images are never fetched from a preview
            return target && IMAGE_RE.test(target) ? <img src={wsApi.mediaUrl(root, target)} alt={alt ?? ''} loading="lazy" /> : <span className="md-img-inert">[{alt || 'image'}]</span>;
          },
        }}
      >
        {src}
      </ReactMarkdown>
    </div>
  );
}

/** A link relative to the open file, as a path in the same folder tree (undefined when it would leave it). */
export function resolveRel(from: string, href: string): string | undefined {
  let rel = href.split('#')[0]!.split('?')[0]!;
  if (!rel) return undefined;
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return undefined;
  }
  const parts = rel.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const seg of rel.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return undefined;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? parts.join('/') : undefined;
}

/** No file yet: open a recovered draft, or create a new file in a project folder. */
function NoFile({ panelId, projectId, onOpen }: { panelId: string; projectId?: string; onOpen: (root: string, path: string) => void }) {
  const [roots, setRoots] = useState<FileRoot[]>([]);
  const [drafts, setDrafts] = useState<Array<{ key: string; root: string; path: string; updatedAt: string; chars: number }>>([]);
  const [rootId, setRootId] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const toast = useApp((s) => s.toast);
  useEffect(() => {
    let live = true;
    void wsApi
      .roots()
      .then((r) => {
        if (live) setRoots(r.roots);
      })
      .catch(() => undefined);
    void wsApi
      .drafts('editor:')
      .then(async (r) => {
        const items = await Promise.all(
          r.drafts.slice(0, 20).map(async (d) => {
            const full = await wsApi.draft(d.key).catch(() => undefined);
            const m = full && 'text' in full ? full.meta : undefined;
            return typeof m?.root === 'string' && typeof m?.path === 'string' ? { key: d.key, root: m.root, path: m.path, updatedAt: d.updatedAt, chars: d.chars } : undefined;
          }),
        );
        if (live) setDrafts(items.filter((x): x is NonNullable<typeof x> => !!x));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  // the folder offered: the panel's (or workspace's) project, else the first that can be written
  useEffect(() => {
    setRootId((cur) => cur || roots.find((x) => !x.readOnly && x.projectId === projectId)?.id || roots.find((x) => !x.readOnly)?.id || '');
  }, [roots, projectId]);
  const writable = roots.filter((r) => !r.readOnly);
  const create = async () => {
    const rel = name.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rootId || !rel) return;
    setBusy(true);
    setError(undefined);
    try {
      const r = await wsApi.write({ root: rootId, path: rel, text: '', encoding: 'utf-8', eol: 'crlf', baseVersion: null, makeParents: true });
      toast(`Created ${r.path.split('/').pop()}`, 'ok');
      onOpen(rootId, r.path);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sw-fill ed-none" data-panel={panelId}>
      <div className="ed-none-card">
        <FileText size={20} aria-hidden />
        <h3>Open a file</h3>
        <p className="faint">Open files from the Explorer, or from a link in a conversation, a change or a note.</p>
        <button className="btn sm" onClick={() => dock.open('explorer')}>
          <FolderOpen size={12} /> Open the Explorer
        </button>
        {drafts.length ? (
          <div className="ed-none-sec">
            <h4>Unsaved drafts</h4>
            <ul>
              {drafts.map((d) => (
                <li key={d.key}>
                  <button className="ed-draft" onClick={() => onOpen(d.root, d.path)} title={`${d.path}\n${d.chars} characters, kept ${relTime(d.updatedAt)}`}>
                    <History size={12} aria-hidden /> <span>{d.path}</span> <span className="faint">{relTime(d.updatedAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="ed-none-sec">
          <h4>New file</h4>
          {writable.length ? (
            <form
              className="ed-new"
              onSubmit={(e) => {
                e.preventDefault();
                void create();
              }}
            >
              <select className="select" value={rootId} onChange={(e) => setRootId(e.target.value)} aria-label="Folder">
                {writable.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="notes/todo.md" aria-label="New file path" />
              <button className="btn sm primary" type="submit" disabled={busy || !name.trim()}>
                Create
              </button>
            </form>
          ) : (
            <p className="faint">No project folder is available to write to.</p>
          )}
          {error ? (
            <p className="sw-quiet err" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function encodingLabel(e: string): string {
  return e === 'utf-8' ? 'UTF-8' : e === 'utf-8-bom' ? 'UTF-8 with BOM' : e === 'utf-16le' ? 'UTF-16 LE' : e === 'utf-16be' ? 'UTF-16 BE' : e;
}

function langLabel(path: string): string {
  const ext = path.toLowerCase().split('.').pop() ?? '';
  const map: Record<string, string> = { ts: 'TypeScript', tsx: 'TypeScript JSX', mts: 'TypeScript', cts: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript JSX', mjs: 'JavaScript', cjs: 'JavaScript', json: 'JSON', jsonc: 'JSON', css: 'CSS', html: 'HTML', htm: 'HTML', md: 'Markdown', markdown: 'Markdown', py: 'Python' };
  return map[ext] ?? 'Plain text';
}
