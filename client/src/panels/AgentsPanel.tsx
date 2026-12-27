import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, Bot, ChevronDown, ChevronRight, Plus, Search, X } from 'lucide-react';
import type { AgentProvider, AgentSummary } from '@shared/types';
import { inProject, projectsOf } from '@shared/canvas';
import { useWs } from '../store';
import { agentsComplete, agentsQuery, useAgentsList, useAgentsNeed } from '../queries/shared';
import { agentCounts, agentRows, listsFinished } from '../agents/rows';
import { exportAgentsSqliteToJson, fetchAgentsStorageStatus, type AgentsStorageStatus } from '../agents/storage-recovery-api';
import { managedStatusQuery, useManagedStatus } from '../workspaces/ideQueries';
import { buildCrew, buildTeamCrew, crewHeader, foldFinished } from '../workspaces/crew';
import { useWorkspaces } from '../workspaces/store';
import { useTeam } from '../teams/teams-api';
import { homeLabel, ProviderMark, StateDot, STATE, projectLabel } from '../agents/AgentsView';
import { EmptyState } from '../components/EmptyState';
import { providerName, sendBadge, sessionHome } from '../agents/capability';
import { relTime } from '../components/ui';
import { dock } from '../workspaces/dock';
import type { PanelProps } from './types';
import { useGlide } from '../ui/glide';
import { saysNothingFound } from '../ui/search';

// "Archive finished agents…" and the Archived agents list (wave 1), loaded only when Housekeeping is opened
const AgentHousekeeping = lazy(() => import('./ManagedPanels').then((m) => ({ default: m.AgentHousekeeping })));

/**
 * The Agents panel: every session on this machine (Claude, Codex, Gemini, Grok, OpenCode and Local), searched and filtered,
 * with how fresh it is, where it lives and what Agentic OS can do with it (its badge, from the server's send options).
 * Choosing one opens its conversation in a Conversation panel; nothing is sent. Its header counts the same crew as the top
 * bar (wave 5): working, and open = observed sessions active in the last day plus agents the app started that changed this
 * week, narrowed only by the panel's own project, provider and "No project". In a workspace bound to a team, while the
 * panel follows the workspace, it counts what the top bar counts there: the teammates with a live session (crew.ts
 * buildTeamCrew), narrowed by provider.
 */
export default function AgentsPanel({ panelId, params, setParams, context }: PanelProps<{ view?: 'live' | 'projects' | 'all'; provider?: 'all' | AgentProvider; q?: string; noProject?: boolean }>) {
  const ws = useWs();
  const view = params.view ?? 'live';
  // All and By project list finished sessions of any age: while one is on screen the poll brings every session, not the
  // short list (upgrade plan 0.4b). Until that answer is here, the rows and their counts wait for it.
  useAgentsNeed({ all: listsFinished(view) });
  const { data: list, error } = useAgentsList();
  const waiting = listsFinished(view) && !!list && !agentsComplete(list);
  const provider = params.provider ?? 'all';
  const q = params.q ?? '';
  const projectId = context.projectId;
  // "No project" (2026-11-03): only the sessions in no project; a project the panel shows wins over it
  const noProject = !!params.noProject && !projectId;
  const [housekeeping, setHousekeeping] = useState(false);
  const [showOlder, setShowOlder] = useState(false);
  const [storage, setStorage] = useState<AgentsStorageStatus | null>(null);
  const [storageReadOnly, setStorageReadOnly] = useState<string | null>(null);
  const [exportingSqlite, setExportingSqlite] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const { data: status } = useManagedStatus();
  const recoveryStatus = storage?.identityHolds?.length ? status : undefined;

  useEffect(() => {
    let active = true;
    void fetchAgentsStorageStatus()
      .then((res) => {
        if (!active) return;
        setStorage(res.storage);
        setStorageReadOnly(res.readOnly);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [recoveryStatus]);

  const handleExportSqlite = async () => {
    if (exportingSqlite) return;
    setExportingSqlite(true);
    setExportError(null);
    setExportNotice(null);
    try {
      const res = await exportAgentsSqliteToJson();
      setStorage(res.storage);
      setStorageReadOnly(res.readOnly);
      setExportNotice(
        `Switched agent storage to JSON and exported ${res.export.legacySessionsCount} session${res.export.legacySessionsCount === 1 ? '' : 's'} from SQLite to JSON (verified on disk).${res.reloaded ? ' Agents reloaded in writable mode.' : ''}`,
      );
      agentsQuery.refresh();
      managedStatusQuery.refresh();
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingSqlite(false);
    }
  };
  // the workspace's team, when the panel follows a team-bound workspace: its header counts the team as the top bar does
  const teamId = useWorkspaces((s) => s.workspaces.find((w) => w.id === s.activeId)?.teamId ?? undefined);
  const followsTeam = !!teamId && context.mode === 'follow' && !noProject;
  const { data: team } = useTeam(followsTeam ? teamId : undefined);
  const projectsById = useMemo(() => new Map((ws?.projects ?? []).map((p) => [p.id, p])), [ws?.projects]);
  const inNone = useMemo(() => (a: AgentSummary) => ![...projectsById.keys()].some((id) => inProject(a, id)), [projectsById]);
  const agents = useMemo(() => (waiting ? [] : agentRows(list?.agents ?? [], { view, provider, q, projectId, noProject, inNone })), [list, waiting, provider, projectId, noProject, inNone, view, q]);
  // what the list shows (the panel's project and provider), not every session on the machine
  const counts = useMemo(() => agentCounts(list?.agents ?? [], { provider, projectId, noProject, inNone }), [list, provider, projectId, noProject, inNone]);
  // the crew, as the top bar builds it (workspaces/crew.ts), from the same two readings and narrowed by this panel's filters
  const header = useMemo(() => {
    if (followsTeam) return team ? crewHeader(buildTeamCrew({ team, sessions: status?.sessions, provider: provider === 'all' ? undefined : provider }), 0) : undefined;
    if (!list) return undefined;
    const agents = list.agents.filter((a) => (provider === 'all' || a.provider === provider) && (!noProject || inNone(a)));
    const sessions = (status?.sessions ?? []).filter((s) => (provider === 'all' || s.provider === provider) && (!noProject || !s.projectId || !projectsById.has(s.projectId)));
    return crewHeader(buildCrew({ agents, sessions, projectId }), counts.idle);
  }, [followsTeam, team, list, status, provider, projectId, noProject, inNone, projectsById, counts.idle]);
  const groups = useMemo(() => {
    if (view === 'projects') {
      const by = new Map<string, AgentSummary[]>();
      for (const a of agents) {
        const k = projectsOf(a).find((id) => projectsById.has(id)) ?? '';
        (by.get(k) ?? by.set(k, []).get(k)!).push(a);
      }
      return [...by.entries()].map(([pid, items]) => ({ key: pid || 'none', label: pid ? projectsById.get(pid)!.name : 'No project', items })).sort((x, y) => (x.key === 'none' ? 1 : y.key === 'none' ? -1 : x.label.localeCompare(y.label)));
    }
    return [
      { key: 'working', label: 'Working now', items: agents.filter((a) => a.state === 'working') },
      { key: 'idle', label: 'Idle · open in their apps', items: agents.filter((a) => a.state === 'idle') },
      { key: 'active', label: 'Idle · written to lately', items: agents.filter((a) => a.state === 'active') },
      { key: 'ended', label: 'Finished', items: agents.filter((a) => a.state === 'ended') },
    ].filter((g) => g.items.length);
  }, [agents, view, projectsById]);
  const now = Date.now();
  // one hover highlight glides between the sessions (UI package 2, ui/glide.ts)
  const rowsRef = useRef<HTMLDivElement>(null);
  useGlide(rowsRef, { rows: '.sw-agent', className: 'g-pick' });
  // a query of one or two letters that finds nothing asks for a little more instead of saying nothing matches (UI package 2)
  const shortQuery = !!q.trim() && !saysNothingFound(q);

  return (
    <div className="sw-fill sw-agents">
      <header className="sw-ph">
        <Bot size={15} aria-hidden />
        <span className="sw-ph-title">Agents</span>
        <span className="sw-ph-meta">
          {header?.working ? (
            <span className="c-working">
              <StateDot s="working" /> {header.working}
            </span>
          ) : null}
          {header?.open ? <span title={followsTeam ? 'Teammates replying now, or whose conversation changed this week. The top bar shows this count.' : 'Conversations working now or active in the last day, and agents started here that changed this week. The top bar shows this count.'}>{header.open}</span> : null}
          {header?.idle ? <span title="These conversations are idle in their apps, with no activity in the last day">{header.idle}</span> : null}
          {header?.needs ? <span style={{ color: 'var(--warn)' }}>{header.needs}</span> : null}
          {list ? <span className="faint">checked {relTime(list.checkedAt)}</span> : null}
        </span>
        <span className="grow" />
        <span className="sw-ph-actions">
          <button className="btn sm sw-ag-new" onClick={() => dock.open('new-managed', projectId ? { projectId } : {})} aria-label="New agent" title="New agent">
            <Plus size={12} aria-hidden /> <span className="sw-ag-label-full">New agent</span><span className="sw-ag-label-short" aria-hidden="true">New</span>
          </button>
          <button className="btn ghost sm sw-ag-open" onClick={() => dock.open('conversation', {})} aria-label="Open a conversation…" title="Open a conversation…">
            <span className="sw-ag-label-full">Open a conversation…</span><span className="sw-ag-label-short" aria-hidden="true">Open…</span>
          </button>
          <button className={`sw-icon-btn${housekeeping ? ' on' : ''}`} aria-expanded={housekeeping} aria-pressed={housekeeping} onClick={() => setHousekeeping((v) => !v)} title="Housekeeping: archive finished agents, restore archived ones" aria-label="Housekeeping">
            <Archive size={13} />
          </button>
        </span>
      </header>
      {storage?.identityHolds?.length ? (
        <div className="sw-warn-note" role="alert" aria-label="Conversation ownership recovery">
          <div style={{ maxHeight: '7em', overflow: 'auto', overflowWrap: 'anywhere' }}>
            Ownership needs verification for {storage.identityHolds.map(id => {
              const title = status?.sessions?.find(s => s.id === id)?.title;
              return title && title !== id ? `${title} (${id})` : id;
            }).join(', ')}.
          </div>
          <div>Open the affected conversation and select Check again. Restart after the programs have stopped. If you can’t verify which programs are still running, keep the entire data folder intact and recover a matching backup.</div>
        </div>
      ) : null}
      {storage?.authoritativeStore === 'refused-rollback' && storage.canExport ? (
        <div className="sw-warn-note" role="alert" aria-label="SQLite agent rollback recovery">
          <div>{storageReadOnly ?? storage.rollbackRefusedReason ?? 'Agents are read-only because SQLite holds authoritative agent state.'}</div>
          <div>Rolling back replaces the live JSON file and switches agent storage from SQLite to JSON.</div>
          {exportError ? <div style={{ color: 'var(--warn)', marginTop: 6 }}>{exportError}</div> : null}
          <div style={{ marginTop: 8 }}>
            <button className="btn sm" disabled={exportingSqlite} onClick={() => void handleExportSqlite()}>
              {exportingSqlite ? 'Rolling back agent storage…' : 'Roll back agent storage to JSON'}
            </button>
          </div>
        </div>
      ) : exportNotice ? (
        <div className="sw-warn-note" role="status">
          {exportNotice}
        </div>
      ) : null}
      {housekeeping ? (
        <div className="ag-housekeeping" role="region" aria-label="Housekeeping">
          <Suspense fallback={<div className="sw-quiet pulse">Loading…</div>}>
            <AgentHousekeeping
              onChange={() => {
                agentsQuery.refresh();
                managedStatusQuery.refresh();
              }}
            />
          </Suspense>
        </div>
      ) : null}
      <div className="sw-agents-filters">
        <div className="seg" role="group" aria-label="Show">
          {(['live', 'projects', 'all'] as const).map((t) => (
            <button key={t} aria-pressed={view === t} onClick={() => setParams({ view: t })}>
              {t === 'live' ? 'Live' : t === 'projects' ? 'By project' : 'All'}
            </button>
          ))}
        </div>
        {/* one compact choice instead of a second button row (2026-10-28, less to scan) */}
        <select className="sw-agents-provider" value={provider} onChange={(e) => setParams({ provider: e.target.value as typeof provider })} aria-label="Provider">
          <option value="all">All providers</option>
          <option value="claude">Claude</option>
          <option value="codex">Codex</option>
          <option value="antigravity">Gemini</option>
          <option value="grok">Grok</option>
          <option value="opencode">OpenCode</option>
          <option value="local">Local</option>
        </select>
        {/* the project this list is narrowed to, visible and clearable (2026-11-03): clearing pins the panel to no project */}
        {projectId ? (
          <span className="ag-chip" title={context.mode === 'follow' ? 'Follows this workspace’s project' : 'Pinned to this project'}>
            Project: {projectsById.get(projectId)?.name ?? projectId}
            <button aria-label="Show every project" title="Show every project" onClick={() => dock.setContext(panelId, { mode: 'pinned', projectId: null })}>
              <X size={11} />
            </button>
          </span>
        ) : noProject ? (
          <span className="ag-chip" title="Only conversations that aren’t in a project">
            No project
            <button aria-label="Show every project" title="Show every project" onClick={() => setParams({ noProject: false })}>
              <X size={11} />
            </button>
          </span>
        ) : null}
        <label className="sw-search-field">
          <Search size={13} aria-hidden />
          <input value={q} onChange={(e) => setParams({ q: e.target.value })} placeholder="Search conversations" aria-label="Search conversations by title, folder or output" />
          {q ? (
            <button aria-label="Clear the search" onClick={() => setParams({ q: '' })}>
              <X size={12} />
            </button>
          ) : null}
        </label>
      </div>
      <div className="sw-agents-rows" role="list" aria-label="Sessions" ref={rowsRef}>
        {(!list || waiting) && !error ? <div className="sw-quiet pulse">Looking for conversations…</div> : null}
        {error && (!list || waiting) ? <div className="sw-quiet err">{error}</div> : null}
        {list && !waiting && !groups.length && shortQuery ? <div className="sw-quiet">Keep typing to search the conversations.</div> : null}
        {list && !waiting && !groups.length && !shortQuery ? (
          <EmptyState
            icon={Bot}
            title={view === 'live' ? (projectId ? `Nothing is running in ${projectsById.get(projectId)?.name ?? 'this project'} right now` : noProject ? 'No conversation outside a project is running right now' : 'Nothing is running right now') : 'No sessions match'}
            note={counts.elsewhere ? `${counts.elsewhere} working in other projects.` : undefined}
          >
            {view === 'live' ? <button className="btn sm" onClick={() => setParams({ view: 'all' })}>Show recent conversations</button> : null}
            <button className="btn ghost sm" onClick={() => dock.open('new-managed', projectId ? { projectId } : {})}><Plus size={12} /> New agent</button>
          </EmptyState>
        ) : null}
        {groups.map((g) => {
          // Finished rows older than a week fold under one "N older" row that expands (wave 5)
          const fold = g.key === 'ended' ? foldFinished(g.items, now) : { recent: g.items, older: [] };
          return (
            <section key={g.key} className="sw-agents-group">
              <div className="sw-agents-ghead">
                <span>{g.label}</span>
                <i>{g.items.length}</i>
              </div>
              {fold.recent.map((a) => (
                <AgentLine key={`${g.key}-${a.key}`} a={a} project={projectLabel(a, projectsById)} />
              ))}
              {fold.older.length ? (
                <button className="btn ghost sm sw-agents-older" aria-expanded={showOlder} onClick={() => setShowOlder((v) => !v)} title={showOlder ? 'Hide finished conversations older than a week' : 'Show finished conversations older than a week'}>
                  {showOlder ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />} {fold.older.length} older
                </button>
              ) : null}
              {showOlder ? fold.older.map((a) => <AgentLine key={`${g.key}-${a.key}`} a={a} project={projectLabel(a, projectsById)} />) : null}
            </section>
          );
        })}
      </div>
      {list && !list.claudeLive.ok && !list.claudeLive.absent ? <div className="sw-warn-note">Couldn’t list live Claude conversations: {list.claudeLive.error}</div> : null}
    </div>
  );
}

function AgentLine({ a, project }: { a: AgentSummary; project?: string }) {
  const open = () => dock.open('conversation', { sessionKey: a.key, title: a.title });
  const home = sessionHome(a), badge = sendBadge(a);
  return (
    <div role="listitem" className={`sw-agent s-${a.state}`}>
      <button className="sw-agent-main" onClick={open} title={`${providerName(a.provider)} · ${STATE[a.state]} · ${homeLabel(a) ?? home}
Open its conversation (nothing is sent)`}>
        <ProviderMark p={a.provider} />
        <span className="sw-agent-text">
          <span className="sw-agent-title">
            <StateDot s={a.state} /> <span className="t">{a.title}</span>
          </span>
          <span className="sw-agent-meta">
            {project ?? (a.cwd ? a.cwd.split(/[\\/]/).filter(Boolean).slice(-1)[0] : '—')} · <span className="ag-where">{home}</span> · {relTime(a.lastActivityAt)}
          </span>
          {a.preview?.text ? <span className={`sw-agent-preview r-${a.preview.role}`}>{a.preview.kind === 'tool_call' ? '⚙ ' : ''}{a.preview.text}</span> : null}
        </span>
      </button>
      <span className="sw-agent-caps" aria-label="What Lattice Aspect can do with this conversation">
        <span className="ag-cap" title={badge.title}>
          {badge.label}
        </span>
      </span>
    </div>
  );
}
