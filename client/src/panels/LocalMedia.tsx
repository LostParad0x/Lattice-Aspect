import { BrowsePath } from '../setup/BrowsePath';
import { useCallback, useEffect, useId, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { wsApi } from '../workspaces/api';
import { relTime } from '../components/ui';
import { cardProblem } from '@shared/local-cards';
import {
  COMFY_DEFAULT_PORT, H3_HEADROOM_GIB, H3_MEMORY, MANAGER_FLAG, MANAGER_PACKAGE_WHY, MANAGER_WHY, MEMORY_FLOOR_MAX_GIB, MEMORY_FLOOR_MIN_GIB, MEMORY_OPTIONS, NEW_PROFILE_MEMORY, NEW_PROFILE_MEMORY_WHY, newProfileManager,
  comfyCommand, commitSpaceText, gibText, guardStopText, mediaProfileProblems, statsLine,
  type InstallsAdded, type MediaInstallView, type MediaProfile, type MediaProfileInput, type MediaProfileView, type MediaReport, type MemoryOption,
} from '@shared/local-media';
import type { ExposedSetting, GenerateReport, RunInput } from '@shared/local-media-generate';
import { CommitWarning, Field, Section } from './media-form';
import { MEDIA_MODES, SETUP_TABS, studioDrafts, type EditorEmbed, type MediaMode, type SetupTab, type StudioProps } from './media-modes';
import { WorkflowEditor } from './WorkflowEditor';
import { GenerateTab } from './LocalMediaGenerate';
import { FindComfy, FindNotice, NOTICE_START, noticeStep, wantsCheck, type FindProps } from './MediaFind';
import { comfyInstallActive, type ComfyCandidate, type FinderReport } from '@shared/local-media-find';
// Creative Studio's content. This one import is the seam (2026-11-22): the Studio takes StudioProps (media-modes.ts).
import { CreativeStudio } from './CreativeStudio';

/**
 * Image and video (cockpit plan M1 and M3, 2026-11-22; docs/LOCAL-MEDIA.md): ComfyUI as an engine, in a panel of its own
 * (ImageVideoPanel.tsx) with a navigation entry after Local models. Since the same day it has two modes, the owner's, in the
 * app's segmented control at the top (media-modes.ts), and a Setup door beside them that both share:
 *  - Creative Studio (CreativeStudio.tsx): the no-nodes interface. Describe what you want, pick a model, Create; it reads
 *    its own report and starts ComfyUI itself when none of ours runs.
 *  - Advanced Workflow Editor (WorkflowEditor.tsx): ComfyUI's own complete page, the one the app started, filling the panel;
 *    with nothing running, one card with one button that starts it.
 *  - Setup, behind the door (closed until opened: each mode says itself when no ComfyUI is added and offers it), laid out
 *    as the Local models tabs are (styles/tools.css "lm-", the launch profile form's "lp-"; theme tokens only):
 *     - ComfyUI: the installs found in the folders the owner added (a portable build or a manual install), each with its
 *       version, custom nodes and the base paths its extra_model_paths.yaml names, Read again and Remove; then Add a folder.
 *       Adding reads files only: nothing is run.
 *     - Servers: the profiles, each with the command shown in full before Start, Start and Stop (only a ComfyUI Lattice
 *       Aspect started), Health, its health line from ComfyUI's own /system_stats, the log's last lines, and why the memory
 *       guard ended it if it did; Open ComfyUI while it runs; then the memory guard's floor.
 *     - Your own workflows (the Generate tab of before the modes, LocalMediaGenerate.tsx): a workflow the owner exported in
 *       API format, sent to a running ComfyUI of ours with the settings its form exposes, and the result.
 * The mode, Setup's tab and the editor's profile are the panel's own parameters. Read when the panel is shown, when the
 * mode changes or Setup opens, after Creative Studio acts, and again every 1.5 s while a ComfyUI starts or stops and every
 * 5 s while one runs (its health and the guard's last reading); Your own workflows reads its own report when shown and
 * every 2 s while a run is in flight, never otherwise.
 */

type Action = 'start' | 'stop' | 'health';

/** The time now, read again every `ms` while `on` (a run's elapsed time on the page; nothing is fetched for it). */
function useNow(ms: number, on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, on]);
  return now;
}

export interface LocalMediaSectionProps {
  visible: boolean;
  /** The panel's id (the editor's native view is named after it) and whether it is in a window of its own. */
  panelId?: string;
  popout?: boolean;
  mode?: MediaMode;
  onMode?: (m: MediaMode) => void;
  tab?: SetupTab;
  onTab?: (t: SetupTab) => void;
  /** The profile the editor uses when there are several (the panel's parameter). */
  editorProfile?: string;
  onEditorProfile?: (id: string) => void;
  onOpen?: (url: string) => void;
}

export function LocalMediaSection({ visible, panelId, popout, mode: modeParam, onMode, tab, onTab, editorProfile, onEditorProfile, onOpen }: LocalMediaSectionProps) {
  const [report, setReport] = useState<MediaReport>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [added, setAdded] = useState<InstallsAdded>();
  const [ownTab, setOwnTab] = useState<SetupTab>('comfyui');
  const [ownMode, setOwnMode] = useState<MediaMode>('studio');
  const [ownProfile, setOwnProfile] = useState<string>();
  // Setup's door: closed until the owner opens it (each mode says itself when no ComfyUI is added, and offers it)
  const [door, setDoor] = useState(false);
  const [gen, setGen] = useState<GenerateReport>();
  const [genError, setGenError] = useState<string>();
  const mode = modeParam ?? ownMode, setupTab = tab ?? ownTab, chosen = editorProfile ?? ownProfile;
  const load = useCallback(() => wsApi.localMedia().then((r) => (setReport(r), setError(undefined))).catch((err) => setError((err as Error).message)), []);
  const loadGen = useCallback(() => wsApi.mediaGenerate().then((r) => (setGen(r), setGenError(undefined))).catch((err) => setGenError((err as Error).message)), []);
  // read again when the mode changes or Setup opens: Creative Studio may have made and started a profile since
  useEffect(() => {
    if (visible) void load();
  }, [visible, load, mode, door]);
  const open = door;
  const onGenerate = visible && open && setupTab === 'generate';
  const onEditor = visible && mode === 'editor' && !open;
  useEffect(() => {
    if (onGenerate) void loadGen();
  }, [onGenerate, loadGen]);
  const moving = !!report?.profiles.some((p) => p.state === 'starting' || p.state === 'stopping');
  const running = !!report?.profiles.some((p) => p.state === 'running');
  useEffect(() => {
    if (!visible || (!moving && !running)) return;
    const t = setInterval(() => void load(), moving ? 1500 : 5000);
    return () => clearInterval(t);
  }, [visible, moving, running, load]);
  // a run in flight is followed every 2 s while the tab is shown, and not at all otherwise
  const generating = !!gen?.runs.some((r) => r.state === 'running');
  useEffect(() => {
    if (!onGenerate || !generating) return;
    const t = setInterval(() => void loadGen(), 2000);
    return () => clearInterval(t);
  }, [onGenerate, generating, loadGen]);
  const now = useNow(1000, (onGenerate && generating) || (onEditor && moving));
  // ComfyUI's page stays open while it runs once the editor has shown it, also while Creative Studio or Setup is shown
  const [kept, setKept] = useState(false);
  const live = !!report?.profiles.some((p) => p.state === 'running' || (p.state === 'starting' && p.restarting));
  useEffect(() => {
    if (!live) setKept(false);
    else if (onEditor) setKept(true);
  }, [live, onEditor]);
  // a form's own action (add, save, the floor) shows its refusal in the form; the rows' actions above the tab
  const act = (key: string, work: () => Promise<unknown>, own = false, after: () => unknown = load) => {
    setBusy(key);
    setActionError(undefined);
    return work()
      .catch((err) => { if (!own) setActionError((err as Error).message); throw err; })
      .finally(() => (setBusy(undefined), void after()));
  };
  const actGen = (key: string, work: () => Promise<unknown>, own = false) => act(key, work, own, () => Promise.all([loadGen(), load()]));
  const quiet = (p: Promise<unknown>) => void p.catch(() => undefined);
  const quickStart = (profile?: string) => act('quick', () => wsApi.mediaQuickStart(profile));
  // workflows move between the modes (2026-11-23): the editor's Add to Creative Studio opens the Studio on the new model; a
  // Studio result's Open in the editor switches there and starts ComfyUI if none of ours runs (the editor's own one press)
  const [studioPick, setStudioPick] = useState<{ recipe: string; n: number }>();
  const toMode = (m: MediaMode) => { setDoor(false); setActionError(undefined); if (onMode) onMode(m); else setOwnMode(m); };
  const openEditor = () => { toMode('editor'); if (!report?.profiles.some((p) => p.state === 'running' || p.state === 'starting')) quiet(quickStart(chosen)); };

  // Find it, or install it (2026-11-23; MediaFind.tsx): the scan runs by itself the first time the panel is shown with no
  // ComfyUI known (its result is kept by the service for its run), and on Look again; the plan of an install is read when
  // the download card is first shown; an install under way is followed every second
  const [finder, setFinder] = useState<FinderReport>();
  const [finderError, setFinderError] = useState<string>();
  const [findBusy, setFindBusy] = useState<string>();
  const [findRefusal, setFindRefusal] = useState<string>();
  const [fresh, setFresh] = useState(false);
  const [studioTick, setStudioTick] = useState(0);
  const loadFinder = useCallback(() => wsApi.mediaFinder().then((r) => (setFinder(r), setFinderError(undefined))).catch((err) => setFinderError((err as Error).message)), []);
  useEffect(() => { if (visible) void loadFinder(); }, [visible, loadFinder]);
  const findAct = useCallback((key: string, work: () => Promise<unknown>) => {
    setFindBusy(key);
    setFindRefusal(undefined);
    return work()
      .then((r) => { if (r && typeof r === 'object' && 'find' in r && 'install' in r) setFinder(r as FinderReport); })
      .catch((err) => { setFindRefusal((err as Error).message); return loadFinder(); })
      .finally(() => setFindBusy(undefined));
  }, [loadFinder]);
  // one whose folder is gone counts as none: this PC is looked through again, and the download is offered
  const hasInstalls = !!report?.installs.some((i) => !i.problem);
  const scanned = useRef(false), checked = useRef(false);
  useEffect(() => {
    if (!visible || !report || hasInstalls || finder?.find.state !== 'never' || scanned.current) return;
    scanned.current = true;
    void findAct('scan', () => wsApi.mediaScan());
  }, [visible, report, hasInstalls, finder, findAct]);
  useEffect(() => {
    if (!visible || checked.current || !wantsCheck(finder, hasInstalls, fresh)) return;
    checked.current = true;
    void findAct('check', () => wsApi.mediaInstallCheck());
  }, [visible, finder, hasInstalls, fresh, findAct]);
  const installing = comfyInstallActive(finder?.install.install);
  useEffect(() => {
    if (!visible || !installing) return;
    const t = setInterval(() => void loadFinder(), 1000);
    return () => clearInterval(t);
  }, [visible, installing, loadFinder]);
  // an install that ended, and a folder added by Use this one: the panel and the Studio read again, so the mode carries on
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !installing) { void load(); setStudioTick((n) => n + 1); setFresh(false); }
    was.current = installing;
  }, [installing, load]);
  // the line after (MediaFind.tsx, noticeStep): set by the read that sees the install end, or by Use this one; put away
  // by the mode's one press, Dismiss, or leaving the panel
  const [notice, noticeTo] = useReducer(noticeStep, NOTICE_START);
  useEffect(() => { noticeTo({ kind: 'finder', install: finder?.install.install }); }, [finder]);
  useEffect(() => { if (!visible) noticeTo({ kind: 'leave' }); }, [visible]);
  // Use this one: the Add a folder form's own add of the folder found
  const adopt = (c: ComfyCandidate) => findAct(`use:${c.root}`, async () => {
    const r = await wsApi.addMediaFolder(c.root, c.kind === 'manual' ? c.python : undefined);
    setAdded(r);
    noticeTo({ kind: 'added', added: r, root: c.root });
    await load();
    setStudioTick((n) => n + 1);
    setFresh(false);
    return wsApi.mediaFinder();
  });
  const find: FindProps = {
    finder, error: finderError, busy: findBusy, refusal: findRefusal, hasInstalls, fresh, now,
    onFresh: (o) => { setFresh(o); if (o) checked.current = false; },
    onLookAgain: () => void findAct('scan', () => wsApi.mediaScan()),
    onUse: (c) => void adopt(c),
    onInstall: (tag) => void findAct('install', () => wsApi.mediaInstallStart(tag)),
    onCancel: () => void findAct('cancel', () => wsApi.mediaInstallCancel()),
    onCheck: () => void findAct('check', () => wsApi.mediaInstallCheck(true)),
    // Try again: the release read again (a newer one may be out), then the install of what it shows
    onRetry: () => void findAct('retry', async () => { const r = await wsApi.mediaInstallCheck(true); const tag = r.install.plan?.tag; return tag ? wsApi.mediaInstallStart(tag) : r; }),
  };
  return (
    <LocalMediaView
      mode={mode}
      onMode={toMode}
      onOpenEditor={() => (noticeTo({ kind: 'press' }), openEditor())}
      studioPick={studioPick}
      onStudioPick={(recipe) => { if (recipe) setStudioPick((p) => ({ recipe, n: (p?.n ?? 0) + 1 })); toMode('studio'); }}
      door={open}
      onDoor={(o) => setDoor(o)}
      tab={setupTab}
      onTab={(t) => (onTab ? onTab(t) : setOwnTab(t))}
      panelId={panelId}
      popout={popout}
      visible={visible}
      keepEditor={kept}
      editorProfile={chosen}
      onEditorProfile={(id) => (onEditorProfile ? onEditorProfile(id) : setOwnProfile(id))}
      onQuickStart={(profile) => (noticeTo({ kind: 'press' }), quiet(quickStart(profile)))}
      onStudioChange={() => { void load(); void loadFinder(); }}
      onStudioPress={() => noticeTo({ kind: 'press' })}
      find={find}
      notice={notice.text}
      onNoticeDismiss={() => noticeTo({ kind: 'dismiss' })}
      studioRefresh={studioTick}
      report={report}
      error={error}
      actionError={actionError}
      busy={busy}
      added={added}
      onAdd={(folder, python) => act('add', () => wsApi.addMediaFolder(folder, python).then(setAdded), true)}
      onInstall={(id, a) => quiet(act(`${id}:${a}`, () => wsApi.mediaInstallAction(id, a)))}
      onAction={(id, a) => quiet(act(`${id}:${a}`, () => wsApi.mediaProfileAction(id, a), false, () => Promise.all([load(), ...(gen ? [loadGen()] : [])])))}
      onSave={(input, id) => act('save', () => wsApi.saveMediaProfile(input, id), true)}
      onRemove={(id) => quiet(act(`${id}:remove`, () => wsApi.deleteMediaProfile(id)))}
      onFloor={(gib) => act('floor', () => wsApi.setMediaFloor(gib), true)}
      onOpen={onOpen}
      gen={gen}
      genError={genError}
      now={now}
      onRun={(input) => actGen('run', () => wsApi.startMediaRun(input), true)}
      onCancelRun={(id) => quiet(actGen(`${id}:cancel`, () => wsApi.cancelMediaRun(id)))}
      onAddWorkflow={(name, text) => actGen('workflow', () => wsApi.addMediaWorkflow(name, text), true)}
      onSaveWorkflow={(id, patch) => actGen(`${id}:save`, () => wsApi.saveMediaWorkflow(id, patch), true)}
      onRemoveWorkflow={(id) => quiet(actGen(`${id}:remove`, () => wsApi.deleteMediaWorkflow(id)))}
    />
  );
}

export interface LocalMediaViewProps {
  mode?: MediaMode;
  onMode?: (m: MediaMode) => void;
  /** Setup's door open: its tabs are shown in place of the mode's content. */
  door?: boolean;
  onDoor?: (open: boolean) => void;
  tab?: SetupTab;
  onTab?: (t: SetupTab) => void;
  panelId?: string;
  popout?: boolean;
  visible?: boolean;
  /** ComfyUI's page is kept open (hidden) while another mode or Setup is shown. */
  keepEditor?: boolean;
  editorProfile?: string;
  onEditorProfile?: (id: string) => void;
  onQuickStart?: (profile?: string) => void;
  /** Creative Studio acted (Create, Cancel, Remove): the panel reads its own report again. */
  onStudioChange?: () => void;
  /** Find it, or install it (2026-11-23): the find card's report and actions, drawn in both modes' "no ComfyUI yet" state
   * and at the top of Setup's ComfyUI tab. */
  find?: FindProps;
  /** The line after an install ended or Use this one added one (MediaFind.tsx, FindNotice), shown in both modes. */
  notice?: string;
  onNoticeDismiss?: () => void;
  /** Creative Studio's Create was pressed (the line after is put away). */
  onStudioPress?: () => void;
  /** Changes when ComfyUI was added from the find card: the Studio reads its report again. */
  studioRefresh?: number;
  /** Open in the editor, from a Studio result (2026-11-23). */
  onOpenEditor?: () => void;
  /** The model the Studio picks when it is shown, and how the editor asks for it (Add to Creative Studio). */
  studioPick?: { recipe: string; n: number };
  onStudioPick?: (recipe?: string) => void;
  /** Tests name the kind of window the editor is in. */
  embed?: EditorEmbed;
  report?: MediaReport;
  error?: string;
  actionError?: string;
  busy?: string;
  added?: InstallsAdded;
  onAdd?: (folder: string, python?: string) => Promise<unknown>;
  onInstall?: (id: string, action: 'read' | 'remove') => void;
  onAction?: (id: string, action: Action) => void;
  onSave?: (input: MediaProfileInput, id?: string) => Promise<unknown>;
  onRemove?: (id: string) => void;
  onFloor?: (gib: number) => Promise<unknown>;
  /** Opens ComfyUI's own page in a Browser panel. */
  onOpen?: (url: string) => void;
  /** Your own workflows' report (the Generate tab's, GET /api/local-media/generate) and what it does. */
  gen?: GenerateReport;
  genError?: string;
  /** The time a run's elapsed time is counted to (Date.now() on the page). */
  now?: number;
  onRun?: (input: RunInput) => Promise<unknown>;
  onCancelRun?: (id: string) => void;
  onAddWorkflow?: (name: string, text: string) => Promise<unknown>;
  onSaveWorkflow?: (id: string, patch: { name?: string; settings?: ExposedSetting[] }) => Promise<unknown>;
  onRemoveWorkflow?: (id: string) => void;
}

/**
 * The panel as drawn (tests render it directly): the two modes and the Setup door at the top, then Setup's tabs when the
 * door is open (ComfyUI, Servers and Your own workflows), else the mode's content: Creative Studio scrolling by itself, or
 * the editor filling the panel.
 */
export function LocalMediaView(props: LocalMediaViewProps) {
  const { mode = 'studio', door = false, tab = 'comfyui', onTab, onDoor, report, error, actionError } = props;
  const ids = useId();
  const studio = mode === 'studio' && !door, editor = mode === 'editor' && !door;
  const openSetup = (t?: SetupTab) => { if (t) onTab?.(t); onDoor?.(true); };
  const findNode: ReactNode = props.find ? <FindComfy {...props.find} onSetup={() => openSetup('comfyui')} /> : undefined;
  const noticeNode: ReactNode = props.notice ? <FindNotice text={props.notice} onDismiss={props.onNoticeDismiss} /> : undefined;
  // a form filled in from a Creative Studio result card (Phase 2): Use these settings again, Start from this picture
  const draft = useSyncExternalStore(studioDrafts.subscribe, studioDrafts.current, studioDrafts.current);
  const studioProps: StudioProps = { visible: studio && props.visible !== false, onSetup: () => openSetup('comfyui'), onServers: () => openSetup('servers'), onChange: props.onStudioChange, noComfy: findNode, refresh: props.studioRefresh, notice: noticeNode, onPress: props.onStudioPress, onEditor: props.onOpenEditor, pick: props.studioPick, ...(draft ? { draft } : {}) };
  const own = tab === 'generate';
  return (
    <section className="lm mv" aria-label="Image and video">
      <header className="lm-head mv-head">
        <div className="seg small mv-modes" role="tablist" aria-label="Image and video modes">
          {MEDIA_MODES.map((m) => (
            <button key={m.id} type="button" role="tab" id={`${ids}-${m.id}`} aria-selected={!door && mode === m.id} aria-pressed={!door && mode === m.id} onClick={() => props.onMode?.(m.id)}>
              {m.label}
            </button>
          ))}
        </div>
        <button type="button" className="lm-door-btn mv-door" aria-expanded={door} aria-controls={`${ids}-setup`} onClick={() => onDoor?.(!door)}>
          <ChevronRight size={14} className="lm-door-chev" aria-hidden />
          Setup
        </button>
        {door ? null : <span className="faint tiny mv-door-what">ComfyUI on this PC: its folders, launch profiles, memory guard and your own workflows.</span>}
      </header>
      {door ? (
        <div className="tl-scroll lm-body mv-setup" id={`${ids}-setup`} tabIndex={0} aria-label="Setup">
          <div className="seg small lm-tabs" role="tablist" aria-label="Setup tabs">
            {SETUP_TABS.map((t) => (
              <button key={t.id} type="button" role="tab" id={`${ids}-${t.id}`} aria-selected={tab === t.id} aria-pressed={tab === t.id} onClick={() => onTab?.(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
          <div role="tabpanel" aria-labelledby={`${ids}-${tab}`} className="lm-tab">
            {own ? null : error ? <p className="sy-bad" role="alert">Image and video could not be read: {error}</p> : !report ? <p className="faint">Reading ComfyUI on this PC…</p> : null}
            {actionError ? <p className="sy-bad" role="alert">{actionError}</p> : null}
            {report && tab === 'comfyui' ? <InstallsTab {...props} report={report} findNode={findNode} /> : null}
            {report && tab === 'servers' ? <ServersTab {...props} report={report} /> : null}
            {own ? <GenerateTab gen={props.gen} error={props.genError} busy={props.busy} now={props.now ?? Date.now()} onServers={() => onTab?.('servers')} onRun={props.onRun} onCancel={props.onCancelRun} onAdd={props.onAddWorkflow} onSave={props.onSaveWorkflow} onRemove={props.onRemoveWorkflow} /> : null}
            {(own ? props.gen : report)?.problems?.map((p) => (
              <p key={p} className="sy-warn tiny">{p}</p>
            ))}
          </div>
        </div>
      ) : null}
      {studio ? (
        <div className="tl-scroll lm-body" tabIndex={0} aria-label="Creative Studio">
          <div role="tabpanel" aria-labelledby={`${ids}-studio`} className="lm-tab">
            {actionError ? <p className="sy-bad" role="alert">{actionError}</p> : null}
            <CreativeStudio {...studioProps} />
          </div>
        </div>
      ) : null}
      {editor || props.keepEditor ? (
        <div className="mv-editor-host" role="tabpanel" aria-labelledby={`${ids}-editor`} hidden={!editor}>
          <WorkflowEditor
            report={report}
            error={error}
            busy={props.busy}
            actionError={editor ? actionError : undefined}
            shown={editor && props.visible !== false}
            panelId={props.panelId ?? 'image-video'}
            popout={props.popout}
            chosen={props.editorProfile}
            onChoose={props.onEditorProfile}
            onQuickStart={props.onQuickStart}
            onStop={(id) => props.onAction?.(id, 'stop')}
            onSetup={() => openSetup()}
            onOpen={props.onOpen}
            embed={props.embed}
            now={props.now}
            noComfy={findNode}
            notice={noticeNode}
            onStudio={(recipe) => (props.onStudioPick ? props.onStudioPick(recipe) : props.onMode?.('studio'))}
          />
        </div>
      ) : null}
    </section>
  );
}

// ------------------------------------------------------------------------------------------------ the ComfyUI tab

function InstallsTab({ report, busy, added, onAdd, onInstall, findNode }: LocalMediaViewProps & { report: MediaReport; findNode?: ReactNode }) {
  return (
    <>
      {findNode ? <div className="mf-setup">{findNode}</div> : null}
      <div className="sy-na" aria-label="Installs">
        <h4>Installs</h4>
        {report.installs.length ? (
          <ul className="pf-crew" aria-label="ComfyUI installs">
            {report.installs.map((v) => (
              <InstallRow key={v.install.id} v={v} busy={busy} onInstall={onInstall} />
            ))}
          </ul>
        ) : (
          <p className="faint tiny">No ComfyUI added yet. Add the folder your portable build or manual install is in, below.</p>
        )}
      </div>
      <AddFolder busy={busy} added={added} onAdd={onAdd} />
    </>
  );
}

function InstallRow({ v, busy, onInstall }: { v: MediaInstallView; busy?: string; onInstall?: LocalMediaViewProps['onInstall'] }) {
  const i = v.install;
  const [confirm, setConfirm] = useState(false);
  const nodes = i.customNodes.length + (i.customNodesMore ?? 0);
  return (
    <li className="pf-member" aria-label={`ComfyUI install in ${i.root}`}>
      <div className="pf-member-head">
        <b>ComfyUI{i.version ? ` ${i.version}` : ''}</b>
        <span className="faint"> · {i.kind === 'portable' ? 'portable build' : 'manual install'}</span>
        <span className="grow" />
        <span className={v.problem ? 'sy-warn' : 'faint'}>{v.problem ? 'files missing' : `read ${relTime(i.readAt)}`}</span>
      </div>
      <dl className="sy-dl mv-facts">
        <dt>Folder</dt>
        <dd><code className="sy-path" title={i.root}>{i.root}</code></dd>
        <dt>Python</dt>
        <dd><code className="sy-path" title={i.python}>{i.python}</code></dd>
        <dt>Version</dt>
        <dd>{i.version ?? 'not said (comfyui_version.py was not found or did not name one)'}</dd>
        <dt>Custom nodes</dt>
        <dd title={i.customNodes.join('\n')}>{nodes ? `${nodes}: ${i.customNodes.slice(0, 8).join(', ')}${nodes > 8 ? `, and ${nodes - 8} more` : ''}` : 'none'}</dd>
        <dt>Model paths</dt>
        <dd>
          {i.modelPaths.length
            ? i.modelPaths.map((m) => (
                <span key={`${m.section}:${m.basePath}`} className="mv-path">
                  {m.section}: <code className="sy-path">{m.basePath}</code>
                </span>
              ))
            : (i.modelPathsNote ?? 'none')}
        </dd>
        {v.profiles.length ? (
          <>
            <dt>Profiles</dt>
            <dd>{v.profiles.join(', ')}</dd>
          </>
        ) : null}
      </dl>
      {v.problem ? <p className="sy-warn tiny">{v.problem}</p> : null}
      <p>
        <button type="button" className="ide-link" disabled={!!busy} onClick={() => onInstall?.(i.id, 'read')} title="Records the files as they are now: do it after you update ComfyUI.">
          {busy === `${i.id}:read` ? 'Reading…' : 'Read again'}
        </button>{' '}
        {confirm ? (
          <>
            <button type="button" className="ide-link" disabled={!!busy} onClick={() => (setConfirm(false), onInstall?.(i.id, 'remove'))}>
              Forget this install
            </button>{' '}
            <button type="button" className="ide-link" onClick={() => setConfirm(false)}>
              Keep it
            </button>
            <span className="faint tiny"> Its files stay where they are.</span>
          </>
        ) : (
          <button type="button" className="ide-link" disabled={!!busy || v.profiles.length > 0} title={v.profiles.length ? 'Remove the profiles that use it first.' : undefined} onClick={() => setConfirm(true)}>
            Remove
          </button>
        )}
      </p>
    </li>
  );
}

function AddFolder({ busy, added, onAdd }: { busy?: string; added?: InstallsAdded; onAdd?: LocalMediaViewProps['onAdd'] }) {
  const [folder, setFolder] = useState('');
  const [python, setPython] = useState('');
  const [problem, setProblem] = useState<string>();
  const submit = () => {
    setProblem(undefined);
    void onAdd?.(folder.trim(), python.trim() || undefined)?.then(() => (setFolder(''), setPython('')), (err: Error) => setProblem(err.message));
  };
  return (
    <div className="sy-na" aria-label="Add a folder">
      <h4>Add a folder</h4>
      <form className="lp-form" aria-label="Add a ComfyUI folder" onSubmit={(e) => (e.preventDefault(), submit())}>
        <Section>
          <Field label="Folder" span="s6">
            <input className="input" value={folder} placeholder="such as D:\ComfyUI_windows_portable" onChange={(e) => setFolder(e.target.value)} />
          </Field>
          <BrowsePath disabled={!!busy} initialPath={folder} onPick={setFolder} />
          <Field label="Python, for a manual install only" span="s6">
            <input className="input" value={python} placeholder="such as D:\ComfyUI\venv\Scripts\python.exe" onChange={(e) => setPython(e.target.value)} />
          </Field>
        </Section>
        <div className="lp-sec lp-end">
          <p className="faint tiny">Lattice Aspect looks in the folder and in the folders directly in it, reading files only: nothing is run. A portable build has python_embeded\python.exe beside ComfyUI\main.py.</p>
          {problem ? <p className="sy-bad" role="alert">{problem}</p> : null}
          <div className="lp-foot">
            <button type="submit" className="btn sm primary" disabled={!!busy || !folder.trim()}>
              {busy === 'add' ? 'Looking…' : 'Add'}
            </button>
          </div>
        </div>
      </form>
      {added ? (
        <div className="mv-added" role="status">
          {added.added.map((v) => (
            <p key={v.install.id} className="sy-ok tiny">Added ComfyUI{v.install.version ? ` ${v.install.version}` : ''} in {v.install.root}.</p>
          ))}
          {added.notes.map((n) => (
            <p key={n} className="faint tiny">{n}</p>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ the Servers tab

function ServersTab({ report, busy, onAction, onSave, onRemove, onFloor, onOpen, onTab, onMode }: LocalMediaViewProps & { report: MediaReport }) {
  const [editing, setEditing] = useState<string>();
  const close = () => setEditing(undefined);
  return (
    <>
      <div className="sy-na" aria-label="Profiles">
        <h4>Profiles</h4>
        {report.profiles.length ? (
          <ul className="pf-crew" aria-label="ComfyUI profiles">
            {report.profiles.map((v) => (
              <ProfileRow key={v.profile.id} v={v} busy={busy} onAction={onAction} onEdit={() => setEditing(v.profile.id)} onRemove={onRemove} onOpen={onOpen} />
            ))}
          </ul>
        ) : report.installs.length ? (
          <p className="faint tiny">No profile yet. Add one to start ComfyUI on this PC with the memory options you choose.</p>
        ) : (
          <p className="faint tiny">
            Add ComfyUI on the{' '}
            <button type="button" className="ide-link" onClick={() => onTab?.('comfyui')}>
              ComfyUI tab
            </button>{' '}
            first; a profile then starts it on this PC.
          </p>
        )}
        {editing ? (
          <MediaProfileForm key={editing} report={report} initial={report.profiles.find((v) => v.profile.id === editing)?.profile} onSave={async (input) => { await onSave?.(input, editing === 'new' ? undefined : editing); close(); }} onCancel={close} />
        ) : report.installs.length ? (
          <p>
            <button type="button" className="ide-link" onClick={() => setEditing('new')}>
              Add a profile
            </button>
          </p>
        ) : null}
        <p className="faint tiny">Start runs the command shown, directly, with no shell, and waits up to {Math.round(report.startLimitSec / 60)} minutes for ComfyUI to answer. Stop ends only a ComfyUI Lattice Aspect started. When the app quits it stops the ComfyUI it started.</p>
        <p className="faint tiny mv-later">
          Make pictures and videos in{' '}
          <button type="button" className="ide-link" onClick={() => onMode?.('studio')}>
            Creative Studio
          </button>
          , which starts ComfyUI itself, or work in its complete node graph in the{' '}
          <button type="button" className="ide-link" onClick={() => onMode?.('editor')}>
            Advanced Workflow Editor
          </button>
          ; run a workflow you exported under{' '}
          <button type="button" className="ide-link" onClick={() => onTab?.('generate')}>
            Your own workflows
          </button>
          . Open ComfyUI shows its own page in a Browser panel.
        </p>
      </div>
      <GuardSection report={report} busy={busy} onFloor={onFloor} />
    </>
  );
}

/** A profile's state in a few words. */
export function mediaStatus(v: MediaProfileView): { text: string; tone?: 'sy-ok' | 'sy-bad' | 'faint' } {
  const at = v.since ? new Date(v.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
  if (v.state === 'running') return { text: `running since ${at}${v.pid ? ` (PID ${v.pid})` : ''}`, tone: 'sy-ok' };
  if (v.state === 'starting') return { text: `starting, ${relTime(v.since)}${v.pid ? ` (PID ${v.pid})` : ''}` };
  if (v.state === 'stopping') return { text: 'stopping' };
  if (v.state === 'failed') return { text: 'failed', tone: 'sy-bad' };
  return { text: 'stopped', tone: 'faint' };
}

function ProfileRow({ v, busy, onAction, onEdit, onRemove, onOpen }: { v: MediaProfileView; busy?: string; onAction?: LocalMediaViewProps['onAction']; onEdit: () => void; onRemove?: (id: string) => void; onOpen?: (url: string) => void }) {
  const p = v.profile, status = mediaStatus(v), id = p.id, active = v.state === 'starting' || v.state === 'running' || v.state === 'stopping';
  const doing = (a: string) => busy === `${id}:${a}`;
  return (
    <li className="pf-member" aria-label={`Profile ${p.name}`}>
      <div className="pf-member-head">
        <b>{p.name}</b>
        <span className="faint">
          {' '}
          · 127.0.0.1:{p.port}
          {p.card ? ` · on the ${p.card}` : ''}
        </span>
        <span className="grow" />
        <span className={status.tone} role="status">
          {status.text}
        </span>
      </div>
      {v.installLabel ? <p className="faint tiny">{v.installLabel}</p> : null}
      {v.command ? (
        <p className="lp-cmd tiny">
          Command: <code className="sy-path">{v.command.line}</code>
        </p>
      ) : v.commandProblem ? (
        <p className="sy-warn tiny">The command cannot be built: {v.commandProblem}</p>
      ) : null}
      {v.stats ? <p className="sy-ok tiny" aria-label="Health">{statsLine(v.stats)}</p> : null}
      {v.detail && !(v.guardStop && v.state === 'failed') ? <p className={v.state === 'failed' ? 'sy-bad tiny' : 'tiny'}>{v.detail}</p> : null}
      <CommitWarning message={v.commitWarning} />
      {v.guardStop ? <p className="sy-warn tiny" role="note">{guardStopText(v.guardStop, p.name)}</p> : null}
      {v.lines?.length ? (
        <details className="mv-log" open={v.state === 'failed'}>
          <summary className="faint tiny">The log&apos;s last lines</summary>
          <pre className="tiny" aria-label="Last lines of its log">
            {v.lines.join('\n')}
          </pre>
        </details>
      ) : null}
      {v.url ? (
        <p className="tiny">
          <button type="button" className="ide-link" onClick={() => onOpen?.(v.url!)}>
            Open ComfyUI
          </button>{' '}
          <span className="faint">at {v.url}</span>
        </p>
      ) : null}
      <p>
        {!active ? (
          <button type="button" className="ide-link" disabled={!!busy || !v.command} onClick={() => onAction?.(id, 'start')}>
            {doing('start') ? 'Starting…' : 'Start'}
          </button>
        ) : null}
        {v.state === 'starting' || v.state === 'running' ? (
          <button type="button" className="ide-link" disabled={!!busy} onClick={() => onAction?.(id, 'stop')}>
            {doing('stop') ? 'Stopping…' : 'Stop'}
          </button>
        ) : null}{' '}
        <button type="button" className="ide-link" disabled={!!busy} onClick={() => onAction?.(id, 'health')}>
          {doing('health') ? 'Checking…' : 'Health'}
        </button>{' '}
        {!active ? (
          <>
            <button type="button" className="ide-link" disabled={!!busy} onClick={onEdit}>
              Edit
            </button>{' '}
            <button type="button" className="ide-link" disabled={!!busy} onClick={() => onRemove?.(id)}>
              Remove
            </button>
          </>
        ) : null}
      </p>
    </li>
  );
}

/** Add or change a profile: the install, the port, the card label and the memory options from the fixed list; the command
 * is shown as it will run before anything is saved. */
export function MediaProfileForm({ report, initial, onSave, onCancel }: { report: MediaReport; initial?: MediaProfile; onSave: (input: MediaProfileInput) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState(initial?.name ?? 'ComfyUI');
  const [install, setInstall] = useState(initial?.install ?? report.installs[0]?.install.id ?? '');
  const [port, setPort] = useState(String(initial?.port ?? COMFY_DEFAULT_PORT));
  const [card, setCard] = useState(initial?.card ?? '');
  const [stopOnLowCommit, setStopOnLowCommit] = useState(initial?.stopOnLowCommit === true);
  const [headroom, setHeadroom] = useState(String(initial?.vramHeadroomGiB ?? 0));
  const [memory, setMemory] = useState<MemoryOption[]>(initial ? [...initial.memory] : [...NEW_PROFILE_MEMORY]);
  // a new profile has ComfyUI-Manager on only when the install has its package (2026-11-23); until the switch is touched it
  // follows the install chosen
  const [managerSet, setManagerSet] = useState<boolean>();
  const manager = managerSet ?? (initial ? initial.manager === true : newProfileManager(report.installs.find((v) => v.install.id === install)));
  const setManager = (on: boolean) => setManagerSet(on);
  const chosenView = report.installs.find((v) => v.install.id === install);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const tick = (o: MemoryOption, on: boolean) => setMemory((m) => {
    const without = m.filter((x) => x !== o && !(on && ((o === 'lowvram' && x === 'novram') || (o === 'novram' && x === 'lowvram'))));
    return on ? [...without, o] : without;
  });
  const input: MediaProfileInput = { name: name.trim(), install, port: Math.floor(Number(port)) || 0, ...(card.trim() ? { card: card.trim() } : {}), memory, ...(memory.includes('dynamic-vram') && Number(headroom) !== 0 ? { vramHeadroomGiB: Number(headroom) } : {}), ...(stopOnLowCommit ? { stopOnLowCommit: true } : {}), ...(manager ? { manager: true } : {}) };
  const chosen = report.installs.find((v) => v.install.id === install)?.install;
  let preview: string | undefined, previewProblem: string | undefined;
  if (chosen) { try { preview = comfyCommand(chosen, input).line; } catch (err) { previewProblem = (err as Error).message; } }
  else previewProblem = 'Choose an install.';
  const shapes = mediaProfileProblems(input);
  const submit = () => {
    setSaving(true);
    setProblem(undefined);
    onSave(input)
      .catch((err) => setProblem((err as Error).message))
      .finally(() => setSaving(false));
  };
  return (
    <form className="lp-form" aria-label={initial ? `Edit ${initial.name}` : 'Add a profile'} onSubmit={(e) => (e.preventDefault(), submit())}>
      <Section>
        <Field label="Name" span="s3">
          <input className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Port" span="s1">
          <input className="input" type="number" min={1025} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
        </Field>
        <Field label="Card label" span="s2" why={cardProblem(card.trim() ? card : undefined)}>
          <input className="input" list="mv-cards" value={card} maxLength={40} placeholder="optional, such as RTX 4070" onChange={(e) => setCard(e.target.value)} />
          <datalist id="mv-cards">
            {report.knownCards.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </Field>
        <Field label="Install" span="s6">
          <select className="select" value={install} onChange={(e) => setInstall(e.target.value)}>
            {report.installs.map((v) => (
              <option key={v.install.id} value={v.install.id}>
                ComfyUI{v.install.version ? ` ${v.install.version}` : ''}, {v.install.kind}, in {v.install.root}
              </option>
            ))}
          </select>
        </Field>
        <p className="faint tiny s6">It listens on 127.0.0.1 only. A server with the same card label (a model server or another ComfyUI) never runs beside it.</p>
      </Section>
      <Section title="Memory">
        <div className="s6">
          <button type="button" className="btn sm" disabled={saving} onClick={() => {
            setMemory([...H3_MEMORY]);
            setHeadroom(String(H3_HEADROOM_GIB));
          }}>Use H3 settings for a 32 GiB GPU</button>
          <p className="faint tiny">Replaces the memory options below. Uses disk offload and {H3_HEADROOM_GIB} GiB of extra VRAM headroom to reduce Windows memory pressure. Requires --vram-headroom support. Save the profile and start the engine to apply.</p>
        </div>
        {MEMORY_OPTIONS.map((o) => (
          <label key={o.id} className="lp-check s3">
            <span className="lp-check-row">
              <input type="checkbox" checked={memory.includes(o.id)} onChange={(e) => tick(o.id, e.target.checked)} /> {o.label} <span className="lp-flag faint">{o.flag}</span>
            </span>
          </label>
        ))}
        {memory.includes('dynamic-vram') ? <>
          <Field label="Extra VRAM headroom (GiB)" span="s3">
            <input className="input" type="number" min={0} step={1} value={headroom} onChange={e => setHeadroom(e.target.value)} />
          </Field>
          <p className="faint tiny s6">Zero keeps ComfyUI’s default. On builds with --vram-headroom, a larger value asks Dynamic VRAM to keep more GPU memory free. With disk offload this can reduce Windows memory pressure. Leave enough VRAM for computation. Loading may take longer.</p>
        </> : null}
        {memory.includes('disable-async-offload') ? <p className="faint tiny s6">ComfyUI will stop overlapping weight transfers with computation. This can help when large models fail to load under memory pressure. Generation may take longer.</p> : null}
        <label className="lp-check s6">
          <span className="lp-check-row">
            <input type="checkbox" checked={stopOnLowCommit} onChange={e => setStopOnLowCommit(e.target.checked)} /> Stop this profile when Windows commit space is low
          </span>
        </label>
        <p className="faint tiny s6">By default you get a warning and the render continues. With this on, the profile refuses to start or take a new job below the memory floor and stops after two low readings in a row. Low physical RAM still stops all engines started here.</p>
        {!initial ? <p className="faint tiny s6">{NEW_PROFILE_MEMORY_WHY}</p> : null}
      </Section>
      <Section title="Custom nodes">
        <label className="lp-check s3">
          <span className="lp-check-row">
            <input type="checkbox" checked={manager} onChange={(e) => setManager(e.target.checked)} /> ComfyUI-Manager <span className="lp-flag faint">{MANAGER_FLAG}</span>
          </span>
        </label>
        <p className="faint tiny s6">{MANAGER_WHY}</p>
        {chosenView?.managerPackage === false ? <p className="sy-warn tiny s6">{MANAGER_PACKAGE_WHY}</p> : null}
      </Section>
      <div className="lp-sec lp-end">
        {preview ? (
          <p className="lp-cmd tiny">
            Command: <code className="sy-path" title={preview}>{preview}</code>
          </p>
        ) : (
          <p className="sy-warn tiny">{previewProblem}</p>
        )}
        {problem ? <p className="sy-bad" role="alert">{problem}</p> : null}
        <div className="lp-foot">
          <button type="submit" className="btn sm primary" disabled={saving || shapes.length > 0}>
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="btn sm ghost" onClick={onCancel}>
            Cancel
          </button>
          {shapes.length ? <span className="faint tiny">{shapes[0]}</span> : null}
        </div>
      </div>
    </form>
  );
}

function GuardSection({ report, busy, onFloor }: { report: MediaReport; busy?: string; onFloor?: (gib: number) => Promise<unknown> }) {
  const [floor, setFloor] = useState(String(report.memoryFloorGiB));
  useEffect(() => setFloor(String(report.memoryFloorGiB)), [report.memoryFloorGiB]);
  const [problem, setProblem] = useState<string>();
  const n = Number(floor), ok = Number.isInteger(n) && n >= MEMORY_FLOOR_MIN_GIB && n <= MEMORY_FLOOR_MAX_GIB;
  return (
    <div className="sy-na" aria-label="Memory guard">
      <h4>Memory guard</h4>
      <p className="tiny">
        Lattice Aspect checks available RAM every {report.guard.everySec} seconds while its ComfyUI runs. Two low RAM readings in a row stop all ComfyUI engines started here. On Windows desktop it also checks twice a second how much memory Windows can still commit. Low commit space shows a warning. To stop an engine on two low readings, turn on the option under Memory in its profile.
      </p>
      <form className="lp-inline mv-floor" aria-label="Memory floor" onSubmit={(e) => { e.preventDefault(); setProblem(undefined); if (ok) void onFloor?.(n)?.catch((err: Error) => setProblem(err.message)); }}>
        Floor <input className="input" type="number" min={MEMORY_FLOOR_MIN_GIB} max={MEMORY_FLOOR_MAX_GIB} value={floor} onChange={(e) => setFloor(e.target.value)} /> GiB{' '}
        <button type="submit" className="btn sm" disabled={!!busy || !ok || n === report.memoryFloorGiB}>
          {busy === 'floor' ? 'Saving…' : 'Save'}
        </button>
      </form>
      {problem ? <p className="sy-bad" role="alert">{problem}</p> : null}
      {report.guard.watching && report.guard.commitAvailableBytes !== undefined ? <p className="faint tiny">{commitSpaceText(report.guard.commitAvailableBytes)} left before the Windows commit limit.</p> : null}
      <p className="faint tiny">{report.guard.watching ? `Watching now${report.guard.lastAvailableBytes !== undefined ? `: ${gibText(report.guard.lastAvailableBytes)} available at the last reading` : ''}.` : 'Not watching: no ComfyUI that Lattice Aspect started is running.'}</p>
    </div>
  );
}
