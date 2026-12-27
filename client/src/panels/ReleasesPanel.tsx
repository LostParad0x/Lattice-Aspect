import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, CalendarPlus, ClipboardList, Package, PackageCheck, Pencil, Radio, Rocket, Server } from 'lucide-react';
import { OPEN_STATUSES, type BuildRecord, type IssueDetail, type PlannedVersion, type ReleaseRecord, type RuntimeView } from '@shared/issues';
import type { PanelProps } from './types';
import { useLiveProjects } from '../workspaces/hooks';
import { useApp } from '../store';
import { ApiError } from '../api';
import { issuesApi } from '../issues/api';
import { useIssueProjects } from '../issues/data';
import { openIssue } from '../issues/open';
import { when } from '../issues/view';
import { namedBuilds, readBuild, readIssue, readVersion, useOverview, useProjectRecords, useRead, type ProjectRecords } from '../releases/data';
import { AssertIssueForm, MoveUnfinishedForm, RecordBuildForm, RecordObservationForm, RecordReceiptForm, ReconcileForm, ReleaseEventForm, ReleaseForm, releaseEventWords, ScopePicker, VERSION_STATE_LABEL, VersionForm } from '../releases/Forms';
import { NotesEditor, PlanningPreview } from '../releases/NotesEditor';
import { AttemptsList, BuildIdentity, BuildVerification, CorrectionsList, InstancesSection, MembershipList, ProvenanceBadge, ScopeCompare } from '../releases/Sections';
import { instanceLine, membershipRows, provenanceWords, recordsPassWords, sourceLine, type Member } from '../releases/view';
import type { IngestStatus } from '@shared/issues-ingest';
import { useGlideRef } from '../ui/glide';
import '../issues/issues.css';
import '../releases/releases.css';

/**
 * Releases (2026-11-20, package B2; docs/issues/notes/B2.md): a project's planned versions, its exact builds and what
 * each holds, its releases with their notes, and the install attempts and observed running state per instance. It
 * follows the workspace's project or is pinned to one, and offers every project at once with each one named. Its
 * parameters are references only (a project and one build, version or release, the tab); opening, pinning or restoring
 * it reads and changes nothing. Every change here is a record: nothing builds, installs, restarts, deploys or publishes.
 */

export type ReleasesParams = { projectId?: string; buildRef?: string; versionId?: string; releaseId?: string; tab?: Tab; all?: boolean };
type Tab = 'versions' | 'builds' | 'releases' | 'running';
const TABS: Array<{ id: Tab; label: string; icon: typeof Package }> = [
  { id: 'versions', label: 'Versions', icon: CalendarPlus },
  { id: 'builds', label: 'Builds', icon: Package },
  { id: 'releases', label: 'Releases', icon: Rocket },
  { id: 'running', label: 'Running', icon: Server },
];

/** The one record a panel's parameters focus: a release, else a build, else a version. */
export function focusOf(p: ReleasesParams): { kind: 'release' | 'build' | 'version'; ref: string } | undefined {
  if (p.releaseId) return { kind: 'release', ref: p.releaseId };
  if (p.buildRef) return { kind: 'build', ref: p.buildRef };
  if (p.versionId) return { kind: 'version', ref: p.versionId };
  return undefined;
}
const tabOf = (p: ReleasesParams): Tab => (p.releaseId ? 'releases' : p.buildRef ? 'builds' : p.versionId ? 'versions' : p.tab ?? 'builds');
const BUILD_PAGE = 25;

export default function ReleasesPanel({ params, setParams, context, visible, setTitle, panelId }: PanelProps<ReleasesParams>) {
  const live = useLiveProjects();
  const { projects } = useIssueProjects(visible);
  const followed = context.projectId;
  const focus = useMemo(() => focusOf({ ...(params.releaseId ? { releaseId: params.releaseId } : {}), ...(params.buildRef ? { buildRef: params.buildRef } : {}), ...(params.versionId ? { versionId: params.versionId } : {}) }), [params.releaseId, params.buildRef, params.versionId]);
  const scope = params.all && !focus ? undefined : (params.projectId ?? followed);
  const names = useMemo(() => new Map([...(projects ?? []).map((p) => [p.projectId, p.name] as const), ...live.map((p) => [p.id, p.name] as const)]), [projects, live]);
  const name = scope ? names.get(scope) ?? scope : undefined;
  const records = useProjectRecords(scope, visible);
  const tab = tabOf(params);
  const heading = useRef<HTMLHeadingElement>(null);
  const navigated = useRef(false);

  // following: when the workspace's project changes, a project picked inside the panel gives way (a pinned panel keeps its own)
  const prevFollowed = useRef(followed);
  useEffect(() => {
    if (prevFollowed.current === followed) return;
    prevFollowed.current = followed;
    if (context.mode === 'follow' && params.projectId && !focus) setParams({ projectId: undefined });
  }, [followed]); // eslint-disable-line react-hooks/exhaustive-deps

  const focusLabel = useMemo(() => {
    if (!focus) return undefined;
    if (focus.kind === 'build') return records.builds?.find((b) => b.id === focus.ref || b.buildId === focus.ref || b.label.toLowerCase() === focus.ref.toLowerCase())?.label ?? (/^B\d+$/i.test(focus.ref) ? focus.ref.toUpperCase() : 'Build');
    if (focus.kind === 'release') return records.releases?.find((r) => r.id === focus.ref)?.label ?? 'Release';
    return records.versions?.find((v) => v.id === focus.ref)?.label ?? 'Version';
  }, [focus, records.builds, records.releases, records.versions]);
  useEffect(() => { setTitle(focus ? `${focus.kind === 'release' ? 'Release' : focus.kind === 'version' ? 'Version' : 'Build'} ${focusLabel}${name ? ` · ${name}` : ''}` : name ? `Releases · ${name}` : 'Releases · all projects'); }, [focus, focusLabel, name, setTitle]);
  useEffect(() => { if (navigated.current && focus) { navigated.current = false; heading.current?.focus(); } }, [focus?.kind, focus?.ref]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (patch: Partial<ReleasesParams>) => { navigated.current = true; setParams({ projectId: scope, buildRef: undefined, versionId: undefined, releaseId: undefined, ...patch }); };
  const back = () => setParams({ buildRef: undefined, versionId: undefined, releaseId: undefined, tab });
  const issue = (projectId: string, issueId: string, key?: string) => openIssue(projectId, issueId, { ...(key ? { key } : {}), from: panelId });

  const tabKeys = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const at = TABS.findIndex((t) => t.id === tab), next = TABS[(at + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length]!;
    setParams({ tab: next.id, buildRef: undefined, versionId: undefined, releaseId: undefined });
    requestAnimationFrame(() => (document.getElementById(`rl-tab-${panelId}-${next.id}`) as HTMLElement | null)?.focus());
  };

  return (
    <div className={`sw-fill rl-panel${focus ? ' has-focus' : ''}`}>
      <div className={`rl-wrap${focus ? ' split' : ''}`}>
        <section className="rl-side" aria-label="Releases">
          <div className="rl-tools">
            {followed || params.projectId ? (
              <div className="is-scope" role="radiogroup" aria-label="Which projects">
                <button role="radio" aria-checked={!!scope} className={scope ? 'on' : ''} onClick={() => setParams({ all: undefined })}>{names.get(params.projectId ?? followed ?? '') ?? 'This project'}</button>
                <button role="radio" aria-checked={!scope} className={!scope ? 'on' : ''} onClick={() => setParams({ all: true, buildRef: undefined, versionId: undefined, releaseId: undefined })}>All projects</button>
              </div>
            ) : <span className="is-scope-note faint">Every project{context.mode === 'follow' ? ' (the workspace follows none)' : ''}</span>}
            {scope ? (
              <div className="rl-tabs" role="tablist" aria-label="Release records" onKeyDown={tabKeys}>
                {TABS.map((t) => (
                  <button key={t.id} id={`rl-tab-${panelId}-${t.id}`} role="tab" aria-selected={tab === t.id} tabIndex={tab === t.id ? 0 : -1} className={tab === t.id ? 'on' : ''} onClick={() => setParams({ tab: t.id, buildRef: undefined, versionId: undefined, releaseId: undefined })}><t.icon size={12} aria-hidden /> {t.label}</button>
                ))}
              </div>
            ) : null}
            {/* G1: "Read release records now" (B2's marked slot): the service reads the release controller's own folder */}
            <span className="rl-slot" data-slot="read-release-records"><ReadRecords visible={visible} onRead={() => records.reload()} /></span>
            <span className="grow" />
            <span className="rl-records-only faint">This is a log of your builds and releases. It doesn’t build, install or publish anything.</span>
          </div>
          <div className="is-scroll rl-scroll">
            {!scope ? <Overview projects={projects} names={names} visible={visible} onOpen={(id) => setParams({ projectId: id, all: undefined })} /> : (
              <>
                {records.error && !records.builds ? <div className="sw-panel-unavailable" role="alert"><p>Couldn’t read the release records: {records.error}</p><button className="btn sm" onClick={() => records.reload()}>Try again</button></div> : null}
                {tab === 'versions' ? <VersionsList pid={scope} records={records} selected={focus?.kind === 'version' ? focus.ref : undefined} onOpen={(v) => pick({ versionId: v.id })} /> : null}
                {tab === 'builds' ? <BuildsList pid={scope} name={name ?? scope} records={records} selected={focus?.kind === 'build' ? focus.ref : undefined} onOpen={(b) => pick({ buildRef: b.label })} /> : null}
                {tab === 'releases' ? <ReleasesList pid={scope} records={records} selected={focus?.kind === 'release' ? focus.ref : undefined} onOpen={(r) => pick({ releaseId: r.id })} /> : null}
                {tab === 'running' ? <RunningView pid={scope} records={records} /> : null}
              </>
            )}
          </div>
        </section>
        {focus && scope ? (
          <section className="rl-main" aria-label={`${focus.kind} detail`}>
            <header className="rl-d-head">
              <button className="sw-icon-btn rl-back" onClick={back} aria-label="Back to the list" title="Back to the list"><ArrowLeft size={14} /></button>
              <h3 ref={heading} tabIndex={-1} className="rl-d-title">{focus.kind === 'release' ? 'Release' : focus.kind === 'version' ? 'Version' : 'Build'} {focusLabel}</h3>
              {params.projectId && followed && params.projectId !== followed ? <span className="is-proj" title="This record's project">{name}</span> : null}
            </header>
            <div className="rl-d-scroll">
              {focus.kind === 'build' ? <BuildDetail key={focus.ref} pid={scope} buildRef={focus.ref} records={records} visible={visible} onIssue={issue} onRelease={(id) => pick({ releaseId: id })} /> : null}
              {focus.kind === 'version' ? <VersionDetail key={focus.ref} pid={scope} versionId={focus.ref} records={records} visible={visible} onIssue={issue} onBuild={(label) => pick({ buildRef: label })} onRelease={(id) => pick({ releaseId: id })} /> : null}
              {focus.kind === 'release' ? <ReleaseDetail key={focus.ref} pid={scope} name={name ?? scope} releaseId={focus.ref} records={records} visible={visible} onIssue={(id) => issue(scope, id)} onBuild={(label) => pick({ buildRef: label })} onVersion={(id) => pick({ versionId: id })} /> : null}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- reading the release controller's records

/**
 * "Read release records now" (G1, 2026-11-20): asks the service to read the release controller's recorded builds,
 * receipts and checks (POST /api/issues/release-records, no body: the page names no fact) and says what the last read took
 * in, in plain words (GET on the same path). A record read; it builds, installs or restarts nothing.
 */
export function ReadRecords({ visible, onRead }: { visible: boolean; onRead: () => void }) {
  const [status, setStatus] = useState<IngestStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const toast = useApp((s) => s.toast);
  useEffect(() => { if (!visible) return; let live = true; issuesApi.releaseRecords().then((s) => { if (live) setStatus(s); }, (e: Error) => { if (live) setError(e.message); }); return () => { live = false; }; }, [visible]);
  const read = async () => {
    setBusy(true); setError(undefined);
    try { const r = await issuesApi.readReleaseRecords(); setStatus(r.status); onRead(); }
    catch (e) { setError((e as Error).message); toast(`Couldn’t read the release records: ${(e as Error).message}`, 'warn'); }
    finally { setBusy(false); }
  };
  const words = recordsPassWords(status);
  return (
    <span className="rl-records">
      <button className="btn sm ghost" disabled={busy || status?.running} onClick={() => void read()} title="Read the recorded builds, install attempts and checks again"><ClipboardList size={11} aria-hidden /> {busy ? 'Reading…' : 'Read release records now'}</button>
      <span className="faint rl-records-line" role="status" title={words.detail.join(' ')}>{error ? `Couldn’t read: ${error}` : words.line}</span>
    </span>
  );
}

// ---------------------------------------------------------------- the all-projects overview

function Overview({ projects, names, visible, onOpen }: { projects: ReturnType<typeof useIssueProjects>['projects']; names: Map<string, string>; visible: boolean; onOpen: (id: string) => void }) {
  const list = useMemo(() => (projects ?? []).filter((p) => !p.archived).sort((a, b) => b.counts.total - a.counts.total || a.name.localeCompare(b.name)), [projects]);
  const rows = useOverview(list.map((p) => p.projectId), visible);
  if (!projects) return <div className="sw-panel-loading pulse" role="status">Reading projects…</div>;
  if (!list.length) return <div className="is-empty"><PackageCheck size={22} aria-hidden /><p>No project has release records yet. Open a project to plan a version or record a build.</p></div>;
  return (
    <ul className="rl-list rl-overview" aria-label="Projects">
      {list.slice(0, 24).map((p) => {
        const r = rows[p.projectId];
        const newest = r?.builds?.[0];
        return (
          <li key={p.projectId} className="rl-ov">
            <div className="rl-ov-head">
              <strong className="is-proj">{names.get(p.projectId) ?? p.name}</strong>
              <span className="faint">{p.counts.open} open issue{p.counts.open === 1 ? '' : 's'}</span>
              <span className="grow" />
              <button className="btn sm" onClick={() => onOpen(p.projectId)} aria-label={`Open ${p.name}’s releases`}>Open</button>
            </div>
            {!r ? <p className="faint">Reading…</p> : r.error ? <p className="is-warn-line">{r.error}</p> : (
              <div className="rl-ov-body">
                <span>{newest ? <>Newest build <strong>{newest.label}</strong> · {sourceLine(newest)} · {provenanceWords(newest.provenance).toLowerCase()}</> : 'No build recorded'}</span>
                {r.runtime?.instances.slice(0, 3).map((i) => <span key={i.instanceId} className="faint">{instanceLine(i, namedBuilds(r.builds ?? [], r.runtime)).headline}{i.last ? ` · ${i.current ? 'current' : 'unknown now'} · ${when(i.last.at)}` : ''}</span>)}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- lists

function VersionsList({ pid, records, selected, onOpen }: { pid: string; records: ProjectRecords; selected?: string; onOpen: (v: PlannedVersion) => void }) {
  const [creating, setCreating] = useState(false);
  const versions = records.versions;
  // the rows share one gliding highlight (UI package 3); the open record keeps its own look
  const glide = useGlideRef({ rows: '.rl-row', className: 'g-row' });
  return (
    <>
      <div className="rl-list-tools"><button className={`btn sm${selected ? '' : ' primary'}`} onClick={() => setCreating(true)}><CalendarPlus size={12} /> Plan a version</button></div>
      {creating ? <VersionForm projectId={pid} onCancel={() => setCreating(false)} onDone={(v) => { setCreating(false); records.reload(['versions']); onOpen(v); }} /> : null}
      {!versions ? <div className="sw-panel-loading pulse" role="status">Reading versions…</div> : versions.length ? (
        <ul className="rl-list" aria-label="Planned versions" ref={glide}>
          {[...versions].reverse().map((v) => {
            const builds = (records.builds ?? []).filter((b) => b.versionId === v.id);
            const rels = (records.releases ?? []).filter((r) => r.versionId === v.id);
            return (
              <li key={v.id}>
                <button className={`rl-row${selected === v.id ? ' sel' : ''}`} aria-current={selected === v.id ? 'true' : undefined} onClick={() => onOpen(v)}>
                  <span className="rl-row-key">{v.label}</span>
                  <span className={`rl-vstate s-${v.state}`}>{VERSION_STATE_LABEL[v.state]}</span>
                  <span className="rl-row-meta faint">{builds.length} build{builds.length === 1 ? '' : 's'} · {rels.length} release{rels.length === 1 ? '' : 's'} · updated {when(v.updatedAt)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : <div className="is-empty"><CalendarPlus size={22} aria-hidden /><p>No planned version yet. A version is what you plan to ship. Builds record what was actually built.</p></div>}
    </>
  );
}

function BuildsList({ pid, name, records, selected, onOpen }: { pid: string; name: string; records: ProjectRecords; selected?: string; onOpen: (b: BuildRecord) => void }) {
  const [recording, setRecording] = useState(false);
  const [shown, setShown] = useState(BUILD_PAGE);
  const builds = records.builds;
  const glide = useGlideRef({ rows: '.rl-row', className: 'g-row' });
  return (
    <>
      <div className="rl-list-tools"><button className="btn sm" onClick={() => setRecording(true)}><Package size={12} /> Record a build…</button></div>
      {recording ? <RecordBuildForm projectId={pid} projectName={name} versions={records.versions ?? []} onCancel={() => setRecording(false)} onDone={(b) => { setRecording(false); records.reload(['builds']); onOpen(b); }} /> : null}
      {!builds ? <div className="sw-panel-loading pulse" role="status">Reading builds…</div> : builds.length ? (
        <>
          <ul className="rl-list" aria-label="Builds" ref={glide}>
            {builds.slice(0, shown).map((b) => {
              const { included } = membershipRows(b);
              const loose = included.filter((m) => m.certainty === 'candidate' || m.certainty === 'uncertain').length;
              const sel = selected && (selected === b.label || selected === b.buildId || selected === b.id);
              return (
                <li key={b.id}>
                  <button className={`rl-row${sel ? ' sel' : ''}`} aria-current={sel ? 'true' : undefined} onClick={() => onOpen(b)}>
                    <span className="rl-row-key">{b.label}</span>
                    <ProvenanceBadge build={b} />
                    <span className="rl-row-title">{sourceLine(b)}</span>
                    <span className="rl-row-meta faint">{included.length} issue{included.length === 1 ? '' : 's'}{loose ? ` (${loose} not confirmed)` : ''} · built {when(b.builtAt)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          {builds.length > shown || records.buildsMore ? <div className="is-more-row"><button className="btn sm" onClick={() => { if (builds.length <= shown + BUILD_PAGE && records.buildsMore) records.moreBuilds(); setShown(shown + BUILD_PAGE); }}>Show more ({Math.min(shown, builds.length)} shown)</button></div> : null}
        </>
      ) : <div className="is-empty"><Package size={22} aria-hidden /><p>No build recorded for {name}. Builds made by the release script appear here automatically. You can record any other build by hand, and it’s marked as recorded by hand.</p></div>}
    </>
  );
}

function ReleasesList({ pid, records, selected, onOpen }: { pid: string; records: ProjectRecords; selected?: string; onOpen: (r: ReleaseRecord) => void }) {
  const [creating, setCreating] = useState(false);
  const releases = records.releases;
  const label = (id: string) => records.builds?.find((b) => b.buildId === id)?.label ?? id.slice(0, 10);
  return (
    <>
      <div className="rl-list-tools"><button className="btn sm" onClick={() => setCreating(true)}><Rocket size={12} /> New release</button></div>
      {creating ? <ReleaseForm projectId={pid} builds={records.builds ?? []} versions={records.versions ?? []} onCancel={() => setCreating(false)} onDone={(r) => { setCreating(false); records.reload(['releases']); onOpen(r); }} /> : null}
      {!releases ? <div className="sw-panel-loading pulse" role="status">Reading releases…</div> : releases.length ? (
        <ul className="rl-list" aria-label="Releases">
          {[...releases].reverse().map((r) => (
            <li key={r.id}>
              <button className={`rl-row${selected === r.id ? ' sel' : ''}`} aria-current={selected === r.id ? 'true' : undefined} onClick={() => onOpen(r)}>
                <span className="rl-row-key">{r.label}</span>
                <span className={`rl-state s-${r.state}`}>{r.state === 'finalized' ? 'Finalized' : 'Draft'}</span>
                <span className="rl-row-title">{r.channel}</span>
                <span className="rl-row-meta faint">{r.buildIds.length ? r.buildIds.map(label).join(', ') : 'no builds'}{r.events.length ? ` · ${r.events.length} event${r.events.length === 1 ? '' : 's'} recorded` : ''} · {when(r.updatedAt)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : <div className="is-empty"><Rocket size={22} aria-hidden /><p>No release yet. A release picks builds and a channel and drafts notes from what they include. It doesn’t publish anything.</p></div>}
    </>
  );
}

function RunningView({ pid, records }: { pid: string; records: ProjectRecords }) {
  const [form, setForm] = useState<'receipt' | 'observation'>();
  const rt: RuntimeView | undefined = records.runtime;
  // builds outside the page read are named from the runtime view's labels (G1)
  const builds = namedBuilds(records.builds ?? [], rt);
  return (
    <>
      <div className="rl-list-tools">
        <button className="btn sm" onClick={() => setForm('receipt')}><Rocket size={12} /> Record an install attempt…</button>
        <button className="btn sm" onClick={() => setForm('observation')}><Radio size={12} /> Record an observation…</button>
      </div>
      {form === 'receipt' ? <RecordReceiptForm projectId={pid} builds={builds} onCancel={() => setForm(undefined)} onDone={() => { setForm(undefined); records.reload(['runtime']); }} /> : null}
      {form === 'observation' ? <RecordObservationForm projectId={pid} builds={builds} onCancel={() => setForm(undefined)} onDone={() => { setForm(undefined); records.reload(['runtime']); }} /> : null}
      {!rt ? <div className="sw-panel-loading pulse" role="status">Reading running state…</div> : (
        <div className="rl-stack">
          <InstancesSection runtime={rt} builds={builds} title="Running state per instance" />
          <section className="is-sec" aria-labelledby="rl-att-h">
            <h4 id="rl-att-h">Install attempts</h4>
            <AttemptsList receipts={rt.receipts} builds={builds} />
            {rt.receipts.length >= 200 ? <p className="faint">Showing the newest 200 install attempts.</p> : null}
          </section>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- details

function BuildDetail({ pid, buildRef, records, visible, onIssue, onRelease }: { pid: string; buildRef: string; records: ProjectRecords; visible: boolean; onIssue: (projectId: string, issueId: string, key?: string) => void; onRelease: (id: string) => void }) {
  const read = useRead<BuildRecord>(`${pid}/${buildRef}`, readBuild(pid, buildRef), visible, records.recordTick);
  const [reconcile, setReconcile] = useState<Member>();
  const [asserting, setAsserting] = useState(false);
  const [newRelease, setNewRelease] = useState(false);
  const b = read.value;
  if (!b) return read.status === 404 ? <div className="sw-panel-unavailable"><p>No build {buildRef} is recorded in this project.</p></div> : read.error ? <div className="sw-panel-unavailable" role="alert"><p>{read.error}</p><button className="btn sm" onClick={read.reload}>Try again</button></div> : <div className="sw-panel-loading pulse" role="status">Opening the build…</div>;
  const builds = namedBuilds(records.builds ?? [b], records.runtime);
  const holding = (records.releases ?? []).filter((r) => r.buildIds.includes(b.buildId));
  return (
    <div className="rl-stack">
      <div className="rl-summary">
        <ProvenanceBadge build={b} />
        <span>{sourceLine(b)}</span>
        <span className="faint">built {when(b.builtAt)}</span>
      </div>
      {b.provenance !== 'observed' ? <p className="rl-plain">{provenanceWords(b.provenance)} by {b.recordedBy.label}. The release script didn’t record this build, so its issues are only ones added by hand or likely candidates.</p> : null}
      <div className="rl-d-cols">
        <div className="rl-stack">
          <section className="is-sec" aria-labelledby="rl-mem-h">
            <div className="is-sec-head"><h4 id="rl-mem-h">Included issues and attempts</h4><button className="btn sm ghost" onClick={() => setAsserting(true)}>Add another issue…</button></div>
            <p className="faint rl-note">Worked out once, when the build was recorded. Later corrections are added below, with who made them.</p>
            <MembershipList build={b} onIssue={(m) => onIssue(pid, m.issueId, m.issueKey || undefined)} onReconcile={setReconcile} />
            {reconcile ? <ReconcileForm projectId={pid} build={b} member={reconcile} onCancel={() => setReconcile(undefined)} onDone={(next) => { setReconcile(undefined); read.adopt(next); records.reload(['builds']); }} /> : null}
            {asserting ? <AssertIssueForm projectId={pid} build={b} onCancel={() => setAsserting(false)} onDone={(next) => { setAsserting(false); read.adopt(next); records.reload(['builds']); }} /> : null}
          </section>
          <BuildVerification build={b} />
          <CorrectionsList build={b} />
          <BuildIdentity build={b} />
        </div>
        <div className="rl-stack">
          {records.runtime ? <InstancesSection runtime={records.runtime} builds={builds} focus={b} title={`Where ${b.label} runs`} /> : null}
          {records.runtime ? <section className="is-sec" aria-labelledby="rl-batt-h"><h4 id="rl-batt-h">Install attempts of {b.label}</h4><AttemptsList receipts={records.runtime.receipts} builds={builds} focusBuildId={b.buildId} pageSize={6} /></section> : null}
          <section className="is-sec" aria-labelledby="rl-brel-h">
            <div className="is-sec-head"><h4 id="rl-brel-h">Releases holding it</h4><button className="btn sm ghost" onClick={() => setNewRelease(true)}><Rocket size={11} /> New release with {b.label}</button></div>
            {newRelease ? <ReleaseForm projectId={pid} builds={records.builds ?? [b]} versions={records.versions ?? []} preset={{ buildIds: [b.buildId], ...(b.versionId ? { versionId: b.versionId } : {}) }} onCancel={() => setNewRelease(false)} onDone={(r) => { setNewRelease(false); records.reload(['releases']); onRelease(r.id); }} /> : null}
            {holding.length ? <ul className="rl-list">{holding.map((r) => <li key={r.id}><button className="is-link" onClick={() => onRelease(r.id)}>{r.label}</button> <span className="faint">{r.channel} · {r.state === 'finalized' ? 'finalized' : 'draft'}</span></li>)}</ul> : <p className="faint">No release holds this build.</p>}
          </section>
        </div>
      </div>
    </div>
  );
}

function VersionDetail({ pid, versionId, records, visible, onIssue, onBuild, onRelease }: { pid: string; versionId: string; records: ProjectRecords; visible: boolean; onIssue: (projectId: string, issueId: string, key?: string) => void; onBuild: (label: string) => void; onRelease: (id: string) => void }) {
  const toast = useApp((s) => s.toast);
  const read = useRead(`${pid}/${versionId}`, readVersion(pid, versionId), visible, records.tick);
  const [sheet, setSheet] = useState<'edit' | 'scope' | 'move' | 'release'>();
  const [details, setDetails] = useState<Record<string, IssueDetail>>({});
  const v = read.value;
  if (!v) return read.status === 404 ? <div className="sw-panel-unavailable"><p>This planned version is not in the project.</p></div> : read.error ? <div className="sw-panel-unavailable" role="alert"><p>{read.error}</p><button className="btn sm" onClick={read.reload}>Try again</button></div> : <div className="sw-panel-loading pulse" role="status">Opening the version…</div>;
  const unfinished = v.planned.filter((i) => OPEN_STATUSES.includes(i.status)).length;
  const expand = async (issueId: string) => { try { const d = await readIssue(pid, issueId)(); setDetails((m) => ({ ...m, [issueId]: d })); } catch (e) { toast((e as Error).message, 'warn'); } };
  return (
    <div className="rl-stack">
      <div className="rl-summary">
        <span className={`rl-vstate s-${v.version.state}`}>{VERSION_STATE_LABEL[v.version.state]}</span>
        <span>{v.planned.length} planned · {unfinished} unfinished · {v.built.length} build{v.built.length === 1 ? '' : 's'} · {v.releases.length} release{v.releases.length === 1 ? '' : 's'}</span>
        <span className="grow" />
        <button className="btn sm ghost" onClick={() => setSheet('edit')}><Pencil size={11} /> Edit</button>
        <button className="btn sm ghost" onClick={() => setSheet('scope')}><ClipboardList size={11} /> Choose planned issues</button>
        <button className="btn sm ghost" disabled={!unfinished} onClick={() => setSheet('move')}>Move unfinished scope…</button>
        <button className="btn sm ghost" onClick={() => setSheet('release')}><Rocket size={11} /> New release</button>
      </div>
      {sheet === 'edit' ? <VersionForm projectId={pid} version={v.version} onCancel={() => setSheet(undefined)} onDone={(next) => { setSheet(undefined); read.adopt({ ...v, version: next }); records.reload(['versions']); }} /> : null}
      {sheet === 'scope' ? <ScopePicker projectId={pid} version={v.version} onClose={() => { setSheet(undefined); read.reload(); }} /> : null}
      {sheet === 'move' ? <MoveUnfinishedForm projectId={pid} from={v.version} versions={records.versions ?? []} unfinished={unfinished} onCancel={() => setSheet(undefined)} onDone={(n, to) => { setSheet(undefined); read.reload(); toast(`Moved ${n} unfinished issue${n === 1 ? '' : 's'} to ${to.label}. No build changed.`, 'info'); }} /> : null}
      {sheet === 'release' ? <ReleaseForm projectId={pid} builds={records.builds ?? []} versions={records.versions ?? []} preset={{ versionId: v.version.id, buildIds: v.built.map((b) => b.buildId) }} onCancel={() => setSheet(undefined)} onDone={(r) => { setSheet(undefined); records.reload(['releases']); onRelease(r.id); }} /> : null}
      {v.version.notesDraft.trim() ? <section className="is-sec"><h4>Planning notes</h4><p className="is-prose">{v.version.notesDraft}</p></section> : null}
      <section className="is-sec" aria-labelledby="rl-cmp-h">
        <h4 id="rl-cmp-h">Planned against built</h4>
        <ScopeCompare view={v} onIssue={(r) => onIssue(pid, r.issueId, r.key)} detailFor={(id) => details[id]} onExpand={(r) => void expand(r.issueId)} />
        {v.built.length ? <p className="faint rl-note">Builds of this version: {v.built.map((b, n) => <span key={b.buildId}>{n ? ', ' : ''}<button className="is-link" onClick={() => onBuild(b.label)}>{b.label}</button></span>)}</p> : <p className="faint rl-note">No build is linked to this version yet. A build is linked when it names this version, or when a release of this version includes it.</p>}
      </section>
      {v.releases.length ? <section className="is-sec"><h4>Releases of {v.version.label}</h4><ul className="rl-list">{v.releases.map((r) => <li key={r.id}><button className="is-link" onClick={() => onRelease(r.id)}>{r.label}</button> <span className="faint">{r.channel} · {r.state === 'finalized' ? 'finalized' : 'draft'}</span></li>)}</ul></section> : null}
      <PlanningPreview projectId={pid} versionId={v.version.id} label={v.version.label} />
    </div>
  );
}

function ReleaseDetail({ pid, name, releaseId, records, visible, onIssue, onBuild, onVersion }: { pid: string; name: string; releaseId: string; records: ProjectRecords; visible: boolean; onIssue: (issueId: string) => void; onBuild: (label: string) => void; onVersion: (id: string) => void }) {
  const r = records.releases?.find((x) => x.id === releaseId);
  const [sheet, setSheet] = useState<'event' | 'builds'>();
  if (!records.releases) return <div className="sw-panel-loading pulse" role="status">Opening the release…</div>;
  if (!r) return <div className="sw-panel-unavailable"><p>This release is not in the project.</p></div>;
  const label = (id: string) => records.builds?.find((b) => b.buildId === id)?.label ?? id.slice(0, 12);
  const version = records.versions?.find((v) => v.id === r.versionId);
  return (
    <div className="rl-stack">
      <div className="rl-summary">
        <span className={`rl-state s-${r.state}`}>{r.state === 'finalized' ? 'Finalized' : 'Draft'}</span>
        <span>channel {r.channel}</span>
        {version ? <span>version <button className="is-link" onClick={() => onVersion(version.id)}>{version.label}</button></span> : null}
        <span>builds {r.buildIds.length ? r.buildIds.map((id, n) => <span key={id}>{n ? ', ' : ''}<button className="is-link" onClick={() => onBuild(label(id))}>{label(id)}</button></span>) : 'none'}</span>
        <span className="grow" />
        {r.state === 'draft' ? <button className="btn sm ghost" onClick={() => setSheet('builds')}><Package size={11} /> Change builds…</button> : null}
      </div>
      {sheet === 'builds' ? <ReleaseBuildsForm pid={pid} release={r} builds={records.builds ?? []} onCancel={() => setSheet(undefined)} onDone={() => { setSheet(undefined); records.reload(['releases']); }} /> : null}
      <div className="rl-d-cols">
        <NotesEditor projectId={pid} projectName={name} releaseId={r.id} visible={visible} tick={records.recordTick} onIssue={onIssue} onChanged={() => records.reload(['releases'])} />
        <section className="is-sec" aria-labelledby="rl-ev-h">
          <div className="is-sec-head"><h4 id="rl-ev-h">Distribution events</h4><button className="btn sm ghost" onClick={() => setSheet('event')}><Radio size={11} /> Record an event…</button></div>
          <p className="faint rl-note">What was done outside the app, and who did it. Recording an event doesn’t run or publish anything.</p>
          {sheet === 'event' ? <ReleaseEventForm projectId={pid} release={r} onCancel={() => setSheet(undefined)} onDone={() => { setSheet(undefined); records.reload(['releases']); }} /> : null}
          {r.events.length ? <ul className="rl-list">{[...r.events].reverse().map((e) => <li key={e.id} className="rl-event"><strong>{releaseEventWords(e.kind)}</strong>{e.target || e.note ? <span>{e.target ? `to ${e.target}` : ''}{e.target && e.note ? ': ' : ''}{e.note ?? ''}</span> : null} <span className="rl-prov p-manual">{e.provenance === 'observed' ? '◆ Observed' : `◇ ${provenanceWords(e.provenance)}`}</span> <span className="faint">{e.by.label} · {when(e.at)}</span></li>)}</ul> : <p className="faint">No event recorded.</p>}
        </section>
      </div>
    </div>
  );
}

/** The builds of a draft release, changed by the owner at the revision it was opened at. */
function ReleaseBuildsForm({ pid, release, builds, onDone, onCancel }: { pid: string; release: ReleaseRecord; builds: BuildRecord[]; onDone: () => void; onCancel: () => void }) {
  const [picked, setPicked] = useState(() => new Set(release.buildIds));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const save = async () => {
    setBusy(true); setProblem(undefined);
    try { await issuesApi.updateRelease(pid, release.id, { expectedRevision: release.revision, buildIds: [...picked] }); onDone(); }
    catch (e) { setProblem(e instanceof ApiError && e.code === 'CONFLICT' ? `${e.message} Nothing was changed. The release has been loaded again.` : (e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <form className="is-sheet rl-sheet" aria-label={`Builds in ${release.label}`} onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <h4><Package size={13} /> Builds in {release.label}</h4>
      <p className="is-plain">The draft notes follow what the chosen builds include. Changing the builds doesn’t build or publish anything.</p>
      <ul className="rl-pick">{builds.slice(0, 60).map((b) => <li key={b.buildId}><label className="is-check"><input type="checkbox" checked={picked.has(b.buildId)} onChange={(e) => { const next = new Set(picked); if (e.target.checked) next.add(b.buildId); else next.delete(b.buildId); setPicked(next); }} /> <strong>{b.label}</strong> <span className="faint">{sourceLine(b)}</span></label></li>)}</ul>
      {problem ? <p className="is-warn-line" role="alert">{problem}</p> : null}
      <div className="is-sheet-foot"><button type="submit" className="btn sm primary" disabled={busy}>Save builds</button><button type="button" className="btn sm ghost" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
