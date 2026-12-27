import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { wsApi } from '../workspaces/api';
import { relTime } from '../components/ui';
import { KV_BYTES, TIGHT_WORDS, estimateFit, fitCards, type FitAnswer, type HardwareProfile } from '@shared/local-hardware';
import type { BackendKind, DetectionReport } from '@shared/local-backends';
import { cardProblem } from '@shared/local-cards';
import { SPEC_LABELS, aliasFor, buildCommand, capabilityReasons, type CapabilitiesReport, type DevicesReport, type LaunchProfile, type LaunchProfileInput, type ProfileBackend, type ProfileView, type ProfilesReport } from '@shared/local-profiles';
import type { LocalTeammate } from '@shared/local-team';
import { AddToTeam, useLocalTeam } from './LocalTeam';
import { localServersChanged, useLocalServersChanged } from '../agents/LocalServer';
import { LocalAiComputeSection } from './compute/LocalAiComputeSection';

/**
 * Local models › Profiles (upgrade plan 4.4, 2026-11-10): launch profiles for local model servers. Each row has
 * its state (stopped, starting, running since, failed with its log's last lines, linked), Start and Stop where they
 * apply, Health, and the full command before anything runs. A profile whose model would not fit by this PC's hardware
 * says so plainly and can still be started. The form picks the backend, its program and the model from what detection
 * found. Linked-only backends have no Start or Stop: their profile only points at an address.
 *
 * Server settings in depth (cockpit plan C2, 2026-11-21): a llama.cpp profile's form groups its settings under Model,
 * Memory, Speculative decoding, Throughput and Devices. Once a program is chosen the page asks that build once what it
 * can do (its own --help, through the service) and disables what it cannot, each with the reason; until then every field
 * is offered. Discover devices lists what the build reports. A running server's row shows the window it serves.
 *
 * The form's layout (2026-11-22): one column of sections at most 1,100 px wide (the basics, Model, Memory, Speculative
 * decoding, Throughput, Devices, Advanced, then the command and the buttons), each a group named by its heading, its
 * fields in a grid of six even columns (styles/tools.css, "lp-"): short numbers take one, selects two, paths the whole
 * width, so nothing moves when a device list or a reason line appears.
 */

type Action = 'start' | 'stop' | 'health';
const WINDOW_FOR_FIT = 4096;

/** C6: a launch profile form filled from a catalog profile (LocalCatalog.tsx launchPrefill); key changes on each press.
 * note (C7): the line at the top when it was filled from somewhere else than the catalog (Set up a local model). */
/** windows (2026-11-22): how the starting window was chosen, and the windows offered with it, each with its words;
 * pressing one sets the window field. */
export interface FormPrefill { key: number; from: string; input: Partial<LaunchProfile>; lines: string[]; note?: string; windows?: { note: string; needsChoice?: true; options: Array<{ tokens: number; label: string; tight?: true }> } }

export function ProfilesSection({ visible, detection, hardware, prefill, workspaceProject }: { visible: boolean; detection?: DetectionReport; hardware?: HardwareProfile; prefill?: FormPrefill; workspaceProject?: string }) {
  const [report, setReport] = useState<ProfilesReport>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const load = useCallback(() => wsApi.localProfiles().then((r) => (setReport(r), setError(undefined))).catch((err) => setError((err as Error).message)), []);
  useEffect(() => {
    if (visible) void load();
  }, [visible, load]);
  const moving = !!report?.profiles.some((p) => p.state === 'starting' || p.state === 'stopping');
  useEffect(() => {
    if (!visible || !moving) return;
    const t = setInterval(() => void load(), 1500);
    return () => clearInterval(t);
  }, [visible, moving, load]);
  // a Start or Stop on the one-press card, the rail or a conversation reaches this list at once (2026-11-23)
  useLocalServersChanged(() => { if (visible) void load(); });
  const { team, load: loadTeam } = useLocalTeam(visible);
  const act = (id: string, action: Action) => {
    setBusy(`${id}:${action}`);
    setActionError(undefined);
    wsApi
      .localProfileAction(id, action)
      .catch((err) => setActionError((err as Error).message))
      .finally(() => (setBusy(undefined), void load(), action === 'health' ? undefined : localServersChanged()));
  };
  const save = async (input: LaunchProfileInput, id?: string) => {
    await wsApi.saveLocalProfile(input, id);
    await load();
  };
  const remove = (id: string) => {
    setActionError(undefined);
    wsApi
      .deleteLocalProfile(id)
      .catch((err) => setActionError((err as Error).message))
      .finally(() => void load());
  };
  return (
    <>
      <ProfilesView report={report} error={error} actionError={actionError} busy={busy} detection={detection} hardware={hardware} prefill={prefill} onAction={act} onSave={save} onRemove={remove} team={team} workspaceProject={workspaceProject} onAdded={() => void loadTeam()} />
      <LocalAiComputeSection visible={visible} profiles={report?.profiles} />
    </>
  );
}

/** A profile's state in a few words. */
export function profileStatus(v: ProfileView): { text: string; tone?: 'sy-ok' | 'sy-bad' | 'faint' } {
  const at = v.since ? new Date(v.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
  if (v.state === 'running') return { text: `running since ${at}${v.pid ? ` (PID ${v.pid})` : ''}`, tone: 'sy-ok' };
  if (v.state === 'starting') return { text: `starting, ${relTime(v.since)}${v.pid ? ` (PID ${v.pid})` : ''}` };
  if (v.state === 'stopping') return { text: 'stopping' };
  if (v.state === 'failed') return { text: 'failed', tone: 'sy-bad' };
  if (v.state === 'linked') return { text: 'linked: answering, not started by Lattice Aspect', tone: 'sy-ok' };
  return { text: v.startable ? 'stopped' : 'linked only, not answering at its last check', tone: 'faint' };
}

/** The fit estimate for a profile's model, when its size is known (the file's for llama.cpp, detection's for Ollama). */
export function profileFit(v: ProfileView, hardware?: HardwareProfile, detection?: DetectionReport): FitAnswer | undefined {
  if (!hardware) return undefined;
  const p = v.profile;
  let bytes = v.modelBytes;
  if (!bytes && p.backend === 'ollama') bytes = detection?.backends.find((b) => b.kind === 'ollama')?.ports.flatMap((x) => x.models).find((m) => m.id === p.model)?.sizeBytes;
  if (!bytes) return undefined;
  return estimateFit({ fileBytes: bytes, contextTokens: p.contextTokens ?? WINDOW_FOR_FIT, systemFreeBytes: hardware.memory.freeBytes.value, ...(p.kvCacheType ? { kvCacheType: p.kvCacheType } : {}) }, fitCards(hardware));
}

/** C2: a running server serves a smaller window than its profile is set up for (the service puts the sentence in detail). */
export const windowShort = (v: ProfileView) => v.servedWindow !== undefined && !!v.profile.contextTokens && v.servedWindow < v.profile.contextTokens;

export function ProfilesView({ report, error, actionError, busy, detection, hardware, prefill, onAction, onSave, onRemove, team, workspaceProject, onAdded }: { report?: ProfilesReport; error?: string; actionError?: string; busy?: string; detection?: DetectionReport; hardware?: HardwareProfile; prefill?: FormPrefill; onAction?: (id: string, a: Action) => void; onSave?: (input: LaunchProfileInput, id?: string) => Promise<void>; onRemove?: (id: string) => void; /** 2026-11-23: a running profile's Add it to my team. */ team?: LocalTeammate[]; workspaceProject?: string; onAdded?: (t: LocalTeammate) => void }) {
  const [own, setEditing] = useState<string>();
  // C6: a catalog profile's Use as a launch profile opens the form for a new profile, filled; closing it ends that prefill
  const [closed, setClosed] = useState<number>();
  const fromCatalog = prefill && prefill.key !== closed ? prefill : undefined;
  const editing = own ?? (fromCatalog ? 'catalog' : undefined);
  const close = () => (setEditing(undefined), setClosed(prefill?.key));
  const pressed = prefill?.key;
  useEffect(() => {
    if (pressed !== undefined) setEditing(undefined);
  }, [pressed]);
  if (error) return <p className="sy-bad" role="alert">The launch profiles could not be read: {error}</p>;
  if (!report) return <p className="faint">Reading the launch profiles…</p>;
  return (
    <div className="sy-na" aria-label="Profiles">
      <h4>Profiles</h4>
      {actionError ? <p className="sy-bad" role="alert">{actionError}</p> : null}
      {report.profiles.length ? (
        <ul className="pf-crew" aria-label="Launch profiles">
          {report.profiles.map((v) => (
            <ProfileRow key={v.profile.id} v={v} busy={busy} fit={profileFit(v, hardware, detection)} onAction={onAction} onEdit={() => setEditing(v.profile.id)} onRemove={onRemove} team={team} workspaceProject={workspaceProject} onAdded={onAdded} />
          ))}
        </ul>
      ) : (
        <p className="faint tiny">No launch profile yet. A profile starts a llama.cpp server or Ollama on this PC with the settings you choose, or points at a server you run yourself.</p>
      )}
      {report.problems?.map((p) => (
        <p key={p} className="sy-warn tiny">{p}</p>
      ))}
      {editing ? (
        <ProfileForm key={editing === 'catalog' ? `catalog-${fromCatalog?.key}` : editing} backends={report.backends} detection={detection} initial={report.profiles.find((v) => v.profile.id === editing)} prefill={editing === 'catalog' ? fromCatalog : undefined} onSave={async (input) => (await onSave?.(input, editing === 'new' || editing === 'catalog' ? undefined : editing), close())} onCancel={close} />
      ) : (
        <p>
          <button type="button" className="ide-link" onClick={() => setEditing('new')}>
            Add a profile
          </button>
        </p>
      )}
      <p className="faint tiny">Start runs the command shown, directly, with no shell. Stop ends only a server Lattice Aspect started; a server it finds already running (in WSL, in Docker or started by you) is linked and never stopped. When the app quits it stops the servers it started, unless a profile says to leave its server running.</p>
    </div>
  );
}

function ProfileRow({ v, busy, fit, onAction, onEdit, onRemove, team, workspaceProject, onAdded }: { v: ProfileView; busy?: string; fit?: FitAnswer; onAction?: (id: string, a: Action) => void; onEdit: () => void; onRemove?: (id: string) => void; team?: LocalTeammate[]; workspaceProject?: string; onAdded?: (t: LocalTeammate) => void }) {
  const p = v.profile, status = profileStatus(v), id = p.id, active = v.state === 'starting' || v.state === 'running' || v.state === 'stopping';
  const doing = (a: Action) => busy === `${id}:${a}`;
  return (
    <li className="pf-member" aria-label={`Profile ${p.name}`}>
      <div className="pf-member-head">
        <b>{p.name}</b>
        <span className="faint">
          {' '}
          · {v.backendLabel} · 127.0.0.1:{p.port}
          {p.card ? ` · on the ${p.card}` : ''}
        </span>
        <span className="grow" />
        <span className={status.tone} role="status">
          {status.text}
        </span>
      </div>
      {v.command ? (
        <p className="tiny">
          Command: <code className="sy-path">{v.command.line}</code>
        </p>
      ) : v.commandProblem ? (
        <p className="sy-warn tiny">The command cannot be built: {v.commandProblem}</p>
      ) : (
        <p className="faint tiny">Linked only: Lattice Aspect does not start or stop {v.backendLabel}; this profile points at 127.0.0.1:{p.port}.</p>
      )}
      {v.detail ? <p className={windowShort(v) ? 'sy-warn tiny' : 'tiny'} role={windowShort(v) ? 'note' : undefined}>{v.detail}</p> : null}
      {v.servedWindow !== undefined && !windowShort(v) ? <p className="tiny">Serving a {v.servedWindow.toLocaleString('en-US')} tokens window.</p> : null}
      {v.vision ? <p className="faint tiny">Image input is on.</p> : null}
      {v.state === 'failed' && v.lines?.length ? (
        <pre className="tiny" aria-label="Last lines of its log">
          {v.lines.join('\n')}
        </pre>
      ) : null}
      {v.endpointId ? (
        <p className="tiny lt-row">
          <span className="sy-ok">Local agents can use it now, as {p.name}.</span> <AddToTeam endpoint={v.endpointId} name={p.name} team={team} look="quiet" workspaceProject={workspaceProject} onAdded={onAdded} />
        </p>
      ) : null}
      {fit && fit.verdict === 'no' ? (
        <p className="sy-warn tiny" role="note">
          By this PC's hardware the model likely does not fit: {fit.headline} You can still start it.
        </p>
      ) : null}
      {p.leaveRunning ? <p className="faint tiny">Left running when the app quits.</p> : null}
      <p>
        {v.startable && !active ? (
          <button type="button" className="ide-link" disabled={!!busy || !v.command} onClick={() => onAction?.(id, 'start')}>
            {doing('start') ? 'Starting…' : 'Start'}
          </button>
        ) : null}
        {v.startable && (v.state === 'starting' || v.state === 'running') ? (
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
        {v.health ? <span className="faint tiny"> Health {relTime(v.health.at)}: {v.health.answering ? 'answering' : `not answering${v.health.status ? ` (${v.health.status})` : ''}`}.</span> : null}
      </p>
    </li>
  );
}

/** The programs detection found for a backend (absolute paths only, not container lines), then the builds Agentic OS
 * installed (cockpit plan C4), each once. */
export function programsFor(kind: BackendKind, detection?: DetectionReport): string[] {
  const row = detection?.backends.find((b) => b.kind === kind);
  const found = (row?.where ?? []).filter((w) => /^[A-Za-z]:\\|^\\\\|^\//.test(w));
  return [...new Set([...found, ...(row?.managed ?? []).map((m) => m.path)])];
}

/** C4: "llama.cpp b7136 (Vulkan), installed by Agentic OS" for a build Agentic OS installed; undefined for any other. */
export function programLabel(kind: BackendKind, detection: DetectionReport | undefined, program: string): string | undefined {
  return detection?.backends.find((b) => b.kind === kind)?.managed?.find((m) => m.path === program)?.label;
}

/** Model names detection found for a backend (Ollama's own list, for example). */
export function modelsFor(kind: BackendKind, detection?: DetectionReport): string[] {
  return [...new Set((detection?.backends.find((b) => b.kind === kind)?.ports ?? []).flatMap((p) => p.models.filter((m) => !m.remote).map((m) => m.id)))];
}

const num = (s: string) => (s.trim() === '' ? undefined : Math.floor(Number(s)));
const FLASH = ['on', 'off', 'auto'] as const;
const gib = (mib: number) => `${(mib / 1024).toFixed(1)} GiB`;

/** C2: a llama.cpp program path worth asking about (a full path ending in llama-server or llama-server.exe). */
export const asksCapabilities = (exe: string) => /^([A-Za-z]:[\\/]|\\\\|\/)/.test(exe) && /[\\/]llama-server(\.exe)?$/i.test(exe);
/** One question per program for the page's life: the answer (or the problem) is kept by its path. Set up a local model
 * (cockpit plan C7) asks through the same one, so a build is asked once whichever form shows it. */
const asked = new Map<string, Promise<CapabilitiesReport>>();
export function askCapabilities(exe: string): Promise<CapabilitiesReport> {
  let p = asked.get(exe);
  if (!p) {
    p = wsApi.localProfileCapabilities(exe).catch((err) => ({ executable: exe, problem: (err as Error).message }));
    asked.set(exe, p);
  }
  return p;
}

/** The speculative decoding methods a build offers, by plain name where Agentic OS knows one. */
export const specLabel = (method: string) => SPEC_LABELS[method] ?? method;
/** What the form offers before a build has said what it can do (the four methods C2 started with). */
const SPEC_UNREAD = ['draft-mtp', 'draft-simple', 'draft-dflash2', 'draft-dspark'];

/** How many of the form's six columns a field takes (s6: the whole width). */
type Span = 's1' | 's2' | 's3' | 's4' | 's5' | 's6';

/** A section of the form: its heading, which names the group for assistive technology, over its grid of fields. */
function Section({ title, children }: { title?: string; children: ReactNode }) {
  const id = useId();
  if (!title)
    return (
      <div className="lp-sec">
        <div className="lp-grid">{children}</div>
      </div>
    );
  return (
    <div className="lp-sec" role="group" aria-labelledby={id}>
      <h5 className="lp-h" id={id}>
        {title}
      </h5>
      <div className="lp-grid">{children}</div>
    </div>
  );
}

/** One field in the grid: its caption over its control, and under it the reason when the build cannot take it. */
function Field({ label, span, why, aside, children }: { label: string; span: Span; why?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <label className={`lp-field ${span}`}>
      <span className="lp-cap">
        {label}
        {aside}
      </span>
      {children}
      {why ? <span className="lp-reason faint tiny" role="note">{why}</span> : null}
    </label>
  );
}

/** A check box in the grid: its words beside it, the reason under it. */
function Check({ span, why, checked, disabled, onChange, children }: { span: Span; why?: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void; children: ReactNode }) {
  return (
    <label className={`lp-check ${span}`}>
      <span className="lp-check-row">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /> {children}
      </span>
      {why ? <span className="lp-reason faint tiny" role="note">{why}</span> : null}
    </label>
  );
}

export function ProfileForm({ backends, detection, initial, prefill, onSave, onCancel, capabilities, devices: devicesInitial }: { backends: ProfileBackend[]; detection?: DetectionReport; initial?: ProfileView; prefill?: FormPrefill; onSave: (input: LaunchProfileInput) => Promise<void>; onCancel: () => void; capabilities?: CapabilitiesReport; devices?: DevicesReport }) {
  const first = backends.find((b) => b.startable) ?? backends[0];
  // an existing profile's fields, or (C6) a catalog profile's starting values for a new one
  const i: Partial<LaunchProfile> | undefined = initial?.profile ?? prefill?.input;
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (prefill) formRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [prefill]);
  const [name, setName] = useState(i?.name ?? '');
  const [backend, setBackend] = useState<BackendKind>(i?.backend ?? first?.kind ?? 'llama-cpp');
  const spec = backends.find((b) => b.kind === backend);
  const programs = useMemo(() => programsFor(backend, detection), [backend, detection]);
  const models = useMemo(() => modelsFor(backend, detection), [backend, detection]);
  const [executable, setExecutable] = useState(i?.executable ?? programs[0] ?? '');
  const [model, setModel] = useState(i?.model ?? '');
  const [port, setPort] = useState(String(i?.port ?? spec?.defaultPort ?? ''));
  const [ctx, setCtx] = useState(i?.contextTokens ? String(i.contextTokens) : '');
  const [layers, setLayers] = useState(i?.gpuLayers !== undefined ? String(i.gpuLayers) : '');
  const [devices, setDevices] = useState(i?.devices ?? '');
  const [alias, setAlias] = useState(i?.alias ?? '');
  const [projector, setProjector] = useState(i?.projector ?? '');
  const [kvType, setKvType] = useState(i?.kvCacheType ?? '');
  const [flash, setFlash] = useState<string>(i?.flashAttention ?? '');
  const [noMmap, setNoMmap] = useState(i?.noMmap ?? false);
  const [method, setMethod] = useState(i?.speculative?.method ?? 'none');
  const [draftModel, setDraftModel] = useState(i?.speculative?.draftModel ?? '');
  const [draftTokens, setDraftTokens] = useState(i?.speculative?.draftTokens !== undefined ? String(i.speculative.draftTokens) : '');
  const [batch, setBatch] = useState(i?.batch !== undefined ? String(i.batch) : '');
  const [ubatch, setUbatch] = useState(i?.ubatch !== undefined ? String(i.ubatch) : '');
  const [concurrent, setConcurrent] = useState(i?.concurrentRequests !== undefined ? String(i.concurrentRequests) : '');
  const [extra, setExtra] = useState((i?.extraArgs ?? []).join('\n'));
  const [cwd, setCwd] = useState(i?.cwd ?? '');
  const [card, setCard] = useState(i?.card ?? '');
  const [leave, setLeave] = useState(i?.leaveRunning ?? false);
  const [timeout, setTimeoutSec] = useState(String(i?.startTimeoutSec ?? 180));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [caps, setCaps] = useState<CapabilitiesReport | undefined>(capabilities);
  const [found, setFound] = useState<DevicesReport | undefined>(devicesInitial);
  const [discovering, setDiscovering] = useState(false);
  const llama = backend === 'llama-cpp';
  const exe = executable.trim();
  // C2: ask the chosen build once what it can do; until it answers every field is offered
  useEffect(() => {
    if (!llama || !asksCapabilities(exe) || caps?.executable === exe) return;
    let live = true;
    void askCapabilities(exe).then((r) => { if (live) setCaps(r); });
    return () => { live = false; };
  }, [llama, exe, caps?.executable]);
  const known = llama && caps?.executable === exe ? caps.capabilities : undefined;
  const why = known ? capabilityReasons(known) : {};
  const specChoices = [...new Set([...(known?.specTypes.length ? known.specTypes.filter((t) => t !== 'none') : SPEC_UNREAD), ...(method !== 'none' ? [method] : [])])];
  const kvChoices = [...new Set([...(known?.kvTypes.length ? known.kvTypes.filter((t) => t in KV_BYTES) : Object.keys(KV_BYTES)), ...(kvType ? [kvType] : [])])];
  const drafted = method !== 'none' && method !== 'draft-mtp';
  const speculative = method !== 'none' ? { method, ...(drafted && draftModel.trim() ? { draftModel: draftModel.trim() } : {}), ...(num(draftTokens) !== undefined ? { draftTokens: num(draftTokens) } : {}) } : i?.speculative ? { method: 'none' } : undefined;
  const input: LaunchProfileInput = {
    name: name.trim(), backend, model: model.trim(), port: num(port) ?? 0,
    ...(spec?.startable ? { executable: exe } : {}),
    ...(num(ctx) !== undefined ? { contextTokens: num(ctx) } : {}),
    ...(llama && num(layers) !== undefined ? { gpuLayers: num(layers) } : {}),
    ...(llama && devices.trim() ? { devices: devices.trim() } : {}),
    ...(llama && alias.trim() ? { alias: alias.trim() } : {}),
    ...(llama && projector.trim() ? { projector: projector.trim() } : {}),
    ...(llama && kvType ? { kvCacheType: kvType } : {}),
    ...(llama && flash ? { flashAttention: flash as (typeof FLASH)[number] } : {}),
    ...(llama && noMmap ? { noMmap: true } : {}),
    ...(llama && speculative ? { speculative } : {}),
    ...(llama && num(batch) !== undefined ? { batch: num(batch) } : {}),
    ...(llama && num(ubatch) !== undefined ? { ubatch: num(ubatch) } : {}),
    ...(llama && num(concurrent) !== undefined ? { concurrentRequests: num(concurrent) } : {}),
    extraArgs: spec?.startable ? extra.split(/\r?\n/).map((a) => a.trim()).filter(Boolean) : [],
    ...(spec?.startable && cwd.trim() ? { cwd: cwd.trim() } : {}),
    ...(spec?.startable && card.trim() ? { card: card.trim() } : {}),
    leaveRunning: !!spec?.startable && leave, startTimeoutSec: num(timeout) ?? 180,
  };
  let preview: string | undefined, previewProblem: string | undefined;
  if (spec?.startable) {
    try { preview = buildCommand({ ...input, extraArgs: input.extraArgs ?? [] }).line; } catch (err) { previewProblem = (err as Error).message; }
  }
  const submit = () => {
    setSaving(true);
    setProblem(undefined);
    onSave(input)
      .catch((err) => setProblem((err as Error).message))
      .finally(() => setSaving(false));
  };
  const discover = () => {
    setDiscovering(true);
    wsApi
      .localProfileDevices(exe)
      .then(setFound)
      .catch((err) => setFound({ executable: exe, problem: (err as Error).message }))
      .finally(() => setDiscovering(false));
  };
  const ticked = devices.split(',').map((d) => d.trim()).filter(Boolean);
  const tick = (id: string, on: boolean) => setDevices((on ? [...ticked.filter((d) => d !== id), id] : ticked.filter((d) => d !== id)).join(','));
  const modelField = (
    <Field label={llama ? 'Model file' : 'Model'} span={llama ? 's6' : 's4'}>
      <input className="input" list="lp-models" value={model} placeholder={llama ? 'Full path of a .gguf file' : models.length ? undefined : 'The backend\'s model name'} onChange={(e) => setModel(e.target.value)} />
      <datalist id="lp-models">
        {models.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
    </Field>
  );
  const portField = (
    <Field label="Port" span="s1">
      <input className="input" type="number" min={1024} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
    </Field>
  );
  const missingWindow = llama && num(ctx) === undefined;
  const needsWindowChoice = !!prefill?.windows?.needsChoice && num(ctx) === undefined;
  const windowField = (
    <Field label="Window (tokens)" span="s1">
      <input className="input" type="number" min={512} max={4194304} value={ctx} placeholder={llama ? 'choose a window' : "the backend's default"} onChange={(e) => setCtx(e.target.value)} />
    </Field>
  );
  const flag = method !== 'none' && specLabel(method) !== method ? <span className="lp-flag faint">{method}</span> : null;
  return (
    <form ref={formRef} className="lp-form" aria-label={initial ? `Edit ${i?.name}` : 'Add a profile'} onSubmit={(e) => (e.preventDefault(), !missingWindow ? submit() : undefined)}>
      {prefill ? (
        <div className="lp-sec lp-from" role="note" aria-label={prefill.note ? `Filled from ${prefill.from}` : 'Filled from the catalog'}>
          <p className="tiny">{prefill.note ?? `Filled from the catalog's ${prefill.from}. Nothing is saved until you click Save, and nothing runs until you click Start.`}</p>
          {prefill.lines.map((l) => (
            <p key={l} className="sy-warn tiny">
              {l}
            </p>
          ))}
          {prefill.windows ? (
            <div className="lp-wins" role="group" aria-label="Windows">
              <p className={needsWindowChoice ? 'sy-warn tiny' : 'faint tiny'}>{prefill.windows.note}</p>
              <div className="lp-wins-row">
                {prefill.windows.options.map((w) => (
                  <button key={w.tokens} type="button" className={`btn sm${num(ctx) === w.tokens ? '' : ' ghost'}${w.tight ? ' lp-win-tight' : ''}`} aria-pressed={num(ctx) === w.tokens} title={w.tight ? TIGHT_WORDS : undefined} onClick={() => setCtx(String(w.tokens))}>
                    {w.label}
                  </button>
                ))}
              </div>
              {prefill.windows.options.some((w) => w.tight) && !prefill.windows.note.includes('0.5 GiB error') ? <p className="sy-warn tiny">{TIGHT_WORDS}</p> : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <Section>
        <Field label="Name" span="s4">
          <input className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Backend" span="s2">
          <select className="select" value={backend} onChange={(e) => (setBackend(e.target.value as BackendKind), setExecutable(programsFor(e.target.value as BackendKind, detection)[0] ?? ''), setPort(String(backends.find((b) => b.kind === e.target.value)?.defaultPort ?? '')))}>
            {backends.map((b) => (
              <option key={b.kind} value={b.kind}>
                {b.label}
                {b.startable ? '' : ' (linked only)'}
              </option>
            ))}
          </select>
        </Field>
        {spec?.startable ? (
          <Field label="Program" span={llama ? 's5' : 's6'}>
            <input className="input" list="lp-programs" value={executable} placeholder={programs.length ? undefined : 'Not found by detection: the full path of the program'} onChange={(e) => setExecutable(e.target.value)} />
            <datalist id="lp-programs">
              {programs.map((p) => (
                <option key={p} value={p} label={programLabel(backend, detection, p)} />
              ))}
            </datalist>
          </Field>
        ) : null}
        {llama ? portField : null}
        {spec?.startable && programLabel(backend, detection, exe) ? <p className="faint tiny s6">{programLabel(backend, detection, exe)}.</p> : null}
        {llama && caps?.executable === exe && caps.problem ? <p className="sy-warn tiny s6">What this build can do could not be read: {caps.problem} Every setting is offered; Start checks again.</p> : null}
        {known?.note ? <p className="faint tiny s6">{known.note}</p> : null}
        {llama ? null : (
          <>
            {modelField}
            {portField}
            {spec?.startable ? windowField : null}
          </>
        )}
      </Section>
      {llama ? (
        <>
          <Section title="Model">
            {modelField}
            <Field label="Name on the server" span="s3" why={why.alias}>
              <input className="input" value={alias} maxLength={64} disabled={!!why.alias} placeholder={aliasFor({ name })} onChange={(e) => setAlias(e.target.value)} />
            </Field>
            <Field label="Vision projector" span="s6" why={why.projector}>
              <input className="input" value={projector} disabled={!!why.projector} placeholder="optional: full path of an mmproj .gguf file" onChange={(e) => setProjector(e.target.value)} />
            </Field>
          </Section>
          <Section title="Memory">
            {windowField}
            <Field label="Layers on the card" span="s1">
              <input className="input" type="number" min={0} max={999} value={layers} placeholder="the backend's default" onChange={(e) => setLayers(e.target.value)} />
            </Field>
            <Field label="KV cache type" span="s2" why={why.kvCacheType}>
              <select className="select" value={kvType} disabled={!!why.kvCacheType} onChange={(e) => setKvType(e.target.value)}>
                <option value="">the backend&apos;s default</option>
                {kvChoices.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Flash attention" span="s2" why={why.flashAttention}>
              <select className="select" value={flash} disabled={!!why.flashAttention} onChange={(e) => setFlash(e.target.value)}>
                <option value="">the backend&apos;s default</option>
                {FLASH.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </Field>
            <Check span="s6" why={why.noMmap} checked={noMmap} disabled={!!why.noMmap} onChange={setNoMmap}>
              Load without memory mapping
            </Check>
          </Section>
          <Section title="Speculative decoding">
            <Field label="Method" span="s2" why={why.speculative} aside={flag}>
              <select className="select" value={method} disabled={!!why.speculative} onChange={(e) => setMethod(e.target.value)}>
                <option value="none">Disabled</option>
                {specChoices.map((m) => (
                  <option key={m} value={m}>
                    {specLabel(m)}
                  </option>
                ))}
              </select>
            </Field>
            {method !== 'none' ? (
              <Field label="Draft tokens" span="s1" why={why.draftTokens}>
                <input className="input" type="number" min={1} max={64} value={draftTokens} disabled={!!why.draftTokens} placeholder="the backend's default" onChange={(e) => setDraftTokens(e.target.value)} />
              </Field>
            ) : null}
            {drafted ? (
              <Field label="Draft model file" span="s6" why={why.draftModel}>
                <input className="input" value={draftModel} disabled={!!why.draftModel} placeholder="Full path of a .gguf file" onChange={(e) => setDraftModel(e.target.value)} />
              </Field>
            ) : null}
          </Section>
          <Section title="Throughput">
            <Field label="Batch" span="s1" why={why.batch}>
              <input className="input" type="number" min={1} max={1048576} value={batch} disabled={!!why.batch} placeholder="the backend's default" onChange={(e) => setBatch(e.target.value)} />
            </Field>
            <Field label="Micro-batch" span="s1" why={why.ubatch}>
              <input className="input" type="number" min={1} max={1048576} value={ubatch} disabled={!!why.ubatch} placeholder="the backend's default" onChange={(e) => setUbatch(e.target.value)} />
            </Field>
            <Field label="Concurrent requests" span="s1" why={why.concurrentRequests}>
              <input className="input" type="number" min={1} max={64} value={concurrent} disabled={!!why.concurrentRequests} placeholder="the backend's default" onChange={(e) => setConcurrent(e.target.value)} />
            </Field>
          </Section>
          <Section title="Devices">
            <Field label="Devices" span="s3">
              <input className="input" value={devices} placeholder="such as Vulkan0 or CUDA0" onChange={(e) => setDevices(e.target.value)} />
            </Field>
            <div className="lp-act s3">
              <button type="button" className="btn sm" disabled={!asksCapabilities(exe) || discovering} onClick={discover}>
                {discovering ? 'Discovering…' : 'Discover devices'}
              </button>
            </div>
            {found?.executable === exe && found.problem ? <p className="sy-warn tiny s6">The devices could not be listed: {found.problem}</p> : null}
            {found?.executable === exe && found.devices ? (
              found.devices.length ? (
                <div className="lp-devs s6" role="group" aria-label="Devices the build reports">
                  {found.devices.map((d) => (
                    <label key={d.id} className="lp-dev">
                      <input type="checkbox" checked={ticked.includes(d.id)} onChange={(e) => tick(d.id, e.target.checked)} />
                      <span className="lp-dev-id">{d.id}</span>
                      <span className="lp-dev-name">{d.name}</span>
                      <span className="lp-dev-mem">{gib(d.totalMiB)}</span>
                      <span className="lp-dev-mem">{gib(d.freeMiB)} free</span>
                    </label>
                  ))}
                  <p className="lp-devs-cap faint tiny">The free figures are as the build reports them.</p>
                </div>
              ) : (
                <p className="faint tiny s6">The build reports no device it can use.</p>
              )
            ) : null}
          </Section>
        </>
      ) : null}
      {spec?.startable ? (
        <Section title="Advanced">
          {llama ? (
            <Field label="Extra arguments, one per line" span="s6">
              <textarea className="input" rows={3} value={extra} onChange={(e) => setExtra(e.target.value)} />
            </Field>
          ) : null}
          <Field label="Working folder" span="s6">
            <input className="input" value={cwd} placeholder="optional" onChange={(e) => setCwd(e.target.value)} />
          </Field>
          <Field label="Card label" span="s2" why={cardProblem(card.trim() ? card : undefined)}>
            <input className="input" value={card} maxLength={40} placeholder="optional, such as RTX 4070" onChange={(e) => setCard(e.target.value)} />
          </Field>
          <p className="faint tiny s4 lp-reason">Servers with the same card label never run at once, ComfyUI&apos;s included.</p>
          <label className="lp-inline s3">
            Start waits <input className="input" type="number" min={5} max={1800} value={timeout} onChange={(e) => setTimeoutSec(e.target.value)} /> seconds
          </label>
          <Check span="s3" checked={leave} onChange={setLeave}>
            Leave it running when the app quits
          </Check>
        </Section>
      ) : null}
      <div className="lp-sec lp-end">
        {needsWindowChoice ? (
          <p className="sy-warn tiny" role="status">No window fits this card plainly, so none was set. Pick a window above (or enter one) to save this profile, or choose a smaller model.</p>
        ) : spec?.startable ? (
          preview ? (
            <p className="lp-cmd tiny">
              Command: <code className="sy-path">{preview}</code>
            </p>
          ) : (
            <p className="sy-warn tiny">{previewProblem}</p>
          )
        ) : (
          <p className="faint tiny">Linked only: the profile points at 127.0.0.1:{port || '…'}; Lattice Aspect never starts or stops it.</p>
        )}
        {problem ? <p className="sy-bad" role="alert">{problem}</p> : null}
        <div className="lp-foot">
          <button type="submit" className="btn sm primary" disabled={saving || missingWindow}>
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="btn sm ghost" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </form>
  );
}
