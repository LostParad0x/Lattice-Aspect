import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Check, Copy, Dices, Download, Film, FolderOpen, Image as ImageIcon, RotateCcw, SlidersHorizontal, Sparkles, Trash2, Workflow, X } from 'lucide-react';
import { relTime } from '../components/ui';
import { clockText, secondsText, type MediaWorkflowView } from '@shared/local-media-generate';
import { bytesText, controlProblem, defaultValues, newSeed, promptControl, sizeOf, type RecipeControl, type RecipeKind, type StudioValues } from '@shared/local-media-recipes';
import { HERE_WORD, NO_COMFY_TEXT, STUDIO_POLL_MS, plainFailure, type RecipeView, type RunPlace, type StudioComfy, type StudioCreateInput, type StudioItem, type StudioReport } from '@shared/local-media-studio';
import type { StudioShareReport } from '@shared/local-media-share';
import { fetchActive, fetchButtonText, leftText, speedText, type FetchAddonPlan, type FetchAddonView, type FetchFilePlan, type FetchFileView, type FetchView, type RecipeFetchPlan } from '@shared/local-media-fetch';
import { encodePicture, StudioPicture, type PictureDraft } from './StudioPicture';
import { DEFAULT_PICTURE_STRENGTH } from '@shared/local-media-studio';
import { sharedPictureNote } from '@shared/compute';
import { useApp } from '../store';
import { wsApi } from '../workspaces/api';
import { studioApi } from './studio-api';
import { startAsking } from './OtherComputers';
import { AWAY_GONE, RunOn, savePlace, savedPlace } from './StudioRunOn';
import { WorkflowSettings } from './LocalMediaGenerate';
import { CommitWarning } from './media-form';
import { shareApi } from './studio-share';
import { AutoShare, ShareButton, SharePanel, SharedLine, sharesOf } from './StudioShare';
import type { StudioDraftRequest, StudioProps } from './media-modes';
import { KIND_WORD, Media, ResultFace, Shown, quote } from './StudioResultParts';
import { CreativeStudioComputeBar } from './compute/CreativeStudioComputeBar';
import type { ComputeLeasePreview, ComputePickerOption } from '@shared/native-architecture-contracts';
import './creative-studio.css';

/**
 * Creative Studio (2026-11-22; docs/LOCAL-MEDIA.md, "Creative Studio"), the no-nodes mode of Image and video. The owner's
 * words that day: "A polished, approachable interface for generating images and videos, selecting models, managing outputs,
 * and adjusting settings. No nodes to configure. No Python environments. Just describe what you want, select a model, and
 * create."
 *
 * One composition, in the app's own design language (glass panels, one accent, theme tokens only; creative-studio.css):
 *  - the prompt card: Image | Video, the description, the picked recipe's few controls as friendly controls (length, shape,
 *    size, seed with a dice), and one primary action, Create;
 *  - the stage under it: what Create is doing (ComfyUI starting, its files checked, the run, with the time since Create and
 *    Cancel, a calm light and never a made-up percentage), then the result large with Make another, Use these settings
 *    again, Show in folder and Remove from the gallery; a failure in plain words;
 *  - the models beside it: each recipe as a card with what it makes, what it needs to run, and whether this ComfyUI has its
 *    files (which are missing, and where they are published);
 *  - the gallery under both: every result, newest first, each opening large with its prompt, model, settings, when it was
 *    made and how long it took.
 * With no ComfyUI set up it says so in one sentence and points at Setup. Create starts ComfyUI when none of ours runs.
 * Since 2026-11-23 a result also has Share to a project… and shows "Shared to <project>", and the per-project choice of
 * sharing what is made sits beside Create (StudioShare.tsx; docs/LOCAL-MEDIA.md, "Sharing what you make").
 *
 * The owner's own workflows (2026-11-23; shared/local-media-own.ts): each one of Setup's Your own workflows (pasted there,
 * or added from the Advanced Workflow Editor's Add to Creative Studio) that saves a picture or a video is a model card under
 * a quiet "Yours" heading, beside the shipped ones: its name, what it makes, "from your ComfyUI workflow". Its controls are
 * the settings it exposes, drawn as the Studio's own (its description in the box, a seed with the dice, the size, steps and
 * a length as numbers) with the rest under More settings; Edit settings opens the same settings ticking as Setup's, and
 * Remove forgets the entry (never a file). Create, Cancel, the gallery and Use these settings again are the recipes' own. A
 * result's Open in the editor switches to the Advanced Workflow Editor; ComfyUI's page is another origin, so the graph is
 * loaded there from ComfyUI's own history, and the button's hint says so.
 *
 * CreativeStudio reads its own report (GET /api/local-media/studio) when shown and every 1.5 s while something is being
 * made, never otherwise; CreativeStudioView draws it (tests render it directly).
 */

/** What the panel gives the Studio: whether it is shown, where Setup is, and a way to hear that it acted (media-modes.ts). */
export type CreativeStudioProps = StudioProps;

/** The time now, read again every second while `on` (the time since Create; nothing is fetched for it). */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

const AWAY_POLL_MS = 5000;

export function CreativeStudio({ visible, onSetup, onServers, onChange, noComfy, refresh, notice, onPress, onEditor, pick, draft }: CreativeStudioProps) {
  const [report, setReport] = useState<StudioReport>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [dismissed, setDismissed] = useState<string>();
  // Edit settings of an own workflow: the one store's own entry, read when asked for
  const [editing, setEditing] = useState<{ id: string; w?: MediaWorkflowView; error?: string }>();
  const [share, setShare] = useState<StudioShareReport>();
  const [fetchError, setFetchError] = useState<string>();
  const [computeState, setComputeState] = useState<{ enabled: boolean; targets: ComputePickerOption[] }>();
  const [computeTargetId, setComputeTargetId] = useState('local');
  const [computeTtl, setComputeTtl] = useState(300);
  const [computeBudget, setComputeBudget] = useState(1);
  const [computePreview, setComputePreview] = useState<{ preview: ComputeLeasePreview; pending: StudioCreateInput }>();
  const [computeApprovalError, setComputeApprovalError] = useState<string>();
  // "Run on": this PC, or another computer. A report that was asked for before the choice changed is left out
  const [on, setOn] = useState(savedPlace);
  const onNow = useRef(on);
  const runOn = useCallback((id: string) => { onNow.current = id; savePlace(id); setOn(id); setActionError(undefined); setFetchError(undefined); }, []);
  const take = useCallback((r: StudioReport, asked: string) => { if (onNow.current === asked) { setReport(r); setError(undefined); } }, []);
  const load = useCallback(() => studioApi.report(on).then((r) => take(r, on)).catch((err: Error & { code?: string }) => {
    if (onNow.current !== on) return;
    if (on !== 'pc' && err.code === 'NOT_FOUND') {
      // taken out of the list, or not connected yet since the start: said, never moved here silently; the choice itself is kept for next time
      onNow.current = 'pc'; setOn('pc'); setActionError(AWAY_GONE);
    }
    else setError(err.message);
  }), [on, take]);
  // sharing what you make (2026-11-23): the shared projects and what was shared, read with the report; a failure leaves it unknown
  const loadShare = useCallback(() => shareApi.report().then(setShare, () => undefined), []);
  const loadCompute = useCallback(() => studioApi.computeTargets().then(setComputeState, () => undefined), []);
  // read again when shown, and when ComfyUI was added from outside the Studio (Use this one, an install)
  useEffect(() => { if (visible) { void load(); void loadShare(); void loadCompute(); } }, [visible, load, loadShare, loadCompute, refresh]);
  // a result the per-project choice shares shows it once it has ended: read when a new result appears, and once more a
  // moment later (the share finishes just after the result does). Keyed by the project's id, not the choice's object, which
  // is new on every read and would read again in a loop
  const lastDone = report?.results[0]?.id;
  const autoProject = share?.auto?.projectId;
  useEffect(() => {
    if (!visible || !autoProject || !lastDone) return;
    void loadShare();
    const t = setTimeout(() => void loadShare(), 2500);
    return () => clearTimeout(t);
  }, [visible, lastDone, autoProject, loadShare]);
  // read again every 1.5 s while something is under way, a download of missing files included (its bytes and speed)
  const making = !!report && (report.current?.state === 'preparing' || report.current?.state === 'running' || report.comfy.state === 'starting' || !!report.checking || fetchActive(report.fetch) || !!report.places?.some((p) => p.busy));
  // another computer connects, starts or gets its files without this page asking, so it is read now and then as well
  const every = making ? STUDIO_POLL_MS : on !== 'pc' ? AWAY_POLL_MS : 0;
  useEffect(() => {
    if (!visible || !every) return;
    const t = setInterval(() => void load(), every);
    return () => clearInterval(t);
  }, [visible, every, load]);
  // what setting ComfyUI up brings, for the cards that offer it: its release is read once (the press reads it again)
  const sized = useRef(false), unsized = !!report?.recipes.some((r) => r.fetch?.setup && !r.fetch.setup.version);
  useEffect(() => {
    if (!visible || !unsized || sized.current) return;
    sized.current = true;
    void wsApi.mediaInstallCheck().then(load, () => undefined);
  }, [visible, unsized, load]);
  const now = useNow(visible && making);
  const act = <T,>(key: string, work: () => Promise<T>, quiet = false): Promise<T> => {
    setBusy(key);
    setActionError(undefined);
    return work()
      .catch((err) => { if (!quiet) setActionError((err as Error).message); throw err; })
      .finally(() => (setBusy(undefined), void load(), onChange?.()));
  };
  const ask = useApp((s) => s.ask);
  /** On another computer, Create may first have to ask: a model server there would have to stop, or its card is in use. */
  const createOn = async (input: StudioCreateInput, doc?: Document): Promise<StudioItem | undefined> => {
    const place = onNow.current === 'pc' ? undefined : report?.places?.find((p) => p.id === onNow.current);
    if (!place) return studioApi.create(input);
    let made: StudioItem | undefined;
    await startAsking({ where: place.label, label: 'ComfyUI' }, async (q) => (await ask({ ...q, doc })).ok, async (start) => { made = await studioApi.create({ ...input, on: place.id, start }); });
    return made;
  };
  const editOwn = (id: string) => {
    setEditing({ id });
    studioApi.workflows().then((g) => {
      const w = g.workflows.find((x) => x.id === id);
      setEditing((e) => (e?.id === id ? (w ? { id, w } : { id, error: 'That workflow is no longer in Your own workflows.' }) : e));
    }, (err: Error) => setEditing((e) => (e?.id === id ? { id, error: err.message } : e)));
  };
  return (
    <>
      <CreativeStudioView
        report={report}
        error={error}
        actionError={actionError}
        busy={busy}
        now={now}
        dismissed={dismissed}
        onDismiss={setDismissed}
        on={on}
        onRunOn={runOn}
        onComputers={() => void import('../workspaces/dock').then(({ dock }) => dock.open('local-models', { localPlace: 'others' }))}
        onCreate={(input, doc) => (onPress?.(), act('create', async () => {
          const { file, ...request } = input;
          if (computeState?.enabled && computeTargetId.startsWith('compute:')) {
            const driverId = computeTargetId.slice('compute:'.length);
            setComputeApprovalError(undefined);
            const { preview } = await studioApi.previewCompute({
              recipe: request.recipe,
              driverId,
              ttlSeconds: computeTtl,
              budgetCapUsd: computeBudget,
            });
            setComputePreview({ preview, pending: request });
            return undefined;
          }
          const picture = file ? await encodePicture(file) : request.picture;
          const item = await createOn({ ...request, picture }, doc);
          setDismissed(undefined);
          return item;
        }))}
        computeBar={
          <CreativeStudioComputeBar
            enabled={!!computeState?.enabled}
            targets={computeState?.targets ?? []}
            selectedTargetId={computeTargetId}
            onSelectTarget={setComputeTargetId}
            ttlSeconds={computeTtl}
            onTtlSeconds={setComputeTtl}
            budgetCapUsd={computeBudget}
            onBudgetCapUsd={setComputeBudget}
            pendingPreview={computePreview?.preview}
            busy={busy === 'create-compute'}
            approvalError={computeApprovalError}
            onCancelApproval={() => { setComputePreview(undefined); setComputeApprovalError(undefined); }}
            onConfirmApproval={(preview) => {
              const pending = computePreview?.pending;
              if (!pending || !preview.approvalProposalToken) return;
              setComputeApprovalError(undefined);
              void act('create-compute', async () => {
                const item = await studioApi.create({
                  ...pending,
                  compute: {
                    targetId: computeTargetId,
                    driverId: preview.driverId,
                    ttlSeconds: preview.ttlSeconds,
                    budgetCapUsd: preview.budgetCapUsd,
                    ...(preview.spec ? { spec: preview.spec } : {}),
                    approvalProposalToken: preview.approvalProposalToken,
                    autoStopAfterRun: true,
                  },
                });
                setComputePreview(undefined);
                setDismissed(undefined);
                return item;
              }, true).catch((err: Error) => setComputeApprovalError(err.message));
            }}
          />
        }
        computeSelected={!!computeState?.enabled && computeTargetId !== 'local'}
        onCancel={(id) => void act(`${id}:cancel`, () => studioApi.cancel(id)).catch(() => undefined)}
        onRemove={(id) => act(`${id}:remove`, () => studioApi.remove(id))}
        onCheck={() => void act('check', () => studioApi.check(on).then((r) => take(r, on))).catch(() => undefined)}
        onFetch={(recipe) => (setFetchError(undefined), act('fetch', () => studioApi.fetch(recipe, on).then((r) => take(r, on)), true).catch((err: Error) => setFetchError(err.message)))}
        fetchError={fetchError}
        onSignIn={(token) => act('hf', () => wsApi.saveHubAuth(token), true)}
        onCancelFetch={() => void act('fetch-cancel', () => studioApi.cancelFetch(on).then((r) => take(r, on))).catch(() => undefined)}
        share={share}
        onShare={(id, projectId) => act(`${id}:share`, () => shareApi.share(id, projectId), true).finally(() => void loadShare())}
        onAutoShare={(projectId) => act('auto', () => shareApi.auto(projectId).then(setShare), true)}
        onSetup={onSetup}
        onServers={onServers}
        noComfy={noComfy}
        notice={notice}
        onEditor={onEditor}
        pick={pick}
        draft={draft}
        onEditOwn={editOwn}
        onRemoveOwn={(id) => act(`own:${id}:remove`, () => studioApi.removeWorkflow(id))}
      />
      {editing ? (
        <OwnSettings
          editing={editing}
          busy={busy}
          onClose={() => setEditing(undefined)}
          onSave={(id, patch) => act(`${id}:save`, () => studioApi.saveWorkflow(id, patch), true).then(() => setEditing(undefined))}
        />
      ) : null}
    </>
  );
}

/** Edit settings of an own workflow: Setup's own settings ticking (LocalMediaGenerate.tsx WorkflowSettings), in a dialog. */
function OwnSettings({ editing, busy, onClose, onSave }: { editing: { id: string; w?: MediaWorkflowView; error?: string }; busy?: string; onClose: () => void; onSave: (id: string, patch: { settings?: Array<{ node: string; input: string; label?: string }> }) => Promise<unknown> }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open && typeof d.showModal === 'function') d.showModal();
    return () => { if (d?.open) d.close(); };
  }, []);
  return (
    <dialog className="cs-view cs-settings" ref={ref} aria-label="Its settings" onCancel={(e) => (e.preventDefault(), onClose())} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cs-settings-card">
        <button type="button" className="sw-icon-btn cs-view-close" aria-label="Close" onClick={onClose}><X size={16} aria-hidden /></button>
        <span className="cs-cap">Its settings</span>
        <h3 className="cs-settings-title">{editing.w?.name ?? 'Your workflow'}</h3>
        {editing.error ? <p className="sy-bad" role="alert">{editing.error}</p> : !editing.w ? <p className="faint">Reading its settings…</p> : (
          <WorkflowSettings w={editing.w} busy={busy} lead="Tick the settings Creative Studio shows for it. Each is a plain value found in the workflow (a link to another node is never offered); Create changes only those, each kept in its own type, and sends the rest as ComfyUI ran it." onSave={(id, patch) => onSave(id, patch)} onDone={onClose} />
        )}
      </div>
    </dialog>
  );
}

export interface StudioDraft { picture?: PictureDraft; kind?: RecipeKind; recipe?: string; values?: StudioValues; seedAuto?: boolean }

export interface CreativeStudioViewProps {
  report?: StudioReport;
  error?: string;
  actionError?: string;
  busy?: string;
  /** The time the time since Create is counted to (Date.now() on the page). */
  now: number;
  /** The current item the person put away with Make another. */
  dismissed?: string;
  onDismiss?: (id: string) => void;
  onCreate?: (input: StudioCreateInput & { file?: File }, doc?: Document) => Promise<unknown>;
  /** "Run on": the place chosen (the report may still be about the one before), choosing another, and Other computers. */
  on?: string;
  onRunOn?: (id: string) => void;
  onComputers?: () => void;
  onCancel?: (id: string) => void;
  onRemove?: (id: string) => Promise<unknown>;
  onCheck?: () => void;
  /** Download the missing files of a recipe, and its Cancel (2026-11-23; the progress is the report's fetch). */
  onFetch?: (recipe: string) => Promise<unknown>;
  onCancelFetch?: () => void;
  /** Why the last press of Download the missing files was refused, shown on the card. */
  fetchError?: string;
  /** Connect the Hugging Face account a publisher asks for (the same one as Local models, Models). */
  onSignIn?: (token: string) => Promise<unknown>;
  onSetup?: () => void;
  onServers?: () => void;
  /** With no ComfyUI set up, the stage shows this (the panel's find card) in place of the Setup button. */
  noComfy?: ReactNode;
  /** The line after an install ended or Use this one added one, above the stage; while it shows, the find card is not drawn
   * again in the moment before the Studio reads ComfyUI as known. */
  notice?: ReactNode;
  /** The form's first draft (tests); otherwise the recipe openingPick names (downloading, or used last), else the first video recipe. */
  initial?: StudioDraft;
  /** A result shown large to begin with (tests). */
  initialOpen?: string;
  /** Open in the editor, on a result (2026-11-23). */
  onEditor?: () => void;
  /** A model to pick (after the editor's Add to Creative Studio). */
  pick?: { recipe: string; n: number };
  /** The form filled in from a Creative Studio result card (media-modes.ts StudioDraftRequest); starts nothing. */
  draft?: StudioDraftRequest;
  /** Edit settings and Remove on an own workflow's card (by the workflow's id). */
  onEditOwn?: (workflow: string) => void;
  onRemoveOwn?: (workflow: string) => Promise<unknown>;
  /** Sharing what you make (StudioShare.tsx): the shared projects and what was shared; Share; the per-project choice. */
  share?: StudioShareReport;
  onShare?: (runId: string, projectId: string) => Promise<unknown>;
  onAutoShare?: (projectId: string | null) => Promise<unknown>;
  /** Share to a project… opened on a result to begin with (tests). */
  initialShareOpen?: boolean;
  /** Optional gated WP-7 compute target selector rendered only when LATTICE_NATIVE_COMPUTE is ON. */
  computeBar?: ReactNode;
  /** True when an ephemeral compute target (not Local ComfyUI) is selected so Create does not require local ComfyUI. */
  computeSelected?: boolean;
}

export const OPEN_EDITOR_HINT = 'Opens the editor; load the workflow from ComfyUI\'s own history there (its queue and history, while ComfyUI keeps running).';

export function CreativeStudioView(props: CreativeStudioViewProps) {
  const { report, error } = props;
  if (error && !report) return <section className="cs" aria-label="Creative Studio"><p className="sy-bad cs-load" role="alert">Creative Studio could not be read: {error}</p></section>;
  if (!report) return <section className="cs" aria-label="Creative Studio"><p className="faint cs-load">Opening Creative Studio…</p></section>;
  return <StudioBody {...props} report={report} />;
}

/** The form as it was left, so a description survives a visit to another tab (this page's memory only; nothing is saved). */
let kept: { kind: RecipeKind; picked: Record<RecipeKind, string | undefined>; drafts: Record<string, StudioValues>; seedAuto: boolean; picture?: PictureDraft } | undefined;

/**
 * The model the Studio opens on when nothing on this page says otherwise (2026-11-23, a real run: after a reload it always
 * opened on Video, hiding Z-Image Turbo's running download): the recipe downloading now; else the one used last, the newest of
 * the last Create and the last download; else none (the first video recipe, as before).
 */
export function openingPick(report: Pick<StudioReport, 'recipes' | 'fetch' | 'current' | 'results' | 'card'>): { kind: RecipeKind; recipe: string } | undefined {
  const of = (id: string | undefined) => { const r = id ? report.recipes.find((x) => x.recipe.id === id) : undefined; return r ? { kind: r.recipe.kind, recipe: r.recipe.id } : undefined; };
  if (fetchActive(report.fetch)) { const r = of(report.fetch!.recipe); if (r) return r; }
  const made = report.current ?? report.results[0];
  const madeAt = made ? Date.parse(made.requestedAt) : NaN;
  const fetchedAt = report.fetch ? Date.parse(report.fetch.endedAt ?? report.fetch.startedAt) : NaN;
  const order = [...(Number.isFinite(fetchedAt) && (!Number.isFinite(madeAt) || fetchedAt > madeAt) ? [report.fetch?.recipe, made?.recipe] : [made?.recipe, report.fetch?.recipe])];
  for (const id of order) { const r = of(id); if (r) return r; }
  // When the card is known and no video recipe is measured for it (e.g. 8–24 GB cards), open on Image instead of an unmeasured Video model.
  const videoFits = report.recipes.some((r) => r.recipe.kind === 'video' && r.recipe.fit?.status !== 'too-large');
  const videoMeasured = report.recipes.some((r) => r.recipe.kind === 'video' && r.recipe.fit?.status === 'measured');
  const knownCard = !!report.card?.memoryBytes;
  if (!videoFits || (knownCard && !videoMeasured)) {
    const imgFits = report.recipes.find((r) => r.recipe.kind === 'image' && r.recipe.fit?.status === 'measured')
      ?? report.recipes.find((r) => r.recipe.kind === 'image' && r.recipe.fit?.status !== 'too-large');
    if (imgFits) return { kind: 'image', recipe: imgFits.recipe.id };
  }
  return undefined;
}

function StudioBody(props: CreativeStudioViewProps & { report: StudioReport }) {
  const { report, busy, now } = props;
  const back = props.initial ? undefined : kept;
  const opening = useState(() => (back || props.initial ? undefined : openingPick(report)))[0];
  const [kind, setKind] = useState<RecipeKind>(back?.kind ?? props.initial?.kind ?? opening?.kind ?? 'video');
  const [picked, setPicked] = useState<Record<RecipeKind, string | undefined>>(() => back?.picked ?? { image: undefined, video: undefined, ...(props.initial?.recipe ? { [props.initial.kind ?? 'video']: props.initial.recipe } : opening ? { [opening.kind]: opening.recipe } : {}) });
  const [drafts, setDrafts] = useState<Record<string, StudioValues>>(() => back?.drafts ?? (props.initial?.recipe && props.initial.values ? { [props.initial.recipe]: props.initial.values } : {}));
  const [seedAuto, setSeedAuto] = useState(back?.seedAuto ?? props.initial?.seedAuto ?? true);
  const [picture, setPicture] = useState<PictureDraft | undefined>(back?.picture ?? props.initial?.picture);
  const picturePromptId = useId();
  useEffect(() => { kept = { kind, picked, drafts, seedAuto, picture }; }, [kind, picked, drafts, seedAuto, picture]);
  // a model asked for from outside (the editor's Add to Creative Studio): its kind and the model picked, once it is listed
  const pickN = props.pick?.n, pickRecipe = props.pick?.recipe;
  const pickedFor = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (pickN === undefined || pickedFor.current === pickN) return;
    const r = report.recipes.find((x) => x.recipe.id === pickRecipe);
    if (!r) return;
    pickedFor.current = pickN;
    setKind(r.recipe.kind);
    setPicked((p) => ({ ...p, [r.recipe.kind]: r.recipe.id }));
  }, [pickN, pickRecipe, report.recipes]);
  const [problem, setProblem] = useState<string>();
  const [open, setOpen] = useState<string | undefined>(props.initialOpen);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  // a form filled in from a Creative Studio result card (Phase 2): applied once each, when its model is listed; starts nothing
  const draftFor = useRef<number | undefined>(undefined), askedDraft = props.draft;
  useEffect(() => {
    const d = askedDraft;
    if (!d || draftFor.current === d.n) return;
    const r = 'start' in d ? report.recipes.find((x) => x.recipe.picture) : report.recipes.find((x) => x.recipe.id === d.recipe);
    if (!r) return;
    draftFor.current = d.n;
    setKind(r.recipe.kind);
    setPicked((p) => ({ ...p, [r.recipe.kind]: r.recipe.id }));
    if ('start' in d) setPicture({ source: { result: d.start.result, index: d.start.index }, url: d.start.url, strength: DEFAULT_PICTURE_STRENGTH });
    else {
      setDrafts((all) => ({ ...all, [r.recipe.id]: { ...defaultsFor(r), ...d.values } }));
      setPicture(d.picture ? { source: { reuse: d.picture.reuse }, url: d.picture.url, strength: d.picture.strength } : undefined);
      setSeedAuto(false);
    }
    setOpen(undefined);
    promptRef.current?.focus();
  }, [askedDraft, report.recipes]);
  const ofKind = report.recipes.filter((r) => r.recipe.kind === kind);
  const shipped = ofKind.filter((r) => !r.recipe.own), yours = ofKind.filter((r) => !!r.recipe.own);
  const view = ofKind.find((r) => r.recipe.id === picked[kind]) ?? ofKind[0];
  const startingPicture = !!(view?.recipe.picture && picture);
  const values: StudioValues | undefined = view ? { ...defaultsFor(view), ...drafts[view.recipe.id] } : undefined;
  const setValue = (id: string, v: StudioValues[string]) => view && setDrafts((d) => ({ ...d, [view.recipe.id]: { ...defaultsFor(view), ...d[view.recipe.id], [id]: v } }));
  const cur = report.current && report.current.id !== props.dismissed ? report.current : undefined;
  const working = cur?.state === 'preparing' || cur?.state === 'running';
  const none = report.comfy.state === 'none';
  // someone else's computer is said before anything goes there, from the moment it is picked
  const pickedShared = report.places?.find((p) => p.id === (props.on ?? report.on) && p.kind === 'shared');
  const away = awayOf(report), switching = props.on !== undefined && !!report.places && props.on !== (report.on ?? 'pc');
  const prompt = view ? promptControl(view.recipe) : undefined;
  const firstProblem = view && values ? view.recipe.controls.map((c) => (c.kind === 'seed' && seedAuto ? undefined : controlProblem(c, values[c.id]))).find(Boolean) : undefined;
  const fetchable = view?.fetch?.fetchCount ? `${view.recipe.model} needs its model files first: download them on its model card.` : undefined;
  const tooLarge = view?.recipe.fit?.status === 'too-large';
  const suggestH3 = !props.computeSelected && !away && !none && !working && !tooLarge && view?.recipe.id === 'minimax-h3-t2v'
    && view.readiness !== 'missing' && !report.comfy.h3MemoryPreset && report.card?.vendor === 'amd' && /\bR9700\b/i.test(report.card.name);
  const otherFit = tooLarge ? report.recipes.find((r) => r.recipe.kind !== kind && r.recipe.fit?.status !== 'too-large') : undefined;
  const tooLargeDetail = tooLarge && view!.recipe.fit!.note ? view!.recipe.fit!.note.replace(/\.\s*$/, '') : undefined;
  const tooLargeHint = tooLarge
    ? otherFit
      ? `${view!.recipe.model} is too large for this card${tooLargeDetail ? ` (${tooLargeDetail})` : ''}. Switch to ${otherFit.recipe.kind === 'image' ? 'Image' : 'Video'} for ${otherFit.recipe.model}, or add a smaller workflow under Setup › Your own workflows.`
      : `${view!.recipe.model} is too large for this card${tooLargeDetail ? ` (${tooLargeDetail})` : ''}.`
    : undefined;
  const blocked = props.computeSelected
    ? (!view ? `No ${KIND_WORD[kind]} model yet.` : working ? undefined : firstProblem)
    : (none ? (away ? report.comfy.detail ?? `${away.label} isn’t ready.` : NO_COMFY_TEXT) : !view ? `No ${KIND_WORD[kind]} model yet.` : tooLargeHint ? tooLargeHint : view.readiness === 'missing' ? fetchable ?? `ComfyUI does not have ${view.missing.length} of ${view.recipe.model}'s files.` : working ? undefined : firstProblem);
  // an empty description only keeps Create dimmed: the box itself says what to do
  const hint = blocked && !(prompt && blocked === controlProblem(prompt, '')) ? blocked : undefined;
  const create = () => {
    if (!view || !values || working || switching || busy === 'create') return;
    const sent = { ...values, ...(seedAuto ? Object.fromEntries(view.recipe.controls.filter((c) => c.kind === 'seed').map((c) => [c.id, newSeed()])) : {}) };
    setProblem(undefined);
    // the stage comes into view: what Create is doing, then the result, show there
    const start = view.recipe.picture ? picture : undefined;
    const source = start && ('file' in start ? { file: start.file } : { picture: start.source });
    void props.onCreate?.({ recipe: view.recipe.id, values: sent, ...source, ...(start ? { strength: start.strength } : {}) }, promptRef.current?.ownerDocument)?.then(() => stageRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }), (err: Error) => setProblem(err.message));
  };
  /** Use these settings again: the item's recipe, prompt and values back in the form, its seed kept. */
  const reuse = (item: StudioItem) => {
    const r = report.recipes.find((x) => x.recipe.id === item.recipe);
    if (!r) return;
    setKind(r.recipe.kind);
    setPicked((p) => ({ ...p, [r.recipe.kind]: r.recipe.id }));
    setDrafts((d) => ({ ...d, [r.recipe.id]: { ...defaultsFor(r), ...item.values } }));
    setPicture(item.picture ? { source: { reuse: item.id }, url: item.picture.url, strength: item.picture.strength } : undefined);
    setSeedAuto(false);
    setOpen(undefined);
    promptRef.current?.focus();
  };
  const startFrom = (item: StudioItem) => {
    const r = report.recipes.find(x => x.recipe.picture);
    const index = item.files.findIndex(f => f.kind === 'image' && !!f.url);
    if (!r || index < 0) return;
    setKind(r.recipe.kind);
    setPicked(p => ({ ...p, [r.recipe.kind]: r.recipe.id }));
    setPicture({ source: { result: item.id, index }, url: item.files[index]!.url!, strength: DEFAULT_PICTURE_STRENGTH });
    setOpen(undefined);
    promptRef.current?.focus();
  };
  const another = () => { if (cur) props.onDismiss?.(cur.id); promptRef.current?.focus(); };
  // a download under way shows wherever the Studio is open (2026-11-23): one line, which switches to its recipe when pressed
  const downloading = fetchActive(report.fetch) ? report.fetch! : undefined;
  const showRecipe = (id: string) => {
    const r = report.recipes.find((x) => x.recipe.id === id);
    if (!r) return;
    setKind(r.recipe.kind);
    setPicked((p) => ({ ...p, [r.recipe.kind]: r.recipe.id }));
  };
  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); create(); } };
  const opened = open ? report.results.find((r) => r.id === open) ?? (cur?.id === open ? cur : undefined) : undefined;
  const size = view && values ? sizeOf(view.recipe, values) : undefined;
  return (
    <section className="cs" aria-label="Creative Studio">
      <div className="cs-grid-all">
        <div className="cs-main">
          {downloading && downloading.recipe !== view?.recipe.id ? <FetchLine job={downloading} busy={busy} onShow={() => showRecipe(downloading.recipe)} onCancel={props.onCancelFetch} /> : null}
          <form className="cs-compose" aria-label="Describe and create" onSubmit={(e) => (e.preventDefault(), create())}>
            <div className="cs-compose-head">
              <div className="seg small cs-kinds" role="radiogroup" aria-label="What to make">
                {(['image', 'video'] as const).map((k) => (
                  <button key={k} type="button" role="radio" aria-checked={kind === k} aria-pressed={kind === k} onClick={() => setKind(k)}>
                    {k === 'image' ? <ImageIcon size={13} aria-hidden /> : <Film size={13} aria-hidden />} {k === 'image' ? 'Image' : 'Video'}
                  </button>
                ))}
              </div>
              {view ? <span className="cs-using">with <b>{view.recipe.model}</b></span> : null}
              <span className="grow" />
              <EngineLine comfy={report.comfy} away={away} onSetup={props.onSetup} onServers={props.onServers} onComputers={props.onComputers} />
            </div>
            <textarea
              ref={promptRef}
              className="cs-prompt"
              aria-label="Describe what you want"
              aria-describedby={startingPicture ? picturePromptId : undefined}
              placeholder={prompt ? (prompt.placeholder === 'Describe what you want.' ? prompt.placeholder : `Describe what you want. ${prompt.placeholder.replace(/^Describe what you want: /, '').replace(/^./, (c) => c.toUpperCase())}`) : view ? `${view.recipe.model} takes no description: click Create to run it with the settings below.` : 'Describe what you want'}
              value={values && prompt ? String(values[prompt.id] ?? '') : ''}
              maxLength={prompt?.maxChars}
              disabled={!view || !prompt}
              rows={3}
              onChange={(e) => prompt && setValue(prompt.id, e.target.value)}
              onKeyDown={onKey}
            />
            {startingPicture ? <small id={picturePromptId} className="cs-picture-prompt">Describe the finished picture, including its subject and style.</small> : null}
            {view?.recipe.picture ? <StudioPicture draft={picture} onChange={setPicture} /> : null}
            {report.places ? <RunOn places={report.places} on={props.on ?? report.on ?? 'pc'} onPick={props.onRunOn} /> : null}
            {pickedShared ? <p className="cs-shared-note" role="note">{sharedPictureNote(pickedShared.label)}</p> : null}
            {props.computeBar}
            {suggestH3 ? (
              <small className="faint" role="note">
                To reduce memory use on this card, choose “Use H3 settings for a 32 GiB GPU” in the server profile before rendering.{' '}
                <button type="button" className="ide-link" onClick={props.onServers}>Open Servers</button>
              </small>
            ) : null}
            <div className="cs-controls" role="group" aria-label="Settings">
              {view && values ? <Controls view={view} values={values} seedAuto={seedAuto} size={size} onValue={setValue} onSeedAuto={setSeedAuto} /> : null}
              <div className="cs-go">
                {problem || props.actionError ? <span className="cs-refused" role="alert">{problem ?? props.actionError}</span> : hint && !working && !none ? <span className="cs-hint">{hint}</span> : null}
                <button type="submit" className="btn primary cs-create" disabled={!!blocked || working || switching || busy === 'create'} title="Ctrl+Enter">
                  <Sparkles size={15} aria-hidden /> {busy === 'create' ? 'Starting…' : 'Create'}
                </button>
              </div>
              <AutoShare share={props.share} busy={busy} onAuto={props.onAutoShare} />
            </div>
          </form>
          <div ref={stageRef} className="cs-stage-at">
            {props.notice}
            <Stage {...props} cur={cur} view={view} now={now} onAnother={another} startingPicture={startingPicture} onStart={startFrom} onReuse={reuse} onOpen={setOpen} onSwitchKind={setKind} />
          </div>
        </div>
        <aside className="cs-side" aria-label="Models">
          <h4 className="cs-cap">Model</h4>
          {shipped.length ? (
            <ul className="cs-recipes" role="radiogroup" aria-label={`${kind === 'image' ? 'Image' : 'Video'} models`}>
              {shipped.map((r) => <RecipeCard key={r.recipe.id} r={r} away={away?.label} cardNote={report.cardNote} picture={r === view && !!r.recipe.picture && !!picture} on={r === view} busy={busy} onPick={() => setPicked((p) => ({ ...p, [kind]: r.recipe.id }))} onCheck={report.comfy.state === 'running' ? props.onCheck : undefined} job={report.fetch?.recipe === r.recipe.id ? report.fetch : undefined} onFetch={props.onFetch} onCancelFetch={props.onCancelFetch} fetchError={props.fetchError} onSignIn={props.onSignIn} />)}
            </ul>
          ) : !yours.length ? (
            <div className="cs-none-kind">
              <ImageIcon size={18} aria-hidden />
              <p>No {kind === 'image' ? 'image' : 'video'} model is listed here yet; {kind === 'image' ? 'Video makes videos with sound' : 'Image makes pictures'}.</p>
            </div>
          ) : null}
          {yours.length ? (
            <>
              <h4 className="cs-cap cs-yours">Yours</h4>
              <ul className="cs-recipes" role="radiogroup" aria-label={`Your ${kind === 'image' ? 'picture' : 'video'} workflows`}>
                {yours.map((r) => <OwnCard key={r.recipe.id} r={r} on={r === view} busy={busy} onPick={() => setPicked((p) => ({ ...p, [kind]: r.recipe.id }))} onCheck={report.comfy.state === 'running' ? props.onCheck : undefined} onEdit={props.onEditOwn} onRemove={props.onRemoveOwn} />)}
              </ul>
            </>
          ) : null}
        </aside>
        <Gallery results={report.results} keep={report.limits.keep} onOpen={setOpen} share={props.share} />
      </div>
      {opened ? <Lightbox item={opened} recipes={report.recipes} busy={busy} onClose={() => setOpen(undefined)} onStart={startFrom} onReuse={reuse} onRemove={props.onRemove} onEditor={props.onEditor} share={props.share} onShare={props.onShare} /> : null}
    </section>
  );
}

/** A recipe's starting values (the form keeps one set per recipe); its seed 0 until one is rolled or kept, so it holds still. */
function defaultsFor(r: RecipeView): StudioValues {
  const d = defaultValues(r.recipe);
  for (const c of r.recipe.controls) if (c.kind === 'seed') d[c.id] = 0;
  return d;
}

// ------------------------------------------------------------------------------------------------ the controls

/** Whether a control sits under More settings (an own workflow's settings past its description, seed, size, steps and length). */
const isMore = (c: RecipeControl) => 'more' in c && !!c.more;

function Controls({ view, values, seedAuto, size, onValue, onSeedAuto }: { view: RecipeView; values: StudioValues; seedAuto: boolean; size?: { width: number; height: number }; onValue: (id: string, v: StudioValues[string]) => void; onSeedAuto: (on: boolean) => void }) {
  const shown = view.recipe.controls.filter((c) => c.kind !== 'prompt');
  const draw = (c: RecipeControl) => <Control key={c.id} c={c} value={values[c.id]} seedAuto={seedAuto} size={c.kind === 'choice' && c.options.some((o) => o.megapixels) ? size : undefined} onValue={(v) => onValue(c.id, v)} onSeedAuto={onSeedAuto} />;
  const more = shown.filter(isMore);
  return (
    <div className="cs-ctls">
      {shown.filter((c) => !isMore(c)).map(draw)}
      {more.length ? (
        <details className="cs-more">
          <summary>
            <SlidersHorizontal size={13} aria-hidden /> More settings <small>{more.length}</small>
          </summary>
          <div className="cs-ctls cs-more-ctls">{more.map(draw)}</div>
        </details>
      ) : null}
      {view.recipe.own && !shown.length ? <p className="cs-ctl-none">It shows no settings yet: Edit settings on its card chooses which.</p> : null}
    </div>
  );
}

function Control({ c, value, seedAuto, size, onValue, onSeedAuto }: { c: RecipeControl; value: StudioValues[string] | undefined; seedAuto: boolean; size?: { width: number; height: number }; onValue: (v: StudioValues[string]) => void; onSeedAuto: (on: boolean) => void }) {
  if (c.kind === 'number') {
    return (
      <label className="cs-ctl cs-num" title={c.hint}>
        <span className="cs-ctl-cap">{c.label}</span>
        <input className="input cs-num-input" type="number" step={c.number === 'int' ? 1 : 'any'} value={typeof value === 'number' && Number.isFinite(value) ? value : ''} aria-label={c.label} onChange={(e) => onValue(e.target.value === '' ? NaN : Number(e.target.value))} />
      </label>
    );
  }
  if (c.kind === 'text') {
    return (
      <label className={c.long ? 'cs-ctl cs-text cs-text-long' : 'cs-ctl cs-text'} title={c.hint}>
        <span className="cs-ctl-cap">{c.label}</span>
        {c.long ? <textarea className="input cs-text-input" rows={3} value={String(value ?? '')} maxLength={c.maxChars} aria-label={c.label} onChange={(e) => onValue(e.target.value)} /> : <input className="input cs-text-input" value={String(value ?? '')} maxLength={c.maxChars} aria-label={c.label} onChange={(e) => onValue(e.target.value)} />}
      </label>
    );
  }
  if (c.kind === 'toggle') {
    return (
      <div className="cs-ctl" role="group" aria-label={c.label} title={c.hint}>
        <span className="cs-ctl-cap">{c.label}</span>
        <button type="button" role="switch" aria-checked={value === true} className={value === true ? 'cs-chip on' : 'cs-chip'} onClick={() => onValue(value !== true)}>{value === true ? 'On' : 'Off'}</button>
      </div>
    );
  }
  if (c.kind === 'range') {
    const n = typeof value === 'number' ? value : c.default;
    const pct = ((n - c.min) / (c.max - c.min)) * 100;
    return (
      <label className="cs-ctl cs-range" title={c.hint}>
        <span className="cs-ctl-cap">{c.label} <b>{n} {c.unit}</b></span>
        <input type="range" min={c.min} max={c.max} step={c.step} value={n} aria-label={c.label} aria-valuetext={`${n} ${c.unit}`} style={{ '--cs-fill': `${pct}%` } as CSSProperties} onChange={(e) => onValue(Number(e.target.value))} />
        <span className="cs-ends" aria-hidden><span>{c.min} {c.unit}</span><span>{c.max} {c.unit}</span></span>
      </label>
    );
  }
  if (c.kind === 'choice') {
    return (
      <div className="cs-ctl" role="radiogroup" aria-label={c.label} title={c.hint}>
        <span className="cs-ctl-cap">{c.label}{size ? <b>{size.width} × {size.height}</b> : null}</span>
        <span className="cs-chips">
          {c.options.map((o) => (
            <button key={o.id} type="button" role="radio" aria-checked={value === o.id} className={value === o.id ? 'cs-chip on' : 'cs-chip'} onClick={() => onValue(o.id)}>
              {o.ratio ? <i className="cs-ratio" style={{ aspectRatio: `${o.ratio[0]} / ${o.ratio[1]}` }} aria-hidden /> : null}
              <span>{o.label}</span>
              {o.hint ? <small>{o.hint}</small> : o.megapixels ? <small>{o.megapixels} MP</small> : null}
            </button>
          ))}
        </span>
      </div>
    );
  }
  if (c.kind === 'seed') {
    return (
      <div className="cs-ctl cs-seed" role="group" aria-label={c.label}>
        <span className="cs-ctl-cap">{c.label}</span>
        <span className="cs-seed-row">
          <button type="button" className="cs-dice" aria-label="Roll a new seed" title="Roll a new seed and keep it" onClick={() => { onValue(newSeed()); onSeedAuto(false); }}>
            <Dices size={16} aria-hidden />
          </button>
          {seedAuto ? (
            <button type="button" className="cs-chip on cs-auto" aria-pressed="true" title="Each one gets a new seed. Click to keep one." onClick={() => { onValue(newSeed()); onSeedAuto(false); }}>New each time</button>
          ) : (
            <>
              <input className="input cs-seed-input" type="number" min={0} step={1} aria-label="Seed" value={typeof value === 'number' ? value : ''} onChange={(e) => onValue(e.target.value === '' ? NaN : Number(e.target.value))} />
              <button type="button" className="cs-chip cs-auto" aria-pressed="false" title="A new seed for every one" onClick={() => onSeedAuto(true)}>New each time</button>
            </>
          )}
        </span>
      </div>
    );
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ the engine line

/** The other computer a report is about; undefined for this PC. */
const awayOf = (r: StudioReport): RunPlace | undefined => (r.on && r.on !== 'pc' ? r.places?.find((p) => p.id === r.on) : undefined);

/** ComfyUI in a few words, under the prompt: what Create will do about it. */
export function engineWords(c: StudioComfy, away?: string): { text: string; tone: 'ok' | 'busy' | 'idle' | 'warn' } {
  if (away) {
    if (c.state === 'none') return { text: `${away} isn’t ready`, tone: 'warn' };
    if (c.state === 'stopped') return { text: `Create starts ComfyUI on ${away} first`, tone: 'idle' };
  }
  if (c.state === 'none') return { text: 'No ComfyUI set up yet', tone: 'warn' };
  if (c.state === 'running') return { text: c.line ?? `${c.profile ?? 'ComfyUI'} is running`, tone: 'ok' };
  if (c.state === 'starting') return { text: 'ComfyUI is starting…', tone: 'busy' };
  if (c.state === 'stopping') return { text: 'ComfyUI is stopping…', tone: 'busy' };
  if (c.state === 'failed') return { text: 'ComfyUI did not start last time; Create tries again', tone: 'warn' };
  return { text: c.newProfile ? 'Create starts ComfyUI for you, with memory-saving options on' : 'Create starts ComfyUI first', tone: 'idle' };
}

function EngineLine({ comfy, away, onSetup, onServers, onComputers }: { comfy: StudioComfy; away?: RunPlace; onSetup?: () => void; onServers?: () => void; onComputers?: () => void }) {
  const w = engineWords(comfy, away?.label);
  return (
    <span className={`cs-engine t-${w.tone}`} role="status" title={comfy.detail}>
      <i className="cs-dot" aria-hidden />
      <span className="cs-engine-text">{w.text}</span>
      {away ? <button type="button" className="ide-link" onClick={onComputers}>Other computers</button> : comfy.state === 'none' ? <button type="button" className="ide-link" onClick={onSetup}>Set up</button> : comfy.state === 'failed' || comfy.state === 'running' ? <button type="button" className="ide-link" onClick={onServers}>{comfy.state === 'failed' ? 'Its log' : 'Servers'}</button> : null}
    </span>
  );
}

// ------------------------------------------------------------------------------------------------ the stage

const PHASE: Record<string, { title: string; line: string }> = {
  starting: { title: 'Starting ComfyUI…', line: 'The first start loads its own add-ons, so it can take a minute. The memory guard watches it.' },
  checking: { title: 'Checking the model files…', line: 'Lattice Aspect asks ComfyUI which files it has before anything is sent.' },
  sending: { title: 'Handing it to ComfyUI…', line: 'The recipe goes to ComfyUI with your description and settings.' },
};

function Stage(props: CreativeStudioViewProps & { report: StudioReport; cur?: StudioItem; view?: RecipeView; startingPicture: boolean; onStart: (i: StudioItem) => void; onAnother: () => void; onReuse: (i: StudioItem) => void; onOpen: (id: string) => void; onSwitchKind?: (k: RecipeKind) => void }) {
  const { report, cur, view, now, busy } = props, away = awayOf(report);
  if (!cur) {
    const shipped = report.recipes.filter((r) => !r.recipe.own);
    const noneFits = shipped.length > 0 && shipped.every((r) => r.recipe.fit?.status === 'too-large') && (!view || !view.recipe.own);
    if (noneFits) {
      const cardGb = report.card?.memoryBytes ? Math.max(1, Math.round(report.card.memoryBytes / 1024 ** 3)) : undefined;
      const why = `None of Lattice Aspect's built-in picture or video models fits your ${report.card?.name ?? 'graphics card'}${cardGb ? ` (${cardGb} GB)` : ''}.`;
      return (
        <div className="cs-stage cs-idle cs-unfit" aria-label="Result">
          <div className="cs-orb" aria-hidden />
          <p className="cs-stage-title">No built-in model fits this graphics card</p>
          <p className="cs-stage-line">{why}</p>
          <p className="cs-stage-line">You can still add a smaller ComfyUI workflow under Setup › Your own workflows, or use Local models for text models.</p>
          {props.onSetup ? <button type="button" className="btn primary" onClick={props.onSetup}>Open Setup</button> : null}
        </div>
      );
    }
    if (view?.recipe.fit?.status === 'too-large') {
      const other = report.recipes.find((r) => r.recipe.kind !== view.recipe.kind && r.recipe.fit?.status !== 'too-large');
      return (
        <div className="cs-stage cs-idle cs-unfit" aria-label="Result">
          <div className="cs-orb" aria-hidden />
          <p className="cs-stage-title">{view.recipe.model} is too large for this card</p>
          <p className="cs-stage-line">{view.recipe.fit.note}</p>
          {other && props.onSwitchKind ? (
            <button type="button" className="btn primary" onClick={() => props.onSwitchKind?.(other.recipe.kind)}>
              Switch to {other.recipe.kind === 'image' ? 'Image' : 'Video'} ({other.recipe.model})
            </button>
          ) : props.onSetup ? <button type="button" className="btn" onClick={props.onSetup}>Open Setup</button> : null}
        </div>
      );
    }
    if (report.comfy.state === 'none' && away) {
      return (
        <div className="cs-stage cs-idle" aria-label="Result">
          <div className="cs-orb" aria-hidden />
          <p className="cs-stage-title">{away.label} isn’t ready</p>
          <p className="cs-stage-line">{report.comfy.detail ?? 'Lattice Aspect can’t reach ComfyUI there.'}</p>
          <button type="button" className="btn primary" onClick={props.onComputers}>Open Other computers</button>
        </div>
      );
    }
    if (report.comfy.state === 'none' && props.noComfy && !props.notice) {
      // the picked model's one press comes first; ComfyUI alone, or one that is on this PC already, is below it
      const p = view?.fetch?.setup && !fetchActive(report.fetch) ? view.fetch : undefined, ready = p && !p.blocked && (!p.signIn || p.signIn.connected);
      return (
        <div className="cs-stage cs-find" aria-label="Set up ComfyUI">
          {p ? (
            <div className="cs-press">
              <p className="cs-stage-title">Set up {view!.recipe.model} with one click</p>
              <p className="cs-stage-line">{`ComfyUI, the free program it runs in, ${p.addons?.length ? 'its add-on ' : ''}and its ${p.files.length} model files, each checked as it comes in. Then describe what you want and click Create.`}</p>
              {ready ? (
                <button type="button" className="btn primary" disabled={busy === 'fetch'} onClick={() => void props.onFetch?.(view!.recipe.id)?.catch(() => undefined)}>
                  <Download size={14} aria-hidden /> {busy === 'fetch' ? 'Starting…' : fetchButtonText(p)}
                </button>
              ) : <p className="cs-stage-line">{p.blocked ?? `${view!.recipe.publisher?.name ?? 'Its publisher'} asks for a free Hugging Face account first: its model card has the two steps.`}</p>}
              {props.fetchError ? <p className="cs-fetch-blocked t-bad" role="alert">{props.fetchError}</p> : null}
            </div>
          ) : null}
          {props.noComfy}
        </div>
      );
    }
    if (report.comfy.state === 'none' && !props.notice) {
      return (
        <div className="cs-stage cs-idle" aria-label="Result">
          <div className="cs-orb" aria-hidden />
          <p className="cs-stage-title">Set up ComfyUI to begin</p>
          <p className="cs-stage-line">{NO_COMFY_TEXT}</p>
          <button type="button" className="btn primary" onClick={props.onSetup}>Set up ComfyUI</button>
        </div>
      );
    }
    // the picked model waits for its files: the stage says so, and points at its card, where the one press and the progress are
    const job = view && report.fetch?.recipe === view.recipe.id && fetchActive(report.fetch) ? report.fetch : undefined;
    if (view && (job || view.fetch?.fetchCount)) {
      return (
        <div className="cs-stage cs-idle cs-waits" aria-label="Result">
          <div className="cs-orb" aria-hidden />
          <p className="cs-stage-title">{job ? `Downloading ${view.recipe.model}'s files…` : `${view.recipe.model} needs its model files first`}</p>
          <p className="cs-stage-line">{job ? `${bytesText(job.receivedBytes || 1000)} of ${bytesText(job.totalBytes)}${job.bytesPerSecond ? ` · ${speedText(job.bytesPerSecond)}` : ''}. Its model card shows each file and Cancel; Create is ready once they are in.` : `One click downloads them, each checked: ${fetchButtonText(view.fetch!)} on its model card.`}</p>
          {view.recipe.fit?.status === 'unmeasured' && view.recipe.fit.note ? <p className="cs-fit-note" role="note">{view.recipe.fit.note}</p> : null}
        </div>
      );
    }
    return (
      <div className="cs-stage cs-idle" aria-label="Result">
        <div className="cs-orb" aria-hidden />
        <p className="cs-stage-title">{view ? `Your ${KIND_WORD[view.recipe.kind]} appears here` : 'Your creations appear here'}</p>
        <p className="cs-stage-line">{props.startingPicture ? 'Click Create when your picture and description are ready.' : view ? [view.recipe.summary, view.recipe.measured].filter(Boolean).join(' ') : 'Pick a model, describe what you want, and click Create.'}</p>
        {view?.recipe.fit?.status === 'unmeasured' && view.recipe.fit.note ? <p className="cs-fit-note" role="note">{view.recipe.fit.note}</p> : null}
      </div>
    );
  }
  const since = Math.max(0, (now - Date.parse(cur.requestedAt)) / 1000);
  if (cur.state === 'preparing' || cur.state === 'running') {
    const ph = cur.state === 'running' ? { title: `Creating your ${KIND_WORD[cur.kind]}…`, line: 'ComfyUI is working on it. It does not say how far along it is, so no figure is shown.' } : away && (cur.phase ?? 'starting') === 'starting' ? { title: `Starting ComfyUI on ${away.label}…`, line: 'The first start there can take a minute.' } : PHASE[cur.phase ?? 'starting']!;
    return (
      <div className="cs-stage cs-working" aria-label="Result" aria-busy="true">
        <div className="cs-aurora" aria-hidden><i /><i /><i /></div>
        <div className="cs-working-text">
          <p className="cs-clock" role="timer" aria-label="Time since Create">{clockText(since)}</p>
          <p className="cs-stage-title" role="status">{ph.title}</p>
          <p className="cs-stage-line">{ph.line}</p>
          <CommitWarning message={cur.commitWarning} />
          <p className="cs-quote">{quote(cur, 180)}</p>
          <Shown item={cur} />
          <button type="button" className="btn cs-cancel" disabled={busy === `${cur.id}:cancel`} onClick={() => props.onCancel?.(cur.id)}>
            <X size={14} aria-hidden /> {busy === `${cur.id}:cancel` ? 'Cancelling…' : 'Cancel'}
          </button>
        </div>
      </div>
    );
  }
  if (cur.state === 'done') {
    if (cur.compute) {
      const isValidation = cur.compute.resultKind === 'validation_workload'
        || cur.compute.computeDescriptor?.capabilityScope === 'scoped_validation_workload';
      const outcomeHeadline = isValidation
        ? 'Validation workload completed (verified manifest — not GPU image/video generation)'
        : 'Practice run finished';
      const verifiedPath = cur.compute.verifiedOutputPath ?? cur.compute.artifacts[0]?.relativePath;
      const verifiedSha = cur.compute.verifiedOutputSha256 ?? cur.compute.artifacts[0]?.sha256;
      return (
        <div className="cs-stage cs-done" aria-label="Result">
          <div className="cs-ended-text">
            <p className="cs-stage-title" role="status">{outcomeHeadline}</p>
            {cur.detail ? <p className="cs-stage-line">{cur.detail}</p> : null}
            {verifiedPath ? (
              <p className="cs-stage-line">
                Verified output: <code>{verifiedPath}</code>
                {verifiedSha ? <> · SHA-256 <code>{verifiedSha.slice(0, 12)}</code></> : null}
              </p>
            ) : null}
            <p className="cs-quote">{quote(cur, 180)}</p>
            <div className="cs-actions">
              <button type="button" className="btn primary" onClick={props.onAnother}>
                <Sparkles size={14} aria-hidden /> Make another
              </button>
              <button type="button" className="btn" onClick={() => props.onReuse(cur)}>
                <RotateCcw size={14} aria-hidden /> Use these settings again
              </button>
            </div>
          </div>
        </div>
      );
    }
    // the result's face is shared with the conversation card (StudioResultParts.tsx); the actions are the Studio's own
    return (
      <div className="cs-stage cs-done" aria-label="Result">
        <ResultFace item={cur}>
          <ResultActions onStart={props.onStart} item={cur} busy={busy} primary onAnother={props.onAnother} onReuse={() => props.onReuse(cur)} onRemove={props.onRemove} onEditor={props.onEditor} share={props.share} onShare={props.onShare} shareOpen={props.initialShareOpen} />
        </ResultFace>
      </div>
    );
  }
  const f = cur.state === 'failed' ? plainFailure(cur.failure) : undefined;
  return (
    <div className={`cs-stage cs-ended t-${cur.state}`} aria-label="Result">
      <div className="cs-ended-text">
        <p className="cs-stage-title" role="status">{f ? f.headline : cur.detail?.startsWith('Cancelled') ? 'Cancelled.' : 'Stopped.'}</p>
        {f?.advice ? <p className="cs-stage-line">{f.advice}</p> : null}
        {!f && cur.detail ? <p className="cs-stage-line">{cur.detail}</p> : null}
        {f?.own ? (
          <details className="cs-own">
            <summary>ComfyUI&apos;s own words</summary>
            <p>{f.own}</p>
          </details>
        ) : null}
        <p className="cs-quote">{quote(cur, 180)}</p>
        <div className="cs-actions">
          <button type="button" className="btn primary" onClick={props.onAnother}>
            <Sparkles size={14} aria-hidden /> Make another
          </button>
          <button type="button" className="btn" onClick={() => props.onReuse(cur)}>
            <RotateCcw size={14} aria-hidden /> Use these settings again
          </button>
          {f?.serverAction ? <button type="button" className="btn ghost" onClick={props.onServers}>{f.serverAction === 'memory' ? 'Open Servers' : 'Its log'}</button> : null}
        </div>
      </div>
    </div>
  );
}

function ResultActions({ onStart, item, busy, primary, onAnother, onReuse, onRemove, onEditor, share, onShare, shareOpen }: { onStart: (i: StudioItem) => void; item: StudioItem; busy?: string; primary?: boolean; onAnother?: () => void; onReuse: () => void; onRemove?: (id: string) => Promise<unknown>; onEditor?: () => void; share?: StudioShareReport; onShare?: (runId: string, projectId: string) => Promise<unknown>; shareOpen?: boolean }) {
  const [shown, setShown] = useState<'folder' | 'remove' | 'share' | undefined>(shareOpen ? 'share' : undefined);
  const [copied, setCopied] = useState(false);
  const file = item.files.find((f) => f.kind !== 'other') ?? item.files[0];
  const copy = () => { if (file?.path) void navigator.clipboard?.writeText(file.path).then(() => setCopied(true), () => undefined); };
  const shared = sharesOf(share, item.id);
  return (
    <>
      {share ? <SharedLine shares={shared} removal={share.removal} /> : null}
      <div className="cs-actions">
        {onAnother ? (
          <button type="button" className={primary ? 'btn primary' : 'btn'} onClick={onAnother}>
            <Sparkles size={14} aria-hidden /> Make another
          </button>
        ) : null}
        {item.files.some(f => f.kind === 'image' && f.url) ? <button type="button" className="btn" onClick={() => onStart(item)}>Start from this picture</button> : null}
        <button type="button" className="btn" onClick={onReuse}>
          <RotateCcw size={14} aria-hidden /> Use these settings again
        </button>
        <button type="button" className="btn ghost" aria-expanded={shown === 'folder'} onClick={() => setShown((s) => (s === 'folder' ? undefined : 'folder'))}>
          <FolderOpen size={14} aria-hidden /> Show in folder
        </button>
        {onEditor ? (
          <button type="button" className="btn ghost" title={OPEN_EDITOR_HINT} onClick={onEditor}>
            <Workflow size={14} aria-hidden /> Open in the editor
          </button>
        ) : null}
        {file && file.kind !== 'other' ? <ShareButton open={shown === 'share'} onToggle={() => setShown((s) => (s === 'share' ? undefined : 'share'))} /> : null}
        <button type="button" className="btn ghost" aria-expanded={shown === 'remove'} onClick={() => setShown((s) => (s === 'remove' ? undefined : 'remove'))}>
          <Trash2 size={14} aria-hidden /> Remove from the gallery
        </button>
      </div>
      {shown === 'share' ? <SharePanel runId={item.id} kind={item.kind} share={share} busy={busy} onShare={onShare} onDone={() => setShown(undefined)} /> : null}
      {shown === 'folder' ? (
        <div className="cs-folder" role="note">
          <span className="cs-cap">Saved in</span>
          <code title={file?.path}>{file?.path ?? 'its output folder'}</code>
          {file?.path ? (
            <button type="button" className="btn sm ghost" onClick={copy}>
              {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />} {copied ? 'Copied' : 'Copy path'}
            </button>
          ) : null}
          <span className="cs-folder-note">ComfyUI&apos;s output folder is not one Lattice Aspect opens in File Explorer yet; paste the path there.</span>
        </div>
      ) : null}
      {shown === 'remove' ? (
        <div className="cs-folder cs-confirm" role="note">
          <span>Remove it from the gallery? Only the record goes: the file stays on disk{file?.path ? ` at ${file.path}` : ''}.</span>
          <span className="cs-confirm-acts">
            <button type="button" className="btn sm danger" disabled={busy === `${item.id}:remove`} onClick={() => void onRemove?.(item.id)?.then(() => setShown(undefined), () => undefined)}>
              {busy === `${item.id}:remove` ? 'Removing…' : 'Remove from the gallery'}
            </button>
            <button type="button" className="btn sm ghost" onClick={() => setShown(undefined)}>Keep it</button>
          </span>
        </div>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------------------------------------ the models

const READINESS: Record<RecipeView['readiness'], { word: string; tone: string }> = {
  ready: { word: 'Ready', tone: 'ok' },
  missing: { word: 'Files missing', tone: 'warn' },
  unknown: { word: 'Not checked yet', tone: 'idle' },
  checking: { word: 'Checking', tone: 'busy' },
  'no-comfyui': { word: 'Needs ComfyUI', tone: 'idle' },
};

function RecipeCard({ r, away, cardNote, on, picture, busy, onPick, onCheck, job, onFetch, onCancelFetch, fetchError, onSignIn }: { r: RecipeView; /** The other computer it would run on. */ away?: string; cardNote?: string; on: boolean; picture: boolean; busy?: string; onPick: () => void; onCheck?: () => void; job?: FetchView; onFetch?: (recipe: string) => Promise<unknown>; onCancelFetch?: () => void; fetchError?: string; onSignIn?: (token: string) => Promise<unknown> }) {
  const downloading = fetchActive(job);
  const fit = r.recipe.fit;
  const tooLarge = fit?.status === 'too-large';
  // files just downloaded and verified (or found where ComfyUI reads them) before ComfyUI has listed them: said as such,
  // never "Not checked yet", which made a newcomer hesitate (2026-11-23); Create stays as it is
  const s = tooLarge ? { word: 'Too large for this card', tone: 'bad' } : downloading ? { word: '', tone: 'busy' } : r.readiness === 'unknown' && r.here ? { word: away ? `Files on ${away}` : HERE_WORD[r.here], tone: 'ok' } : READINESS[r.readiness];
  const missing = r.files.filter((f) => r.missing.includes(f.name));
  const pct = job && job.totalBytes ? Math.floor((100 * job.receivedBytes) / job.totalBytes) : 0;
  const word = tooLarge ? s.word : downloading ? (job!.step === 'setup' ? 'Setting up ComfyUI' : `Downloading · ${pct} %`) : r.fetch?.setup ? s.word : r.readiness === 'missing' ? (missing.length ? `${missing.length} ${missing.length === 1 ? 'file' : 'files'} missing` : 'Add-on missing') : r.fetch ? (r.fetch.files.length ? `${r.fetch.files.length} ${r.fetch.files.length === 1 ? 'file' : 'files'} to get` : 'Add-on to get') : s.word;
  // the download's part of the card: what one press fetches, the progress, or how the last one ended
  const fetchPart = !tooLarge && (r.fetch || downloading || (job && (job.state !== 'done' || r.readiness === 'ready')));
  const judgedFor = fit?.card
    ? `Judged for: ${fit.card}${fit.cardGb || fit.cardSource ? ` (${[fit.cardGb ? `${fit.cardGb} GB` : '', fit.cardSource ?? ''].filter(Boolean).join(', ')})` : ''}.`
    : undefined;
  return (
    <li className={on ? 'cs-recipe on' : 'cs-recipe'}>
      <button type="button" role="radio" aria-checked={on} className="cs-recipe-pick" onClick={onPick}>
        <span className="cs-recipe-icon" aria-hidden>{r.recipe.kind === 'video' ? <Film size={18} /> : <ImageIcon size={18} />}</span>
        <span className="cs-recipe-text">
          <span className="cs-recipe-head">
            <b>{r.recipe.model}</b>
            <span className={`cs-pill t-${s.tone}`}><i className="cs-dot" aria-hidden />{word}</span>
          </span>
          <span className="cs-recipe-kind">{picture ? 'Image to image · Change a starting picture with a description.' : (r.recipe.kind === 'video' ? 'Text to video' : 'Text to image') + ' · ' + r.recipe.summary}</span>
          {r.recipe.needs ? <span className="cs-recipe-needs">Needs {r.recipe.needs.line} · {bytesText(r.bytes)} of files</span> : null}
          {fit?.variant && !tooLarge ? <span className="cs-recipe-variant">{fit.variant}</span> : null}
        </span>
      </button>
      {on ? (
        <div className="cs-recipe-more">
          {judgedFor ? <p className="cs-recipe-note">{judgedFor}</p> : cardNote && !fit?.note ? <p className="cs-fit-note" role="note">{cardNote}</p> : null}
          {tooLarge && fit?.note ? <p className="cs-fit-note t-bad" role="note">{fit.note}</p> : null}
          {fit?.status === 'unmeasured' && fit.note ? <p className="cs-fit-note" role="note">{fit.note}</p> : null}
          {tooLarge ? null : fetchPart ? <FetchPart r={r} job={job} busy={busy} onFetch={onFetch} onCancel={onCancelFetch} error={fetchError} onSignIn={onSignIn} /> : missing.length ? <MissingFiles r={r} missing={missing} /> : r.note ? <p className="cs-recipe-note">{r.note}</p> : null}
          {r.recipe.publisher ? (
            <p className="cs-recipe-note">
              Published as <a href={r.recipe.publisher.url} target="_blank" rel="noreferrer">{r.recipe.publisher.repo}</a> on Hugging Face, under the {r.recipe.publisher.licenceUrl ? <a href={r.recipe.publisher.licenceUrl} target="_blank" rel="noreferrer">{r.recipe.publisher.licence}</a> : r.recipe.publisher.licence}, as the publisher&apos;s page says.{r.recipe.publisher.terms ? ` ${r.recipe.publisher.terms}` : ''}{r.recipe.publisher.form ? <> <a href={r.recipe.publisher.form.url} target="_blank" rel="noreferrer">{r.recipe.publisher.form.words}</a>.</> : null}
            </p>
          ) : null}
          {onCheck && !tooLarge ? (
            <button type="button" className="btn sm ghost" disabled={busy === 'check'} onClick={onCheck}>
              <RotateCcw size={13} aria-hidden /> {busy === 'check' ? 'Checking…' : 'Check again'}
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

// ------------------------------------------------------------------------------------------------ download the missing files

/** "models\vae": the end of a folder's path, the whole in its title. */
const shortDir = (dir: string) => { const parts = dir.split(/[\\/]+/).filter(Boolean); return parts.length > 2 ? parts.slice(-2).join('\\') : dir; };
const FILE_STATE: Record<FetchFileView['state'], string> = { waiting: 'waiting', checking: 'checking', downloading: 'downloading', verifying: 'checking its SHA-256', done: 'in place, verified', failed: 'failed', stopped: 'stopped, part kept', there: 'there already' };
const ADDON_STATE: Record<FetchAddonView['state'], string> = { waiting: 'waiting', working: 'being added', done: 'in place', failed: 'failed', stopped: 'stopped' };
const ADDON_TONE: Record<FetchAddonView['state'], FetchFileView['state']> = { waiting: 'waiting', working: 'downloading', done: 'done', failed: 'failed', stopped: 'stopped' };

/**
 * Download the missing files (2026-11-23; docs/LOCAL-MEDIA.md, "Download the missing files"): what one press fetches (each
 * missing file, where it goes, its size; the ones the person gets with their folder), the button with the total, and the
 * progress the service keeps (the file, bytes, speed, Cancel), so a reload finds it; how the last one ended.
 */
function FetchPart({ r, job, busy, onFetch, onCancel, error, onSignIn }: { r: RecipeView; job?: FetchView; busy?: string; onFetch?: (recipe: string) => Promise<unknown>; onCancel?: () => void; error?: string; onSignIn?: (token: string) => Promise<unknown> }) {
  const p = r.fetch;
  if (job && fetchActive(job)) return <FetchProgress job={job} busy={busy} onCancel={onCancel} />;
  const repo = [...new Set(p?.files.flatMap((f) => (f.source && !f.self ? [f.source.repo] : [])) ?? [])];
  return (
    <div className="cs-fetch" aria-label="Download the missing files">
      {job ? <p className={`cs-fetch-end t-${job.state === 'done' ? 'ok' : job.state === 'failed' ? 'bad' : 'idle'}`} role="status">{job.state === 'done' ? <Check size={13} aria-hidden /> : null}{job.detail}</p> : null}
      {p ? (
        <>
          {p.setup ? (
            <>
              <p className="cs-recipe-note">{r.recipe.model} runs in ComfyUI, a free program this PC does not have ready yet. One click sets it up and downloads everything below.</p>
              <ul className="cs-files cs-fetch-files" aria-label="ComfyUI">
                <li><span><b>ComfyUI{p.setup.version ? ` ${p.setup.version.replace(/^v/, '')}` : ''}</b>, into <b title={p.setup.dir}>{shortDir(p.setup.dir)}</b></span><span className="cs-size">{p.setup.bytes ? bytesText(p.setup.bytes) : ''}</span></li>
              </ul>
            </>
          ) : null}
          {p.files.length ? <><p className="cs-recipe-note">{p.setup ? `${r.recipe.model}'s own files:` : r.readiness === 'missing' ? `ComfyUI does not have ${p.files.length === r.files.length ? 'any of its files' : p.files.length === 1 ? 'this file' : 'these files'} yet:` : 'These are not in this ComfyUI\'s own models folders yet:'}</p>
          <ul className="cs-files cs-fetch-files" aria-label="Missing files">
            {p.files.map((f) => <FetchFile key={`${f.name}/${f.folder}`} f={f} />)}
          </ul></> : null}
          {p.addons?.length ? (
            <>
              <p className="cs-recipe-note">{`${r.recipe.model} runs on ${p.addons.length === 1 ? 'an add-on' : 'add-ons'} for ComfyUI, which the same press puts in place${p.restarts ? `. ${p.restarts}` : '.'}`}</p>
              <ul className="cs-files cs-fetch-files" aria-label="Add-ons">{p.addons.map((a) => <FetchAddon key={a.id} a={a} />)}</ul>
            </>
          ) : null}
          {p.signIn && p.fetchCount ? <SignIn gate={p.signIn} publisher={r.recipe.publisher?.name} busy={busy} onSignIn={onSignIn} /> : null}
          {p.fetchCount || p.addons?.some((a) => !a.self) ? (
            <button type="button" className="btn primary cs-fetch-go" disabled={!!p.blocked || (!!p.signIn && !p.signIn.connected) || busy === 'fetch'} onClick={() => void onFetch?.(r.recipe.id)?.catch(() => undefined)}>
              <Download size={14} aria-hidden /> {busy === 'fetch' ? 'Starting…' : fetchButtonText(p)}
            </button>
          ) : null}
          {p.blocked ? <p className="cs-fetch-blocked" role="note">{p.blocked}</p> : error ? <p className="cs-fetch-blocked t-bad" role="alert">{error}</p> : null}
          <p className="cs-fetch-note">{p.fetchCount ? `${p.setup ? 'ComfyUI comes from its own releases on GitHub. The files come from' : 'From'} Hugging Face${repo.length === 1 ? ` (${repo[0]})` : ''}, at the commit the recipe pins; each file is checked against its SHA-256 before it is kept, and nothing that is there is replaced. ` : ''}{p.addons?.length ? 'The add-on comes from the Comfy Registry, in the one version Lattice Aspect checked, and what it needs from pypi.org. ' : ''}{p.files.length ? p.note ?? '' : ''}</p>
        </>
      ) : r.note ? <p className="cs-recipe-note">{r.note}</p> : null}
    </div>
  );
}

function FetchAddon({ a }: { a: FetchAddonPlan }) {
  return (
    <li className={a.self ? 'is-self' : undefined}>
      <span><b>{a.name} {a.version}</b>, <a href={a.url} target="_blank" rel="noreferrer">by {a.publisher}</a> ({a.licence}), into <b title={a.dir}>{shortDir(a.dir)}</b></span>
      <span className="cs-size">about {bytesText(a.bytes)}</span>
      {a.there ? <span className="cs-fetch-kept">Its folder is there, and ComfyUI has not loaded it: what it needs is added again</span> : null}
      {a.self ? <span className="cs-fetch-self">{a.self}</span> : null}
    </li>
  );
}

/**
 * A publisher that gives its files only to a Hugging Face account that accepted its terms (2026-12-26): the two steps, on the
 * card, so nobody has to find the account form in Local models first. It is that same account, kept and used the same way.
 */
function SignIn({ gate, publisher, busy, onSignIn }: { gate: NonNullable<RecipeFetchPlan['signIn']>; publisher?: string; busy?: string; onSignIn?: (token: string) => Promise<unknown> }) {
  const [token, setToken] = useState(''), [error, setError] = useState<string>();
  const page = <a href={gate.url} target="_blank" rel="noreferrer">{gate.repo}</a>, who = publisher ?? 'The publisher';
  if (gate.connected) return <p className="cs-recipe-note">{who} gives these files only to an account that accepted its terms: accept them at {page} with the Hugging Face account connected here, if you have not yet.</p>;
  return (
    <form className="cs-signin" aria-label="Connect Hugging Face" onSubmit={(e) => { e.preventDefault(); if (!token.trim() || !onSignIn) return; setError(undefined); void onSignIn(token.trim()).then(() => setToken(''), (err: Error) => setError(err.message)); }}>
      <p className="cs-recipe-note">{who} gives these files only to a Hugging Face account that accepted its terms. It is free, and done once:</p>
      <ol>
        <li>Sign in and accept the terms at {page}.</li>
        <li>Make a read-only token at <a href="https://huggingface.co/settings/tokens" target="_blank" rel="noreferrer">huggingface.co/settings/tokens</a> and paste it here.</li>
      </ol>
      <span className="cs-signin-row">
        <input className="input" type="password" autoComplete="new-password" spellCheck={false} value={token} placeholder="hf_…" aria-label="Hugging Face read-only access token" onChange={(e) => setToken(e.target.value)} />
        <button type="submit" className="btn sm" disabled={!token.trim() || !!busy}>{busy === 'hf' ? 'Checking…' : 'Connect'}</button>
      </span>
      {error ? <p className="cs-fetch-blocked t-bad" role="alert">{error}</p> : null}
      <p className="cs-fetch-note">Kept on this PC, encrypted for your Windows account, and sent only to huggingface.co. No agent sees or uses it.</p>
    </form>
  );
}

function FetchFile({ f }: { f: FetchFilePlan }) {
  return (
    <li className={f.self ? 'is-self' : undefined}>
      <code title={f.name}>{f.name}</code>
      <span>{f.role}, into <b title={f.dir ?? f.folder}>{f.dir ? shortDir(f.dir) : f.folder}</b></span>
      <span className="cs-size">{f.bytes ? bytesText(f.bytes) : ''}</span>
      {f.keptBytes ? <span className="cs-fetch-kept">{bytesText(f.keptBytes)} kept from before: the press goes on from there</span> : null}
      {f.self ? <span className="cs-fetch-self">{f.self}{f.dir ? <code title={f.dir}>{f.dir}</code> : null}</span> : null}
    </li>
  );
}

function FetchProgress({ job, busy, onCancel }: { job: FetchView; busy?: string; onCancel?: () => void }) {
  const cur = job.current !== undefined ? job.files[job.current] : undefined;
  const setup = job.step === 'setup' ? job.setup ?? { doing: 'Starting' } : undefined;
  // while ComfyUI is set up the bar and the figures are its own download's
  const got = setup ? setup.receivedBytes ?? 0 : job.receivedBytes, of = setup ? setup.totalBytes ?? 0 : job.totalBytes, speed = setup ? setup.bytesPerSecond : job.bytesPerSecond;
  const pct = of ? Math.max(0, Math.min(100, (100 * got) / of)) : null;
  const left = leftText({ receivedBytes: got, totalBytes: of, bytesPerSecond: speed ?? null }), adding = job.step === 'addons' ? job.addons?.find((a) => a.state === 'working') : undefined;
  return (
    <div className="cs-fetch is-running" aria-label="Downloading the missing files">
      <p className="cs-fetch-title" role="status">
        <span>{setup ? <>Setting up ComfyUI: <b>{setup.doing}</b></> : job.step === 'list' ? 'Reading Hugging Face\'s file list…' : job.step === 'addons' ? <>Adding <b>{adding?.name ?? 'the add-on'}</b> to ComfyUI</> : cur ? <>Downloading <b title={cur.name}>{cur.name}</b></> : 'Downloading…'}</span>
        {cur ? <span className="cs-fetch-of">{`file ${job.current! + 1} of ${job.files.length}`}</span> : null}
      </p>
      <div className="sy-bar cs-fetch-bar" role="progressbar" aria-label={setup ? 'Downloaded of ComfyUI' : `Downloaded of ${job.model}'s files`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct === null ? undefined : Math.round(pct)}>
        <i style={{ width: `${pct ?? 0}%` }} />
      </div>
      {of ? <p className="cs-fetch-nums">{`${got ? bytesText(got) : 'Nothing yet'} of ${bytesText(of)}${speed ? ` · ${speedText(speed)}` : ''}${left ? ` · ${left}` : ''}`}</p> : null}
      {setup?.detail ? <p className="cs-fetch-note" role="status">{setup.detail}</p> : null}
      {adding?.detail ? <p className="cs-fetch-note" role="status">{adding.detail}</p> : null}
      <ul className="cs-fetch-steps" aria-label="Each file">
        {job.addons?.map((a) => (
          <li key={`addon ${a.id}`} className={`t-${ADDON_TONE[a.state]}`}>
            {a.state === 'done' ? <Check size={12} aria-hidden /> : <i className="cs-dot" aria-hidden />}
            <code title={a.dir}>{a.name} {a.version}</code>
            <span>{ADDON_STATE[a.state]}</span>
          </li>
        ))}
        {job.files.map((f) => (
          <li key={f.name} className={`t-${f.state}`}>
            {f.state === 'done' || f.state === 'there' ? <Check size={12} aria-hidden /> : <i className="cs-dot" aria-hidden />}
            <code title={`${f.name} → ${f.dir}`}>{f.name}</code>
            <span>{FILE_STATE[f.state]}</span>
          </li>
        ))}
      </ul>
      <div className="cs-fetch-acts">
        <button type="button" className="btn sm cs-fetch-cancel" disabled={busy === 'fetch-cancel'} onClick={onCancel}>
          <X size={13} aria-hidden /> {busy === 'fetch-cancel' ? 'Cancelling…' : 'Cancel'}
        </button>
        <span className="cs-fetch-note">It goes on if you leave this panel. Cancel keeps what came; the next press goes on from there.</span>
      </div>
    </div>
  );
}

/**
 * A download under way for a recipe that is not the one shown (2026-11-23): one compact line with its name, how far it is and
 * Cancel. Pressing the line shows that recipe, whose card holds each file and the rest.
 */
export function FetchLine({ job, busy, onShow, onCancel }: { job: FetchView; busy?: string; onShow: () => void; onCancel?: () => void }) {
  const pct = job.totalBytes ? Math.max(0, Math.min(100, (100 * job.receivedBytes) / job.totalBytes)) : 0;
  const nums = job.step === 'setup' ? `setting up ComfyUI first (${(job.setup?.doing ?? 'starting').toLowerCase()})` : job.step === 'list' ? 'reading Hugging Face\'s file list' : `${Math.floor(pct)} % · ${job.receivedBytes ? bytesText(job.receivedBytes) : 'nothing yet'} of ${bytesText(job.totalBytes)}${job.bytesPerSecond ? ` · ${speedText(job.bytesPerSecond)}` : ''}`;
  return (
    <div className="cs-fetch-line" role="status" aria-label={`Downloading ${job.model}'s files`}>
      <button type="button" className="cs-fetch-line-go" onClick={onShow} title={`Show ${job.model}, whose card shows each file`}>
        <Download size={13} aria-hidden />
        <span className="cs-fetch-line-text">Downloading <b>{job.model}</b>&apos;s files · {nums}</span>
        <span className="sy-bar cs-fetch-line-bar" role="progressbar" aria-label={`Downloaded of ${job.model}'s files`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}><i style={{ width: `${pct}%` }} /></span>
      </button>
      <button type="button" className="btn sm ghost cs-fetch-line-cancel" disabled={busy === 'fetch-cancel'} onClick={onCancel}>
        <X size={13} aria-hidden /> {busy === 'fetch-cancel' ? 'Cancelling…' : 'Cancel'}
      </button>
    </div>
  );
}

/** The files ComfyUI does not have, by name, role and folder, and what to do. */
function MissingFiles({ r, missing }: { r: RecipeView; missing: RecipeView['files'] }) {
  const own = !!r.recipe.own;
  return (
    <>
      <p className="cs-recipe-note">ComfyUI does not have {missing.length === r.files.length ? (own && missing.length === 1 ? 'the file it names' : 'any') : missing.length === 1 ? 'this file' : 'these files'} {own ? 'now' : 'yet'}:</p>
      <ul className="cs-files" aria-label="Missing files">
        {missing.map((f) => (
          <li key={`${f.name}/${f.via?.classType ?? f.folder}`}>
            <code title={f.name}>{f.name}</code>
            <span>{f.role}, {f.folder === 'models' ? <>for its <b>{f.via?.classType}</b> node</> : <>in <b>{f.folder}</b></>}</span>
            <span className="cs-size">{f.bytes ? bytesText(f.bytes) : ''}</span>
          </li>
        ))}
      </ul>
      <p className="cs-recipe-note">{own ? 'ComfyUI no longer lists it where the workflow names it: put it back in its models folder, or change the workflow in the editor and add it again, then check again.' : 'Put each in ComfyUI\'s models folder of that name (or a folder its extra_model_paths.yaml names), then check again.'}</p>
    </>
  );
}

/** One of the owner's own workflows as a model card, under Yours: its name, what it makes and "from your ComfyUI workflow";
 * picked, its files' state, Edit settings and Remove (the entry only, never a file). */
function OwnCard({ r, on, busy, onPick, onCheck, onEdit, onRemove }: { r: RecipeView; on: boolean; busy?: string; onPick: () => void; onCheck?: () => void; onEdit?: (workflow: string) => void; onRemove?: (workflow: string) => Promise<unknown> }) {
  const [confirm, setConfirm] = useState(false);
  const [problem, setProblem] = useState<string>();
  const s = READINESS[r.readiness];
  const missing = r.files.filter((f) => r.missing.includes(f.name));
  const word = r.readiness === 'missing' ? `${missing.length} ${missing.length === 1 ? 'file' : 'files'} missing` : s.word;
  const own = r.recipe.own!;
  const settings = r.recipe.controls.length;
  return (
    <li className={on ? 'cs-recipe cs-own-card on' : 'cs-recipe cs-own-card'}>
      <button type="button" role="radio" aria-checked={on} className="cs-recipe-pick" onClick={onPick}>
        <span className="cs-recipe-icon cs-own-icon" aria-hidden><Workflow size={18} /></span>
        <span className="cs-recipe-text">
          <span className="cs-recipe-head">
            <b title={r.recipe.name}>{r.recipe.name}</b>
            <span className={`cs-pill t-${s.tone}`}><i className="cs-dot" aria-hidden />{word}</span>
          </span>
          <span className="cs-recipe-kind">{r.recipe.kind === 'video' ? 'Video' : 'Picture'} · from your ComfyUI workflow</span>
          <span className="cs-recipe-needs">{`${own.nodes} ${own.nodes === 1 ? 'node' : 'nodes'} · ${settings} ${settings === 1 ? 'setting' : 'settings'} shown · added ${relTime(own.addedAt)}`}</span>
        </span>
      </button>
      {on ? (
        <div className="cs-recipe-more">
          {missing.length ? <MissingFiles r={r} missing={missing} /> : r.note ? <p className="cs-recipe-note">{r.note}</p> : null}
          {confirm ? (
            <div className="cs-folder cs-confirm" role="note">
              <span>Remove {r.recipe.name} from Creative Studio? Only its entry goes, here and under Setup&apos;s Your own workflows: ComfyUI&apos;s files and what you made with it stay.</span>
              <span className="cs-confirm-acts">
                <button type="button" className="btn sm danger" disabled={busy === `own:${own.workflow}:remove`} onClick={() => { setProblem(undefined); void onRemove?.(own.workflow)?.then(() => setConfirm(false), (err: Error) => setProblem(err.message)); }}>
                  {busy === `own:${own.workflow}:remove` ? 'Removing…' : 'Remove'}
                </button>
                <button type="button" className="btn sm ghost" onClick={() => setConfirm(false)}>Keep it</button>
              </span>
            </div>
          ) : null}
          {problem ? <p className="sy-bad tiny" role="alert">{problem}</p> : null}
          <span className="cs-own-acts">
            <button type="button" className="btn sm ghost" onClick={() => onEdit?.(own.workflow)}>
              <SlidersHorizontal size={13} aria-hidden /> Edit settings
            </button>
            {onCheck ? (
              <button type="button" className="btn sm ghost" disabled={busy === 'check'} onClick={onCheck}>
                <RotateCcw size={13} aria-hidden /> {busy === 'check' ? 'Checking…' : 'Check again'}
              </button>
            ) : null}
            {!confirm ? (
              <button type="button" className="btn sm ghost" onClick={() => setConfirm(true)}>
                <Trash2 size={13} aria-hidden /> Remove
              </button>
            ) : null}
          </span>
        </div>
      ) : null}
    </li>
  );
}

// ------------------------------------------------------------------------------------------------ the gallery

function Gallery({ results, keep, onOpen, share }: { results: StudioItem[]; keep: number; onOpen: (id: string) => void; share?: StudioShareReport }) {
  return (
    <div className="cs-gallery" aria-label="Your creations">
      <div className="cs-gallery-head">
        <h4 className="cs-cap">Your creations</h4>
        <span className="cs-count">{results.length ? `${results.length} kept, newest first; up to ${keep}` : ''}</span>
      </div>
      {results.length ? (
        <ul className="cs-grid">
          {results.map((r) => <Tile key={r.id} item={r} onOpen={() => onOpen(r.id)} shared={sharesOf(share, r.id).length > 0} />)}
        </ul>
      ) : (
        <p className="cs-empty">Everything you create is kept here, with its description and settings, until you remove it. The files themselves stay in ComfyUI&apos;s output folder.</p>
      )}
    </div>
  );
}

function Tile({ item, onOpen, shared }: { item: StudioItem; onOpen: () => void; shared?: boolean }) {
  const file = item.files.find((f) => f.kind !== 'other');
  const ref = useRef<HTMLLIElement>(null);
  const play = (on: boolean) => {
    const v = ref.current?.querySelector('video');
    if (!v) return;
    if (on) void v.play().catch(() => undefined); else { v.pause(); v.currentTime = 0.1; }
  };
  const seconds = item.shown.find((s) => s.id === 'seconds')?.value;
  return (
    <li ref={ref} className={file?.url ? 'cs-tile' : 'cs-tile is-missing'} onMouseEnter={() => play(true)} onMouseLeave={() => play(false)}>
      <button type="button" className="cs-tile-btn" aria-label={`Open ${KIND_WORD[item.kind]}: ${quote(item, 120)}`} onClick={onOpen}>
        <Media file={file} item={item} />
        {shared ? <span className="cs-tile-shared">Shared</span> : null}
        <span className="cs-tile-shade" aria-hidden />
        <span className="cs-tile-meta">
          <span className="cs-tile-prompt">{item.prompt || item.recipeName}</span>
          <span className="cs-tile-sub">
            {item.kind === 'video' ? <Film size={12} aria-hidden /> : <ImageIcon size={12} aria-hidden />}
            {seconds ? ` ${seconds} · ` : ' '}
            {item.endedAt ? relTime(item.endedAt) : ''}
          </span>
        </span>
      </button>
    </li>
  );
}

function Lightbox({ onStart, item, recipes, busy, onClose, onReuse, onRemove, onEditor, share, onShare }: { onStart: (i: StudioItem) => void; item: StudioItem; recipes: RecipeView[]; busy?: string; onClose: () => void; onReuse: (i: StudioItem) => void; onRemove?: (id: string) => Promise<unknown>; onEditor?: () => void; share?: StudioShareReport; onShare?: (runId: string, projectId: string) => Promise<unknown> }) {
  // a modal dialog in the browser's top layer: Escape closes it (its cancel event), as a click beside the card does
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open && typeof d.showModal === 'function') d.showModal();
    return () => { if (d?.open) d.close(); };
  }, []);
  const file = item.files.find((f) => f.kind !== 'other');
  const made = item.endedAt ? new Date(item.endedAt) : undefined;
  const known = recipes.some((r) => r.recipe.id === item.recipe);
  const rows: Array<[string, ReactNode]> = [
    ['Model', item.recipeName],
    ...item.shown.map((s): [string, ReactNode] => [s.label, s.value]),
    ['Made', made ? made.toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'],
    ['Took', item.seconds !== undefined ? secondsText(item.seconds) : '—'],
  ];
  return (
    <dialog className="cs-view" ref={ref} aria-label="A creation, shown large" onCancel={(e) => (e.preventDefault(), onClose())} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cs-view-card">
        <div className="cs-view-media"><Media file={file} item={item} big /></div>
        <div className="cs-view-side">
          <button type="button" className="sw-icon-btn cs-view-close" aria-label="Close" onClick={onClose}><X size={16} aria-hidden /></button>
          <span className="cs-cap">{item.kind === 'video' ? 'Video' : 'Picture'}</span>
          <p className="cs-view-prompt">{item.prompt || item.recipeName}</p>
          <dl className="cs-view-facts">
            {rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
          </dl>
          <ResultActions onStart={onStart} item={item} busy={busy} onReuse={() => (known ? onReuse(item) : undefined)} onRemove={(id) => onRemove?.(id).then(onClose) ?? Promise.resolve()} onEditor={onEditor ? () => (onClose(), onEditor()) : undefined} share={share} onShare={onShare} />
        </div>
      </div>
    </dialog>
  );
}
