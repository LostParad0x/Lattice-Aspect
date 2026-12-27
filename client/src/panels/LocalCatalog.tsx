import { useCallback, useEffect, useState, type ChangeEvent } from 'react';
import { Play, Square } from 'lucide-react';
import { wsApi } from '../workspaces/api';
import { relTime } from '../components/ui';
import { gib, type HardwareProfile } from '@shared/local-hardware';
import { figureWords, measuredRuns, profileRuns, runHeadline, type CatalogEngine, type CatalogFileAdded, type CatalogModel, type CatalogProfile, type CatalogReport, type EngineRoute, type HardwareVerdict, type Judged, type MeasuredRun, type MeasuredSpeed, type Placed, type ReportedRun } from '@shared/local-catalog';
import { LOCAL_MODEL_NOT_FETCHED, SET_DEFAULT_ROLES, SET_OPTIONAL_ROLES, catalogSet, defaultRolesOf, repoFolderName } from '@shared/local-hub';
import { catalogSuggestions, chooseCard, windowHow, windowLadder, type CatalogSuggestion, type CatalogSuggestions, type WindowChoice } from '@shared/local-setup';
import { planFlashAttention } from '@shared/local-calibration-runs';
import { settingsFromCatalog, type LaunchProfile, type LlamaCapabilities } from '@shared/local-profiles';
import { contextShortText, tokensLabel, type LocalServerState } from '@shared/local-runtimes';
import { recordAllows, type LibraryModel, type LibraryReport } from '@shared/local-models';
import { localServersChanged, useLocalServerControl, useLocalServers } from '../agents/LocalServer';
import type { FormPrefill } from './LaunchProfiles';

/**
 * The catalog's lists (cockpit plan C1, 2026-11-21; docs/LOCAL-MODELS.md §14): models and profiles, shipped and the user's
 * own, each profile with whether it applies to this PC's hardware and why. Read when shown, and again when a new hardware
 * reading arrives (the verdicts use the reading the service holds).
 *
 * Since the four tabs (cockpit plan C4, 2026-11-22) the catalog is no longer a block of its own: its models are listed on
 * the Models tab (CatalogModelsSection), its profiles on the Servers tab (CatalogProfilesSection), and its engines are the
 * Engines tab's rows (LocalEngines.tsx), where the folder for the user's own catalog files and the catalog's problems are
 * shown too. engineWhat stays here: both sides use it.
 *
 * Hugging Face as a model source (cockpit plan C3, 2026-11-22): a model whose files all carry a SHA-256 has a Download
 * button that opens a folder choice and starts its set (POST /api/local/models/catalog/download); one that cannot be
 * fetched says why.
 *
 * The owner's own builds (cockpit plan C6, 2026-11-22; docs/LOCAL-MODELS.md §18):
 *  - A profile whose engine is linked to an endpoint is shown as that server: its live state and the endpoint's own Start
 *    and Stop through the one control every place uses (useLocalServerControl), or, when no endpoint of that id is set up,
 *    one line saying so and no control. It is never offered to install, download or turn into a launch profile.
 *  - A llama.cpp profile has "Use as a launch profile": the launch profile form opens filled from its settings
 *    (settingsFromCatalog), with the model file (and the projector, when the profile uses one) found in the model library by
 *    file name and size. Nothing is saved or started until the owner presses Save, then Start.
 *  - A model already on this PC says so and offers no download.
 *  - The measured block reads as a spec sheet: where and when, by what, from which report, the build, the window, each speed
 *    row with the figures it has, and the notes.
 *  - Engines › Your catalog files (CatalogFilesSection): Add a catalog file reads a .json file in the page and sends its
 *    text; the service writes it only when it validates with no problem, and shows the problems otherwise. Remove deletes
 *    one of them. Adding a file adds entries: it installs, downloads and starts nothing.
 *
 * Starter models (2026-11-22; docs/LOCAL-MODELS.md §21):
 *  - A profile's spec sheet draws every run it has: a measured run headed Measured with the hardware it ran on, and a
 *    reported run headed Estimate with its source as a link, its hardware, date, build and method, in a dashed sheet with one
 *    fixed faint line: "From a published benchmark on other hardware. Your PC will differ." An estimate is never drawn in the
 *    ok colour.
 *  - Models › Suggested for this PC (SuggestedSection, SuggestionsView, which the walk's step 3 shows too): the catalog's
 *    fetchable models with a profile that applies and that fit a card, largest first, at most five, one row each with its
 *    size, the headline figure for this PC and where it comes from, the window, and the catalog's own Download.
 *  - A model's own defaultRoles tick its optional files in the Download form (the 27B's projector); an alternate file is
 *    offered unticked, named.
 *
 * Each row is two or three lines (2026-11-22): the name, its shipped or yours mark and what it is with its licence; the
 * verdict, coloured only as a signal; then its notes, faint and never coloured. At most 1,100 px wide, like the profile
 * form (styles/tools.css, "lc-").
 */

/** The catalog's report, read while shown and again when the hardware reading changes. */
function useCatalog(visible: boolean, hardwareAt?: string) {
  const [report, setReport] = useState<CatalogReport>();
  const [error, setError] = useState<string>();
  const load = useCallback(() => wsApi.localCatalog().then((r) => (setReport(r), setError(undefined))).catch((err) => setError((err as Error).message)), []);
  useEffect(() => {
    if (visible) void load();
  }, [visible, hardwareAt, load]);
  return { report, error, load };
}

/** Models › From the catalog. */
export function CatalogModelsSection({ visible, hardwareAt }: { visible: boolean; hardwareAt?: string }) {
  const { report, error } = useCatalog(visible, hardwareAt);
  const [folders, setFolders] = useState<string[]>();
  // cockpit plan C3: the library's folders, read only when a model's Download is opened
  const wantFolders = () => void wsApi.localModels().then((r) => setFolders(r.folders.map((f) => f.path))).catch(() => setFolders([]));
  const download = (model: string, folder: string, roles: string[]) => wsApi.startCatalogSet(model, folder, roles).then(() => undefined).catch((err) => (err as Error).message);
  return <CatalogModelsView report={report} error={error} folders={folders} onWantFolders={wantFolders} onDownload={download} />;
}

/** Models › Suggested for this PC (starter models): the catalog's suggestions for the hardware reading the panel holds, each
 * with the catalog's own Download. */
export function SuggestedSection({ visible, hardware }: { visible: boolean; hardware?: HardwareProfile }) {
  const { report, error } = useCatalog(visible, hardware?.at);
  const [folders, setFolders] = useState<string[]>();
  // the library (2026-11-23): a suggestion whose model file is already on this PC offers Set it up, not Download
  const [library, setLibrary] = useState<LibraryReport | null>(null);
  useEffect(() => {
    if (visible) void wsApi.localModels().then(setLibrary).catch(() => setLibrary(null));
  }, [visible, hardware?.at]);
  const [setting, setSetting] = useState<string>();
  const [setUpError, setSetUpError] = useState<string>();
  const wantFolders = () => void wsApi.localModels().then((r) => setFolders(r.folders.map((f) => f.path))).catch(() => setFolders([]));
  const download = (model: string, folder: string, roles: string[]) => wsApi.startCatalogSet(model, folder, roles).then(() => undefined).catch((err) => (err as Error).message);
  // the one-press setup for it, beside one already set up when there is one: the card above follows the run
  const setUp = (model: string) => {
    setSetting(model);
    setSetUpError(undefined);
    void wsApi.startOneClick({ model, another: true }).then(() => localServersChanged()).catch((e) => setSetUpError((e as Error).message)).finally(() => setSetting(undefined));
  };
  return <SuggestionsView suggestions={report ? catalogSuggestions(report, hardware ?? null, library) : undefined} error={error} folders={folders} onWantFolders={wantFolders} onDownload={download} onSetUp={setUp} setting={setting} setUpError={setUpError} />;
}

/** A launch profile form's starting values from a catalog profile (C6): what the form shows, and the lines that say what
 * could not be filled. key changes on every press, so pressing again opens it again. */
export type LaunchPrefill = FormPrefill;

/** Servers › Catalog profiles. The endpoints are polled through the one hook every Start and Stop uses. */
export function CatalogProfilesSection({ visible, hardwareAt, hardware, onUse }: { visible: boolean; hardwareAt?: string; /** For the form's starting window (2026-11-22). */ hardware?: HardwareProfile; onUse?: (prefill: LaunchPrefill) => void }) {
  const { report, error } = useCatalog(visible, hardwareAt);
  const servers = useLocalServers(visible);
  const use = (p: CatalogProfile, model: CatalogModel | undefined) =>
    void wsApi
      .localModels()
      .then((r) => r.models)
      .catch(() => undefined)
      .then((library) => onUse?.({ key: Date.now(), ...launchPrefill(p, model, library, { hardware: hardware ?? null, catalog: report ?? null }) }));
  return <CatalogProfilesView report={report} error={error} servers={servers.list} serversError={servers.error} onServer={servers.set} onUse={onUse ? use : undefined} />;
}

interface DownloadProps {
  /** The model library's folders, once read (undefined before). */
  folders?: string[];
  onWantFolders?: () => void;
  /** Starts the catalog model's set; resolves to the refusal's words, or undefined when it started. */
  onDownload?: (model: string, folder: string, roles: string[]) => Promise<string | undefined>;
}

const ROUTE: Record<EngineRoute, string> = { vulkan: 'Vulkan', cuda: 'CUDA', rocm: 'ROCm', cpu: 'processor', own: '' };
const GPU: Record<NonNullable<CatalogEngine['container']>['gpu'], string> = { 'amd-wsl-bridge': 'AMD bridge', nvidia: 'NVIDIA', none: 'no graphics card' };
const tokens = (n: number) => n.toLocaleString('en-US');
const rate = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 1 });

/** What an engine is, in a few words: "Native Vulkan build from GitHub releases (ggml-org/llama.cpp)", "Container, AMD bridge",
 * "Your own server, started through your settings (strata-flash-next)". */
export function engineWhat(e: Pick<CatalogEngine, 'container' | 'native' | 'linked'>): string {
  if (e.linked) return `Your own server, started through your settings (${e.linked.endpoint})`;
  if (e.container) return `Container, ${GPU[e.container.gpu]}`;
  const n = e.native!, route = ROUTE[n.route] ? `${ROUTE[n.route]} ` : '';
  const from = n.source.kind === 'github-release' ? `from GitHub releases (${n.source.repo})` : n.source.kind === 'winget' ? `from winget (${n.source.packageId})` : 'from its installer page';
  return `Native ${route}build ${from}`;
}

/** What a model is, in a few words: its kind, where it comes from, its files and their size. */
export function modelWhat(m: CatalogModel): string {
  const bytes = m.files.reduce((s, f) => s + f.bytes, 0), kind = `${m.kind[0]!.toUpperCase()}${m.kind.slice(1)} model`;
  const where = m.source.kind === 'huggingface' ? `${kind} from Hugging Face (${m.source.repo} at ${m.source.revision.slice(0, 7)})` : `${kind} already on this PC`;
  const files = m.files.length ? `${m.files.length} file${m.files.length === 1 ? '' : 's'}, ${gib(bytes)}` : m.source.kind === 'local' ? 'its files kept where Lattice Aspect does not look' : undefined;
  return [where, files, m.quantization, m.contextTokens ? `up to ${tokens(m.contextTokens)} tokens` : undefined, m.gated ? 'gated' : undefined].filter(Boolean).join(' · ');
}

/** A profile's settings, in a few words. */
export function settingsText(p: CatalogProfile): string {
  const s = p.settings;
  return [s.contextTokens ? `${tokens(s.contextTokens)} token window` : undefined, s.gpuLayers !== undefined ? `${s.gpuLayers} layers on the card` : undefined, s.kvCacheType ? `KV cache ${s.kvCacheType}` : undefined, s.flashAttention ? `flash attention ${s.flashAttention}` : undefined, s.batch ? `batch ${s.batch}` : undefined, s.ubatch ? `micro-batch ${s.ubatch}` : undefined, s.concurrentRequests ? `${s.concurrentRequests} ${s.concurrentRequests === 1 ? 'request' : 'requests'} at once` : undefined, s.speculative && s.speculative.method !== 'none' ? `speculative decoding: ${s.speculative.method === 'mtp' ? 'MTP' : 'draft model'}${s.speculative.draftTokens ? `, ${s.speculative.draftTokens} tokens` : ''}` : undefined, s.projector ? 'vision projector' : undefined, s.extraArgs?.length ? `extra: ${s.extraArgs.join(' ')}` : undefined]
    .filter(Boolean)
    .join(' · ');
}

export const verdictTone = (v: HardwareVerdict) => (v.applies === true ? 'sy-ok' : v.applies === false ? 'sy-warn' : 'faint');
export const originText = (o: Pick<Placed<object>, 'origin' | 'from'>) => (o.origin === 'shipped' ? 'shipped' : `yours (${o.from})`);

/** "Matched against the hardware read 2 minutes ago." or why nothing is matched. */
export function MatchedLine({ hardwareAt }: { hardwareAt: string | null }) {
  return hardwareAt ? <span title={new Date(hardwareAt).toLocaleString()}>Matched against the hardware read {relTime(hardwareAt)}.</span> : <>The hardware has not been read yet, so no entry is matched against it.</>;
}

/** The catalog's models (the Models tab), each with its Download when every file carries a SHA-256. */
export function CatalogModelsView({ report, error, folders, onWantFolders, onDownload }: { report?: CatalogReport; error?: string } & DownloadProps) {
  return (
    <div className="sy-na lc" aria-label="Catalog models">
      <h4>From the catalog</h4>
      {error ? <p className="sy-bad" role="alert">The catalog could not be read: {error}</p> : !report ? <p className="faint">Reading the catalog…</p> : report.catalog.models.length ? (
        <ul className="pf-crew" aria-label="Catalog models list">
          {report.catalog.models.map((m) => (
            <ModelRow key={m.id} m={m} folders={folders} onWantFolders={onWantFolders} onDownload={onDownload} />
          ))}
        </ul>
      ) : (
        <p className="faint tiny">None yet. Models arrive with the measured profiles.</p>
      )}
    </div>
  );
}

interface ServerProps {
  /** The endpoints set up on this PC, with their live state (undefined while the first reading is on its way). */
  servers?: LocalServerState[];
  serversError?: string;
  onServer?: (s: LocalServerState) => void;
  /** C6: "Use as a launch profile" on a llama.cpp profile. */
  onUse?: (p: CatalogProfile, model: CatalogModel | undefined) => void;
}

/** The catalog's profiles (the Servers tab), each with its verdict and its measured block; a linked one as its server. */
export function CatalogProfilesView({ report, error, servers, serversError, onServer, onUse }: { report?: CatalogReport; error?: string } & ServerProps) {
  return (
    <div className="sy-na lc" aria-label="Catalog profiles">
      <h4>Catalog profiles</h4>
      {error ? <p className="sy-bad" role="alert">The catalog could not be read: {error}</p> : !report ? <p className="faint">Reading the catalog…</p> : (
        <>
          {report.catalog.profiles.length ? (
            <ul className="pf-crew" aria-label="Catalog profiles list">
              {report.catalog.profiles.map((p) => (
                <ProfileRow key={p.id} p={p} engine={report.catalog.engines.find((e) => e.id === p.engine)} model={report.catalog.models.find((m) => m.id === p.model)} servers={servers} serversError={serversError} onServer={onServer} onUse={onUse} />
              ))}
            </ul>
          ) : (
            <p className="faint tiny">None yet. A profile ships only once it was measured on Windows.</p>
          )}
          <p className="faint tiny">
            <MatchedLine hardwareAt={report.hardwareAt} /> A catalog profile is information: nothing here starts a server but the Start of a server you set up yourself.
          </p>
        </>
      )}
    </div>
  );
}

function ModelRow({ m, folders, onWantFolders, onDownload }: { m: Placed<CatalogModel> } & DownloadProps) {
  const [open, setOpen] = useState(false);
  const problem = catalogSet(m).problem, local = m.source.kind === 'local';
  return (
    <li className="pf-member lc-row" aria-label={`Model ${m.name}`}>
      <div className="pf-member-head">
        <b>{m.name}</b>
        <span className="sw-badge">{originText(m)}</span>
        <span className="lc-what">{[modelWhat(m), m.licence].filter(Boolean).join(' · ')}</span>
        {!problem && !open ? (
          <button type="button" className="btn sm ghost" onClick={() => (setOpen(true), onWantFolders?.())}>
            Download
          </button>
        ) : null}
      </div>
      {m.source.kind === 'local' && m.source.from ? <p className="tiny">Weights: {m.source.from}</p> : null}
      {local ? <p className="faint tiny">{LOCAL_MODEL_NOT_FETCHED}</p> : problem ? <p className="faint tiny">Not fetchable: {problem}</p> : null}
      {local && m.files.length ? <p className="faint tiny lc-filenames">{m.files.map((f) => `${f.path} (${gib(f.bytes)})`).join(' · ')}</p> : null}
      {m.notes?.map((n) => (
        <p key={n} className="faint tiny">
          {n}
        </p>
      ))}
      {open && !problem ? <CatalogDownload m={m} folders={folders} onDownload={onDownload} onClose={() => setOpen(false)} /> : null}
    </li>
  );
}

/** A catalog model's set: the library folder, the optional projector, draft and alternate files it has (those its own
 * defaultRoles name ticked to start with), and Download set. Its progress is shown in Models, like any set. */
export function CatalogDownload({ m, folders, onDownload, onClose }: { m: CatalogModel; onClose: () => void } & DownloadProps) {
  const optional = SET_OPTIONAL_ROLES.filter((r) => m.files.some((f) => f.role === r));
  const [folder, setFolder] = useState('');
  const [extra, setExtra] = useState<string[]>(() => optional.filter((r) => defaultRolesOf(m).includes(r)));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();
  const alternates = m.files.filter((f) => f.role === 'alternate').map((f) => f.path.slice(f.path.lastIndexOf('/') + 1));
  const roleWords = (r: string) => (r === 'projector' ? 'Vision projector' : r === 'draft' ? 'Draft model' : `Alternate model file${alternates.length ? ` (${alternates.join(', ')})` : ''}`);
  const roles = [...SET_DEFAULT_ROLES, ...extra];
  const files = catalogSet(m, roles);
  const chosen = folders?.includes(folder) ? folder : (folders?.[0] ?? '');
  const bytes = files.files.reduce((n, f) => n + f.bytes, 0);
  const start = () => {
    setBusy(true);
    setResult(undefined);
    void (onDownload?.(m.id, chosen, roles) ?? Promise.resolve('Downloads are not available here.'))
      .then((refused) => setResult(refused ? { ok: false, text: refused } : { ok: true, text: 'The set is downloading; its progress is in Models, under From Hugging Face.' }))
      .finally(() => setBusy(false));
  };
  return (
    <div className="lp-form" aria-label={`Download ${m.name}`}>
      <div className="lp-sec lp-end">
        <div className="lp-grid">
          <label className="lp-field s4">
            <span className="lp-cap">Into</span>
            <select className="select" value={chosen} disabled={!folders?.length} aria-label="Library folder for the set" onChange={(e) => setFolder(e.target.value)}>
              {(folders ?? []).map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </label>
          {optional.map((r) => (
            <label key={r} className={`lp-check ${r === 'alternate' ? 's6' : 's2'}`}>
              <span className="lp-check-row">
                <input type="checkbox" checked={extra.includes(r)} onChange={(e) => setExtra((now) => (e.target.checked ? [...now.filter((x) => x !== r), r] : now.filter((x) => x !== r)))} /> {roleWords(r)}
              </span>
            </label>
          ))}
        </div>
        {folders && !folders.length ? <p className="sy-warn tiny">The model library has no folder yet: add one in Models first.</p> : null}
        {files.problem ? <p className="sy-warn tiny">{files.problem}</p> : <p className="tiny">{`${files.files.length} ${files.files.length === 1 ? 'file' : 'files'}, ${gib(bytes)}, each checked against the SHA-256 the catalog gives, into its own folder (${m.source.kind === 'huggingface' ? repoFolderName(m.source.repo) : m.id}).`}</p>}
        {result ? (
          <p className={`tiny ${result.ok ? 'sy-ok' : 'sy-bad'}`} role={result.ok ? 'status' : 'alert'}>
            {result.text}
          </p>
        ) : null}
        <div className="lp-foot">
          <button type="button" className="btn sm primary" disabled={busy || !chosen || !!files.problem || result?.ok} onClick={start}>
            {busy ? 'Starting…' : 'Download set'}
          </button>
          <button type="button" className="btn sm ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

type Facts = Array<[string, string]>;

/** The speeds as a small table: each row with the figures it has, "—" for one the source does not give. */
function SpeedsTable({ speeds }: { speeds: MeasuredSpeed[] }) {
  const cell = (n: number | undefined) => (n === undefined ? <span className="faint" title="Not in the report">—</span> : rate(n));
  return (
    <table className="lc-speeds ui-table" aria-label="Speeds">
      <thead>
        <tr>
          <th scope="col">Prompt tokens</th>
          <th scope="col">Prefill, tokens/s</th>
          <th scope="col">Decode, tokens/s</th>
        </tr>
      </thead>
      <tbody>
        {speeds.map((s, i) => (
          <tr key={`${s.promptTokens}-${i}`}>
            <td>{tokens(s.promptTokens)}</td>
            <td>{cell(s.prefillTokPerSec)}</td>
            <td>{cell(s.decodeTokPerSec)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function FactList({ facts }: { facts: Facts }) {
  return (
    <dl className="lc-facts">
      {facts.map(([k, v]) => (
        <div key={k} className="lc-fact">
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function RunNotes({ notes, label }: { notes?: string[]; label: string }) {
  return notes?.length ? (
    <ul className="lc-notes" aria-label={label}>
      {notes.map((n) => (
        <li key={n}>{n}</li>
      ))}
    </ul>
  ) : null;
}

/** A run that went over its card, in one line (2026-11-22): "Over the card's memory: about 54 tokens a second". */
export function spilledLine(run: Pick<MeasuredRun, 'speeds'>): string {
  const h = runHeadline(run);
  return `Over the card's memory${h ? `: ${h.what === 'decode' ? h.text : h.text.replace(/^reads prompts at /, 'read prompts at ')}` : ''}`;
}

/** The measured block as a spec sheet: headed Measured with the hardware it ran on; the facts on the left (when, by what,
 * the report, the build, the window, the load and the memory), the speeds in a small table on the right, the notes under
 * both. A run that spilled over its card says so under its head, in the caution colour (spilledLine). */
export function MeasuredView({ run }: { run: MeasuredRun }) {
  const facts: Facts = [
    ['When', run.at.slice(0, 10)],
    ['By', run.by],
    ...(run.source ? [['Report', run.source] as [string, string]] : []),
    ['Build', run.build],
    ...(run.servedWindow ? [['Window', `${tokens(run.servedWindow)} tokens served`] as [string, string]] : []),
    ...(run.loadSeconds !== undefined ? [['Load', `${rate(run.loadSeconds)} s`] as [string, string]] : []),
    ...(run.vramGiB !== undefined ? [['Video memory', `${rate(run.vramGiB)} GiB`] as [string, string]] : []),
  ];
  const speeds = run.speeds ?? [];
  return (
    <div className="lc-spec" aria-label="Measured">
      <p className="lc-run-head">
        <span className="lc-run-kind">Measured</span>
        <span className="lc-run-from">{run.on}</span>
      </p>
      {run.spilled ? <p className="sy-warn tiny lc-run-spilled">{spilledLine(run)}</p> : null}
      <FactList facts={facts} />
      {speeds.length ? <SpeedsTable speeds={speeds} /> : <p className="faint tiny lc-nospeeds">No speeds recorded.</p>}
      <RunNotes notes={run.notes} label="Measured notes" />
    </div>
  );
}

/** The fixed line under every estimate. */
export const ESTIMATE_LINE = 'From a published benchmark on other hardware. Your PC will differ.';

/** A reported run as a spec sheet, drawn apart from a measured one: headed Estimate (in the caution colour, never the ok
 * one) with its source as a link that opens in the browser, a dashed sheet, its hardware, date, build and method, its
 * speeds, and the fixed faint line. */
export function EstimateView({ run }: { run: ReportedRun }) {
  const facts: Facts = [
    ['Hardware', run.hardware],
    ['Published', run.at.slice(0, 10)],
    ...(run.build ? [['Build', run.build] as [string, string]] : []),
    ...(run.method ? [['Method', run.method] as [string, string]] : []),
    ...(run.servedWindow ? [['Window', `${tokens(run.servedWindow)} tokens`] as [string, string]] : []),
  ];
  return (
    <div className="lc-spec lc-est" aria-label="Estimate">
      <p className="lc-run-head">
        <span className="lc-run-kind sy-warn">Estimate</span>
        <span className="lc-run-from">
          from{' '}
          <a href={run.url} target="_blank" rel="noreferrer" title={run.url}>
            {run.source}
          </a>
        </span>
      </p>
      <FactList facts={facts} />
      <SpeedsTable speeds={run.speeds} />
      <RunNotes notes={run.notes} label="Estimate notes" />
      <p className="faint tiny lc-est-line">{ESTIMATE_LINE}</p>
    </div>
  );
}

/** Every run of a profile, measured ones first, each as its own sheet; one faint line when it has none. */
export function RunsView({ p }: { p: Pick<CatalogProfile, 'measured' | 'reported'> }) {
  const runs = profileRuns(p);
  if (!runs.length) return <p className="faint tiny">Not measured.</p>;
  return (
    <>
      {runs.map((r, i) => (r.kind === 'measured' ? <MeasuredView key={`m${i}`} run={r.run} /> : <EstimateView key={`r${i}`} run={r.run} />))}
    </>
  );
}

// ------------------------------------------------------------------------------------------------ Suggested for this PC

/** One suggestion's figure with the window it was made at, and where it comes from: "about 141 tokens a second at a 32,768
 * window" and "measured on this card"; note, when that window is not the one it would be set up at (figureWords). */
export function suggestionFigure(c: Pick<CatalogSuggestion, 'best' | 'window'>): { figure?: string; phrase: string; note?: string } {
  return figureWords(c.best, c.window);
}

/** The window a suggestion would be set up at here (2026-11-22): the longest that fits its card with every layer on it;
 * with no hardware reading, its profile's window. */
export function suggestionWindow(c: Pick<CatalogSuggestion, 'window' | 'windowFits' | 'ladder' | 'card'>, read: boolean): { text: string; title?: string } {
  if (!c.window) return { text: '' };
  if (!read) return { text: `${tokens(c.window)} window` };
  if (c.windowFits) return { text: `fits ${tokens(c.window)} here`, title: c.ladder.note };
  return { text: c.ladder.options.some((o) => !o.known) ? `${tokens(c.window)}, fit not known` : 'no window fits here', title: c.ladder.note };
}

/**
 * Suggested for this PC, as a short menu: each model on one row with its size to download, the headline figure for this PC
 * and where it comes from, the window, and the catalog's own Download (its folder choice opens under the row). Then one
 * faint line on how many more models the catalog holds. bare: inside the walk's step 3 (no heading; the more line points
 * at the Models tab). onPick (the one-click card's Choose another model, 2026-11-22): each row offers Use this one in place
 * of Download, and the one picked is marked; nothing is fetched from the list itself.
 */
export function SuggestionsView({ suggestions: s, error, bare, folders, onWantFolders, onDownload, onPick, picked, onSetUp, setting, setUpError }: { suggestions?: CatalogSuggestions; error?: string; bare?: boolean; onPick?: (model: string) => void; picked?: string; /** 2026-11-23: a model already on this PC is set up, not downloaded. */ onSetUp?: (model: string) => void; setting?: string; setUpError?: string } & DownloadProps) {
  const [open, setOpen] = useState<string>();
  const more = s && s.more > 0 ? `The catalog holds ${s.more} more ${s.more === 1 ? 'model' : 'models'}: ${bare ? 'the Catalog list on the Models tab' : 'the Catalog list below'} shows them all.` : bare ? '' : 'The Catalog list below shows every model in the catalog.';
  return (
    <div className={`lc lc-sugg${bare ? ' lc-sugg-bare' : ' sy-na'}`} aria-label="Suggested for this PC">
      {bare ? <p className="tiny lc-sugg-cap">Suggested for this PC, from the catalog:</p> : <h4>Suggested for this PC</h4>}
      {error ? (
        <p className="sy-bad tiny" role="alert">
          The catalog could not be read: {error}
        </p>
      ) : !s ? (
        <p className="faint tiny">Reading the catalog…</p>
      ) : s.list.length ? (
        <ul className="lc-sugg-list" aria-label="Suggested models">
          {s.list.map((c) => {
            const f = suggestionFigure(c);
            const win = suggestionWindow(c, s.read);
            const opened = open === c.model.id;
            return (
              <li key={c.model.id} className="lc-sugg-row" aria-label={`Suggested ${c.model.name}`} title={s.read ? `Estimate: ${c.fit.headline}` : undefined}>
                <b className="lc-sugg-name">{c.model.name}</b>
                <span className="lc-sugg-size" title={c.here ? `Already on this PC: ${c.here}` : 'Size to download'}>
                  {c.here ? 'on this PC' : gib(c.bytes)}
                </span>
                <span className="lc-sugg-speed" title={f.note}>
                  {f.figure ? <span className="lc-sugg-fig">{f.figure}</span> : null}
                  <span className="faint">{f.figure ? `, ${f.phrase}` : f.phrase}</span>
                </span>
                <span className="lc-sugg-win" title={win.title}>{win.text}</span>
                <span className="lc-sugg-act">
                  {onPick ? (
                    picked === c.model.id ? (
                      <span className="sy-ok tiny">Chosen</span>
                    ) : (
                      <button type="button" className="btn sm ghost" aria-label={`Use ${c.model.name}`} onClick={() => onPick(c.model.id)}>
                        Use this one
                      </button>
                    )
                  ) : c.here ? (
                    // its model file is on this PC already (2026-11-23): nothing to download; Set it up runs the one-press
                    // setup for it, which skips the download (and whatever else is done)
                    onSetUp ? (
                      <button type="button" className="btn sm ghost" aria-label={`Set up ${c.model.name}`} title={`Already on this PC: ${c.here}. Set it up starts it without downloading anything.`} disabled={setting === c.model.id} onClick={() => onSetUp(c.model.id)}>
                        {setting === c.model.id ? 'Starting…' : 'Set it up'}
                      </button>
                    ) : (
                      <span className="sy-ok tiny" title={c.here}>On this PC</span>
                    )
                  ) : opened ? null : (
                    <button type="button" className="btn sm ghost" aria-label={`Download ${c.model.name}`} onClick={() => (setOpen(c.model.id), onWantFolders?.())}>
                      Download
                    </button>
                  )}
                </span>
                {opened ? <CatalogDownload m={c.model} folders={folders} onDownload={onDownload} onClose={() => setOpen(undefined)} /> : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="faint tiny">{s.read ? 'No model in the catalog has a profile for this PC\'s cards that fits them by its size.' : 'No model in the catalog has a profile to suggest yet.'}</p>
      )}
      {setUpError ? (
        <p className="sy-bad tiny" role="alert">
          {setUpError}
        </p>
      ) : null}
      {s && !s.read ? <p className="faint tiny">This PC has not been read yet, so nothing is matched against its cards: these are the catalog's models with a profile, largest first.</p> : null}
      {s && more ? <p className="faint tiny">{more}</p> : null}
    </div>
  );
}

function ProfileRow({ p, engine, model, servers, serversError, onServer, onUse }: { p: Judged<CatalogProfile>; engine?: CatalogEngine; model?: CatalogModel } & ServerProps) {
  const settings = settingsText(p), linked = engine?.linked;
  // C6: a llama.cpp build's profile can fill the launch profile form; a linked one never can
  const usable = !linked && engine?.native && engine.kind === 'llama-cpp' && !!onUse;
  return (
    <li className="pf-member lc-row" aria-label={`Profile ${p.name}`}>
      <div className="pf-member-head">
        <b>{p.name}</b>
        <span className="sw-badge">{originText(p)}</span>
        <span className="lc-what">
          {engine?.name ?? p.engine} with {model?.name ?? p.model}
        </span>
      </div>
      <p className={`${verdictTone(p.verdict)} tiny`}>{p.verdict.why}</p>
      {settings ? <p className="tiny">{settings}</p> : null}
      {p.notes?.map((n) => (
        <p key={n} className="faint tiny">
          {n}
        </p>
      ))}
      {linked ? <LinkedServer endpoint={linked.endpoint} servers={servers} error={serversError} onServer={onServer} /> : null}
      <RunsView p={p} />
      {usable ? (
        <p className="tiny">
          <button type="button" className="ide-link" onClick={() => onUse?.(p, model)}>
            Use as a launch profile
          </button>{' '}
          <span className="faint">Opens the launch profile form filled from this entry; nothing is saved or started until you click Save, then Start.</span>
        </p>
      ) : null}
    </li>
  );
}

/** A linked profile's server: the endpoint of that id with its live state and its own Start and Stop, or a line saying no
 * endpoint of that id is set up on this PC. */
export function LinkedServer({ endpoint, servers, error, onServer }: { endpoint: string; servers?: LocalServerState[]; error?: string; onServer?: (s: LocalServerState) => void }) {
  const s = servers?.find((x) => x.id === endpoint);
  if (s) return <ServerControl server={s} onChange={onServer ?? (() => undefined)} />;
  if (error && !servers) return <p className="sy-warn tiny">The servers set up on this PC could not be read: {error}</p>;
  if (!servers) return <p className="faint tiny">Reading the servers set up on this PC…</p>;
  return <p className="faint tiny">{`This entry is for a server named ${endpoint} in your settings. None with that name is set up on this PC.`}</p>;
}

/** A server's state in a few words, for the catalog's row (the conversation's block says more, local-server.ts). */
export function serverStateText(s: LocalServerState): { text: string; tone: string } {
  switch (s.state) {
    case 'running': return { text: `running${s.model ? ` · ${s.model}` : ''}${s.context ? ` · serving ${tokensLabel(s.context)}` : ''}`, tone: s.contextShort ? 'sy-warn' : 'sy-ok' };
    case 'starting': return { text: `starting · ${s.elapsedSec ?? 0} s (up to ${s.timeoutSec} s)`, tone: '' };
    case 'stopping': return { text: 'stopping…', tone: '' };
    case 'failed': return { text: `did not start: ${s.detail ?? 'it did not answer.'}`, tone: 'sy-bad' };
    default: return { text: `not running${s.contextTokens ? ` · set up for ${tokensLabel(s.contextTokens)}` : ''}`, tone: 'faint' };
  }
}

/** The endpoint's own Start and Stop, through the one control every place uses (Start runs its configured launcher; Stop
 * asks first, then runs its configured clean stop). */
function ServerControl({ server: s, onChange }: { server: LocalServerState; onChange: (s: LocalServerState) => void }) {
  const { busy, issue, start, stop } = useLocalServerControl(s, onChange);
  const st = serverStateText(s);
  const canStart = s.canStart && (s.state === 'not-running' || s.state === 'failed');
  const canStop = s.canStop && s.state === 'running';
  return (
    <div className="lc-server" role="group" aria-label={`Server ${s.label}`}>
      <div className="lc-server-line">
        <span className="lc-server-cap">Server</span>
        <b>{s.label}</b>
        <span className={`lc-server-state ${st.tone}`.trim()} role="status">
          {s.state === 'starting' || s.state === 'stopping' ? <span className="ag-spinner sm" aria-hidden="true" /> : null}
          {st.text}
        </span>
        <span className="grow" />
        {canStart ? (
          <button type="button" className="btn sm" disabled={busy} onClick={start}>
            <Play size={12} aria-hidden /> {s.state === 'failed' ? 'Try again' : 'Start'}
          </button>
        ) : null}
        {canStop ? (
          <button type="button" className="btn sm ghost" disabled={busy} onClick={(e) => stop(e.currentTarget.ownerDocument)}>
            <Square size={12} aria-hidden /> Stop
          </button>
        ) : null}
      </div>
      {s.state === 'running' && s.contextShort ? <p className="sy-warn tiny">{contextShortText(s)}</p> : null}
      {!s.canStart && s.state !== 'running' ? <p className="faint tiny">Your settings give it no launcher: start it yourself.</p> : null}
      {issue ? (
        <p className="sy-bad tiny" role="alert">
          {issue}
        </p>
      ) : null}
      {s.lines?.length ? (
        <details className="lc-server-lines" open={s.state === 'failed'}>
          <summary className="faint tiny">{s.state === 'failed' ? 'The launcher’s last lines' : 'Launcher output'}</summary>
          <pre className="tiny">{s.lines.join('\n')}</pre>
        </details>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Use as a launch profile

/**
 * A catalog profile as a launch profile form's starting values (C6): its name, the llama.cpp backend and its settings
 * (settingsFromCatalog). The model file is the model's first file of role model, else its first shard (with the size of
 * all its shards); the projector only when the profile uses one (settings.projector true). Each is filled only when
 * exactly one file of that name and size is in the model library; otherwise it stays empty with a line saying which file
 * to add to the library.
 * The window (2026-11-22): with the model file found and a hardware reading, it starts at the largest that fits the card
 * with every layer on it (windowLadder, from the file's header and the model's measured runs), and the windows are offered
 * beside the field, this profile's own measured window marked; without them it is the profile's window, as before.
 */
export function launchPrefill(p: CatalogProfile, model: CatalogModel | undefined, library: LibraryModel[] | undefined, place?: { hardware?: HardwareProfile | null; catalog?: CatalogReport | null; capabilities?: LlamaCapabilities | null }): Omit<LaunchPrefill, 'key'> {
  const input: Partial<LaunchProfile> = { name: p.name.slice(0, 60), backend: 'llama-cpp', ...settingsFromCatalog(p.settings) };
  const lines: string[] = [];
  const files = model?.files ?? [];
  const main = files.find((f) => f.role === 'model'), shards = files.filter((f) => f.role === 'shard');
  const base = (path: string) => path.slice(path.lastIndexOf('/') + 1);
  const wanted: Array<{ field: 'model' | 'projector'; what: string; name: string; bytes: number; role: LibraryModel['role'] }> = [];
  if (main) wanted.push({ field: 'model', what: 'model file', name: base(main.path), bytes: main.bytes, role: 'model' });
  else if (shards.length) wanted.push({ field: 'model', what: 'model file', name: base(shards[0]!.path), bytes: shards.reduce((n, f) => n + f.bytes, 0), role: 'model' });
  else lines.push(`${model?.name ?? p.model} names no model file, so choose the model file yourself.`);
  const projector = files.find((f) => f.role === 'projector');
  if (p.settings.projector === true) {
    if (projector) wanted.push({ field: 'projector', what: 'vision projector', name: base(projector.path), bytes: projector.bytes, role: 'projector' });
    else lines.push(`${model?.name ?? p.model} names no vision projector, so choose it yourself.`);
  }
  for (const w of wanted) {
    if (!library) { lines.push(`The model library could not be read, so the ${w.what} (${w.name}) is left empty.`); continue; }
    const found = library.filter((l) => l.role === w.role && l.fileName.toLowerCase() === w.name.toLowerCase() && l.bytes === w.bytes);
    if (found.length === 1) input[w.field] = found[0]!.path;
    else if (!found.length) lines.push(`Add ${w.name} (${gib(w.bytes)}) to the model library in Models, then choose it as the ${w.what}.`);
    else lines.push(`${w.name} is in the model library ${found.length} times; choose which as the ${w.what}.`);
  }
  const file = input.model ? library?.find((l) => l.path === input.model) : undefined;
  if (!file || !place?.hardware) {
    // P3: Never set --flash-attn on a build whose help lacks --flash-attn values.
    if (place?.capabilities && !place.capabilities.flashAttention) {
      delete input.flashAttention;
      const faCheck = planFlashAttention({ catalogFa: p.settings.flashAttention, capabilities: place.capabilities });
      if (faCheck.note) lines.push(faCheck.note);
    }
    return { from: p.name, input, lines };
  }
  // the window: the largest that fits the card with every layer on it; this profile's measured window offered, not forced
  const beside = input.projector ? library?.find((l) => l.path === input.projector) : undefined;
  const bytes = file.bytes + (beside?.bytes ?? 0);
  const card = chooseCard(file, bytes, place.hardware, undefined).card;
  const profiles = (place.catalog?.catalog.profiles ?? []).filter((x) => x.model === p.model);
  const fileSha = file.record?.verified && file.record.holds
    ? file.record.sha256
    : !beside && main?.sha256 && file.bytes === main.bytes && recordAllows(file, main.sha256)
      ? main.sha256
      : undefined;
  const fileId = fileSha ? { bytes, sha256: fileSha } : undefined;
  // P3: Decide flash attention once from the profile and build capabilities for BOTH estimate and launch prefill.
  const faPlan = planFlashAttention({ catalogFa: p.settings.flashAttention, capabilities: place.capabilities });
  const ladder = windowLadder({
    bytes, facts: file.header?.facts ?? null, ...(model?.contextTokens ? { catalogMax: model.contextTokens } : {}), profiles, ...(card ? { card } : {}), hw: place.hardware,
    ...(fileId ? { file: fileId } : {}), slots: p.settings.concurrentRequests ?? 1,
    ...(p.settings.kvCacheType ? { kvCacheType: p.settings.kvCacheType } : {}),
    ...(p.settings.ubatch ? { ubatch: p.settings.ubatch } : {}),
    ...(faPlan.value ? { flashAttention: faPlan.value } : {}),
    wide: true,
  });
  const tightOnly = !!ladder.needsChoice;
  if (tightOnly) delete input.contextTokens;
  else input.contextTokens = ladder.chosen;
  if (faPlan.emit && faPlan.value) input.flashAttention = faPlan.value;
  else {
    delete input.flashAttention;
    if (faPlan.note) lines.push(faPlan.note);
  }
  const own = p.settings.contextTokens;
  const note = tightOnly
    ? `No starting window was set: ${ladder.note}`
    : `The window starts at ${tokens(ladder.chosen)}: ${ladder.note}${own && own !== ladder.chosen ? ` This profile ${measuredRuns(p).length ? 'was measured at' : 'names'} ${tokens(own)} tokens; press it below to use that instead.` : ''}`;
  return { from: p.name, input, lines, windows: { note, ...(tightOnly ? { needsChoice: true as const } : {}), options: ladder.options.map((o) => ({ tokens: o.tokens, label: windowChip(o), ...(o.tight ? { tight: true as const } : {}) })) } };
}

/** A window as a small choice beside the launch profile form's field: its size, whether it fits, and how that is known. */
export const windowChip = (o: WindowChoice): string => `${tokens(o.tokens)}${o.spilled ? ' · went over this card when measured' : `${o.fits ? (o.tight ? ' · tight, may spill' : ' · fits') : o.known ? ' · unlikely to fit' : ' · not known'}${windowHow(o) ? ` · ${windowHow(o)}` : o.measured ? ' · measured' : ''}`}`;

// ------------------------------------------------------------------------------------------------ the owner's own files (C6)

/** Engines › Your catalog files: the files with their entries, Remove, and Add a catalog file. */
export function CatalogFilesSection({ visible, onChanged }: { visible: boolean; onChanged?: () => void }) {
  const { report, error, load } = useCatalog(visible);
  const [busy, setBusy] = useState<string>();
  const [result, setResult] = useState<FilesResult>();
  const add = (name: string, content: string) => {
    setBusy('add');
    setResult(undefined);
    wsApi
      .addCatalogFile(name, content)
      .then((r) => setResult({ added: r }))
      .catch((err) => setResult({ error: (err as Error).message }))
      .finally(() => (setBusy(undefined), void load(), onChanged?.()));
  };
  const remove = (name: string) => {
    setBusy(`remove:${name}`);
    setResult(undefined);
    wsApi
      .removeCatalogFile(name)
      .then((r) => setResult({ removed: r.removed }))
      .catch((err) => setResult({ error: (err as Error).message }))
      .finally(() => (setBusy(undefined), void load(), onChanged?.()));
  };
  return <CatalogFilesView files={report?.files} error={error} busy={busy} result={result} onAdd={add} onRemove={remove} />;
}

export type FilesResult = { added: CatalogFileAdded } | { removed: string } | { error: string };

export function CatalogFilesView({ files, error, busy, result, onAdd, onRemove }: { files?: CatalogReport['files']; error?: string; busy?: string; result?: FilesResult; onAdd?: (name: string, content: string) => void; onRemove?: (name: string) => void }) {
  const [asking, setAsking] = useState<string>();
  const [reading, setReading] = useState<string>();
  const pick = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setReading(undefined);
    if (file.size > 1024 * 1024) return setReading(`${file.name} is larger than 1 MiB, so it was not sent.`);
    void file.text().then((text) => onAdd?.(file.name, text), () => setReading(`${file.name} could not be read in the page.`));
  };
  return (
    <div className="lc-files" aria-label="Your catalog files">
      <h4>Your catalog files</h4>
      {error ? <p className="sy-bad tiny" role="alert">The catalog could not be read: {error}</p> : !files ? <p className="faint tiny">Reading the catalog…</p> : files.length ? (
        <ul className="lc-file-list" aria-label="Catalog files">
          {files.map((f) => (
            <li key={f.name} className="lc-file">
              <code className="sy-path">{f.name}</code>
              <span className="faint">{f.entries === 1 ? '1 entry' : `${f.entries} entries`}</span>
              {asking === f.name ? (
                <span className="tiny">
                  {`Remove ${f.name}? Its entries leave the catalog. `}
                  <button type="button" className="ide-link" disabled={busy === `remove:${f.name}`} onClick={() => (setAsking(undefined), onRemove?.(f.name))}>
                    {busy === `remove:${f.name}` ? 'Removing…' : `Remove ${f.name}`}
                  </button>{' '}
                  <button type="button" className="ide-link" onClick={() => setAsking(undefined)}>
                    Keep it
                  </button>
                </span>
              ) : (
                <button type="button" className="ide-link" disabled={!!busy} onClick={() => setAsking(f.name)}>
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="faint tiny">None yet.</p>
      )}
      <p className="lc-file-add">
        <label className={`btn sm${busy ? ' disabled' : ''}`} aria-disabled={busy ? true : undefined}>
          {busy === 'add' ? 'Adding…' : 'Add a catalog file'}
          <input type="file" accept=".json,application/json" className="lc-file-input" disabled={!!busy} aria-label="Add a catalog file" onChange={pick} />
        </label>
        <span className="faint tiny">A .json file of engines, models and profiles, checked first: adding a file adds entries; it installs, downloads and starts nothing.</span>
      </p>
      {reading ? (
        <p className="sy-bad tiny" role="alert">
          {reading}
        </p>
      ) : null}
      {result && 'added' in result ? (
        result.added.written ? (
          <p className="sy-ok tiny" role="status">{`Added ${result.added.name}: ${result.added.entries === 1 ? '1 entry' : `${result.added.entries} entries`}.`}</p>
        ) : (
          <div className="sy-bad tiny" role="alert">
            <p>{`${result.added.name} was not added; nothing was written:`}</p>
            <ul className="lc-problems">
              {result.added.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        )
      ) : null}
      {result && 'removed' in result ? <p className="sy-ok tiny" role="status">{`Removed ${result.removed}.`}</p> : null}
      {result && 'error' in result ? (
        <p className="sy-bad tiny" role="alert">
          {result.error}
        </p>
      ) : null}
    </div>
  );
}
