import { moduleOn, offeredRuntimes } from '../modules';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Activity, ArrowLeft, ArrowUpRight, BookOpen, Bot, Folder, FolderGit2, FolderOpen, FolderX, GitCommitHorizontal, GitBranch, GitPullRequestArrow, Hand, ListChecks, LocateFixed, Network, Pencil, Plus, RefreshCw, Sparkles } from 'lucide-react';
import type { AgentProvider, AgentSummary, Overview, Project, ProjectPage, ProjectSummary, SummaryItem, SummaryRefreshRun, SummarySource } from '@shared/types';
import { api, ApiError } from '../api';
import { useApp, useWs } from '../store';
import { EmptyState, relTime } from '../components/ui';
import { useGlideRef } from '../ui/glide';
import { ProviderMark, STATE, StateDot } from '../agents/AgentsView';
import { providerName, sessionHome } from '../agents/capability';
import { MANAGED_RUNTIMES } from '@shared/crew-runtimes';
import { AttentionList, useAttention } from '../orchestration/AttentionList';
import { OutboxList } from '../orchestration/OutboxList';
import { reloadOverview, useOverview as useSharedOverview } from '../command/useOverview';
import { landingApi, landingRows, pageActivity, rowWords, runWords, staleIds, waitingByProject, type LandingRow, type PageActivityLine } from './landing';

/**
 * The project page (the owner’s redesign, 2026-10-02): where a project stands, what is waiting on the owner, which agents are on
 * it and what happened, all filled in from what already exists. The only thing written is the summary, on request.
 * 2026-11-03 (agent experiment): the Projects panel opens on every project at once (the landing) until one is chosen,
 * and a project page is one flow with no tabs.
 */

function errText(e: unknown): string {
  return e instanceof ApiError ? e.message : (e as Error)?.message ?? String(e);
}

/** A session's runtime and where it lives, in the shared words: "Claude app", "Grok · Agentic OS", "Codex · CLI". */
export function who(a: Pick<AgentSummary, 'app' | 'origin' | 'provider' | 'managedId'>): string {
  const name = providerName(a.provider), home = sessionHome(a);
  return home.startsWith(name) ? home : `${name} · ${home}`;
}

/**
 * The runtimes a project page offers (2026-11-05, wave 5 P6): every one New agent can start in a project's folder. All
 * six managed runtimes work in their folder (Local's adapter included), so this is the New agent toggle's own list.
 */
export const PROJECT_RUNTIMES: readonly AgentProvider[] = MANAGED_RUNTIMES;

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const that = new Date(d);
  that.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - that.getTime()) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** The first message for an agent started from the page: the project, where it stands, and the step. */
export function briefFor(project: Project, summary: ProjectSummary | undefined, step?: string, owner?: string | null): string {
  return [
    `Project: ${project.name}${project.rootPath ? ` (${project.rootPath})` : ''}`,
    summary ? `Where it stands: ${summary.standing}` : '',
    step ? `Your task: ${step}` : 'Your task: ',
    project.vaultNotePath ? `${owner ? `${owner}'s` : 'The owner’s'} notes on this project are in their notes folder, in "${project.vaultNotePath}". Read the newest sections before changing anything, if you can reach them.` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * The all-projects overview: the shared one (command/useOverview.ts, 2026-11-20), asked every 20 s while the window is
 * shown however many readers there are, instead of a second copy polled beside it; `reload` reads it again at once, for
 * every reader. A failed read keeps the last one (the rail still lists the projects without their counts).
 */
function useOverview(): { overview?: Overview; reload: () => void } {
  return { overview: useSharedOverview(), reload: reloadOverview };
}

/**
 * The Projects view, and the Projects panel's content. In a panel, the project shown is the panel's own (`projectId`,
 * with `onSelect`): with none, the landing lists every project, and `onBack` returns there from a project. Otherwise it
 * is the app's selected project.
 */
export function ProjectsView(props: { projectId?: string; onSelect?: (id: string) => void; onBack?: () => void; onUnassigned?: () => void; workspaceProjectId?: string } = {}) {
  const ws = useWs();
  const globalProjectId = useApp((s) => s.selectedProjectId);
  const selectGlobal = useApp((s) => s.selectProject);
  const inPanel = !!props.onSelect;
  const selectedProjectId = inPanel ? props.projectId : globalProjectId;
  const selectProject = props.onSelect ?? selectGlobal;
  const setModal = useApp((s) => s.setModal);
  const { overview, reload } = useOverview();
  const projects = useMemo(() => (ws?.projects ?? []).filter((p) => !p.archived), [ws?.projects]);
  const project = projects.find((p) => p.id === selectedProjectId) ?? (inPanel ? undefined : projects[0]);

  // the page's tab was remembered until 2026-11-03; a page now always opens on its overview
  useEffect(() => {
    try {
      window.localStorage.removeItem('aos.pj.tab');
    } catch {
      /* storage unavailable: nothing to forget */
    }
  }, []);
  // the rail's projects share one gliding highlight (UI package 3); the open project keeps its own look
  const railGlide = useGlideRef({ rows: '.pj-rail-item', className: 'g-row' });

  if (!projects.length) {
    return (
      <div className="pj pj-empty">
        <EmptyState title="Add your first project" action={<button className="btn primary" onClick={() => setModal({ kind: 'new-project' })}><Plus size={13} /> New project</button>}>
          A project is a folder and, if you have one, its note in your notes folder. Agents working in the folder show up on its page.
        </EmptyState>
      </div>
    );
  }

  if (!project) return <Landing overview={overview} reload={reload} onSelect={selectProject} onUnassigned={props.onUnassigned} workspaceProjectId={props.workspaceProjectId} />;

  return (
    <div className="pj fade-in">
      <aside className="pj-rail" aria-label="Projects">
        <header>
          <h2>Projects</h2>
          <span className="grow" />
          <button className="btn sm ghost icon" onClick={() => setModal({ kind: 'new-project' })} aria-label="New project" title="New project">
            <Plus size={14} />
          </button>
        </header>
        {props.onBack ? (
          <button className="pj-back" onClick={props.onBack} title="Every project at once, with what needs you">
            <ArrowLeft size={13} /> Back to all projects
          </button>
        ) : null}
        <nav ref={railGlide}>
          {projects.map((p) => {
            const o = overview?.projects.find((x) => x.project.id === p.id);
            return (
              <button key={p.id} className={`pj-rail-item ${p.id === project.id ? 'on' : ''}`} aria-current={p.id === project.id ? 'page' : undefined} onClick={() => selectProject(p.id)}>
                <span className="pj-rail-ico" aria-hidden>
                  {p.repo ? <FolderGit2 size={15} /> : p.rootPath ? <Folder size={15} /> : <BookOpen size={15} />}
                </span>
                <span className="n">{p.name}</span>
                <span className="m">
                  {o?.agents.working ? (
                    <span className="w">
                      <StateDot s="working" /> {o.agents.working} working
                    </span>
                  ) : o?.agents.idle ? (
                    <span>{o.agents.idle} open</span>
                  ) : null}
                  <span className="faint">{o?.lastActivityAt ? relTime(o.lastActivityAt) : ''}</span>
                  {o?.evidenceUnavailable ? <span className="tiny warn" title={o.evidenceUnavailable}>Repository unavailable</span> : null}
                  {o?.evidenceUnchecked ? <span className="tiny faint" title={o.evidenceUnchecked}>Repository not checked</span> : null}
                </span>
              </button>
            );
          })}
        </nav>
      </aside>
      <div className="pj-compact-pick">
        {props.onBack ? (
          <button className="btn sm ghost icon" onClick={props.onBack} aria-label="Back to all projects" title="Back to all projects">
            <ArrowLeft size={14} />
          </button>
        ) : null}
        <select className="select" value={project.id} onChange={(e) => selectProject(e.target.value)} aria-label="Project">
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <button className="btn sm ghost icon" onClick={() => setModal({ kind: 'new-project' })} aria-label="New project" title="New project">
          <Plus size={14} />
        </button>
      </div>
      <ProjectPageView key={project.id} project={project} onWritten={reload} />
    </div>
  );
}

/** The summary's age as a chip: amber with the reason when it is out of date. */
function SummaryAge({ summary, stale, reason }: { summary?: ProjectSummary; stale: boolean; reason?: string }) {
  if (!summary) return <span className="pj-chip faint">No summary yet</span>;
  return (
    <span className={`pj-chip ${stale ? 'stale' : ''}`} title={stale ? (reason ?? 'Out of date') : `Written ${new Date(summary.createdAt).toLocaleString()}`}>
      Summary {relTime(summary.createdAt)}
      {stale ? ` · ${reason ?? 'out of date'}` : ''}
    </span>
  );
}

/**
 * The landing (2026-11-03, agent experiment): where everything stands and what needs the owner, one row per project, live
 * sessions first, then what waits on him, then the latest activity. "Refresh all stale" writes the out-of-date
 * summaries one at a time through the service; nothing else here changes anything.
 */
function Landing({ overview, reload, onSelect, onUnassigned, workspaceProjectId }: { overview?: Overview; reload: () => void; onSelect: (id: string) => void; onUnassigned?: () => void; workspaceProjectId?: string }) {
  const setModal = useApp((s) => s.setModal);
  const toast = useApp((s) => s.toast);
  const attention = useAttention();
  const rows = useMemo(() => landingRows(overview, waitingByProject(attention.report)), [overview, attention.report]);
  const stale = useMemo(() => staleIds(overview), [overview]);
  const [run, setRun] = useState<SummaryRefreshRun | undefined>();
  const [writing, setWriting] = useState<Set<string>>(() => new Set());
  const running = !!run && !run.finishedAt;

  // a run started earlier (another panel, before a reload) still shows its progress
  useEffect(() => {
    void landingApi.refreshRun().then(setRun, () => undefined);
  }, []);
  useEffect(() => {
    if (!running) return;
    let alive = true;
    const timer = window.setInterval(() => {
      void landingApi.refreshRun().then((r) => {
        if (!alive) return;
        setRun(r);
        if (!r || r.finishedAt) reload();
      }, () => undefined);
    }, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [running, reload]);

  const refreshAll = async () => {
    try {
      setRun(await landingApi.refreshStale());
    } catch (e) {
      toast(errText(e), 'danger');
    }
  };
  const refreshOne = async (id: string) => {
    setWriting((s) => new Set(s).add(id));
    try {
      await api.summarize(id);
      reload();
    } catch (e) {
      toast(errText(e), 'danger');
    } finally {
      setWriting((s) => {
        const n = new Set(s);
        n.delete(id);
        return n;
      });
    }
  };
  const failed = (id: string) => run?.failed.find((f) => f.projectId === id)?.error;

  return (
    <main className="pj-landing fade-in" aria-label="All projects">
      <header className="pj-land-head">
        <h1>All projects</h1>
        <span className="grow" />
        {run ? (
          <span className={`pj-chip ${running ? 'run' : run.failed.length ? 'stale' : ''}`} role="status" aria-live="polite" title={run.failed.map((f) => f.error).join('\n') || undefined}>
            {running ? <RefreshCw size={11} className="spin" /> : null} {runWords(run)}
          </span>
        ) : null}
        <span className="pj-land-head-actions">
          <button className="btn sm pj-land-refresh" onClick={() => void refreshAll()} disabled={running || !stale.length} aria-label={stale.length ? `Refresh all stale (${stale.length})` : 'Refresh all stale'} title={stale.length ? 'Writes each out-of-date summary again, one at a time' : 'No summary is out of date'}>
            <RefreshCw size={12} aria-hidden /> <span className="pj-land-refresh-full">Refresh all stale</span><span className="pj-land-refresh-short" aria-hidden="true">Refresh</span>{stale.length ? ` (${stale.length})` : ''}
          </button>
          <button className="btn sm ghost icon" onClick={() => setModal({ kind: 'new-project' })} aria-label="New project" title="New project">
            <Plus size={14} />
          </button>
        </span>
      </header>
      {!overview ? <div className="pj-none pulse">Looking…</div> : null}
      <ul className="pj-land-list">
        {rows.map((r) => (
          <LandingItem key={r.entry.project.id} row={r} here={r.entry.project.id === workspaceProjectId} busy={writing.has(r.entry.project.id) || run?.current === r.entry.project.id} failed={failed(r.entry.project.id)} canRefresh={!running} onOpen={() => onSelect(r.entry.project.id)} onRefresh={() => void refreshOne(r.entry.project.id)} />
        ))}
        {overview?.unassigned && onUnassigned ? (
          <li className="pj-land-row pj-land-unassigned">
            <button className="pj-land-open" onClick={onUnassigned} title="Conversations that aren’t in any project, in the Agents panel">
              <span className="pj-rail-ico" aria-hidden>
                <FolderX size={15} />
              </span>
              <span className="pj-land-name">
                <b>Unassigned ({overview.unassigned.sessions})</b>
                <span className="pj-land-standing faint">Conversations in no project: not in a project’s folder, and not added to one by hand.</span>
              </span>
              <span className="pj-land-state">{overview.unassigned.working ? <span className="pj-chip ok"><StateDot s="working" /> {overview.unassigned.working} working</span> : <span className="pj-chip faint">None working</span>}</span>
              <span className="pj-land-when" />
              <span className="pj-land-when">
                <ArrowUpRight size={12} /> Agents
              </span>
            </button>
          </li>
        ) : null}
      </ul>
    </main>
  );
}

function LandingItem({ row, here, busy, failed, canRefresh, onOpen, onRefresh }: { row: LandingRow; here: boolean; busy: boolean; failed?: string; canRefresh: boolean; onOpen: () => void; onRefresh: () => void }) {
  const { project, summary, summaryStale, summaryStaleReason } = row.entry;
  return (
    <li className={`pj-land-row ${row.working ? 'is-working' : ''}`}>
      <button className="pj-land-open" onClick={onOpen} title={`Open the ${project.name} page`}>
        <span className="pj-rail-ico" aria-hidden>
          {project.repo ? <FolderGit2 size={15} /> : project.rootPath ? <Folder size={15} /> : <BookOpen size={15} />}
        </span>
        <span className="pj-land-name">
          <b>
            {project.name}
            {here ? <span className="pj-chip faint">This workspace</span> : null}
          </b>
          <span className="pj-land-standing">{summary ? summary.standing : <span className="faint">{project.rootPath ?? project.vaultNotePath ?? 'No folder'}</span>}</span>
        </span>
        <span className="pj-land-state">
          {row.working ? (
            <span className="pj-chip ok">
              <StateDot s="working" /> {row.working} working
            </span>
          ) : null}
          {row.waiting ? <span className="pj-chip warn">{row.waiting} need{row.waiting === 1 ? 's' : ''} you</span> : null}
          {!row.working && !row.waiting ? <span className="pj-chip faint">{rowWords(row)}</span> : null}
        </span>
        <span className="pj-land-age">
          <SummaryAge summary={summary} stale={summaryStale} reason={summaryStaleReason} />
          {failed ? <span className="pj-chip bad" title={failed}>Refresh failed</span> : null}
        </span>
        <span className="pj-land-when" title={row.lastActivityAt ? new Date(row.lastActivityAt).toLocaleString() : undefined}>
          {row.lastActivityAt ? relTime(row.lastActivityAt) : 'No activity'}
        </span>
      </button>
      <span className="pj-land-act">
        {summary && (summaryStale || busy) ? (
          <button className="btn sm" onClick={onRefresh} disabled={busy || !canRefresh} title="Write this project's summary again">
            <RefreshCw size={12} className={busy ? 'spin' : undefined} /> {busy ? 'Writing…' : 'Refresh'}
          </button>
        ) : null}
      </span>
    </li>
  );
}

function ProjectPageView({ project, onWritten }: { project: Project; onWritten: () => void }) {
  const setModal = useApp((s) => s.setModal);
  const orch = useApp((s) => s.orch);
  const attention = useAttention(project.id);
  const liveWaiting = attention.report?.items.filter((i) => !i.mark).length ?? 0;
  const openAgents = useApp((s) => s.openAgents);
  const startAgentFrom = useApp((s) => s.startAgentFrom);
  const openCanvas = useApp((s) => s.openCanvas);
  const toast = useApp((s) => s.toast);
  const [page, setPage] = useState<ProjectPage | undefined>();
  const [err, setErr] = useState<string | undefined>();
  const [writing, setWriting] = useState(false);
  const [tick, setTick] = useState(0);
  const [allAgents, setAllAgents] = useState(false);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let alive = true;
    let timer = 0;
    const load = async () => {
      try {
        const p = await api.projectPage(project.id);
        if (alive) {
          setPage(p);
          setErr(undefined);
        }
      } catch (e) {
        if (alive) setErr(errText(e));
      } finally {
        if (alive) timer = window.setTimeout(load, 15_000);
      }
    };
    void load();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [project.id, tick]);

  const summarize = async () => {
    setWriting(true);
    try {
      await api.summarize(project.id);
      toast('Summary written', 'ok');
      reload();
      onWritten();
    } catch (e) {
      toast(errText(e), 'danger');
    } finally {
      setWriting(false);
    }
  };

  const openSource = (src: SummarySource | undefined) => {
    if (!src) return;
    if (src.kind === 'vault') setModal({ kind: 'note', path: src.locator, heading: src.fragment });
    else if (src.kind === 'session') openAgents({ projectId: project.id }, src.locator);
  };

  const summary = page?.summary;
  const sourceOf = (item: SummaryItem) => summary?.sources.find((s) => s.id === item.source);
  const busy = writing || !!page?.summarizing;
  const canStart = !!project.rootPath;
  const start = (provider: AgentProvider, step?: string) => startAgentFrom({ provider, projectId: project.id, text: briefFor(project, summary, step) });
  const writeButton = (label: string) => (
    <button className="btn sm" onClick={() => void summarize()} disabled={busy}>
      <Sparkles size={12} /> {busy ? 'Writing…' : label}
    </button>
  );
  const agentsShown = allAgents ? page?.agents ?? [] : (page?.agents ?? []).slice(0, 7);

  return (
    <main className="pj-main" aria-label={project.name}>
      <div className="pj-hero">
        <header className="pj-head">
          <div className="pj-title">
            <h1>{project.name}</h1>
            <div className="pj-meta">
              {project.rootPath ? (
                <span className="mono" title="The project's folder">
                  <FolderOpen size={12} /> {project.rootPath}
                </span>
              ) : (
                <span className="faint">No folder</span>
              )}
              {page?.git ? (
                <span title="Read from git, read-only">
                  <GitBranch size={12} />
                  <span>
                    {page.git.branch ?? 'no branch'}
                    {page.git.dirty ? <em>{`, ${page.git.dirty} uncommitted`}</em> : null}
                  </span>
                </span>
              ) : page?.evidenceUnchecked ? (
                <span className="faint" title={page.evidenceUnchecked}>
                  <GitBranch size={12} /> Repository not checked
                </span>
              ) : null}
              {page?.note ? (
                page.note.exists ? (
                  <button className="pj-link" onClick={() => setModal({ kind: 'note', path: page.note!.path })} title={`Open ${page.note.path} (read-only)`}>
                    <BookOpen size={12} /> {page.note.title} note
                  </button>
                ) : (
                  <span className="faint" title={page.note.path}>
                    <BookOpen size={12} /> note not found
                  </span>
                )
              ) : null}
            </div>
          </div>
          <div className="pj-head-actions">
            {moduleOn('canvas') ? (
              <button className="btn sm ghost" onClick={() => openCanvas(`project:${project.id}`)} title="This project’s conversations on the Canvas. Arrange them, connect them and hand work between them.">
              <Network size={12} /> Canvas
            </button>
            ) : null}
            <button className="btn sm ghost" onClick={() => setModal({ kind: 'edit-project', projectId: project.id })}>
              <Pencil size={12} /> Edit
            </button>
          </div>
        </header>
      </div>

      {err && !page ? <div className="pj-error">{err}</div> : null}

      <section className={`pj-standing ${busy ? 'busy' : ''}`} aria-labelledby="pj-standing-h">
        <div className="pj-sec-head">
          <Sparkles size={14} aria-hidden />
          <h2 id="pj-standing-h">Where it stands</h2>
          <span className="grow" />
          {summary && !busy ? <SummaryAge summary={summary} stale={!!page?.summaryStale} reason={page?.summaryStaleReason} /> : null}
          {summary ? (
            <button className="btn sm" onClick={() => void summarize()} disabled={busy} title="A small Claude model reads the note, the agents and the commits again">
              <RefreshCw size={12} className={busy ? 'spin' : undefined} /> {busy ? 'Writing…' : 'Refresh'}
            </button>
          ) : null}
        </div>
        {summary ? (
          <>
            <p className="pj-standing-text">{summary.standing}</p>
            <div className="pj-standing-meta">
              Written {relTime(summary.createdAt)} by Claude {summary.model === 'haiku' ? 'Haiku' : summary.model} · from <Sources sources={summary.sources} onOpen={openSource} />
            </div>
          </>
        ) : busy ? (
          <p className="pj-standing-text pj-writing">Reading the note, the agents and the commits…</p>
        ) : (
          <div className="pj-standing-empty">
            <p>No summary yet. A small Claude model can read {project.vaultNotePath ? 'this project’s note, ' : ''}its agents and its commits, then write a few lines here with links to where each point comes from. It runs only when you ask.</p>
            <button className="btn primary" onClick={() => void summarize()}>
              <Sparkles size={13} /> Write summary
            </button>
          </div>
        )}
      </section>

      <section className="pj-card pj-wide" aria-labelledby="pj-waiting-h">
        <div className="pj-sec-head">
          <Hand size={14} aria-hidden />
          <h2 id="pj-waiting-h">Needs you</h2>
        </div>
        {orch?.enabled ? <AttentionList projectId={project.id} report={attention.report} reload={attention.reload} max={8} /> : null}
        {orch?.enabled && attention.report && !liveWaiting && !attention.report.unread.length ? <div className="pj-none">Nothing in the live records needs you.</div> : null}
        {summary?.waiting.length && orch?.enabled ? <div className="pj-sub">From the summary written {relTime(summary.createdAt)}. It may be out of date.</div> : null}
        {!summary ? (
          <div className="pj-none pj-none-act">
            <span>{orch?.enabled ? 'The summary adds what it reads in the note.' : 'What needs you comes with the summary.'}</span>
            {busy ? null : writeButton('Write summary')}
          </div>
        ) : summary.waiting.length ? null : orch?.enabled ? null : (
          <div className="pj-none">Nothing needs you.</div>
        )}
        <ul className="pj-items">
          {summary?.waiting.map((w, i) => (
            <li key={i}>
              <span className="t">{w.text}</span>
              <SourceChip src={sourceOf(w)} onOpen={openSource} />
            </li>
          ))}
        </ul>
      </section>

      <ActivitySection project={project} page={page} />

      <section className="pj-card pj-wide" aria-labelledby="pj-agents-h">
        <div className="pj-sec-head">
          <Bot size={14} aria-hidden />
          <h2 id="pj-agents-h">Agents on this project</h2>
          <span className="grow" />
          {orch?.enabled && page?.agents.length ? (
            <button className="pj-link" onClick={() => setModal({ kind: 'handoff', projectId: project.id, mode: 'review' })} title="Ask one of your agents to review another’s work">
              <GitPullRequestArrow size={11} /> Request a review…
            </button>
          ) : null}
          {page?.agents.length ? (
            <button className="pj-link" onClick={() => openAgents({ projectId: project.id })}>
              All in Agents <ArrowUpRight size={11} />
            </button>
          ) : null}
        </div>
        {!page ? <div className="pj-none pulse">Looking…</div> : page.agents.length ? null : <div className="pj-none">No agent has worked here in the last two weeks.</div>}
        <ul className="pj-agents">
          {agentsShown.map((a) => (
            <li key={a.key}>
              <button onClick={() => openAgents({ projectId: project.id }, a.key)} title={`${STATE[a.state]}. Open the conversation.`}>
                <ProviderMark p={a.provider} size={13} />
                <span className="body">
                  <span className="top">
                    <StateDot s={a.state} />
                    <span className="t">{a.title}</span>
                  </span>
                  <span className="sub">
                    {who(a)} · {relTime(a.lastActivityAt)}
                    {a.preview?.text ? ` · ${a.preview.text}` : ''}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        {(page?.agents.length ?? 0) > 7 ? (
          <button className="pj-link" onClick={() => setAllAgents((v) => !v)}>
            {allAgents ? 'Show fewer' : `and ${page!.agents.length - 7} more`}
          </button>
        ) : null}
      </section>

      <section className="pj-next" aria-labelledby="pj-next-h">
        <div className="pj-sec-head">
          <ListChecks size={14} aria-hidden />
          <h2 id="pj-next-h">Next for an agent</h2>
          <span className="grow" />
          {canStart ? (
            <span className="faint small">You see and can edit the brief before anything starts.</span>
          ) : (
            <span className="faint small">
              Agents start in the project’s folder, and it has none yet.{' '}
              <button className="pj-link" onClick={() => setModal({ kind: 'edit-project', projectId: project.id })}>
                <Pencil size={11} /> Edit the project to give it one
              </button>
            </span>
          )}
        </div>
        <ul className="pj-items">
          {summary?.next.map((n, i) => (
            <li key={i}>
              <span className="t">{n.text}</span>
              <SourceChip src={sourceOf(n)} onOpen={openSource} />
              <span className="pj-start" role="group" aria-label="Start an agent on this">
                {offeredRuntimes(PROJECT_RUNTIMES).map((p) => (
                  <button key={p} className="btn sm ghost" disabled={!canStart} onClick={() => start(p, n.text)} title={`Start a ${providerName(p)} agent on this`}>
                    <ProviderMark p={p} size={12} /> {providerName(p)}
                  </button>
                ))}
              </span>
            </li>
          ))}
          {!summary ? (
            <li className="pj-none pj-none-act">
              <span>Suggestions come with the summary.</span>
              {busy ? null : writeButton('Write summary')}
            </li>
          ) : summary.next.length ? null : (
            <li className="pj-none">The summary found no clear next step.</li>
          )}
        </ul>
        <div className="pj-next-foot" role="group" aria-label="New agent in this project">
          {offeredRuntimes(PROJECT_RUNTIMES).map((p) => (
            <button key={p} className="btn" disabled={!canStart} onClick={() => start(p)} title={`A new ${providerName(p)} agent in this project’s folder`}>
              <ProviderMark p={p} size={13} /> New {providerName(p)} agent
            </button>
          ))}
        </div>
      </section>

      {orch ? (
        <section className="pj-next pj-handoffs" aria-labelledby="pj-handoffs-h">
          <div className="pj-sec-head">
            <GitPullRequestArrow size={14} aria-hidden />
            <h2 id="pj-handoffs-h">Reviews and handoffs</h2>
            <span className="grow" />
            <span className="faint small">{orch.enabled ? 'Between agents you already have. Each send asks you first.' : orch.disabledReason}</span>
          </div>
          <OutboxList projectId={project.id} empty="None yet. Use Request a review to ask one agent to look at another’s work." />
        </section>
      ) : null}
    </main>
  );
}

/**
 * The page's one activity list (2026-11-03): the week's sessions, events, commits and note changes with Live Activity's
 * operations of the last day (docs/LIVE-ACTIVITY.md), newest first. An operation opens in Live Activity with its evidence.
 */
function ActivitySection({ project, page }: { project: Project; page?: ProjectPage }) {
  const openLiveActivity = useApp((s) => s.openLiveActivity);
  const openAgents = useApp((s) => s.openAgents);
  const [all, setAll] = useState(false);
  const live = page?.live;
  const lines = useMemo(() => pageActivity(page?.activity ?? [], live), [page?.activity, live]);
  const shown = all ? lines : lines.slice(0, 30);
  const c = live?.counts;
  const parts = c ? ([[c.reads, 'read'], [c.searches, 'search'], [c.edits, 'edit'], [c.commands, 'command'], [c.failures, 'failure']] as const).filter(([n]) => n > 0).map(([n, w]) => `${n} ${w}${n === 1 ? '' : w === 'search' ? 'es' : 's'}`) : [];
  return (
    <section className="pj-card pj-wide pj-live" aria-labelledby="pj-activity-h">
      <div className="pj-sec-head">
        <Activity size={14} aria-hidden />
        <h2 id="pj-activity-h">Activity</h2>
        <span className="faint small">last 7 days, newest first</span>
        <span className="grow" />
        {live ? (
          <button className="pj-link" onClick={() => openLiveActivity({ projectId: project.id })} title="This project's observed file and command activity">
            <LocateFixed size={11} /> Open in Live Activity
          </button>
        ) : null}
      </div>
      {!page ? null : !live ? (
        <div className="pj-none">Live Activity is off or couldn’t read this project’s conversations just now, so file changes and commands are left out. Conversations, commits and note changes are still listed.</div>
      ) : parts.length ? (
        <div className="pj-live-counts">
          <b>{parts.join(' · ')}</b>
          <span className="faint">
            {' '}
            by {live.sessions} agent{live.sessions === 1 ? '' : 's'}, last {live.windowMinutes / 60} h
          </span>
        </div>
      ) : (
        <div className="pj-none">No file or command activity seen here in the last {live.windowMinutes / 60} h. It may still be working.</div>
      )}
      {page?.evidenceUnchecked ? <div className="pj-none" title={page.evidenceUnchecked}>Commits are not listed this time: Git did not answer in time. They are looked for again on the next refresh.</div> : null}
      {!page ? <div className="pj-none pulse">Looking…</div> : lines.length ? null : <div className="pj-none">Nothing in the last week.</div>}
      <Timeline items={shown} onAgent={(key) => openAgents({ projectId: project.id }, key)} onLive={(l) => openLiveActivity({ projectId: project.id, session: l.sessionKey, eventId: l.eventId })} />
      {lines.length > 30 || live?.unattributed ? (
        <div className="pj-activity-foot">
          {lines.length > 30 ? (
            <button className="pj-link" onClick={() => setAll((v) => !v)}>
              {all ? 'Show fewer' : `and ${lines.length - 30} more`}
            </button>
          ) : null}
          {live?.unattributed ? (
            <button className="pj-link pj-live-changes" onClick={() => openLiveActivity({ projectId: project.id })} title="Files git shows as changed that no observed agent's record accounts for. Nobody is credited with them.">
              {live.unattributed} file{live.unattributed === 1 ? '' : 's'} changed with no observed agent
            </button>
          ) : null}
        </div>
      ) : null}
      {live?.coverageNote ? <div className="faint tiny">{live.coverageNote}</div> : null}
    </section>
  );
}

function SourceChip({ src, onOpen }: { src?: SummarySource; onOpen: (s: SummarySource) => void }) {
  if (!src) return null;
  const icon = src.kind === 'vault' ? <BookOpen size={11} /> : src.kind === 'session' ? <Bot size={11} /> : <GitCommitHorizontal size={11} />;
  const text = src.kind === 'vault' ? src.label : src.kind === 'session' ? src.label : 'Commits';
  const clickable = src.kind !== 'git';
  return clickable ? (
    <button className="pj-src" onClick={() => onOpen(src)} title={src.kind === 'vault' ? `Open this section of ${src.locator}` : 'Open this agent'}>
      {icon} <span>{text}</span>
    </button>
  ) : (
    <span className="pj-src" title={src.label}>
      {icon} <span>{text}</span>
    </span>
  );
}

function Sources({ sources, onOpen }: { sources: SummarySource[]; onOpen: (s: SummarySource) => void }) {
  const [open, setOpen] = useState(false);
  const notes = sources.filter((s) => s.kind === 'vault').length;
  const agents = sources.filter((s) => s.kind === 'session').length;
  const commits = sources.some((s) => s.kind === 'git');
  const parts = [notes ? `${notes} note section${notes === 1 ? '' : 's'}` : '', agents ? `${agents} agent${agents === 1 ? '' : 's'}` : '', commits ? 'recent commits' : ''].filter(Boolean);
  return (
    <>
      <button className="pj-link" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {parts.length ? parts.join(', ') : 'no sources'}
      </button>
      {open ? (
        <span className="pj-sources">
          {sources.map((s) => (
            <SourceChip key={s.id} src={s} onOpen={onOpen} />
          ))}
        </span>
      ) : null}
    </>
  );
}

function Timeline({ items, onAgent, onLive }: { items: PageActivityLine[]; onAgent: (key: string) => void; onLive: (l: NonNullable<PageActivityLine['live']>) => void }) {
  let last = '';
  return (
    <ol className="pj-timeline">
      {items.map((x) => {
        const day = dayLabel(x.at);
        const head = day !== last ? <li className="day">{day}</li> : null;
        last = day;
        const icon = x.kind === 'agent' ? <Bot size={12} /> : x.kind === 'git' ? <GitCommitHorizontal size={12} /> : x.kind === 'vault' ? <BookOpen size={12} /> : x.kind === 'live' ? <LocateFixed size={12} /> : <Activity size={12} />;
        return (
          <FragmentWithHead key={x.id} head={head}>
            <li className={`ev k-${x.kind}`}>
              <time>{clock(x.at)}</time>
              <span className="i">{icon}</span>
              {x.live ? (
                <button className="t" onClick={() => onLive(x.live!)} title="Open in Live Activity, with its details">
                  {x.text}
                  {x.live.status !== 'succeeded' && x.live.status !== 'completed' ? <em className={`st-${x.live.status}`}> {x.live.status === 'requested' ? 'no result yet' : x.live.status}</em> : null}
                </button>
              ) : x.agentKey ? (
                <button className="t" onClick={() => onAgent(x.agentKey!)} title="Open the conversation">
                  {x.text}
                </button>
              ) : (
                <span className="t">{x.text}</span>
              )}
            </li>
          </FragmentWithHead>
        );
      })}
    </ol>
  );
}

function FragmentWithHead({ head, children }: { head: ReactNode; children: ReactNode }) {
  return (
    <>
      {head}
      {children}
    </>
  );
}
