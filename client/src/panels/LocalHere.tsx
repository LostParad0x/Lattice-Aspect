import { useCallback, useEffect, useRef, useState } from 'react';
import { wsApi } from '../workspaces/api';
import { sizeText } from '@shared/local-oneclick';
import { hereRows, hereSummary, type HereRow } from '@shared/local-here';
import type { CatalogReport } from '@shared/local-catalog';
import type { HardwareProfile } from '@shared/local-hardware';
import type { LibraryReport } from '@shared/local-models';
import type { ProfilesReport } from '@shared/local-profiles';
import type { LocalTeammate } from '@shared/local-team';
import type { EvidenceView } from '@shared/local-assessment-view';
import { EvidenceDrawer, EvidenceSheets } from './LocalAssessment';
import { useLocalTeam } from './LocalTeam';
import { localServersChanged, useLocalServersChanged } from '../agents/LocalServer';

/**
 * On this PC (2026-11-25; shared/local-here.ts, docs/LOCAL-MODELS.md §31). The owner, asked "Rebuild On this PC as a plain
 * list of your models and their state?": "Yes, plain list". One line saying what is on this PC and what runs, then one row
 * per downloaded model: its plain name and size, a mark and its state in words, the card and the window from its saved
 * launch profile, the local agents using it while it runs, and its actions: Start and Stop (the launch profile's own), Set
 * up (the step-by-step walk, where setting up happens), Settings (its launch profile under Advanced › Servers) and Remove
 * (its launch profile, asked first; Lattice Aspect never deletes a model file). An action that cannot be pressed says why.
 * The library's own tools (folders, the window for the estimate, download by address, the Hugging Face account) are under
 * Advanced › Models. Reading runs nothing: only the panel's existing GET routes.
 */
export function HereSection({ visible, hardware, onSetUp, onSettings, onRecommended, onFind }: { visible: boolean; hardware?: HardwareProfile; onSetUp?: () => void; onSettings?: () => void; onRecommended?: () => void; onFind?: () => void }) {
  const [library, setLibrary] = useState<LibraryReport>();
  const [profiles, setProfiles] = useState<ProfilesReport>();
  const [catalog, setCatalog] = useState<CatalogReport>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [refusal, setRefusal] = useState<string>();
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const load = useCallback(() => {
    void wsApi.localModels().then((r) => { if (live.current) setLibrary(r); }).catch((e) => { if (live.current) setError((e as Error).message); });
    void wsApi.localProfiles().then((r) => { if (live.current) setProfiles(r); }).catch((e) => { if (live.current) setError((e as Error).message); });
  }, []);
  useEffect(() => {
    if (!visible) return;
    load();
    void wsApi.localCatalog().then((c) => { if (live.current) setCatalog(c); }).catch(() => undefined);
  }, [visible, load]);
  const moving = !!profiles?.profiles.some((p) => p.state === 'starting' || p.state === 'stopping');
  useEffect(() => {
    if (!visible || !moving) return;
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [visible, moving, load]);
  // a Start or Stop anywhere else (the card, the rail, a conversation) reaches this list at once
  useLocalServersChanged(() => { if (visible) load(); });
  const { team } = useLocalTeam(visible);
  const act = (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setRefusal(undefined);
    fn().catch((e) => { if (live.current) setRefusal((e as Error).message); }).finally(() => { if (live.current) setBusy(undefined); load(); localServersChanged(); });
  };
  return (
    <HereView
      library={library}
      profiles={profiles}
      catalog={catalog}
      hardware={hardware}
      team={team}
      error={error}
      busy={busy}
      refusal={refusal}
      onStart={(id) => act(`${id}:start`, () => wsApi.localProfileAction(id, 'start'))}
      onStop={(id) => act(`${id}:stop`, () => wsApi.localProfileAction(id, 'stop'))}
      onRemoveProfile={(id) => act(`${id}:remove`, () => wsApi.deleteLocalProfile(id))}
      onSetUp={onSetUp}
      onSettings={onSettings}
      onRecommended={onRecommended}
      onFind={onFind}
    />
  );
}

export interface HereViewProps {
  library?: LibraryReport;
  profiles?: ProfilesReport;
  catalog?: CatalogReport;
  hardware?: HardwareProfile;
  team?: LocalTeammate[];
  error?: string;
  busy?: string;
  refusal?: string;
  onStart?: (profileId: string) => void;
  onStop?: (profileId: string) => void;
  onRemoveProfile?: (profileId: string) => void;
  onSetUp?: () => void;
  onSettings?: () => void;
  onRecommended?: () => void;
  onFind?: () => void;
  /** Optional pre-loaded evidence sheets by row id (for static tests). */
  evidenceByRow?: Record<string, EvidenceView>;
}

/** The list as drawn (tests render it directly). */
export function HereView(p: HereViewProps) {
  if (p.error && !p.library) return <p className="sy-bad" role="alert">{`What is on this PC could not be read: ${p.error}`}</p>;
  if (!p.library || !p.profiles) return <p className="faint" role="status">Reading what is on this PC…</p>;
  const rows = hereRows({ library: p.library, profiles: p.profiles, catalog: p.catalog ?? null, hardware: p.hardware ?? null, team: p.team ?? null });
  const sum = hereSummary(rows);
  if (!rows.length)
    return (
      <div className="lm-empty" role="status">
        <p>Nothing is on this PC yet: no model is downloaded and no server is set up.</p>
        <p className="faint tiny">
          <button type="button" className="ide-link" onClick={p.onRecommended}>Recommended</button> sets one up in one click;{' '}
          <button type="button" className="ide-link" onClick={p.onFind}>Find a model</button> looks on Hugging Face. A folder of models you already have is added under Advanced › Models.
        </p>
      </div>
    );
  return (
    <section className="here" aria-label="Models on this PC">
      <p className="here-sum" role="status">
        <b>{sum.line}</b>
      </p>
      <ul className="here-list">
        {rows.map((r) => (
          <HereItem key={r.id} r={r} {...p} />
        ))}
      </ul>
      {p.refusal ? <p className="sy-bad tiny" role="alert">{p.refusal}</p> : null}
      <p className="faint tiny here-foot">Models in the folders added under Advanced › Models, and every server under Advanced › Servers.</p>
    </section>
  );
}

function HereItem({ r, busy, onStart, onStop, onRemoveProfile, onSetUp, onSettings, evidenceByRow }: { r: HereRow } & HereViewProps) {
  const [asking, setAsking] = useState(false);
  const [evOpen, setEvOpen] = useState(false);
  const preloaded = evidenceByRow?.[r.id];
  const id = r.profile?.profile.id;
  const doing = (a: string) => !!id && busy === `${id}:${a}`;
  const meta = [r.source === 'linked' ? r.profile?.backendLabel : r.file, r.source === 'linked' ? r.path : r.bytes !== null ? sizeText(r.bytes) : undefined].filter(Boolean).join(' · ');
  const runs = [r.card, r.window ? `window ${r.window}` : undefined].filter(Boolean).join(' · ');
  return (
    <li className={`here-row here-${r.state}`} aria-label={`${r.name}: ${r.says}`}>
      <span className={`oc-status-mark here-mark here-mark-${r.signal}`} aria-hidden />
      <div className="here-main">
        <p className="here-head">
          <b className="here-name">{r.name}</b>
          <span className="here-state">{r.says}</span>
        </p>
        {meta ? <p className="faint tiny here-meta">{meta}</p> : null}
        {r.outside ? <p className="faint tiny here-outside">{`${r.outside}.`}</p> : null}
        {runs ? <p className="tiny here-runs">{`Runs ${runs}.`}</p> : null}
        {r.managed ? <p className="faint tiny here-managed">{r.managed}</p> : null}
        {r.needs ? <p className="sy-warn tiny here-needs">{r.needs}</p> : null}
        {r.users.length ? <p className="tiny here-users">{`In use by ${r.users.join(', ')}.`}</p> : null}
        {r.detail ? <p className="sy-warn tiny">{r.detail}</p> : null}
        {r.others ? <p className="faint tiny">{`${r.others} more launch ${r.others === 1 ? 'profile uses' : 'profiles use'} this file, under Advanced › Servers.`}</p> : null}
        {r.start && !r.start.ok ? <p className="faint tiny">{`Start is not available: ${r.start.why}`}</p> : null}
        {asking && id && r.remove?.ok ? (
          <p className="tiny here-ask" role="alert">
            {`${r.remove.asks} `}
            <button type="button" className="ide-link" disabled={!!busy} onClick={() => (setAsking(false), onRemoveProfile?.(id))}>
              Remove the launch profile
            </button>{' '}
            <button type="button" className="ide-link" onClick={() => setAsking(false)}>Keep it</button>
          </p>
        ) : null}
      </div>
      <div className="here-acts">
        {r.start ? (
          <button type="button" className="btn sm primary" disabled={!r.start.ok || !!busy} title={r.start.ok ? undefined : r.start.why} onClick={() => id && onStart?.(id)}>
            {doing('start') ? 'Starting…' : 'Start'}
          </button>
        ) : null}
        {r.stop ? (
          <button type="button" className="btn sm" disabled={!!busy} onClick={() => id && onStop?.(id)}>
            {doing('stop') ? 'Stopping…' : 'Stop'}
          </button>
        ) : null}
        {!r.profile ? (
          <button type="button" className="btn sm primary" onClick={onSetUp}>
            Set up
          </button>
        ) : null}
        {r.profile ? (
          <button type="button" className="ide-link" onClick={onSettings}>
            Settings
          </button>
        ) : null}
        {r.evidence ? (
          <button type="button" className="ide-link" aria-expanded={evOpen || !!preloaded} onClick={() => setEvOpen((o) => !o)}>
            Evidence
          </button>
        ) : null}
        {r.remove ? (
          <button type="button" className="ide-link" disabled={!!busy || !r.remove.ok} title={r.remove.ok ? 'Removes its launch profile, asked first' : r.remove.why} onClick={() => setAsking(true)}>
            {doing('remove') ? 'Removing…' : 'Remove'}
          </button>
        ) : (
          <button type="button" className="ide-link" disabled title="Lattice Aspect never deletes a model file: remove it yourself in Explorer.">
            Remove
          </button>
        )}
      </div>
      {r.remove && !r.remove.ok ? <p className="faint tiny here-why">{`Remove: ${r.remove.why.split(':')[0]!.toLowerCase()}.`}</p> : !r.remove ? <p className="faint tiny here-why">Remove: Lattice Aspect never deletes a model file; remove it yourself in Explorer.</p> : null}
      {preloaded ? (
        <div className="here-ev"><EvidenceSheets view={preloaded} /></div>
      ) : evOpen && r.evidence ? (
        <div className="here-ev"><EvidenceDrawer query={r.evidence} open={evOpen} onClose={() => setEvOpen(false)} /></div>
      ) : null}
    </li>
  );
}
