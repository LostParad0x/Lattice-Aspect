import { BrowsePath } from '../setup/BrowsePath';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { wsApi } from '../workspaces/api';
import { relTime } from '../components/ui';
import { STEP_WORDS, installActive, routeWord, type DetectedProgram, type EngineCheck, type EngineInstall, type EngineRowView, type EnginesReport, type InstallView } from '@shared/local-engines';
import { CatalogFilesSection, originText, verdictTone } from './LocalCatalog';
import { DownloadProgress, bytesText, choiceSize } from './LocalModelLibrary';

/**
 * Local models › Engines (cockpit plan C4, 2026-11-22; docs/LOCAL-MODELS.md §17): the engines folder the owner
 * chooses, then one row per catalog engine in the Catalog's two-or-three-line style (its name, shipped or yours, what it is
 * and its licence; its hardware verdict; its notes), with what can be done with it here:
 *  - a llama.cpp build from a GitHub release: its installed builds with Remove (asked twice), Check for a newer build (the
 *    tag, the files and sizes, the room it needs), Install, and the install's steps with Cancel while it runs;
 *  - a ROCm build: whether hipblas.dll was found, which it needs;
 *  - a winget package: the two lines to run by hand, to copy (Agentic OS does not run winget);
 *  - an installer page: Open its installer page, in the browser (never downloaded or bundled);
 *  - a container or a .7z: "Not installable here yet."
 *  - a linked engine (cockpit plan C6): the owner's own server, never installed; its Start and Stop are on Servers.
 * Then the programs with their own installers that detection looks for (LM Studio, Strata), the catalog's problems, the
 * folder for the owner's own catalog files and (C6) those files, with Add a catalog file and Remove. Read when shown,
 * every second while an install runs.
 */

export function EnginesSection({ visible }: { visible: boolean }) {
  const [report, setReport] = useState<EnginesReport>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [actionError, setActionError] = useState<{ engine?: string; text: string }>();
  const [removed, setRemoved] = useState<string>();
  const load = useCallback(() => wsApi.localEngines().then((r) => (setReport(r), setError(undefined))).catch((err) => setError((err as Error).message)), []);
  useEffect(() => {
    if (visible) void load();
  }, [visible, load]);
  const running = installActive(report?.install);
  useEffect(() => {
    if (!visible || !running) return;
    const t = setInterval(() => void load(), 1000);
    return () => clearInterval(t);
  }, [visible, running, load]);
  const act = (key: string, engine: string | undefined, fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(key);
    setActionError(undefined);
    setRemoved(undefined);
    return fn()
      .then(() => true)
      .catch((err) => (setActionError({ ...(engine ? { engine } : {}), text: (err as Error).message }), false))
      .finally(() => (setBusy(undefined), void load()));
  };
  return (
    <EnginesView
      report={report}
      error={error}
      busy={busy}
      actionError={actionError}
      removed={removed}
      onFolder={(p) => act('folder', undefined, () => wsApi.setEnginesFolder(p))}
      onCheck={(id) => void act(`check:${id}`, id, () => wsApi.checkEngine(id))}
      onInstall={(id, tag) => void act(`install:${id}`, id, () => wsApi.installEngine(id, tag))}
      onCancel={() => void act('cancel', report?.install?.engine, () => wsApi.cancelEngineInstall())}
      onRemove={(id, tag) => void act(`remove:${id}:${tag}`, id, () => wsApi.removeEngine(id, tag).then((r) => setRemoved(r.profiles.length ? `Removed ${tag}. These launch profiles name it and are left as they are; they will say their program is missing: ${r.profiles.join(', ')}.` : `Removed ${tag}.`)))}
      catalogFiles={<CatalogFilesSection visible={visible} onChanged={() => void load()} />}
    />
  );
}

interface ViewProps {
  report?: EnginesReport;
  error?: string;
  busy?: string;
  actionError?: { engine?: string; text: string };
  removed?: string;
  onFolder?: (path: string) => Promise<boolean>;
  onCheck?: (engine: string) => void;
  /** Install the build the row's last Check showed (its tag goes with it, to be compared). */
  onInstall?: (engine: string, tag: string) => void;
  onCancel?: () => void;
  onRemove?: (engine: string, tag: string) => void;
  /** C6: Your catalog files (LocalCatalog.tsx CatalogFilesSection), drawn beside the line naming the catalog folder. */
  catalogFiles?: ReactNode;
}

const GPU: Record<NonNullable<EngineRowView['gpu']>, string> = { 'amd-wsl-bridge': 'AMD bridge', nvidia: 'NVIDIA', none: 'no graphics card' };

/** What an engine is, in a few words, in the catalog's own words (LocalCatalog engineWhat), from the row's fields. */
export function rowWhat(r: EngineRowView): string {
  if (r.source === 'linked') return `Your own server, started through your settings${r.endpoint ? ` (${r.endpoint})` : ''}`;
  if (r.source === 'container') return `Container, ${GPU[r.gpu ?? 'none']}`;
  const route = routeWord(r.route), build = `Native ${route ? `${route} ` : ''}build`;
  if (r.source === 'github-release') return `${build} from GitHub releases${r.repo ? ` (${r.repo})` : ''}`;
  if (r.source === 'winget') return `${build} from winget${r.packageId ? ` (${r.packageId})` : ''}`;
  return `${build} from its installer page`;
}

/** The Engines tab as drawn (tests render it directly). */
export function EnginesView({ report, error, busy, actionError, removed, onFolder, onCheck, onInstall, onCancel, onRemove, catalogFiles }: ViewProps) {
  if (error) return <p className="sy-bad" role="alert">The engines could not be read: {error}</p>;
  if (!report) return <p className="faint">Reading the engines…</p>;
  const running = installActive(report.install);
  const recorded = report.engines.reduce((n, e) => n + e.installs.length, 0);
  return (
    <div className="sy-na lc" aria-label="Engines">
      <h4>Engines folder</h4>
      <FolderPart folder={report.folder} recorded={recorded} running={running} busy={busy === 'folder'} onFolder={onFolder} />
      {actionError && !actionError.engine ? <p className="sy-bad tiny" role="alert">{actionError.text}</p> : null}
      {removed ? <p className="sy-ok tiny" role="status">{removed}</p> : null}
      <h4>Engines</h4>
      {report.engines.length ? (
        <ul className="pf-crew" aria-label="Engines list">
          {report.engines.map((e) => (
            <EngineRow key={e.id} e={e} folder={report.folder} install={report.install?.engine === e.id ? report.install : null} running={running} busy={busy} error={actionError?.engine === e.id ? actionError.text : undefined} onCheck={onCheck} onInstall={onInstall} onCancel={onCancel} onRemove={onRemove} />
          ))}
          {report.detected.map((d) => (
            <DetectedRow key={d.kind} d={d} />
          ))}
        </ul>
      ) : (
        <p className="faint tiny">None. Engines come from the shipped catalog and from your own files.</p>
      )}
      {report.problems.map((p) => (
        <p key={p} className="sy-warn tiny">
          {p}
        </p>
      ))}
      <p className="faint tiny">
        {report.hardwareAt ? <span title={new Date(report.hardwareAt).toLocaleString()}>Matched against the hardware read {relTime(report.hardwareAt)}. </span> : 'The hardware has not been read yet, so no engine is matched against it. '}
        Nothing is installed, updated or removed unless you press its button, and Lattice Aspect never runs a build it installs: a launch profile does, when you start it. Your own catalog files go in <code className="sy-path">{report.catalogFolder}</code>, one JSON object per file with "version": 1.
      </p>
      {catalogFiles}
    </div>
  );
}

/** The engines folder: where builds go, or the first step's form (also drawn by Set up a local model, cockpit plan C7). */
export function FolderPart({ folder, recorded, running, busy, onFolder }: { folder: EnginesReport['folder']; recorded: number; running: boolean; busy: boolean; onFolder?: (path: string) => Promise<boolean> }) {
  const [value, setValue] = useState('');
  const locked = recorded > 0 || running;
  const submit = () => void onFolder?.(value.trim()).then((ok) => ok && setValue(''));
  return (
    <>
      {folder ? (
        <p className="tiny">
          Builds are installed in <code className="sy-path">{folder.path}</code>
          {folder.freeBytes !== null ? `, on a drive with ${bytesText(folder.freeBytes)} free${folder.totalBytes ? ` of ${bytesText(folder.totalBytes)}` : ''}` : ''}.
          {folder.problem ? <span className="sy-warn"> {folder.problem}</span> : null}
        </p>
      ) : (
        <p>First step: choose a folder for the builds Lattice Aspect installs, an empty folder of its own (not inside the data folder, the model library or a system folder). Each build goes into its own folder there, beside the others.</p>
      )}
      {locked && folder ? (
        <p className="faint tiny">{running ? 'The folder cannot change while an install runs.' : 'To choose another folder, remove the builds installed here first, so nothing is left behind unrecorded.'}</p>
      ) : (
        <form className="sy-dl" aria-label="Choose the engines folder" onSubmit={(e) => (e.preventDefault(), submit())}>
          <label>
            {folder ? 'Another folder' : 'Engines folder'} <input className="input" value={value} placeholder="Full path, such as D:\Engines" onChange={(e) => setValue(e.target.value)} />
          </label>
          <BrowsePath disabled={busy} initialPath={value} onPick={setValue} />
          <p>
            <button type="submit" className="ide-link" disabled={busy || !value.trim()}>
              {busy ? 'Choosing…' : 'Choose the folder'}
            </button>
          </p>
        </form>
      )}
    </>
  );
}

interface RowProps {
  e: EngineRowView;
  folder: EnginesReport['folder'];
  install: InstallView | null;
  running: boolean;
  busy?: string;
  error?: string;
  onCheck?: (engine: string) => void;
  /** Install the build the row's last Check showed (its tag goes with it, to be compared). */
  onInstall?: (engine: string, tag: string) => void;
  onCancel?: () => void;
  onRemove?: (engine: string, tag: string) => void;
}

export function EngineRow({ e, folder, install, running, busy, error, onCheck, onInstall, onCancel, onRemove }: RowProps) {
  return (
    <li className="pf-member lc-row" aria-label={`Engine ${e.name}`}>
      <div className="pf-member-head">
        <b>{e.name}</b>
        <span className="sw-badge">{originText(e)}</span>
        <span className="lc-what">{[rowWhat(e), e.licence].filter(Boolean).join(' · ')}</span>
      </div>
      <p className={`${verdictTone(e.verdict)} tiny`}>{e.verdict.why}</p>
      {e.checked ? <p className="tiny">Checked: {e.checked}</p> : null}
      {e.notes?.map((n) => (
        <p key={n} className="faint tiny">
          {n}
        </p>
      ))}
      {e.hipblas ? <p className={`${e.hipblas.found ? '' : 'sy-warn '}tiny`.trim()}>{e.hipblas.text}</p> : null}
      {e.installs.map((i) => (
        <InstalledLine key={i.tag} e={e} i={i} busy={busy} running={running} onRemove={onRemove} />
      ))}
      {e.installable.ok ? (
        <CheckPart e={e} folder={folder} running={running} busy={busy} onCheck={onCheck} onInstall={onInstall} />
      ) : e.winget ? (
        <WingetPart lines={e.winget} />
      ) : e.installerPage ? (
        <p className="tiny">
          {e.installable.why}{' '}
          <a href={e.installerPage} target="_blank" rel="noreferrer">
            Open its installer page
          </a>
        </p>
      ) : (
        <p className="faint tiny">{e.installable.why}</p>
      )}
      {e.detected ? <p className="tiny">{detectedWords(e.detected)}</p> : null}
      {install ? <InstallProgress v={install} busy={busy === 'cancel'} onCancel={onCancel} /> : null}
      {error ? (
        <p className="sy-bad tiny" role="alert">
          {error}
        </p>
      ) : null}
    </li>
  );
}

function InstalledLine({ e, i, busy, running, onRemove }: { e: EngineRowView; i: EngineInstall; busy?: string; running: boolean; onRemove?: (engine: string, tag: string) => void }) {
  const [asking, setAsking] = useState(false);
  const key = `remove:${e.id}:${i.tag}`;
  return (
    <div className="tiny">
      <p className="sy-ok tiny">
        Installed: <b>{i.tag}</b>, {relTime(i.installedAt)}, {i.files.toLocaleString('en-US')} files, {bytesText(i.bytes)}, in <code className="sy-path">{i.dir}</code>{' '}
        {asking ? null : (
          <button type="button" className="ide-link" disabled={!!busy || running} onClick={() => setAsking(true)}>
            Remove
          </button>
        )}
      </p>
      {asking ? (
        <p className="tiny">
          {`Remove ${i.tag}? This deletes ${i.dir} and everything in it. `}
          <button type="button" className="ide-link" disabled={busy === key} onClick={() => (setAsking(false), onRemove?.(e.id, i.tag))}>
            {busy === key ? 'Removing…' : `Remove ${i.tag}`}
          </button>{' '}
          <button type="button" className="ide-link" onClick={() => setAsking(false)}>
            Keep it
          </button>
        </p>
      ) : null}
    </div>
  );
}

/** "Newest build b7136, published 2026-11-20: installed." (the newest release that holds the engine's files), whether GitHub
 * marks it a prerelease, the files, the room, Install. */
function CheckPart({ e, folder, running, busy, onCheck, onInstall }: { e: EngineRowView; folder: EnginesReport['folder']; running: boolean; busy?: string; onCheck?: (engine: string) => void; onInstall?: (engine: string, tag: string) => void }) {
  const c: EngineCheck | undefined = e.check, checking = busy === `check:${e.id}`;
  const checkButton = (
    <button type="button" className="ide-link" disabled={!!busy} onClick={() => onCheck?.(e.id)}>
      {checking ? 'Checking…' : c ? 'Check again' : 'Check for a newer build'}
    </button>
  );
  if (!c) return <p className="tiny">{checkButton}</p>;
  if (c.problem || !c.tag || !c.assets || !c.room) {
    return (
      <p className="tiny">
        <span className="sy-warn">{`Checked ${relTime(c.at)}: ${c.problem ?? 'the release could not be read.'}`}</span> {checkButton}
      </p>
    );
  }
  const state = c.installed ? 'installed' : c.update ? 'an update: a newer build than the one installed' : 'not installed';
  const blocked = c.installed ? undefined : !folder ? 'Choose the engines folder first.' : running ? 'An install is running.' : c.room.enough === false ? 'Not enough room on the engines folder\'s drive.' : undefined;
  return (
    <>
      <p className="tiny">
        Newest build <b>{c.tag}</b>
        {c.publishedAt ? `, published ${c.publishedAt.slice(0, 10)}` : ''}: <span className={c.update ? 'sy-ok' : undefined}>{state}</span>. <span className="faint">Checked {relTime(c.at)}.</span> {checkButton}
      </p>
      {c.prerelease ? <p className="faint tiny">GitHub marks this build a prerelease.</p> : null}
      <p className="tiny">
        {c.assets.map((a) => `${a.name} (${choiceSize(a.bytes)})`).join(' and ')}. It needs about {choiceSize(c.room.neededBytes)}: {choiceSize(c.room.downloadBytes)} to download and an estimated {choiceSize(c.room.unpackEstimateBytes)} to unpack
        {c.room.freeBytes !== null ? `; the drive has ${choiceSize(c.room.freeBytes)} free` : '; the free space is known once the engines folder is chosen'}.
      </p>
      {c.installed ? null : (
        <p className="tiny">
          <button type="button" className="btn sm primary" disabled={!!busy || !!blocked} onClick={() => onInstall?.(e.id, c.tag!)}>
            {busy === `install:${e.id}` ? 'Starting…' : `Install ${c.tag}`}
          </button>{' '}
          <span className="faint">{blocked ?? 'Downloaded from the release, each file checked against the SHA-256 the release lists, unpacked and checked, then put in its own folder. Nothing is run.'}</span>
        </p>
      )}
    </>
  );
}

function WingetPart({ lines }: { lines: { install: string; upgrade: string } }) {
  const [copied, setCopied] = useState<string>();
  const copy = (text: string) => {
    if (!navigator.clipboard) return setCopied('none');
    void navigator.clipboard.writeText(text).then(() => setCopied(text), () => setCopied('none'));
  };
  return (
    <>
      <p className="tiny">Installed and updated with winget, by hand in a terminal; Lattice Aspect does not run winget.</p>
      {[lines.install, lines.upgrade].map((l) => (
        <p key={l} className="tiny">
          <code className="sy-path">{l}</code>{' '}
          <button type="button" className="ide-link" onClick={() => copy(l)}>
            {copied === l ? 'Copied' : 'Copy'}
          </button>
        </p>
      ))}
      {copied === 'none' ? <p className="faint tiny">The clipboard is not available here: type the line yourself.</p> : null}
    </>
  );
}

const detectedWords = (d: DetectedProgram) => (d.installed === null ? 'Not looked for yet: detection has not run.' : d.installed ? `Found on this PC: ${d.where.join('; ') || 'running'}${d.running ? ', running' : ''}.` : 'Not found on this PC.');

function DetectedRow({ d }: { d: DetectedProgram }) {
  return (
    <li className="pf-member lc-row" aria-label={`Engine ${d.label}`}>
      <div className="pf-member-head">
        <b>{d.label}</b>
        <span className="sw-badge">detected</span>
        <span className="lc-what">Installed by its own installer; Lattice Aspect never downloads or bundles it</span>
      </div>
      <p className={`${d.installed ? 'sy-ok' : 'faint'} tiny`}>{detectedWords(d)}</p>
      {d.installerPage ? (
        <p className="tiny">
          <a href={d.installerPage} target="_blank" rel="noreferrer">
            Open its installer page
          </a>
        </p>
      ) : null}
    </li>
  );
}

const STATE_HEAD: Record<InstallView['state'], string> = { running: 'Installing', done: 'Installed', failed: 'Failed', cancelled: 'Cancelled', stopped: 'Stopped' };
const STATE_TONE: Record<InstallView['state'], string> = { running: '', done: 'sy-ok', failed: 'sy-bad', cancelled: 'faint', stopped: 'sy-warn' };
const STEP_STATE: Record<InstallView['steps'][number]['state'], string> = { waiting: 'waiting', running: 'now', done: 'done', failed: 'failed', stopped: 'stopped' };
const FILE_STATE: Record<InstallView['files'][number]['state'], string> = { waiting: 'waiting', downloading: 'downloading', done: 'downloaded and verified', reused: 'downloaded before, checked again', failed: 'failed', stopped: 'stopped, its part kept' };

/** An install's steps, its files, the download running now, and Cancel while it runs; what happened once it ends. */
export function InstallProgress({ v, busy, onCancel }: { v: InstallView; busy?: boolean; onCancel?: () => void }) {
  const active = installActive(v);
  return (
    <div className="lp-form" aria-label={`Install of ${v.engineName}`}>
      <div className="lp-sec lp-end">
        <div className="sy-meter-head">
          <span>
            {STATE_HEAD[v.state]}: {v.engineName}
            {v.tag ? ` ${v.tag}` : ''}
          </span>
        </div>
        <ol className="lp-files tiny" aria-label="Steps">
          {v.steps.map((s) => (
            <li key={s.step} className={s.state === 'failed' ? 'sy-bad' : s.state === 'waiting' ? 'faint' : undefined}>
              {`${STEP_WORDS[s.step]} · ${STEP_STATE[s.state]}${s.detail ? `: ${s.detail}` : ''}`}
            </li>
          ))}
        </ol>
        {v.files.length ? (
          <ul className="lp-files tiny" aria-label="Files">
            {v.files.map((f) => (
              <li key={f.name} className={f.state === 'failed' ? 'sy-bad' : undefined}>
                <span className="sy-path">{f.name}</span>
                {` · ${bytesText(f.bytes)} · ${FILE_STATE[f.state]}`}
              </li>
            ))}
          </ul>
        ) : null}
        {active && v.step === 'download' && v.download ? <DownloadProgress d={v.download} bare /> : null}
        {v.detail ? (
          <p className={`tiny ${STATE_TONE[v.state]}`.trim()} role={v.state === 'failed' ? 'alert' : 'status'}>
            {v.detail}
          </p>
        ) : null}
        {active ? (
          <div className="lp-foot">
            <button type="button" className="btn sm ghost" disabled={busy} onClick={onCancel}>
              {busy ? 'Cancelling…' : 'Cancel'}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
