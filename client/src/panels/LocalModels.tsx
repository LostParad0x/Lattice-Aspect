import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { wsApi } from '../workspaces/api';
import { relTime } from '../components/ui';
import { SOURCE_LABEL, estimateFit, fitCards, gib, type Fact, type GpuFact, type HardwareProfile } from '@shared/local-hardware';
import { pickableModels, type BackendPort, type BackendRow, type DetectedModel, type DetectionReport } from '@shared/local-backends';
import { ProfilesSection } from './LaunchProfiles';
import { ModelsSection } from './LocalModelLibrary';
import { CatalogModelsSection, CatalogProfilesSection, SuggestedSection, type LaunchPrefill } from './LocalCatalog';
import { EnginesSection } from './LocalEngines';
import { LocalSetupSection, SetupStrip, useSetupReports } from './LocalSetup';
import { OneClickSection } from './LocalOneClick';
import { HubSearchSection } from './LocalHubSearch';
import { HereSection } from './LocalHere';
import { OtherComputersSection } from './OtherComputers';
import { setupSteps } from '@shared/local-setup';
import { hereRows } from '@shared/local-here';
import type { LibraryReport } from '@shared/local-models';
import type { ProfilesReport } from '@shared/local-profiles';

/**
 * Local models (upgrade plan 4.1 and 4.2, 2026-11-10): what this PC has for running models locally. A panel of its own
 * since 2026-11-22 (LocalModelsPanel.tsx; until then a section of System): the strip and the tabs at the top, the tab's
 * content scrolling under them.
 *
 * Four tabs since cockpit plan C4 (2026-11-22), in the app's own tab control (the segmented "seg" buttons Theme Studio and
 * Teams use), in this order:
 *  - Hardware (4.1): each graphics card with its video memory and where that figure came from, integrated graphics marked
 *    and never counted, system RAM, and the acceleration routes a backend could use; every fact with its age, anything
 *    unread said as unknown. Will it fit: a model picked from a running backend's list gets the fit estimate.
 *  - Engines (C4, LocalEngines.tsx): the engines folder, each catalog engine with its installs, Check for a newer build,
 *    Install and Remove; then the backends detection found (4.2): installed or not and where, running or not and on which
 *    port, native, in WSL or in Docker, and their models; for one not installed, its one install line and link.
 *  - Models (4.3, LocalModelLibrary.tsx; C3): Suggested for this PC (starter models, 2026-11-22: the catalog's models with
 *    a profile for this PC that fit a card, LocalCatalog.tsx); the model files in the folders the user added, their fit, a
 *    download, Hugging Face sets; then the catalog's models (LocalCatalog.tsx).
 *  - Servers (4.4, LaunchProfiles.tsx; C2): launch profiles, Start and Stop (only a server a profile started, never one
 *    found running); then the catalog's profiles, a linked one (C6) as the owner's own server with its endpoint's Start
 *    and Stop, and a llama.cpp one with Use as a launch profile, which fills the launch profile form above it.
 * The tab shown is the panel's own parameter (`localTab`), so each Local models panel keeps its own.
 *
 * Set up a local model (cockpit plan C7, 2026-11-22; LocalSetup.tsx): a quiet strip above the tabs invites a newcomer to
 * a step-by-step walk through them, or says what is set up; its button shows the walk in place of the tab's content
 * (`localTab` "setup", so Start here and the palette can open on it), and Back to the tabs returns.
 *
 * Since 2026-11-24 (docs/LOCAL-MODELS.md §30) the panel is four tabs, the owner's choice over the split pane: Recommended
 * (the one-click card of 2026-11-22, LocalOneClick.tsx, opening with its state, what it is and why), Find a model (Hugging
 * Face, LocalHubSearch.tsx), On this PC (since 2026-11-25 a plain list of the downloaded models and their state,
 * LocalHere.tsx; the owner: "Yes, plain list") and Advanced (the strip and these inner tabs as they were: Hardware,
 * Engines, Models with Suggested, the library and the catalog, Servers with the launch profiles and the catalog's profiles,
 * and the walk). The top tab is chosen by placeOf.
 *
 * Read when the panel is shown (the service keeps the hardware a minute and the backends five minutes) and again on
 * Check again. Only the tab shown is drawn, and each part reads its own report when it is drawn.
 */

const VENDOR: Record<GpuFact['vendor'], string> = { nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel', other: 'other make' };
const tokens = (n: number) => n.toLocaleString('en-US');

/** Advanced's four inner tabs, and (C7) the walk, shown in place of a tab's content. */
export type LocalTab = 'hardware' | 'engines' | 'models' | 'servers' | 'setup';
export const LOCAL_TABS: ReadonlyArray<{ id: Exclude<LocalTab, 'setup'>; label: string }> = [{ id: 'hardware', label: 'Hardware' }, { id: 'engines', label: 'Engines' }, { id: 'models', label: 'Models' }, { id: 'servers', label: 'Servers' }];

/**
 * The panel's four tabs (2026-11-24, the owner, after the split pane: "I would rather this be in different tabs that you
 * select over a split pane design that doesn't actually tell you what's happening"; the four drawn in the wireframe he
 * approved): Recommended (the one-click card alone, saying what it is, its state and why), Find a model (Hugging Face, full
 * width), On this PC (the downloaded models and the saved servers), Advanced (hardware, engines, the walk and the catalog,
 * in its own inner tabs). Each has the full width; nothing sits beside something it does not control. A fifth since
 * 2026-12-22: Other computers (OtherComputers.tsx), the models on a computer the person connects over SSH.
 */
export type LocalPlace = 'recommended' | 'find' | 'here' | 'others' | 'advanced';
export const LOCAL_PLACES: ReadonlyArray<{ id: LocalPlace; label: string }> = [{ id: 'recommended', label: 'Recommended' }, { id: 'find', label: 'Find a model' }, { id: 'here', label: 'On this PC' }, { id: 'others', label: 'Other computers' }, { id: 'advanced', label: 'Advanced' }];

/**
 * The tab shown: the walk asked for (Start here's "Run a model on this PC", the palette's "Set up a local model") lands on
 * Recommended, the card, with the walk waiting under Advanced; the person's own pick (kept while the panel is open) or a tab
 * the panel was opened on next; else the default, decided once (defaultPlace), or 'reading' until it can be. Advanced's inner
 * tab, kept with the workspace, never chooses the top tab by itself.
 */
export function placeOf(place: LocalPlace | undefined, tab: LocalTab | undefined, decided: LocalPlace | undefined): LocalPlace | 'reading' {
  if (tab === 'setup' && place !== 'advanced') return 'recommended';
  if (place) return place;
  return decided ?? 'reading';
}

/**
 * The default tab, decided once the library and the launch profiles have been read (review of 2026-11-25, L1 and M1): On
 * this PC when its list (shared/local-here.ts hereRows, the same list the tab draws) has anything in it, else Recommended;
 * undefined while either is still being read. The panel keeps the first decision for its life, so a late report or a
 * removed profile never moves the person off the tab they are on.
 */
export function defaultPlace(library: LibraryReport | null | undefined, profiles: ProfilesReport | null | undefined): LocalPlace | undefined {
  if (library === undefined || profiles === undefined) return undefined;
  return hereRows({ library, profiles }).length ? 'here' : 'recommended';
}

/** A fact as words: its value and its source, or "unknown" with why. */
export function factText(f: Fact<number>, unit: (n: number) => string = gib): string {
  return f.value === null ? `unknown${f.note ? ` (${f.note})` : ''}` : `${unit(f.value)} · ${SOURCE_LABEL[f.source]}`;
}

export function LocalModelsSection({ visible, tab, onTab, place: placeParam, workspaceProject }: { visible: boolean; tab?: LocalTab; onTab?: (tab: LocalTab) => void; /** The top tab the panel was opened on (2026-11-24): the panel's `localPlace`, if any. The person's pick is kept here while the panel is open. */ place?: LocalPlace; /** The panel's project: where Add it to my team's agent starts, as in New agent (2026-11-23). */ workspaceProject?: string }) {
  const [profile, setProfile] = useState<HardwareProfile>();
  const [hardwareError, setHardwareError] = useState<string>();
  const [report, setReport] = useState<DetectionReport>();
  const [backendsError, setBackendsError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const load = useCallback((fresh: boolean) => {
    setBusy(true);
    const hw = wsApi
      .localHardware(fresh)
      .then((r) => (setProfile(r.profile), setHardwareError(undefined)))
      .catch((err) => setHardwareError((err as Error).message));
    const be = wsApi
      .checkLocalBackends(fresh)
      .then((r) => (setReport(r.report), setBackendsError(undefined)))
      .catch((err) => setBackendsError((err as Error).message));
    void Promise.allSettled([hw, be]).then(() => setBusy(false));
  }, []);
  useEffect(() => {
    if (visible) load(false);
  }, [visible, load]);
  // the tab shown: the panel's parameter when it gives one, else this section's own
  const [own, setOwn] = useState<LocalTab>('hardware');
  const shown = tab ?? own;
  const pick = (t: LocalTab) => (onTab ? onTab(t) : setOwn(t));
  // cockpit plan C6: a catalog profile's Use as a launch profile fills the launch profile form above it
  const [prefill, setPrefill] = useState<LaunchPrefill>();
  // cockpit plan C7: the walk's reports (read again on each tab, so the strip stays true), the tab to go back to
  const walk = shown === 'setup';
  const setup = useSetupReports(visible, walk, shown);
  const { reload } = setup;
  const [back, setBack] = useState<LocalTab>('hardware');
  useEffect(() => {
    if (shown !== 'setup') setBack(shown);
  }, [shown]);
  const summary = useMemo(() => setupSteps({ hardware: profile ?? (hardwareError ? null : undefined), engines: setup.engines, detection: report ?? (backendsError ? null : undefined), library: setup.library, profiles: setup.profiles }).summary, [profile, hardwareError, report, backendsError, setup.engines, setup.library, setup.profiles]);
  const readHardware = () => wsApi.localHardware(true).then((r) => (setProfile(r.profile), setHardwareError(undefined)));
  // the four tabs (2026-11-24): the person's pick while the panel is open, else the tab it was opened on, else the default,
  // decided once when the library and the profiles have been read (L1); placeOf decides
  const [ownPlace, setOwnPlace] = useState<LocalPlace>();
  const [decided, setDecided] = useState<LocalPlace>();
  const firstDefault = defaultPlace(setup.library, setup.profiles);
  useEffect(() => {
    if (!decided && firstDefault) setDecided(firstDefault);
  }, [decided, firstDefault]);
  const place = placeOf(ownPlace ?? placeParam, shown, decided ?? firstDefault);
  // a move off the walk to another top tab leaves the walk too (its Back to the tabs is under Advanced)
  const go = (p: LocalPlace) => { setOwnPlace(p); if (shown === 'setup' && p !== 'advanced') pick(back); };  // Find a model's Download and set up makes the card read again
  const [bump, setBump] = useState(0);
  // Advanced on one of its own inner tabs (or the walk): On this PC's Set up and Settings open these
  const advancedOn = (t: LocalTab) => { setOwnPlace('advanced'); pick(t); };
  // Advanced stays in place while another tab is shown (an unsaved launch profile form survives, review L2); its reads and
  // timers run only while it is shown
  const advVisible = visible && place === 'advanced';
  return (
    <LocalModelsView
      place={place}
      onPlace={go}
      recommended={<OneClickSection onReadHardware={readHardware} visible={visible && place === 'recommended'} framed onFind={() => go('find')} again={`${profile?.at ?? ''}|${report?.at ?? ''}|${place}|${setup.profiles?.profiles.length ?? ''}|${bump}`} reading={!profile && !hardwareError} readError={hardwareError} workspaceProject={workspaceProject} />}
      find={<HubSearchSection visible={visible && place === 'find'} hardware={profile} onSetUp={() => (setBump((n) => n + 1), go('recommended'))} onToken={() => advancedOn('models')} />}
      here={<HereSection visible={visible && place === 'here'} hardware={profile} onSetUp={() => advancedOn('setup')} onSettings={() => advancedOn('servers')} onRecommended={() => go('recommended')} onFind={() => go('find')} />}
      others={<OtherComputersSection visible={visible && place === 'others'} />}
      tab={shown}
      onTab={pick}
      profile={profile}
      hardwareError={hardwareError}
      report={report}
      backendsError={backendsError}
      busy={busy}
      onCheck={() => (load(true), reload())}
      strip={<SetupStrip walk={walk} summary={summary} onOpen={() => pick('setup')} onBack={() => pick(back)} />}
      setup={walk ? <LocalSetupSection visible={advVisible} hardware={profile} hardwareError={hardwareError} detection={report} detectionError={backendsError} reports={setup} onReadHardware={readHardware} onMoreSettings={(p) => (setPrefill(p), pick('servers'))} onTab={pick} /> : null}
      engines={<EnginesSection visible={advVisible} />}
      // Advanced › Models, as it was before the tabs (2026-11-25, back from On this PC): Suggested for this PC, the model
      // library (folders, the window for the estimate, download by address, the Hugging Face account, how the fit was worked
      // out), then the catalog's models
      models={
        <>
          <SuggestedSection visible={advVisible} hardware={profile} />
          <ModelsSection visible={advVisible} hardware={profile} />
          <CatalogModelsSection visible={advVisible} hardwareAt={profile?.at} />
        </>
      }
      // Advanced › Servers, as it was: the launch profiles (each model's settings), then the catalog's profiles
      profiles={
        <>
          <ProfilesSection visible={advVisible} detection={report} hardware={profile} prefill={prefill} workspaceProject={workspaceProject} />
          <CatalogProfilesSection visible={advVisible} hardwareAt={profile?.at} hardware={profile} onUse={setPrefill} />
        </>
      }
    />
  );
}

/**
 * The panel as drawn (tests render it directly): the strip and the tab control at the top, then only the tab shown (or
 * the walk), scrolling by itself under them, with the readings' line and Check again at its end. With the four tabs
 * (recommended given, 2026-11-24), one tab control at the top and only the tab picked under it; all of that is Advanced.
 */
export function LocalModelsView({ tab = 'hardware', onTab, profile, hardwareError, report, backendsError, busy, onCheck, initialPick, engines, models, profiles, strip, setup, place = 'recommended', onPlace, recommended, find, here, others }: { tab?: LocalTab; onTab?: (tab: LocalTab) => void; profile?: HardwareProfile; hardwareError?: string; report?: DetectionReport; backendsError?: string; busy?: boolean; onCheck?: () => void; initialPick?: string; engines?: ReactNode; models?: ReactNode; profiles?: ReactNode; /** C7: the strip above the tabs, and the walk shown in place of a tab's content. */ strip?: ReactNode; setup?: ReactNode; /** The four tabs (2026-11-24): with `recommended` given, Recommended · Find a model · On this PC · Advanced, the rest under Advanced. Absent, Advanced's content is drawn alone, as before. */ place?: LocalPlace | 'reading'; onPlace?: (place: LocalPlace) => void; recommended?: ReactNode; find?: ReactNode; here?: ReactNode; others?: ReactNode }) {
  const ids = useId();
  const head = (
    <header className="lm-head">
      {strip}
      <div className="seg small lm-tabs" role="tablist" aria-label="Local models tabs">
        {LOCAL_TABS.map((t) => (
          <button key={t.id} type="button" role="tab" id={`${ids}-${t.id}`} aria-selected={tab === t.id} aria-pressed={tab === t.id} onClick={() => onTab?.(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
    </header>
  );
  const content = (
    <>
      {tab === 'setup' ? <div className="lm-tab" aria-label="Set up a local model">{setup}</div> : null}
      <div role="tabpanel" aria-labelledby={`${ids}-${tab}`} className="lm-tab" hidden={tab === 'setup'}>
        {tab === 'hardware' ? (
          <>
            <HardwareView profile={profile} error={hardwareError} />
            {report ? <FitView report={report} profile={profile} initialPick={initialPick} /> : backendsError ? null : <p className="faint tiny">Will it fit? waits for the check of the model servers on this PC.</p>}
          </>
        ) : null}
        {tab === 'engines' ? (
          <>
            {engines}
            <div className="sy-na" aria-label="Model servers on this PC">
              <h4>Model servers on this PC</h4>
              <BackendsView report={report} error={backendsError} />
            </div>
          </>
        ) : null}
        {tab === 'models' ? models : null}
        {tab === 'servers' ? profiles : null}
      </div>
      <p className="faint tiny lm-foot">
        {profile ? <span title={new Date(profile.at).toLocaleString()}>Hardware read {relTime(profile.at)}, kept a minute. </span> : null}
        {report ? <span title={new Date(report.at).toLocaleString()}>Backends checked {relTime(report.at)}, kept five minutes. </span> : null}
        <button type="button" className="ide-link" disabled={busy} onClick={onCheck}>
          {busy ? 'Checking…' : 'Check again'}
        </button>
      </p>
    </>
  );
  if (!recommended)
    return (
      <section className="lm" aria-label="Local models">
        {head}
        <div className="tl-scroll lm-body" tabIndex={0} aria-label="Local models content">
          {content}
        </div>
      </section>
    );
  // the four tabs (2026-11-24): one tab control at the top, each tab's content alone at the full width under it
  return (
    <section className="lm lm-places" aria-label="Local models">
      <header className="lm-head lm-top">
        <div className="seg lm-place-tabs" role="tablist" aria-label="Local models">
          {LOCAL_PLACES.map((t) => (
            <button key={t.id} type="button" role="tab" id={`${ids}-p-${t.id}`} aria-selected={place === t.id} aria-pressed={place === t.id} onClick={() => onPlace?.(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
      </header>
      <PlaceBody place={place} labelledBy={place === 'reading' ? undefined : `${ids}-p-${place}`}>
        {/* still deciding which tab to open on (L1): nothing jumps, nothing is read twice */}
        {place === 'reading' ? <p className="faint lm-reading" role="status">Reading what is on this PC…</p> : null}
        {/* Recommended and Find a model stay in place while another tab is shown (hidden, reading nothing), so the card's
            picks, the search, its filters and card, and an open model page are as they were on the way back (L2) */}
        <div className="lm-place lm-place-rec" hidden={place !== 'recommended'}>{recommended}</div>
        <div className="lm-place lm-place-find" hidden={place !== 'find'}>{find}</div>
        {place === 'here' ? <div className="lm-place lm-place-here">{here}</div> : null}
        {place === 'others' ? <div className="lm-place lm-place-others">{others}</div> : null}
        <div className="lm-adv" hidden={place !== 'advanced'}>
          {head}
          {content}
        </div>
      </PlaceBody>
    </section>
  );
}

/** The tabs' one scrolling body, keeping each tab's own scroll position while the panel is open (L5): leaving a tab notes
 * where it was, coming back puts it there again. */
function PlaceBody({ place, labelledBy, children }: { place: LocalPlace | 'reading'; labelledBy?: string; children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null);
  const saved = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const el = body.current;
    if (el) el.scrollTop = saved.current.get(place) ?? 0;
  }, [place]);
  return (
    <div ref={body} className="tl-scroll lm-body" tabIndex={0} role="tabpanel" aria-labelledby={labelledBy} aria-label="Local models content" onScroll={(e) => saved.current.set(place, e.currentTarget.scrollTop)}>
      {children}
    </div>
  );
}

export function HardwareView({ profile, error }: { profile?: HardwareProfile; error?: string }) {
  if (error) return <p className="sy-bad" role="alert">The hardware could not be read: {error}</p>;
  if (!profile) return <p className="faint">Reading this PC's hardware…</p>;
  return (
    <>
      {profile.gpus.length ? (
        <ul className="pf-crew" aria-label="Graphics cards">
          {profile.gpus.map((g) => (
            <li key={g.id} className="pf-member">
              <div className="pf-member-head">
                <b>{g.name}</b>
                <span className="grow" />
                <span className={g.integrated.value ? 'faint' : undefined} title={g.integrated.note ?? SOURCE_LABEL[g.integrated.source]}>
                  {g.integrated.value === true ? 'integrated graphics, not counted' : g.integrated.value === false ? `${VENDOR[g.vendor]} card` : `${VENDOR[g.vendor]}, integrated or not unknown`}
                </span>
              </div>
              <dl className="sy-dl">
                <dt>Video memory</dt>
                <dd title={g.dedicatedTotalBytes.note}>{factText(g.dedicatedTotalBytes)}</dd>
                <dt>Free</dt>
                <dd title={g.dedicatedFreeBytes.note}>{g.integrated.value === true ? 'shared with system RAM' : factText(g.dedicatedFreeBytes)}</dd>
                {g.driver ? (
                  <>
                    <dt>Driver</dt>
                    <dd>{g.driver}</dd>
                  </>
                ) : null}
              </dl>
            </li>
          ))}
        </ul>
      ) : null}
      <dl className="sy-dl" aria-label="System memory">
        <dt>System RAM</dt>
        <dd>
          {profile.memory.freeBytes.value !== null && profile.memory.totalBytes.value !== null ? `${gib(profile.memory.freeBytes.value)} free of ${gib(profile.memory.totalBytes.value)} · ${SOURCE_LABEL[profile.memory.totalBytes.source]}` : 'unknown'}
        </dd>
        <dt>Routes</dt>
        <dd>
          {profile.routes.map((r) => (
            <span key={r.name}>
              <span className={`sw-badge${r.state === 'available' ? ' sy-ok' : ''}`} title={r.evidence}>
                {r.name} {r.state === 'available' ? 'available' : r.state === 'not-found' ? 'not found' : 'unknown'}
              </span>{' '}
            </span>
          ))}
        </dd>
      </dl>
      {profile.notes.map((n) => (
        <p key={n} className="faint tiny">{n}</p>
      ))}
      {profile.left.length ? <p className="faint tiny">Not counted: {profile.left.map((l) => `${l.name} (${l.why})`).join('; ')}.</p> : null}
      <details className="faint tiny">
        <summary>How this was read</summary>
        <ul>
          {profile.sources.map((s) => (
            <li key={s.name}>
              {s.name}: {s.state === 'read' ? 'read' : s.state === 'absent' ? 'not present' : s.state === 'timed-out' ? 'did not finish in time' : s.state === 'skipped' ? 'skipped' : 'failed'}
              {s.detail ? ` (${s.detail})` : ''}
            </li>
          ))}
        </ul>
        <p>A runtime being present does not prove a backend runs on a card; only the backend's own device list does. A backend's own "free" figure is never used.</p>
      </details>
    </>
  );
}

/** A backend's state in a few words. */
export function backendStatus(b: BackendRow): { text: string; tone?: 'sy-ok' | 'faint' } {
  if (b.ports.length) return { text: `running on ${b.ports.map((p) => `${p.host}:${p.port}`).join(', ')}`, tone: 'sy-ok' };
  if (b.running) return { text: 'running, but no port it uses answered', tone: undefined };
  if (b.installed === true) return { text: 'installed, not running', tone: 'faint' };
  if (b.installed === false) return { text: 'not installed', tone: 'faint' };
  return { text: b.kind === 'openai' ? 'none answering' : 'not found here', tone: 'faint' };
}

const ORIGIN: Record<BackendPort['origin'], string> = { native: 'Runs natively', wsl: 'Runs in WSL', docker: 'Runs in Docker', unknown: 'Where it runs is unknown' };

export function modelText(m: DetectedModel): string {
  return [m.id, m.sizeBytes ? gib(m.sizeBytes) : undefined, m.quantization, m.contextServed ? `${tokens(m.contextServed)} tokens served` : m.contextMax ? `up to ${tokens(m.contextMax)} tokens` : undefined, m.loaded ? 'loaded' : undefined, m.remote ? 'hosted elsewhere, not offered' : undefined]
    .filter(Boolean)
    .join(' · ');
}

export function BackendsView({ report, error }: { report?: DetectionReport; error?: string }) {
  if (error) return <p className="sy-bad" role="alert">The backends could not be checked: {error}</p>;
  if (!report) return <p className="faint">Checking for local model servers…</p>;
  return (
    <>
      <ul className="pf-crew" aria-label="Backends">
        {report.backends.map((b) => {
          const status = backendStatus(b), linked = b.ports.some((p) => p.origin === 'wsl' || p.origin === 'docker');
          return (
            <li key={b.kind} className="pf-member">
              <div className="pf-member-head">
                <b>{b.label}</b>
                <span className="grow" />
                <span className={status.tone}>{status.text}</span>
              </div>
              <dl className="sy-dl">
                {b.where.length ? (
                  <>
                    <dt>Where</dt>
                    <dd className="sy-path" title={b.where.join('\n')}>{b.where.join('; ')}</dd>
                  </>
                ) : null}
                {b.processes.length ? (
                  <>
                    <dt>Process</dt>
                    <dd>{b.processes.map((p) => `${p.name} (PID ${p.pid})`).join(', ')}</dd>
                  </>
                ) : null}
                {b.ports.map((p) => (
                  <PortRows key={`${p.host}:${p.port}`} port={p} />
                ))}
              </dl>
              {linked ? <p className="faint tiny">Linked: Lattice Aspect uses it and shows its state; it never starts, stops, changes or replaces it.</p> : null}
              {!b.running && b.installed !== true ? (
                <p className="faint tiny">
                  {b.install.line}
                  {b.install.url ? (
                    <>
                      {' '}
                      <a href={b.install.url} target="_blank" rel="noreferrer">
                        {b.install.url.replace(/^https:\/\//, '')}
                      </a>
                    </>
                  ) : null}
                </p>
              ) : null}
              {b.note ? <p className="faint tiny">{b.note}</p> : null}
            </li>
          );
        })}
      </ul>
      {report.configured.length ? <p className="faint tiny">Servers you added: {report.configured.map((c) => `${c.label} at ${c.host} (${c.answering ? 'answers, but not as a model server' : 'not answering'})`).join('; ')}.</p> : null}
      <p className="faint tiny">
        WSL: {report.wsl.present ? report.wsl.distros.map((d) => `${d.name} ${d.state.toLowerCase()}${d.isDefault ? ' (default)' : ''}`).join(', ') : report.wsl.note ?? 'not present'}. Docker: {report.docker.containers.length ? report.docker.containers.map((c) => `${c.name} (${c.state})`).join(', ') : report.docker.note ?? (report.docker.present ? 'no containers running' : 'not present')}.
      </p>
      {report.notes.map((n) => (
        <p key={n} className="faint tiny">{n}</p>
      ))}
    </>
  );
}

function PortRows({ port: p }: { port: BackendPort }) {
  return (
    <>
      <dt>{`${p.host}:${p.port}`}</dt>
      <dd>
        {ORIGIN[p.origin]}
        {p.originDetail ? `: ${p.originDetail}` : ''}
        {p.endpoint ? `. Configured as ${p.endpoint.label}` : ''}
        {p.asksForKey ? '. Asks for its key' : ''}
        {p.reachableFromNetwork ? <span className="sy-warn">. It also listens on every address, so other machines on the network may reach it</span> : null}
      </dd>
      <dt>Models</dt>
      <dd>{p.models.length ? p.models.map((m) => <div key={m.id}>{modelText(m)}</div>) : (p.modelsError ?? 'none listed')}</dd>
    </>
  );
}

const VERDICT_TONE: Record<string, string | undefined> = { fits: 'sy-ok', split: 'sy-ok', 'weights-fit': undefined, no: 'sy-warn', unknown: 'faint' };

/** Will it fit: a model from a running backend's list, a window, and the estimate with its arithmetic. */
export function FitView({ report, profile, initialPick }: { report: DetectionReport; profile?: HardwareProfile; initialPick?: string }) {
  const options = useMemo(() => pickableModels(report), [report]);
  const [key, setKey] = useState<string | undefined>(initialPick);
  const picked = options.find((o) => o.key === key) ?? options[0];
  const [ctx, setCtx] = useState<number | undefined>(undefined);
  const contextTokens = ctx ?? picked?.model.contextServed ?? 8192;
  const answer = useMemo(() => (picked ? estimateFit({ fileBytes: picked.model.sizeBytes ?? null, parameters: picked.model.parameters ?? null, quantization: picked.model.quantization ?? null, contextTokens, systemFreeBytes: profile?.memory.freeBytes.value ?? null }, profile ? fitCards(profile) : []) : undefined), [picked, contextTokens, profile]);
  return (
    <div className="sy-na" aria-label="Will it fit">
      <h4>Will it fit?</h4>
      {!picked ? (
        <p className="faint tiny">Pick a model from a running backend's list. None is running now, so there is nothing to pick.</p>
      ) : (
        <>
          <p>
            <select className="select sm" value={picked.key} aria-label="Model" onChange={(e) => (setKey(e.target.value), setCtx(undefined))}>
              {options.map((o) => (
                <option key={o.key} value={o.key}>
                  {`${o.model.id} · ${o.backend} on ${o.host}${o.model.sizeBytes ? ` · ${gib(o.model.sizeBytes)}` : ''}`}
                </option>
              ))}
            </select>{' '}
            <label>
              Window{' '}
              <input className="input" type="number" min={512} max={4194304} step={1024} value={contextTokens} aria-label="Context window in tokens" onChange={(e) => setCtx(Math.max(0, Math.floor(Number(e.target.value) || 0)))} />
            </label>{' '}
            tokens
          </p>
          {!profile ? <p className="faint tiny">The hardware has not been read yet, so there is no card to fit it on.</p> : null}
          {answer ? (
            <>
              <p className={VERDICT_TONE[answer.verdict]} role="status">
                {answer.headline}
              </p>
              <ul>
                {answer.lines.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
              <details className="faint tiny">
                <summary>What cannot be known without loading it</summary>
                <ul>
                  {answer.cannotKnow.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              </details>
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
