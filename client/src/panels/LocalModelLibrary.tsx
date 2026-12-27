import { BrowsePath } from '../setup/BrowsePath';
import { useCallback, useEffect, useId, useState } from 'react';
import { wsApi } from '../workspaces/api';
import { relTime } from '../components/ui';
import { TIGHT_WORDS, type HardwareProfile } from '@shared/local-hardware';
import { DEFAULT_FIT_WINDOW, archOf, downloadActive, fileNameFromUrl, fileNameProblem, modelFit, normaliseSha256, recordWords, setActive, urlProblem, type DownloadInput, type DownloadView, type LibraryFolder, type LibraryModel, type LibraryReport, type ModelFit, type PartialDownload, type SetFileView, type SetInput, type SetView } from '@shared/local-models';
import { repoFolderName, repoProblem, revisionProblem, setFilesOf, type HfTokenRole, type HubAuthView, type HubChoice, type HubLook } from '@shared/local-hub';
import type { FlashAttention } from '@shared/local-catalog';
import { planFlashAttention } from '@shared/local-calibration-runs';

/**
 * Local models › Models (upgrade plan 4.3, 2026-11-10): the model manager. The folders the user added (none until
 * then, and the first step says so), each with its models' size, the folder's whole size and its drive's free space; each
 * model with its size, what its GGUF header says (architecture, parameters, quantisation, window), whether it is likely
 * to fit this PC (an estimate, with what it rests on) and the launch profiles that name it; a download form with its
 * progress and Cancel; parts kept from a download that stopped, with Resume and Discard. The fit is worked out here from
 * the hardware reading the panel already has (shared/local-models.ts, modelFit). Removing a model file is not offered.
 *
 * From Hugging Face (cockpit plan C3, 2026-11-22): a repository and an optional revision, Look (one read of its file
 * list), then its choices as rows (a radio, the quantisation, its files and size, a short fit word; the chosen one's whole
 * estimate under the list), its vision projectors as optional boxes, the set's files and total, the library folder and its
 * drive's free space, and Download set. While a set runs: the file it is on, "file 2 of 5", the whole set's bytes and
 * Cancel; when it ends, what was saved and verified, or which file failed and why. Nothing is chosen for the person.
 */

const MIB = 1024 ** 2, GIB = 1024 ** 3;
export const bytesText = (n: number | null | undefined): string => (n === null || n === undefined ? 'unknown' : n >= GIB / 10 ? `${(n / GIB).toFixed(n >= 100 * GIB ? 0 : 1)} GiB` : n >= MIB ? `${(n / MIB).toFixed(1)} MiB` : `${n.toLocaleString('en-US')} bytes`);
/** Plain time-left estimate from remaining bytes and recent bytes/s, or null when speed is unknown. */
export function etaText(remainingBytes: number, bytesPerSecond: number | null | undefined): string | null {
  if (!bytesPerSecond || bytesPerSecond <= 0 || remainingBytes <= 0) return null;
  const sec = Math.ceil(remainingBytes / bytesPerSecond);
  if (sec < 60) return `~${sec} s left`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60), s = sec % 60;
    return m >= 10 || s === 0 ? `~${Math.round(sec / 60)} min left` : `~${m} min ${s} s left`;
  }
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return m ? `~${h} h ${m} min left` : `~${h} h left`;
}
const tokens = (n: number) => n.toLocaleString('en-US');
export const paramsText = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} billion parameters` : n >= 1e6 ? `${Math.round(n / 1e6)} million parameters` : `${n.toLocaleString('en-US')} parameters`);

type Busy = string | undefined;

export function ModelsSection({ visible, hardware }: { visible: boolean; hardware?: HardwareProfile }) {
  const [report, setReport] = useState<LibraryReport>();
  const [error, setError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [busy, setBusy] = useState<Busy>();
  const [look, setLook] = useState<HubLook>();
  const [hubError, setHubError] = useState<string>();
  const [hubSetError, setHubSetError] = useState<string>();
  const [hubAuth, setHubAuth] = useState<HubAuthView>();
  const [hubAuthError, setHubAuthError] = useState<string>();
  const load = useCallback((fresh = false) => wsApi.localModels(fresh).then((r) => (setReport(r), setError(undefined))).catch((err) => setError((err as Error).message)), []);
  const loadAuth = useCallback(() => wsApi.hubAuth().then((r) => setHubAuth(r)).catch(() => undefined), []);
  useEffect(() => {
    if (visible) { void load(); void loadAuth(); }
  }, [visible, load, loadAuth]);
  const active = downloadActive(report?.download) || setActive(report?.set);
  useEffect(() => {
    if (!visible || !active) return;
    const t = setInterval(() => {
      void wsApi
        .localModelDownload()
        .then((r) => {
          setReport((prev) => (prev ? { ...prev, download: r.download, set: r.set ?? prev.set } : prev));
          if (!downloadActive(r.download) && !setActive(r.set)) void load(true);
        })
        .catch(() => undefined);
    }, 1000);
    return () => clearInterval(t);
  }, [visible, active, load]);
  /** Run an action; its error is shown at the top (or where `shown` puts it), and the library is read again either way.
   * Resolves whether it worked. */
  const act = (key: string, fn: () => Promise<unknown>, shown: (message: string | undefined) => void = setActionError): Promise<boolean> => {
    setBusy(key);
    shown(undefined);
    return fn()
      .then(() => true)
      .catch((err) => (shown((err as Error).message), false))
      .finally(() => (setBusy(undefined), void load(true)));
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
  const runAuth = (key: string, fn: () => Promise<HubAuthView>): Promise<boolean> => {
    setBusy(key);
    setHubAuthError(undefined);
    return fn()
      .then((v) => (setHubAuth(v), true))
      .catch((err) => (setHubAuthError((err as Error).message), false))
      .finally(() => setBusy(undefined));
  };
  return (
    <ModelsView
      report={report}
      error={error}
      actionError={actionError}
      busy={busy}
      hardware={hardware}
      onAddFolder={(p) => act('add', () => wsApi.localModelFolder({ add: p }))}
      onRemoveFolder={(p) => void act(`remove:${p}`, () => wsApi.localModelFolder({ remove: p }))}
      onDownload={(input) => act('download', () => wsApi.startModelDownload(input))}
      onCancel={() => void act('cancel', () => wsApi.cancelModelDownload())}
      onDiscard={(folder, name) => void act(`discard:${folder}:${name}`, () => wsApi.discardModelPart(folder, name))}
      onRefresh={() => void load(true)}
      hub={{ look, error: hubError, setError: hubSetError }}
      onHubLook={lookUp}
      onSetDownload={(input) => act('set', () => wsApi.startModelSet(input), setHubSetError)}
      onSetCancel={() => void act('set-cancel', () => wsApi.cancelModelSet(), setHubSetError)}
      hubAuth={hubAuth}
      hubAuthError={hubAuthError}
      onHubAuthSave={(token) => runAuth('hf-auth-save', () => wsApi.saveHubAuth(token))}
      onHubAuthCheck={() => void runAuth('hf-auth-check', () => wsApi.checkHubAuth())}
      onHubAuthClear={() => void runAuth('hf-auth-clear', () => wsApi.clearHubAuth())}
    />
  );
}

interface ViewProps {
  report?: LibraryReport;
  error?: string;
  actionError?: string;
  busy?: Busy;
  hardware?: HardwareProfile;
  onAddFolder?: (path: string) => Promise<boolean>;
  onRemoveFolder?: (path: string) => void;
  onDownload?: (input: DownloadInput) => Promise<boolean>;
  onCancel?: () => void;
  onDiscard?: (folder: string, fileName: string) => void;
  onRefresh?: () => void;
  /** From Hugging Face: the last look, the look's error and the set's own error. */
  hub?: { look?: HubLook; error?: string; setError?: string; initialChoice?: string };
  onHubLook?: (repo: string, revision: string) => void;
  onSetDownload?: (input: SetInput) => Promise<boolean>;
  onSetCancel?: () => void;
  /** Optional user-supplied Hugging Face token state (never the token itself). */
  hubAuth?: HubAuthView;
  hubAuthError?: string;
  onHubAuthSave?: (token: string) => Promise<boolean>;
  onHubAuthCheck?: () => void;
  onHubAuthClear?: () => void;
}

/** The Models part as drawn (tests render it directly). */
export function ModelsView({ report, error, actionError, busy, hardware, onAddFolder, onRemoveFolder, onDownload, onCancel, onDiscard, onRefresh, hub, onHubLook, onSetDownload, onSetCancel, hubAuth, hubAuthError, onHubAuthSave, onHubAuthCheck, onHubAuthClear }: ViewProps) {
  const [windowTokens, setWindowTokens] = useState(DEFAULT_FIT_WINDOW);
  if (error) return <p className="sy-bad" role="alert">The model library could not be read: {error}</p>;
  if (!report) return <p className="faint">Reading the model library…</p>;
  const none = !report.folders.length;
  return (
    <div className="sy-na" aria-label="Models">
      <h4>Models</h4>
      {actionError ? <p className="sy-bad" role="alert">{actionError}</p> : null}
      {none ? (
        <p>First step: add the folder where your model files are kept, or an empty folder for downloads to go into. Lattice Aspect looks only in the folders you add.</p>
      ) : (
        <>
          <p className="tiny">
            <label>
              Window for the estimate <input className="input" type="number" min={512} max={4194304} step={1024} value={windowTokens} aria-label="Window for the estimate, in tokens" onChange={(e) => setWindowTokens(Math.max(0, Math.floor(Number(e.target.value) || 0)))} /> tokens
            </label>
          </p>
          <ul className="pf-crew" aria-label="Model folders">
            {report.folders.map((f) => (
              <FolderRow key={f.path} folder={f} models={report.models.filter((m) => m.folder === f.path)} busy={busy} hardware={hardware} windowTokens={windowTokens} {...(report.engineCapabilities ? { capabilities: report.engineCapabilities } : {})} download={report.download} onRemove={onRemoveFolder} onDiscard={onDiscard} onResume={onDownload} />
            ))}
          </ul>
        </>
      )}
      <FolderForm first={none} busy={busy === 'add'} onAdd={onAddFolder} />
      {hubAuth || onHubAuthSave ? <HubAuthPart auth={hubAuth} error={hubAuthError} busy={busy} onSave={onHubAuthSave} onCheck={onHubAuthCheck} onClear={onHubAuthClear} /> : null}
      {!none ? <DownloadPart folders={report.folders.map((f) => f.path)} download={report.download} busy={busy} onDownload={onDownload} onCancel={onCancel} /> : null}
      {!none ? <HubPart folders={report.folders} look={hub?.look} error={hub?.error} setError={hub?.setError} initialChoice={hub?.initialChoice} set={report.set ?? null} download={report.download} busy={busy} onLook={onHubLook} onDownload={onSetDownload} onCancel={onSetCancel} /> : null}
      {report.notes.filter((n) => !(none && /No folder/.test(n))).map((n) => (
        <p key={n} className="faint tiny">{n}</p>
      ))}
      <p className="faint tiny">
        <span title={new Date(report.at).toLocaleString()}>Looked {relTime(report.at)}, kept 15 seconds. </span>
        <button type="button" className="ide-link" onClick={onRefresh}>
          Look again
        </button>
      </p>
      <p className="faint tiny">Only GGUF headers are read, and only as far as their facts (never the weights). The fit is an estimate from the file's size, its header and this PC's hardware reading; only running the model shows its real memory use and speed. Lattice Aspect never removes a model file: remove one yourself in Explorer.</p>
    </div>
  );
}

function FolderRow({ folder: f, models, busy, hardware, windowTokens, capabilities, download, onRemove, onDiscard, onResume }: { folder: LibraryFolder; models: LibraryModel[]; busy?: Busy; hardware?: HardwareProfile; windowTokens: number; capabilities?: { flashAttention: boolean }; download: DownloadView | null; onRemove?: (path: string) => void; onDiscard?: (folder: string, name: string) => void; onResume?: (input: DownloadInput) => Promise<boolean> }) {
  const running = downloadActive(download);
  return (
    <li className="pf-member" aria-label={`Folder ${f.path}`}>
      <div className="pf-member-head">
        <b className="sy-path" title={f.path}>
          {f.path}
        </b>
        <span className="grow" />
        <button type="button" className="ide-link" disabled={!!busy || (running && download?.folder === f.path)} onClick={() => onRemove?.(f.path)} title="Takes it off the list; its files are not touched">
          Remove from the library
        </button>
      </div>
      {f.state !== 'ok' ? <p className="sy-warn tiny">{f.problem}</p> : null}
      <dl className="sy-dl">
        <dt>Models</dt>
        <dd>{`${f.modelCount} ${f.modelCount === 1 ? 'model' : 'models'}, ${bytesText(f.modelBytes)}`}</dd>
        <dt>Folder</dt>
        <dd>{`${bytesText(f.folderBytes)} in ${f.fileCount.toLocaleString('en-US')} ${f.fileCount === 1 ? 'file' : 'files'}`}</dd>
        <dt>Drive</dt>
        <dd>{f.drive.freeBytes !== null ? `${bytesText(f.drive.freeBytes)} free of ${bytesText(f.drive.totalBytes)}` : (f.drive.note ?? 'unknown')}</dd>
      </dl>
      {f.partial ? <p className="faint tiny">{f.partial}</p> : null}
      {f.state === 'ok' && f.problem ? <p className="faint tiny">{f.problem}</p> : null}
      {models.length ? (
        <ul className="pf-crew" aria-label={`Models in ${f.path}`}>
          {models.map((m) => (
            <ModelRow key={m.id} model={m} hardware={hardware} windowTokens={windowTokens} {...(capabilities ? { capabilities } : {})} />
          ))}
        </ul>
      ) : f.state === 'ok' ? (
        <p className="faint tiny">No model files here yet (.gguf, .safetensors).</p>
      ) : null}
      {f.partials.map((p) => (
        <PartialRow key={p.path} folder={f.path} part={p} busy={busy} running={running} onDiscard={onDiscard} onResume={onResume} />
      ))}
    </li>
  );
}

function PartialRow({ folder, part: p, busy, running, onDiscard, onResume }: { folder: string; part: PartialDownload; busy?: Busy; running: boolean; onDiscard?: (folder: string, name: string) => void; onResume?: (input: DownloadInput) => Promise<boolean> }) {
  if (p.set)
    return (
      <p className="tiny" aria-label={`Part of ${p.fileName}`}>
        {`${p.fileName}: ${bytesText(p.bytes)}${p.totalBytes ? ` of ${bytesText(p.totalBytes)}` : ''} kept from the set from ${p.set}. Look at ${p.set} again and Download set with the same choice to resume it.`}
      </p>
    );
  return (
    <p className="tiny" aria-label={`Part of ${p.fileName}`}>
      {`${p.fileName}: ${bytesText(p.bytes)}${p.totalBytes ? ` of ${bytesText(p.totalBytes)}` : ''} kept from a download that stopped.`}{' '}
      <button type="button" className="ide-link" disabled={!!busy || running} onClick={() => void onResume?.({ url: p.url, folder, fileName: p.fileName })}>
        Resume
      </button>{' '}
      <button type="button" className="ide-link" disabled={!!busy || running} onClick={() => onDiscard?.(folder, p.fileName)}>
        Discard
      </button>
    </p>
  );
}

const FIT_TONE: Record<ModelFit['verdict'], string | undefined> = { 'one-card': 'sy-ok', 'across-cards': 'sy-ok', 'part-on-processor': undefined, 'processor-only': undefined, no: 'sy-warn', unknown: 'faint' };

/** The fit for a library model, or why there is none (P2/P3: passes verified single-file SHA-256 and planned flash attention). */
export function libraryFit(m: LibraryModel, hardware: HardwareProfile | undefined, windowTokens: number, opts: { capabilities?: { flashAttention: boolean } | null; flashAttention?: FlashAttention } = {}): ModelFit | string {
  if (m.role === 'projector') return 'A vision projector: it is loaded beside a model, never on its own, so it has no fit of its own.';
  if (m.format !== 'gguf') return 'Not estimated: only GGUF files are read.';
  if (m.parts.expected && m.parts.found < m.parts.expected) return 'Not estimated: some of its files are missing.';
  const f = m.header?.facts;
  const singleSha = !(m.parts.expected && m.parts.expected > 1) && m.record?.verified && m.record.holds ? m.record.sha256 : null;
  const fa = opts.flashAttention ?? planFlashAttention({ capabilities: opts.capabilities }).value;
  return modelFit(
    { bytes: m.bytes, sha256: singleSha, parameters: f?.parameters ?? null, quantization: f?.quantization ?? null, architecture: f?.architecture ?? null, hybrid: f?.hybrid ?? null, arch: archOf(f), contextLength: f?.contextLength ?? null },
    hardware,
    { contextTokens: windowTokens, ...(fa ? { flashAttention: fa } : {}) },
  );
}

export function ModelRow({ model: m, hardware, windowTokens, capabilities }: { model: LibraryModel; hardware?: HardwareProfile; windowTokens: number; capabilities?: { flashAttention: boolean } }) {
  const f = m.header?.facts;
  // the walk's build's cached --help (the models report carries it): flash attention planned as the walk plans it (P2)
  const fit = libraryFit(m, hardware, windowTokens, capabilities ? { capabilities } : {});
  const facts = [
    f?.architecture,
    f?.parameters ? paramsText(f.parameters) : f?.sizeLabel ? `${f.sizeLabel} (its label)` : undefined,
    f?.quantization ? `${f.quantization}${f.quantSource === 'file name' ? ' (from its name)' : ''}` : undefined,
    f?.contextLength ? `up to ${tokens(f.contextLength)} tokens` : undefined,
    m.parts.expected && m.parts.expected > 1 ? `${m.parts.found} of ${m.parts.expected} files` : undefined,
  ].filter(Boolean);
  return (
    <li className="pf-member" aria-label={`Model ${m.fileName}`}>
      <div className="pf-member-head">
        <b title={m.path}>{f?.name ?? m.fileName}</b>
        <span className="faint"> · {bytesText(m.bytes)}</span>
        <span className="grow" />
        <span className="faint tiny">{m.relative}</span>
      </div>
      {facts.length ? <p className="tiny">{facts.join(' · ')}</p> : null}
      {m.header && m.header.state !== 'read' ? <p className="sy-warn tiny">Its header was not read: {m.header.reason}</p> : null}
      {f?.notes.map((n) => (
        <p key={n} className="faint tiny">{n}</p>
      ))}
      {m.record ? <p className={`tiny ${m.record.verified && !m.record.holds ? 'sy-warn' : 'faint'}`}>{recordWords(m)}</p> : null}
      {m.usedBy.length ? <p className="tiny">Used by {m.usedBy.map((u) => `${u.name} (${u.state})`).join(', ')}.</p> : <p className="faint tiny">No launch profile uses it.</p>}
      {typeof fit === 'string' ? (
        <p className="faint tiny">{fit}</p>
      ) : (
        <>
          <p className={`tiny ${fit.tight ? 'sy-warn' : (FIT_TONE[fit.verdict] ?? '')}`.trim()} role="status">
            Estimate: {fit.headline}
          </p>
          {fit.tight ? <p className="sy-warn tiny">{TIGHT_WORDS}</p> : null}
          <details className="faint tiny">
            <summary>How this was worked out</summary>
            <ul>
              {fit.lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
            <p>Based on:</p>
            <ul>
              {fit.basedOn.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
            <p>What cannot be known without loading it:</p>
            <ul>
              {fit.cannotKnow.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </details>
        </>
      )}
    </li>
  );
}

/** Add a folder to the library (also drawn by Set up a local model, cockpit plan C7). */
export function FolderForm({ first, busy, onAdd }: { first: boolean; busy: boolean; onAdd?: (path: string) => Promise<boolean> }) {
  const [value, setValue] = useState('');
  const submit = () => void onAdd?.(value.trim()).then((ok) => ok && setValue(''));
  return (
    <form className="sy-dl" aria-label="Add a model folder" onSubmit={(e) => (e.preventDefault(), submit())}>
      <label>
        {first ? 'Model folder' : 'Add a folder'} <input className="input" value={value} placeholder="Full path, such as D:\Models" onChange={(e) => setValue(e.target.value)} />
      </label>
      <BrowsePath disabled={busy} initialPath={value} onPick={setValue} />
      <p>
        <button type="submit" className="ide-link" disabled={busy || !value.trim()}>
          {busy ? 'Adding…' : 'Add the folder'}
        </button>
      </p>
    </form>
  );
}

function DownloadPart({ folders, download: d, busy, onDownload, onCancel }: { folders: string[]; download: DownloadView | null; busy?: Busy; onDownload?: (input: DownloadInput) => Promise<boolean>; onCancel?: () => void }) {
  const [url, setUrl] = useState('');
  const [folder, setFolder] = useState(folders[0] ?? '');
  const [name, setName] = useState('');
  const [sha, setSha] = useState('');
  const active = downloadActive(d);
  const chosenFolder = folders.includes(folder) ? folder : (folders[0] ?? '');
  const fileName = name.trim() || (url.trim() ? (fileNameFromUrl(url) ?? '') : '');
  const problem = url.trim() ? (urlProblem(url) ?? (fileName ? fileNameProblem(fileName) : 'The address does not end in a file name; give one.') ?? (sha.trim() && !normaliseSha256(sha) ? 'A SHA-256 checksum is 64 hexadecimal digits.' : undefined)) : undefined;
  const submit = () => void onDownload?.({ url: url.trim(), folder: chosenFolder, ...(name.trim() ? { fileName: name.trim() } : {}), ...(sha.trim() ? { sha256: sha.trim() } : {}) }).then((ok) => ok && (setUrl(''), setName(''), setSha('')));
  return (
    <div aria-label="Download a model">
      <h4>Download a model</h4>
      {d && !d.set ? <DownloadProgress d={d} busy={busy} onCancel={onCancel} /> : null}
      <form className="sy-dl" aria-label="Download form" onSubmit={(e) => (e.preventDefault(), submit())}>
        <label>
          Address <input className="input" value={url} placeholder="https://… ending in .gguf" onChange={(e) => setUrl(e.target.value)} />
        </label>
        <label>
          Into{' '}
          <select className="select sm" value={chosenFolder} onChange={(e) => setFolder(e.target.value)}>
            {folders.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <label>
          File name <input className="input" value={name} placeholder={fileName || 'from the address'} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          SHA-256 <input className="input" value={sha} placeholder="optional: the checksum its publisher gives" onChange={(e) => setSha(e.target.value)} />
        </label>
        {problem ? <p className="sy-warn tiny">{problem}</p> : null}
        <p className="faint tiny">Before anything is written: the server must say the file's size, the drive must have room for it with 1 GiB spare, and the name must be free (nothing is overwritten). Without a checksum, from you or the server, only the size is checked, and the result says so.</p>
        <p>
          <button type="submit" className="ide-link" disabled={!!busy || active || !url.trim() || !!problem || !chosenFolder}>
            {busy === 'download' ? 'Starting…' : 'Download'}
          </button>
        </p>
      </form>
    </div>
  );
}

const STATE_TONE: Partial<Record<DownloadView['state'], string>> = { done: 'sy-ok', failed: 'sy-bad', cancelled: 'faint', stopped: 'faint' };

/** A checksum's source, in the words of "It must have the SHA-256 …". */
const shaFrom = (c: DownloadView['checksum']) => (c.source === 'you' ? 'you gave' : c.source === 'list' ? `in ${c.sourceDetail ?? 'the list'}` : `offered by ${c.sourceDetail ?? 'the server'}`);

export function DownloadProgress({ d, busy, onCancel, bare }: { d: DownloadView; busy?: Busy; onCancel?: () => void; /** A set's file: its Cancel is the set's. */ bare?: boolean }) {
  const active = downloadActive(d);
  const pct = d.totalBytes ? Math.max(0, Math.min(100, (100 * d.receivedBytes) / d.totalBytes)) : null;
  const words = { connecting: 'Asking the server', downloading: 'Downloading', verifying: 'Checking', done: 'Downloaded', failed: 'Failed', cancelled: 'Cancelled', stopped: 'Stopped' }[d.state];
  return (
    <div className="sy-meter" aria-label={`Download of ${d.fileName}`}>
      <div className="sy-meter-head">
        <span>
          {words}: {d.fileName}
        </span>
        <b>{pct === null ? '…' : `${pct.toFixed(pct >= 10 ? 0 : 1)} %`}</b>
      </div>
      {active || d.state === 'done' ? (
        <div className="sy-bar" role="progressbar" aria-label={`Downloaded of ${d.fileName}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct === null ? undefined : Math.round(pct)}>
          <i style={{ width: `${pct ?? 0}%` }} />
        </div>
      ) : null}
      <p className="tiny">
        {`${bytesText(d.receivedBytes)} of ${bytesText(d.totalBytes)}`}
        {d.bytesPerSecond ? ` · ${bytesText(d.bytesPerSecond)}/s` : ''}
        {active && d.totalBytes && d.bytesPerSecond && d.receivedBytes < d.totalBytes ? ` · ${etaText(d.totalBytes - d.receivedBytes, d.bytesPerSecond)}` : ''}
        {d.resumedFrom ? ` · resumed from ${bytesText(d.resumedFrom)}` : ''} · from <span className="sy-path">{d.source}</span>
      </p>
      {d.checksum.expected && active ? <p className="faint tiny">{`It must have the SHA-256 ${shaFrom(d.checksum)}: ${d.checksum.expected.slice(0, 16)}…`}</p> : null}
      {d.detail ? (
        <p className={`tiny ${STATE_TONE[d.state] ?? ''}`.trim()} role={d.state === 'failed' ? 'alert' : undefined}>
          {d.detail}
        </p>
      ) : null}
      {active && !bare ? (
        <p>
          <button type="button" className="ide-link" disabled={busy === 'cancel'} onClick={onCancel}>
            {busy === 'cancel' ? 'Cancelling…' : 'Cancel'}
          </button>
        </p>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- from Hugging Face

/** A choice's fit in a few words for its row; the chosen one's whole estimate is shown under the list. */
const FIT_WORD: Record<ModelFit['verdict'], string> = { 'one-card': 'Weights fit on one card', 'across-cards': 'Weights fit across cards', 'part-on-processor': 'Part on the processor', 'processor-only': 'Processor only', no: 'Unlikely to fit', unknown: 'Fit not known' };
/** A choice's size, fine enough to tell neighbouring quantisations apart: whole MiB under 1 GiB, two decimals under 100 GiB. */
export const choiceSize = (n: number | null | undefined): string => (n === null || n === undefined ? 'unknown' : n < GIB ? `${Math.max(1, Math.round(n / MIB)).toLocaleString('en-US')} MiB` : n < 100 * GIB ? `${(n / GIB).toFixed(2)} GiB` : bytesText(n));
const filesWord = (c: HubChoice) => `${c.parts ? `${c.parts.found} of ${c.parts.expected} files` : '1 file'}${c.folder ? ` in ${c.folder}/` : ''}`;
/** The free space a set leaves on its drive, as the downloader keeps it (1 GiB). */
const RESERVE = GIB;

interface HubProps {
  folders: LibraryFolder[];
  look?: HubLook;
  error?: string;
  setError?: string;
  initialChoice?: string;
  set: SetView | null;
  download: DownloadView | null;
  busy?: Busy;
  onLook?: (repo: string, revision: string) => void;
  onDownload?: (input: SetInput) => Promise<boolean>;
  onCancel?: () => void;
}

/** The From Hugging Face block (tests render it through ModelsView). */
export function HubPart({ folders, look, error, setError, initialChoice, set, download, busy, onLook, onDownload, onCancel }: HubProps) {
  const [repo, setRepo] = useState(look?.repo ?? '');
  const [revision, setRevision] = useState(look && look.revision !== 'main' ? look.revision : '');
  const [choiceId, setChoiceId] = useState<string | undefined>(initialChoice);
  const [picked, setPicked] = useState<string[]>([]);
  const [folder, setFolder] = useState(folders[0]?.path ?? '');
  const [checkExisting, setCheckExisting] = useState(false);
  const headId = useId();
  const running = setActive(set) || downloadActive(download);
  const problem = repo.trim() ? (repoProblem(repo) ?? revisionProblem(revision.trim())) : undefined;
  const offered = look?.choices.filter((c) => c.offered) ?? [];
  const choice = offered.find((c) => c.id === choiceId);
  const projectors = look?.projectors.filter((p) => p.offered && picked.includes(p.path)) ?? [];
  const files = choice ? setFilesOf(choice, projectors) : [];
  const total = files.reduce((n, f) => n + f.bytes, 0);
  const chosenFolder = folders.some((f) => f.path === folder) ? folder : (folders[0]?.path ?? '');
  const free = folders.find((f) => f.path === chosenFolder)?.drive.freeBytes ?? null;
  const short = !!choice && free !== null && total + RESERVE > free;
  const submitLook = (e?: { preventDefault: () => void }) => (e?.preventDefault(), onLook?.(repo.trim(), revision.trim()));
  const downloadSet = () => {
    if (!look || !choice) return;
    void onDownload?.({ repo: look.repo, revision: look.sha, files, folder: chosenFolder, ...(checkExisting ? { checkExisting: true } : {}) });
  };
  return (
    <div className="lp-form" aria-label="From Hugging Face">
      <form className="lp-sec" onSubmit={submitLook}>
        <h5 className="lp-h">From Hugging Face</h5>
        <div className="lp-grid">
          <label className="lp-field s3">
            <span className="lp-cap">Repository</span>
            <input className="input" value={repo} placeholder="owner/name" aria-label="Repository" onChange={(e) => setRepo(e.target.value)} />
          </label>
          <label className="lp-field s2">
            <span className="lp-cap">Revision</span>
            <input className="input" value={revision} placeholder="main" aria-label="Revision" onChange={(e) => setRevision(e.target.value)} />
          </label>
          <div className="lp-act s1">
            <button type="submit" className="btn sm" disabled={!repo.trim() || !!problem || busy === 'look'}>
              {busy === 'look' ? 'Looking…' : 'Look'}
            </button>
          </div>
          {problem ? <p className="sy-warn tiny s6">{problem}</p> : null}
          {error ? (
            <p className="sy-bad tiny s6" role="alert">
              {error}
            </p>
          ) : null}
          <p className="faint tiny s6">Public repositories need no token. Gated or private repositories use your optional token above (sent to huggingface.co only). Nothing is downloaded until you click Download set.</p>
        </div>
      </form>
      {look ? (
        <div className="lp-sec" role="group" aria-labelledby={headId}>
          <h5 className="lp-h" id={headId}>
            Choices
          </h5>
          <p className="tiny">
            <b>{look.repo}</b>{' '}
            {[`at ${look.sha.slice(0, 10)}${look.revision !== look.sha ? ` (${look.revision})` : ''}`, look.licence ? `licence ${look.licence}` : 'licence not stated', look.gated ? `gated (${look.gated})` : 'public', `${look.fileCount.toLocaleString('en-US')} ${look.fileCount === 1 ? 'file' : 'files'}`].join(' · ')}
          </p>
          {look.gated ? (
            <p className="sy-warn tiny">
              {offered.length
                ? `Gated (${look.gated}): your saved Hugging Face token will be sent to huggingface.co only. Make sure you have accepted its terms on Hugging Face.`
                : `Gated (${look.gated}): accept its terms on Hugging Face and connect a read-only Hugging Face token above.`}
            </p>
          ) : null}
          {look.problem ? <p className="sy-warn tiny">{look.problem}</p> : null}
          {look.choices.length ? (
            <div className="lp-devs" role="radiogroup" aria-label="Choices">
              {look.choices.map((c) => (
                <label key={c.id} className="lp-dev" title={c.offered ? c.fit?.headline : c.why} aria-label={`Choice ${c.label}`}>
                  <input type="radio" name={`${headId}-choice`} checked={choiceId === c.id && c.offered} disabled={!c.offered || running} onChange={() => setChoiceId(c.id)} />
                  <span className="lp-dev-name">{c.label}</span>
                  <span className="lp-dev-mem">{filesWord(c)}</span>
                  <span className="lp-dev-mem">{choiceSize(c.totalBytes)}</span>
                  <span />
                  <span className={`lp-dev-fit ${c.offered ? (c.fit ? (c.fit.tight ? 'sy-warn' : (FIT_TONE[c.fit.verdict] ?? '')) : 'faint') : 'faint'}`.trim()}>{c.offered ? (c.fit ? (c.fit.tight ? 'Tight, may spill' : FIT_WORD[c.fit.verdict]) : 'Fit not known') : `Not offered: ${c.why}`}</span>
                </label>
              ))}
              <p className="lp-devs-cap faint tiny">Each fit is an estimate from the size alone: nothing is downloaded yet, so the model's header is not read and the context's memory is not counted.</p>
            </div>
          ) : null}
          {choice?.fit ? <FitLine fit={choice.fit} label={choice.label} /> : null}
          {look.projectors.length ? (
            <div className="lp-devs" role="group" aria-label="Vision projectors">
              {look.projectors.map((p) => (
                <label key={p.path} className="lp-dev" title={p.why} aria-label={`Projector ${p.path}`}>
                  <input type="checkbox" checked={picked.includes(p.path) && p.offered} disabled={!p.offered || running} onChange={(e) => setPicked((now) => (e.target.checked ? [...now.filter((x) => x !== p.path), p.path] : now.filter((x) => x !== p.path)))} />
                  <span className="lp-dev-name">{p.path}</span>
                  <span className="lp-dev-mem">vision projector</span>
                  <span className="lp-dev-mem">{choiceSize(p.bytes)}</span>
                  <span />
                  <span className="lp-dev-fit faint">{p.offered ? 'Optional, for image input' : `Not offered: ${p.why}`}</span>
                </label>
              ))}
            </div>
          ) : null}
          {look.notes.map((n) => (
            <p key={n} className="faint tiny">
              {n}
            </p>
          ))}
        </div>
      ) : null}
      {look && choice ? (
        <div className="lp-sec lp-end" role="group" aria-label="The set">
          <h5 className="lp-h">The set</h5>
          <ul className="lp-files tiny" aria-label="Files of the set">
            {files.map((f) => (
              <li key={f.path}>
                <span className="sy-path">{f.path}</span> · {choiceSize(f.bytes)}
              </li>
            ))}
          </ul>
          <p className="tiny">{`${files.length} ${files.length === 1 ? 'file' : 'files'}, ${choiceSize(total)} in all, each checked against the SHA-256 in Hugging Face's file list.`}</p>
          <div className="lp-grid">
            <label className="lp-field s4">
              <span className="lp-cap">Into</span>
              <select className="select" value={chosenFolder} aria-label="Library folder for the set" onChange={(e) => setFolder(e.target.value)}>
                {folders.map((f) => (
                  <option key={f.path} value={f.path}>
                    {f.path}
                  </option>
                ))}
              </select>
            </label>
            <p className="lp-act tiny s2">{free === null ? "Its drive's free space is not known." : `${bytesText(free)} free on its drive.`}</p>
            <label className="lp-check s6">
              <span className="lp-check-row">
                <input type="checkbox" checked={checkExisting} onChange={(e) => setCheckExisting(e.target.checked)} /> Check the SHA-256 of files already there
              </span>
            </label>
          </div>
          {short ? <p className="sy-warn tiny">{`Not enough space: the set needs ${bytesText(total)} and the drive has ${bytesText(free)} free, with 1 GiB kept spare.`}</p> : null}
          <p className="faint tiny">
            Into <span className="sy-path">{`${chosenFolder}\\${repoFolderName(look.repo)}`}</span>, at commit {look.sha.slice(0, 10)}. Nothing already there is overwritten: a file of the right size is counted as already there.
          </p>
          {setError ? (
            <p className="sy-bad tiny" role="alert">
              {setError}
            </p>
          ) : null}
          <div className="lp-foot">
            <button type="button" className="btn sm primary" disabled={running || short || !chosenFolder || busy === 'set'} onClick={downloadSet}>
              {busy === 'set' ? 'Starting…' : 'Download set'}
            </button>
          </div>
        </div>
      ) : look && offered.length ? (
        <p className="lp-sec faint tiny">Pick a choice to see its set.</p>
      ) : null}
      {set ? <SetProgress set={set} download={download} busy={busy} onCancel={onCancel} error={look && choice ? undefined : setError} /> : null}
    </div>
  );
}

const ROLE_LABEL: Record<HfTokenRole, string> = { read: 'read-only', fineGrained: 'fine-grained', write: 'write', other: 'token' };

/** Optional user-supplied Hugging Face token (Stage 2): stored in SecretStore, never shown back, only { name, role } displayed. */
export function HubAuthPart({ auth, error, busy, onSave, onCheck, onClear }: { auth?: HubAuthView; error?: string; busy?: Busy; onSave?: (token: string) => Promise<boolean>; onCheck?: () => void; onClear?: () => void }) {
  const [token, setToken] = useState('');
  const state = auth?.state ?? 'none';
  const saving = busy === 'hf-auth-save', checking = busy === 'hf-auth-check', clearing = busy === 'hf-auth-clear';
  const submit = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    const v = token.trim();
    if (!v || !onSave) return;
    void onSave(v).then((ok) => { if (ok) setToken(''); });
  };
  return (
    <div className="lp-form" aria-label="Hugging Face account">
      <form className="lp-sec" onSubmit={submit}>
        <h5 className="lp-h">Hugging Face account (optional)</h5>
        {state === 'saved' ? (
          <p className="tiny sy-ok" role="status">
            {auth?.account ? `Connected as ${auth.account.name} (${ROLE_LABEL[auth.account.role]}).` : 'Token saved on this PC. Click Check to verify your account.'}
          </p>
        ) : state === 'checking' ? (
          <p className="faint tiny" role="status">Checking your saved Hugging Face token…</p>
        ) : state === 'unreadable' ? (
          <p className="sy-warn tiny" role="status">{auth?.note ?? 'Your saved token could not be read; enter it again.'}</p>
        ) : (
          <p className="faint tiny">Not connected. Public models work without a token.</p>
        )}
        {state === 'saved' && auth?.note ? <p className="sy-warn tiny">{auth.note}</p> : null}
        <div className="lp-grid">
          <label className="lp-field s4">
            <span className="lp-cap">Read-only access token</span>
            <input className="input" type="password" autoComplete="new-password" spellCheck={false} value={token} placeholder="hf_…" aria-label="Hugging Face read-only access token" onChange={(e) => setToken(e.target.value)} />
          </label>
          <div className="lp-act s2">
            <button type="submit" className="btn sm primary" disabled={!token.trim() || !!busy}>
              {saving ? 'Checking…' : state === 'saved' ? 'Replace' : 'Connect'}
            </button>{' '}
            {state === 'saved' ? (
              <button type="button" className="btn sm" disabled={!!busy} onClick={onCheck}>
                {checking ? 'Checking…' : 'Check'}
              </button>
            ) : null}{' '}
            {state === 'saved' || state === 'unreadable' ? (
              <button type="button" className="btn sm ghost" disabled={!!busy} onClick={onClear}>
                {clearing ? 'Removing…' : 'Remove'}
              </button>
            ) : null}
          </div>
          {error ? (
            <p className="sy-bad tiny s6" role="alert">
              {error}
            </p>
          ) : null}
          <p className="faint tiny s6">
            For gated or private repositories you open or download from this page. Create a read-only fine-grained token at{' '}
            <a href="https://huggingface.co/settings/tokens" target="_blank" rel="noreferrer">
              huggingface.co/settings/tokens
            </a>
            {' '}(grant read access to public gated repos or specific private repos). Stored locally with Windows DPAPI, sent only to huggingface.co when a repository needs it, never across cross-origin redirects. Agents never see the token, and nothing an agent or the voice starts uses it.
          </p>
        </div>
      </form>
    </div>
  );
}

/** The chosen choice's whole estimate: its headline and how it was worked out. */
function FitLine({ fit, label }: { fit: ModelFit; label: string }) {
  return (
    <>
      <p className={`tiny ${fit.tight ? 'sy-warn' : (FIT_TONE[fit.verdict] ?? '')}`.trim()} role="status">
        Estimate for {label}: {fit.headline}
      </p>
      {fit.tight ? <p className="sy-warn tiny">{TIGHT_WORDS}</p> : null}
      <details className="faint tiny">
        <summary>How this was worked out</summary>
        <ul>
          {fit.lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
        <p>Based on:</p>
        <ul>
          {fit.basedOn.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      </details>
    </>
  );
}

const SET_HEAD: Record<SetView['state'], string> = { running: 'Downloading the set', done: 'Set downloaded', failed: 'Set failed', cancelled: 'Set cancelled', stopped: 'Set stopped' };
const SET_TONE: Partial<Record<SetView['state'], string>> = { done: 'sy-ok', failed: 'sy-bad', cancelled: 'faint', stopped: 'faint' };
const FILE_WORD: Record<SetFileView['state'], string> = { waiting: 'not fetched', checking: 'checking its SHA-256', downloading: 'downloading', done: 'saved and verified', present: 'already there, not checked', failed: 'failed', stopped: 'stopped' };

/** A set's progress: the file it is on with the download's own line, "file 2 of 5", the whole set's bytes and Cancel; when
 * it ends, each file and what became of it. */
export function SetProgress({ set: s, download: d, busy, onCancel, error }: { set: SetView; download: DownloadView | null; busy?: Busy; onCancel?: () => void; error?: string }) {
  const active = setActive(s);
  const pct = s.totalBytes ? Math.max(0, Math.min(100, (100 * s.doneBytes) / s.totalBytes)) : null;
  const current = active && s.current !== null ? s.files[s.current] : undefined;
  return (
    <div className="lp-sec" aria-label={`Set from ${s.repo}`}>
      <div className="sy-meter">
        <div className="sy-meter-head">
          <span>
            {SET_HEAD[s.state]}: {s.repo}
            {current ? ` · file ${s.current! + 1} of ${s.files.length}` : ''}
          </span>
          <b>{pct === null ? '…' : `${pct.toFixed(pct >= 10 ? 0 : 1)} %`}</b>
        </div>
        {active || s.state === 'done' ? (
          <div className="sy-bar" role="progressbar" aria-label={`Downloaded of the set from ${s.repo}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct === null ? undefined : Math.round(pct)}>
            <i style={{ width: `${pct ?? 0}%` }} />
          </div>
        ) : null}
        <p className="tiny">
          {`${bytesText(s.doneBytes)} of ${bytesText(s.totalBytes)} for the whole set`}
          {active && d?.bytesPerSecond && s.doneBytes < s.totalBytes ? ` · ${bytesText(d.bytesPerSecond)}/s · ${etaText(s.totalBytes - s.doneBytes, d.bytesPerSecond)}` : ''} · into <span className="sy-path">{s.dir}</span>
        </p>
      </div>
      {current?.state === 'checking' ? <p className="tiny">{`Checking the SHA-256 of ${current.path}, already there.`}</p> : null}
      {active && d?.set === s.repo && current?.state === 'downloading' ? <DownloadProgress d={d} bare /> : null}
      {s.detail ? (
        <p className={`tiny ${SET_TONE[s.state] ?? ''}`.trim()} role={s.state === 'failed' ? 'alert' : undefined}>
          {s.detail}
        </p>
      ) : null}
      {!active ? (
        <ul className="lp-files tiny" aria-label={`Files of the set from ${s.repo}`}>
          {s.files.map((f) => (
            <li key={f.path} className={f.state === 'failed' ? 'sy-bad' : undefined}>
              <span className="sy-path">{f.path}</span> · {choiceSize(f.bytes)} · {f.detail && f.state !== 'failed' && f.state !== 'stopped' ? f.detail : FILE_WORD[f.state]}
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <p className="sy-bad tiny" role="alert">
          {error}
        </p>
      ) : null}
      {active ? (
        <div className="lp-foot">
          <button type="button" className="btn sm ghost" disabled={busy === 'set-cancel'} onClick={onCancel}>
            {busy === 'set-cancel' ? 'Cancelling…' : 'Cancel'}
          </button>
        </div>
      ) : null}
    </div>
  );
}
