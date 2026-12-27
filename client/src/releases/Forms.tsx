import { useEffect, useMemo, useState } from 'react';
import { CalendarPlus, ClipboardList, Info, Package, Radio, Rocket, Search, X } from 'lucide-react';
import { RECEIPT_STAGES, RUNTIME_COMPONENTS, type BuildRecord, type IssueListItem, type PlannedVersion, type ReceiptStage, type ReleaseRecord, type RuntimeComponent } from '@shared/issues';
import { ApiError } from '../api';
import { issuesApi, newRequestKey } from '../issues/api';
import { statusLabel } from '../issues/view';
import { STAGE_LABEL, type Member } from './view';

/**
 * The Releases panel's forms (2026-11-20, package B2). Each change carries a request key minted with the form (a retry
 * after a timeout returns the first result) or the revision it was opened at (a stale edit gets a conflict, never an
 * overwrite). Every recording form says plainly that it executes nothing, and what it records is kept as recorded
 * manually: it never stands for an observed build, install or running state.
 */

const VERSION_STATES = ['planning', 'frozen', 'released', 'abandoned'] as const;
export const VERSION_STATE_LABEL: Record<PlannedVersion['state'], string> = { planning: 'Planning', frozen: 'Frozen', released: 'Released', abandoned: 'Abandoned' };

const pad = (n: number) => String(n).padStart(2, '0');
/** A date as a datetime-local value in the reader's clock. */
export const toLocalInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const fromLocalInput = (v: string) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? undefined : d.toISOString(); };
const isConflict = (e: unknown) => e instanceof ApiError && e.code === 'CONFLICT';
const message = (e: unknown) => (e instanceof ApiError && e.issues?.length ? `${e.message} ${e.issues.join(' ')}` : (e as Error).message);

function Sheet({ title, icon, children, onSubmit, label }: { title: string; icon: React.ReactNode; children: React.ReactNode; onSubmit: () => void; label?: string }) {
  return (
    <form className="is-sheet rl-sheet" aria-label={label ?? title} onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>
      <h4>{icon} {title}</h4>
      {children}
    </form>
  );
}
function Foot({ busy, ok, okLabel, onCancel, hint }: { busy: boolean; ok: boolean; okLabel: string; onCancel: () => void; hint?: string }) {
  return (
    <div className="is-sheet-foot">
      <button type="submit" className="btn sm primary" disabled={busy || !ok}>{busy ? 'Saving…' : okLabel}</button>
      <button type="button" className="btn sm ghost" onClick={onCancel}>Cancel</button>
      {hint ? <><span className="grow" /><span className="faint">{hint}</span></> : null}
    </div>
  );
}
function Problem({ text }: { text?: string }) {
  return text ? <p className="is-warn-line" role="alert">{text}</p> : null;
}

// ---------------------------------------------------------------- versions

/** Create a planned version, or edit one at the revision it was opened at. */
export function VersionForm({ projectId, version, onDone, onCancel }: { projectId: string; version?: PlannedVersion; onDone: (v: PlannedVersion) => void; onCancel: () => void }) {
  const [label, setLabel] = useState(version?.label ?? '');
  const [state, setState] = useState<PlannedVersion['state']>(version?.state ?? 'planning');
  const [notes, setNotes] = useState(version?.notesDraft ?? '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [conflict, setConflict] = useState<PlannedVersion>();
  const [key] = useState(newRequestKey);
  const submit = async (revision = version?.revision) => {
    setBusy(true); setProblem(undefined);
    try {
      if (version) {
        const r = await issuesApi.updateVersion(projectId, version.id, { expectedRevision: revision!, ...(label.trim() !== version.label ? { label: label.trim() } : {}), ...(state !== version.state ? { state } : {}), ...(notes !== version.notesDraft ? { notesDraft: notes } : {}) });
        onDone(r.version);
      } else {
        const r = await issuesApi.createVersion(projectId, { idempotencyKey: key, label: label.trim(), state: state === 'frozen' ? 'frozen' : 'planning', notesDraft: notes });
        onDone(r.version);
      }
    } catch (e) {
      const cur = e instanceof ApiError && e.code === 'CONFLICT' ? (e.payload?.current as PlannedVersion | undefined) : undefined;
      if (cur) setConflict(cur); else setProblem(message(e));
    } finally { setBusy(false); }
  };
  return (
    <Sheet title={version ? `Edit version ${version.label}` : 'Plan a version'} icon={<CalendarPlus size={13} />} onSubmit={() => void submit()}>
      <div className="is-cap-row">
        <label className="is-field"><span>Label</span><input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="0.3.0" required autoFocus /></label>
        <label className="is-field"><span>Planning state</span><select value={state} onChange={(e) => setState(e.target.value as PlannedVersion['state'])}>{(version ? VERSION_STATES : (['planning', 'frozen'] as const)).map((s) => <option key={s} value={s}>{VERSION_STATE_LABEL[s]}</option>)}</select></label>
      </div>
      <label className="is-field"><span>Notes draft <i className="faint">(your planning notes for this version; not release notes)</i></span><textarea rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={20_000} /></label>
      {conflict ? (
        <div className="is-conflict" role="alert">
          <p><strong>Version {conflict.label} changed elsewhere since you opened it</strong> (now revision {conflict.revision}, {VERSION_STATE_LABEL[conflict.state]}). Nothing was saved; your text is kept.</p>
          <div className="is-sheet-foot">
            <button type="button" className="btn sm primary" disabled={busy} onClick={() => { setConflict(undefined); void submit(conflict.revision); }}>Apply my changes on the current version</button>
            <button type="button" className="btn sm ghost" onClick={() => { setLabel(conflict.label); setState(conflict.state); setNotes(conflict.notesDraft); setConflict(undefined); }}>Drop mine, show the record</button>
          </div>
        </div>
      ) : null}
      <Problem text={problem} />
      {!conflict ? <Foot busy={busy} ok={!!label.trim()} okLabel={version ? 'Save' : 'Plan it'} onCancel={onCancel} hint="Planning changes no build." /> : null}
    </Sheet>
  );
}

/**
 * Choose the issues planned for a version: each tick changes only that issue's planned version (with the revision it was
 * read at). No build changes, and no issue's status does.
 */
export function ScopePicker({ projectId, version, onClose }: { projectId: string; version: PlannedVersion; onClose: () => void }) {
  const [items, setItems] = useState<IssueListItem[]>();
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [all, setAll] = useState(false);
  const load = () => issuesApi.list({ projectId, limit: 200, sort: 'number', ...(all ? {} : { status: ['inbox', 'backlog', 'ready', 'in-progress', 'blocked', 'testing'] }), ...(q.trim() ? { text: q.trim() } : {}) }).then((p) => setItems(p.items)).catch((e) => setProblem(message(e)));
  useEffect(() => { const t = setTimeout(() => void load(), 250); return () => clearTimeout(t); }, [q, all, projectId]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = async (i: IssueListItem) => {
    setBusy(i.id); setProblem(undefined);
    const on = i.targetVersionId !== version.id;
    try {
      const d = await issuesApi.update(projectId, i.id, { expectedRevision: i.revision, targetVersionId: on ? version.id : null });
      setItems((list) => list?.map((x) => (x.id === i.id ? { ...x, targetVersionId: d.issue.targetVersionId, revision: d.issue.revision } : x)));
    } catch (e) {
      setProblem(isConflict(e) ? `${i.key} changed elsewhere since the list was read. Nothing was changed; the list is read again.` : message(e));
      void load();
    } finally { setBusy(undefined); }
  };
  return (
    <section className="is-sheet rl-sheet" aria-label={`Choose the issues planned for ${version.label}`}>
      <div className="rl-sheet-head"><h4><ClipboardList size={13} /> Planned for {version.label}</h4><span className="grow" /><button className="sw-icon-btn" onClick={onClose} aria-label="Close the picker"><X size={13} /></button></div>
      <p className="is-plain"><Info size={13} aria-hidden /> A tick sets only that issue’s planned version. No build changes and no issue is moved on the board.</p>
      <div className="rl-picker-tools">
        <div className="sw-search-field is-search"><Search size={13} aria-hidden /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find an issue" aria-label="Find an issue to plan" /></div>
        <label className="is-check"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Closed ones too</label>
      </div>
      <Problem text={problem} />
      {!items ? <div className="sw-panel-loading pulse" role="status">Reading issues…</div> : items.length ? (
        <ul className="rl-pick" aria-label="Issues">
          {items.map((i) => {
            const elsewhere = i.targetVersionId && i.targetVersionId !== version.id;
            return (
              <li key={i.id}>
                <label className="is-check">
                  <input type="checkbox" checked={i.targetVersionId === version.id} disabled={busy === i.id} onChange={() => void toggle(i)} />
                  <span className="rl-key">{i.key}</span> <span className="rl-pick-title">{i.title}</span>
                  <span className={`is-status s-${i.status} ic-s-${i.status}`}>{statusLabel(i.status)}</span>
                  {elsewhere ? <span className="faint">planned for another version (a tick moves it here)</span> : null}
                </label>
              </li>
            );
          })}
        </ul>
      ) : <p className="faint">No issue matches.</p>}
    </section>
  );
}

/** Move the unfinished (open) issues planned for one version to another. Builds keep exactly what they held. */
export function MoveUnfinishedForm({ projectId, from, versions, unfinished, onDone, onCancel }: { projectId: string; from: PlannedVersion; versions: PlannedVersion[]; unfinished: number; onDone: (moved: number, to: PlannedVersion) => void; onCancel: () => void }) {
  const targets = versions.filter((v) => v.id !== from.id && v.state !== 'abandoned' && v.state !== 'released');
  const [to, setTo] = useState(targets[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const submit = async () => {
    setBusy(true); setProblem(undefined);
    try { const r = await issuesApi.moveUnfinished(projectId, from.id, to); onDone(r.moved.length, targets.find((v) => v.id === to)!); }
    catch (e) { setProblem(message(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet title={`Move unfinished work out of ${from.label}`} icon={<CalendarPlus size={13} />} onSubmit={() => void submit()}>
      <p className="is-plain"><Info size={13} aria-hidden /> Moves the planned version of the {unfinished} open issue{unfinished === 1 ? '' : 's'} planned for {from.label}. No build changes: builds keep what they held, and final notes stay as they are.</p>
      {targets.length ? <label className="is-field"><span>Move to</span><select value={to} onChange={(e) => setTo(e.target.value)}>{targets.map((v) => <option key={v.id} value={v.id}>{v.label} ({VERSION_STATE_LABEL[v.state]})</option>)}</select></label> : <p className="faint">Plan another version first: there is none to move to.</p>}
      <Problem text={problem} />
      <Foot busy={busy} ok={!!to && unfinished > 0} okLabel="Move unfinished work" onCancel={onCancel} />
    </Sheet>
  );
}

// ---------------------------------------------------------------- builds

/**
 * The owner's reconciliation of one membership: appended and attributed to him. "It is in this build" is kept as asserted
 * manually, never as confirmed: only the controller's evidence confirms.
 */
export function ReconcileForm({ projectId, build, member, onDone, onCancel }: { projectId: string; build: Pick<BuildRecord, 'id' | 'label'>; member: Member; onDone: (b: BuildRecord) => void; onCancel: () => void }) {
  const [certainty, setCertainty] = useState<'manual' | 'uncertain' | 'excluded'>('manual');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const submit = async () => {
    setBusy(true); setProblem(undefined);
    try { const r = await issuesApi.reconcileBuild(projectId, build.id, { issueId: member.issueId, attemptId: member.attemptId, certainty, note: note.trim() }); onDone(r.build); }
    catch (e) { setProblem(message(e)); } finally { setBusy(false); }
  };
  const key = member.issueKey || member.issueId;
  return (
    <Sheet title={`Correct ${key} in ${build.label}`} icon={<Package size={13} />} onSubmit={() => void submit()}>
      <p className="is-plain"><Info size={13} aria-hidden /> Your correction is added to {build.label} under your name. It's shown as entered by hand, never as confirmed, and the earlier record stays in the history.</p>
      <fieldset className="is-field">
        <legend>What the changes show</legend>
        <label className="is-radio"><input type="radio" name="rl-rec" checked={certainty === 'manual'} onChange={() => setCertainty('manual')} /> It is in this build (kept as asserted manually)</label>
        <label className="is-radio"><input type="radio" name="rl-rec" checked={certainty === 'uncertain'} onChange={() => setCertainty('uncertain')} /> Still uncertain</label>
        <label className="is-radio"><input type="radio" name="rl-rec" checked={certainty === 'excluded'} onChange={() => setCertainty('excluded')} /> It is not in this build (excluded)</label>
      </fieldset>
      <label className="is-field"><span>Why (kept with the record)</span><textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} placeholder="The revert in 4e1a was undone by 7b2c; the fix's files match the build." required /></label>
      <Problem text={problem} />
      <Foot busy={busy} ok={!!note.trim()} okLabel="Add the correction" onCancel={onCancel} hint="Changes this build’s record only." />
    </Sheet>
  );
}

/**
 * Asserting an issue the build's membership does not list (G1, 2026-11-20; B2's "not done"): the owner's attributable manual
 * assertion through the same reconciliation path, appended to the build and shown as "Asserted manually", never as
 * confirmed. The issue is named by its key in this project; its current attempt is the one asserted.
 */
export function AssertIssueForm({ projectId, build, onDone, onCancel }: { projectId: string; build: Pick<BuildRecord, 'id' | 'label'>; onDone: (b: BuildRecord) => void; onCancel: () => void }) {
  const [key, setKey] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const submit = async () => {
    setBusy(true); setProblem(undefined);
    try {
      const d = await issuesApi.byKey(key.trim().toUpperCase(), projectId);
      const r = await issuesApi.reconcileBuild(projectId, build.id, { issueId: d.issue.id, certainty: 'manual', note: note.trim() });
      onDone(r.build);
    } catch (e) { setProblem(message(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet title={`Assert an issue into ${build.label}`} icon={<Package size={13} />} onSubmit={() => void submit()}>
      <p className="is-plain"><Info size={13} aria-hidden /> Your assertion is appended to {build.label} and attributed to you. It is shown as asserted manually, never as confirmed, and the build&apos;s own record stays as it was.</p>
      <label className="is-field"><span>Issue key</span><input type="text" value={key} onChange={(e) => setKey(e.target.value)} maxLength={20} placeholder="AOS-142" autoComplete="off" required /></label>
      <label className="is-field"><span>Why (kept with the record)</span><textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} placeholder="The fix was cherry-picked onto this build's branch as 9c1d." required /></label>
      <Problem text={problem} />
      <Foot busy={busy} ok={!!note.trim() && /^[A-Za-z][A-Za-z0-9]{1,7}-\d{1,7}$/.test(key.trim())} okLabel="Append the assertion" onCancel={onCancel} hint="Changes this build’s record only." />
    </Sheet>
  );
}

/**
 * Manual or structured recording of a build made elsewhere, for any registered project: stored as recorded manually,
 * never as observed. The issues named are listed as asserted manually.
 */
export function RecordBuildForm({ projectId, projectName, versions, onDone, onCancel }: { projectId: string; projectName: string; versions: PlannedVersion[]; onDone: (b: BuildRecord) => void; onCancel: () => void }) {
  const [buildId, setBuildId] = useState('');
  const [builtAt, setBuiltAt] = useState(() => toLocalInput(new Date()));
  const [commit, setCommit] = useState('');
  const [dirty, setDirty] = useState<'clean' | 'dirty' | 'unknown'>('unknown');
  const [fingerprint, setFingerprint] = useState('');
  const [repository, setRepository] = useState('');
  const [versionId, setVersionId] = useState('');
  const [keys, setKeys] = useState('');
  const [artifacts, setArtifacts] = useState([{ name: '', sha256: '', bytes: '' }]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [key] = useState(newRequestKey);
  const idOk = /^[A-Za-z0-9:_-]{8,160}$/.test(buildId.trim());
  const submit = async () => {
    setBusy(true); setProblem(undefined);
    try {
      const issues: Array<{ issueId: string }> = [];
      for (const k of keys.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)) {
        try { const d = await issuesApi.byKey(k, projectId); if (d.issue.projectId !== projectId) throw new Error('other project'); issues.push({ issueId: d.issue.id }); }
        catch { throw new Error(`${k} is not an issue of ${projectName}. Nothing was recorded.`); }
      }
      const arts = artifacts.filter((a) => a.name.trim() || a.sha256.trim()).map((a) => ({ name: a.name.trim(), sha256: a.sha256.trim().toLowerCase(), bytes: Number(a.bytes) || 0 }));
      const at = fromLocalInput(builtAt);
      if (!at) throw new Error('When it was built is not a date.');
      const r = await issuesApi.recordBuild(projectId, {
        idempotencyKey: key, buildId: buildId.trim(), builtAt: at,
        source: { ...(commit.trim() ? { commit: commit.trim().toLowerCase() } : {}), ...(dirty !== 'unknown' ? { dirty: dirty === 'dirty' } : {}), ...(fingerprint.trim() ? { fingerprint: fingerprint.trim() } : {}) },
        ...(repository.trim() ? { repository: repository.trim() } : {}), artifacts: arts, issues, ...(versionId ? { versionId } : {}),
      });
      onDone(r.build);
    } catch (e) { setProblem(message(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet title={`Record a build of ${projectName}`} icon={<Package size={13} />} onSubmit={() => void submit()}>
      <p className="is-plain"><Info size={13} aria-hidden /> This records a build that was made elsewhere. It builds nothing and runs nothing. It is kept as recorded manually, never as observed, and the issues you name are listed as asserted manually.</p>
      <div className="is-cap-row">
        <label className="is-field"><span>Build id <i className="faint">(8 to 160 letters, digits, : _ -)</i></span><input value={buildId} onChange={(e) => setBuildId(e.target.value)} placeholder="lodestone-2026-11-20-a" required autoFocus /></label>
        <label className="is-field"><span>Built at</span><input type="datetime-local" value={builtAt} onChange={(e) => setBuiltAt(e.target.value)} required /></label>
      </div>
      <div className="is-cap-row">
        <label className="is-field"><span>Source commit</span><input value={commit} onChange={(e) => setCommit(e.target.value)} placeholder="a1b2c3d4e5" /></label>
        <label className="is-field"><span>Clean or dirty</span><select value={dirty} onChange={(e) => setDirty(e.target.value as typeof dirty)}><option value="unknown">Not known</option><option value="clean">Clean</option><option value="dirty">Dirty (uncommitted changes)</option></select></label>
        <label className="is-field"><span>Source ID</span><input value={fingerprint} onChange={(e) => setFingerprint(e.target.value)} /></label>
      </div>
      <div className="is-cap-row">
        <label className="is-field"><span>Repository</span><input value={repository} onChange={(e) => setRepository(e.target.value)} maxLength={300} /></label>
        <label className="is-field"><span>Planned version</span><select value={versionId} onChange={(e) => setVersionId(e.target.value)}><option value="">None</option>{versions.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}</select></label>
      </div>
      <fieldset className="is-field">
        <legend>Artifacts <i className="faint">(name, sha256, bytes)</i></legend>
        {artifacts.map((a, n) => (
          <div key={n} className="rl-art-row">
            <input aria-label={`Artifact ${n + 1} name`} value={a.name} onChange={(e) => setArtifacts(artifacts.map((x, i) => (i === n ? { ...x, name: e.target.value } : x)))} placeholder="lodestone-win64.zip" />
            <input aria-label={`Artifact ${n + 1} sha256`} value={a.sha256} onChange={(e) => setArtifacts(artifacts.map((x, i) => (i === n ? { ...x, sha256: e.target.value } : x)))} placeholder="64 hex characters" />
            <input aria-label={`Artifact ${n + 1} bytes`} value={a.bytes} inputMode="numeric" onChange={(e) => setArtifacts(artifacts.map((x, i) => (i === n ? { ...x, bytes: e.target.value.replace(/\D/g, '') } : x)))} placeholder="bytes" />
          </div>
        ))}
        <div><button type="button" className="btn sm ghost" onClick={() => setArtifacts([...artifacts, { name: '', sha256: '', bytes: '' }])} disabled={artifacts.length >= 20}>Add a file</button></div>
      </fieldset>
      <label className="is-field"><span>Issues you assert are in it <i className="faint">(issue keys, separated by commas; shown as entered by hand)</i></span><input value={keys} onChange={(e) => setKeys(e.target.value)} placeholder="LOD-3, LOD-7" /></label>
      <Problem text={problem} />
      <Foot busy={busy} ok={idOk} okLabel="Record the build" onCancel={onCancel} hint="This only records it. Nothing runs." />
    </Sheet>
  );
}

const ATTEMPT_RE = /^[A-Za-z0-9:_-]{4,160}$/;
const INSTANCE_RE = /^[A-Za-z0-9_.:-]{1,160}$/;
const BUILD_RE = /^[A-Za-z0-9:_-]{4,160}$/;
function useBuildChoice(builds: BuildRecord[]) {
  const [choice, setChoice] = useState(builds[0]?.buildId ?? '');
  const [other, setOther] = useState('');
  const value = choice === '__other' ? other.trim() : choice;
  return { choice, setChoice, other, setOther, value };
}
function BuildChoice({ label, builds, c, allowNone }: { label: string; builds: BuildRecord[]; c: ReturnType<typeof useBuildChoice>; allowNone?: string }) {
  return (
    <label className="is-field"><span>{label}</span>
      <select value={c.choice} onChange={(e) => c.setChoice(e.target.value)}>
        {allowNone ? <option value="">{allowNone}</option> : null}
        {builds.slice(0, 200).map((b) => <option key={b.buildId} value={b.buildId}>{b.label} · {b.buildId.slice(0, 16)}</option>)}
        <option value="__other">Another build id…</option>
      </select>
      {c.choice === '__other' ? <input aria-label={`${label}: build id`} value={c.other} onChange={(e) => c.setOther(e.target.value)} placeholder="the build id" /> : null}
    </label>
  );
}

/** A deployment receipt recorded by a person: an install step done elsewhere. It installs nothing and confirms nothing. */
export function RecordReceiptForm({ projectId, builds, onDone, onCancel }: { projectId: string; builds: BuildRecord[]; onDone: () => void; onCancel: () => void }) {
  const [instanceId, setInstanceId] = useState('');
  const [instanceLabel, setInstanceLabel] = useState('');
  const [environment, setEnvironment] = useState('');
  const [attemptId, setAttemptId] = useState(() => `manual-${crypto.randomUUID().slice(0, 8)}`);
  const [stage, setStage] = useState<ReceiptStage>('install-delivered');
  const expected = useBuildChoice(builds);
  const [observedId, setObservedId] = useState('');
  const [answered, setAnswered] = useState<'none' | 'build' | 'legacy'>('none');
  const [at, setAt] = useState(() => toLocalInput(new Date()));
  const [detail, setDetail] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [key] = useState(newRequestKey);
  const [receiptId] = useState(() => `manual-${crypto.randomUUID()}`);
  const ok = INSTANCE_RE.test(instanceId.trim()) && !!instanceLabel.trim() && ATTEMPT_RE.test(attemptId.trim()) && BUILD_RE.test(expected.value) && (answered !== 'build' || BUILD_RE.test(observedId.trim()));
  const submit = async () => {
    setBusy(true); setProblem(undefined);
    try {
      const when = fromLocalInput(at);
      if (!when) throw new Error('When it happened is not a date.');
      await issuesApi.recordReceipt(projectId, {
        idempotencyKey: key, receiptId, attemptId: attemptId.trim(), stage, instance: { id: instanceId.trim(), label: instanceLabel.trim() }, ...(environment.trim() ? { environment: environment.trim() } : {}),
        expectedBuildId: expected.value, ...(answered === 'build' ? { observed: { buildId: observedId.trim() } } : answered === 'legacy' ? { observed: { buildId: null, legacy: true } } : {}), at: when, ...(detail.trim() ? { detail: detail.trim() } : {}),
      });
      onDone();
    } catch (e) { setProblem(message(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet title="Record an install" icon={<Rocket size={13} />} onSubmit={() => void submit()}>
      <p className="is-plain"><Info size={13} aria-hidden /> Use this to note an install step done somewhere else. It doesn't install, restart or deploy anything. It's marked as entered by hand, so it can never confirm an install or show what's running now.</p>
      <div className="is-cap-row">
        <label className="is-field"><span>Instance or environment id</span><input value={instanceId} onChange={(e) => setInstanceId(e.target.value)} placeholder="staging-eu" required autoFocus /></label>
        <label className="is-field"><span>Its name</span><input value={instanceLabel} onChange={(e) => setInstanceLabel(e.target.value)} placeholder="Staging (EU)" maxLength={120} required /></label>
        <label className="is-field"><span>Environment</span><input value={environment} onChange={(e) => setEnvironment(e.target.value)} placeholder="staging" /></label>
      </div>
      <div className="is-cap-row">
        <label className="is-field"><span>Stage</span><select value={stage} onChange={(e) => setStage(e.target.value as ReceiptStage)}>{RECEIPT_STAGES.map((s) => <option key={s} value={s}>{STAGE_LABEL[s]}</option>)}</select></label>
        <label className="is-field"><span>Install attempt <i className="faint">(same id for each stage of one install)</i></span><input value={attemptId} onChange={(e) => setAttemptId(e.target.value)} /></label>
        <label className="is-field"><span>When</span><input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></label>
      </div>
      <div className="is-cap-row">
        <BuildChoice label="Expected build" builds={builds} c={expected} />
        <label className="is-field"><span>What answered</span><select value={answered} onChange={(e) => setAnswered(e.target.value as typeof answered)}><option value="none">Nothing recorded</option><option value="build">A build id</option><option value="legacy">Health only: a build from before exact identity</option></select>
          {answered === 'build' ? <input aria-label="The build id that answered" value={observedId} onChange={(e) => setObservedId(e.target.value)} placeholder="the build id it answered with" /> : null}
        </label>
      </div>
      <label className="is-field"><span>Detail</span><textarea rows={2} value={detail} onChange={(e) => setDetail(e.target.value)} maxLength={2000} /></label>
      <Problem text={problem} />
      <Foot busy={busy} ok={ok} okLabel="Save the record" onCancel={onCancel} hint="This only records it. Nothing runs." />
    </Sheet>
  );
}

/** A runtime observation recorded by a person: kept as manual and unverified, so it never counts as what runs now. */
export function RecordObservationForm({ projectId, builds, onDone, onCancel }: { projectId: string; builds: BuildRecord[]; onDone: () => void; onCancel: () => void }) {
  const [instanceId, setInstanceId] = useState('');
  const [instanceLabel, setInstanceLabel] = useState('');
  const [component, setComponent] = useState<RuntimeComponent>('service');
  const build = useBuildChoice(builds);
  const [legacy, setLegacy] = useState(false);
  const [at, setAt] = useState(() => toLocalInput(new Date()));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [key] = useState(newRequestKey);
  const [observationId] = useState(() => `manual-${crypto.randomUUID()}`);
  const ok = INSTANCE_RE.test(instanceId.trim()) && (legacy || BUILD_RE.test(build.value));
  const submit = async () => {
    setBusy(true); setProblem(undefined);
    try {
      const when = fromLocalInput(at);
      if (!when) throw new Error('When it was seen is not a date.');
      await issuesApi.recordObservation(projectId, { idempotencyKey: key, observationId, instanceId: instanceId.trim(), ...(instanceLabel.trim() ? { instanceLabel: instanceLabel.trim() } : {}), component, identity: { ...(legacy ? { legacy: true } : { buildId: build.value }), verified: false }, source: 'manual', at: when });
      onDone();
    } catch (e) { setProblem(message(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet title="Record what an instance runs" icon={<Radio size={13} />} onSubmit={() => void submit()}>
      <p className="is-plain"><Info size={13} aria-hidden /> This records what you saw running. It runs and checks nothing. It is kept as recorded manually and unverified: it is shown as the last report, dated, and never as what runs now.</p>
      <div className="is-cap-row">
        <label className="is-field"><span>Instance or environment id</span><input value={instanceId} onChange={(e) => setInstanceId(e.target.value)} placeholder="staging-eu" required autoFocus /></label>
        <label className="is-field"><span>Its name</span><input value={instanceLabel} onChange={(e) => setInstanceLabel(e.target.value)} placeholder="Staging (EU)" maxLength={120} /></label>
        <label className="is-field"><span>Component</span><select value={component} onChange={(e) => setComponent(e.target.value as RuntimeComponent)}>{RUNTIME_COMPONENTS.map((c) => <option key={c} value={c}>{c}</option>)}</select></label>
      </div>
      <div className="is-cap-row">
        {!legacy ? <BuildChoice label="Build it runs" builds={builds} c={build} /> : <p className="faint">A build from before exact identity: its identity stays unknown.</p>}
        <label className="is-check"><input type="checkbox" checked={legacy} onChange={(e) => setLegacy(e.target.checked)} /> It predates exact identity (health only)</label>
        <label className="is-field"><span>When</span><input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></label>
      </div>
      <Problem text={problem} />
      <Foot busy={busy} ok={ok} okLabel="Record the observation" onCancel={onCancel} hint="This only records it. Nothing runs." />
    </Sheet>
  );
}

// ---------------------------------------------------------------- releases

/** A release from selected builds and a channel. Nothing is published: a release here is a record and its notes. */
export function ReleaseForm({ projectId, builds, versions, preset, onDone, onCancel }: { projectId: string; builds: BuildRecord[]; versions: PlannedVersion[]; preset?: { buildIds?: string[]; versionId?: string }; onDone: (r: ReleaseRecord) => void; onCancel: () => void }) {
  const [label, setLabel] = useState('');
  const [channel, setChannel] = useState('stable');
  const [versionId, setVersionId] = useState(preset?.versionId ?? '');
  const [picked, setPicked] = useState<Set<string>>(() => new Set(preset?.buildIds ?? builds.slice(0, 1).map((b) => b.buildId)));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [key] = useState(newRequestKey);
  const shown = useMemo(() => builds.slice(0, 60), [builds]);
  const submit = async () => {
    setBusy(true); setProblem(undefined);
    try { const r = await issuesApi.createRelease(projectId, { idempotencyKey: key, label: label.trim(), channel: channel.trim(), ...(versionId ? { versionId } : {}), buildIds: [...picked] }); onDone(r.release); }
    catch (e) { setProblem(message(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet title="New release" icon={<Rocket size={13} />} onSubmit={() => void submit()}>
      <p className="is-plain"><Info size={13} aria-hidden /> A release here is a record of which builds go out on a channel, with notes drafted from what those builds hold. Creating it publishes nothing anywhere.</p>
      <div className="is-cap-row">
        <label className="is-field"><span>Label</span><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="0.3.0" maxLength={60} required autoFocus /></label>
        <label className="is-field"><span>Channel</span><input value={channel} onChange={(e) => setChannel(e.target.value)} maxLength={60} required list="rl-channels" /><datalist id="rl-channels"><option value="stable" /><option value="beta" /><option value="internal" /></datalist></label>
        <label className="is-field"><span>Planned version</span><select value={versionId} onChange={(e) => setVersionId(e.target.value)}><option value="">None</option>{versions.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}</select></label>
      </div>
      <fieldset className="is-field">
        <legend>Builds in it ({picked.size})</legend>
        {shown.length ? <ul className="rl-pick">{shown.map((b) => (
          <li key={b.buildId}><label className="is-check"><input type="checkbox" checked={picked.has(b.buildId)} onChange={(e) => { const next = new Set(picked); if (e.target.checked) next.add(b.buildId); else next.delete(b.buildId); setPicked(next); }} /> <strong>{b.label}</strong> <span className="faint">{b.source.commit ? b.source.commit.slice(0, 10) : b.buildId.slice(0, 16)} · {b.provenance === 'observed' ? 'observed' : 'recorded manually'}</span></label></li>
        ))}</ul> : <p className="faint">No build is recorded yet: a release can start with none and take builds later.</p>}
      </fieldset>
      <Problem text={problem} />
      <Foot busy={busy} ok={!!label.trim() && !!channel.trim()} okLabel="Create the release" onCancel={onCancel} hint="Publishes nothing." />
    </Sheet>
  );
}

const EVENT_LABEL = { distributed: 'Distributed', published: 'Published', withdrawn: 'Withdrawn', note: 'A note' } as const;
export const releaseEventWords = (k: keyof typeof EVENT_LABEL) => EVENT_LABEL[k];
/** An attributable distribution event: what someone did elsewhere. Recording it runs nothing and publishes nothing. */
export function ReleaseEventForm({ projectId, release, onDone, onCancel }: { projectId: string; release: Pick<ReleaseRecord, 'id' | 'label'>; onDone: (r: ReleaseRecord) => void; onCancel: () => void }) {
  const [kind, setKind] = useState<keyof typeof EVENT_LABEL>('distributed');
  const [target, setTarget] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [key] = useState(newRequestKey);
  const submit = async () => {
    setBusy(true); setProblem(undefined);
    try { const r = await issuesApi.releaseEvent(projectId, release.id, { idempotencyKey: key, kind, ...(target.trim() ? { target: target.trim() } : {}), ...(note.trim() ? { note: note.trim() } : {}) }); onDone(r.release); }
    catch (e) { setProblem(message(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet title={`Record a distribution event for ${release.label}`} icon={<Radio size={13} />} onSubmit={() => void submit()}>
      <p className="is-plain"><Info size={13} aria-hidden /> Records that this happened elsewhere, attributed to you. Recording it runs nothing, sends nothing and publishes nothing.</p>
      <div className="is-cap-row">
        <label className="is-field"><span>What happened</span><select value={kind} onChange={(e) => setKind(e.target.value as keyof typeof EVENT_LABEL)}>{(Object.keys(EVENT_LABEL) as Array<keyof typeof EVENT_LABEL>).map((k) => <option key={k} value={k}>{EVENT_LABEL[k]}</option>)}</select></label>
        <label className="is-field"><span>Where</span><input value={target} onChange={(e) => setTarget(e.target.value)} maxLength={200} placeholder="itch.io page, team channel…" /></label>
      </div>
      <label className="is-field"><span>Note</span><textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} /></label>
      <Problem text={problem} />
      <Foot busy={busy} ok={kind !== 'note' || !!note.trim()} okLabel="Record it" onCancel={onCancel} hint="This only records it. Nothing runs." />
    </Sheet>
  );
}
