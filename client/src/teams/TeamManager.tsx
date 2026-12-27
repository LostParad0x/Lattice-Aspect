import { useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArchiveRestore, CircleStop, Crown, ExternalLink, RefreshCw, Search, Trash2, Users, X } from 'lucide-react';
import type { TeamDeletePlan, TeamSummary } from '@shared/teams';
import { Modal } from '../components/ui';
import { useApp } from '../store';
import { dock } from '../workspaces/dock';
import { useHostWorkspace } from '../workspaces/host';
import { archivedTeamsQuery, adopt, teamQuery, teamsApi, teamsListQuery, useArchivedTeams, useTeams } from './teams-api';
import { agentArchiveText, archiveApi, refreshAgentLists } from '../agents/archive';
import { roomsApi } from '../rooms/rooms-api';
import { performRoomsSqliteExport, RoomsReadOnlyAlert } from '../rooms/RoomsReadOnlyAlert';

/**
 * Team management (2026-10-11, the owner’s "Agent Operations" brief): active and archived teams, a search, and the lifecycle
 * actions. Archive keeps everything and takes the team out of the active list; Restore brings it back as it was; Delete
 * shows exactly what is removed (the team record and its team-owned metadata) and what stays (every managed
 * conversation, worktrees, the project and your files), refuses while work is open, and needs the team's typed name.
 */
const when = (iso?: string) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const refreshLists = () => { teamsListQuery.refresh(); archivedTeamsQuery.refresh(); };

/**
 * Archive a team, with "Also archive its agents" (2026-11-03, on by default): the teammates' managed conversations are
 * archived with it (never deleted) and come back when the team is restored. A teammate also in another active team, or
 * one that is not settled, is kept and named.
 */
export function ArchiveTeamDialog({ team, onClose }: { team: { id: string; name: string }; onClose: () => void }) {
  const [agents, setAgents] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const archive = async () => {
    setBusy(true); setError('');
    try {
      const out = await archiveApi.archiveTeam(team.id, agents);
      refreshLists(); teamQuery(team.id).refresh();
      if (agents) refreshAgentLists();
      useApp.getState().toast(`Archived "${team.name}".${agentArchiveText(out.agents)} Restore it from Teams → Archived.`, out.agents?.kept.length ? 'warn' : 'ok');
      onClose();
    } catch (e) { setError(`Not archived: ${(e as Error).message}`); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Archive "${team.name}"?`} size="narrow" onClose={onClose} footer={<>
      <button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy} onClick={() => void archive()} data-autofocus><Archive size={13} /> Archive team</button>
    </>}>
      <div className="managed-form">
        <p>It leaves the active team list. Its conversations, tasks, decisions, files and integration history are kept, and an open Team Run stops. Restore it any time from Archived to continue where it was.</p>
        <label className="managed-check"><input type="checkbox" checked={agents} onChange={(e) => setAgents(e.target.checked)} /> Also archive its agents. Their conversations and files are kept, nothing is deleted, and they come back when you restore the team.</label>
        {error ? <div className="err" role="alert">{error}</div> : null}
      </div>
    </Modal>
  );
}

export async function restoreTeam(team: { id: string; name: string }): Promise<boolean> {
  try {
    adopt(await teamsApi.restore(team.id)); refreshLists();
    useApp.getState().toast(`Restored "${team.name}". Nothing was resumed or sent.`, 'ok');
    return true;
  } catch (e) { useApp.getState().toast(`Not restored: ${(e as Error).message}`, 'danger'); return false; }
}

/** The team list with Active and Archived views and a search; each row opens the team or changes its lifecycle. */
export function TeamList({ open }: { open: (id: string) => void }) {
  const [tab, setTab] = useState<'active' | 'archived'>('active');
  const [q, setQ] = useState('');
  const [deleting, setDeleting] = useState<TeamSummary>();
  const [archiving, setArchiving] = useState<TeamSummary>();
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [exportSummary, setExportSummary] = useState('');
  const active = useTeams(tab === 'active'), archived = useArchivedTeams(tab === 'archived');
  const data = tab === 'active' ? active.data : archived.data;
  const exportFromSqlite = async () => {
    setExporting(true); setExportError(''); setExportSummary('');
    try {
      const outcome = await performRoomsSqliteExport(() => roomsApi.exportSqlite());
      if (!outcome.ok) {
        setExportError(outcome.error);
        return;
      }
      setExportSummary(outcome.summary);
      refreshLists();
    } finally { setExporting(false); }
  };
  const needle = q.trim().toLowerCase();
  const shown = useMemo(() => (data?.teams ?? []).filter((t) => !needle || [t.name, t.objective, t.projectName ?? '', t.cwd].some((v) => v.toLowerCase().includes(needle))), [data, needle]);
  return (
    <div className="team-mgr">
      <div className="team-mgr-bar">
        <div className="seg" role="tablist" aria-label="Teams">
          <button role="tab" aria-selected={tab === 'active'} aria-pressed={tab === 'active'} onClick={() => setTab('active')}>Active{active.data ? ` · ${active.data.teams.length}` : ''}</button>
          <button role="tab" aria-selected={tab === 'archived'} aria-pressed={tab === 'archived'} onClick={() => setTab('archived')}>Archived{archived.data ? ` · ${archived.data.teams.length}` : ''}</button>
        </div>
        <label className="team-mgr-search">
          <Search size={13} aria-hidden />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search teams, objectives, projects" aria-label="Search teams" />
          {q ? <button className="btn ghost sm icon" aria-label="Clear the search" onClick={() => setQ('')}><X size={12} /></button> : null}
        </label>
      </div>
      <RoomsReadOnlyAlert readOnly={data?.readOnly ?? null} storage={data?.storage} exporting={exporting} exportError={exportError} exportSummary={exportSummary} onExport={() => void exportFromSqlite()} />
      {!data ? <p className="faint">Loading teams…</p> : shown.length ? (
        <ul className="team-mgr-list">
          {shown.map((t) => (
            <li key={t.id} className={`team-mgr-row${t.archivedAt ? ' archived' : ''}`}>
              <button className="team-mgr-open" onClick={() => open(t.id)} title={t.archivedAt ? 'Open (read only while archived)' : 'Open the team'}>
                <span className="team-mgr-name">{t.orchestrated ? <Crown size={13} aria-label="Led by an Orchestrator" /> : <Users size={13} aria-hidden />}{t.name}</span>
                {t.objective ? <span className="team-mgr-objective">{t.objective}</span> : null}
                <span className="team-mgr-meta">
                  {t.projectName ?? (t.cwd ? t.cwd : 'No project')} · {t.participants} agent{t.participants === 1 ? '' : 's'} · {t.tasks.open} open / {t.tasks.done} done task{t.tasks.total === 1 ? '' : 's'}
                  {t.working ? ` · ${t.working} working` : ''}{t.run ? ` · run ${t.run}` : ''}{t.archivedAt ? ` · archived ${when(t.archivedAt)}` : ` · updated ${when(t.updatedAt)}`}
                </span>
              </button>
              <span className="team-mgr-actions">
                {t.archivedAt ? (
                  <>
                    <button className="btn ghost sm" onClick={() => void restoreTeam(t)}><ArchiveRestore size={12} /> Restore</button>
                    <button className="btn ghost sm danger" onClick={() => setDeleting(t)}><Trash2 size={12} /> Delete…</button>
                  </>
                ) : (
                  <>
                    <button className="btn ghost sm" disabled={t.working > 0} title={t.working ? 'Wait for its replies to finish first' : 'Take it out of the active list. Everything is kept.'} onClick={() => setArchiving(t)}><Archive size={12} /> Archive…</button>
                    <button className="btn ghost sm danger" onClick={() => setDeleting(t)}><Trash2 size={12} /> Delete…</button>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : <p className="faint">{needle ? 'No team matches the search.' : tab === 'active' ? 'No active teams.' : 'No archived teams. Archiving a finished team keeps it here.'}</p>}
      {deleting ? <DeleteTeamDialog team={deleting} onClose={() => setDeleting(undefined)} /> : null}
      {archiving ? <ArchiveTeamDialog team={archiving} onClose={() => setArchiving(undefined)} /> : null}
    </div>
  );
}

/** What deleting removes and keeps, what blocks it (each with its safe route), and the typed confirmation. */
export function DeleteTeamDialog({ team, onClose, onDeleted }: { team: { id: string; name: string }; onClose: () => void; onDeleted?: () => void }) {
  const [plan, setPlan] = useState<TeamDeletePlan>();
  const [error, setError] = useState('');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  // "Also archive its agents" (2026-11-03): off by default here; deleting the team never deletes an agent either way
  const [agents, setAgents] = useState(false);
  const key = useRef(crypto.randomUUID());
  const load = async () => {
    setError('');
    try { setPlan(await teamsApi.deletePlan(team.id)); } catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { void load(); }, [team.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const route = async (r: NonNullable<TeamDeletePlan['blockers'][number]['route']>) => {
    if (r.kind === 'open-conversation' && r.sessionKey) { dock.open('conversation', { sessionKey: r.sessionKey }); return; }
    setBusy(true);
    try {
      if (r.kind === 'stop-run') adopt(await teamsApi.stopRun(team.id));
      else if (r.kind === 'cancel-queued') adopt((await teamsApi.cancelQueued(team.id)).team);
      await load();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!plan) return;
    setBusy(true); setError('');
    try {
      const out = await archiveApi.deleteTeam(team.id, { key: key.current, name: typed.trim(), digest: plan.digest, archiveAgents: agents });
      refreshLists();
      if (agents) refreshAgentLists();
      await dock.forgetTeam(team.id);
      useApp.getState().toast(agents ? `Deleted "${team.name}".${agentArchiveText(out.agents)} Their conversations, the worktrees and the project were kept.` : `Deleted "${team.name}". Every agent's own conversation, the worktrees and the project were kept.`, out.agents?.kept.length ? 'warn' : 'ok');
      onDeleted?.(); onClose();
    } catch (e) {
      setError((e as Error).message);
      if ((e as { code?: string }).code === 'STALE' || /changed since/.test((e as Error).message)) void load();
    } finally { setBusy(false); }
  };
  const blocked = !!plan?.blockers.length, named = typed.trim() === team.name;
  return (
    <Modal title={`Delete "${team.name}" permanently?`} onClose={onClose} footer={<>
      <button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn danger" disabled={busy || !plan || blocked || !named} onClick={() => void remove()}><Trash2 size={13} /> Delete team</button>
    </>}>
      <div className="team-del">
        {!plan && !error ? <p className="faint">Checking what deleting would do…</p> : null}
        {plan ? (
          <>
            <section>
              <h4>Deleted</h4>
              <ul>{plan.removes.map((r) => <li key={r.what}><b>{r.what}</b> <span className="mono">{r.count}</span> <span className="faint">{r.detail}</span></li>)}</ul>
            </section>
            <section>
              <h4>Kept</h4>
              <ul>{plan.keeps.map((k) => (
                <li key={k.what}><b>{k.what}</b> <span className="faint">{k.detail}</span>
                  {k.items.length ? <ul className="team-del-items">{k.items.slice(0, 14).map((i) => <li key={i} className="mono">{i}</li>)}{k.items.length > 14 ? <li className="faint">and {k.items.length - 14} more</li> : null}</ul> : null}
                </li>
              ))}</ul>
            </section>
            {plan.blockers.length ? (
              <section className="team-del-blockers" role="alert">
                <h4>Resolve first</h4>
                <ul>{plan.blockers.map((b, i) => (
                  <li key={i}>{b.text}{b.route && b.route.kind !== 'wait' ? <button className="btn sm" disabled={busy} onClick={() => void route(b.route!)}>{b.route.kind === 'stop-run' ? <CircleStop size={12} /> : b.route.kind === 'open-conversation' ? <ExternalLink size={12} /> : null} {b.route.label}</button> : b.route ? <span className="faint"> {b.route.label}.</span> : null}</li>
                ))}</ul>
                <button className="btn ghost sm" disabled={busy} onClick={() => void load()}><RefreshCw size={12} /> Check again</button>
              </section>
            ) : (
              <>
                <label className="managed-check team-del-agents"><input type="checkbox" checked={agents} onChange={(e) => setAgents(e.target.checked)} /> Also archive its agents. Archived, not deleted: their conversations and files are kept and can be restored from Archived agents.</label>
                <label className="team-del-confirm">Type the team's name to confirm: <b>{team.name}</b>
                  <input value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Team name" autoFocus />
                </label>
              </>
            )}
          </>
        ) : null}
        {error ? <div className="err" role="alert">{error}</div> : null}
      </div>
    </Modal>
  );
}

/** Shown on an archived team: read only, with Restore and Delete. */
export function ArchivedBanner({ team }: { team: { id: string; name: string; archivedAt?: string } }) {
  const [deleting, setDeleting] = useState(false);
  if (!team.archivedAt) return null;
  return (
    <div className="team-archived" role="status">
      <Archive size={13} aria-hidden />
      <span>Archived {when(team.archivedAt)}. Everything is kept and read-only. Restore it to carry on.</span>
      <span className="grow" />
      <button className="btn sm" onClick={() => void restoreTeam(team)}><ArchiveRestore size={12} /> Restore</button>
      <button className="btn ghost sm danger" onClick={() => setDeleting(true)}><Trash2 size={12} /> Delete…</button>
      {deleting ? <DeleteTeamDialog team={team} onClose={() => setDeleting(false)} /> : null}
    </div>
  );
}

/** A panel or workspace that names a team which is gone (deleted, or not loadable): say so and offer the way out. */
export function MissingTeam({ error, onAllTeams }: { error?: string; onAllTeams?: () => void }) {
  const bound = useHostWorkspace((w) => w?.teamId);
  return (
    <div className="managed-form team-missing" role="alert">
      <h3><Users size={15} /> This team is not available</h3>
      <p className="faint">{error && /not found/i.test(error) ? 'It was deleted, or this workspace names a team that no longer exists. Agents\' own conversations are kept under Agents.' : error ?? 'It could not be loaded.'}</p>
      <div className="managed-actions">
        {onAllTeams ? <button className="btn sm" onClick={onAllTeams}>Show all teams</button> : null}
        {bound ? <button className="btn ghost sm" onClick={() => dock.setWorkspaceTeam(null)}>Show no team in this workspace</button> : null}
      </div>
    </div>
  );
}
