import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { wsApi } from '../workspaces/api';
import { TIGHT_WORDS, type HardwareProfile } from '@shared/local-hardware';
import type { DetectionReport } from '@shared/local-backends';
import type { CatalogReport } from '@shared/local-catalog';
import { installActive, type EnginesReport } from '@shared/local-engines';
import { downloadActive, setActive, type LibraryReport, type ModelFit } from '@shared/local-models';
import { buildCommand, displayCardName, type CapabilitiesReport, type DevicesReport, type LaunchProfileInput, type ProfilesReport, type ProfileView } from '@shared/local-profiles';
import type { HubLook } from '@shared/local-hub';
import { SHORT_WINDOW_WORDS, SUGGESTED_ENGINE, agentTarget, engineChoices, modelName, setupSteps, windowHow, windowLead, type ModelPick, type ServerDraft, type SetupPlan, type SetupStep, type SetupState } from '@shared/local-setup';
import { EngineRow, FolderPart } from './LocalEngines';
import { DownloadProgress, FolderForm, HubPart, choiceSize } from './LocalModelLibrary';
import { SuggestionsView, windowChip } from './LocalCatalog';
import { askCapabilities, profileStatus, windowShort, type FormPrefill } from './LaunchProfiles';
import type { LocalTab } from './LocalModels';
import { localServersChanged, useLocalServersChanged } from '../agents/LocalServer';

/**
 * Set up a local model (cockpit plan C7, 2026-11-22; docs/LOCAL-MODELS.md §19): one guided walk through the four tabs of
 * Local models, for someone who does not know them yet. It reads what is already true on this PC
 * (shared/local-setup.ts setupSteps) and shows five steps as one vertical list: the one to do now open, the done ones as
 * their one-line fact with a Show toggle, the later ones as their one sentence.
 *
 * It adds no power. Every button in it is one a tab already has, through the same call, refused the same ways (paused, the
 * page key): Read this PC, the engines folder, Check and Install of the Vulkan build (C4's own row), a library folder, a
 * catalog model's Download set, Hugging Face's Look and Download set (C3's own block), Save and Start of a launch profile,
 * Discover devices. Opening it starts nothing; the walk never presses one of them itself and never moves on by acting: a
 * step turns done when what it asks for becomes true, here or on a tab. The one read it starts by itself is the build's
 * own --help, once, when the server step's form is shown, as the profile form does when a program is chosen (C2).
 *
 * Starter models (2026-11-22): step 3 shows the catalog's suggestions for this PC (SuggestionsView, the same list as the
 * Models tab), and the line that no model is suggested only when there is none; step 4's window and MTP start from the
 * catalog's measured profile when the model is a catalog model's file, and say so.
 *
 * Its last step opens New agent with Local · Strata, the server and its model chosen; New agent starts nothing until its
 * own Start is pressed.
 */

type Busy = string | undefined;
type ReportKey = 'engines' | 'library' | 'profiles' | 'catalog';

/** The reports the walk reads beside the section's hardware and detection: the engines, the model library, the launch
 * profiles, and (while the walk is shown) the catalog. Each is a GET that reads state only. While the walk is shown, an
 * install, a download or set, and a server starting are followed as their tabs follow them. `again`: read them again
 * whenever it changes (the section passes the tab shown, so the strip stays true after work on a tab). */
export function useSetupReports(visible: boolean, walk: boolean, again?: unknown) {
  const [engines, setEngines] = useState<EnginesReport | null>();
  const [library, setLibrary] = useState<LibraryReport | null>();
  const [profiles, setProfiles] = useState<ProfilesReport | null>();
  const [catalog, setCatalog] = useState<CatalogReport | null>();
  const [errors, setErrors] = useState<Partial<Record<ReportKey, string>>>({});
  const said = useCallback((k: ReportKey, error?: unknown) => setErrors((e) => ({ ...e, [k]: error ? (error as Error).message : undefined })), []);
  const loadEngines = useCallback(() => wsApi.localEngines().then((r) => (setEngines(r), said('engines'))).catch((e) => (setEngines((x) => x ?? null), said('engines', e))), [said]);
  const loadLibrary = useCallback((fresh = false) => wsApi.localModels(fresh).then((r) => (setLibrary(r), said('library'))).catch((e) => (setLibrary((x) => x ?? null), said('library', e))), [said]);
  const loadProfiles = useCallback(() => wsApi.localProfiles().then((r) => (setProfiles(r), said('profiles'))).catch((e) => (setProfiles((x) => x ?? null), said('profiles', e))), [said]);
  const loadCatalog = useCallback(() => wsApi.localCatalog().then((r) => (setCatalog(r), said('catalog'))).catch((e) => (setCatalog((x) => x ?? null), said('catalog', e))), [said]);
  const reload = useCallback(() => void Promise.allSettled([loadEngines(), loadLibrary(), loadProfiles()]), [loadEngines, loadLibrary, loadProfiles]);
  useEffect(() => {
    if (visible) reload();
  }, [visible, reload, again]);
  useEffect(() => {
    if (visible && walk) void loadCatalog();
  }, [visible, walk, loadCatalog]);
  const installing = installActive(engines?.install);
  useEffect(() => {
    if (!visible || !walk || !installing) return;
    const t = setInterval(() => void loadEngines(), 1000);
    return () => clearInterval(t);
  }, [visible, walk, installing, loadEngines]);
  const transferring = downloadActive(library?.download) || setActive(library?.set);
  useEffect(() => {
    if (!visible || !walk || !transferring) return;
    const t = setInterval(() => {
      void wsApi
        .localModelDownload()
        .then((r) => {
          setLibrary((prev) => (prev ? { ...prev, download: r.download, set: r.set ?? prev.set } : prev));
          if (!downloadActive(r.download) && !setActive(r.set)) void loadLibrary(true);
        })
        .catch(() => undefined);
    }, 1000);
    return () => clearInterval(t);
  }, [visible, walk, transferring, loadLibrary]);
  const moving = !!profiles?.profiles.some((p) => p.state === 'starting' || p.state === 'stopping');
  useEffect(() => {
    if (!visible || !walk || !moving) return;
    const t = setInterval(() => void loadProfiles(), 1500);
    return () => clearInterval(t);
  }, [visible, walk, moving, loadProfiles]);
  // the strip's "is running" follows a Start or Stop anywhere (2026-11-23: after the card's Stop it still said running)
  useLocalServersChanged(() => { if (visible) void loadProfiles(); });
  return { engines, library, profiles, catalog, errors, reload, loadEngines, loadLibrary, loadProfiles };
}
export type SetupReports = ReturnType<typeof useSetupReports>;

// ---------------------------------------------------------------------------------------------------- the strip

/** The quiet line above the tabs: an invitation, or what is set up, with the button that opens the walk (or goes back). */
export function SetupStrip({ walk, summary, onOpen, onBack }: { walk: boolean; summary: SetupPlan['summary']; onOpen?: () => void; onBack?: () => void }) {
  return (
    <p className="ls-strip" aria-label="Set up a local model">
      <span className={summary && !walk ? (summary.running ? 'sy-ok' : undefined) : 'faint'}>
        {walk ? 'Set up a local model, step by step. Each step reads what is already true on this PC.' : summary ? `A local model is set up: ${summary.server} ${summary.running ? 'is running' : 'is not running'} ${summary.model}.` : 'New here? Set up a local model step by step.'}
      </span>
      <button type="button" className="ide-link" onClick={walk ? onBack : onOpen}>
        {walk ? 'Back to the tabs' : 'Open the steps'}
      </button>
    </p>
  );
}

// ---------------------------------------------------------------------------------------------------- the section

interface SectionProps {
  visible: boolean;
  hardware?: HardwareProfile;
  hardwareError?: string;
  detection?: DetectionReport;
  /** The detection could not be run (the walk then reads the engines report alone). */
  detectionError?: string;
  reports: SetupReports;
  /** Read this PC: the existing fresh hardware read. */
  onReadHardware?: () => Promise<unknown>;
  /** Change more settings: the full launch profile form on the Servers tab, filled with the walk's values. */
  onMoreSettings?: (prefill: FormPrefill) => void;
  /** Go to a tab (a layout action). */
  onTab?: (tab: LocalTab) => void;
}

/** The walk with its state: the owner's pick of a model, the build's own --help and device list, the Hugging Face look,
 * and the buttons, each through the call its tab makes. */
export function LocalSetupSection({ visible, hardware, hardwareError, detection, detectionError, reports, onReadHardware, onMoreSettings, onTab }: SectionProps) {
  const { engines, library, profiles, catalog } = reports;
  const [chosenModel, setChosenModel] = useState<string>();
  const [caps, setCaps] = useState<CapabilitiesReport>();
  const [found, setFound] = useState<DevicesReport>();
  const [busy, setBusy] = useState<Busy>();
  const [error, setError] = useState<{ step: SetupStep['id']; text: string }>();
  const [look, setLook] = useState<HubLook>();
  const [hubError, setHubError] = useState<string>();
  const [hubSetError, setHubSetError] = useState<string>();
  const engine = useMemo(() => engineChoices(engines, detection)[0] ?? null, [engines, detection]);
  const program = engine?.program;
  const state: SetupState = {
    hardware: hardware ?? (hardwareError ? null : undefined), ...(hardwareError ? { hardwareError } : {}), engines, detection: detection ?? (detectionError ? null : undefined), library, profiles, catalog,
    ...(chosenModel ? { chosenModel } : {}), ...(caps?.executable === program && caps?.capabilities ? { capabilities: caps.capabilities } : {}), ...(found?.executable === program && found?.devices ? { devices: found.devices } : {}),
  };
  const plan = setupSteps(state);
  // the server step's form is shown: ask the build once what it can do, as the profile form does (C2's one read per program)
  const wantsCaps = !!plan.draft && !!program;
  useEffect(() => {
    if (!visible || !wantsCaps || !program || caps?.executable === program) return;
    let live = true;
    void askCapabilities(program).then((r) => { if (live) setCaps(r); });
    return () => { live = false; };
  }, [visible, wantsCaps, program, caps?.executable]);
  const act = (key: string, step: SetupStep['id'], fn: () => Promise<unknown>, after?: () => unknown): Promise<boolean> => {
    setBusy(key);
    setError(undefined);
    return fn()
      .then(() => true)
      .catch((err) => (setError({ step, text: (err as Error).message }), false))
      .finally(() => (setBusy(undefined), void after?.()));
  };
  const lookUp = (repo: string, revision: string) => {
    setBusy('look');
    setHubError(undefined);
    wsApi
      .hubFiles(repo, revision || undefined)
      .then((r) => setLook(r))
      .catch((err) => (setLook(undefined), setHubError((err as Error).message)))
      .finally(() => setBusy(undefined));
  };
  const transfer = (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setHubSetError(undefined);
    return fn()
      .then(() => true)
      .catch((err) => (setHubSetError((err as Error).message), false))
      .finally(() => (setBusy(undefined), void reports.loadLibrary(true)));
  };
  const openAgent = (v: ProfileView) => {
    const t = agentTarget(v);
    // a layout action: New agent opens with Local · Strata, this server and its model chosen; it starts nothing
    void import('../workspaces/dock').then(({ dock }) => dock.open('new-managed', { provider: 'local', localRuntime: 'strata', localEndpoint: t.endpoint, localModel: t.model }, { another: true }));
  };
  return (
    <SetupView
      plan={plan}
      engines={engines}
      library={library}
      errors={[...Object.values(reports.errors).filter((x): x is string => !!x), ...(detectionError ? [`The model servers on this PC could not be checked: ${detectionError}`] : [])]}
      error={error}
      busy={busy}
      devices={found?.executable === program ? found : undefined}
      hub={{ look, error: hubError, setError: hubSetError }}
      onReadHardware={() => void act('hardware', 'pc', () => onReadHardware?.() ?? Promise.resolve())}
      onFolder={(p) => act('folder', 'engine', () => wsApi.setEnginesFolder(p), reports.loadEngines)}
      onCheck={(id) => void act(`check:${id}`, 'engine', () => wsApi.checkEngine(id), reports.loadEngines)}
      onInstall={(id, tag) => void act(`install:${id}`, 'engine', () => wsApi.installEngine(id, tag), reports.loadEngines)}
      onCancelInstall={() => void act('cancel', 'engine', () => wsApi.cancelEngineInstall(), reports.loadEngines)}
      onAddFolder={(p) => act('add', 'model', () => wsApi.localModelFolder({ add: p }), () => reports.loadLibrary(true))}
      onPick={setChosenModel}
      onHubLook={lookUp}
      onSetDownload={(input) => transfer('set', () => wsApi.startModelSet(input))}
      onSetCancel={() => void transfer('set-cancel', () => wsApi.cancelModelSet())}
      onCatalogDownload={(model, folder, roles) => wsApi.startCatalogSet(model, folder, roles).then(() => (void reports.loadLibrary(true), undefined)).catch((err) => (err as Error).message)}
      onDiscover={() => {
        if (!program) return;
        void act('discover', 'server', () => wsApi.localProfileDevices(program).then(setFound).catch((err) => setFound({ executable: program, problem: (err as Error).message })));
      }}
      onSave={(input) => act('save', 'server', () => wsApi.saveLocalProfile(input), reports.loadProfiles)}
      onStart={(id) => void act(`start:${id}`, 'server', () => wsApi.localProfileAction(id, 'start').finally(localServersChanged), reports.loadProfiles)}
      onMoreSettings={onMoreSettings}
      onAgent={openAgent}
      onTab={onTab}
    />
  );
}

// ---------------------------------------------------------------------------------------------------- the view

interface ViewProps {
  plan: SetupPlan;
  engines?: EnginesReport | null;
  library?: LibraryReport | null;
  /** Reports that could not be read. */
  errors?: string[];
  /** The last button's refusal, by step. */
  error?: { step: SetupStep['id']; text: string };
  busy?: Busy;
  devices?: DevicesReport;
  hub?: { look?: HubLook; error?: string; setError?: string; initialChoice?: string };
  /** Steps drawn open although done (tests; the Show toggle otherwise). */
  shown?: SetupStep['id'][];
  onReadHardware?: () => void;
  onFolder?: (path: string) => Promise<boolean>;
  onCheck?: (engine: string) => void;
  onInstall?: (engine: string, tag: string) => void;
  onCancelInstall?: () => void;
  onAddFolder?: (path: string) => Promise<boolean>;
  onPick?: (modelId: string) => void;
  onHubLook?: (repo: string, revision: string) => void;
  onSetDownload?: Parameters<typeof HubPart>[0]['onDownload'];
  onSetCancel?: () => void;
  onCatalogDownload?: (model: string, folder: string, roles: string[]) => Promise<string | undefined>;
  onDiscover?: () => void;
  onSave?: (input: LaunchProfileInput) => Promise<boolean>;
  onStart?: (id: string) => void;
  onMoreSettings?: (prefill: FormPrefill) => void;
  onAgent?: (v: ProfileView) => void;
  onTab?: (tab: LocalTab) => void;
}

const MARK: Record<SetupStep['state'], string> = { done: 'done', next: 'now', waiting: 'running', later: 'later' };

/** The walk as drawn (tests render it directly): five steps, the current one open. */
export function SetupView(props: ViewProps) {
  const { plan, errors, shown } = props;
  const [open, setOpen] = useState<SetupStep['id'][]>(shown ?? []);
  const toggle = (id: SetupStep['id']) => setOpen((o) => (o.includes(id) ? o.filter((x) => x !== id) : [...o, id]));
  return (
    <div className="ls" aria-label="Set up a local model steps">
      {errors?.map((e) => (
        <p key={e} className="sy-warn tiny" role="alert">
          {e}
        </p>
      ))}
      <ol className="ls-steps">
        {plan.steps.map((s, i) => {
          const current = plan.current === s.id;
          const showing = current || (s.state === 'done' && open.includes(s.id));
          return (
            <li key={s.id} className={`ls-step ls-${s.state}${current ? ' ls-current' : ''}`} aria-label={`Step ${i + 1}: ${s.title}, ${MARK[s.state]}`} aria-current={current ? 'step' : undefined}>
              <span className="ls-mark" aria-hidden>
                {s.state === 'done' ? <Check size={12} /> : s.state === 'waiting' ? <span className="ag-spinner sm" /> : i + 1}
              </span>
              <div className="ls-main">
                <div className="ls-head">
                  <b className="ls-title">{s.title}</b>
                  <span className={`ls-says${s.state === 'later' ? ' faint' : ''}`}>{s.says}</span>
                  {s.state === 'done' && !current ? (
                    <button type="button" className="ide-link ls-show" aria-expanded={showing} onClick={() => toggle(s.id)}>
                      {showing ? 'Hide' : 'Show'}
                    </button>
                  ) : null}
                </div>
                {showing ? <div className="ls-body">{stepBody(s, props)}</div> : null}
              </div>
            </li>
          );
        })}
      </ol>
      <p className="faint tiny">Nothing here is installed, downloaded, saved or started until you press its button, and every button is one a tab also has. A step turns done when what it asks for is true on this PC, whether it was done here or on a tab.</p>
    </div>
  );
}

function stepBody(s: SetupStep, p: ViewProps): ReactNode {
  const refusal = p.error?.step === s.id ? (
    <p className="sy-bad tiny" role="alert">
      {p.error.text}
    </p>
  ) : null;
  const body = s.id === 'pc' ? <PcBody {...p} step={s} /> : s.id === 'engine' ? <EngineBody {...p} step={s} /> : s.id === 'model' ? <ModelBody {...p} step={s} /> : s.id === 'server' ? <ServerBody {...p} step={s} /> : <AgentBody {...p} step={s} />;
  return (
    <>
      {body}
      {refusal}
    </>
  );
}

const tabLink = (p: ViewProps, tab: LocalTab, words: string) => (
  <button type="button" className="ide-link" onClick={() => p.onTab?.(tab)}>
    {words}
  </button>
);

function PcBody(p: ViewProps & { step: SetupStep }) {
  if (p.step.state === 'done')
    return (
      <>
        <p className="tiny">{p.plan.engineWhy}</p>
        <p className="faint tiny">Each card's memory, its source and the routes a backend could use are on the {tabLink(p, 'hardware', 'Hardware tab')}.</p>
      </>
    );
  if (p.step.state === 'waiting') return null;
  return (
    <p className="ls-acts">
      <button type="button" className="btn sm primary" disabled={p.busy === 'hardware'} onClick={p.onReadHardware}>
        {p.busy === 'hardware' ? 'Reading…' : 'Read this PC'}
      </button>
    </p>
  );
}

const ROCM_CUDA = 'The ROCm and CUDA builds are on the Engines tab: ROCm needs AMD\'s HIP SDK, and the CUDA build has not been run on a real PC yet.';

function EngineBody(p: ViewProps & { step: SetupStep }) {
  const { plan, engines } = p;
  if (p.step.state === 'done')
    return (
      <>
        <p className="tiny">{plan.engineWhy}</p>
        {plan.otherEngines.length ? <p className="faint tiny">Also on this PC: {plan.otherEngines.map((e) => e.label).join('; ')}.</p> : null}
        <p className="faint tiny">
          {ROCM_CUDA} {tabLink(p, 'engines', 'Open the Engines tab')}
        </p>
      </>
    );
  if (!engines) return p.step.state === 'waiting' ? null : <p className="faint tiny">The engines could not be read, so nothing can be installed from here. {tabLink(p, 'engines', 'Open the Engines tab')}</p>;
  const row = engines.engines.find((e) => e.id === SUGGESTED_ENGINE);
  const running = installActive(engines.install);
  const recorded = engines.engines.reduce((n, e) => n + e.installs.length, 0);
  return (
    <>
      <p className="tiny">{plan.engineWhy}</p>
      {engines.folder ? null : <FolderPart folder={engines.folder} recorded={recorded} running={running} busy={p.busy === 'folder'} onFolder={p.onFolder} />}
      {row ? (
        <ul className="pf-crew ls-list" aria-label="The suggested engine">
          <EngineRow e={row} folder={engines.folder} install={engines.install?.engine === row.id ? engines.install : null} running={running} busy={p.busy} onCheck={p.onCheck} onInstall={p.onInstall} onCancel={p.onCancelInstall} />
        </ul>
      ) : (
        <p className="sy-warn tiny">The catalog has no Vulkan build of llama.cpp ({SUGGESTED_ENGINE}), so the walk has none to suggest.</p>
      )}
      {engines.install && engines.install.engine !== row?.id && running ? <p className="tiny">{`An install of ${engines.install.engineName} is running on the Engines tab.`}</p> : null}
      <p className="faint tiny">
        {ROCM_CUDA} {tabLink(p, 'engines', 'Open the Engines tab')}
      </p>
    </>
  );
}

const FIT_WORD: Record<ModelFit['verdict'], string> = { 'one-card': 'Fits on one card', 'across-cards': 'Only across cards', 'part-on-processor': 'Part on the processor', 'processor-only': 'Processor only', no: 'Unlikely to fit', unknown: 'Fit not known' };

function ModelBody(p: ViewProps & { step: SetupStep }) {
  const { plan, library } = p;
  const groupId = useId();
  if (!library) return p.step.state === 'waiting' ? null : <p className="faint tiny">The model library could not be read. {tabLink(p, 'models', 'Open the Models tab')}</p>;
  const fitting = plan.models.filter((m) => m.fitsCard), other = plan.models.filter((m) => !m.fitsCard);
  const none = !library.folders.length;
  const fetchOffered = !fitting.length;
  const single = library.download && !library.download.set ? library.download : null;
  return (
    <>
      {fitting.length ? (
        <div className="lp-devs ls-picks" role="radiogroup" aria-label="Models that fit a card">
          {fitting.map((m) => (
            <ModelChoice key={m.model.id} pick={m} name={groupId} checked={plan.model?.id === m.model.id} onPick={p.onPick} />
          ))}
          <p className="lp-devs-cap faint tiny">Each fit is an estimate at an 8,192 tokens window from the file's size and header and this PC's hardware reading. The server step picks its own window.</p>
        </div>
      ) : null}
      {other.length ? <p className="faint tiny">Unlikely to fit a card: {other.map((m) => `${m.name} (${choiceSize(m.model.bytes)})`).join(', ')}.</p> : null}
      {plan.model && !fitting.some((m) => m.model.id === plan.model!.id) ? <p className="faint tiny">{`${modelName(plan.model)} is used because a launch profile already runs it.`}</p> : null}
      {fetchOffered ? (
        <>
          {none ? (
            <>
              <FolderForm first busy={p.busy === 'add'} onAdd={p.onAddFolder} />
              <p className="faint tiny">Then a model can be fetched into it here.</p>
            </>
          ) : (
            <>
              {plan.catalogModels.length ? (
                <SuggestionsView bare suggestions={{ list: plan.catalogModels, more: plan.catalogMore, read: !!plan.steps.find((x) => x.id === 'pc' && x.state === 'done') }} folders={library.folders.map((f) => f.path)} onDownload={p.onCatalogDownload} />
              ) : (
                <p className="tiny ls-honest">Lattice Aspect suggests no model yet: none has been measured on Windows for this list. A choice marked as fitting one card is a reasonable first pick.</p>
              )}
              {single && downloadActive(single) ? <DownloadProgress d={single} bare /> : null}
              <HubPart folders={library.folders} look={p.hub?.look} error={p.hub?.error} setError={p.hub?.setError} initialChoice={p.hub?.initialChoice} set={library.set ?? null} download={library.download} busy={p.busy} onLook={p.onHubLook} onDownload={p.onSetDownload} onCancel={p.onSetCancel} />
            </>
          )}
        </>
      ) : (
        <p className="faint tiny">To fetch another model, use From Hugging Face on the {tabLink(p, 'models', 'Models tab')}.</p>
      )}
    </>
  );
}

function ModelChoice({ pick: m, name, checked, onPick }: { pick: ModelPick; name: string; checked: boolean; onPick?: (id: string) => void }) {
  const f = m.model.header?.facts;
  return (
    <label className="lp-dev" title={m.fit.headline} aria-label={`Model ${m.name}`}>
      <input type="radio" name={name} checked={checked} onChange={() => onPick?.(m.model.id)} />
      <span className="lp-dev-name">{m.name}</span>
      <span className="lp-dev-mem">{f?.quantization ?? ''}</span>
      <span className="lp-dev-mem">{choiceSize(m.model.bytes)}</span>
      <span />
      <span className={`lp-dev-fit ${m.fitsCard ? 'sy-ok' : 'faint'}`}>{FIT_WORD[m.fit.verdict]}</span>
    </label>
  );
}

function ServerBody(p: ViewProps & { step: SetupStep }) {
  const { plan } = p;
  const v = plan.profile;
  if (v) return <ProfileLine v={v} busy={p.busy} onStart={p.onStart} />;
  if (!plan.draft || !plan.engine || !plan.model) return null;
  const caps = plan.draft.mtp;
  return <ShortForm key={`${plan.model.id}|${plan.engine.program}|${p.devices?.devices ? 'd' : '-'}|${caps.why}|${plan.draft.fromCatalog?.profile ?? ''}`} draft={plan.draft} engine={plan.engine.label} devices={p.devices} busy={p.busy} onDiscover={p.onDiscover} onSave={p.onSave} onMoreSettings={p.onMoreSettings} />;
}

/** A saved profile: its state in the Servers tab's words, the window it serves, a failed start's last lines, Start. */
function ProfileLine({ v, busy, onStart }: { v: ProfileView; busy?: Busy; onStart?: (id: string) => void }) {
  const st = profileStatus(v), active = v.state === 'starting' || v.state === 'running' || v.state === 'stopping';
  return (
    <div className="lc-server" role="group" aria-label={`Server ${v.profile.name}`}>
      <div className="lc-server-line">
        <span className="lc-server-cap">Server</span>
        <b>{v.profile.name}</b>
        <span className={`lc-server-state ${st.tone ?? ''}`.trim()} role="status">
          {v.state === 'starting' || v.state === 'stopping' ? <span className="ag-spinner sm" aria-hidden="true" /> : null}
          {st.text}
        </span>
        <span className="grow" />
        {v.startable && !active && v.state !== 'linked' ? (
          <button type="button" className="btn sm primary" disabled={!!busy || !v.command} onClick={() => onStart?.(v.profile.id)}>
            {busy === `start:${v.profile.id}` ? 'Starting…' : v.state === 'failed' ? 'Try again' : 'Start'}
          </button>
        ) : null}
      </div>
      {v.command ? (
        <p className="lp-cmd tiny">
          Command: <code className="sy-path">{v.command.line}</code>
        </p>
      ) : v.commandProblem ? (
        <p className="sy-warn tiny">The command cannot be built: {v.commandProblem}</p>
      ) : null}
      {v.detail ? <p className={windowShort(v) ? 'sy-warn tiny' : 'tiny'}>{v.detail}</p> : null}
      {v.servedWindow !== undefined && !windowShort(v) ? <p className="tiny">Serving a {v.servedWindow.toLocaleString('en-US')} tokens window.</p> : null}
      {v.state === 'failed' && v.lines?.length ? (
        <pre className="tiny" aria-label="Last lines of its log">
          {v.lines.join('\n')}
        </pre>
      ) : null}
      <p className="faint tiny">Its Edit, Stop and Health are on the Servers tab.</p>
    </div>
  );
}

const tokens = (n: number) => n.toLocaleString('en-US');

/** Build the launch-profile form prefill when Step 4 presses "Change more settings", carrying the window ladder and
 * needsChoice block into Profiles so More settings never drops a tight-only refusal. */
export function setupMoreSettingsPrefill(input: LaunchProfileInput, on: Pick<ServerDraft, 'windows' | 'windowNote' | 'windowNeedsChoice'>, key = Date.now()): FormPrefill {
  const options = on.windows.map((w) => ({ tokens: w.tokens, label: windowChip(w), ...(w.tight ? { tight: true as const } : {}) }));
  const needsChoice = !!on.windowNeedsChoice && input.contextTokens === undefined;
  return {
    key,
    from: 'Set up a local model',
    note: 'Filled from Set up a local model. Nothing is saved until you click Save, and nothing runs until you click Start.',
    input,
    lines: [],
    ...(options.length ? { windows: { note: on.windowNote, ...(needsChoice ? { needsChoice: true as const } : {}), options } } : {}),
  };
}

/** The server step's short form: name, port, card, window, MTP, the projector; the whole command; Save this profile and
 * Change more settings. Every value starts from the draft and can be changed; nothing is saved until Save is pressed. */
function ShortForm({ draft, engine, devices, busy, onDiscover, onSave, onMoreSettings }: { draft: ServerDraft; engine: string; devices?: DevicesReport; busy?: Busy; onDiscover?: () => void; onSave?: (input: LaunchProfileInput) => Promise<boolean>; onMoreSettings?: (prefill: FormPrefill) => void }) {
  const [name, setName] = useState(draft.name);
  const [port, setPort] = useState(String(draft.port));
  const [ctx, setCtx] = useState<number | undefined>(draft.windowNeedsChoice ? undefined : draft.contextTokens);
  const [device, setDevice] = useState(draft.devices ?? '');
  const [mtp, setMtp] = useState(draft.mtp.on);
  const input: LaunchProfileInput = (() => {
    const { devices: _d, speculative: _s, contextTokens: _c, ...rest } = draft.input;
    // the name of the card the device picked is on, saved for display only (2026-11-25), so On this PC names the card; never
    // the card tag, whose rules do not apply here
    const cardName = device ? (draft.byDevice?.[device]?.card ?? (device === draft.devices ? draft.card : undefined)) : undefined;
    return { ...rest, name: name.trim(), port: Math.floor(Number(port)) || 0, ...(ctx !== undefined ? { contextTokens: ctx } : {}), ...(device ? { devices: device } : {}), ...(cardName ? { cardName: displayCardName(cardName) } : {}), ...(mtp && draft.mtp.offered ? { speculative: { method: 'draft-mtp' } } : {}) };
  })();
  let command: string | undefined, problem: string | undefined;
  if (ctx !== undefined) {
    try { command = buildCommand({ ...input, extraArgs: [] }).line; } catch (err) { problem = (err as Error).message; }
  }
  // the windows judged on the card picked here (2026-11-23, list 3 real use: picking Vulkan0 left the list and the fit line
  // judging the R9700 the walk had picked, so 262,144 read "fits" on the 4080 where a run spilled)
  const on = (device && draft.byDevice?.[device]) || draft;
  const chosen = ctx !== undefined ? on.windows.find((w) => w.tokens === ctx) : undefined;
  const pickDevice = (id: string) => {
    setDevice(id);
    const next = (id && draft.byDevice?.[id]) || draft;
    // the window follows the card: the largest that fits it, unless the one set still fits there
    if (ctx === undefined || !next.windows.find((w) => w.tokens === ctx)?.fits) setCtx(next.windowNeedsChoice ? undefined : next.contextTokens);
  };
  return (
    <form className="lp-form ls-form" aria-label="A server for this model" onSubmit={(e) => (e.preventDefault(), void onSave?.(input))}>
      <div className="lp-sec">
        <div className="lp-grid">
          <label className="lp-field s5">
            <span className="lp-cap">Name</span>
            <input className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="lp-field s1">
            <span className="lp-cap">Port</span>
            <input className="input" type="number" min={1024} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
          </label>
          <p className="faint tiny s6">{`Engine: ${engine}. The port is the first one from the backend's default that no profile uses and no server was found on; Save checks it is free.`}</p>
          <label className="lp-field s3">
            <span className="lp-cap">Card</span>
            {devices?.devices?.length ? (
              <select className="select" value={device} onChange={(e) => pickDevice(e.target.value)}>
                <option value="">Left to the build</option>
                {devices.devices.map((d) => (
                  <option key={d.id} value={d.id}>{`${d.id} · ${d.name} · ${(d.totalMiB / 1024).toFixed(1)} GiB`}</option>
                ))}
              </select>
            ) : (
              <input className="input" value="Left to the build" disabled aria-label="Card" />
            )}
          </label>
          <div className="lp-act s3">
            <button type="button" className="btn sm" disabled={busy === 'discover'} onClick={onDiscover}>
              {busy === 'discover' ? 'Discovering…' : devices?.devices ? 'Discover devices again' : 'Discover devices'}
            </button>
          </div>
          <p className="faint tiny s6">{devices?.problem ? `The devices could not be listed: ${devices.problem}` : draft.cardNote}</p>
          <label className="lp-field s3">
            <span className="lp-cap">Window (tokens)</span>
            <select className="select" value={ctx ?? ''} onChange={(e) => setCtx(e.target.value ? Number(e.target.value) : undefined)}>
              {ctx === undefined ? <option value="" disabled>Choose a window — none fits plainly</option> : null}
              {on.windows.map((w) => (
                <option key={w.tokens} value={w.tokens}>{`${tokens(w.tokens)}${w.spilled ? ' · went over this card when measured' : w.fits ? (w.tight ? ' · tight, may spill' : ' · fits') : w.known ? ' · unlikely to fit' : ' · context not known'}${w.spilled ? '' : w.basis === 'measured' || w.basis === 'between' ? ` · ${windowHow(w)}` : w.measured ? ' · measured (catalog)' : ''}${w.short ? ' · short' : ''}`}</option>
              ))}
            </select>
          </label>
          <label className="lp-check s3">
            <span className="lp-cap">Speculative decoding</span>
            <span className="lp-check-row">
              <input type="checkbox" checked={mtp && draft.mtp.offered} disabled={!draft.mtp.offered} onChange={(e) => setMtp(e.target.checked)} /> MTP (head in the model file)
            </span>
          </label>
          {draft.fromCatalog ? <p className="tiny s6 ls-from">{`${draft.fromCatalog.note} (${draft.fromCatalog.profile}): speculative decoding starts from it, and the windows it was measured at are marked in the list. The window starts at the largest that fits the card; either can be changed here.`}</p> : null}
          <p className={`tiny s6 ${chosen?.fits && !chosen?.tight ? '' : 'sy-warn'}`.trim()}>{chosen ? (chosen.tokens === on.contextTokens ? on.windowNote : chosen.spilled ? chosen.fit.headline : `${windowLead(chosen)}: ${chosen.fit.headline}`) : on.windowNote}</p>
          {chosen?.tight && !(chosen.tokens === on.contextTokens && on.windowNote.includes('0.5 GiB error')) ? <p className="sy-warn tiny s6">{TIGHT_WORDS}</p> : null}
          {chosen?.short ? <p className="faint tiny s6">{`${tokens(chosen.tokens)} tokens is ${SHORT_WINDOW_WORDS}.`}</p> : null}
          <p className="faint tiny s6">{`${draft.mtp.why} Every layer goes on the card.`}</p>
          <p className="faint tiny s6">{draft.projectorNote}</p>
        </div>
      </div>
      <div className="lp-sec lp-end">
        {ctx === undefined ? (
          <p className="sy-warn tiny" role="status">No window is set yet: choose a window above to save this profile, or choose a smaller model.</p>
        ) : command ? (
          <p className="lp-cmd tiny">
            Command: <code className="sy-path">{command}</code>
          </p>
        ) : (
          <p className="sy-warn tiny">{problem}</p>
        )}
        <p className="faint tiny">Nothing is saved until you click Save this profile, and nothing runs until you click Start.</p>
        <div className="lp-foot">
          <button type="submit" className="btn sm primary" disabled={busy === 'save' || ctx === undefined || !command || !name.trim()}>
            {busy === 'save' ? 'Saving…' : 'Save this profile'}
          </button>
          <button type="button" className="btn sm ghost" onClick={() => onMoreSettings?.(setupMoreSettingsPrefill(input, on))}>
            Change more settings
          </button>
        </div>
      </div>
    </form>
  );
}

function AgentBody(p: ViewProps & { step: SetupStep }) {
  const v = p.plan.profile;
  if (!v || (v.state !== 'running' && v.state !== 'linked')) return null;
  return (
    <>
      <p className="ls-acts">
        <button type="button" className="btn sm primary" onClick={() => p.onAgent?.(v)}>
          Start a Local agent on this server
        </button>
      </p>
      <p className="faint tiny">{`New agent opens with Local · Strata, ${v.profile.name} and its model chosen; you write the first message and click Start there. To give it a turn in a team, open that team's Team panel, add a teammate with Local, and choose this agent as its existing conversation.`}</p>
    </>
  );
}
